import { useEffect, useRef, useState } from 'react';
import {
  Check,
  ClipboardPaste,
  Clock,
  FolderOpen,
  Link2,
  Pause,
  Play,
  Scissors,
  Trash2,
  TriangleAlert,
  Upload,
} from 'lucide-react';

import { CompositionPlayer, type CompositionPlayerHandle } from '@/components/CompositionPlayer';
import { invoke, isTauri } from '@/lib/tauri';
import { awaitJobDone, onJob } from '@/lib/jobs';
import { deleteProject, listProjects, type RecentProject } from '@/lib/project';
import { useSession } from '@/state';
import { basename, fmtBytes, fmtClock } from '@/lib/format';
import { useMomentFrame } from './useMomentFrame';
import { cn } from '@/lib/utils';
import type { DownloadedClip, PickedMedia, Source } from '@/types';

const QUALITIES = [1080, 720, 480] as const;
type Quality = (typeof QUALITIES)[number];

const BROWSERS = [
  { id: 'none', label: 'Без браузера' },
  { id: 'chrome', label: 'Chrome' },
  { id: 'safari', label: 'Safari' },
  { id: 'firefox', label: 'Firefox' },
  { id: 'edge', label: 'Edge' },
  { id: 'brave', label: 'Brave' },
] as const;

const PLATFORM_CHIPS = [
  { id: 'youtube', label: 'YouTube', hint: 'youtube.com/watch?v=…' },
  { id: 'twitch', label: 'Twitch', hint: 'twitch.tv/videos/…' },
  { id: 'tiktok', label: 'TikTok', hint: 'tiktok.com/@user/video/…' },
  { id: 'vk', label: 'VK', hint: 'vk.com/video-…' },
  { id: 'file', label: 'Файл', hint: 'Выберите файл с диска или перетащите сюда' },
];

