//! Поиск моментов без нейросетей.
//!
//! Основной путь: ffmpeg → моно-WAV 16 кГц → RMS по окнам 0,5 с → всплески и
//! паузы → фрагменты в границах настроек (по умолчанию 30–90 с) → оценка 0–100.
//! Длинный участок режется по самому тихому окну — по паузе, а не по слову.
//!
//! Если в исходнике нет звука (так бывает у части референсов), используется
//! честная замена: «энергия движения» по кадрам 64×64 при 10 fps. Смысл тот же
//! (всплески/паузы/плотность), но метрика помечается `basis = "motion"`.

use crate::duration::MomentLimits;
use crate::ffmpeg::Toolchain;
use crate::media::{self, MediaInfo};
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{self, BufReader, Read};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub const WINDOW_SECS: f64 = 0.5;
/// Сколько моментов показывать по умолчанию.
///
/// В ViralCut 1.6 пользователь сам выбирал количество нарезок (5/10/20/30/50/все),
/// поэтому жёстких «восьми» больше нет: `top` приходит из интерфейса и CLI.
pub const DEFAULT_TOP: usize = 20;
/// Жёсткий предохранитель: больше 100 моментов не отдаём даже при «все найденные».
pub const HARD_TOP: usize = 500;

/// `0` означает «все найденные» — в пределах предохранителя [`HARD_TOP`].
pub fn normalize_top(top: usize) -> usize {
    if top == 0 {
        HARD_TOP
    } else {
        top.min(HARD_TOP)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Moment {
    pub id: usize,
    pub start: f64,
    pub end: f64,
    pub duration: f64,
    pub score: u32,
    /// Средний RMS, dBFS (для `basis = "motion"` — средняя активность 0..100).
    pub loudness: f64,
    /// Доля активных окон: речь для звука, движение для картинки.
    pub speech_ratio: f64,
    pub basis: String,
    /// Короткий хук / заголовок из начала речи клипа (если есть расшифровка).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hook: Option<String>,
    /// Объяснение, почему момент выбран (факторы оценки).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Analysis {
    pub media: MediaInfo,
    /// Моменты в пределах запрошенного `top` (это и есть «показано»).
    pub moments: Vec<Moment>,
    /// Все найденные кандидаты (не больше [`HARD_TOP`]), по убыванию оценки.
    /// Интерфейс берёт отсюда первые N при смене «Сколько клипов» — без
    /// повторного анализа: список префиксный, `pool[..N]` совпадает с запросом
    /// `top = N`.
    pub pool: Vec<Moment>,
    /// Сколько кандидатов нашлось всего; может быть больше `pool.len()`.
    pub found: usize,
    /// Сколько отдано в `moments` = `min(normalize_top(top), pool.len())`.
    pub returned: usize,
    /// Нормализованный лимит: 100 означает «все найденные».
    pub top: usize,
    pub basis: String,
    pub notice: Option<String>,
    /// Реальная звуковая (или двигательная) волна по всему исходнику (0..=100, до 720 столбцов).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub waveform: Vec<u8>,
}

/// Полный анализ файла. `progress` получает проценты 0–100 и текст стадии.
///
/// `top` — сколько моментов вернуть: `0` = все найденные (не больше [`HARD_TOP`]).
pub fn analyze(
    tc: &Toolchain,
    input: &Path,
    limits: MomentLimits,
    top: usize,
    progress: &mut dyn FnMut(f64, &str),
) -> Result<Analysis, String> {
    analyze_with_options(tc, input, limits, top, false, "auto", progress)
}

/// Расширенный анализ: помимо громкости и пауз учитывает смысл речи (Whisper SRT):
/// хуки в начале, эмоции, цифры/деньги, завершённость мысли и отсев рекламы.
pub fn analyze_with_options(
    tc: &Toolchain,
    input: &Path,
    limits: MomentLimits,
    top: usize,
    use_speech: bool,
    subs_lang: &str,
    progress: &mut dyn FnMut(f64, &str),
) -> Result<Analysis, String> {
    let media = media::probe(tc, input)?;
    if media.duration < 0.2 {
        return Err("файл слишком короткий для анализа".to_string());
    }

    // Если есть кэшированный SRT (или пользователь включил поиск по речи и есть Whisper),
    // получаем реплики для смысловой оценки вирусности.
    let mut cues: Vec<crate::subs::Cue> = crate::subs::find_cached_cues(input)
        .map(|(_, list)| list)
        .unwrap_or_default();

    if cues.is_empty() && use_speech && media.has_audio && crate::subs::whisper_available() {
        let mut sub_prog = |p: f64, msg: &str| {
            progress((p * 0.45).clamp(1.0, 45.0), msg);
        };
        if let Ok(tr) = crate::subs::transcribe(tc, input, subs_lang, &mut sub_prog) {
            if let Ok(text) = fs::read_to_string(&tr.srt_path) {
                cues = crate::subs::parse_srt(&text);
            }
        }
    }

    let base_offset = if use_speech && !cues.is_empty() { 45.0 } else { 0.0 };
    let scale = (100.0 - base_offset) / 100.0;

    let (levels, mut basis, notice) = if media.has_audio {
        progress(base_offset + 1.0 * scale, "Извлекаю звуковую дорожку 16 кГц…");
        let wav = temp_wav_path();
        let extracted = tc.extract_wav(input, &wav, media.duration, &mut |p| {
            progress(
                base_offset + (1.0 + p * 0.39) * scale,
                "Извлекаю звуковую дорожку 16 кГц…",
            );
        });
        if let Err(err) = extracted {
            let _ = fs::remove_file(&wav);
            return Err(format!("не удалось извлечь звук: {err}"));
        }
        progress(base_offset + 41.0 * scale, "Считаю громкость по окнам 0,5 с…");
        let parsed = read_wav_levels(&wav);
        let _ = fs::remove_file(&wav);
        (parsed?, "audio".to_string(), None)
    } else {
        progress(base_offset + 1.0 * scale, "Звука нет — анализирую движение кадра…");
        let levels = tc.motion_levels(input, media.duration, &mut |p| {
            progress(
                base_offset + (1.0 + p * 0.75) * scale,
                "Анализирую движение кадра…",
            );
        })?;
        (
            levels,
            "motion".to_string(),
            Some("В исходнике нет звуковой дорожки: моменты найдены по движению кадра.".to_string()),
        )
    };

    if levels.is_empty() {
        return Err("не удалось получить данные для анализа".to_string());
    }

    progress(
        base_offset + 83.0 * scale,
        &format!(
            "Ищу всплески, паузы и нарезаю фрагменты {}…",
            limits.label()
        ),
    );
    let mut candidates = build_candidates(&levels, media.duration, &basis, limits);
    if candidates.is_empty() {
        return Err(if basis == "audio" {
            "в звуковой дорожке нет различимых всплесков — все окна тихие".to_string()
        } else {
            "в кадре нет движения — не из чего выбрать моменты".to_string()
        });
    }

    if !cues.is_empty() {
        progress(94.0, "Оцениваю хуки, эмоции и смысл речи…");
        candidates = enrich_with_cues(candidates, &cues);
        basis = "speech".to_string();
    }

    // found — сколько всего нашлось (честно, без обрезки),
    // pool — сколько отдаём интерфейсу под пересчёт без повторного анализа,
    // moments — сколько просили через `top`.
    let found = candidates.len();
    let pool: Vec<Moment> = candidates.into_iter().take(HARD_TOP).collect();
    let returned = normalize_top(top).min(pool.len());
    let moments: Vec<Moment> = pool[..returned].to_vec();

    let waveform = normalize_waveform(&levels, &basis, 720);

    progress(
        100.0,
        &format!("Анализ готов: найдено {found}, показано {returned}"),
    );
    Ok(Analysis {
        media,
        moments,
        pool,
        found,
        returned,
        top: normalize_top(top),
        basis,
        notice,
        waveform,
    })
}

/// Сжимает уровни 0,5 с в компактный массив столбиков `4..=100` (max-pooling сохраняет все пики речи/смеха).
pub fn normalize_waveform(levels: &[f64], basis: &str, max_bins: usize) -> Vec<u8> {
    if levels.is_empty() || max_bins == 0 {
        return Vec::new();
    }
    let floor = percentile(levels, 0.12);
    let ceil = percentile(levels, 0.98).max(floor + 1.0);
    let bins = levels.len().min(max_bins);
    let mut out = Vec::with_capacity(bins);
    for b in 0..bins {
        let i0 = b * levels.len() / bins;
        let i1 = ((b + 1) * levels.len() / bins).max(i0 + 1).min(levels.len());
        let peak = levels[i0..i1]
            .iter()
            .copied()
            .fold(f64::NEG_INFINITY, f64::max);
        let pct = volume_points(peak, floor, ceil, basis);
        out.push(pct.round().clamp(4.0, 100.0) as u8);
    }
    out
}

/// Быстрое получение реальной звуковой волны файла (с кэшированием в temp),
/// если пользователь сразу открыл Свободный редактор без полного анализа моментов.
pub fn quick_waveform(tc: &Toolchain, input: &Path, max_bins: usize) -> Result<Vec<u8>, String> {
    use std::hash::{Hash, Hasher};
    let meta = fs::metadata(input)
        .map_err(|e| format!("не удалось прочитать {}: {e}", input.display()))?;
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    input.to_string_lossy().hash(&mut hasher);
    meta.len().hash(&mut hasher);
    max_bins.hash(&mut hasher);
    let cache_dir = std::env::temp_dir().join("viralcut2-wave");
    let _ = fs::create_dir_all(&cache_dir);
    let cache_file = cache_dir.join(format!("{:016x}.json", hasher.finish()));
    if let Ok(raw) = fs::read_to_string(&cache_file) {
        if let Ok(cached) = serde_json::from_str::<Vec<u8>>(&raw) {
            if !cached.is_empty() {
                return Ok(cached);
            }
        }
    }

    let info = media::probe(tc, input)?;
    let (levels, basis) = if info.has_audio {
        let wav = temp_wav_path();
        let res = tc.extract_wav(input, &wav, info.duration, &mut |_| {});
        if let Err(err) = res {
            let _ = fs::remove_file(&wav);
            return Err(err);
        }
        let parsed = read_wav_levels(&wav);
        let _ = fs::remove_file(&wav);
        (parsed?, "audio")
    } else {
        let lv = tc.motion_levels(input, info.duration, &mut |_| {})?;
        (lv, "motion")
    };
    let wave = normalize_waveform(&levels, basis, max_bins);
    if let Ok(json) = serde_json::to_string(&wave) {
        let _ = fs::write(&cache_file, json);
    }
    Ok(wave)
}

fn temp_wav_path() -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    std::env::temp_dir().join(format!("viralcut2-analyze-{}-{nanos}.wav", std::process::id()))
}

#[derive(Clone, Copy, Debug)]
struct Window {
    start: f64,
    len: f64,
}

/// Совместимость со старым API: пресет длины по умолчанию 30–90 с и
/// [`DEFAULT_TOP`] моментов.
#[allow(dead_code)]
pub fn build_moments(levels: &[f64], duration: f64, basis: &str) -> Vec<Moment> {
    build_moments_with(levels, duration, basis, MomentLimits::default(), DEFAULT_TOP)
}

/// Собирает до `top` моментов из массива окон 0,5 с (`0` = все найденные).
pub fn build_moments_with(
    levels: &[f64],
    duration: f64,
    basis: &str,
    limits: MomentLimits,
    top: usize,
) -> Vec<Moment> {
    let candidates = build_candidates(levels, duration, basis, limits);
    let want = normalize_top(top).min(candidates.len());
    candidates.into_iter().take(want).collect()
}

/// Все различные кандидаты в порядке убывания оценки.
///
/// Границы: `limits.max` соблюдается жёстко, длинный активный участок режется
/// по самому тихому окну в допустимом диапазоне — по паузе, а не посередине
/// слова. Количество здесь не ограничено: вызывающий берёт нужный префикс.
pub fn build_candidates(
    levels: &[f64],
    duration: f64,
    basis: &str,
    limits: MomentLimits,
) -> Vec<Moment> {
    if levels.is_empty() || !duration.is_finite() || duration <= 0.0 {
        return Vec::new();
    }

    let floor = percentile(levels, 0.10);
    let ceil = percentile(levels, 0.90);

    // Немой/статичный материал: не выдумываем моменты.
    if basis == "audio" && ceil < -55.0 {
        return Vec::new();
    }
    if basis == "motion" && ceil < 0.15 {
        return Vec::new();
    }

    let threshold = if ceil - floor < 3.0 {
        floor - 1.0
    } else {
        floor + 0.35 * (ceil - floor)
    };
    let active: Vec<bool> = levels.iter().map(|value| *value >= threshold).collect();

    let mut groups = groups_of(&active, 3);
    if groups.is_empty() {
        if active.iter().any(|a| *a) {
            groups.push((0, active.len()));
        } else {
            return Vec::new();
        }
    }

    let (min_len, max_len) = limits.effective(duration);
    // «Без ограничения» не должен давать огрызки: берём активный участок
    // целиком (до 15 минут), а не нарезаем его на короткие окна.
    let long_only = limits.max >= crate::duration::UNLIMITED_MAX - 0.001;
    let mut windows: Vec<Window> = Vec::new();
    for (group_start_idx, group_end_idx) in groups {
        let segments = segment_group(
            levels,
            (group_start_idx, group_end_idx),
            duration,
            min_len,
            max_len,
            floor,
        );
        for (segment_start, segment_end) in segments {
            windows.extend(windows_for_segment(
                segment_start,
                segment_end,
                duration,
                min_len,
                max_len,
                long_only,
            ));
        }
    }

    windows.sort_by(|a, b| {
        a.start
            .partial_cmp(&b.start)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(a.len.partial_cmp(&b.len).unwrap_or(std::cmp::Ordering::Equal))
    });
    windows.dedup_by(|a, b| (a.start - b.start).abs() < 0.01 && (a.len - b.len).abs() < 0.01);

    let mut scored: Vec<Moment> = windows
        .into_iter()
        .filter_map(|w| {
            score_window(
                levels, &active, w, duration, basis, floor, ceil, min_len, max_len,
            )
        })
        .collect();

    scored.sort_by(|a, b| {
        b.score
            .cmp(&a.score)
            .then(a.start.partial_cmp(&b.start).unwrap_or(std::cmp::Ordering::Equal))
    });

    select_candidates(&scored)
}

/// Отбирает кандидатов по убыванию оценки, без «почти одинаковых» клипов.
///
/// Первый проход строгий (перекрытие ≤ 0.70): при малом числе моментов в выдачу
/// должны попадать разные места, а не варианты одного окна. Второй проход —
/// добор с предельным перекрытием 0.85 и разными стартами (не ближе 1 с), иначе
/// при 50 клипах список обрывался бы на первом десятке.
///
/// Результат не зависит от `top`: список префиксный, поэтому `первые N` здесь
/// совпадают с отдельным запросом `top = N`.
fn select_candidates(scored: &[Moment]) -> Vec<Moment> {
    let mut selected: Vec<Moment> = Vec::new();
    for candidate in scored {
        if selected
            .iter()
            .all(|chosen| overlap_ratio(chosen, candidate) <= 0.70)
        {
            selected.push(candidate.clone());
        }
    }
    // Добор. Верхняя граница перекрытия — 0.85: два клипа, показывающих одно и
    // то же, пользователю не нужны. Старты должны различаться, иначе это дубль.
    for candidate in scored {
        if selected.iter().any(|chosen| {
            overlap_ratio(chosen, candidate) > 0.85
                || (chosen.start - candidate.start).abs() < 1.0
        }) {
            continue;
        }
        selected.push(candidate.clone());
    }

    // Порядок важен: сначала идут строго разные клипы (первый проход), потом
    // добор. Поэтому первые N при любом `top` — самые разные из возможных,
    // а «почти одинаковые» попадают только в хвост, когда пользователь просит
    // больше, чем нашлось по строгому правилу. Сортировать по оценке весь
    // список нельзя: добор с оценкой 100 встал бы перед разными клипами с 96.
    for (index, moment) in selected.iter_mut().enumerate() {
        moment.id = index;
    }
    selected
}

/// Режет один активный участок на сегменты не длиннее `max_len`.
///
/// Точка реза — самое тихое окно 0,5 с в диапазоне `[cursor + min_len, cursor + max_len]`.
/// Если пауз нет, режем по `max_len`: верхняя граница важнее красоты.
fn segment_group(
    levels: &[f64],
    group: (usize, usize),
    duration: f64,
    min_len: f64,
    max_len: f64,
    floor: f64,
) -> Vec<(f64, f64)> {
    let start = (group.0 as f64 * WINDOW_SECS).max(0.0);
    let end = ((group.1 as f64) * WINDOW_SECS).min(duration);
    if end <= start + 0.25 {
        return Vec::new();
    }

    let mut segments: Vec<(f64, f64)> = Vec::new();
    let mut cursor = start;
    let mut guard = 0usize;
    while end - cursor > max_len + 0.001 && guard < 512 {
        guard += 1;
        let lo = cursor + min_len;
        let hi = cursor + max_len;
        if lo >= end {
            break;
        }
        let cut = quietest_cut(levels, lo, hi.min(end), floor).min(end);
        if cut <= cursor + 0.25 {
            break;
        }
        segments.push((cursor, cut));
        cursor = cut;
    }

    let tail_start = cursor;
    let tail_len = end - tail_start;
    if tail_len < 0.5 {
        return segments;
    }
    if tail_len < min_len {
        // Огрызок: приклеиваем к предыдущему сегменту, если это не ломает максимум.
        if let Some(last) = segments.last_mut() {
            if end - last.0 <= max_len + 0.001 {
                last.1 = end;
                return segments;
            }
            // Приклеить нельзя — оставляем огрызок отдельным сегментом: лучше
            // короткий живой фрагмент, чем ничего.
            if tail_len >= 1.0 {
                segments.push((tail_start, end));
            }
            return segments;
        }
        // Сегментов ещё нет: весь материал короче минимума — отдаём как есть,
        // иначе короткое видео вообще останется без моментов.
        if tail_len >= 1.0 {
            segments.push((tail_start, end));
        }
        return segments;
    }
    segments.push((tail_start, end));
    segments
}

/// Самое тихое окно в `[lo, hi]` (секунды). При равенстве — ближе к `hi`,
/// чтобы не дробить материал без нужды. Если тишины нет — возвращает `hi`.
fn quietest_cut(levels: &[f64], lo: f64, hi: f64, floor: f64) -> f64 {
    if levels.is_empty() || hi <= lo {
        return hi;
    }
    let last = levels.len() - 1;
    let i0 = ((lo / WINDOW_SECS).ceil() as isize).clamp(0, last as isize) as usize;
    let i1 = ((hi / WINDOW_SECS).floor() as isize).clamp(i0 as isize, last as isize) as usize;
    if i1 <= i0 {
        return hi;
    }

    let mut best = i1;
    let mut best_level = levels[i1];
    for index in (i0..i1).rev() {
        if levels[index] < best_level - 0.05 {
            best_level = levels[index];
            best = index;
        }
    }

    // Совсем громкий участок: паузы нет, режем ровно по максимуму.
    if best_level > floor + 6.0 && best_level > floor {
        return hi;
    }
    (best as f64 * WINDOW_SECS).clamp(lo, hi)
}

/// Кандидаты внутри готового сегмента: целый сегмент и более короткие
/// подокна (минимум, середина диапазона, максимум).
///
/// Если живой участок короче минимума, окно растягивается до минимума за счёт
/// окружающей тишины — иначе короткая реплика вообще выпала бы из выдачи.
fn windows_for_segment(
    start: f64,
    end: f64,
    duration: f64,
    min_len: f64,
    max_len: f64,
    long_only: bool,
) -> Vec<Window> {
    let mut out: Vec<Window> = Vec::new();
    let len = end - start;
    if len < 0.5 {
        return out;
    }

    if long_only && len >= min_len {
        out.push(Window { start, len });
        return out;
    }

    let mut lengths: Vec<f64> = Vec::new();
    for value in [
        len.min(max_len),
        min_len,
        (min_len + max_len) / 2.0,
        max_len,
    ] {
        if value >= min_len - 0.001
            && value <= len + 0.001
            && !lengths.iter().any(|existing| (existing - value).abs() < 0.05)
        {
            lengths.push(value);
        }
    }

    if lengths.is_empty() {
        // Сегмент короче минимума: тянем окно до минимума, захватывая тишину.
        let wanted = min_len.min(duration).max(0.5);
        let latest = (duration - wanted).max(0.0);
        let aligned = ((end - wanted).max(0.0)).min(latest);
        out.push(Window {
            start: ((aligned * 2.0).round() / 2.0).min(latest),
            len: wanted.min(max_len),
        });
        let from_start = start.min(latest);
        if (from_start - aligned).abs() > 0.01 {
            out.push(Window {
                start: ((from_start * 2.0).round() / 2.0).min(latest),
                len: wanted.min(max_len),
            });
        }
        return out;
    }

    for length in lengths {
        let latest = (end - length).max(start);
        let span = latest - start;
        // Сетка стартов с шагом 1 с: чтобы при «50 клипов» было из чего выбрать,
        // кандидатов нужно заметно больше, чем помещается в кадр без перекрытий.
        // Дубли и «почти одинаковые» отсекает не сетка, а отбор (перекрытие).
        let steps = (span.floor() as usize).min(900);

        let mut starts: Vec<f64> = (0..=steps).map(|step| start + step as f64).collect();
        starts.push(latest);

        for raw in starts {
            let snapped = ((raw * 2.0).round() / 2.0).clamp(start, latest);
            out.push(Window {
                start: snapped,
                len: length,
            });
        }
    }

    out
}

fn score_window(
    levels: &[f64],
    active: &[bool],
    window: Window,
    duration: f64,
    basis: &str,
    floor: f64,
    ceil: f64,
    min_len: f64,
    max_len: f64,
) -> Option<Moment> {
    let start = window.start.max(0.0);
    let end = (window.start + window.len).min(duration);
    let len = end - start;
    if len < 0.5 {
        return None;
    }

    let i0 = ((start / WINDOW_SECS).floor() as usize).min(levels.len());
    if i0 >= levels.len() {
        return None;
    }
    let i1 = ((end / WINDOW_SECS).ceil() as usize)
        .min(levels.len())
        .max(i0 + 1);

    let values = &levels[i0..i1];
    let flags = &active[i0..i1];
    // Усечённая статистика: короткая пауза на границе (именно по ней и режем)
    // не должна топить оценку окна — иначе выбранными окажутся только окна,
    // начинающиеся «на полуслове» после этой паузы.
    let (mean, ratio) = trimmed_stats(values, flags);

    let mut transitions = 0usize;
    for pair in flags.windows(2) {
        if pair[0] != pair[1] {
            transitions += 1;
        }
    }
    let alternations_per_minute = transitions as f64 / (len / 60.0).max(0.5);

    let density = density_points(ratio);
    let volume = volume_points(mean, floor, ceil, basis);
    let rhythm = rhythm_points(alternations_per_minute);

    let mut score = 0.45 * density + 0.35 * volume + 0.20 * rhythm + length_points(len, min_len, max_len);
    if ratio < 0.15 {
        score *= 0.60;
    }

    let mut reasons: Vec<&str> = Vec::new();
    if ratio >= 0.72 {
        reasons.push(if basis == "motion" { "высокая динамика кадра" } else { "плотная речь" });
    }
    if volume >= 70.0 {
        reasons.push(if basis == "motion" { "активное движение" } else { "яркий пик громкости" });
    }
    if rhythm >= 65.0 {
        reasons.push("живой темп с паузами");
    }
    if reasons.is_empty() {
        reasons.push(if basis == "motion" { "заметная активность в кадре" } else { "ровный отрезок по паузам" });
    }

    Some(Moment {
        id: 0,
        start: round(start, 2),
        end: round(end, 2),
        duration: round(len, 2),
        score: score.round().clamp(1.0, 100.0) as u32,
        loudness: round(mean, 1),
        speech_ratio: round(ratio, 3),
        basis: basis.to_string(),
        hook: None,
        reason: Some(reasons.join(" · ")),
    })
}

const HOOK_STARTERS: &[&str] = &[
    "почему", "как ", "что если", "а что", "знаешь", "смотри", "представь",
    "внимание", "главн", "секрет", "ошибк", "никогда", "никто не", "оказалось",
    "правда", "хватит", "стоп", "why ", "how ", "what if", "never ", "secret",
    "mistake", "nobody", "truth", "stop", "watch", "imagine",
];

const EMOTION_WORDS: &[&str] = &[
    "страшн", "шок", "безумн", "невероятн", "ужасн", "провал", "катастроф",
    "паник", "ненавиж", "любл", "боял", "стыдн", "смешн", "гениальн",
    "ошибк", "проблем", "кризис", "долг", "банкрот", "потерял", "заработал",
    "вырос", "упал", "обман", "жесток", "деньг", "миллион", "тысяч", "чек",
    "shock", "crazy", "insane", "amazing", "incredible", "fail", "disaster",
    "genius", "lost", "earned", "money", "million", "brutal", "mistake",
];

const CONTEXT_STARTERS: &[&str] = &[
    "потому что", "поэтому", "в итоге", "так вот", "и вот", "значит ",
    "короче", "ну ", "вот ", "но ", "а ", "и ", "он ", "она ", "они ",
    "because ", "so ", "but ", "and ", "then ",
];

const AD_MARKERS: &[&str] = &[
    "промокод", "скидк", "купон", "ссылка в описании", "по ссылке",
    "спонсор", "реклам", "партнер", "партнёр", "спонсируется",
    "sponsored", "promo code", "discount", "link in the description",
];

/// Обогащает кандидатов смысловой оценкой по репликам Whisper:
/// - цепляющий хук в первых секундах (+14);
/// - эмоции и сильная лексика (+10);
/// - цифры / деньги / проценты (+8);
/// - вопрос или завершённая мысль в конце (+6);
/// - штраф за старт с «потому что / и вот» (−8) и рекламные вставки (−25).
pub fn enrich_with_cues(mut candidates: Vec<Moment>, cues: &[crate::subs::Cue]) -> Vec<Moment> {
    if cues.is_empty() || candidates.is_empty() {
        return candidates;
    }

    for moment in &mut candidates {
        let mut inside: Vec<&crate::subs::Cue> = cues
            .iter()
            .filter(|c| c.end > moment.start + 0.1 && c.start < moment.end - 0.1)
            .collect();
        if inside.is_empty() {
            continue;
        }
        inside.sort_by(|a, b| a.start.partial_cmp(&b.start).unwrap_or(std::cmp::Ordering::Equal));

        let full_text: String = inside
            .iter()
            .map(|c| c.text.trim())
            .collect::<Vec<_>>()
            .join(" ");
        let low = full_text.to_lowercase().replace('ё', "е");
        let first_raw = inside[0].text.trim();
        let first_low = first_raw.to_lowercase().replace('ё', "е");
        let last_raw = inside.last().map(|c| c.text.trim()).unwrap_or("");

        // Короткий заголовок-хук из начала клипа (до ~60 символов).
        let hook_title: String = first_raw.chars().take(60).collect();
        moment.hook = if hook_title.len() < first_raw.len() {
            Some(format!("{}…", hook_title.trim_end()))
        } else {
            Some(hook_title)
        };

        let mut delta: f64 = 0.0;
        let mut factors: Vec<&str> = Vec::new();

        // 1. Хук в начале
        let has_hook = HOOK_STARTERS.iter().any(|p| first_low.contains(p))
            || first_raw.contains('?')
            || first_raw.chars().any(|c| c.is_ascii_digit());
        if has_hook {
            delta += 14.0;
            factors.push("сильный хук в начале");
        }

        // 2. Эмоции / конкретика
        let emo_hits = EMOTION_WORDS.iter().filter(|w| low.contains(*w)).count();
        if emo_hits > 0 {
            delta += (emo_hits as f64 * 4.0).min(12.0);
            factors.push("эмоции");
        }

        // 3. Цифры / деньги / проценты
        let has_numbers = full_text.chars().any(|c| c.is_ascii_digit())
            || low.contains('%')
            || low.contains('₽')
            || low.contains('$')
            || low.contains("миллион")
            || low.contains("тысяч");
        if has_numbers {
            delta += 8.0;
            factors.push("цифры и конкретика");
        }

        // 4. Завершённость мысли в конце
        if last_raw.ends_with('.') || last_raw.ends_with('!') || last_raw.ends_with('?') {
            delta += 5.0;
            factors.push("завершённая мысль");
        }

        // 5. Штрафы: обрывочное начало или спонсорская вставка
        let first_clean = first_low.trim_start_matches(['«', '"', '\'', '—', '-', ' ']);
        if CONTEXT_STARTERS.iter().any(|p| first_clean.starts_with(p)) {
            delta -= 8.0;
        }
        let ad_hits = AD_MARKERS.iter().filter(|m| low.contains(*m)).count();
        if ad_hits > 0 {
            delta -= (ad_hits as f64 * 16.0).min(35.0);
            factors.push("похоже на рекламу");
        }

        let base = moment.score as f64;
        moment.score = (base + delta).round().clamp(1.0, 100.0) as u32;
        moment.basis = "speech".to_string();
        if !factors.is_empty() {
            moment.reason = Some(factors.join(" · "));
        }
    }

    candidates.sort_by(|a, b| {
        b.score
            .cmp(&a.score)
            .then(a.start.partial_cmp(&b.start).unwrap_or(std::cmp::Ordering::Equal))
    });
    for (index, moment) in candidates.iter_mut().enumerate() {
        moment.id = index;
    }
    candidates
}

/// Средний уровень и доля активных окон без самых тихих 10 %.
fn trimmed_stats(values: &[f64], flags: &[bool]) -> (f64, f64) {
    let plain_mean = || values.iter().sum::<f64>() / values.len() as f64;
    if values.len() < 8 || values.len() != flags.len() {
        let active = flags.iter().filter(|flag| **flag).count() as f64 / flags.len().max(1) as f64;
        return (plain_mean(), active);
    }
    let drop_n = (values.len() / 10).clamp(1, values.len() / 3);
    let mut order: Vec<usize> = (0..values.len()).collect();
    order.sort_by(|&a, &b| {
        values[a]
            .partial_cmp(&values[b])
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let keep = &order[drop_n..];
    if keep.is_empty() {
        return (plain_mean(), 0.0);
    }
    let mean = keep.iter().map(|index| values[*index]).sum::<f64>() / keep.len() as f64;
    let active = keep.iter().filter(|index| flags[**index]).count() as f64 / keep.len() as f64;
    (mean, active)
}

/// Насколько длина окна близка к середине выбранного диапазона.
///
/// Без этой добавки плотность речи всегда перевешивала: система выбирала
/// самые короткие окна (ровно жалоба владельца «выходит ~20 с»).
fn length_points(len: f64, min_len: f64, max_len: f64) -> f64 {
    if max_len >= crate::duration::UNLIMITED_MAX - 0.001 {
        // «Без ограничения»: длиннее — лучше, но не в ущерб содержанию.
        return 20.0 * (len / max_len.max(1.0)).clamp(0.0, 1.0).sqrt();
    }
    let half = (max_len - min_len) / 2.0;
    if half < 0.5 {
        return 10.0;
    }
    let mid = (min_len + max_len) / 2.0;
    let closeness = 1.0 - ((len - mid).abs() / half).min(1.0);
    14.0 * closeness
}

fn density_points(ratio: f64) -> f64 {
    ((ratio - 0.15) / 0.75).clamp(0.0, 1.0) * 100.0
}

fn volume_points(mean: f64, floor: f64, ceil: f64, basis: &str) -> f64 {
    let value = if basis == "audio" {
        (mean - (floor - 2.0)) / ((ceil - floor) + 4.0)
    } else {
        mean / ceil.max(1.0)
    };
    value.clamp(0.0, 1.0) * 100.0
}

fn rhythm_points(alternations_per_minute: f64) -> f64 {
    let a = alternations_per_minute;
    if a < 2.0 {
        30.0
    } else if a < 8.0 {
        30.0 + (a - 2.0) / 6.0 * 55.0
    } else if a <= 40.0 {
        100.0
    } else if a <= 80.0 {
        100.0 - (a - 40.0) / 40.0 * 30.0
    } else {
        60.0
    }
}

fn overlap_ratio(a: &Moment, b: &Moment) -> f64 {
    let intersection = (a.end.min(b.end) - a.start.max(b.start)).max(0.0);
    intersection / a.duration.min(b.duration).max(0.001)
}

fn round(value: f64, digits: i32) -> f64 {
    let factor = 10f64.powi(digits);
    (value * factor).round() / factor
}

fn percentile(values: &[f64], q: f64) -> f64 {
    if values.is_empty() {
        return 0.0;
    }
    let mut sorted: Vec<f64> = values.to_vec();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let index = (((sorted.len() - 1) as f64) * q.clamp(0.0, 1.0)).round() as usize;
    sorted[index.min(sorted.len() - 1)]
}

/// Непрерывные группы активных окон; короткие паузы до `max_gap` склеиваются.
fn groups_of(active: &[bool], max_gap: usize) -> Vec<(usize, usize)> {
    let mut groups: Vec<(usize, usize)> = Vec::new();
    let mut index = 0usize;
    while index < active.len() {
        if !active[index] {
            index += 1;
            continue;
        }
        let start = index;
        let mut end = index + 1;
        let mut gap = 0usize;
        while end < active.len() {
            if active[end] {
                gap = 0;
                end += 1;
            } else if gap < max_gap {
                gap += 1;
                end += 1;
            } else {
                break;
            }
        }
        groups.push((start, end));
        index = end;
    }
    groups
}

/// Разбор WAV от ffmpeg: PCM16, моно. Возвращает dBFS по окнам 0,5 с.
fn read_wav_levels(path: &Path) -> Result<Vec<f64>, String> {
    let file = File::open(path).map_err(|e| format!("не удалось открыть WAV: {e}"))?;
    let mut reader = BufReader::new(file);

    let mut riff = [0u8; 12];
    reader
        .read_exact(&mut riff)
        .map_err(|e| format!("не удалось прочитать заголовок WAV: {e}"))?;
    if &riff[0..4] != b"RIFF" || &riff[8..12] != b"WAVE" {
        return Err("ffmpeg вернул не RIFF/WAVE".to_string());
    }

    let mut fmt: Option<(u16, u16, u32, u16)> = None;
    let mut data_size: u64 = 0;

    loop {
        let mut header = [0u8; 8];
        if reader.read_exact(&mut header).is_err() {
            break;
        }
        let chunk_id = &header[0..4];
        let chunk_size = u32::from_le_bytes([header[4], header[5], header[6], header[7]]) as u64;

        if chunk_id == b"fmt " {
            if chunk_size < 16 {
                return Err("в WAV некорректный fmt-чанк".to_string());
            }
            let mut body = vec![0u8; chunk_size as usize];
            reader
                .read_exact(&mut body)
                .map_err(|e| format!("не удалось прочитать fmt-чанк: {e}"))?;
            let audio_format = u16::from_le_bytes([body[0], body[1]]);
            let channels = u16::from_le_bytes([body[2], body[3]]);
            let sample_rate = u32::from_le_bytes([body[4], body[5], body[6], body[7]]);
            let bits = u16::from_le_bytes([body[14], body[15]]);
            fmt = Some((audio_format, channels, sample_rate, bits));
            if chunk_size % 2 == 1 {
                let mut pad = [0u8; 1];
                let _ = reader.read_exact(&mut pad);
            }
        } else if chunk_id == b"data" {
            data_size = chunk_size;
            break;
        } else {
            let skip = chunk_size + (chunk_size % 2);
            let _ = io::copy(&mut reader.by_ref().take(skip), &mut io::sink());
        }
    }

    let (audio_format, channels, sample_rate, bits) =
        fmt.ok_or_else(|| "в WAV нет fmt-чанка".to_string())?;
    if audio_format != 1 || channels != 1 || bits != 16 {
        return Err(format!(
            "неподдерживаемый WAV: format={audio_format}, channels={channels}, bits={bits}"
        ));
    }
    if sample_rate == 0 {
        return Err("в WAV нулевая частота дискретизации".to_string());
    }

    let window_samples = (sample_rate as usize) / 2; // 0,5 с
    let mut levels: Vec<f64> = Vec::new();
    let mut sum_squares = 0.0f64;
    let mut samples_in_window = 0usize;
    let mut remaining = data_size;
    let mut buffer = [0u8; 8192];

    while remaining > 0 {
        let want = (buffer.len() as u64).min(remaining) as usize & !1;
        if want == 0 {
            break;
        }
        let read = match reader.read(&mut buffer[..want]) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) => return Err(format!("не удалось прочитать звук WAV: {e}")),
        };
        remaining = remaining.saturating_sub(read as u64);
        for pair in buffer[..read - (read % 2)].chunks_exact(2) {
            let sample = i16::from_le_bytes([pair[0], pair[1]]) as f64;
            sum_squares += sample * sample;
            samples_in_window += 1;
            if samples_in_window >= window_samples {
                levels.push(db_from_square_sum(sum_squares, samples_in_window));
                sum_squares = 0.0;
                samples_in_window = 0;
            }
        }
    }
    if samples_in_window >= window_samples / 10 {
        levels.push(db_from_square_sum(sum_squares, samples_in_window));
    }

    Ok(levels)
}

fn db_from_square_sum(sum_squares: f64, samples: usize) -> f64 {
    if samples == 0 {
        return -100.0;
    }
    let rms = (sum_squares / samples as f64).sqrt();
    if rms < 1e-9 {
        -100.0
    } else {
        (20.0 * (rms / 32768.0).log10()).clamp(-100.0, 0.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percentile_is_stable() {
        let values = vec![-60.0, -40.0, -20.0, -10.0];
        assert!((percentile(&values, 0.0) + 60.0).abs() < 0.001);
        assert!((percentile(&values, 1.0) + 10.0).abs() < 0.001);
    }

    #[test]
    fn loud_part_wins_for_audio() {
        let mut levels = vec![-10.0; 40]; // 20 секунд речи
        levels.extend(vec![-80.0; 40]); // 20 секунд тишины
        let moments = build_moments(&levels, 40.0, "audio");
        assert!(!moments.is_empty());
        assert!(moments.len() <= DEFAULT_TOP);
        for moment in &moments {
            assert!(moment.start >= 0.0);
            assert!(moment.end <= 40.001);
            assert!(moment.duration >= 0.5);
            assert!(moment.score >= 1 && moment.score <= 100);
            assert!(moment.start < 20.5, "момент из тишины: {moment:?}");
        }
    }

    #[test]
    fn short_video_is_inside_bounds() {
        let levels = vec![-20.0; 12];
        let moments = build_moments(&levels, 6.0, "audio");
        assert!(!moments.is_empty());
        for moment in &moments {
            assert!(moment.start >= 0.0);
            assert!(moment.end <= 6.001);
        }
    }

    #[test]
    fn silent_audio_gives_no_moments() {
        let levels = vec![-100.0; 40];
        assert!(build_moments(&levels, 20.0, "audio").is_empty());
    }

    #[test]
    fn long_group_is_cut_at_quiet_pause_not_mid_word() {
        // 120 секунд речи, провал громкости на 44,0–45,0 с — это и есть пауза.
        let mut levels = vec![-18.0; 240];
        for index in 88..90 {
            levels[index] = -45.0;
        }
        let limits = MomentLimits::new(30.0, 60.0).unwrap();

        let segments = segment_group(&levels, (0, 240), 120.0, 30.0, 60.0, -18.0);
        assert_eq!(segments.first().copied(), Some((0.0, 44.5)));

        let moments = build_moments_with(&levels, 120.0, "audio", limits, DEFAULT_TOP);
        assert!(!moments.is_empty());
        for moment in &moments {
            assert!(
                moment.duration <= 60.001,
                "максимум нарушен: {moment:?}"
            );
            assert!(
                moment.duration >= 29.999,
                "минимум нарушен: {moment:?}"
            );
        }
        assert!(
            moments
                .iter()
                .any(|moment| (moment.start - 44.5).abs() <= 1.5 || (moment.end - 44.5).abs() <= 1.5),
            "нет реза у паузы: {moments:?}"
        );
    }

    #[test]
    fn default_limits_give_thirty_to_ninety_not_twenty() {
        let levels = vec![-20.0; 1200]; // 10 минут ровной речи
        let moments = build_moments_with(&levels, 600.0, "audio", MomentLimits::default(), DEFAULT_TOP);
        assert!(!moments.is_empty());
        for moment in &moments {
            assert!(moment.duration >= 29.99, "короткий клип: {moment:?}");
            assert!(moment.duration <= 90.001, "длинный клип: {moment:?}");
        }
        assert!(
            moments.iter().any(|moment| moment.duration > 20.0),
            "моменты по 20 с — жалоба владельца не исправлена"
        );
    }

    /// Перекрытие любой пары клипов — не больше 0.85, старты разные.
    /// Проверяется на полном списке («все найденные»), а не на первых восьми.
    fn assert_not_duplicates(moments: &[Moment]) {
        for (index, first) in moments.iter().enumerate() {
            for second in &moments[index + 1..] {
                let intersection =
                    (first.end.min(second.end) - first.start.max(second.start)).max(0.0);
                let ratio = intersection / first.duration.min(second.duration).max(0.001);
                assert!(
                    ratio <= 0.85 + 0.001,
                    "похожие клипы: {first:?} и {second:?}"
                );
                assert!(
                    (first.start - second.start).abs() >= 0.5 - 0.001,
                    "одинаковый старт: {first:?} и {second:?}"
                );
            }
        }
    }

    #[test]
    fn selected_moments_are_not_near_duplicates() {
        let levels = vec![-20.0; 1200]; // 10 минут
        let moments = build_moments_with(
            &levels,
            600.0,
            "audio",
            MomentLimits::default(),
            DEFAULT_TOP,
        );
        assert!(moments.len() >= 3, "слишком мало моментов: {moments:?}");
        assert_not_duplicates(&moments);
    }

    #[test]
    fn top_zero_returns_all_found_but_not_more_than_hard_limit() {
        assert_eq!(normalize_top(0), HARD_TOP);
        assert_eq!(normalize_top(5), 5);
        assert_eq!(normalize_top(HARD_TOP + 50), HARD_TOP);

        let levels = vec![-20.0; 1200]; // 10 минут ровной речи
        let candidates = build_candidates(&levels, 600.0, "audio", MomentLimits::default());
        let all = build_moments_with(&levels, 600.0, "audio", MomentLimits::default(), 0);

        assert!(!all.is_empty());
        assert_eq!(all.len(), candidates.len().min(HARD_TOP));
        assert!(all.len() <= HARD_TOP);
        assert!(
            all.len() > 8,
            "старый потолок в 8 моментов вернулся: {}",
            all.len()
        );
        assert_not_duplicates(&all);

        // «Все найденные» на длинном исходнике тоже не пробивает предохранитель.
        let long = vec![-20.0; 6000]; // 50 минут
        let long_all = build_moments_with(&long, 3000.0, "audio", MomentLimits::default(), 0);
        assert!(long_all.len() <= HARD_TOP, "предохранитель 100 нарушен");
    }

    #[test]
    fn top_five_returns_at_most_five() {
        let levels = vec![-20.0; 1200];
        let five = build_moments_with(&levels, 600.0, "audio", MomentLimits::default(), 5);
        assert!(five.len() <= 5, "top=5 вернул {} моментов", five.len());
        assert!(!five.is_empty(), "на 10 минутах должны найтись 5 моментов");
        assert_not_duplicates(&five);
    }

    #[test]
    fn small_top_stays_in_the_strict_diversity_tier() {
        // Первые N берутся из строгого прохода (перекрытие ≤ 0.70): при малом
        // числе клипов «почти одинаковые» попадать не должны.
        let levels = vec![-20.0; 1200]; // 10 минут ровной речи
        let five = build_moments_with(&levels, 600.0, "audio", MomentLimits::default(), 5);
        assert_eq!(five.len(), 5, "должно найтись пять разных кандидатов");
        for (index, first) in five.iter().enumerate() {
            for second in &five[index + 1..] {
                let intersection =
                    (first.end.min(second.end) - first.start.max(second.start)).max(0.0);
                let ratio = intersection / first.duration.min(second.duration).max(0.001);
                assert!(
                    ratio <= 0.70 + 0.001,
                    "в первых пяти почти одинаковые клипы: {first:?} и {second:?}"
                );
            }
        }
    }

    #[test]
    fn bigger_top_only_extends_the_same_list() {
        // Обрезка — префикс: интерфейс может пересчитывать показ из `pool`
        // без повторного анализа и получить ровно то же, что запрос с `top`.
        let levels = vec![-20.0; 1200];
        let all = build_moments_with(&levels, 600.0, "audio", MomentLimits::default(), 0);
        for top in [5usize, 20, 30, 50] {
            let slice = build_moments_with(&levels, 600.0, "audio", MomentLimits::default(), top);
            assert_eq!(slice.len(), all.len().min(top), "top={top}");
            for (part, whole) in slice.iter().zip(all.iter()) {
                assert!((part.start - whole.start).abs() < 0.001, "top={top}");
                assert!((part.end - whole.end).abs() < 0.001, "top={top}");
                assert_eq!(part.score, whole.score, "top={top}");
            }
        }
    }

    #[test]
    fn unlimited_allows_long_clips_up_to_fifteen_minutes() {
        let levels = vec![-20.0; 1200]; // 10 минут
        let moments = build_moments_with(
            &levels,
            600.0,
            "audio",
            MomentLimits::unlimited(),
            DEFAULT_TOP,
        );
        assert!(!moments.is_empty());
        assert!(
            moments.iter().any(|moment| moment.duration > 300.0),
            "без ограничения должен быть длинный клип: {moments:?}"
        );
        for moment in &moments {
            assert!(moment.duration <= 900.001, "больше 15 минут: {moment:?}");
        }
    }

    #[test]
    fn groups_merge_small_gaps() {
        let active = vec![true, true, false, true, true, false, false, false];
        let groups = groups_of(&active, 1);
        assert_eq!(groups, vec![(0, 6)]);

        let strict = groups_of(&active, 0);
        assert_eq!(strict, vec![(0, 2), (3, 5)]);
    }

    #[test]
    fn speech_scoring_boosts_hook_and_penalizes_ads() {
        let base = vec![
            Moment {
                id: 0,
                start: 0.0,
                end: 20.0,
                duration: 20.0,
                score: 60,
                loudness: -18.0,
                speech_ratio: 0.85,
                basis: "audio".into(),
                hook: None,
                reason: None,
            },
            Moment {
                id: 1,
                start: 30.0,
                end: 50.0,
                duration: 20.0,
                score: 65,
                loudness: -18.0,
                speech_ratio: 0.85,
                basis: "audio".into(),
                hook: None,
                reason: None,
            },
        ];
        let cues = vec![
            crate::subs::Cue {
                start: 1.0,
                end: 18.0,
                text: "Почему 90% людей теряют деньги на ошибке? Это страшный провал!".into(),
                words: Vec::new(),
            },
            crate::subs::Cue {
                start: 31.0,
                end: 49.0,
                text: "И вот промокод на скидку по ссылке в описании от нашего спонсора".into(),
                words: Vec::new(),
            },
        ];
        let ranked = enrich_with_cues(base, &cues);
        assert_eq!(ranked[0].start, 0.0, "момент с хуком должен обогнать рекламу");
        assert!(ranked[0].score > ranked[1].score + 20);
        assert_eq!(ranked[0].basis, "speech");
        assert!(ranked[0].hook.as_deref().unwrap_or("").contains("Почему"));
        assert!(ranked[0].reason.as_deref().unwrap_or("").contains("сильный хук"));
        assert!(ranked[1].reason.as_deref().unwrap_or("").contains("реклам"));
    }
}
