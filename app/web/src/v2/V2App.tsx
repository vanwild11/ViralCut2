import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clapperboard,
  Download,
  Film,
  FolderOpen,
  Frame,
  Layers,
  Link2,
  Move,
  Pause,
  Play,
  Plus,
  RotateCcw,
  RotateCw,
  Save,
  Scissors,
  Settings as SettingsIcon,
  Shield,
  Sparkles,
  Volume2,
} from 'lucide-react';

import './v2.css';
import { CompositionPlayer, type CompositionPlayerHandle } from '@/components/CompositionPlayer';
import { useAssetUrl } from '@/hooks/useAssetUrl';
import { useSystemStats } from '@/hooks/useSystemStats';
import { MomentsInspector, MomentsStage } from './Moments';
import { EditorView } from './Editor';
import { SettingsInspector, SettingsStage } from './Settings';
import { ExportInspector, ExportStage } from './Export';
import { SourceInspector, SourceStage } from './Source';
import { useMomentFrame } from './useMomentFrame';
import { TAG_LABELS, TAG_ORDER } from '@/lib/secondLibrary';
import { calcSecondOffset, resolveClipHook, wrapHookLines } from '@/lib/export';
import {
  SUB_FONTS,
  SUB_STYLES,
  activeWordIndex,
  cuesToSrt,
  findActiveCue,
  subtitlePreviewStyle,
  wrapSubtitleWords,
} from '@/lib/subtitles';
import { DEMO } from '@/lib/demo';
import { useSession } from '@/state';
import { invoke, isTauri } from '@/lib/tauri';
import { awaitJobDone, currentJob, onAux, onJob, type AuxSnapshot } from '@/lib/jobs';
import { fmtClock, plural } from '@/lib/format';
import { cn } from '@/lib/utils';
import type {
  Composition,
  DownloadedClip,
  Format,
  JobSnapshot,
  MediaInfo,
  SecondTag,
  ViewId,
} from '@/types';

const STEPS: { id: ViewId; label: string; icon: typeof Link2 }[] = [
  { id: 'source', label: 'Источник', icon: Link2 },
  { id: 'moments', label: 'Моменты', icon: Clapperboard },
  { id: 'editor', label: 'Редактор', icon: Scissors },
  { id: 'composition', label: 'Композиция', icon: Layers },
  { id: 'export', label: 'Экспорт', icon: Download },
];

const FORMATS: { id: Format; label: string; dims: string; preview: [number, number] }[] = [
  { id: '9:16', label: '9:16', dims: '1080×1920', preview: [270, 480] },
  { id: '4:5', label: '4:5', dims: '1080×1350', preview: [312, 390] },
  { id: '1:1', label: '1:1', dims: '1080×1080', preview: [360, 360] },
  { id: '3:4', label: '3:4', dims: '1080×1440', preview: [306, 408] },
  { id: '2:3', label: '2:3', dims: '1080×1620', preview: [292, 438] },
  { id: '4:3', label: '4:3', dims: '1440×1080', preview: [420, 315] },
  { id: '16:9', label: '16:9', dims: '1920×1080', preview: [464, 261] },
  { id: '21:9', label: '21:9', dims: '2560×1080', preview: [490, 210] },
];

const TABS = [
  { id: 'comp', label: 'Композиция' },
  { id: 'subs', label: 'Субтитры' },
  { id: 'crop', label: 'Кадр' },
  { id: 'banner', label: 'Баннер' },
] as const;

type TabId = (typeof TABS)[number]['id'];