export function SourceStage({
  active = true,
  onMoments,
  onEditor,
}: {
  active?: boolean;
  onMoments: () => void;
  onEditor: () => void;
}) {
  const s = useSession();
  const [platform, setPlatform] = useState('youtube');
  const [url, setUrl] = useState('');
  const [quality, setQuality] = useState<Quality>(1080);
  const [browser, setBrowser] = useState('none');
  const [busy, setBusy] = useState(false);
  const [percent, setPercent] = useState(0);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [recents, setRecents] = useState<RecentProject[]>(() => listProjects());
  const [showPlayer, setShowPlayer] = useState(true);
  const [playing, setPlaying] = useState(false);
  const srcPlayerRef = useRef<CompositionPlayerHandle | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  /* Обновляем список недавних проектов при каждом возврате на шаг «Источник» или сбросе проекта. */
  useEffect(() => {
    if (active) {
      setRecents(listProjects());
    }
  }, [active, s.source?.path]);

  const sourceFrame = useMomentFrame(s.source?.path ?? null, 1.5);

  const choose = (path: string, info: Source['info'], title?: string) => {
    s.chooseSource({ path, info, title, sizeBytes: info.sizeBytes });
    setPercent(0);
    setError(null);
  };

  const pickFile = async () => {
    if (!isTauri()) {
      setError('Выбор файла доступен только в приложении');
      return;
    }
    try {
      const picked = await invoke<PickedMedia>('pick_source');
      if (!picked) return;
      choose(picked.path, picked.info);
      setMessage(`Файл выбран: ${basename(picked.path)}`);
    } catch (e) {
      setError(String(e));
    }
  };

  /* Перетаскивание файла — нативное событие Tauri. */
  useEffect(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | undefined;
    void (async () => {
      const { getCurrentWebview } = await import('@tauri-apps/api/webview');
      unlisten = await getCurrentWebview().onDragDropEvent(async event => {
        const payload = event.payload as { type: string; paths?: string[] };
        if (payload.type !== 'drop' || !payload.paths?.length) return;
        const path = payload.paths[0];
        try {
          const info = await invoke<PickedMedia['info'] | null>('probe_media', { path });
          if (!info) throw new Error('не удалось прочитать файл');
          choose(path, info, basename(path));
        } catch (e) {
          setError(String(e));
        }
      });
    })();
    return () => unlisten?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const download = async () => {
    if (!url.trim()) {
      setError('Вставьте ссылку на видео');
      return;
    }
    if (!isTauri()) {
      setError('Скачивание работает в приложении — в браузере ядро недоступно');
      return;
    }
    setBusy(true);
    setError(null);
    setPercent(0);
    setMessage('Подключаюсь к источнику…');
    let cookies = s.settings.cookiesPath;
    if (cookies) {
      const exists = await invoke<boolean>('path_exists', { path: cookies }).catch(() => false);
      if (!exists) {
        s.clearCookies();
        setMessage('Файл cookies не найден — качаю без него');
        cookies = null;
      }
    }
    try {
      await invoke('start_download', {
        url: url.trim(),
        quality,
        cookies,
        cookiesFromBrowser: browser === 'none' ? null : browser,
        outdir: null,
        resourcePercent: s.settings.limit,
      });
      const off = onJob(job => {
        if (job.phase === 'download' && !job.done) {
          setPercent(job.percent || 0);
          if (job.message) setMessage(job.message);
        }
      });
      try {
        const job = await awaitJobDone();
        if (job.error) throw new Error(job.error);
        const clip = job.download as DownloadedClip | null;
        if (!clip) throw new Error('скачивание завершилось без результата');
        choose(clip.path, clip.info, clip.title);
        setMessage(`Скачано: ${clip.title} · ${fmtBytes(clip.sizeBytes)} · ${clip.quality}p`);
        onMoments();
        void s.runAnalysis({ source: { path: clip.path, info: clip.info, title: clip.title } });
      } finally {
        off();
      }
    } catch (e) {
      setError(String(e));
      setMessage(null);
    } finally {
      setBusy(false);
    }
  };

  const source = s.source;
  const activeHint = PLATFORM_CHIPS.find(p => p.id === platform)?.hint ?? 'youtube.com/watch?v=…';

  return (
    <>
      <div className="stagebar">
        <div className="pill">
          <Link2 size={13} />
          <b>Источник</b> · шаг 1
        </div>
        <div className="sb-right">
          {source ? (
            <button className="btn sm" onClick={s.resetProject}>
              Новый проект
            </button>
          ) : null}
          <span className="sec-note">локально · без облака</span>
        </div>
      </div>

      <div className="sbody" style={{ overflowY: 'auto' }}>
        <div className="scard">
          <div className="platrow">
            {PLATFORM_CHIPS.map(p => (
              <button
                key={p.id}
                className={cn('chip', platform === p.id && 'on')}
                onClick={() => {
                  setPlatform(p.id);
                  if (p.id === 'file') void pickFile();
                  else inputRef.current?.focus();
                }}
              >
                {p.label}
              </button>
            ))}
          </div>
          <div className="linkrow">
            <div className="url">
              <Link2 size={14} />
              <input
                ref={inputRef}
                value={url}
                onChange={e => setUrl(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && !busy) void download();
                }}
                placeholder={activeHint}
                style={{
                  flex: 1,
                  background: 'none',
                  border: 0,
                  outline: 0,
                  color: 'var(--v2-text)',
                  font: '400 12px var(--v2-font)',
                }}
              />
            </div>
            <button
              className="btn"
              onClick={async () => {
                const text = await navigator.clipboard.readText().catch(() => '');
                if (text) setUrl(text);
              }}
            >
              <ClipboardPaste size={14} />
              Вставить
            </button>
            <button className="btn-accent" onClick={() => void download()} disabled={busy}>
              <FolderOpen size={14} />
              {busy ? `${Math.round(percent)}%` : 'Скачать'}
            </button>
          </div>

          <div className="srow">
            <span className="lbl">Качество</span>
            <div className="chips">
              {QUALITIES.map(q => (
                <button
                  key={q}
                  className={cn('chip', quality === q && 'on')}
                  onClick={() => setQuality(q)}
                >
                  {q}p
                </button>
              ))}
            </div>
            <span className="cookies" style={{ marginLeft: 'auto', gap: 6 }}>
              <b>Cookies:</b>
              <select
                value={browser}
                onChange={e => setBrowser(e.target.value)}
                style={{
                  background: '#151920',
                  color: 'var(--v2-text2)',
                  border: '1px solid #2A303B',
                  borderRadius: 5,
                  padding: '2px 6px',
                  fontSize: 10.5,
                }}
              >
                {BROWSERS.map(b => (
                  <option key={b.id} value={b.id}>
                    {b.label}
                  </option>
                ))}
              </select>
              <button className="link" onClick={() => void s.pickCookies()}>
                {s.settings.cookiesPath ? 'cookies.txt ✓' : 'файл…'}
              </button>
            </span>
          </div>
        </div>

        {source ? (
          <div style={{ display: 'grid', gap: 8 }}>
            <div className="current">
              <div
                className="cthumb"
                style={{
                  ...(sourceFrame
                    ? {
                        backgroundImage: `url(${sourceFrame})`,
                        backgroundSize: 'cover',
                        backgroundPosition: 'center',
                      }
                    : { background: 'linear-gradient(150deg,#2A3140,#171B22)' }),
                  cursor: 'pointer',
                }}
                onClick={() => {
                  setShowPlayer(true);
                  window.setTimeout(() => srcPlayerRef.current?.togglePlay(), 50);
                }}
              >
                <span className="du">{fmtClock(source.info.duration)}</span>
              </div>
              <div className="cinfo">
                <div className="ctitle">{source.title ?? basename(source.path)}</div>
                <div className="cmeta">
                  {source.info.width}×{source.info.height}
                  {source.info.videoCodec
                    ? ` · ${source.info.videoCodec.toUpperCase()}`
                    : ''} · {fmtBytes(source.sizeBytes ?? source.info.sizeBytes)} · локально
                </div>
                <div className="cticks">
                  <span>{source.info.hasAudio ? '✓ звук' : '⚠ без звука'}</span>
                  <span>✓ {fmtClock(source.info.duration)}</span>
                </div>
              </div>
              <button
                className="btn"
                onClick={() => {
                  if (!showPlayer) setShowPlayer(true);
                  else srcPlayerRef.current?.togglePlay();
                }}
              >
                {playing ? <Pause size={13} /> : <Play size={13} />}
                {playing ? 'Пауза' : 'Предпросмотр'}
              </button>
              <button className="btn" onClick={() => void pickFile()}>
                Заменить
              </button>
            </div>

            {showPlayer ? (
              <div
                style={{
                  position: 'relative',
                  width: '100%',
                  maxWidth: 560,
                  aspectRatio: '16 / 9',
                  borderRadius: 10,
                  overflow: 'hidden',
                  border: '1px solid #29303B',
                  background: '#05060A',
                }}
              >
                <CompositionPlayer
                  ref={srcPlayerRef}
                  path={source.path}
                  codec={source.info.videoCodec}
                  layout="clean"
                  format="16:9"
                  start={0}
                  end={Math.min(Math.max(10, source.info.duration), 120)}
                  loop={false}
                  showControls
                  active={active && showPlayer}
                  onPlayingChange={setPlaying}
                />
              </div>
            ) : null}
          </div>
        ) : null}

        {busy || percent > 0 ? (
          <div className="dlrow">
            <div style={{ flex: 1, minWidth: 0 }}>
              <div className="nm">{message ?? 'Скачивание…'}</div>
              <div className="mt">{url || 'источник'}</div>
            </div>
            <div className="dlbar">
              <div className="progress">
                <i style={{ width: `${percent}%` }} />
              </div>
            </div>
            <span className="sec-note" style={{ width: 40, textAlign: 'right' }}>
              {Math.round(percent)}%
            </span>
          </div>
        ) : null}

        <button className="drop" onClick={() => void pickFile()}>
          <Upload size={16} />
          <b>Перетащите файл или выберите</b>
          <span>mp4 · mov · mkv · webm · avi · ts — всё, что читает ffmpeg</span>
        </button>

        {recents.length > 0 ? (
          <div>
            <div className="recent-h">
              <span>Недавние проекты</span>
              <span>{recents.length}</span>
            </div>
            <div style={{ display: 'grid', gap: 4, marginTop: 6 }}>
              {recents.slice(0, 5).map(item => (
                <div
                  key={item.id}
                  className="rrow"
                  style={{ cursor: 'pointer' }}
                  onClick={async () => {
                    const ok = await s.openProject(item.id);
                    if (ok) onMoments();
                  }}
                >
                  <Clock size={13} style={{ color: 'var(--v2-text3)', flex: 'none' }} />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="rname">{item.title || item.name}</div>
                    <div className="rmeta">{item.path}</div>
                  </div>
                  <button
                    className="iconbtn"
                    title="Убрать из недавних"
                    onClick={e => {
                      e.stopPropagation();
                      deleteProject(item.id);
                      setRecents(listProjects());
                    }}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {message && !error ? (
          <div className="cookies" style={{ color: '#7BE3AE' }}>
            <Check size={12} />
            {message}
          </div>
        ) : null}
        {error ? (
          <div className="cookies" style={{ color: '#FF9B9B' }}>
            <TriangleAlert size={12} />
            {error}
          </div>
        ) : null}

        <div className="sfoot">
          <div className="note">
            {source
              ? 'Источник готов: можно найти моменты автоматически или сразу вырезать вручную.'
              : 'Ссылка или файл, дальше всё локально.'}
          </div>
          <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
            <button className="btn" disabled={!source} onClick={onEditor}>
              <Scissors size={14} />
              Свободный редактор
            </button>
            <button
              className="btn-accent"
              disabled={!source || s.analysis.status === 'running'}
              onClick={async () => {
                await s.runAnalysis();
                onMoments();
              }}
            >
              <ClipboardPaste size={14} />
              Искать моменты
            </button>
          </div>
        </div>
      </div>
    </>
  );
}

export function SourceInspector({
  onMoments,
  onEditor,
}: {
  onMoments: () => void;
  onEditor: () => void;
}) {
  const s = useSession();

  return (
    <div className="panels">
      <div className="panel" style={{ display: 'flex', overflowY: 'auto' }}>
        <div className="ph">
          <div className="eyebrow">Поиск моментов</div>
          <div className="insp-title" style={{ marginTop: 6 }}>
            Что искать в исходнике
          </div>
          <div className="insp-meta">Настройки применятся ко всей пачке</div>
        </div>

        <div className="sec">
          <div className="sec-h">
            <div className="sec-t">Умный поиск по речи</div>
            <span
              className={cn('sw', s.useSpeechSearch && 'on')}
              style={{ cursor: 'pointer' }}
              onClick={() => s.setUseSpeechSearch(!s.useSpeechSearch)}
            />
          </div>
          <div className="sec-sub" style={{ marginTop: 2 }}>
            {s.useSpeechSearch
              ? 'Whisper анализирует хуки, эмоции, цифры и отсекает рекламные вставки.'
              : 'Быстрый режим только по всплескам громкости и паузам (секунды).'}
          </div>
        </div>

        <div className="sec">
          <div className="sec-h">
            <div className="sec-t">Длина клипа</div>
            <span className="sec-note">
              {s.length.min}–{s.length.max} с
            </span>
          </div>
          <div className="chips">
            {s.presets.slice(0, 5).map(p => (
              <button
                key={p.id}
                className={cn('chip', s.length.id === p.id && 'on')}
                onClick={() => s.setLengthPreset(p.id)}
              >
                {p.label.split(' · ')[0]}
              </button>
            ))}
          </div>
        </div>

        <div className="sec">
          <div className="sec-h">
            <div className="sec-t">Сколько моментов</div>
            <span className="sec-note">
              {s.count === 0 ? 'все' : s.count} из {s.found || '—'}
            </span>
          </div>
          <div className="chips">
            {[5, 10, 20, 30, 50, 100].map(n => (
              <button
                key={n}
                className={cn('chip', s.count === n && 'on')}
                onClick={() => s.setCount(n)}
              >
                {n}
              </button>
            ))}
            <button
              className={cn('chip', s.count === 0 && 'on')}
              onClick={() => s.setCount(0)}
              title="Показать все найденные моменты (до 500)"
            >
              Все
            </button>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 8 }}>
            <span style={{ fontSize: 10.5, color: 'var(--v2-text3)' }}>Своё число:</span>
            <input
              type="number"
              min={1}
              max={500}
              defaultValue={s.count === 0 ? '' : s.count}
              key={s.count}
              placeholder="напр. 75"
              onKeyDown={e => {
                if (e.key === 'Enter') {
                  const raw = Number(e.currentTarget.value) || 20;
                  s.setCount(Math.max(1, Math.min(500, Math.round(raw))));
                }
              }}
              onBlur={e => {
                const raw = e.currentTarget.value.trim();
                if (!raw) return;
                const v = Math.max(1, Math.min(500, Math.round(Number(raw) || 20)));
                if (v !== s.count) s.setCount(v);
              }}
              style={{
                width: 72,
                padding: '4px 7px',
                borderRadius: 6,
                border: '1px solid #2A303B',
                background: '#101319',
                color: 'var(--v2-text)',
                fontSize: 11,
              }}
            />
            <span style={{ fontSize: 10, color: 'var(--v2-text3)' }}>до 500</span>
          </div>
        </div>

        <div className="sec">
          <div className="src-note">
            <Check size={13} />
            <span>
              Всё считается локально: ни видео, ни звук не уходят в сеть. После автопоиска вы можете
              добавить свои моменты в Свободном редакторе.
            </span>
          </div>
        </div>

        <div className="insp-foot" style={{ display: 'grid', gap: 6 }}>
          <button
            className="btn-accent btn-wide"
            disabled={!s.source || s.analysis.status === 'running'}
            onClick={async () => {
              await s.runAnalysis({ useSpeech: s.useSpeechSearch });
              onMoments();
            }}
          >
            {s.analysis.status === 'running' ? 'Анализ…' : 'Найти моменты'}
          </button>
          <button className="btn btn-wide" disabled={!s.source} onClick={onEditor}>
            <Scissors size={13} />
            Открыть свободный редактор
          </button>
        </div>
      </div>
    </div>
  );
}
