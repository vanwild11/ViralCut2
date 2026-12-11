import { describe, it, expect } from 'vitest';
import {
  HARD_TOP,
  DEFAULT_COUNT,
  FALLBACK_PRESETS,
  topToCount,
  sortForDisplay,
  poolSlice,
  clampBounds,
  applyAnalysis,
} from '@/lib/analysis';
import type { Analysis, Moment } from '@/types';

describe('lib/analysis.ts — pure functions', () => {
  describe('constants', () => {
    it('HARD_TOP is 500', () => expect(HARD_TOP).toBe(500));
    it('DEFAULT_COUNT is 20', () => expect(DEFAULT_COUNT).toBe(20));
    it('FALLBACK_PRESETS has 6 presets', () => expect(FALLBACK_PRESETS.length).toBe(6));
    it('presets have correct structure', () => {
      FALLBACK_PRESETS.forEach(p => {
        expect(p).toHaveProperty('id');
        expect(p).toHaveProperty('label');
        expect(p).toHaveProperty('min');
        expect(p).toHaveProperty('max');
        expect(p.min).toBeLessThan(p.max);
      });
    });
  });

  describe('topToCount', () => {
    it('returns HARD_TOP for 0', () => expect(topToCount(0)).toBe(HARD_TOP));
    it('returns 1 for negative', () => expect(topToCount(-5)).toBe(1));
    it('clamps to HARD_TOP', () => expect(topToCount(999)).toBe(HARD_TOP));
    it('passes through valid values', () => {
      expect(topToCount(1)).toBe(1);
      expect(topToCount(20)).toBe(20);
      expect(topToCount(50)).toBe(50);
    });
  });

  describe('sortForDisplay', () => {
    const moments: Moment[] = [
      { id: 1, start: 0, end: 10, duration: 10, score: 50, speechRatio: 0.5, basis: 'audio' },
      { id: 2, start: 10, end: 20, duration: 10, score: 80, speechRatio: 0.7, basis: 'audio' },
      { id: 3, start: 20, end: 30, duration: 10, score: 80, speechRatio: 0.6, basis: 'audio' },
    ];

    it('sorts by score desc, then start asc', () => {
      const sorted = sortForDisplay(moments);
      expect(sorted[0].id).toBe(2); // score 80, start 10
      expect(sorted[1].id).toBe(3); // score 80, start 20
      expect(sorted[2].id).toBe(1); // score 50
    });

    it('does not mutate original', () => {
      const original = [...moments];
      sortForDisplay(moments);
      expect(moments).toEqual(original);
    });
  });

  describe('poolSlice', () => {
    const pool: Moment[] = Array.from({ length: 50 }, (_, i) => ({
      id: i + 1,
      start: i * 10,
      end: i * 10 + 5,
      duration: 5,
      score: 100 - i,
      speechRatio: 0.5,
      basis: 'audio',
    }));

    it('returns up to count items', () => {
      expect(poolSlice(pool, 10, 50).length).toBe(10);
      expect(poolSlice(pool, 30, 50).length).toBe(30);
    });

    it('limits to found', () => {
      expect(poolSlice(pool, 100, 5).length).toBe(5);
    });

    it('returns sorted subset', () => {
      const slice = poolSlice(pool, 3, 50);
      expect(slice[0].score).toBeGreaterThanOrEqual(slice[1].score);
      expect(slice[1].score).toBeGreaterThanOrEqual(slice[2].score);
    });

    it('handles empty pool', () => {
      expect(poolSlice([], 10, 0).length).toBe(0);
    });
  });

  describe('clampBounds', () => {
    const moment: Moment = {
      id: 1,
      start: 10,
      end: 20,
      duration: 10,
      score: 80,
      speechRatio: 0.5,
      basis: 'audio',
    };

    it('clamps start >= 0', () => {
      const r = clampBounds(moment, -5, 15, 100);
      expect(r.start).toBe(0);
      expect(r.end).toBe(15);
    });

    it('clamps end <= total', () => {
      const r = clampBounds(moment, 10, 150, 100);
      expect(r.end).toBe(100);
    });

    it('ensures min duration 0.5', () => {
      const r = clampBounds(moment, 10, 10.2, 100);
      expect(r.end).toBe(10.5);
      expect(r.duration).toBe(0.5);
    });

    it('ensures max duration 900', () => {
      const r = clampBounds(moment, 0, 1000, 2000);
      expect(r.duration).toBe(900);
      expect(r.end).toBe(900);
    });

    it('rounds to 0.01', () => {
      const r = clampBounds(moment, 10.123, 20.456, 100);
      expect(r.start).toBe(10.12);
      expect(r.end).toBe(20.46);
      // duration uses unrounded values: 20.456 - 10.123 = 10.333 -> 10.33
      expect(r.duration).toBe(10.33);
    });
  });

  describe('applyAnalysis', () => {
    const analysis: Analysis = {
      media: { width: 1920, height: 1080, duration: 300, hasAudio: true, sizeBytes: 1000 },
      moments: [
        { id: 1, start: 10, end: 20, duration: 10, score: 90, speechRatio: 0.8, basis: 'audio' },
        { id: 2, start: 30, end: 40, duration: 10, score: 80, speechRatio: 0.7, basis: 'audio' },
      ],
      pool: [
        { id: 1, start: 10, end: 20, duration: 10, score: 90, speechRatio: 0.8, basis: 'audio' },
        { id: 2, start: 30, end: 40, duration: 10, score: 80, speechRatio: 0.7, basis: 'audio' },
        { id: 3, start: 50, end: 60, duration: 10, score: 70, speechRatio: 0.6, basis: 'audio' },
      ],
      found: 34,
      returned: 2,
      top: 20,
      basis: 'audio',
    };

    it('returns pool, found, returned, basis', () => {
      const result = applyAnalysis(analysis, 20);
      expect(result.pool).toHaveLength(3);
      expect(result.found).toBe(34);
      expect(result.returned).toBe(2);
      expect(result.basis).toBe('audio');
    });

    it('shown is poolSlice of pool', () => {
      const result = applyAnalysis(analysis, 1);
      expect(result.shown).toHaveLength(1);
      expect(result.shown[0].id).toBe(1); // highest score
    });

    it('falls back to moments when pool empty', () => {
      const a = { ...analysis, pool: [], found: NaN };
      const result = applyAnalysis(a, 20);
      expect(result.pool).toHaveLength(2);
      // found falls back to pool.length when analysis.found not finite
      expect(result.found).toBe(2);
    });
  });
});