export function V2App() {
  const s = useSession();
  const [libTag, setLibTag] = useState<'all' | SecondTag>('all');
  const [tab, setTab] = useState<TabId>(() => {
    const q = new URLSearchParams(window.location.search).get('tab');
    return q && ['crop', 'comp', 'banner', 'subs'].includes(q) ? (q as TabId) : 'comp';
  });
  const crop = s.crop;
  const patchCrop = s.patchCrop;

  const [view, setView] = useState<ViewId>(() => {
    const q = new URLSearchParams(window.location.search).get('view');
    if (q && ['source', 'moments', 'editor', 'composition', 'export', 'settings'].includes(q)) {
      return q as ViewId;
    }
    return s.source ? 'composition' : 'source';
  });

  const viewLabel =
    view === 'moments'
      ? 'Моменты'
      : view === 'editor'
        ? 'Свободный редактор'
        : view === 'composition'
          ? 'Композиция'
          : view === 'source'
            ? 'Источник'
            : view === 'export'
              ? 'Экспорт'
              : 'Настройки';

  const compPlayerRef = useRef<CompositionPlayerHandle | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const clipTlRef = useRef<HTMLDivElement | null>(null);

  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [draggingLayer, setDraggingLayer] = useState<'subs' | 'banner' | 'hook' | null>(null);
  const [scrubbingClip, setScrubbingClip] = useState(false);
  const [showCueEditor, setShowCueEditor] = useState(true);
  type FaceTraj = {
    clipId: number;
    scanKey: string;
    points: { t: number; xPercent: number; detected: boolean }[];
    avgXPercent: number;
    faceCoveragePct: number;
    maxSpeedPctPerSec: number;
    jumps: number;
    available: boolean;
  };
  const [faceTraj, setFaceTraj] = useState<FaceTraj | null>(null);
  const [faceBusy, setFaceBusy] = useState(false);
  const [whisperReady, setWhisperReady] = useState<boolean | null>(null);

  useEffect(() => {
    if (!isTauri()) return;
    void invoke<boolean>('whisper_available')
      .then(ok => setWhisperReady(Boolean(ok)))
      .catch(() => setWhisperReady(false));
  }, []);

  const [liveJob, setLiveJob] = useState<JobSnapshot | null>(null);
  const [auxJob, setAuxJob] = useState<AuxSnapshot | null>(null);
  useEffect(() => onJob(job => setLiveJob(job)), []);
  useEffect(() => onAux(aux => setAuxJob(aux)), []);

  const runningJob = liveJob && !liveJob.done ? liveJob : null;
  const runningAux = auxJob && auxJob.active ? auxJob : null;

  const activeProcess = useMemo(() => {
    if (runningJob) {
      const label =
        (
          {
            download: 'Скачивание видео',
            analyze: 'Поиск вирусных моментов',
            export: 'Рендер роликов',
            transcribe: 'Распознавание речи (Whisper)',
            cancel: 'Остановка процесса',
          } as Record<string, string>
        )[runningJob.phase] ?? 'Обработка';
      const percent =
        runningJob.phase === 'export' && runningJob.clipTotal && runningJob.clipIndex != null
          ? Math.round(
              ((runningJob.clipIndex + (runningJob.clipPercent ?? 0) / 100) /
                runningJob.clipTotal) *
                100
            )
          : Math.round(runningJob.percent || 0);
      return {
        label,
        message: runningJob.message || 'Выполняется…',
        percent: Math.max(0, Math.min(100, percent)),
        cancellable: runningJob.phase !== 'cancel',
      };
    }
    if (runningAux) {
      const label =
        (
          {
            proxy: 'Подготовка предпросмотра',
            facecrop: 'Трекинг лица в кадре',
          } as Record<string, string>
        )[runningAux.phase] ?? 'Фоновая задача';
      return {
        label,
        message: runningAux.message || 'Выполняется…',
        percent: Math.max(0, Math.min(100, Math.round(runningAux.percent || 0))),
        cancellable: true,
      };
    }
    return null;
  }, [runningJob, runningAux]);

  const { stats } = useSystemStats(DEMO);
  const diskUsedPct =
    stats && stats.diskTotalGb > 0
      ? Math.max(
          0,
          Math.min(100, ((stats.diskTotalGb - stats.diskFreeGb) / stats.diskTotalGb) * 100)
        )
      : 0;
  const diskLow = stats ? stats.diskFreeGb < 10 : false;

  /* Диагностика VIRALCUT2_BOOT: предзагрузка источника и автостарт анализа. */
  useEffect(() => {
    if (!isTauri()) return;
    void (async () => {
      const raw = await invoke<string>('boot_info').catch(() => null);
      if (!raw) return;
      const params = new URLSearchParams(raw);
      const dl = params.get('download');
      if (dl) {
        const started = await invoke('start_download', {
          url: dl,
          quality: 720,
          cookies: params.get('cookies'),
          cookiesFromBrowser: null,
          outdir: params.get('outdir') ?? null,
          resourcePercent: s.settings.limit,
        })
          .then(() => true)
          .catch(() => false);
        if (!started) return;
        const job = await awaitJobDone().catch(() => null);
        const clip = job?.download as DownloadedClip | null;
        if (clip) {
          const picked = {
            path: clip.path,
            info: clip.info,
            title: clip.title,
            sizeBytes: clip.sizeBytes,
          };
          s.chooseSource(picked);
          if (params.get('analyze') === '1') {
            setView('moments');
            await s.runAnalysis({ source: picked });
            const analysisJob = await currentJob();
            if (params.get('qa') === '1' && analysisJob) {
              await invoke('qa_dump', {
                name: 'analysis',
                body: JSON.stringify(analysisJob),
              }).catch(() => null);
            }
          }
          if (params.get('export') === '1') {
            setView('export');
            await s.startExport();
            const exportJob = await currentJob();
            if (params.get('qa') === '1' && exportJob) {
              await invoke('qa_dump', { name: 'export', body: JSON.stringify(exportJob) }).catch(
                () => null
              );
            }
          }
        }
        return;
      }
      const path = params.get('source');
      if (!path) return;
      const info = await invoke<MediaInfo | null>('probe_media', { path }).catch(() => null);
      if (!info) return;
      const picked = { path, info, title: path.split('/').pop() };
      s.chooseSource(picked);
      if (params.get('qa') === '1') {
        const frame = await invoke<string>('preview_frame', { path, time: 1 }).catch(() => '');
        await invoke('qa_dump', {
          name: 'source',
          body: JSON.stringify({
            codec: info.videoCodec,
            width: info.width,
            height: info.height,
            frameBytes: frame ? frame.length : 0,
          }),
        }).catch(() => null);
      }
      if (params.get('autorun') === 'analyze') await s.runAnalysis({ source: picked });
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selected = useMemo(
    () => s.moments.filter(m => s.selected.has(m.id)),
    [s.moments, s.selected]
  );
  const active = selected.find(m => m.id === s.activeClipId) ?? selected[0] ?? null;
  const activeIndex = Math.max(
    0,
    selected.findIndex(m => m.id === active?.id)
  );
  const activeSecondOffset = useMemo(() => {
    if (!s.secondRandomOffset || !s.second || !active) return 0;
    return calcSecondOffset(activeIndex, active.id, active.start, s.second.duration);
  }, [s.secondRandomOffset, s.second, activeIndex, active]);
  const activeHookText = useMemo(
    () => resolveClipHook(active, activeIndex, s.cues),
    [active, activeIndex, s.cues]
  );
  const project = s.settings.project?.trim() || s.source?.title || 'Новый проект';
  const fmtSpec = FORMATS.find(f => f.id === s.format) ?? FORMATS[0];
  const [frameW, frameH] = fmtSpec.preview;

  const bannerUrl = useAssetUrl(s.banner?.path ?? null);

  /* Горячие клавиши на экране композиции: Space — play/pause, ←/→ ±1с (Shift ±5с). */
  useEffect(() => {
    if (view !== 'composition') return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
      if (e.code === 'Space') {
        e.preventDefault();
        compPlayerRef.current?.togglePlay();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        compPlayerRef.current?.seekRelative(e.shiftKey ? -5 : -1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        compPlayerRef.current?.seekRelative(e.shiftKey ? 5 : 1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [view]);

  /* Свободное перетаскивание субтитров и баннера мышкой прямо по видеокадру. */
  useEffect(() => {
    if (!draggingLayer) return;
    const onMove = (e: PointerEvent) => {
      const rect = frameRef.current?.getBoundingClientRect();
      if (!rect || !rect.width || !rect.height) return;
      let x = ((e.clientX - rect.left) / rect.width) * 100;
      let y = ((e.clientY - rect.top) / rect.height) * 100;
      x = Math.max(5, Math.min(95, Math.round(x * 10) / 10));
      y = Math.max(5, Math.min(95, Math.round(y * 10) / 10));
      /* Мягкая привязка к горизонтальному центру 50%. */
      if (Math.abs(x - 50) < 2.2) x = 50;
      if (draggingLayer === 'subs') {
        s.patchSubs({ x, y });
      } else if (draggingLayer === 'banner') {
        s.patchBanner({ x, y });
      } else if (draggingLayer === 'hook') {
        s.patchHookConfig({ y: Math.max(8, Math.min(92, y)) });
      }
    };
    const onUp = () => setDraggingLayer(null);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [draggingLayer, s]);

  /* Перемотка клипа на мини-таймлайне композиции. */
  useEffect(() => {
    if (!scrubbingClip || !active) return;
    const onMove = (e: PointerEvent) => {
      const rect = clipTlRef.current?.getBoundingClientRect();
      if (!rect || !rect.width) return;
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const target = active.start + ratio * active.duration;
      compPlayerRef.current?.seek(target);
      setTime(target);
    };
    const onUp = () => setScrubbingClip(false);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [scrubbingClip, active]);

  const clipStart = active?.start ?? 0;
  const clipDur = active?.duration ?? s.source?.info.duration ?? 0;
  const clipElapsed = Math.max(0, Math.min(clipDur, time - clipStart));
  const clipOutElapsed = clipElapsed / Math.max(0.8, s.speed || 1);
  const playheadPct = clipDur > 0 ? Math.min(100, Math.max(0, (clipElapsed / clipDur) * 100)) : 0;

  /* Целевой отрезок для трекинга лица: выбранный момент или первые 60 с исходника (если моменты ещё не выбраны). */
  const cropTarget = useMemo(() => {
    if (active) return active;
    if (s.moments[0]) return s.moments[0];
    if (!s.source) return null;
    const dur = Math.max(0.5, Math.min(60, s.source.info.duration || 30));
    return { id: -1, start: 0, end: dur, duration: dur };
  }, [active, s.moments, s.source]);

  const slotAspect = useMemo(() => {
    const slotH = s.composition === 'dual' ? Math.max(1, frameH / 2) : Math.max(1, frameH);
    return frameW / slotH;
  }, [frameW, frameH, s.composition]);

  const srcAspect = useMemo(() => {
    if (!s.source?.info.width || !s.source?.info.height) return 16 / 9;
    return s.source.info.width / s.source.info.height;
  }, [s.source?.info.width, s.source?.info.height]);

  /* На уже вертикальных 9:16 видео при зуме 100% поля слева/справа отсутствуют — подсказываем включить лёгкий зум. */
  const horizontalLockedAt100 =
    s.composition !== 'blur' && crop.zoom <= 101 && Math.abs(srcAspect - slotAspect) < 0.04;

  const faceScanKey =
    cropTarget && s.source
      ? `${s.source.path}|${cropTarget.id}|${cropTarget.start.toFixed(1)}|${cropTarget.duration.toFixed(1)}|${slotAspect.toFixed(3)}|${Math.round(crop.zoom)}|${crop.smooth}|${crop.dead}`
      : '';

  const hasValidFaceTraj = Boolean(
    crop.track &&
    s.composition !== 'blur' &&
    faceTraj &&
    cropTarget &&
    faceTraj.clipId === cropTarget.id &&
    faceTraj.available &&
    faceTraj.faceCoveragePct > 0 &&
    faceTraj.points.length > 0
  );

  /* Интерполяция живой траектории лица в превью (если лицо реально найдено; иначе — ручной сдвиг X). */
  const effectiveCropX = useMemo(() => {
    if (!hasValidFaceTraj || !faceTraj) {
      return crop.panX;
    }
    const pts = faceTraj.points;
    if (pts.length === 1 || clipElapsed <= pts[0].t) return pts[0].xPercent;
    const last = pts[pts.length - 1];
    if (clipElapsed >= last.t) return last.xPercent;
    for (let i = 0; i < pts.length - 1; i += 1) {
      const a = pts[i];
      const b = pts[i + 1];
      if (clipElapsed >= a.t && clipElapsed <= b.t) {
        const span = Math.max(0.001, b.t - a.t);
        const ratio = (clipElapsed - a.t) / span;
        return a.xPercent + (b.xPercent - a.xPercent) * ratio;
      }
    }
    return faceTraj.avgXPercent;
  }, [hasValidFaceTraj, faceTraj, crop.panX, clipElapsed]);

  const runFaceScan = async (overrideKey?: string) => {
    if (!s.source || !cropTarget || !isTauri()) return;
    const keyToSave = overrideKey ?? faceScanKey;
    setFaceBusy(true);
    try {
      const res = await invoke<Omit<FaceTraj, 'clipId' | 'scanKey'>>('analyze_face_crop', {
        path: s.source.path,
        start: cropTarget.start,
        duration: cropTarget.duration,
        smooth: crop.smooth,
        deadZone: crop.dead,
        slotAspect,
        cropZoom: crop.zoom,
      });
      if (res) setFaceTraj({ ...res, clipId: cropTarget.id, scanKey: keyToSave });
    } catch (e) {
      console.error(e);
    } finally {
      setFaceBusy(false);
    }
  };

  /* Автоматический запуск трекинга лица при включённом тумблере в «Композиции». */
  useEffect(() => {
    if (
      view !== 'composition' ||
      !crop.track ||
      s.composition === 'blur' ||
      !s.source ||
      !cropTarget ||
      !isTauri()
    ) {
      return;
    }
    if (faceBusy || (faceTraj && faceTraj.scanKey === faceScanKey)) {
      return;
    }
    const timer = window.setTimeout(() => {
      void runFaceScan(faceScanKey);
    }, 280);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, crop.track, s.composition, faceScanKey]);

  /* Реплики внутри текущего клипа + живая реплика для кадра превью. */
  const clipCues = useMemo(() => {
    if (!active) return s.cues.slice(0, 40).map((cue, index) => ({ cue, index }));
    return s.cues
      .map((cue, index) => ({ cue, index }))
      .filter(({ cue }) => cue.end > active.start && cue.start < active.end);
  }, [s.cues, active]);

  const { cue: previewCue, live: isLiveCue } = findActiveCue(
    s.cues,
    time,
    active?.start,
    active?.end,
    playing
  );
  const subCss = subtitlePreviewStyle(s.subs, frameH, frameW);
  const dangerLayers = useMemo(() => {
    if (s.format !== '9:16') return [] as string[];
    const list: string[] = [];
    if (s.subs.enabled && (s.subs.y < 10 || s.subs.y > 66)) list.push('субтитры');
    if (s.hookConfig.enabled && (s.hookConfig.y < 10 || s.hookConfig.y > 66))
      list.push('заголовок-хук');
    if (s.banner?.enabled && (s.banner.y < 10 || s.banner.y > 66)) list.push('баннер');
    return list;
  }, [
    s.format,
    s.subs.enabled,
    s.subs.y,
    s.hookConfig.enabled,
    s.hookConfig.y,
    s.banner?.enabled,
    s.banner?.y,
  ]);
  const subsInDangerZone = dangerLayers.length > 0;
  const bannerScale = s.banner?.scale ?? 40;

  const downloadSrtFile = () => {
    const content = cuesToSrt(s.cues);
    if (!content.trim()) return;
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${project.replace(/\s+/g, '_')}.srt`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="v2" data-view={view} data-tab={tab}>
      <div className="app">
        {/* ---------- заголовок ---------- */}
        <header className="titlebar">
          <div className="brand">
            <div className="logo">
              <Film size={14} strokeWidth={2.2} />
            </div>
            <span className="brandname">ViralCut2</span>
          </div>
          <div className="tb-project" title={project}>
            {project}
          </div>
          <div className="tb-right">
            <span className="tb-step">{viewLabel}</span>
            <button
              className="iconbtn"
              title="Настройки и производительность"
              onClick={() => setView('settings')}
            >
              <SettingsIcon size={16} />
            </button>
            <button
              className="btn-accent"
              onClick={() => {
                setView('export');
                void s.startExport();
              }}
              disabled={s.exportState.status === 'running' || selected.length === 0}
            >
              <Download size={14} />
              {selected.length
                ? `Экспортировать ${selected.length} ${plural(selected.length, 'клип', 'клипа', 'клипов')}`
                : 'Выберите клипы'}
            </button>
          </div>
        </header>

        {/* ---------- постоянная строка текущего процесса и ресурсов ---------- */}
        <div
          className={cn('jobbar', activeProcess ? 'busy' : 'idle')}
          role="status"
          aria-live="polite"
        >
          <span className="jdot" />
          {activeProcess ? (
            <>
              <span className="jlabel">{activeProcess.label}:</span>
              <span className="jmsg" title={activeProcess.message}>
                {activeProcess.message}
              </span>
              <span className="jpct">{activeProcess.percent}%</span>
              {activeProcess.cancellable ? (
                <button className="btn sm" onClick={() => void s.cancelJob()}>
                  Остановить
                </button>
              ) : null}
            </>
          ) : (
            <>
              <span className="jlabel">Процесс:</span>
              <span className="jmsg">Готов · активных задач сейчас нет</span>
            </>
          )}

          <div className="jsys">
            <span>
              CPU <b>{stats ? `${Math.round(stats.cpuPercent)}%` : '—'}</b>
            </span>
            <span>
              RAM{' '}
              <b>
                {stats
                  ? `${(stats.ramUsedMb / 1024).toFixed(1).replace('.', ',')} / ${Math.round(stats.ramTotalMb / 1024)} ГБ`
                  : '—'}
              </b>
            </span>
            <span
              className={cn(diskLow && 'warn')}
              title={
                stats
                  ? `Свободно на диске: ${stats.diskFreeGb.toFixed(1)} ГБ из ${Math.round(stats.diskTotalGb)} ГБ`
                  : undefined
              }
            >
              Диск своб. <b>{stats ? `${Math.round(stats.diskFreeGb)} ГБ` : '—'}</b>
            </span>
          </div>

          {activeProcess ? (
            <div className="jtrack">
              <i style={{ width: `${activeProcess.percent}%` }} />
            </div>
          ) : null}
        </div>

        {s.notice ? (
          <div className="noticebar">
            <span>{s.notice}</span>
            <button className="link" onClick={s.clearNotice}>
              закрыть
            </button>
          </div>
        ) : null}

        <div className="workspace">
          {/* ---------- левый рельс ---------- */}
          <aside className="rail">
            <div className="rail-top">
              <div className="eyebrow">Проект</div>
              <div className="project-title" title={project}>
                {project}
              </div>
              <div className="project-meta">
                {s.source
                  ? `${fmtClock(s.source.info.duration)} · ${s.moments.length} ${plural(s.moments.length, 'момент', 'момента', 'моментов')}`
                  : 'источник не выбран'}
              </div>
            </div>

            <nav className="steps">
              {STEPS.map(step => {
                const Icon = step.icon;
                const isActive = view === step.id;
                const isDone =
                  !isActive &&
                  ((step.id === 'source' && Boolean(s.source)) ||
                    (step.id === 'moments' && s.moments.length > 0) ||
                    (step.id === 'editor' && s.manualCount > 0) ||
                    (step.id === 'export' && s.exportState.status === 'done'));
                return (
                  <button
                    key={step.id}
                    className={cn('step', isActive && 'active', isDone && 'done')}
                    onClick={() => {
                      setView(step.id);
                      if (
                        step.id === 'composition' &&
                        !['comp', 'subs', 'crop', 'banner'].includes(tab)
                      ) {
                        setTab('comp');
                      }
                    }}
                  >
                    <span className="sic">
                      <Icon size={14} />
                    </span>
                    {step.label}
                    <span className="st">
                      {step.id === 'source'
                        ? s.source
                          ? 'готов'
                          : '—'
                        : step.id === 'moments'
                          ? `${s.moments.length}`
                          : step.id === 'editor'
                            ? s.manualCount
                              ? `+${s.manualCount}`
                              : 'ручн.'
                            : step.id === 'composition'
                              ? `${selected.length}`
                              : `${s.exportState.files.length} / ${selected.length}`}
                    </span>
                  </button>
                );
              })}
            </nav>

            <div className="batch-head">
              <div className="eyebrow">
                Пачка · {selected.length} {plural(selected.length, 'клип', 'клипа', 'клипов')}
              </div>
              <button
                className="link"
                onClick={() => {
                  s.focus(null);
                  setView('editor');
                }}
                disabled={!s.source}
                title="Добавить свой клип"
              >
                <Plus size={12} style={{ display: 'inline', verticalAlign: '-2px' }} /> Свой
              </button>
            </div>

            <div className="clips" style={{ overflowY: 'auto', flex: 1, minHeight: 0 }}>
              {selected.map((m, i) => (
                <RailClipRow
                  key={m.id}
                  index={i}
                  start={m.start}
                  duration={m.duration}
                  manual={m.basis === 'manual'}
                  path={s.source?.path ?? null}
                  selected={m.id === active?.id}
                  dual={s.composition === 'dual'}
                  onSelect={() => {
                    s.setActiveClipId(m.id);
                    if (view !== 'composition' && view !== 'editor') setView('composition');
                  }}
                />
              ))}
              {!selected.length && (
                <div className="clip-meta" style={{ padding: '8px 6px' }}>
                  Нет выбранных моментов
                </div>
              )}
            </div>

            <div
              className="rail-foot"
              onClick={() => setView('settings')}
              style={{ cursor: 'pointer' }}
            >
              <span className="dot" />
              Проект сохраняется локально
              <SettingsIcon size={13} style={{ marginLeft: 'auto' }} />
            </div>
            <a
              className="rail-tg"
              href="https://t.me/ivanAI22"
              target="_blank"
              rel="noopener noreferrer"
              title="Открыть Telegram-канал @ivanAI22"
              onClick={e => {
                if (isTauri()) {
                  e.preventDefault();
                  void invoke('open_url', { url: 'https://t.me/ivanAI22' }).catch(() => undefined);
                }
              }}
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="currentColor"
                aria-hidden="true"
              >
                <path d="M21.94 4.66c.29-1.22-.43-1.7-1.24-1.4L2.6 10.25c-1.23.48-1.21 1.18-.22 1.49l4.63 1.45 10.74-6.77c.51-.31.97-.14.59.2L9.65 14.5l-.33 4.86c.48 0 .69-.22.96-.48l2.31-2.24 4.8 3.54c.88.49 1.52.24 1.74-.82l2.81-14.7Z" />
              </svg>
              <span>Telegram · @ivanAI22</span>
            </a>
          </aside>

          {/* ---------- сцена композиции ---------- */}
          <main className="stage" style={{ display: view === 'composition' ? 'flex' : 'none' }}>
            <div className="stagebar">
              <div className="pill">
                <Frame size={13} />
                <b>{s.format}</b> · {fmtSpec.dims}
              </div>
              <div className="transport">
                <button
                  className="tbtn"
                  title="Предыдущий клип"
                  onClick={s.prevClip}
                  disabled={selected.length < 2}
                >
                  <ChevronLeft size={14} />
                </button>
                <button
                  className="tbtn"
                  title="−5 сек"
                  onClick={() => compPlayerRef.current?.seekRelative(-5)}
                  disabled={!s.source}
                >
                  <RotateCcw size={13} />
                </button>
                <button
                  className="play"
                  title="Пробел — играть/пауза"
                  onClick={() => compPlayerRef.current?.togglePlay()}
                  disabled={!s.source}
                >
                  {playing ? <Pause size={13} /> : <Play size={13} />}
                </button>
                <button
                  className="tbtn"
                  title="+5 сек"
                  onClick={() => compPlayerRef.current?.seekRelative(5)}
                  disabled={!s.source}
                >
                  <RotateCw size={13} />
                </button>
                <button
                  className="tbtn"
                  title="Следующий клип"
                  onClick={s.nextClip}
                  disabled={selected.length < 2}
                >
                  <ChevronRight size={14} />
                </button>
                <span className="time">
                  {fmtClock(clipElapsed)} <em>/ {fmtClock(clipDur)}</em>
                </span>
              </div>
              <div className="sb-right">
                <div
                  className="switch-row"
                  style={{ cursor: 'pointer' }}
                  onClick={() => s.setSafe(!s.safe)}
                >
                  <span className={cn('sw', s.safe && 'on')} />
                  Safe-зоны
                </div>
              </div>
            </div>

            <div className="preview">
              <div className="canvas-col">
                <div
                  ref={frameRef}
                  className="frame"
                  style={{
                    width: frameW,
                    height: frameH,
                    position: 'relative',
                    userSelect: 'none',
                    cursor: 'pointer',
                  }}
                  onClick={() => compPlayerRef.current?.togglePlay()}
                >
                  {s.source ? (
                    <CompositionPlayer
                      ref={compPlayerRef}
                      codec={s.source.info.videoCodec}
                      path={s.source.path}
                      second={s.second?.path ?? null}
                      secondOffset={activeSecondOffset}
                      layout={s.composition}
                      format={s.format}
                      start={active?.start ?? 0}
                      end={active?.end}
                      speed={s.speed}
                      musicPath={s.music.enabled ? s.music.path : null}
                      musicVolume={s.music.volume}
                      musicDucking={s.music.ducking}
                      duckNow={isLiveCue}
                      cropX={effectiveCropX}
                      cropY={crop.panY}
                      cropZoom={crop.zoom}
                      active={view === 'composition'}
                      onTime={setTime}
                      onPlayingChange={setPlaying}
                      onPickSecond={() => void s.pickSecondVideo()}
                      className="absolute inset-0"
                    />
                  ) : (
                    <div
                      style={{
                        display: 'grid',
                        placeItems: 'center',
                        height: '100%',
                        color: '#8B94A4',
                        fontSize: 12,
                      }}
                    >
                      Источник не выбран
                    </div>
                  )}

                  {/* Кнопка пуска поверх паузы */}
                  {s.source && !playing && !draggingLayer ? (
                    <button
                      type="button"
                      className="play"
                      aria-label="Смотреть"
                      onClick={e => {
                        e.stopPropagation();
                        compPlayerRef.current?.togglePlay();
                      }}
                      style={{
                        position: 'absolute',
                        left: '50%',
                        top: s.composition === 'dual' ? '25%' : '50%',
                        transform: 'translate(-50%, -50%)',
                        zIndex: 5,
                        opacity: 0.9,
                      }}
                    >
                      <Play size={14} />
                    </button>
                  ) : null}

                  {/* Направляющая центра во время перетаскивания */}
                  {draggingLayer ? (
                    <div
                      style={{
                        position: 'absolute',
                        left: '50%',
                        top: 0,
                        bottom: 0,
                        width: 1,
                        borderLeft: '1px dashed rgba(255,107,53,.75)',
                        zIndex: 8,
                        pointerEvents: 'none',
                      }}
                    />
                  ) : null}

                  {s.safe && s.format === '9:16' && (
                    <>
                      <div className="safe top" style={{ height: '10%', pointerEvents: 'none' }} />
                      <div className="safe bot" style={{ height: '34%', pointerEvents: 'none' }} />
                    </>
                  )}

                  {/* Перетаскиваемый баннер */}
                  {s.banner?.enabled && (
                    <div
                      onPointerDown={e => {
                        e.stopPropagation();
                        setTab('banner');
                        setDraggingLayer('banner');
                      }}
                      title="Перетащите баннер в любое место кадра"
                      style={{
                        position: 'absolute',
                        left: `${s.banner.x}%`,
                        top: `${s.banner.y}%`,
                        transform: 'translate(-50%, -50%)',
                        width: `${bannerScale}%`,
                        zIndex: 6,
                        borderRadius: 6,
                        overflow: 'hidden',
                        cursor: draggingLayer === 'banner' ? 'grabbing' : 'grab',
                        outline:
                          tab === 'banner' || draggingLayer === 'banner'
                            ? '2px dashed var(--v2-accent)'
                            : 'none',
                        outlineOffset: 3,
                      }}
                    >
                      {bannerUrl ? (
                        <img
                          src={bannerUrl}
                          alt=""
                          style={{ width: '100%', display: 'block', pointerEvents: 'none' }}
                        />
                      ) : (
                        <div
                          style={{
                            background: '#fff',
                            color: '#101318',
                            fontWeight: 800,
                            fontSize: 11,
                            padding: '8px 10px',
                            textAlign: 'center',
                          }}
                        >
                          БАННЕР
                        </div>
                      )}
                    </div>
                  )}

                  {/* Плашка вирусного заголовка-хука в первые секунды клипа (1:1 с HookBanner в subs.rs с учётом скорости) */}
                  {s.hookConfig.enabled &&
                  activeHookText &&
                  (!playing || clipOutElapsed <= s.hookConfig.duration) ? (
                    <div
                      onPointerDown={e => {
                        e.stopPropagation();
                        setTab('comp');
                        setDraggingLayer('hook');
                      }}
                      title="Тяните заголовок-хук вверх или вниз по кадру"
                      style={{
                        position: 'absolute',
                        left: '50%',
                        top: `${s.hookConfig.y}%`,
                        transform: 'translate(-50%, -50%)',
                        maxWidth: '88%',
                        width: 'max-content',
                        zIndex: 8,
                        cursor: draggingLayer === 'hook' ? 'grabbing' : 'grab',
                        outline: draggingLayer === 'hook' ? '1.5px dashed #FFE66D' : 'none',
                        outlineOffset: 3,
                      }}
                    >
                      <HookBadge text={activeHookText} frameW={frameW} frameH={frameH} />
                    </div>
                  ) : null}

                  {/* Свободно перетаскиваемые живые субтитры */}
                  {s.subs.enabled && (
                    <div
                      onPointerDown={e => {
                        e.stopPropagation();
                        setTab('subs');
                        setDraggingLayer('subs');
                      }}
                      title="Тяните субтитры в любое место кадра"
                      style={{
                        position: 'absolute',
                        left: `${s.subs.x}%`,
                        top: `${s.subs.y}%`,
                        transform: 'translate(-50%, -50%)',
                        maxWidth: '88%',
                        width: 'max-content',
                        zIndex: 7,
                        cursor: draggingLayer === 'subs' ? 'grabbing' : 'grab',
                        padding: '2px 4px',
                        borderRadius: 6,
                        outline:
                          tab === 'subs' || draggingLayer === 'subs'
                            ? '1.5px dashed rgba(255,107,53,.85)'
                            : 'none',
                        outlineOffset: 3,
                      }}
                    >
                      <LiveCaption
                        cue={previewCue}
                        hasAnyCues={s.cues.length > 0}
                        playing={playing}
                        time={time}
                        isLive={isLiveCue}
                        subs={s.subs}
                        frameW={frameW}
                        frameH={frameH}
                        style={subCss}
                      />
                    </div>
                  )}
                </div>

                <div className="canvas-foot" style={{ width: frameW }}>
                  <span>
                    <b>{s.format}</b> · {fmtSpec.dims} · 30 fps
                  </span>
                  <span>
                    <Move size={11} style={{ display: 'inline', verticalAlign: '-1px' }} /> тяните
                    слои по кадру
                  </span>
                </div>
              </div>

              <div className="hud" style={{ display: 'block' }}>
                <div className="hud-h">
                  <span className="dot" />
                  Нагрузка системы
                  <ChevronDown size={12} style={{ marginLeft: 'auto' }} />
                </div>
                <HudRow
                  label="CPU"
                  value={stats ? `${Math.round(stats.cpuPercent)}%` : '—'}
                  pct={stats?.cpuPercent ?? 0}
                />
                <HudRow
                  label="GPU"
                  value={stats?.gpuPercent != null ? `${Math.round(stats.gpuPercent)}%` : 'н/д'}
                  pct={stats?.gpuPercent ?? 0}
                />
                <HudRow
                  label="RAM"
                  value={
                    stats
                      ? `${(stats.ramUsedMb / 1024).toFixed(1).replace('.', ',')} / ${Math.round(stats.ramTotalMb / 1024)}`
                      : '—'
                  }
                  pct={stats?.ramPercent ?? 0}
                />
                <HudRow
                  label="Диск"
                  value={stats ? `своб. ${Math.round(stats.diskFreeGb)} ГБ` : '—'}
                  pct={diskUsedPct}
                  warm={diskLow}
                  title={
                    stats
                      ? `Свободно ${stats.diskFreeGb.toFixed(1)} ГБ из ${Math.round(stats.diskTotalGb)} ГБ (занято ${Math.round(diskUsedPct)}%)`
                      : undefined
                  }
                />
                <div
                  className={cn('hud-op', !activeProcess && 'idle')}
                  title={
                    activeProcess
                      ? `${activeProcess.label}: ${activeProcess.message}`
                      : 'Активных процессов нет'
                  }
                >
                  <span className="dot" />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {activeProcess
                      ? `${activeProcess.label} · ${activeProcess.percent}%`
                      : 'Готов · простой'}
                  </span>
                </div>
              </div>

              <div className="legend">
                <Shield size={13} />
                {subsInDangerZone
                  ? `Внимание: ${dangerLayers.join(', ')} попадают в зону кнопок TikTok (сверху 10%, снизу 34%)`
                  : 'Safe-зона TikTok · сверху 10% · снизу 34%'}
              </div>
            </div>

            {/* Интерактивный таймлайн активного клипа */}
            <div className="timeline">
              <div className="tl-bar">
                <span className="tl-title">Таймлайн клипа</span>
                <span className="pill">
                  {active
                    ? `${fmtClock(active.start)}–${fmtClock(active.end)} (${fmtClock(active.duration)})`
                    : 'нет клипа'}
                </span>
                {active ? (
                  <button
                    className="link"
                    style={{ marginLeft: 'auto' }}
                    onClick={() => setView('editor')}
                  >
                    Изменить границы в редакторе →
                  </button>
                ) : null}
              </div>
              <div className="tl">
                <div className="tl-heads">
                  <div className="tl-head">
                    <Film size={13} />
                    Видео 1
                  </div>
                  <div className="tl-head">
                    <Film size={13} />
                    Видео 2
                  </div>
                  <div className="tl-head">
                    <Volume2 size={13} />
                    Субтитры
                  </div>
                  <div className="tl-head">
                    <Sparkles size={13} />
                    Баннер
                  </div>
                </div>
                <div
                  ref={clipTlRef}
                  className="tl-main"
                  style={{ cursor: 'pointer' }}
                  onPointerDown={e => {
                    if (!active) return;
                    const rect = e.currentTarget.getBoundingClientRect();
                    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                    const target = active.start + ratio * active.duration;
                    compPlayerRef.current?.seek(target);
                    setTime(target);
                    setScrubbingClip(true);
                  }}
                >
                  <div className="ruler">
                    {[0, 25, 50, 75, 100].map(p => (
                      <span key={p} className="lbl" style={{ left: `${p}%` }}>
                        {Math.round(((clipDur || 30) * p) / 100)}с
                      </span>
                    ))}
                  </div>
                  <div className="tracks">
                    <div className="track">
                      <div
                        className="clip t1"
                        style={{ background: 'linear-gradient(90deg,#2B3340,#1B212B)' }}
                      >
                        <span className="cname">
                          {active ? `момент ${fmtClock(active.start)}` : '—'}
                        </span>
                      </div>
                    </div>
                    <div className="track">
                      <div
                        className="clip t2"
                        style={{ background: 'linear-gradient(90deg,#243040,#161C26)' }}
                      >
                        <span className="cname">
                          {s.second ? s.second.path.split(/[\\/]/).pop() : 'не выбрано'}
                        </span>
                      </div>
                    </div>
                    <div className="track">
                      {clipCues.length && active ? (
                        clipCues.slice(0, 24).map(({ cue, index }) => {
                          const l = Math.max(
                            0,
                            ((cue.start - active.start) / Math.max(0.1, active.duration)) * 100
                          );
                          const r = Math.min(
                            100,
                            ((cue.end - active.start) / Math.max(0.1, active.duration)) * 100
                          );
                          return (
                            <div
                              key={index}
                              className="sub"
                              style={{ left: `${l}%`, width: `${Math.max(2, r - l)}%` }}
                              title={cue.text}
                            >
                              {cue.text}
                            </div>
                          );
                        })
                      ) : (
                        <div className="sub" style={{ left: 0, width: '100%', opacity: 0.55 }}>
                          {s.subs.enabled
                            ? 'нажмите «Распознать речь» во вкладке Субтитры'
                            : 'субтитры выключены'}
                        </div>
                      )}
                    </div>
                    <div className="track">
                      <div className="ban" style={{ opacity: s.banner?.enabled ? 1 : 0.4 }}>
                        <span className="sq" />
                        {s.banner?.enabled ? 'баннер · вся пачка' : 'выключен'}
                      </div>
                    </div>
                  </div>
                  <div
                    className="playhead"
                    style={{ left: `${playheadPct}%`, pointerEvents: 'none' }}
                  />
                </div>
              </div>
            </div>
          </main>

          {/* ---------- инспектор композиции ---------- */}
          <aside
            className="inspector"
            style={{ display: view === 'composition' ? 'flex' : 'none' }}
          >
            <div className="tabs">
              {TABS.map(t => (
                <button
                  key={t.id}
                  className={cn('tab', tab === t.id && 'active')}
                  onClick={() => setTab(t.id)}
                >
                  {t.label}
                </button>
              ))}
            </div>

            <div className="panels">
              {tab === 'comp' && (
                <div className="panel" style={{ display: 'flex', overflowY: 'auto' }}>
                  <div className="sec">
                    <div className="sec-h">
                      <div className="sec-t">Формат кадра</div>
                      <span className="sec-note">{fmtSpec.dims}</span>
                    </div>
                    <div className="chips">
                      {FORMATS.map(f => (
                        <button
                          key={f.id}
                          className={cn('chip', s.format === f.id && 'on')}
                          onClick={() => s.setFormat(f.id)}
                        >
                          {f.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="sec">
                    <div className="sec-h">
                      <div className="sec-t">Композиция</div>
                      <span className="sec-note">одна на пачку</span>
                    </div>
                    <div
                      className="comps"
                      style={{ gridTemplateColumns: '1fr 1fr 1fr 1fr', gap: 6 }}
                    >
                      {(
                        [
                          { id: 'clean', title: 'Чистая', cut: false },
                          { id: 'blur', title: 'Размытие', cut: false },
                          { id: 'dual', title: '50 / 50', cut: true },
                          { id: 'pip', title: 'PiP угол', cut: false },
                        ] as { id: Composition; title: string; cut: boolean }[]
                      ).map(c => (
                        <button
                          key={c.id}
                          className={cn('comp', s.composition === c.id && 'on')}
                          style={{ height: 92, padding: '8px 4px' }}
                          onClick={() => s.setComposition(c.id)}
                        >
                          <div
                            className={cn('dia', !c.cut && 'solo')}
                            style={{ position: 'relative' }}
                          >
                            <div
                              className="a"
                              style={c.id === 'blur' ? { opacity: 0.35 } : undefined}
                            />
                            <div className="b" />
                            {c.cut && <div className="cut" />}
                            {c.id === 'blur' && (
                              <div
                                style={{
                                  position: 'absolute',
                                  left: 2,
                                  right: 2,
                                  top: '30%',
                                  height: '40%',
                                  borderRadius: 2,
                                  background: 'var(--v2-accent)',
                                  opacity: 0.88,
                                }}
                              />
                            )}
                            {c.id === 'pip' && (
                              <div
                                style={{
                                  position: 'absolute',
                                  right: 3,
                                  bottom: 3,
                                  width: 11,
                                  height: 11,
                                  borderRadius: 2,
                                  background: 'var(--v2-accent)',
                                }}
                              />
                            )}
                          </div>
                          <div className="comp-name" style={{ fontSize: 10 }}>
                            {c.title}
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="sec">
                    <div className="sec-h">
                      <div className="sec-t">Второе видео · Библиотека</div>
                      <div style={{ display: 'flex', gap: 8 }}>
                        <button
                          className="link"
                          onClick={() => void s.pickSecondVideo()}
                          title="Добавить одно своё видео с диска"
                        >
                          + Своё видео…
                        </button>
                        <button
                          className="link"
                          title="Загрузить сразу несколько своих фоновых видео"
                          onClick={async () => {
                            const paths = await invoke<string[]>('pick_seconds').catch(() => []);
                            if (paths?.length) await s.addSecondToLibrary(paths);
                          }}
                        >
                          + Пачкой
                        </button>
                      </div>
                    </div>
                    <div
                      className="source"
                      style={{ cursor: 'pointer' }}
                      onClick={() => void s.pickSecondVideo()}
                      title="Нажмите, чтобы выбрать своё второе видео с диска"
                    >
                      <SecondCardThumb path={s.second?.path ?? null} />
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="src-name">
                          {s.second
                            ? (s.secondLibrary.find(x => x.path === s.second?.path)?.title ??
                              s.second.path.split(/[\\/]/).pop())
                            : 'Выберите фон ниже или загрузите свой файл'}
                        </div>
                        <div className="src-meta">
                          {s.second
                            ? s.composition === 'dual'
                              ? 'в превью снизу · зациклено · без звука'
                              : s.composition === 'pip'
                                ? 'в превью PiP · без звука'
                                : 'выбрано — нажмите 50/50 или PiP выше'
                            : 'готовая библиотека + поддержка любых своих MP4/MOV'}
                        </div>
                      </div>
                      {s.second ? (
                        <button
                          className="link"
                          style={{ marginLeft: 'auto' }}
                          onClick={e => {
                            e.stopPropagation();
                            s.clearSecondVideo();
                          }}
                        >
                          убрать
                        </button>
                      ) : null}
                    </div>

                    {s.second ? (
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          marginTop: 8,
                          padding: '6px 8px',
                          borderRadius: 7,
                          background: '#131720',
                          border: '1px solid #232936',
                          cursor: 'pointer',
                        }}
                        onClick={() => s.setSecondRandomOffset(!s.secondRandomOffset)}
                        title="Чтобы клипы пачки не начинались с одного и того же кадра геймплея"
                      >
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--v2-text)' }}>
                            Разный старт фона для каждого клипа
                          </div>
                          <div style={{ fontSize: 9.5, color: 'var(--v2-text3)' }}>
                            {s.secondRandomOffset
                              ? s.second.duration && s.second.duration > 4
                                ? `клип #${activeIndex + 1} стартует с ${fmtClock(activeSecondOffset)}`
                                : 'каждый клип пачки начнёт фон со своего момента'
                              : 'все клипы пачки начинают фон с 00:00'}
                          </div>
                        </div>
                        <span className={cn('sw', s.secondRandomOffset && 'on')} />
                      </div>
                    ) : null}

                    <div className="lib-filters">
                      <button
                        className={cn('lib-filter', libTag === 'all' && 'on')}
                        onClick={() => setLibTag('all')}
                      >
                        Все · {s.secondLibrary.length}
                      </button>
                      {TAG_ORDER.map(tag => {
                        const cnt =
                          tag === 'own'
                            ? s.secondLibrary.filter(x => !x.builtin).length
                            : s.secondLibrary.filter(x => x.tag === tag).length;
                        return (
                          <button
                            key={tag}
                            className={cn('lib-filter', libTag === tag && 'on')}
                            onClick={() => setLibTag(tag)}
                          >
                            {TAG_LABELS[tag]}
                            {cnt ? ` · ${cnt}` : ''}
                          </button>
                        );
                      })}
                    </div>

                    {(() => {
                      const visibleLib = s.secondLibrary.filter(item => {
                        if (libTag === 'all') return true;
                        if (libTag === 'own') return !item.builtin;
                        return item.tag === libTag;
                      });
                      return (
                        <div className="lib-grid">
                          {libTag === 'own' ? (
                            <button
                              className="lib-card"
                              style={{
                                borderStyle: 'dashed',
                                justifyContent: 'center',
                                alignItems: 'center',
                                minHeight: 82,
                              }}
                              onClick={() => void s.pickSecondVideo()}
                              title="Добавить любое своё видео с компьютера"
                            >
                              <Plus
                                size={16}
                                style={{ color: 'var(--v2-accent)', margin: '6px 0 2px' }}
                              />
                              <span className="lib-name" style={{ textAlign: 'center' }}>
                                + Свой файл
                              </span>
                              <span className="lib-meta" style={{ textAlign: 'center' }}>
                                MP4 · MOV · WebM
                              </span>
                            </button>
                          ) : null}
                          {visibleLib.map(item => (
                            <button
                              key={item.path}
                              className={cn('lib-card', s.second?.path === item.path && 'on')}
                              onClick={() => s.applySecondItem(item)}
                              title={item.builtin ? `${item.title} (встроенный фон)` : item.path}
                            >
                              <LibThumb path={item.path} />
                              <span className="lib-name">{item.title}</span>
                              <span className="lib-meta">
                                {item.builtin
                                  ? TAG_LABELS[item.tag]
                                  : `Своё · ${TAG_LABELS[item.tag]}`}
                                {item.duration ? ` · ${fmtClock(item.duration)}` : ''}
                              </span>
                              {!item.builtin ? (
                                <span
                                  className="lib-del"
                                  title="Убрать из библиотеки"
                                  onClick={event => {
                                    event.stopPropagation();
                                    s.removeSecondFromLibrary(item.path);
                                  }}
                                >
                                  ×
                                </span>
                              ) : null}
                            </button>
                          ))}
                        </div>
                      );
                    })()}
                  </div>

                  <div className="sec">
                    <div className="sec-h">
                      <div className="sec-t">Заголовок-хук (первые секунды)</div>
                      <span
                        className={cn('sw', s.hookConfig.enabled && 'on')}
                        style={{ cursor: 'pointer' }}
                        onClick={() => s.patchHookConfig({ enabled: !s.hookConfig.enabled })}
                      />
                    </div>
                    <input
                      type="text"
                      disabled={!active}
                      value={active?.hook ?? ''}
                      placeholder={active ? `По умолчанию: ${activeHookText}` : 'Выберите клип'}
                      onChange={e => {
                        if (active) s.updateMomentHook(active.id, e.target.value);
                      }}
                      style={{
                        width: '100%',
                        padding: '6px 9px',
                        borderRadius: 7,
                        border: '1px solid #2A303B',
                        background: '#101319',
                        color: 'var(--v2-text)',
                        fontSize: 11.5,
                      }}
                    />
                    <div className="range" style={{ marginTop: 9 }}>
                      <div className="range-top">
                        <span>Длительность плашки</span>
                        <b>
                          {s.hookConfig.duration.toFixed(1)} с · Y {Math.round(s.hookConfig.y)}%
                        </b>
                      </div>
                      <input
                        type="range"
                        min={1.5}
                        max={5}
                        step={0.5}
                        value={s.hookConfig.duration}
                        onChange={e => s.patchHookConfig({ duration: Number(e.target.value) })}
                        style={{ width: '100%', accentColor: '#FF6B35' }}
                      />
                    </div>
                    <div className="sec-sub" style={{ marginTop: 5 }}>
                      Вшивается в готовый MP4 поверх видео. Перетаскивайте плашку прямо по кадру.
                    </div>
                  </div>

                  <div className="sec">
                    <div className="sec-h">
                      <div className="sec-t">Фоновая музыка · Auto-Ducking</div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <button className="link" onClick={() => void s.pickMusicFile()}>
                          + Своя…
                        </button>
                        <span
                          className={cn('sw', s.music.enabled && 'on')}
                          style={{ cursor: 'pointer' }}
                          onClick={() => s.patchMusic({ enabled: !s.music.enabled })}
                        />
                      </div>
                    </div>
                    <div className="chips" style={{ gap: 5 }}>
                      {s.musicLibrary.map(m => (
                        <button
                          key={m.path}
                          className={cn('chip', s.music.enabled && s.music.path === m.path && 'on')}
                          onClick={() => s.applyMusicItem(m)}
                          title={m.subtitle || m.path}
                        >
                          {m.title}
                        </button>
                      ))}
                    </div>
                    <div className="range" style={{ marginTop: 9 }}>
                      <div className="range-top">
                        <span>Громкость фона</span>
                        <b>{Math.round(s.music.volume)}%</b>
                      </div>
                      <input
                        type="range"
                        min={5}
                        max={65}
                        step={1}
                        value={Math.round(s.music.volume)}
                        onChange={e => s.patchMusic({ volume: Number(e.target.value) })}
                        style={{ width: '100%', accentColor: '#FF6B35' }}
                      />
                    </div>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        marginTop: 7,
                        cursor: 'pointer',
                      }}
                      onClick={() => s.patchMusic({ ducking: !s.music.ducking })}
                    >
                      <span style={{ fontSize: 10.5, color: 'var(--v2-text2)' }}>
                        Приглушать во время речи спикера
                      </span>
                      <span className={cn('sw', s.music.ducking && 'on')} />
                    </div>
                  </div>

                  <div className="sec">
                    <div className="sec-h">
                      <div className="sec-t">Темп и чистка пауз</div>
                      <span className="sec-note">{s.speed.toFixed(2).replace(/\.00$/, '')}×</span>
                    </div>
                    <div className="chips">
                      {[1, 1.05, 1.1, 1.15, 1.25].map(spd => (
                        <button
                          key={spd}
                          className={cn('chip', Math.abs(s.speed - spd) < 0.01 && 'on')}
                          onClick={() => s.setSpeed(spd)}
                        >
                          {spd}×
                        </button>
                      ))}
                    </div>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        marginTop: 9,
                        padding: '6px 8px',
                        borderRadius: 7,
                        background: '#131720',
                        border: '1px solid #232936',
                        cursor: 'pointer',
                      }}
                      onClick={() => s.setTrimSilence(!s.trimSilence)}
                      title="Автоматически вырезает глухие паузы длиннее 0.6 с с синхронным сдвигом субтитров"
                    >
                      <div>
                        <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--v2-text)' }}>
                          Вырезать паузы &gt; 0.6 с (Jump-Cut)
                        </div>
                        <div style={{ fontSize: 9.5, color: 'var(--v2-text3)' }}>
                          убирает тишину между фразами без рассинхрона субтитров
                        </div>
                      </div>
                      <span className={cn('sw', s.trimSilence && 'on')} />
                    </div>
                  </div>

                  <div className="insp-foot">
                    <div className="foot-note">
                      <Layers size={13} />
                      Настройки применятся ко всем выбранным клипам пачки.
                    </div>
                    <button className="btn-accent btn-wide" onClick={() => setView('export')}>
                      К экспорту пачки
                    </button>
                  </div>
                </div>
              )}

              {tab === 'subs' && (
                <div className="panel" style={{ display: 'flex', overflowY: 'auto' }}>
                  <div className="sec">
                    <div className="sec-h">
                      <div className="sec-t">Локальные субтитры (офлайн)</div>
                      <span
                        className={cn('sw', s.subs.enabled && 'on')}
                        onClick={() => s.patchSubs({ enabled: !s.subs.enabled })}
                        style={{ cursor: 'pointer' }}
                      />
                    </div>
                    <div className="chips">
                      {(
                        [
                          { id: 'auto', label: 'Авто' },
                          { id: 'ru', label: 'Русский' },
                          { id: 'en', label: 'English' },
                        ] as const
                      ).map(lng => (
                        <button
                          key={lng.id}
                          className={cn('chip', s.subsLang === lng.id && 'on')}
                          onClick={() => s.setSubsLang(lng.id)}
                        >
                          {lng.label}
                        </button>
                      ))}
                      <span
                        className="sec-note"
                        style={{ marginLeft: 'auto', alignSelf: 'center' }}
                      >
                        {s.cues.length ? `${s.cues.length} реплик` : 'не распознано'}
                      </span>
                    </div>

                    <div style={{ display: 'grid', gap: 6, marginTop: 9 }}>
                      <button
                        className="btn-accent btn-wide"
                        onClick={() => {
                          setShowCueEditor(true);
                          void s.transcribe({ force: s.cues.length > 0 });
                        }}
                        disabled={!s.source || s.transcript.status === 'running'}
                      >
                        <Sparkles size={14} />
                        {s.transcript.status === 'running'
                          ? `Локально распознаю · ${Math.round(s.transcript.percent)}%`
                          : s.cues.length
                            ? selected.length > 0
                              ? 'Перераспознать клипы локально'
                              : 'Перераспознать речь локально'
                            : selected.length > 0
                              ? `Сделать субтитры локально (${selected.length} ${plural(selected.length, 'клип', 'клипа', 'клипов')})`
                              : 'Сделать субтитры локально'}
                      </button>

                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        {selected.length > 0 && (s.source?.info.duration ?? 0) > 90 ? (
                          <button
                            className="btn sm"
                            style={{ flex: 1, justifyContent: 'center' }}
                            disabled={!s.source || s.transcript.status === 'running'}
                            onClick={() => {
                              setShowCueEditor(true);
                              void s.transcribe({ full: true, force: true });
                            }}
                            title="Распознать речь сразу во всём длинном исходнике"
                          >
                            Весь исходник
                          </button>
                        ) : null}
                        <button
                          className="btn sm"
                          style={{ flex: 1, justifyContent: 'center' }}
                          disabled={!s.source}
                          onClick={() => {
                            const startAt = Math.max(
                              active?.start ?? 0,
                              time || (active?.start ?? 0)
                            );
                            const endAt = active
                              ? Math.min(active.end, startAt + 2.5)
                              : startAt + 2.5;
                            setShowCueEditor(true);
                            void s.addCue(
                              startAt,
                              Math.max(startAt + 0.6, endAt),
                              'Введите текст субтитров'
                            );
                          }}
                          title="Добавить свою реплику в текущей точке таймлайна"
                        >
                          <Plus size={12} />
                          Своя реплика
                        </button>
                        <button
                          className="btn sm"
                          style={{ flex: 1, justifyContent: 'center' }}
                          onClick={() => {
                            setShowCueEditor(true);
                            void s.importSrt();
                          }}
                          title="Загрузить готовый файл субтитров .srt с диска"
                        >
                          <FolderOpen size={12} />
                          .SRT
                        </button>
                      </div>
                    </div>

                    {s.transcript.status === 'running' ? (
                      <div style={{ marginTop: 8 }}>
                        <div className="sec-note" style={{ marginBottom: 4 }}>
                          {s.transcript.message || 'Идёт локальное распознавание…'}
                        </div>
                        <div className="progress" style={{ marginTop: 0 }}>
                          <i
                            style={{ width: `${Math.max(3, Math.round(s.transcript.percent))}%` }}
                          />
                        </div>
                      </div>
                    ) : null}

                    {s.transcript.status === 'error' && s.transcript.error ? (
                      <div className="callout" style={{ marginTop: 9 }}>
                        <p>{s.transcript.error}</p>
                      </div>
                    ) : null}

                    {whisperReady === true && s.transcript.status !== 'error' ? (
                      <div className="sec-sub" style={{ marginTop: 8, color: '#7BE3AE' }}>
                        ✓ Встроена локальная модель Whisper Small (работает на вашем Mac без
                        интернета и облака).
                      </div>
                    ) : whisperReady === false ? (
                      <div className="callout" style={{ marginTop: 8 }}>
                        <p>
                          Локальная модель Whisper не найдена в ресурсах приложения. Вы всё равно
                          можете добавить реплики кнопкой «+ Своя реплика» или загрузить{' '}
                          <code>.srt</code>.
                        </p>
                      </div>
                    ) : null}
                  </div>

                  <div className="sec">
                    <div className="sec-h">
                      <div className="sec-t">Стиль субтитров</div>
                      <span className="sec-note">12 стилей</span>
                    </div>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        marginBottom: 10,
                        padding: '6px 8px',
                        borderRadius: 7,
                        background: '#131720',
                        border: '1px solid #232936',
                        cursor: 'pointer',
                      }}
                      onClick={() =>
                        s.patchSubs({
                          karaoke: !(s.subs.karaoke || s.subs.style === 'karaoke'),
                        })
                      }
                      title="Подсвечивать каждое слово по ходу речи на любом стиле"
                    >
                      <div>
                        <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--v2-text)' }}>
                          Караоке-подсветка по словам
                        </div>
                        <div style={{ fontSize: 9.5, color: 'var(--v2-text3)' }}>
                          выделяет произносимое слово цветом на любом стиле
                        </div>
                      </div>
                      <span
                        className={cn('sw', (s.subs.karaoke || s.subs.style === 'karaoke') && 'on')}
                      />
                    </div>
                    <div className="styles">
                      {SUB_STYLES.map(style => {
                        const on = (s.subs.style || 'classic') === style.id;
                        return (
                          <button
                            key={style.id}
                            className={cn('style-card', on && 'on')}
                            onClick={() =>
                              s.patchSubs({
                                style: style.id,
                                size: style.size,
                                color: style.color,
                                outline: style.outline,
                                font: style.font,
                                uppercase: Boolean(style.uppercase),
                                karaoke: style.id === 'karaoke' ? true : Boolean(s.subs.karaoke),
                              })
                            }
                          >
                            <span
                              className={cn('st-prev', style.id)}
                              style={{ fontFamily: `"${style.font}", sans-serif` }}
                            >
                              <span>{style.sample}</span>
                            </span>
                            <span className="st-name">{style.name}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="sec">
                    <div className="sec-h">
                      <div className="sec-t">Шрифт (кириллица)</div>
                      <span className="sec-note">{SUB_FONTS.length} шт</span>
                    </div>
                    <select
                      value={s.subs.font || 'Montserrat'}
                      onChange={e => s.patchSubs({ font: e.target.value })}
                      style={{
                        width: '100%',
                        height: 34,
                        borderRadius: 7,
                        border: '1px solid #2A303B',
                        background: '#141821',
                        color: 'var(--v2-text)',
                        padding: '0 10px',
                        fontSize: 12,
                        fontFamily: `"${s.subs.font || 'Montserrat'}", sans-serif`,
                      }}
                    >
                      {SUB_FONTS.map(f => (
                        <option key={f.family} value={f.family}>
                          {f.label} · {f.group}
                        </option>
                      ))}
                    </select>

                    <div className="range" style={{ marginTop: 12 }}>
                      <div className="range-top">
                        <span>Размер</span>
                        <b>{Math.round(s.subs.size)} px</b>
                      </div>
                      <input
                        type="range"
                        min={40}
                        max={140}
                        value={Math.round(s.subs.size)}
                        onChange={e => s.patchSubs({ size: Number(e.target.value) })}
                        style={{ width: '100%', accentColor: '#FF6B35' }}
                        aria-label="Размер субтитров"
                      />
                    </div>

                    <div className="range" style={{ marginTop: 8 }}>
                      <div className="range-top">
                        <span>Обводка</span>
                        <b>{s.subs.outline.toFixed(1)} px</b>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={8}
                        step={0.5}
                        value={s.subs.outline}
                        onChange={e => s.patchSubs({ outline: Number(e.target.value) })}
                        style={{ width: '100%', accentColor: '#FF6B35' }}
                        aria-label="Обводка субтитров"
                      />
                    </div>

                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        marginTop: 10,
                      }}
                    >
                      <span style={{ fontSize: 11, color: 'var(--v2-text2)' }}>
                        ВСЕ ЗАГЛАВНЫЕ (КАПС)
                      </span>
                      <span
                        className={cn('sw', s.subs.uppercase && 'on')}
                        style={{ cursor: 'pointer' }}
                        onClick={() => s.patchSubs({ uppercase: !s.subs.uppercase })}
                      />
                    </div>
                  </div>

                  <div className="sec">
                    <div className="sec-h">
                      <div className="sec-t">Цвет текста</div>
                      <span className="sec-note">{s.subs.color}</span>
                    </div>
                    <div className="swatches">
                      {[
                        '#FFFFFF',
                        '#FFE66D',
                        '#FF6B35',
                        '#35D07F',
                        '#5AA9FF',
                        '#FF5C7A',
                        '#C084FC',
                      ].map(color => (
                        <button
                          key={color}
                          className={cn('swatch', s.subs.color.toUpperCase() === color && 'on')}
                          style={{ background: color }}
                          onClick={() => s.patchSubs({ color })}
                        />
                      ))}
                      <label
                        className="swatch more"
                        title="Свой цвет"
                        style={{ cursor: 'pointer', position: 'relative', overflow: 'hidden' }}
                      >
                        +
                        <input
                          type="color"
                          value={s.subs.color}
                          onChange={e => s.patchSubs({ color: e.target.value.toUpperCase() })}
                          style={{ position: 'absolute', inset: 0, opacity: 0, cursor: 'pointer' }}
                        />
                      </label>
                    </div>
                  </div>

                  <div className="sec">
                    <div className="sec-h">
                      <div className="sec-t">Свободное размещение</div>
                      <span className="sec-note">тяните прямо на видео</span>
                    </div>
                    <div className="pos-row">
                      <div className="pad">
                        {[18, 50, 62].map(y =>
                          [20, 50, 80].map(x => (
                            <button
                              key={`${x}-${y}`}
                              className={
                                Math.abs(s.subs.x - x) < 9 && Math.abs(s.subs.y - y) < 9 ? 'on' : ''
                              }
                              onClick={() => s.patchSubs({ x, y })}
                              title={`X ${x}% · Y ${y}%`}
                            />
                          ))
                        )}
                      </div>
                      <div className="pos-fields">
                        <label className="field">
                          <span>X</span>
                          <input
                            type="number"
                            min={5}
                            max={95}
                            value={Math.round(s.subs.x)}
                            onChange={e =>
                              s.patchSubs({
                                x: Math.max(5, Math.min(95, Number(e.target.value) || 50)),
                              })
                            }
                            style={{
                              width: 48,
                              background: 'none',
                              border: 0,
                              outline: 0,
                              color: 'var(--v2-text)',
                              fontWeight: 600,
                            }}
                          />
                          <span className="u">%</span>
                        </label>
                        <label className="field">
                          <span>Y</span>
                          <input
                            type="number"
                            min={5}
                            max={95}
                            value={Math.round(s.subs.y)}
                            onChange={e =>
                              s.patchSubs({
                                y: Math.max(5, Math.min(95, Number(e.target.value) || 60)),
                              })
                            }
                            style={{
                              width: 48,
                              background: 'none',
                              border: 0,
                              outline: 0,
                              color: 'var(--v2-text)',
                              fontWeight: 600,
                            }}
                          />
                          <span className="u">%</span>
                        </label>
                      </div>
                    </div>
                  </div>

                  {/* Редактор текста субтитров + экспорт SRT */}
                  <div className="sec" style={{ borderBottom: 0 }}>
                    <div className="sec-h">
                      <div className="sec-t">Текст реплик ({clipCues.length})</div>
                      <div style={{ display: 'flex', gap: 8 }}>
                        {s.cues.length > 0 ? (
                          <button className="link" onClick={downloadSrtFile}>
                            SRT ↓
                          </button>
                        ) : null}
                        <button className="link" onClick={() => setShowCueEditor(v => !v)}>
                          {showCueEditor ? 'скрыть' : 'править'}
                        </button>
                      </div>
                    </div>
                    {showCueEditor ? (
                      clipCues.length ? (
                        <div style={{ display: 'grid', gap: 6, maxHeight: 240, overflowY: 'auto' }}>
                          {clipCues.map(({ cue, index }) => (
                            <div key={index} style={{ display: 'grid', gap: 3 }}>
                              <div
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'space-between',
                                }}
                              >
                                <button
                                  className="sec-note"
                                  style={{ textAlign: 'left' }}
                                  onClick={() => compPlayerRef.current?.seek(cue.start)}
                                >
                                  {fmtClock(cue.start)} – {fmtClock(cue.end)}
                                </button>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 3 }}>
                                  <button
                                    className="sec-note"
                                    title="Сдвинуть фразу на 0.2с раньше"
                                    onClick={() => s.nudgeCue(index, -0.2, -0.2)}
                                    style={{
                                      padding: '1px 4px',
                                      borderRadius: 4,
                                      border: '1px solid #252B36',
                                      background: '#141821',
                                    }}
                                  >
                                    −0.2с
                                  </button>
                                  <button
                                    className="sec-note"
                                    title="Сдвинуть фразу на 0.2с позже"
                                    onClick={() => s.nudgeCue(index, 0.2, 0.2)}
                                    style={{
                                      padding: '1px 4px',
                                      borderRadius: 4,
                                      border: '1px solid #252B36',
                                      background: '#141821',
                                    }}
                                  >
                                    +0.2с
                                  </button>
                                  <button
                                    className="sec-note"
                                    title="Продлить конец фразы на 0.2с"
                                    onClick={() => s.nudgeCue(index, 0, 0.2)}
                                    style={{
                                      padding: '1px 4px',
                                      borderRadius: 4,
                                      border: '1px solid #252B36',
                                      background: '#141821',
                                    }}
                                  >
                                    длиннее
                                  </button>
                                  <button
                                    className="sec-note"
                                    title="Удалить реплику"
                                    onClick={() => s.removeCue(index)}
                                    style={{ padding: '0 4px' }}
                                  >
                                    ×
                                  </button>
                                </div>
                              </div>
                              <input
                                value={cue.text}
                                onChange={e => s.updateCue(index, e.target.value)}
                                style={{
                                  width: '100%',
                                  padding: '5px 8px',
                                  borderRadius: 6,
                                  border: '1px solid #2A303B',
                                  background: '#101319',
                                  color: 'var(--v2-text)',
                                  fontSize: 11,
                                }}
                              />
                            </div>
                          ))}
                          <button className="btn sm" onClick={() => void s.saveCues()}>
                            <Save size={12} />
                            Сохранить правки в SRT
                          </button>
                        </div>
                      ) : (
                        <div className="sec-sub">
                          Нажмите «Сделать субтитры локально» выше или добавьте текст кнопкой «+
                          Своя реплика».
                        </div>
                      )
                    ) : null}
                  </div>
                </div>
              )}

              {tab === 'banner' && (
                <div className="panel" style={{ display: 'flex', overflowY: 'auto' }}>
                  <div className="sec">
                    <div className="sec-h">
                      <div className="sec-t">PNG-баннер</div>
                      <span
                        className={cn('sw', s.banner?.enabled && 'on')}
                        style={{ cursor: 'pointer' }}
                        onClick={() =>
                          s.banner
                            ? s.patchBanner({ enabled: !s.banner.enabled })
                            : void s.pickBanner()
                        }
                      />
                    </div>
                    <div className="file-card">
                      <div className="file-thumb">
                        <span className="sq" />
                        <span className="bars">
                          <i />
                          <i />
                          <i />
                        </span>
                      </div>
                      <div>
                        <div className="bn-name" style={{ maxWidth: 140 }}>
                          {s.banner?.path?.split(/[\\/]/).pop() ?? 'не загружен'}
                        </div>
                        <div className="bn-meta">PNG · тяните прямо на видео</div>
                      </div>
                      <button
                        className="iconbtn"
                        style={{ marginLeft: 'auto' }}
                        onClick={() => void s.pickBanner()}
                      >
                        <FolderOpen size={16} />
                      </button>
                    </div>
                  </div>

                  <div className="sec">
                    <div className="sec-h">
                      <div className="sec-t">Положение и размер</div>
                      <span className="sec-note">
                        X {Math.round(s.banner?.x ?? 50)}% · Y {Math.round(s.banner?.y ?? 86)}%
                      </span>
                    </div>
                    <div className="range" style={{ marginTop: 4 }}>
                      <div className="range-top">
                        <span>Ширина на кадре</span>
                        <b>{bannerScale}%</b>
                      </div>
                      <input
                        type="range"
                        min={15}
                        max={90}
                        value={bannerScale}
                        onChange={e => s.patchBanner({ scale: Number(e.target.value) })}
                        style={{ width: '100%', accentColor: '#FF6B35' }}
                      />
                    </div>
                  </div>

                  <div className="insp-foot">
                    <div className="foot-note">
                      <Shield size={13} />
                      Баннер бесплатный, без лимита вставок.
                    </div>
                    <button className="btn btn-wide" onClick={() => setTab('comp')}>
                      Готово
                    </button>
                  </div>
                </div>
              )}

              {tab === 'crop' && (
                <div className="panel" style={{ display: 'flex', overflowY: 'auto' }}>
                  <div className="sec">
                    <div className="sec-h">
                      <div className="sec-t">Формат кадра</div>
                      <span className="sec-note">{fmtSpec.dims}</span>
                    </div>
                    <div className="chips">
                      {FORMATS.slice(0, 4).map(f => (
                        <button
                          key={f.id}
                          className={cn('chip', s.format === f.id && 'on')}
                          onClick={() => s.setFormat(f.id)}
                        >
                          {f.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {s.composition === 'blur' ? (
                    <div className="sec">
                      <div className="callout" style={{ marginTop: 0 }}>
                        <p>
                          Сейчас включён режим <b>«Весь кадр + размытие»</b> — исходник вписан
                          целиком без обрезки. Чтобы двигать и приближать кадр, переключитесь на
                          заполнение кадра.
                        </p>
                      </div>
                      <button
                        className="btn sm"
                        style={{ width: '100%', justifyContent: 'center', marginTop: 8 }}
                        onClick={() => s.setComposition('clean')}
                      >
                        Переключить на обрезку кадра
                      </button>
                    </div>
                  ) : null}

                  <div className="sec">
                    <div className="sec-h">
                      <div className="sec-t">Положение и зум кадра</div>
                      <span className="sec-note">
                        X {Math.round(effectiveCropX)}% · Y {Math.round(crop.panY)}% ·{' '}
                        {Math.round(crop.zoom)}%
                      </span>
                    </div>
                    <div className="range" style={{ marginTop: 6 }}>
                      <div className="range-top">
                        <span>Зум кадра</span>
                        <b>{Math.round(crop.zoom)}%</b>
                      </div>
                      <input
                        type="range"
                        min={100}
                        max={200}
                        step={2}
                        value={crop.zoom}
                        disabled={s.composition === 'blur'}
                        onChange={e => patchCrop({ zoom: Number(e.target.value) })}
                        style={{ width: '100%', accentColor: '#FF6B35' }}
                      />
                    </div>
                    <div className="range" style={{ marginTop: 8 }}>
                      <div className="range-top">
                        <span>Сдвиг по горизонтали (X)</span>
                        <b>{Math.round(crop.panX)}%</b>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={100}
                        value={crop.panX}
                        disabled={s.composition === 'blur'}
                        onChange={e => patchCrop({ panX: Number(e.target.value), track: false })}
                        style={{ width: '100%', accentColor: '#FF6B35' }}
                      />
                    </div>
                    <div className="range" style={{ marginTop: 8 }}>
                      <div className="range-top">
                        <span>Сдвиг по вертикали (Y)</span>
                        <b>{Math.round(crop.panY)}%</b>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={100}
                        value={crop.panY}
                        disabled={s.composition === 'blur'}
                        onChange={e => patchCrop({ panY: Number(e.target.value) })}
                        style={{ width: '100%', accentColor: '#FF6B35' }}
                      />
                    </div>
                    {horizontalLockedAt100 ? (
                      <div className="sec-sub" style={{ marginTop: 6, color: '#FFE66D' }}>
                        Исходник уже совпадает с форматом {s.format}. Поставьте Зум 115–130%, чтобы
                        двигать кадр влево/вправо и вверх/вниз.
                      </div>
                    ) : null}
                  </div>

                  <div className="sec">
                    <div className="sec-h">
                      <div className="sec-t">Авто-слежение за лицом</div>
                      <span
                        className={cn('sw', crop.track && 'on')}
                        style={{ cursor: 'pointer' }}
                        onClick={() => patchCrop({ track: !crop.track })}
                      />
                    </div>
                    <div className="range" style={{ marginTop: 8 }}>
                      <div className="range-top">
                        <span>Плавность слежения</span>
                        <b>{crop.smooth}%</b>
                      </div>
                      <input
                        type="range"
                        min={10}
                        max={100}
                        value={crop.smooth}
                        onChange={e => patchCrop({ smooth: Number(e.target.value) })}
                        style={{ width: '100%', accentColor: '#FF6B35' }}
                      />
                    </div>
                    <div className="range" style={{ marginTop: 8 }}>
                      <div className="range-top">
                        <span>Мёртвая зона</span>
                        <b>{crop.dead}%</b>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={25}
                        value={crop.dead}
                        onChange={e => patchCrop({ dead: Number(e.target.value) })}
                        style={{ width: '100%', accentColor: '#FF6B35' }}
                      />
                    </div>
                  </div>

                  <div className="sec">
                    <div className="sec-h">
                      <div className="sec-t">Траектория лица</div>
                      <span className="sec-note">
                        {faceTraj &&
                        cropTarget &&
                        faceTraj.clipId === cropTarget.id &&
                        faceTraj.faceCoveragePct > 0
                          ? `${faceTraj.maxSpeedPctPerSec}%/с`
                          : '≤ 12%/с'}
                      </span>
                    </div>
                    <svg className="traj" viewBox="0 0 320 56" preserveAspectRatio="none">
                      <line
                        x1="0"
                        y1="28"
                        x2="320"
                        y2="28"
                        stroke="#2E3541"
                        strokeWidth="1"
                        strokeDasharray="3 4"
                      />
                      <path
                        d={
                          hasValidFaceTraj && faceTraj && faceTraj.points.length > 1
                            ? faceTraj.points
                                .map((pt, idx) => {
                                  const x = (idx / (faceTraj.points.length - 1)) * 320;
                                  const y = 52 - (pt.xPercent / 100) * 48;
                                  return `${idx === 0 ? 'M' : 'L'}${x.toFixed(1)} ${y.toFixed(1)}`;
                                })
                                .join(' ')
                            : `M0 ${(52 - (effectiveCropX / 100) * 48).toFixed(1)} L320 ${(52 - (effectiveCropX / 100) * 48).toFixed(1)}`
                        }
                        fill="none"
                        stroke="#FF6B35"
                        strokeWidth="2"
                      />
                    </svg>
                    <div className="tmeta">
                      {faceBusy
                        ? 'Ищу лицо спикера на кадрах клипа…'
                        : faceTraj && cropTarget && faceTraj.clipId === cropTarget.id
                          ? !faceTraj.available
                            ? 'Детектор лица недоступен — работает ручной сдвиг X/Y и Зум'
                            : faceTraj.faceCoveragePct > 0
                              ? `${faceTraj.jumps} скачков · лицо в кадре ${faceTraj.faceCoveragePct}% · центр ${faceTraj.avgXPercent}%${!crop.track ? ' (выкл — ручной X)' : ''}`
                              : 'Лицо крупным планом не обнаружено — работает ручной сдвиг X/Y'
                          : 'При включении тумблера лицо сканируется автоматически.'}
                    </div>
                    <button
                      className="btn sm"
                      style={{ width: '100%', justifyContent: 'center', marginTop: 8 }}
                      disabled={!s.source || !cropTarget || faceBusy}
                      onClick={() => {
                        patchCrop({ track: true });
                        void runFaceScan();
                      }}
                    >
                      {faceBusy ? 'Сканирую лицо…' : 'Пересканировать лицо на клипе'}
                    </button>
                  </div>

                  <div className="sec">
                    <div className="sec-h">
                      <div className="sec-t">Safe-зоны TikTok</div>
                      <span
                        className={cn('sw', s.safe && 'on')}
                        style={{ cursor: 'pointer' }}
                        onClick={() => s.setSafe(!s.safe)}
                      />
                    </div>
                    <div className="sec-sub" style={{ marginTop: 4 }}>
                      Сверху 10%, снизу 34%. Подсказка для проверки перекрытия кнопками.
                    </div>
                  </div>

                  <div className="insp-foot">
                    <button
                      className="btn btn-wide"
                      onClick={() => {
                        patchCrop({ panX: 50, panY: 50, zoom: 100 });
                        setFaceTraj(null);
                      }}
                    >
                      Сбросить кадр по центру
                    </button>
                  </div>
                </div>
              )}
            </div>
          </aside>

          {/* ---------- экран Моменты ---------- */}
          <main className="stage" style={{ display: view === 'moments' ? 'flex' : 'none' }}>
            <MomentsStage
              onCompose={id => {
                s.setActiveClipId(id);
                setView('composition');
                setTab('comp');
              }}
              onEditor={() => {
                s.focus(null);
                setView('editor');
              }}
            />
          </main>
          <aside className="inspector" style={{ display: view === 'moments' ? 'flex' : 'none' }}>
            <MomentsInspector
              active={view === 'moments'}
              onCompose={id => {
                s.setActiveClipId(id);
                setView('composition');
                setTab('comp');
              }}
              onEditor={id => {
                s.focus(id);
                setView('editor');
              }}
              onExport={() => setView('export')}
            />
          </aside>

          {/* ---------- экран Свободный редактор ---------- */}
          <EditorView
            active={view === 'editor'}
            onCompose={id => {
              s.setActiveClipId(id);
              setView('composition');
              setTab('comp');
            }}
            onExport={() => setView('export')}
          />

          {/* ---------- экран Настройки ---------- */}
          <main className="stage" style={{ display: view === 'settings' ? 'flex' : 'none' }}>
            <SettingsStage />
          </main>
          <aside className="inspector" style={{ display: view === 'settings' ? 'flex' : 'none' }}>
            <SettingsInspector />
          </aside>

          {/* ---------- экран Экспорт ---------- */}
          <main className="stage" style={{ display: view === 'export' ? 'flex' : 'none' }}>
            <ExportStage
              active={view === 'export'}
              onOpenSubs={() => {
                setView('composition');
                setTab('subs');
              }}
            />
          </main>
          <aside className="inspector" style={{ display: view === 'export' ? 'flex' : 'none' }}>
            <ExportInspector />
          </aside>

          {/* ---------- экран Источник ---------- */}
          <main className="stage" style={{ display: view === 'source' ? 'flex' : 'none' }}>
            <SourceStage
              active={view === 'source'}
              onMoments={() => setView('moments')}
              onEditor={() => {
                s.focus(null);
                setView('editor');
              }}
            />
          </main>
          <aside className="inspector" style={{ display: view === 'source' ? 'flex' : 'none' }}>
            <SourceInspector
              onMoments={() => setView('moments')}
              onEditor={() => {
                s.focus(null);
                setView('editor');
              }}
            />
          </aside>
        </div>
      </div>
    </div>
  );
}

export function HookBadge({
  text,
  frameW,
  frameH,
}: {
  text: string;
  frameW: number;
  frameH: number;
}) {
  const lines = wrapHookLines(text, 26);
  if (!lines.length) return null;
  const scale = Math.min(frameW, frameH) / 1080;
  const fontPx = Math.max(9.5, 62 * 0.84 * scale);
  const padY = Math.max(3, Math.round(14 * scale));
  const padX = Math.max(7, Math.round(24 * scale));
  return (
    <div
      style={{
        display: 'inline-flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: Math.max(1, Math.round(3 * scale)),
        fontFamily: '"Montserrat", sans-serif',
        fontWeight: 800,
        fontSize: `${fontPx.toFixed(1)}px`,
        lineHeight: 1.18,
        color: '#FFE66D',
        textAlign: 'center',
        pointerEvents: 'none',
      }}
    >
      {lines.map((line, idx) => (
        <span
          key={idx}
          style={{
            background: 'rgba(12, 16, 20, 0.86)',
            padding: `${padY}px ${padX}px`,
            borderRadius: Math.max(4, Math.round(12 * scale)),
            boxShadow: '0 4px 14px rgba(0,0,0,0.45)',
            whiteSpace: 'nowrap',
          }}
        >
          {line}
        </span>
      ))}
    </div>
  );
}

export function LiveCaption({
  cue,
  hasAnyCues,
  playing,
  time,
  isLive,
  subs,
  frameW,
  frameH,
  style,
}: {
  cue: import('@/types').Cue | null;
  hasAnyCues: boolean;
  playing: boolean;
  time: number;
  isLive: boolean;
  subs: ReturnType<typeof useSession>['subs'];
  frameW: number;
  frameH: number;
  style: React.CSSProperties;
}) {
  /* Если речь уже распознана, то на паузах между фразами субтитр скрыт — 1:1 как в готовом MP4! */
  if (!cue) {
    if (hasAnyCues || playing) return null;
    const sampleWords = ['Пример', 'субтитров'];
    return <div style={style}>{sampleWords.join(' ')}</div>;
  }

  const words = cue.text.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  const lines = wrapSubtitleWords(words, subs, frameW, frameH);

  if (subs.karaoke || subs.style === 'karaoke') {
    const activeIdx = isLive ? activeWordIndex(cue, time) : Math.min(1, words.length - 1);
    const spokenColor =
      subs.color && subs.color.toUpperCase() !== '#FFFFFF' ? subs.color : '#FFE66D';
    return (
      <div style={style}>
        {lines.map((lineIdxs, lineNo) => (
          <div key={lineNo} style={{ whiteSpace: 'nowrap' }}>
            {lineIdxs.map((idx, pos) => (
              <span
                key={idx}
                style={{
                  color: idx <= activeIdx ? spokenColor : '#FFFFFF',
                }}
              >
                {words[idx]}
                {pos + 1 < lineIdxs.length ? ' ' : ''}
              </span>
            ))}
          </div>
        ))}
      </div>
    );
  }

  return (
    <div style={style}>
      {lines.map((lineIdxs, lineNo) => (
        <div key={lineNo} style={{ whiteSpace: 'nowrap' }}>
          {lineIdxs.map(idx => words[idx]).join(' ')}
        </div>
      ))}
    </div>
  );
}

function RailClipRow({
  index,
  start,
  duration,
  manual,
  path,
  selected,
  dual,
  onSelect,
}: {
  index: number;
  start: number;
  duration: number;
  manual: boolean;
  path: string | null;
  selected: boolean;
  dual: boolean;
  onSelect: () => void;
}) {
  const frame = useMomentFrame(path, start + Math.min(1.5, duration / 3));
  return (
    <button className={cn('clip-row', selected && 'sel')} onClick={onSelect}>
      <div
        className="thumb"
        style={
          frame
            ? { backgroundImage: `url(${frame})` }
            : { background: 'linear-gradient(160deg,#2A3140,#171B22)' }
        }
      />
      <div className="clip-txt">
        <div className="clip-name">
          {String(index + 1).padStart(2, '0')} · {manual ? 'ручной' : 'момент'} {fmtClock(start)}
        </div>
        <div className="clip-meta">
          {fmtClock(duration)}
          <span className={cn('badge', manual && 'grn')}>
            {manual ? 'свой' : dual ? '2 видео' : 'одно'}
          </span>
        </div>
      </div>
    </button>
  );
}

function HudRow({
  label,
  value,
  pct,
  warm,
  title,
}: {
  label: string;
  value: string;
  pct: number;
  warm?: boolean;
  title?: string;
}) {
  return (
    <div className="hud-row" title={title}>
      <span>{label}</span>
      <div className="hud-bar">
        <i
          className={cn(warm && 'warm')}
          style={{ width: `${Math.max(0, Math.min(100, pct))}%` }}
        />
      </div>
      <b>{value}</b>
    </div>
  );
}

/** Кадр-обложка для выбранного второго видео. */
function SecondCardThumb({ path }: { path: string | null }) {
  const frame = useMomentFrame(path, 0.8);
  return (
    <div
      className="src-thumb"
      style={
        frame
          ? {
              backgroundImage: `url(${frame})`,
              backgroundSize: 'cover',
              backgroundPosition: 'center',
            }
          : { background: 'linear-gradient(160deg,#2A3140,#171B22)' }
      }
    />
  );
}

/** Кадр-обложка для карточки библиотеки. */
function LibThumb({ path }: { path: string }) {
  const frame = useMomentFrame(path, 0.8);
  return (
    <span
      className="lib-thumb"
      style={
        frame
          ? {
              backgroundImage: `url(${frame})`,
              backgroundSize: 'cover',
              backgroundPosition: 'center',
            }
          : undefined
      }
    />
  );
}
