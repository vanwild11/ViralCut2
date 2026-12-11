export type ViewId = 'source' | 'moments' | 'editor' | 'composition' | 'export' | 'settings';

export type MediaInfo = {
  width: number;
  height: number;
  duration: number;
  hasAudio: boolean;
  audioCodec?: string | null;
  videoCodec?: string | null;
  sizeBytes: number;
};

export type PickedMedia = { path: string; info: MediaInfo };

export type Source = {
  path: string;
  info: MediaInfo;
  title?: string;
  sizeBytes?: number;
};

export type DownloadedClip = {
  path: string;
  sizeBytes: number;
  title: string;
  quality: number;
  info: MediaInfo;
};

export type Moment = {
  id: number;
  start: number;
  end: number;
  duration: number;
  score: number;
  speechRatio: number;
  loudness?: number;
  basis?: string;
  edited?: boolean;
  /** Короткий заголовок / хук из начала реплики. */
  hook?: string;
  /** Объяснение, почему момент получил высокий балл. */
  reason?: string;
};

export type Analysis = {
  media: MediaInfo;
  moments: Moment[];
  pool: Moment[];
  found: number;
  returned: number;
  top: number;
  basis: string;
  notice?: string | null;
  waveform?: number[];
};

export type HookState = {
  enabled: boolean;
  duration: number;
  y: number;
};

export type CropState = {
  track: boolean;
  smooth: number;
  dead: number;
  panX: number;
  panY: number;
  zoom: number;
};

export type CueWord = { word: string; start: number; end: number };

export type Cue = { start: number; end: number; text: string; words?: CueWord[] };

export type Transcript = {
  srtPath: string;
  lines: string[];
  segments: number;
  cached: boolean;
  language: string;
};

export type JobSnapshot = {
  phase: string;
  message: string;
  percent: number;
  done: boolean;
  error?: string | null;
  analysis?: Analysis | null;
  download?: DownloadedClip | null;
  subs?: Transcript | null;
  export?: ExportResult | null;
  clipPercent?: number | null;
  clipIndex?: number | null;
  clipTotal?: number | null;
};

export type SystemStats = {
  cpuPercent: number;
  ramPercent: number;
  ramUsedMb: number;
  ramTotalMb: number;
  cpuCount: number;
  diskFreeGb: number;
  diskTotalGb: number;
  gpuPercent?: number | null;
};

export type LengthPreset = { id: string; label: string; min: number; max: number };

export type StatusKind = 'idle' | 'ok' | 'run' | 'error';

export type Status = { text: string; kind: StatusKind };

export type Tone = 'success' | 'warn' | 'accent' | 'muted';

export type AnalysisState = {
  status: 'idle' | 'running' | 'done' | 'error';
  percent: number;
  message: string;
  phase: string;
  error: string | null;
};

export type Format = '9:16' | '4:5' | '1:1' | '4:3' | '16:9' | '21:9' | '3:4' | '2:3';
export type Composition = 'clean' | 'blur' | 'dual' | 'pip';

export type MusicItem = {
  path: string;
  title: string;
  subtitle?: string;
  duration: number;
  builtin?: boolean;
};

export type MusicState = {
  enabled: boolean;
  path: string | null;
  volume: number;
  ducking: boolean;
};

export type SecondVideo = { path: string; duration?: number };

export type SecondTag = 'game' | 'satisfying' | 'bg' | 'own';

export type SecondLibItem = {
  path: string;
  title: string;
  tag: SecondTag;
  duration: number;
  builtin?: boolean;
};

export type BannerState = {
  path: string;
  x: number;
  y: number;
  scale?: number;
  enabled: boolean;
};

export type SubsState = {
  enabled: boolean;
  style: string;
  font: string;
  uppercase?: boolean;
  karaoke?: boolean;
  size: number;
  x: number;
  y: number;
  color: string;
  outline: number;
  lang: 'auto' | 'ru' | 'en';
};

export type ClipLook = {
  x: number;
  style: string;
  font: string;
  uppercase?: boolean;
  karaoke?: boolean;
  size: number;
  y: number;
  outline: number;
  color: string;
};

export type TranscriptState = {
  status: 'idle' | 'running' | 'done' | 'error';
  percent: number;
  message: string;
  error: string | null;
  lines: string[];
  segments: number;
  srtPath: string | null;
  language: string;
  cached: boolean;
};

export type SubsLang = 'auto' | 'ru' | 'en';

export type ExportedFile = {
  path: string;
  coverPath?: string;
  description?: string;
  sizeBytes: number;
  index: number;
  start: number;
  end: number;
};

export type ExportResult = {
  folder: string;
  files: ExportedFile[];
  srtPath: string | null;
  subtitledClips: number;
};

export type ExportState = {
  status: 'idle' | 'running' | 'done' | 'error';
  percent: number;
  message: string;
  phase: string;
  error: string | null;
  folder: string | null;
  files: ExportedFile[];
  srtPath: string | null;
  subtitledClips: number;
  total: number;
  /** Прогресс клипа, который режется сейчас: 0–100. */
  clipPercent: number;
  /** Индекс этого клипа в пачке, начиная с 0. */
  clipIndex: number;
};
