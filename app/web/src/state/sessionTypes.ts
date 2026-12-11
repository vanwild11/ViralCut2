import type { AppSettings } from '@/lib/settings';
import type {
  AnalysisState,
  BannerState,
  ClipLook,
  Composition,
  CropState,
  Cue,
  ExportState,
  Format,
  HookState,
  LengthPreset,
  Moment,
  MusicItem,
  MusicState,
  SecondLibItem,
  SecondVideo,
  Source,
  SubsLang,
  SubsState,
  TranscriptState,
} from '@/types';

export const IDLE_ANALYSIS: AnalysisState = {
  status: 'idle',
  percent: 0,
  message: '',
  phase: 'idle',
  error: null,
};

export const EMPTY_TRANSCRIPT: TranscriptState = {
  status: 'idle',
  percent: 0,
  message: '',
  error: null,
  lines: [],
  segments: 0,
  srtPath: null,
  language: '',
  cached: false,
};

export const EMPTY_EXPORT: ExportState = {
  status: 'idle',
  percent: 0,
  message: '',
  phase: 'idle',
  error: null,
  folder: null,
  files: [],
  srtPath: null,
  subtitledClips: 0,
  total: 0,
  clipPercent: 0,
  clipIndex: 0,
};

export const DEFAULT_SUBS: SubsState = {
  enabled: true,
  style: 'classic',
  font: 'Montserrat',
  uppercase: false,
  karaoke: false,
  size: 84,
  x: 50,
  y: 60,
  color: '#FFFFFF',
  outline: 2.5,
  lang: 'auto',
};

export const DEFAULT_CROP: CropState = {
  track: true,
  smooth: 70,
  dead: 8,
  panX: 50,
  panY: 50,
  zoom: 100,
};

export const DEFAULT_MUSIC: MusicState = {
  enabled: false,
  path: null,
  volume: 22,
  ducking: true,
};

export const DEMO_TRANSCRIPT_LINES = [
  'ошибка новичка — он тянет руки к камере',
  'деньги любят тишину и длинную паузу',
  'сначала метаданные, потом монтаж',
  'этот клип собран из трёх дублей',
];

export type SessionValue = {
  source: Source | null;
  moments: Moment[];
  manualCount: number;
  pool: Moment[];
  found: number;
  returned: number;
  basis: string;
  waveform: number[];
  selected: Set<number>;
  count: number;
  analysis: AnalysisState;
  presets: LengthPreset[];
  length: { id: string; min: number; max: number };
  focusId: number | null;
  autoAdvance: number;
  format: Format;
  composition: Composition;
  second: SecondVideo | null;
  secondRandomOffset: boolean;
  setSecondRandomOffset: (val: boolean) => void;
  hookConfig: HookState;
  patchHookConfig: (patch: Partial<HookState>) => void;
  updateMomentHook: (id: number, hookText: string) => void;
  crop: CropState;
  patchCrop: (patch: Partial<CropState>) => void;
  useSpeechSearch: boolean;
  setUseSpeechSearch: (val: boolean) => void;
  music: MusicState;
  musicLibrary: MusicItem[];
  patchMusic: (patch: Partial<MusicState>) => void;
  applyMusicItem: (item: MusicItem) => void;
  pickMusicFile: () => Promise<void>;
  speed: number;
  setSpeed: (val: number) => void;
  trimSilence: boolean;
  setTrimSilence: (val: boolean) => void;
  namedFiles: boolean;
  setNamedFiles: (val: boolean) => void;
  generateCovers: boolean;
  setGenerateCovers: (val: boolean) => void;
  banner: BannerState | null;
  subs: SubsState;
  safe: boolean;
  notice: string | null;
  outputDir: string | null;
  pickOutputDir: () => Promise<void>;
  clearOutputDir: () => void;
  setFormat: (format: Format) => void;
  setComposition: (composition: Composition) => void;
  pickSecondVideo: (layout?: Composition) => Promise<void>;
  clearSecondVideo: () => void;
  secondLibrary: SecondLibItem[];
  applySecondItem: (item: SecondLibItem) => void;
  addSecondToLibrary: (paths: string[]) => Promise<void>;
  removeSecondFromLibrary: (path: string) => void;
  pickBanner: () => Promise<void>;
  clearBanner: () => void;
  patchBanner: (patch: Partial<BannerState>) => void;
  patchSubs: (patch: Partial<SubsState>) => void;
  setSafe: (safe: boolean) => void;
  clearNotice: () => void;
  activeClipId: number | null;
  setActiveClipId: (id: number) => void;
  nextClip: () => void;
  prevClip: () => void;
  clipLook: (id: number) => ClipLook;
  patchClipLook: (id: number, patch: Partial<ClipLook>) => void;
  clipLooks: Record<number, Partial<ClipLook>>;
  transcript: TranscriptState;
  cues: Cue[];
  subsLang: SubsLang;
  setSubsLang: (lang: SubsLang) => void;
  transcribe: (opts?: { full?: boolean; force?: boolean }) => Promise<void>;
  importSrt: () => Promise<boolean>;
  addCue: (start: number, end: number, text?: string) => Promise<void>;
  removeCue: (index: number) => void;
  updateCue: (index: number, text: string) => void;
  nudgeCue: (index: number, deltaStart: number, deltaEnd: number) => void;
  saveCues: () => Promise<boolean>;
  settings: AppSettings;
  setLimit: (value: number) => void;
  setEncoder: (encoder: AppSettings['encoder']) => void;
  setUiLang: (lang: AppSettings['uiLang']) => void;
  setProject: (value: string) => void;
  pickCookies: () => Promise<void>;
  clearCookies: () => void;
  setCookiesPath: (path: string | null) => void;
  exportState: ExportState;
  startExport: () => Promise<void>;
  cancelJob: () => Promise<void>;
  openExportFolder: () => Promise<void>;
  chooseSource: (picked: Source) => void;
  resetProject: () => void;
  openProject: (id: string) => Promise<boolean>;
  runAnalysis: (opts?: { top?: number; source?: Source; useSpeech?: boolean }) => Promise<void>;
  setCount: (value: number) => void;
  toggle: (id: number) => void;
  toggleAll: () => void;
  setLengthPreset: (id: string) => void;
  setLengthBounds: (min: number, max: number) => void;
  editBounds: (id: number, start: number, end: number) => void;
  focus: (id: number | null) => void;
  addMoment: (start: number, end: number) => number | null;
  removeMoment: (id: number) => void;
};
