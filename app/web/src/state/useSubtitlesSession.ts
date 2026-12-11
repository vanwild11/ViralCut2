import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';

import { DEMO } from '@/lib/demo';
import { awaitJobDone } from '@/lib/jobs';
import { loadSettings, saveSettings, type AppSettings } from '@/lib/settings';
import { cuesToSrt } from '@/lib/subtitles';
import { invoke, isTauri } from '@/lib/tauri';
import type { ClipLook, Cue, Moment, Source, SubsLang, SubsState, TranscriptState } from '@/types';
import { DEFAULT_SUBS, DEMO_TRANSCRIPT_LINES, EMPTY_TRANSCRIPT } from './sessionTypes';

const sleep = (ms: number) => new Promise(resolve => window.setTimeout(resolve, ms));

export function useSubtitlesSession({
  sourceRef,
  sourcePathRef,
  momentsRef,
  selectedRef,
  settingsRef,
  setNotice,
}: {
  sourceRef: MutableRefObject<Source | null>;
  sourcePathRef: MutableRefObject<string | null>;
  momentsRef: MutableRefObject<Moment[]>;
  selectedRef: MutableRefObject<Set<number>>;
  settingsRef: MutableRefObject<AppSettings>;
  setNotice: (msg: string | null) => void;
}) {
  const [subs, setSubsState] = useState<SubsState>({ ...DEFAULT_SUBS });
  const subsRef = useRef(subs);
  subsRef.current = subs;

  const [subsLang, setSubsLangState] = useState<SubsLang>(() => loadSettings().subsLang);
  const subsLangRef = useRef(subsLang);
  subsLangRef.current = subsLang;

  /* Язык распознавания — часть настроек: сохраняем сразу при выборе,
     а не через общий эффект настроек (иначе он пишет устаревшее значение). */
  useEffect(() => {
    saveSettings({ subsLang });
  }, [subsLang]);

  const [clipLooks, setClipLooks] = useState<Record<number, Partial<ClipLook>>>({});
  const looksRef = useRef(clipLooks);
  looksRef.current = clipLooks;

  const [transcript, setTranscript] = useState<TranscriptState>(EMPTY_TRANSCRIPT);
  const transcriptRef = useRef(transcript);
  transcriptRef.current = transcript;

  const [cues, setCues] = useState<Cue[]>([]);
  const cuesRef = useRef(cues);
  cuesRef.current = cues;
  const cuesDirtyRef = useRef(false);

  /* Живые субтитры: как только появился SRT, тянем реплики с таймингами (не затирая ручные правки проекта). */
  useEffect(() => {
    const path = transcript.srtPath;
    if (!path) {
      if (!cuesDirtyRef.current) setCues([]);
      return;
    }
    let alive = true;
    void (async () => {
      if (!isTauri()) {
        const demo: Cue[] = DEMO_TRANSCRIPT_LINES.map((text, index) => ({
          start: index * 2,
          end: index * 2 + 2,
          text,
        }));
        if (alive && !cuesDirtyRef.current) setCues(demo);
        return;
      }
      const list = await invoke<Cue[]>('subtitle_cues', { path }).catch(() => null);
      if (alive && list && !cuesDirtyRef.current) setCues(list);
    })();
    return () => {
      alive = false;
    };
  }, [transcript.srtPath]);

  const setSubsLang = useCallback((lang: SubsLang) => {
    setSubsLangState(lang);
    subsLangRef.current = lang;
    setSubsState(prev => ({ ...prev, lang }));
  }, []);

  const patchSubs = useCallback((patch: Partial<SubsState>) => {
    setSubsState(prev => ({ ...prev, ...patch }));
    if (Object.keys(looksRef.current).length > 0) {
      looksRef.current = {};
      setClipLooks({});
    }
  }, []);

  const clipLook = useCallback((id: number): ClipLook => {
    const { style, font, uppercase, karaoke, size, x, y, outline, color } = subsRef.current;
    return {
      style: style || 'classic',
      font: font || 'Montserrat',
      uppercase: Boolean(uppercase),
      karaoke: Boolean(karaoke || style === 'karaoke'),
      size,
      x,
      y,
      outline,
      color,
      ...looksRef.current[id],
    };
  }, []);

  const patchClipLook = useCallback((id: number, patch: Partial<ClipLook>) => {
    setClipLooks(prev => ({ ...prev, [id]: { ...prev[id], ...patch } }));
  }, []);

  const transcribe = useCallback(
    async (opts?: { full?: boolean; force?: boolean }) => {
      const current = sourceRef.current;
      if (!current) {
        setNotice('Сначала выберите файл — распознавать нечего.');
        return;
      }
      if (transcriptRef.current.status === 'running') return;

      const pickedMoments = momentsRef.current.filter(m => selectedRef.current.has(m.id));
      const windows =
        !opts?.full && pickedMoments.length > 0
          ? pickedMoments.map(m => ({ start: m.start, end: m.end }))
          : null;

      setSubsState(prev => ({ ...prev, enabled: true }));
      setTranscript(prev => ({
        ...prev,
        status: 'running',
        percent: 1,
        message: windows
          ? 'Готовлю локальное распознавание клипов…'
          : 'Готовлю локальное распознавание…',
        error: null,
      }));

      if (!isTauri()) {
        if (!DEMO) {
          setTranscript(prev => ({
            ...prev,
            status: 'error',
            error: 'Распознавание текста доступно только в приложении.',
          }));
          return;
        }
        for (const percent of [26, 58, 84, 100]) {
          await sleep(240);
          if (sourcePathRef.current !== current.path) return;
          setTranscript(prev => ({
            ...prev,
            status: percent === 100 ? 'done' : 'running',
            percent,
            message: percent === 100 ? 'Распознано реплик: 12' : `Распознаю речь · ${percent} %`,
          }));
        }
        setTranscript({
          status: 'done',
          percent: 100,
          message: 'Распознано реплик: 12',
          error: null,
          lines: [...DEMO_TRANSCRIPT_LINES],
          segments: 12,
          srtPath: '/Users/ivan/Movies/подкаст-про-деньги.srt',
          language: subsLangRef.current,
          cached: false,
        });
        return;
      }

      try {
        await invoke('start_transcribe', {
          path: current.path,
          lang: subsLangRef.current,
          resourcePercent: settingsRef.current.limit,
          windows,
          force: Boolean(opts?.force),
        });
        const job = await awaitJobDone();
        if (sourcePathRef.current !== current.path) return;
        if (job.error) throw new Error(job.error);
        const subsRes = job.subs;
        if (!subsRes) throw new Error('распознавание завершилось без результата');
        if (subsRes.srtPath) {
          const list = await invoke<Cue[]>('subtitle_cues', { path: subsRes.srtPath }).catch(
            () => null
          );
          if (list) {
            cuesDirtyRef.current = false;
            setCues(list);
          }
        }
        setTranscript({
          status: 'done',
          percent: 100,
          message: job.message || 'Текст распознан',
          error: null,
          lines: subsRes.lines || [],
          segments: subsRes.segments || (subsRes.lines ? subsRes.lines.length : 0),
          srtPath: subsRes.srtPath || null,
          language: (subsRes.language as SubsLang) || subsLangRef.current,
          cached: Boolean(subsRes.cached),
        });
      } catch (error) {
        if (sourcePathRef.current !== current.path) return;
        setTranscript(prev => ({
          ...prev,
          status: 'error',
          percent: 0,
          error: error instanceof Error ? error.message : String(error),
        }));
      }
    },
    [momentsRef, selectedRef, setNotice, settingsRef, sourcePathRef, sourceRef]
  );

  const importSrt = useCallback(async () => {
    if (!isTauri()) {
      setNotice('Импорт .srt доступен в приложении.');
      return false;
    }
    try {
      const imported = await invoke<{
        srtPath: string;
        lines: string[];
        segments: number;
        cached: boolean;
        language: string;
      } | null>('pick_srt');
      if (!imported) return false;
      const list = await invoke<Cue[]>('subtitle_cues', { path: imported.srtPath }).catch(
        () => null
      );
      if (list) setCues(list);
      setSubsState(prev => ({ ...prev, enabled: true }));
      setTranscript({
        status: 'done',
        percent: 100,
        message: `Загружено реплик: ${imported.segments}`,
        error: null,
        lines: imported.lines || [],
        segments: imported.segments || 0,
        srtPath: imported.srtPath,
        language: subsLangRef.current,
        cached: false,
      });
      setNotice(`Файл субтитров загружен (${imported.segments} реплик).`);
      return true;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setTranscript(prev => ({ ...prev, status: 'error', error: msg }));
      return false;
    }
  }, [setNotice]);

  const persistCueList = useCallback(async (nextCues: Cue[]) => {
    setCues(nextCues);
    setSubsState(prev => ({ ...prev, enabled: true }));
    if (!nextCues.length) {
      setTranscript(prev => ({ ...prev, srtPath: null, segments: 0, lines: [] }));
      return;
    }
    const srtBody = cuesToSrt(nextCues);
    if (!srtBody.trim() || !isTauri()) return;
    const path = await invoke<string>('save_srt', { text: srtBody }).catch(() => null);
    if (path) {
      setTranscript(prev => ({
        ...prev,
        status: 'done',
        percent: 100,
        message: `Реплик: ${nextCues.length}`,
        error: null,
        lines: nextCues.slice(0, 3).map(c => c.text),
        segments: nextCues.length,
        srtPath: path,
        cached: false,
      }));
    }
  }, []);

  const addCue = useCallback(
    async (start: number, end: number, text = 'Новая реплика') => {
      const safeStart = Math.max(0, Math.round(start * 100) / 100);
      const safeEnd = Math.max(safeStart + 0.5, Math.round(end * 100) / 100);
      const next = [...cuesRef.current, { start: safeStart, end: safeEnd, text }].sort(
        (a, b) => a.start - b.start
      );
      await persistCueList(next);
    },
    [persistCueList]
  );

  const removeCue = useCallback(
    (index: number) => {
      const next = cuesRef.current.filter((_, i) => i !== index);
      void persistCueList(next);
    },
    [persistCueList]
  );

  const updateCue = useCallback((index: number, text: string) => {
    cuesDirtyRef.current = true;
    setCues(prev => prev.map((cue, i) => (i === index ? { ...cue, text, words: undefined } : cue)));
  }, []);

  const nudgeCue = useCallback((index: number, deltaStart: number, deltaEnd: number) => {
    cuesDirtyRef.current = true;
    setCues(prev =>
      prev.map((cue, i) => {
        if (i !== index) return cue;
        const nextStart = Math.max(0, Math.round((cue.start + deltaStart) * 100) / 100);
        const nextEnd = Math.max(nextStart + 0.25, Math.round((cue.end + deltaEnd) * 100) / 100);
        return { ...cue, start: nextStart, end: nextEnd, words: undefined };
      })
    );
  }, []);

  const saveCues = useCallback(async () => {
    if (!cuesRef.current.length) {
      setNotice('Нет реплик для сохранения.');
      return false;
    }
    const text = cuesToSrt(cuesRef.current);
    if (!text.trim()) {
      setNotice('Все реплики пустые — сохранять нечего.');
      return false;
    }
    if (!isTauri()) {
      setTranscript(prev => ({
        ...prev,
        status: 'done',
        percent: 100,
        message: 'Текст сохранён',
        error: null,
        lines: cuesRef.current.slice(0, 3).map(cue => cue.text),
        segments: cuesRef.current.length,
        cached: false,
      }));
      setNotice('Текст субтитров сохранён (демо).');
      return true;
    }
    try {
      const path = await invoke<string>('save_srt', { text });
      if (!path) throw new Error('ядро не вернуло путь SRT');
      cuesDirtyRef.current = false;
      setTranscript(prev => ({
        ...prev,
        status: 'done',
        percent: 100,
        message: 'Текст сохранён',
        error: null,
        lines: cuesRef.current.slice(0, 3).map(cue => cue.text),
        segments: cuesRef.current.length,
        srtPath: path,
        cached: false,
      }));
      setNotice('Текст субтитров сохранён в SRT.');
      return true;
    } catch (error) {
      setNotice(
        `Не удалось сохранить текст: ${error instanceof Error ? error.message : String(error)}`
      );
      return false;
    }
  }, [setNotice]);

  return {
    subs,
    setSubsState,
    subsRef,
    patchSubs,
    subsLang,
    subsLangRef,
    setSubsLang,
    clipLooks,
    setClipLooks,
    looksRef,
    clipLook,
    patchClipLook,
    transcript,
    setTranscript,
    transcriptRef,
    cues,
    setCues,
    cuesRef,
    cuesDirtyRef,
    transcribe,
    importSrt,
    addCue,
    removeCue,
    updateCue,
    nudgeCue,
    saveCues,
  };
}
