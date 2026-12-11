//! CLI-режим для проверки без GUI:
//! `viralcut2 --selftest <video.mp4> [--min-len 30 --max-len 90] [--subs]`,
//! `viralcut2 --url <ссылка> [--quality 720] [--outdir /tmp/vc-dl]`.

use crate::analyze;
use crate::duration::MomentLimits;
use crate::export::{self, ExportOptions, Format, SubtitleOptions};
use crate::ffmpeg::Toolchain;
use crate::media;
use crate::resources::ResourceLimit;
use crate::subs;
use crate::ytdlp::{self, DownloadRequest};
use std::path::{Path, PathBuf};

const USAGE: &str = "\
ViralCut2 — самопроверка без графического интерфейса

  viralcut2 --selftest <video> [параметры]
  viralcut2 --url <ссылка> [параметры скачивания]

Параметры анализа и нарезки:
  --top <n>                сколько моментов показать: 0 — все найденные
                           (не больше 100), по умолчанию 20
  --min-len <с>            минимум длины клипа (по умолчанию 30)
  --max-len <с>            максимум длины клипа (по умолчанию 90)
  --len <пресет>           30-90 (по умолчанию) | 15-30 | 30-60 | 60-90 | 90-180 | unlimited
  --format 9:16|1:1|16:9   формат клипа (по умолчанию 9:16)
  --second <video>         второе видео (нижняя половина 9:16 или PiP)
  --banner <png>           PNG-баннер с прозрачностью
  --banner-x <процент>     центр баннера по X, 0–100 (по умолчанию 50)
  --banner-y <процент>     центр баннера по Y, 0–100 (по умолчанию 86)
  --index <n>              какой момент экспортировать, с 0 (по умолчанию 0)
  --all                    экспортировать все найденные моменты
  --outdir <папка>         куда писать (по умолчанию /tmp/viralcut2-selftest)
  --limit <20-100>         лимит ресурсов: потоки ffmpeg и nice

Субтитры (только с --selftest):
  --subs                   распознать речь и вжечь субтитры в клипы
  --lang auto|ru|en        язык речи (по умолчанию auto)
  --sub-size <px>          размер шрифта в пикселях (по умолчанию 84)
  --sub-y <процент>        позиция по Y (по умолчанию 60, не ниже безопасной зоны)
  --sub-color <#RRGGBB>    цвет текста (по умолчанию #FFFFFF)
  --sub-outline <px>       обводка (по умолчанию 2,5)
  --sub-style <id>         стиль: classic|dense|karaoke|kinetic|hand|neon|
                           meme|plate|stroke|shadow|caps|minimal

Скачивание:
  --url <ссылка>           скачать видео через yt-dlp
  --quality 1080|720|480   максимальная высота кадра (по умолчанию 1080)
  --cookies <файл>         cookies.txt для площадок, требующих вход
  --cookies-from-browser B браузер: chrome, safari, firefox, edge, brave

  -h, --help               эта справка

Код возврата: 0 — успех, 1 — ошибка.";

