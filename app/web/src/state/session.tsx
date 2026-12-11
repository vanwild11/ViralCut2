import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import {
  DEFAULT_COUNT,
  FALLBACK_PRESETS,
  applyAnalysis,
  clampBounds,
  poolSlice,
  topToCount,
} from '@/lib/analysis';
import { DEMO, DEMO_PRESETS, DEMO_SOURCE, demoAnalysis } from '@/lib/demo';
import { stemOf } from '@/lib/export';
import { awaitJobDone, onJob } from '@/lib/jobs';
import { PROJECT_VERSION, loadProject, saveProject, type SavedProject } from '@/lib/project';
import { invoke, isTauri } from '@/lib/tauri';
import type {
  Analysis,
  AnalysisState,
  ClipLook,
  CropState,
  JobSnapshot,
  LengthPreset,
  MediaInfo,
  Moment,
  Source,
  SubsLang,
  TranscriptState,
} from '@/types';

import {
  DEFAULT_CROP,
  DEFAULT_MUSIC,
  DEFAULT_SUBS,
  DEMO_TRANSCRIPT_LINES,
  EMPTY_EXPORT,
  EMPTY_TRANSCRIPT,
  IDLE_ANALYSIS,
  type SessionValue,
} from './sessionTypes';
import { SessionCtx } from './sessionContext';
import { useAppSettingsState } from './useAppSettingsState';
import { useExportRunner } from './useExportRunner';
import { useMediaLibraries } from './useMediaLibraries';
import { useSubtitlesSession } from './useSubtitlesSession';

const sleep = (ms: number) => new Promise(resolve => window.setTimeout(resolve, ms));

