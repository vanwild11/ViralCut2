import {
  useCallback,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';

import { DEMO } from '@/lib/demo';
import { clipFileName, stemOf, toCoreMoment } from '@/lib/export';
import { awaitJobDone } from '@/lib/jobs';
import type { AppSettings } from '@/lib/settings';
import { cuesToSrt } from '@/lib/subtitles';
import { invoke, isTauri } from '@/lib/tauri';
import type {
  BannerState,
  ClipLook,
  Composition,
  CropState,
  Cue,
  ExportResult,
  ExportState,
  Format,
  HookState,
  Moment,
  MusicState,
  SecondVideo,
  Source,
  SubsLang,
  SubsState,
  TranscriptState,
} from '@/types';
import { EMPTY_EXPORT } from './sessionTypes';

const sleep = (ms: number) => new Promise(resolve => window.setTimeout(resolve, ms));

export function useExportRunner({
  sourceRef,
  momentsRef,
  selectedRef,
  setSelected,
  formatRef,
  compositionRef,
  secondRef,
  secondRandomRef,
  bannerRef,
  outputDirRef,
  subsRef,
  subsLangRef,
  transcriptRef,
  setTranscript,
  cuesRef,
  setCues,
  cuesDirtyRef,
  hookConfigRef,
  speedRef,
  musicRef,
  trimSilenceRef,
  namedFilesRef,
  generateCoversRef,
  settingsRef,
  cropRef,
  setNotice,
}: {
  sourceRef: MutableRefObject<Source | null>;
  momentsRef: MutableRefObject<Moment[]>;
  selectedRef: MutableRefObject<Set<number>>;
  setSelected: Dispatch<SetStateAction<Set<number>>>;
  formatRef: MutableRefObject<Format>;
  compositionRef: MutableRefObject<Composition>;
  secondRef: MutableRefObject<SecondVideo | null>;
  secondRandomRef: MutableRefObject<boolean>;
  bannerRef: MutableRefObject<BannerState | null>;
  outputDirRef: MutableRefObject<string | null>;
  subsRef: MutableRefObject<SubsState>;
  subsLangRef: MutableRefObject<SubsLang>;
  transcriptRef: MutableRefObject<TranscriptState>;
  setTranscript: Dispatch<SetStateAction<TranscriptState>>;
  cuesRef: MutableRefObject<Cue[]>;
  setCues: Dispatch<SetStateAction<Cue[]>>;
  cuesDirtyRef: MutableRefObject<boolean>;
  hookConfigRef: MutableRefObject<HookState>;
  speedRef: MutableRefObject<number>;
  musicRef: MutableRefObject<MusicState>;
  trimSilenceRef: MutableRefObject<boolean>;
  namedFilesRef: MutableRefObject<boolean>;
  generateCoversRef: MutableRefObject<boolean>;
  settingsRef: MutableRefObject<AppSettings>;
  cropRef: MutableRefObject<CropState>;
  setNotice: (msg: string | null) => void;
}) {
  const [exportState, setExportState] = useState<ExportState>(EMPTY_EXPORT);

  const openExportFolder = useCallback(async () => {
    const folder = exportState.folder || outputDirRef.current;
    if (!folder) {
      setNotice('Папка появится после экспорта.');
      return;
    }
    try {
      await invoke('open_folder', { path: folder });
    } catch (error) {
      setNotice(
        `Не удалось открыть папку: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }, [exportState.folder, outputDirRef, setNotice]);

  const cancelJob = useCallback(async () => {
    try {
      await invoke('cancel_job');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    }
  }, [setNotice]);

  const startExport = useCallback(async () => {
    const current = sourceRef.current;
    let picked = momentsRef.current.filter(moment => selectedRef.current.has(moment.id));
    if (!picked.length && momentsRef.current.length) {
      picked = [...momentsRef.current];
      const ids = new Set(picked.map(moment => moment.id));
      selectedRef.current = ids;
      setSelected(ids);
    }
    if (!current || !picked.length) {
      setNotice('Нет клипов для экспорта — вернитесь к моментам и выберите хотя бы один.');
      return;
    }
    setNotice(null);
    const project = (settingsRef.current.project || stemOf(current.path)).trim();
    let subsEnabled = subsRef.current.enabled;
    let exportSrtPath = transcriptRef.current.srtPath || null;

    if (
      subsEnabled &&
      isTauri() &&
      cuesRef.current.length > 0 &&
      (cuesDirtyRef.current || !exportSrtPath)
    ) {
      const srtBody = cuesToSrt(cuesRef.current);
      if (srtBody.trim()) {
        const savedPath = await invoke<string>('save_srt', { text: srtBody }).catch(() => null);
        if (savedPath) {
          exportSrtPath = savedPath;
          cuesDirtyRef.current = false;
          setTranscript(prev => ({
            ...prev,
            status: 'done',
            percent: 100,
            srtPath: savedPath,
            segments: cuesRef.current.length,
            lines: cuesRef.current.slice(0, 3).map(c => c.text),
          }));
        }
      }
    }

    if (subsEnabled && !exportSrtPath && isTauri()) {
      const ready = await invoke<boolean>('whisper_available').catch(() => true);
      if (!ready) {
        subsEnabled = false;
        setNotice('Whisper не найден в этой сборке — ролик соберётся без субтитров.');
      }
    }

    const subtitleStyle = (
      look: Pick<ClipLook, 'x' | 'y' | 'size' | 'color' | 'outline'> & {
        style?: string;
        font?: string;
        uppercase?: boolean;
        karaoke?: boolean;
      }
    ) => ({
      xPercent: look.x,
      yPercent: look.y,
      size: look.size,
      color: look.color,
      outline: look.outline,
      styleId: look.style ?? 'classic',
      font: look.font ?? '',
      uppercase: Boolean(look.uppercase),
      karaoke: Boolean(look.karaoke || look.style === 'karaoke'),
    });

    const cropCfg = cropRef.current;
    const momentsPayload = picked.map((m, idx) => {
      const core = toCoreMoment(m);
      if (hookConfigRef.current.enabled && !core.hook) {
        const firstCue = cuesRef.current.find(c => c.end > m.start + 0.1 && c.start < m.end);
        const fallback = firstCue
          ? firstCue.text.split(/\s+/).slice(0, 6).join(' ')
          : `Часть ${idx + 1}`;
        return { ...core, hook: fallback };
      }
      return core;
    });

    const options: Record<string, unknown> = {
      input: current.path,
      project,
      format: formatRef.current,
      moments: momentsPayload,
      secondVideo:
        secondRef.current && compositionRef.current !== 'clean' && compositionRef.current !== 'blur'
          ? secondRef.current.path
          : null,
      secondRandomOffset: Boolean(secondRandomRef.current),
      composition: compositionRef.current,
      banner: bannerRef.current?.enabled ? bannerRef.current.path : null,
      bannerX: bannerRef.current?.x ?? 50,
      bannerY: bannerRef.current?.y ?? 86,
      bannerScale: bannerRef.current?.scale ?? 40,
      outputDir: outputDirRef.current || null,
      subs: {
        enabled: subsEnabled,
        srt: exportSrtPath,
        lang: subsLangRef.current,
        ...subtitleStyle(subsRef.current),
      },
      clipSubs: {},
      hookEnabled: Boolean(hookConfigRef.current.enabled),
      hookDuration: Number(hookConfigRef.current.duration || 3.0),
      hookY: Number(hookConfigRef.current.y || 18),
      speed: Number(speedRef.current || 1.0),
      musicPath: musicRef.current.enabled && musicRef.current.path ? musicRef.current.path : null,
      musicVolume: Number(musicRef.current.volume ?? 22),
      musicDucking: Boolean(musicRef.current.ducking),
      trimSilence: Boolean(trimSilenceRef.current),
      namedFiles: Boolean(namedFilesRef.current),
      generateCovers: Boolean(generateCoversRef.current),
      resourcePercent: settingsRef.current.limit,
      encoder: settingsRef.current.encoder,
      cropTrack: Boolean(cropCfg.track),
      cropX: Number(cropCfg.panX ?? 50),
      cropY: Number(cropCfg.panY ?? 50),
      cropZoom: Number(cropCfg.zoom ?? 100),
      cropSmooth: Number(cropCfg.smooth ?? 70),
      cropDeadZone: Number(cropCfg.dead ?? 8),
    };
    window.__vcLastExportOptions = options;

    setExportState({
      status: 'running',
      percent: 0,
      message: 'Экспорт…',
      phase: 'export',
      error: null,
      folder: null,
      files: [],
      srtPath: null,
      subtitledClips: 0,
      total: picked.length,
      clipPercent: 0,
      clipIndex: 0,
    });

    if (!isTauri()) {
      if (!DEMO) {
        setExportState(prev => ({
          ...prev,
          status: 'error',
          error: 'Экспорт доступен только в приложении.',
        }));
        return;
      }
      const folder = `/Users/ivan/Movies/ViralCut2/${project.replace(/[\s/]+/g, '_')}`;
      const stem = stemOf(current.path);
      for (const percent of [12, 26, 52, 68, 84, 100]) {
        await sleep(320);
        const completed = Math.min(picked.length, Math.floor((percent / 100) * picked.length));
        const within = (percent / 100) * picked.length;
        setExportState(prev => ({
          ...prev,
          status: percent === 100 ? 'done' : 'running',
          percent,
          message:
            percent === 100
              ? `Экспорт готов: ${picked.length} файлов`
              : `Экспорт ${Math.min(completed + 1, picked.length)} из ${picked.length}`,
          clipIndex: Math.min(completed, Math.max(0, picked.length - 1)),
          clipPercent: percent === 100 ? 100 : Math.round((within - Math.floor(within)) * 100),
        }));
      }
      const files = picked.map((moment, index) => ({
        path: `${folder}/${clipFileName(stem, index, moment.start)}`,
        sizeBytes: Math.round((12 + index * 1.7) * 1024 * 1024),
        index,
        start: moment.start,
        end: moment.end,
      }));
      setExportState(prev => ({
        ...prev,
        status: 'done',
        percent: 100,
        folder,
        files,
        total: picked.length,
        srtPath: transcriptRef.current.srtPath,
        subtitledClips: subsRef.current.enabled ? picked.length : 0,
        clipPercent: 100,
        clipIndex: Math.max(0, picked.length - 1),
      }));
      return;
    }

    try {
      await invoke('start_export', { options });
      const job = await awaitJobDone();
      if (job.error) throw new Error(job.error);
      const result = job.export as ExportResult | null;
      if (!result) throw new Error('экспорт завершился без результата');
      if (result.srtPath && !transcriptRef.current.srtPath) {
        const list = await invoke<Cue[]>('subtitle_cues', { path: result.srtPath }).catch(
          () => null
        );
        if (list && list.length) {
          setCues(list);
          setTranscript({
            status: 'done',
            percent: 100,
            message: `Распознано реплик: ${list.length}`,
            error: null,
            lines: list.slice(0, 3).map(c => c.text),
            segments: list.length,
            srtPath: result.srtPath,
            language: subsLangRef.current,
            cached: false,
          });
        }
      }
      setExportState({
        status: 'done',
        percent: 100,
        message: job.message || 'Экспорт готов',
        phase: 'done',
        error: null,
        folder: result.folder,
        files: result.files || [],
        srtPath: result.srtPath || null,
        subtitledClips: result.subtitledClips || 0,
        total: picked.length,
        clipPercent: 100,
        clipIndex: Math.max(0, picked.length - 1),
      });
    } catch (error) {
      setExportState(prev => ({
        ...prev,
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  }, [
    bannerRef,
    compositionRef,
    cropRef,
    cuesDirtyRef,
    cuesRef,
    formatRef,
    generateCoversRef,
    hookConfigRef,
    momentsRef,
    musicRef,
    namedFilesRef,
    outputDirRef,
    secondRandomRef,
    secondRef,
    selectedRef,
    setCues,
    setNotice,
    setSelected,
    setTranscript,
    settingsRef,
    sourceRef,
    speedRef,
    subsLangRef,
    subsRef,
    transcriptRef,
    trimSilenceRef,
  ]);

  return {
    exportState,
    setExportState,
    startExport,
    cancelJob,
    openExportFolder,
  };
}