struct Options {
    mode: Mode,
    source: Option<PathBuf>,
    format: Format,
    index: usize,
    all: bool,
    banner: Option<PathBuf>,
    banner_x: f64,
    banner_y: f64,
    second: Option<PathBuf>,
    outdir: PathBuf,
    min_len: Option<f64>,
    max_len: Option<f64>,
    preset: Option<String>,
    top: usize,
    subs: bool,
    lang: String,
    sub_size: u32,
    sub_y: f64,
    sub_color: String,
    sub_outline: f64,
    sub_style: String,
    limit: Option<u32>,
    url: Option<String>,
    quality: u32,
    cookies: Option<PathBuf>,
    cookies_from_browser: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Mode {
    SelfTest,
    Download,
}

pub fn run(args: &[String]) -> i32 {
    if args.iter().any(|arg| arg == "--help" || arg == "-h") {
        println!("{USAGE}");
        return 0;
    }
    match run_inner(args) {
        Ok(()) => 0,
        Err(err) => {
            eprintln!("Ошибка: {err}");
            1
        }
    }
}

fn run_inner(args: &[String]) -> Result<(), String> {
    let options = parse_args(args)?;
    match options.mode {
        Mode::SelfTest => run_selftest(&options),
        Mode::Download => run_download(&options),
    }
}

fn run_selftest(options: &Options) -> Result<(), String> {
    let limit = ResourceLimit::from_option(options.limit)?;
    let toolchain = Toolchain::discover_with(limit)?;
    let limits = options.limits()?;
    let source = options
        .source
        .as_ref()
        .ok_or_else(|| "--selftest требует путь к видеофайлу".to_string())?;

    let mut last_percent = -100.0f64;
    let mut last_message = String::new();
    let mut progress = |percent: f64, message: &str| {
        if message != last_message || percent - last_percent >= 10.0 {
            println!("  … {message} · {percent:.0}%");
            last_percent = percent;
            last_message = message.to_string();
        }
    };

    let analysis = analyze::analyze(&toolchain, source, limits, options.top, &mut progress)?;
    println!();
    println!("ViralCut2 · v1.0.2 · самопроверка");
    println!("Источник: {}", analysis.media.path);
    println!(
        "Длительность: {:.2} с · {}×{} · {:.2} fps · звук: {}",
        analysis.media.duration,
        analysis.media.width,
        analysis.media.height,
        analysis.media.fps,
        if analysis.media.has_audio {
            analysis
                .media
                .audio_codec
                .clone()
                .unwrap_or_else(|| "есть".to_string())
        } else {
            "нет".to_string()
        }
    );
    println!(
        "Режим анализа: {}",
        match analysis.basis.as_str() {
            "audio" => "RMS по звуку (моно-WAV 16 кГц, окна 0,5 с)",
            _ => "движение кадра (в исходнике нет звука)",
        }
    );
    let (effective_min, effective_max) = limits.effective(analysis.media.duration);
    println!(
        "Длина клипа: {} (запрошено {:.0}–{:.0} с; для этого файла {:.1}–{:.1} с)",
        limits.label(),
        limits.min,
        limits.max,
        effective_min,
        effective_max
    );
    println!(
        "Ресурсы: {} потоков ffmpeg, nice {}",
        limit.threads(),
        limit.nice_level()
    );
    if let Some(notice) = &analysis.notice {
        println!("Примечание: {notice}");
    }
    println!(
        "Найдено {}, показано {} (--top {})",
        analysis.found,
        analysis.returned,
        top_label(options.top)
    );
    if analysis.found > analysis.pool.len() {
        println!(
            "В список для интерфейса попало {} из {} — сработал предохранитель {}",
            analysis.pool.len(),
            analysis.found,
            analyze::HARD_TOP
        );
    }
    println!("Моменты:");
    for (position, moment) in analysis.moments.iter().enumerate() {
        println!(
            "  {}. {}–{} · {:.1} с · оценка {}/100 · плотность {:.0}%",
            position + 1,
            timecode(moment.start),
            timecode(moment.end),
            moment.duration,
            moment.score,
            moment.speech_ratio * 100.0
        );
    }

    // Жёсткая проверка: ни один момент не выходит за границы.
    for moment in &analysis.moments {
        if !limits.contains(moment.duration, analysis.media.duration) {
            return Err(format!(
                "момент {}–{} длиной {:.1} с выходит за границы {:.1}–{:.1} с",
                timecode(moment.start),
                timecode(moment.end),
                moment.duration,
                effective_min,
                effective_max
            ));
        }
    }
    println!(
        "Проверка длительности: все моменты в пределах {:.1}–{:.1} с для этого файла",
        effective_min, effective_max
    );

    let selected = if options.all {
        analysis.moments.clone()
    } else {
        let moment = analysis.moments.get(options.index).ok_or_else(|| {
            format!(
                "момент с индексом {} не найден (всего {})",
                options.index,
                analysis.moments.len()
            )
        })?;
        vec![moment.clone()]
    };

    // Субтитры: заранее распознаём весь исходник, в клипы режем уже SRT.
    let mut srt_path: Option<String> = None;
    if options.subs {
        if !analysis.media.has_audio {
            return Err("субтитры требуют звуковой дорожки, а в исходнике её нет".to_string());
        }
        let lang = subs::normalize_lang(&options.lang)?;
        println!("\nРаспознавание речи ({lang})…");
        let transcript = subs::transcribe(&toolchain, source, &lang, &mut progress)?;
        println!(
            "SRT: {} · реплик: {} · из кэша: {}{}",
            transcript.srt_path,
            transcript.segments,
            if transcript.cached { "да" } else { "нет" },
            ""
        );
        println!("Первые строки:");
        for line in &transcript.lines {
            println!("  «{line}»");
        }
        srt_path = Some(transcript.srt_path.clone());
    }

    println!(
        "\nЭкспорт: {} → {}",
        options.format.label(),
        options.outdir.display()
    );
    let request = ExportOptions {
        input: source.to_string_lossy().into_owned(),
        project: "selftest".to_string(),
        format: options.format.label().to_string(),
        moments: selected,
        second_video: options
            .second
            .as_ref()
            .map(|path| path.to_string_lossy().into_owned()),
        composition: String::new(),
        banner: options
            .banner
            .as_ref()
            .map(|path| path.to_string_lossy().into_owned()),
        banner_x: options.banner_x,
        banner_y: options.banner_y,
        banner_scale: 40.0,
        output_dir: Some(options.outdir.to_string_lossy().into_owned()),
        resource_percent: options.limit,
        encoder: None,
        crop_track: false,
        crop_x: 50.0,
        crop_y: 50.0,
        crop_zoom: 100.0,
        crop_smooth: 70.0,
        crop_dead_zone: 8.0,
        second_random_offset: false,
        hook_enabled: false,
        hook_duration: 3.0,
        hook_y: 18.0,
        speed: 1.0,
        music_path: None,
        music_volume: 22.0,
        music_ducking: true,
        trim_silence: false,
        named_files: false,
        generate_covers: false,
        clip_subs: Default::default(),
        subs: SubtitleOptions {
            enabled: options.subs,
            srt: srt_path.clone(),
            lang: options.lang.clone(),
            size: options.sub_size,
            x_percent: subs::default_x(),
            y_percent: options.sub_y,
            color: options.sub_color.clone(),
            outline: options.sub_outline,
            style_id: options.sub_style.clone(),
            font: String::new(),
            uppercase: false,
            karaoke: false,
        },
    };

    let mut export_progress = |tick: export::ExportTick| {
        if tick.clip_percent >= 99.9 {
            println!(
                "  … экспорт {} из {} · 100%",
                tick.completed + 1,
                tick.total
            );
        }
    };
    let result = export::export(&toolchain, &request, &mut export_progress)?;

    for file in &result.files {
        println!(
            "Готово: {} · {} Б ({})",
            file.path,
            file.size_bytes,
            human_size(file.size_bytes)
        );
    }
    println!("Папка: {}", result.folder);
    if options.subs {
        if let Some(path) = &result.srt_path {
            println!("Субтитры (SRT): {path}");
        }
        println!(
            "Субтитры вжаты в {} из {} клипов",
            result.subtitled_clips,
            result.files.len()
        );
        if result.subtitled_clips == 0 {
            println!("  Примечание: в выбранных клипах нет реплик — вероятно, там тишина или музыка.");
        }
    }

    if let Some(first) = result.files.first() {
        let info = media::probe(&toolchain, Path::new(&first.path))?;
        println!(
            "Проверка ffprobe: {}×{} · {} · {} · {:.2} fps · звук: {}",
            info.width,
            info.height,
            info.video_codec,
            info.pix_fmt.clone().unwrap_or_else(|| "?".to_string()),
            info.fps,
            if info.has_audio { "есть" } else { "нет" }
        );
        if info.width != options.format.dims().0 || info.height != options.format.dims().1 {
            return Err(format!(
                "размер результата {}×{} не совпал с ожидаемым {}×{}",
                info.width,
                info.height,
                options.format.dims().0,
                options.format.dims().1
            ));
        }
        if first.size_bytes < 100 * 1024 {
            return Err(format!(
                "файл слишком мал: {} Б (ожидалось больше 100 КБ)",
                first.size_bytes
            ));
        }
    }

    Ok(())
}

fn run_download(options: &Options) -> Result<(), String> {
    let limit = ResourceLimit::from_option(options.limit)?;
    let toolchain = Toolchain::discover_with(limit)?;
    let url = options
        .url
        .clone()
        .ok_or_else(|| "--url требует ссылку".to_string())?;
    let request = DownloadRequest {
        url: ytdlp::validate_url(&url)?,
        quality: ytdlp::validate_quality(options.quality)?,
        cookies_from_browser: options.cookies_from_browser.clone(),
        cookies: options.cookies.clone(),
        outdir: options.outdir.clone(),
    };

    println!(
        "Скачивание: {} · до {}p · папка {}",
        request.url,
        request.quality,
        request.outdir.display()
    );
    let mut last = -100.0f64;
    let mut progress = |percent: f64, message: &str| {
        if percent - last >= 5.0 || percent >= 99.0 {
            println!("  … {message} · {percent:.0}%");
            last = percent;
        }
    };
    let result = ytdlp::download(&toolchain, &request, &mut progress)?;
    println!(
        "Скачано: {} · {} Б ({})",
        result.path,
        result.size_bytes,
        human_size(result.size_bytes)
    );

    let info = media::probe(&toolchain, Path::new(&result.path))?;
    println!(
        "Проверка ffprobe: {}×{} · {:.1} с · {} · звук: {}",
        info.width,
        info.height,
        info.duration,
        info.video_codec,
        if info.has_audio { "есть" } else { "нет" }
    );
    Ok(())
}

fn parse_args(args: &[String]) -> Result<Options, String> {
    let has_download = args.iter().any(|arg| arg == "--url");
    let mode = if has_download {
        Mode::Download
    } else {
        Mode::SelfTest
    };

    let selftest_at = args.iter().position(|arg| arg == "--selftest");
    let source = match selftest_at {
        Some(position) => args[position + 1..]
            .first()
            .filter(|arg| !arg.starts_with("--"))
            .map(PathBuf::from),
        None => None,
    };

    let mut options = Options {
        mode,
        source,
        format: Format::Vertical,
        index: 0,
        all: false,
        banner: None,
        banner_x: 50.0,
        banner_y: 86.0,
        second: None,
        outdir: PathBuf::from("/tmp/viralcut2-selftest"),
        min_len: None,
        max_len: None,
        preset: None,
        top: analyze::DEFAULT_TOP,
        subs: false,
        lang: "auto".to_string(),
        sub_size: subs::DEFAULT_SIZE_PX,
        sub_y: subs::DEFAULT_Y_PERCENT,
        sub_color: subs::DEFAULT_COLOR.to_string(),
        sub_outline: subs::DEFAULT_OUTLINE_PX,
        sub_style: "classic".to_string(),
        limit: None,
        url: None,
        quality: 1080,
        cookies_from_browser: None,
        cookies: None,
    };

    let mut index = 0usize;
    while index < args.len() {
        let flag = args[index].as_str();
        match flag {
            "--selftest" => {
                if args.get(index + 1).map_or(false, |next| !next.starts_with("--")) {
                    index += 1; // путь к источнику уже разобран
                }
            }
            "--url" => {
                let value = next_value(args, &mut index, flag)?;
                options.url = Some(value);
            }
            "--format" => {
                let value = next_value(args, &mut index, flag)?;
                options.format = Format::parse(&value)?;
            }
            "--banner" => {
                let value = next_value(args, &mut index, flag)?;
                options.banner = Some(PathBuf::from(value));
            }
            "--banner-x" => {
                let value = next_value(args, &mut index, flag)?;
                options.banner_x = parse_number(&value, flag)?;
            }
            "--banner-y" => {
                let value = next_value(args, &mut index, flag)?;
                options.banner_y = parse_number(&value, flag)?;
            }
            "--second" => {
                let value = next_value(args, &mut index, flag)?;
                options.second = Some(PathBuf::from(value));
            }
            "--index" => {
                let value = next_value(args, &mut index, flag)?;
                options.index = value
                    .parse::<usize>()
                    .map_err(|_| format!("--index: ожидалось целое число, получено «{value}»"))?;
            }
            "--all" => options.all = true,
            "--outdir" => {
                let value = next_value(args, &mut index, flag)?;
                options.outdir = PathBuf::from(value);
            }
            "--top" => {
                let value = next_value(args, &mut index, flag)?;
                options.top = value
                    .trim()
                    .parse::<usize>()
                    .map_err(|_| format!("--top: ожидалось число 0–100, получено «{value}»"))?;
            }
            "--min-len" => {
                let value = next_value(args, &mut index, flag)?;
                options.min_len = Some(parse_number(&value, flag)?);
            }
            "--max-len" => {
                let value = next_value(args, &mut index, flag)?;
                options.max_len = Some(parse_number(&value, flag)?);
            }
            "--len" => {
                let value = next_value(args, &mut index, flag)?;
                options.preset = Some(value);
            }
            "--subs" => options.subs = true,
            "--lang" => {
                let value = next_value(args, &mut index, flag)?;
                options.lang = subs::normalize_lang(&value)?;
            }
            "--sub-size" => {
                let value = next_value(args, &mut index, flag)?;
                options.sub_size = value
                    .parse::<u32>()
                    .map_err(|_| format!("--sub-size: ожидалось число, получено «{value}»"))?;
            }
            "--sub-y" => {
                let value = next_value(args, &mut index, flag)?;
                options.sub_y = parse_number(&value, flag)?;
            }
            "--sub-color" => options.sub_color = next_value(args, &mut index, flag)?,
            "--sub-outline" => {
                let value = next_value(args, &mut index, flag)?;
                options.sub_outline = parse_number(&value, flag)?;
            }
            "--sub-style" => {
                let value = next_value(args, &mut index, flag)?;
                options.sub_style = subs::normalize_style_id(&value)?;
            }
            "--limit" => {
                let value = next_value(args, &mut index, flag)?;
                let percent = value
                    .parse::<u32>()
                    .map_err(|_| format!("--limit: ожидалось число 20–100, получено «{value}»"))?;
                ResourceLimit::new(percent)?;
                options.limit = Some(percent);
            }
            "--quality" => {
                let value = next_value(args, &mut index, flag)?;
                options.quality = ytdlp::validate_quality(
                    value
                        .parse::<u32>()
                        .map_err(|_| format!("--quality: ожидалось число, получено «{value}»"))?,
                )?;
            }
            "--cookies-from-browser" => {
                let value = next_value(args, &mut index, flag)?;
                options.cookies_from_browser = Some(value);
            }
            "--cookies" => {
                let value = next_value(args, &mut index, flag)?;
                options.cookies = Some(PathBuf::from(value));
            }
            other => return Err(format!("неизвестный параметр: {other}")),
        }
        index += 1;
    }

    if mode == Mode::SelfTest && options.source.is_none() {
        return Err("--selftest требует путь к видеофайлу".to_string());
    }
    if mode == Mode::Download && options.url.is_none() {
        return Err("--url требует ссылку".to_string());
    }
    // Проверяем границы сразу, не дожидаясь анализа.
    options.limits()?;
    Ok(options)
}

impl Options {
    fn limits(&self) -> Result<MomentLimits, String> {
        match (self.min_len, self.max_len) {
            (Some(min), Some(max)) => MomentLimits::new(min, max),
            (Some(_), None) | (None, Some(_)) => {
                Err("укажите обе границы: --min-len и --max-len".to_string())
            }
            (None, None) => match &self.preset {
                Some(preset) => MomentLimits::from_preset(preset),
                None => Ok(MomentLimits::default()),
            },
        }
    }
}

/// Подпись лимита для вывода: «0» печатаем как «все найденные».
fn top_label(top: usize) -> String {
    if top == 0 {
        format!("все найденные, до {}", analyze::HARD_TOP)
    } else if top > analyze::HARD_TOP {
        format!("{top} → {}", analyze::HARD_TOP)
    } else {
        top.to_string()
    }
}

fn next_value(rest: &[String], index: &mut usize, flag: &str) -> Result<String, String> {
    *index += 1;
    rest.get(*index)
        .cloned()
        .ok_or_else(|| format!("{flag} требует значение"))
}

fn parse_number(raw: &str, flag: &str) -> Result<f64, String> {
    raw.trim()
        .replace(',', ".")
        .parse::<f64>()
        .map_err(|_| format!("{flag}: ожидалось число, получено «{raw}»"))
}

fn timecode(seconds: f64) -> String {
    let total = seconds.max(0.0);
    let minutes = (total / 60.0).floor() as u64;
    let tail = total - minutes as f64 * 60.0;
    format!("{minutes:02}:{tail:04.1}")
}

fn human_size(bytes: u64) -> String {
    if bytes >= 1024 * 1024 {
        format!("{:.1} МБ", bytes as f64 / (1024.0 * 1024.0))
    } else {
        format!("{:.0} КБ", bytes as f64 / 1024.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timecode_formats() {
        assert_eq!(timecode(8.0), "00:08.0");
        assert_eq!(timecode(75.4), "01:15.4");
    }

    #[test]
    fn parses_selftest_flags() {
        let args = vec![
            "--selftest".to_string(),
            "/tmp/a.mp4".to_string(),
            "--format".to_string(),
            "1:1".to_string(),
            "--all".to_string(),
        ];
        let options = parse_args(&args).expect("аргументы должны разбираться");
        assert_eq!(options.mode, Mode::SelfTest);
        assert_eq!(options.source, Some(PathBuf::from("/tmp/a.mp4")));
        assert_eq!(options.format, Format::Square);
        assert!(options.all);
        assert_eq!(options.limits().unwrap().max, 90.0);
    }

    #[test]
    fn parses_top_flag() {
        let default = vec!["--selftest".to_string(), "/tmp/a.mp4".to_string()];
        assert_eq!(
            parse_args(&default).unwrap().top,
            analyze::DEFAULT_TOP,
            "по умолчанию должно быть 20, а не 8"
        );

        let all = vec![
            "--selftest".to_string(),
            "/tmp/a.mp4".to_string(),
            "--top".to_string(),
            "0".to_string(),
        ];
        assert_eq!(parse_args(&all).unwrap().top, 0);

        let thirty = vec![
            "--selftest".to_string(),
            "/tmp/a.mp4".to_string(),
            "--top".to_string(),
            "30".to_string(),
        ];
        assert_eq!(parse_args(&thirty).unwrap().top, 30);

        let bad = vec![
            "--selftest".to_string(),
            "/tmp/a.mp4".to_string(),
            "--top".to_string(),
            "abc".to_string(),
        ];
        assert!(parse_args(&bad).is_err());

        assert_eq!(top_label(0), format!("все найденные, до {}", analyze::HARD_TOP));
        assert_eq!(top_label(30), "30");
    }

    #[test]
    fn parses_length_and_subtitle_flags() {
        let args = vec![
            "--selftest".to_string(),
            "/tmp/a.mp4".to_string(),
            "--min-len".to_string(),
            "60".to_string(),
            "--max-len".to_string(),
            "90".to_string(),
            "--subs".to_string(),
            "--lang".to_string(),
            "ru".to_string(),
            "--sub-y".to_string(),
            "55".to_string(),
            "--limit".to_string(),
            "50".to_string(),
        ];
        let options = parse_args(&args).expect("аргументы должны разбираться");
        let limits = options.limits().unwrap();
        assert!((limits.min - 60.0).abs() < 0.001);
        assert!((limits.max - 90.0).abs() < 0.001);
        assert!(options.subs);
        assert_eq!(options.lang, "ru");
        assert!((options.sub_y - 55.0).abs() < 0.001);
        assert_eq!(options.limit, Some(50));
    }

    #[test]
    fn parses_download_mode_without_selftest() {
        let args = vec![
            "--url".to_string(),
            "https://youtu.be/x".to_string(),
            "--quality".to_string(),
            "720".to_string(),
            "--outdir".to_string(),
            "/tmp/vc-dl".to_string(),
        ];
        let options = parse_args(&args).expect("аргументы должны разбираться");
        assert_eq!(options.mode, Mode::Download);
        assert_eq!(options.quality, 720);
        assert_eq!(options.url.as_deref(), Some("https://youtu.be/x"));
    }

    #[test]
    fn rejects_bad_numbers_and_unknown_flags() {
        let bad = vec![
            "--selftest".to_string(),
            "/tmp/a.mp4".to_string(),
            "--min-len".to_string(),
            "abc".to_string(),
        ];
        assert!(parse_args(&bad).is_err());

        let unknown = vec![
            "--selftest".to_string(),
            "/tmp/a.mp4".to_string(),
            "--no-such-flag".to_string(),
        ];
        assert!(parse_args(&unknown).is_err());

        let half = vec![
            "--selftest".to_string(),
            "/tmp/a.mp4".to_string(),
            "--min-len".to_string(),
            "30".to_string(),
        ];
        assert!(parse_args(&half).is_err());
    }
}