export function SessionProvider({ children }: { children: ReactNode }) {
  const [source, setSource] = useState<Source | null>(DEMO ? DEMO_SOURCE : null);
  const [analysisShown, setAnalysisShown] = useState<Moment[]>([]);
  const [manual, setManual] = useState<Moment[]>([]);
  const moments = useMemo(() => [...analysisShown, ...manual], [analysisShown, manual]);
  const [pool, setPool] = useState<Moment[]>([]);
  const [found, setFound] = useState(0);
  const [returned, setReturned] = useState(0);
  const [basis, setBasis] = useState('audio');
  const [waveform, setWaveform] = useState<number[]>([]);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [count, setCountState] = useState(DEFAULT_COUNT);
  const [analysis, setAnalysis] = useState<AnalysisState>(IDLE_ANALYSIS);
  const [presets, setPresets] = useState<LengthPreset[]>(DEMO ? DEMO_PRESETS : FALLBACK_PRESETS);
  const [length, setLength] = useState({ id: '30-90', min: 30, max: 90 });
  const [focusId, setFocusId] = useState<number | null>(null);
  const [autoAdvance, setAutoAdvance] = useState(0);
  const [activeClipId, setActiveClipIdState] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const clearNotice = useCallback(() => setNotice(null), []);

  const sourceRef = useRef<Source | null>(source);
  const sourcePathRef = useRef<string | null>(source ? source.path : null);
  const momentsRef = useRef<Moment[]>(moments);
  const analysisShownRef = useRef<Moment[]>(analysisShown);
  const manualRef = useRef<Moment[]>(manual);
  const poolRef = useRef<Moment[]>(pool);
  const foundRef = useRef(found);
  const selectedRef = useRef<Set<number>>(selected);
  const countRef = useRef(count);
  const lengthRef = useRef(length);
  const activeClipIdRef = useRef(activeClipId);
  const analysisSeqRef = useRef(0);
  const manualIdRef = useRef(1000);

  sourceRef.current = source;
  sourcePathRef.current = source ? source.path : null;
  momentsRef.current = moments;
  analysisShownRef.current = analysisShown;
  manualRef.current = manual;
  poolRef.current = pool;
  foundRef.current = found;
  selectedRef.current = selected;
  countRef.current = count;
  lengthRef.current = length;
  activeClipIdRef.current = activeClipId;

  /* 1. Медиабиблиотеки: второе видео (B-roll), музыка и баннер */
  const mediaLib = useMediaLibraries(setNotice);

  /* 2. Настройки приложения: лимит ресурсов, кодировщик, язык интерфейса */
  const appCfg = useAppSettingsState(setNotice);

  /* 3. Субтитры, Whisper и редактор реплик */
  const subsSession = useSubtitlesSession({
    sourceRef,
    sourcePathRef,
    momentsRef,
    selectedRef,
    settingsRef: appCfg.settingsRef,
    setNotice,
  });

  /* 4. Рендер и экспорт пачки клипов */
  const exportRunner = useExportRunner({
    sourceRef,
    momentsRef,
    selectedRef,
    setSelected,
    formatRef: mediaLib.formatRef,
    compositionRef: mediaLib.compositionRef,
    secondRef: mediaLib.secondRef,
    secondRandomRef: mediaLib.secondRandomRef,
    bannerRef: mediaLib.bannerRef,
    outputDirRef: appCfg.outputDirRef,
    subsRef: subsSession.subsRef,
    subsLangRef: subsSession.subsLangRef,
    transcriptRef: subsSession.transcriptRef,
    setTranscript: subsSession.setTranscript,
    cuesRef: subsSession.cuesRef,
    setCues: subsSession.setCues,
    cuesDirtyRef: subsSession.cuesDirtyRef,
    hookConfigRef: appCfg.hookConfigRef,
    speedRef: appCfg.speedRef,
    musicRef: mediaLib.musicRef,
    trimSilenceRef: appCfg.trimSilenceRef,
    namedFilesRef: appCfg.namedFilesRef,
    generateCoversRef: appCfg.generateCoversRef,
    settingsRef: appCfg.settingsRef,
    cropRef: appCfg.cropRef,
    setNotice,
  });

  /* Событийный прогресс фоновой задачи из Rust-ядра */
  useEffect(
    () =>
      onJob(job => {
        if (job.done) return;
        const percent = job.percent || 0;
        if (job.phase === 'analyze') {
          setAnalysis(prev => ({
            ...prev,
            status: 'running',
            percent,
            message: job.message || 'Анализ…',
            phase: job.phase,
            error: null,
          }));
        } else if (job.phase === 'export') {
          exportRunner.setExportState(prev => ({
            ...prev,
            status: 'running',
            percent,
            message: job.message || 'Экспорт…',
            phase: job.phase,
            clipPercent: job.clipPercent ?? prev.clipPercent,
            clipIndex: job.clipIndex ?? prev.clipIndex,
          }));
        } else if (job.phase === 'transcribe') {
          subsSession.setTranscript(prev => ({
            ...prev,
            status: 'running',
            percent,
            message: job.message || 'Распознаю речь…',
          }));
        }
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  /* Автоматическая подгрузка реальной звуковой волны при открытии источника */
  useEffect(() => {
    const p = source?.path;
    if (!p) {
      setWaveform([]);
      return;
    }
    if (!isTauri()) return;
    let alive = true;
    void invoke<number[]>('audio_waveform', { path: p })
      .then(wave => {
        if (alive && Array.isArray(wave) && wave.length > 0) {
          setWaveform(prev => (prev.length >= wave.length ? prev : wave));
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [source?.path]);

  const applyResult = useCallback((result: Analysis, countValue: number) => {
    const applied = applyAnalysis(result, countValue);
    setPool(applied.pool);
    setFound(applied.found);
    setReturned(applied.returned);
    setBasis(applied.basis);
    if (Array.isArray(result.waveform) && result.waveform.length > 0) {
      setWaveform(result.waveform);
    }
    setAnalysisShown(applied.shown);
    const selectedManual = manualRef.current
      .filter(moment => selectedRef.current.has(moment.id))
      .map(moment => moment.id);
    const nextSelected = new Set([...applied.shown.map(moment => moment.id), ...selectedManual]);
    analysisShownRef.current = applied.shown;
    momentsRef.current = [...applied.shown, ...manualRef.current];
    selectedRef.current = nextSelected;
    setSelected(nextSelected);
    setFocusId(applied.shown[0]?.id ?? manualRef.current[0]?.id ?? null);
    setSource(prev => (prev && result.media ? { ...prev, info: result.media } : prev));
  }, []);

  const runAnalysis = useCallback(
    async (opts?: { top?: number; source?: Source; useSpeech?: boolean }) => {
      const current = opts?.source ?? sourceRef.current;
      if (!current) return;
      const top = opts?.top ?? topToCount(countRef.current);
      const seq = analysisSeqRef.current + 1;
      analysisSeqRef.current = seq;
      const path = current.path;
      const stale = () => analysisSeqRef.current !== seq || sourcePathRef.current !== path;

      setAnalysis({
        status: 'running',
        percent: 0,
        message: 'Анализ…',
        phase: 'analyze',
        error: null,
      });

      if (!isTauri()) {
        if (!DEMO) {
          if (!stale()) {
            setAnalysis({
              status: 'error',
              percent: 0,
              message: '',
              phase: 'error',
              error: 'Интерфейс открыт без приложения: анализ доступен только в ViralCut2.',
            });
          }
          return;
        }
        for (const percent of [18, 42, 71, 100]) {
          await sleep(220);
          if (stale()) return;
          setAnalysis({
            status: percent === 100 ? 'done' : 'running',
            percent,
            message:
              percent === 100 ? 'Анализ готов: найдено 34, показано 8' : `Анализ · ${percent} %`,
            phase: percent === 100 ? 'done' : 'analyze',
            error: null,
          });
        }
        if (stale()) return;
        applyResult(demoAnalysis(), countRef.current);
        return;
      }

      try {
        for (let attempt = 0; ; attempt += 1) {
          if (stale()) return;
          const running = await invoke<JobSnapshot>('job_status').catch(() => null);
          if (stale()) return;
          if (running && !running.done) {
            if (running.phase === 'analyze') {
              setAnalysis({
                status: 'running',
                percent: running.percent || 0,
                message: 'Жду завершения текущего анализа…',
                phase: 'analyze',
                error: null,
              });
              await sleep(250);
              continue;
            }
            throw new Error('Дождитесь завершения текущей операции');
          }
          try {
            await invoke('start_analysis', {
              path: current.path,
              minLen: lengthRef.current.min,
              maxLen: lengthRef.current.max,
              resourcePercent: appCfg.settingsRef.current.limit,
              top,
              useSpeech:
                opts?.useSpeech !== undefined
                  ? Boolean(opts.useSpeech)
                  : Boolean(appCfg.useSpeechRef.current),
              subsLang: subsSession.subsLangRef.current,
            });
            break;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (message.includes('Дождитесь завершения') && attempt < 240) {
              setAnalysis({
                status: 'running',
                percent: 0,
                message: 'Жду завершения текущей операции…',
                phase: 'analyze',
                error: null,
              });
              await sleep(250);
              continue;
            }
            throw error;
          }
        }
        const job = await awaitJobDone();
        if (stale()) return;
        if (job.error) throw new Error(job.error);
        if (!job.analysis) throw new Error('анализ завершился без результата');
        applyResult(job.analysis, countRef.current);
        if (!subsSession.transcriptRef.current.srtPath) {
          const cached = await invoke<{
            srtPath: string;
            lines: string[];
            segments: number;
            cached: boolean;
            language: string;
          } | null>('cached_transcript', {
            path: current.path,
            lang: subsSession.subsLangRef.current,
          }).catch(() => null);
          if (cached?.srtPath && !stale()) {
            subsSession.setTranscript({
              status: 'done',
              percent: 100,
              message: `Готово реплик: ${cached.segments}`,
              error: null,
              lines: cached.lines || [],
              segments: cached.segments || 0,
              srtPath: cached.srtPath,
              language: (cached.language as SubsLang) || subsSession.subsLangRef.current,
              cached: true,
            });
          }
        }
        setAnalysis({
          status: 'done',
          percent: 100,
          message: job.message || 'Анализ готов',
          phase: 'done',
          error: null,
        });
      } catch (error) {
        if (stale()) return;
        setAnalysis({
          status: 'error',
          percent: 0,
          message: '',
          phase: 'error',
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
    [appCfg.settingsRef, appCfg.useSpeechRef, applyResult, subsSession]
  );

  const chooseSource = useCallback(
    (picked: Source) => {
      analysisSeqRef.current += 1;
      setSource(picked);
      sourceRef.current = picked;
      subsSession.setClipLooks({});
      setActiveClipIdState(null);
      sourcePathRef.current = picked.path;
      setWaveform([]);
      subsSession.setTranscript(EMPTY_TRANSCRIPT);
      subsSession.cuesDirtyRef.current = false;
      subsSession.setCues([]);
      setAnalysisShown([]);
      setManual([]);
      manualIdRef.current = 1000;
      setPool([]);
      setFound(0);
      setReturned(0);
      setSelected(new Set());
      setFocusId(null);
      setAnalysis(IDLE_ANALYSIS);
      setNotice(null);
      exportRunner.setExportState(EMPTY_EXPORT);
      setAutoAdvance(value => value + 1);
      analysisShownRef.current = [];
      manualRef.current = [];
      momentsRef.current = [];
      poolRef.current = [];
      selectedRef.current = new Set();
      void runAnalysis({ source: picked, top: topToCount(countRef.current) });
      if (isTauri()) {
        void invoke<{
          srtPath: string;
          lines: string[];
          segments: number;
          cached: boolean;
          language: string;
        } | null>('cached_transcript', { path: picked.path, lang: subsSession.subsLangRef.current })
          .then(cached => {
            if (cached?.srtPath && sourcePathRef.current === picked.path) {
              subsSession.setTranscript({
                status: 'done',
                percent: 100,
                message: `Из кэша: ${cached.segments} реплик`,
                error: null,
                lines: cached.lines || [],
                segments: cached.segments || 0,
                srtPath: cached.srtPath,
                language: (cached.language as SubsLang) || subsSession.subsLangRef.current,
                cached: true,
              });
            }
          })
          .catch(() => undefined);
      }
    },
    [exportRunner, runAnalysis, subsSession]
  );

  const resetProject = useCallback(() => {
    analysisSeqRef.current += 1;
    setSource(null);
    sourceRef.current = null;
    sourcePathRef.current = null;
    setWaveform([]);
    subsSession.setClipLooks({});
    setActiveClipIdState(null);
    subsSession.setTranscript(EMPTY_TRANSCRIPT);
    subsSession.cuesDirtyRef.current = false;
    subsSession.setCues([]);
    setAnalysisShown([]);
    setManual([]);
    manualIdRef.current = 1000;
    setPool([]);
    setFound(0);
    setReturned(0);
    setSelected(new Set());
    setFocusId(null);
    setAnalysis(IDLE_ANALYSIS);
    exportRunner.setExportState(EMPTY_EXPORT);
    setNotice(null);
    setCountState(DEFAULT_COUNT);
    setLength({ id: '30-90', min: 30, max: 90 });
    mediaLib.setFormatState('9:16');
    mediaLib.setCompositionState('clean');
    mediaLib.setSecond(null);
    mediaLib.setBanner(null);
    subsSession.setSubsState({ ...DEFAULT_SUBS });
    appCfg.setSafeState(true);
    appCfg.setSpeedState(1.0);
    appCfg.setTrimSilenceState(false);
    mediaLib.setMusicState({ ...DEFAULT_MUSIC });
    const resetCrop: CropState = { ...DEFAULT_CROP };
    appCfg.setCropState(resetCrop);
    appCfg.cropRef.current = resetCrop;
    try {
      window.localStorage.setItem('vc.crop.v1', JSON.stringify(resetCrop));
    } catch {
      /* ignore */
    }
    analysisShownRef.current = [];
    manualRef.current = [];
    momentsRef.current = [];
    poolRef.current = [];
    selectedRef.current = new Set();
    lengthRef.current = { id: '30-90', min: 30, max: 90 };
    mediaLib.secondRef.current = null;
    mediaLib.bannerRef.current = null;
  }, [appCfg, exportRunner, mediaLib, subsSession]);

  const applyProject = useCallback(
    (project: SavedProject) => {
      analysisSeqRef.current += 1;
      const nextShown = project.analysisShown || [];
      const nextManual = project.manual || [];
      const nextPool = project.pool || [];
      const savedTranscript: TranscriptState =
        project.transcript?.status === 'running'
          ? { ...project.transcript, status: 'idle', percent: 0, message: '', error: null }
          : (project.transcript ?? EMPTY_TRANSCRIPT);
      const maxManualId = nextManual.reduce((max, moment) => Math.max(max, moment.id), 1000);

      setSource(project.source);
      sourceRef.current = project.source;
      sourcePathRef.current = project.source.path;
      setWaveform([]);
      setAnalysisShown(nextShown);
      setManual(nextManual);
      manualIdRef.current = maxManualId;
      setPool(nextPool);
      setFound(project.found);
      setReturned(project.returned);
      setBasis(project.basis || 'audio');
      const selSet = new Set(project.selected || []);
      setSelected(selSet);
      setCountState(project.count);
      setLength(project.length);
      mediaLib.setFormatState(project.format);
      mediaLib.setCompositionState(project.composition);
      mediaLib.setSecond(project.second);
      mediaLib.setBanner(project.banner);
      subsSession.setSubsState({
        ...project.subs,
        style: project.subs.style || 'classic',
        font: project.subs.font || 'Montserrat',
        uppercase: Boolean(project.subs.uppercase),
      });
      appCfg.setSafeState(project.safe);
      subsSession.setClipLooks(project.clipLooks || {});
      if (Array.isArray(project.cues) && project.cues.length > 0) {
        subsSession.cuesDirtyRef.current = true;
        subsSession.cuesRef.current = project.cues;
        subsSession.setCues(project.cues);
      } else {
        subsSession.cuesDirtyRef.current = false;
        subsSession.setCues([]);
      }
      if (project.hookConfig) {
        appCfg.setHookConfig(project.hookConfig);
        appCfg.hookConfigRef.current = project.hookConfig;
      }
      if (typeof project.secondRandomOffset === 'boolean') {
        mediaLib.setSecondRandomOffsetState(project.secondRandomOffset);
        mediaLib.secondRandomRef.current = project.secondRandomOffset;
      }
      if (project.outputDir !== undefined) {
        appCfg.setOutputDir(project.outputDir);
        appCfg.outputDirRef.current = project.outputDir;
      }
      if (typeof project.speed === 'number' && Number.isFinite(project.speed)) {
        appCfg.setSpeedState(project.speed);
        appCfg.speedRef.current = project.speed;
      }
      if (typeof project.trimSilence === 'boolean') {
        appCfg.setTrimSilenceState(project.trimSilence);
        appCfg.trimSilenceRef.current = project.trimSilence;
      }
      if (typeof project.namedFiles === 'boolean') {
        appCfg.setNamedFilesState(project.namedFiles);
        appCfg.namedFilesRef.current = project.namedFiles;
      }
      if (typeof project.generateCovers === 'boolean') {
        appCfg.setGenerateCoversState(project.generateCovers);
        appCfg.generateCoversRef.current = project.generateCovers;
      }
      if (project.music) {
        mediaLib.setMusicState(project.music);
        mediaLib.musicRef.current = project.music;
      }
      if (project.crop) {
        const nextCrop: CropState = {
          track: project.crop.track !== undefined ? Boolean(project.crop.track) : true,
          smooth: Number(project.crop.smooth ?? 70),
          dead: Number(project.crop.dead ?? 8),
          panX: Number(project.crop.panX ?? 50),
          panY: Number(project.crop.panY ?? 50),
          zoom: Math.max(100, Math.min(250, Number(project.crop.zoom ?? 100))),
        };
        appCfg.setCropState(nextCrop);
        appCfg.cropRef.current = nextCrop;
        try {
          window.localStorage.setItem('vc.crop.v1', JSON.stringify(nextCrop));
        } catch {
          /* ignore */
        }
      }
      subsSession.setTranscript(savedTranscript);
      setFocusId(project.focusId);
      setActiveClipIdState(project.focusId ?? nextShown[0]?.id ?? nextManual[0]?.id ?? null);
      setAnalysis({
        status: 'done',
        percent: 100,
        message: `Проект открыт: ${project.name}`,
        phase: 'done',
        error: null,
      });
      exportRunner.setExportState(EMPTY_EXPORT);
      setNotice(null);
      appCfg.setSettings(prev => ({ ...prev, project: project.name }));

      analysisShownRef.current = nextShown;
      manualRef.current = nextManual;
      momentsRef.current = [...nextShown, ...nextManual];
      poolRef.current = nextPool;
      foundRef.current = project.found;
      selectedRef.current = selSet;
      countRef.current = project.count;
      lengthRef.current = project.length;
      mediaLib.formatRef.current = project.format;
      mediaLib.compositionRef.current = project.composition;
      mediaLib.secondRef.current = project.second;
      mediaLib.bannerRef.current = project.banner;
      subsSession.subsRef.current = project.subs;
      subsSession.looksRef.current = project.clipLooks || {};
      subsSession.transcriptRef.current = savedTranscript;
      activeClipIdRef.current = project.focusId;
    },
    [appCfg, exportRunner, mediaLib, subsSession]
  );

  const openProject = useCallback(
    async (id: string) => {
      const project = loadProject(id);
      if (!project) {
        setNotice('Проект не найден в локальном хранилище.');
        return false;
      }
      if (isTauri()) {
        try {
          const info = await invoke<MediaInfo>('probe_media', { path: project.source.path });
          if (info) project.source = { ...project.source, info };
        } catch (error) {
          setNotice(
            `Файл проекта не найден: ${error instanceof Error ? error.message : String(error)}`
          );
          return false;
        }
      }
      applyProject(project);
      setAutoAdvance(value => value + 1);
      return true;
    },
    [applyProject]
  );

  /* Автосохранение проекта через 600 мс после любого изменения */
  useEffect(() => {
    if (DEMO || !source) return;
    const timer = window.setTimeout(() => {
      const project: SavedProject = {
        version: PROJECT_VERSION,
        id: source.path,
        name: (appCfg.settings.project || stemOf(source.path) || 'clip').trim() || 'clip',
        updatedAt: Date.now(),
        source,
        analysisShown,
        manual,
        pool,
        found,
        returned,
        basis,
        selected: Array.from(selected),
        count,
        length,
        format: mediaLib.format,
        composition: mediaLib.composition,
        second: mediaLib.second,
        banner: mediaLib.banner,
        subs: subsSession.subs,
        safe: appCfg.safe,
        clipLooks: subsSession.clipLooks,
        transcript:
          subsSession.transcript.status === 'running'
            ? { ...subsSession.transcript, status: 'idle', percent: 0, message: '', error: null }
            : subsSession.transcript,
        focusId,
        cues: subsSession.cues,
        hookConfig: appCfg.hookConfig,
        secondRandomOffset: mediaLib.secondRandomOffset,
        outputDir: appCfg.outputDir,
        speed: appCfg.speed,
        trimSilence: appCfg.trimSilence,
        namedFiles: appCfg.namedFiles,
        generateCovers: appCfg.generateCovers,
        music: mediaLib.music,
        crop: appCfg.crop,
      };
      saveProject(project);
    }, 600);
    return () => window.clearTimeout(timer);
  }, [
    source,
    analysisShown,
    manual,
    pool,
    found,
    returned,
    basis,
    selected,
    count,
    length,
    mediaLib.format,
    mediaLib.composition,
    mediaLib.second,
    mediaLib.banner,
    subsSession.subs,
    appCfg.safe,
    subsSession.clipLooks,
    subsSession.transcript,
    focusId,
    appCfg.settings.project,
    subsSession.cues,
    appCfg.hookConfig,
    mediaLib.secondRandomOffset,
    appCfg.outputDir,
    appCfg.speed,
    appCfg.trimSilence,
    appCfg.namedFiles,
    appCfg.generateCovers,
    mediaLib.music,
    appCfg.crop,
  ]);

  const setCount = useCallback(
    (value: number) => {
      setCountState(value);
      const want = topToCount(value);
      const total = foundRef.current || poolRef.current.length;
      const inMemory = poolRef.current.length >= Math.min(want, total || want);
      if (inMemory) {
        const shown = poolSlice(poolRef.current, value, foundRef.current);
        const allAnalysisSelected =
          analysisShownRef.current.length > 0 &&
          analysisShownRef.current.every(moment => selectedRef.current.has(moment.id));
        const nextSelected = new Set<number>();
        shown.forEach(moment => {
          if (allAnalysisSelected || selectedRef.current.has(moment.id))
            nextSelected.add(moment.id);
        });
        manualRef.current.forEach(moment => {
          if (selectedRef.current.has(moment.id)) nextSelected.add(moment.id);
        });
        analysisShownRef.current = shown;
        selectedRef.current = nextSelected;
        setAnalysisShown(shown);
        setSelected(nextSelected);
        setFocusId(shown[0]?.id ?? manualRef.current[0]?.id ?? null);
        return;
      }
      void runAnalysis({ top: want });
    },
    [runAnalysis]
  );

  const toggle = useCallback((id: number) => {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const toggleAll = useCallback(() => {
    setSelected(prev =>
      prev.size === momentsRef.current.length
        ? new Set<number>()
        : new Set(momentsRef.current.map(moment => moment.id))
    );
  }, []);

  const setLengthPreset = useCallback(
    (id: string) => {
      const preset = presets.find(item => item.id === id);
      if (!preset) return;
      setLength({ id: preset.id, min: preset.min, max: preset.max });
      lengthRef.current = { id: preset.id, min: preset.min, max: preset.max };
      if (sourceRef.current) void runAnalysis({});
    },
    [presets, runAnalysis]
  );

  const setLengthBounds = useCallback(
    (min: number, max: number) => {
      const low = Math.max(3, Math.min(900, Math.round(min)));
      const high = Math.max(3, Math.min(900, Math.round(max)));
      const next = { id: 'custom', min: Math.min(low, high), max: Math.max(low, high) };
      setLength(next);
      lengthRef.current = next;
      if (sourceRef.current) void runAnalysis({});
    },
    [runAnalysis]
  );

  const editBounds = useCallback((id: number, start: number, end: number) => {
    const total = sourceRef.current?.info.duration || 0;
    const patch = (moment: Moment): Moment => {
      if (moment.id !== id) return moment;
      const bounds = clampBounds(moment, start, end, total);
      return { ...moment, ...bounds, edited: true };
    };
    setAnalysisShown(prev => prev.map(patch));
    setPool(prev => prev.map(patch));
    setManual(prev => prev.map(patch));
  }, []);

  const updateMomentHook = useCallback((id: number, hookText: string) => {
    const patch = (m: Moment): Moment => (m.id === id ? { ...m, hook: hookText } : m);
    setAnalysisShown(prev => prev.map(patch));
    setPool(prev => prev.map(patch));
    setManual(prev => prev.map(patch));
    analysisShownRef.current = analysisShownRef.current.map(patch);
    poolRef.current = poolRef.current.map(patch);
    manualRef.current = manualRef.current.map(patch);
    momentsRef.current = momentsRef.current.map(patch);
  }, []);

  const focus = useCallback((id: number | null) => setFocusId(id), []);
  const setActiveClipId = useCallback((id: number) => setActiveClipIdState(id), []);

  const nextClip = useCallback(() => {
    const ids = momentsRef.current
      .filter(moment => selectedRef.current.has(moment.id))
      .map(moment => moment.id);
    if (!ids.length) return;
    const index = Math.max(0, ids.indexOf(activeClipIdRef.current ?? ids[0]));
    setActiveClipIdState(ids[Math.min(ids.length - 1, index + 1)]);
  }, []);

  const prevClip = useCallback(() => {
    const ids = momentsRef.current
      .filter(moment => selectedRef.current.has(moment.id))
      .map(moment => moment.id);
    if (!ids.length) return;
    const index = Math.max(0, ids.indexOf(activeClipIdRef.current ?? ids[0]));
    setActiveClipIdState(ids[Math.max(0, index - 1)]);
  }, []);

  const addMoment = useCallback((start: number, end: number) => {
    if (!sourceRef.current) return null;
    const duration = sourceRef.current.info.duration || 0;
    const safeDuration = duration > 0 ? duration : Math.max(start, end) + 0.5;
    const low = Math.max(0, Math.min(start, end));
    const high = Math.max(start, end);
    const from = Math.min(low, Math.max(0, safeDuration - 0.2));
    const to = Math.min(Math.max(high, from + 0.5), safeDuration);
    const id = manualIdRef.current + 1;
    manualIdRef.current = id;
    const moment: Moment = {
      id,
      start: Math.round(from * 10) / 10,
      end: Math.round(to * 10) / 10,
      duration: Math.round((to - from) * 10) / 10,
      score: 0,
      speechRatio: 0,
      basis: 'manual',
      edited: true,
    };
    manualRef.current = [...manualRef.current, moment];
    momentsRef.current = [...momentsRef.current, moment];
    setManual(prev => [...prev, moment]);
    setSelected(prev => {
      const next = new Set(prev);
      next.add(id);
      selectedRef.current = next;
      return next;
    });
    setFocusId(id);
    setActiveClipIdState(id);
    return id;
  }, []);

  const removeMoment = useCallback(
    (id: number) => {
      setAnalysisShown(prev => prev.filter(m => m.id !== id));
      setManual(prev => prev.filter(m => m.id !== id));
      setPool(prev => prev.filter(m => m.id !== id));
      setSelected(prev => {
        const next = new Set(prev);
        next.delete(id);
        selectedRef.current = next;
        return next;
      });
      analysisShownRef.current = analysisShownRef.current.filter(m => m.id !== id);
      manualRef.current = manualRef.current.filter(m => m.id !== id);
      momentsRef.current = momentsRef.current.filter(m => m.id !== id);
      if (focusId === id) setFocusId(momentsRef.current[0]?.id ?? null);
      if (activeClipIdRef.current === id) setActiveClipIdState(momentsRef.current[0]?.id ?? null);
    },
    [focusId]
  );

  useEffect(() => {
    if (activeClipId && moments.some(moment => moment.id === activeClipId)) return;
    const first = moments.find(moment => selected.has(moment.id)) || moments[0];
    if (first) setActiveClipIdState(first.id);
  }, [moments, selected, activeClipId]);

  useEffect(() => {
    if (!isTauri()) return;
    void invoke<LengthPreset[]>('length_presets')
      .then(list => {
        if (Array.isArray(list) && list.length) setPresets(list);
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!DEMO) return;
    const applied = applyAnalysis(demoAnalysis(), DEFAULT_COUNT);
    setPool(applied.pool);
    setFound(applied.found);
    setReturned(applied.returned);
    setBasis(applied.basis);
    setAnalysisShown(applied.shown);
    setManual([]);
    setSelected(new Set(applied.shown.map(moment => moment.id)));
    setFocusId(applied.shown[0]?.id ?? null);
    setAnalysis({
      status: 'done',
      percent: 100,
      message: `Найдено ${applied.found} моментов, показано ${applied.shown.length}`,
      phase: 'done',
      error: null,
    });
    mediaLib.setFormatState('9:16');
    mediaLib.setCompositionState('dual');
    mediaLib.setSecond({ path: '/Users/ivan/Movies/фон-вертикаль.mp4' });
    mediaLib.setBanner({
      path: '/Users/ivan/Desktop/cityfit_1080x240.png',
      x: 50,
      y: 86,
      enabled: true,
    });
    subsSession.setSubsState({
      ...DEFAULT_SUBS,
      style: 'karaoke',
    });
    appCfg.setSafeState(true);
    setActiveClipIdState(applied.shown[0]?.id ?? null);
    const demoLooks: Record<number, Partial<ClipLook>> = {};
    for (const moment of applied.shown) {
      demoLooks[moment.id] = { style: 'dense' };
    }
    subsSession.setClipLooks(demoLooks);
    subsSession.setTranscript({
      status: 'done',
      percent: 100,
      message: 'Распознано реплик: 12',
      error: null,
      lines: [...DEMO_TRANSCRIPT_LINES],
      segments: 12,
      srtPath: '/Users/ivan/Movies/подкаст-про-деньги.srt',
      language: 'ru',
      cached: true,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applyResult]);

  const value = useMemo<SessionValue>(
    () => ({
      source,
      waveform,
      moments,
      manualCount: manual.length,
      pool,
      found,
      returned,
      basis,
      selected,
      count,
      analysis,
      presets,
      length,
      focusId,
      autoAdvance,
      format: mediaLib.format,
      composition: mediaLib.composition,
      second: mediaLib.second,
      secondRandomOffset: mediaLib.secondRandomOffset,
      setSecondRandomOffset: mediaLib.setSecondRandomOffset,
      banner: mediaLib.banner,
      hookConfig: appCfg.hookConfig,
      patchHookConfig: appCfg.patchHookConfig,
      updateMomentHook,
      crop: appCfg.crop,
      patchCrop: appCfg.patchCrop,
      useSpeechSearch: appCfg.useSpeechSearch,
      setUseSpeechSearch: appCfg.setUseSpeechSearch,
      music: mediaLib.music,
      musicLibrary: mediaLib.musicLibrary,
      patchMusic: mediaLib.patchMusic,
      applyMusicItem: mediaLib.applyMusicItem,
      pickMusicFile: mediaLib.pickMusicFile,
      speed: appCfg.speed,
      setSpeed: appCfg.setSpeed,
      trimSilence: appCfg.trimSilence,
      setTrimSilence: appCfg.setTrimSilence,
      namedFiles: appCfg.namedFiles,
      setNamedFiles: appCfg.setNamedFiles,
      generateCovers: appCfg.generateCovers,
      setGenerateCovers: appCfg.setGenerateCovers,
      subs: subsSession.subs,
      safe: appCfg.safe,
      notice,
      setFormat: mediaLib.setFormat,
      setComposition: mediaLib.setComposition,
      pickSecondVideo: mediaLib.pickSecondVideo,
      clearSecondVideo: mediaLib.clearSecondVideo,
      secondLibrary: mediaLib.secondLibrary,
      applySecondItem: mediaLib.applySecondItem,
      addSecondToLibrary: mediaLib.addSecondToLibrary,
      removeSecondFromLibrary: mediaLib.removeSecondFromLibrary,
      pickBanner: mediaLib.pickBanner,
      clearBanner: mediaLib.clearBanner,
      patchBanner: mediaLib.patchBanner,
      patchSubs: subsSession.patchSubs,
      setSafe: appCfg.setSafe,
      clearNotice,
      activeClipId,
      setActiveClipId,
      nextClip,
      prevClip,
      clipLook: subsSession.clipLook,
      patchClipLook: subsSession.patchClipLook,
      clipLooks: subsSession.clipLooks,
      transcript: subsSession.transcript,
      cues: subsSession.cues,
      subsLang: subsSession.subsLang,
      setSubsLang: subsSession.setSubsLang,
      transcribe: subsSession.transcribe,
      importSrt: subsSession.importSrt,
      addCue: subsSession.addCue,
      removeCue: subsSession.removeCue,
      updateCue: subsSession.updateCue,
      nudgeCue: subsSession.nudgeCue,
      saveCues: subsSession.saveCues,
      settings: appCfg.settings,
      setLimit: appCfg.setLimit,
      setEncoder: appCfg.setEncoder,
      setUiLang: appCfg.setUiLang,
      setProject: appCfg.setProject,
      pickCookies: appCfg.pickCookies,
      clearCookies: appCfg.clearCookies,
      setCookiesPath: appCfg.setCookiesPath,
      outputDir: appCfg.outputDir,
      pickOutputDir: appCfg.pickOutputDir,
      clearOutputDir: appCfg.clearOutputDir,
      exportState: exportRunner.exportState,
      startExport: exportRunner.startExport,
      cancelJob: exportRunner.cancelJob,
      openExportFolder: exportRunner.openExportFolder,
      chooseSource,
      resetProject,
      openProject,
      runAnalysis,
      setCount,
      toggle,
      toggleAll,
      setLengthPreset,
      setLengthBounds,
      editBounds,
      focus,
      addMoment,
      removeMoment,
    }),
    [
      source,
      waveform,
      moments,
      manual.length,
      pool,
      found,
      returned,
      basis,
      selected,
      count,
      analysis,
      presets,
      length,
      focusId,
      autoAdvance,
      mediaLib.format,
      mediaLib.composition,
      mediaLib.second,
      mediaLib.secondRandomOffset,
      mediaLib.setSecondRandomOffset,
      mediaLib.banner,
      appCfg.hookConfig,
      appCfg.patchHookConfig,
      updateMomentHook,
      appCfg.crop,
      appCfg.patchCrop,
      appCfg.useSpeechSearch,
      appCfg.setUseSpeechSearch,
      mediaLib.music,
      mediaLib.musicLibrary,
      mediaLib.patchMusic,
      mediaLib.applyMusicItem,
      mediaLib.pickMusicFile,
      appCfg.speed,
      appCfg.setSpeed,
      appCfg.trimSilence,
      appCfg.setTrimSilence,
      appCfg.namedFiles,
      appCfg.setNamedFiles,
      appCfg.generateCovers,
      appCfg.setGenerateCovers,
      subsSession.subs,
      appCfg.safe,
      notice,
      mediaLib.setFormat,
      mediaLib.setComposition,
      mediaLib.pickSecondVideo,
      mediaLib.clearSecondVideo,
      mediaLib.secondLibrary,
      mediaLib.applySecondItem,
      mediaLib.addSecondToLibrary,
      mediaLib.removeSecondFromLibrary,
      mediaLib.pickBanner,
      mediaLib.clearBanner,
      mediaLib.patchBanner,
      subsSession.patchSubs,
      appCfg.setSafe,
      clearNotice,
      activeClipId,
      setActiveClipId,
      nextClip,
      prevClip,
      subsSession.clipLook,
      subsSession.patchClipLook,
      subsSession.clipLooks,
      subsSession.transcript,
      subsSession.cues,
      subsSession.subsLang,
      subsSession.setSubsLang,
      subsSession.transcribe,
      subsSession.importSrt,
      subsSession.addCue,
      subsSession.removeCue,
      subsSession.updateCue,
      subsSession.nudgeCue,
      subsSession.saveCues,
      appCfg.settings,
      appCfg.setLimit,
      appCfg.setEncoder,
      appCfg.setUiLang,
      appCfg.setProject,
      appCfg.pickCookies,
      appCfg.clearCookies,
      appCfg.setCookiesPath,
      appCfg.outputDir,
      appCfg.pickOutputDir,
      appCfg.clearOutputDir,
      exportRunner.exportState,
      exportRunner.startExport,
      exportRunner.cancelJob,
      exportRunner.openExportFolder,
      chooseSource,
      resetProject,
      openProject,
      runAnalysis,
      setCount,
      toggle,
      toggleAll,
      setLengthPreset,
      setLengthBounds,
      editBounds,
      focus,
      addMoment,
      removeMoment,
    ]
  );

  return <SessionCtx.Provider value={value}>{children}</SessionCtx.Provider>;
}
