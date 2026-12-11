import type { Analysis, LengthPreset, Moment } from '@/types';

/** Предохранитель: столько максимум можно попросить у ядра (analyze::HARD_TOP). */
export const HARD_TOP = 500;
export const DEFAULT_COUNT = 20;

export const FALLBACK_PRESETS: LengthPreset[] = [
  { id: '30-90', label: '30–90 с · по умолчанию', min: 30, max: 90 },
  { id: '15-30', label: '15–30 с', min: 15, max: 30 },
  { id: '30-60', label: '30–60 с', min: 30, max: 60 },
  { id: '60-90', label: '60–90 с', min: 60, max: 90 },
  { id: '90-180', label: '90–180 с', min: 90, max: 180 },
  { id: 'unlimited', label: 'Без ограничения', min: 15, max: 900 },
];

/** «Все найденные» (0) превращается в предохранитель ядра. */
export function topToCount(count: number): number {
  return count === 0 ? HARD_TOP : Math.max(1, Math.min(HARD_TOP, Math.round(count)));
}

/** Показ по оценке: пул остаётся префиксным, порядок — читаемый. */
export function sortForDisplay(moments: Moment[]): Moment[] {
  return moments.slice().sort((a, b) => b.score - a.score || a.start - b.start);
}

export function poolSlice(pool: Moment[], count: number, found: number): Moment[] {
  const want = topToCount(count);
  const limit = Math.min(want, found || pool.length);
  return sortForDisplay(pool.slice(0, Math.max(0, limit)));
}

/** Та же правка границ, что в app/ui/alpha.js: не меньше 0,5 с, не больше 900 с. */
export function clampBounds(
  moment: Moment,
  start: number,
  end: number,
  total: number
): { start: number; end: number; duration: number } {
  const maxTotal = Number.isFinite(total) && total > 0 ? total : Number.MAX_SAFE_INTEGER;
  let nextStart = Number.isFinite(start) ? start : moment.start;
  let nextEnd = Number.isFinite(end) ? end : moment.end;
  nextStart = Math.max(0, Math.min(nextStart, maxTotal - 0.5));
  nextEnd = Math.max(nextStart + 0.5, Math.min(nextEnd, maxTotal));
  nextEnd = Math.min(nextEnd, nextStart + 900);
  return {
    start: Math.round(nextStart * 100) / 100,
    end: Math.round(nextEnd * 100) / 100,
    duration: Math.round((nextEnd - nextStart) * 100) / 100,
  };
}

export function applyAnalysis(
  analysis: Analysis,
  count: number
): {
  pool: Moment[];
  found: number;
  returned: number;
  basis: string;
  shown: Moment[];
} {
  const returnedMoments = Array.isArray(analysis.moments) ? analysis.moments : [];
  const pool =
    Array.isArray(analysis.pool) && analysis.pool.length ? analysis.pool : returnedMoments.slice();
  const found = Number.isFinite(analysis.found) ? analysis.found : pool.length;
  const returned = Number.isFinite(analysis.returned) ? analysis.returned : returnedMoments.length;
  return {
    pool,
    found,
    returned,
    basis: analysis.basis || 'audio',
    shown: poolSlice(pool, count, found),
  };
}
