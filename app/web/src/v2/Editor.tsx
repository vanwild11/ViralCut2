import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Layers,
  Pause,
  Play,
  Plus,
  Repeat,
  RotateCcw,
  RotateCw,
  Scissors,
  Trash2,
  ZoomIn,
} from 'lucide-react';

import { CompositionPlayer, type CompositionPlayerHandle } from '@/components/CompositionPlayer';
import { useSession } from '@/state';
import { fmtClock, plural, resampleWaveform } from '@/lib/format';
import { cn } from '@/lib/utils';

type DragMode = 'playhead' | 'in' | 'out' | 'range' | null;

function parseClockSec(raw: string): number | null {
  const clean = raw.trim().replace(',', '.');
  if (!clean) return null;
  if (/^\d+(\.\d+)?$/.test(clean)) {
    const v = Number(clean);
    return Number.isFinite(v) ? v : null;
  }
  const parts = clean.split(':').map(Number);
  if (parts.some(n => !Number.isFinite(n) || n < 0)) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}
const ZOOM_LEVELS = [1, 2, 4, 8, 16] as const;
type ZoomLevel = (typeof ZOOM_LEVELS)[number];

/**
 * Свободный редактор: просмотр всего исходника, интерактивный таймлайн,
 * точки In/Out, ручная нарезка клипов и правка границ мышкой.
 */
export function EditorView({
  active,
  onCompose,
  onExport,
}: {
  active: boolean;
  onCompose: (id: number) => void;
  onExport: () => void;
}) {
  const s = useSession();
  const total = s.source?.info.duration ?? 0;
  const playerRef = useRef<CompositionPlayerHandle | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const [playTime, setPlayTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [loopRange, setLoopRange] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [inSec, setInSec] = useState(0);
  const [outSec, setOutSec] = useState(30);
  const [dragMode, setDragMode] = useState<DragMode>(null);
  const [zoom, setZoom] = useState<ZoomLevel>(1);
  const [inDraft, setInDraft] = useState('00:00');
  const [outDraft, setOutDraft] = useState('00:30');
  const rangeDragOffsetRef = useRef(0);
  const playTimeRef = useRef(0);
  playTimeRef.current = playTime;

  useEffect(() => {
    setInDraft(fmtClock(inSec));
  }, [inSec]);

  useEffect(() => {
    setOutDraft(fmtClock(outSec));
  }, [outSec]);

  const waveBars = useMemo(
    () => resampleWaveform(s.waveform, Math.min(720, 180 * zoom)),
    [s.waveform, zoom]
  );
  const editingClip = useMemo(
    () => (editingId !== null ? (s.moments.find(m => m.id === editingId) ?? null) : null),
    [editingId, s.moments]
  );

  /* При смене масштаба удерживаем текущую позицию (или начало выделения) по центру окна прокрутки. */
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !total) return;
    if (zoom <= 1) {
      el.scrollLeft = 0;
      return;
    }
    const anchor = playTime > 0 ? playTime : inSec;
    const ratio = Math.max(0, Math.min(1, anchor / total));
    const targetLeft = ratio * el.scrollWidth - el.clientWidth / 2;
    el.scrollLeft = Math.max(0, targetLeft);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zoom, total]);

  /* Инициализируем разумный отрезок при загрузке нового источника. */
  useEffect(() => {
    if (!total) return;
    setEditingId(null);
    setInSec(0);
    setOutSec(Math.min(30, total));
    setPlayTime(0);
  }, [s.source?.path, total]);

  /* Если открыли конкретный клип из «Моментов», загружаем его границы. */
  const loadClip = useCallback(
    (id: number) => {
      const clip = s.moments.find(m => m.id === id);
      if (!clip) return;
      setEditingId(clip.id);
      setInSec(clip.start);
      setOutSec(clip.end);
      setPlayTime(clip.start);
      playerRef.current?.seek(clip.start);
    },
    [s.moments]
  );

  /* Подхватываем выбранный момент (s.focusId) либо открываем режим нового фрагмента (focusId === null). */
  const prevActiveRef = useRef(false);
  const appliedFocusRef = useRef<number | null>(null);
  useEffect(() => {
    const justOpened = active && !prevActiveRef.current;
    prevActiveRef.current = active;
    if (!active) return;
    if (s.focusId === null) {
      if (justOpened || appliedFocusRef.current !== null) {
        appliedFocusRef.current = null;
        setEditingId(null);
        const cur = Math.max(0, Math.min(Math.max(0, total - 1), playTimeRef.current));
        setInSec(Math.round(cur * 10) / 10);
        setOutSec(Math.round(Math.min(total || 30, cur + 30) * 10) / 10);
      }
      return;
    }
    if (justOpened || appliedFocusRef.current !== s.focusId) {
      const clip = s.moments.find(m => m.id === s.focusId);
      if (clip) {
        appliedFocusRef.current = clip.id;
        setEditingId(clip.id);
        setInSec(clip.start);
        setOutSec(clip.end);
        setPlayTime(clip.start);
        playerRef.current?.seek(clip.start);
      }
    }
  }, [active, s.focusId, s.moments, total]);

  const commitBounds = useCallback(
    (nextIn: number, nextOut: number) => {
      if (!total) return;
      const a = Math.max(0, Math.min(total - 0.5, nextIn));
      const b = Math.max(a + 0.5, Math.min(total, nextOut));
      const roundedA = Math.round(a * 10) / 10;
      const roundedB = Math.round(b * 10) / 10;
      setInSec(roundedA);
      setOutSec(roundedB);
      if (editingId !== null) {
        s.editBounds(editingId, roundedA, roundedB);
      }
    },
    [editingId, s, total]
  );

  const addNewClip = useCallback(() => {
    if (!total) return;
    const id = s.addMoment(inSec, outSec);
    if (id !== null) {
      setEditingId(id);
    }
  }, [inSec, outSec, s, total]);

  /* Горячие клавиши свободного редактора: Space, стрелки, I, O, Enter. */
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;

      if (e.code === 'Space') {
        e.preventDefault();
        playerRef.current?.togglePlay();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        playerRef.current?.seekRelative(e.shiftKey ? -5 : e.altKey ? -0.2 : -1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        playerRef.current?.seekRelative(e.shiftKey ? 5 : e.altKey ? 0.2 : 1);
      } else if (e.key === 'i' || e.key === 'I' || e.key === 'ш' || e.key === 'Ш') {
        e.preventDefault();
        const t = playerRef.current?.getCurrentTime() ?? playTime;
        commitBounds(t, Math.max(t + 1, outSec));
      } else if (e.key === 'o' || e.key === 'O' || e.key === 'щ' || e.key === 'Щ') {
        e.preventDefault();
        const t = playerRef.current?.getCurrentTime() ?? playTime;
        commitBounds(Math.min(inSec, Math.max(0, t - 1)), t);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active, commitBounds, inSec, outSec, playTime]);

  /* Перетаскивание playhead и ручек In/Out на таймлайне. */
  useEffect(() => {
    if (!dragMode || !total) return;
    const timeFromClientX = (clientX: number) => {
      const rect = trackRef.current?.getBoundingClientRect();
      if (!rect || !rect.width) return 0;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      return ratio * total;
    };
    const onMove = (e: PointerEvent) => {
      const t = timeFromClientX(e.clientX);
      if (dragMode === 'playhead') {
        playerRef.current?.seek(t);
        setPlayTime(t);
      } else if (dragMode === 'in') {
        commitBounds(Math.min(t, outSec - 0.5), outSec);
        playerRef.current?.seek(t);
      } else if (dragMode === 'out') {
        commitBounds(inSec, Math.max(t, inSec + 0.5));
        playerRef.current?.seek(t);
      } else if (dragMode === 'range') {
        const span = Math.max(0.5, outSec - inSec);
        const maxStart = Math.max(0, total - span);
        const nextIn = Math.max(0, Math.min(maxStart, t - rangeDragOffsetRef.current));
        commitBounds(nextIn, nextIn + span);
        playerRef.current?.seek(nextIn);
      }
    };
    const onUp = () => setDragMode(null);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [dragMode, total, inSec, outSec, commitBounds]);

  const activeCue = s.cues.find(c => playTime >= c.start && playTime <= c.end);
  const rangeDur = Math.max(0, outSec - inSec);
  const inPct = total ? (inSec / total) * 100 : 0;
  const outPct = total ? (outSec / total) * 100 : 0;
  const playPct = total ? Math.min(100, (playTime / total) * 100) : 0;

  return (
    <>
      <main className="stage" style={{ display: active ? 'flex' : 'none' }}>
        <div className="stagebar">
          <div className="pill">
            <Scissors size={13} />
            <b>Свободный редактор</b> · {editingId !== null ? 'правка клипа' : 'новый момент'}
          </div>

          <div className="transport">
            <button
              className="tbtn"
              title="−5 сек (Shift+←)"
              onClick={() => playerRef.current?.seekRelative(-5)}
            >
              <RotateCcw size={14} />
            </button>
            <button
              className="play"
              title="Пробел — играть/пауза"
              onClick={() => playerRef.current?.togglePlay()}
              disabled={!s.source}
            >
              {playing ? <Pause size={13} /> : <Play size={13} />}
            </button>
            <button
              className="tbtn"
              title="+5 сек (Shift+→)"
              onClick={() => playerRef.current?.seekRelative(5)}
            >
              <RotateCw size={14} />
            </button>
            <span className="time">
              {fmtClock(playTime)} <em>/ {fmtClock(total)}</em>
            </span>
          </div>

          <div className="sb-right">
            <button
              className={cn('chip', loopRange && 'on')}
              style={{ height: 26, fontSize: 10.5 }}
              onClick={() => {
                const next = !loopRange;
                setLoopRange(next);
                if (next) playerRef.current?.seek(inSec);
              }}
              title="Проигрывать только выделенный отрезок In..Out"
            >
              <Repeat size={12} />
              Отрезок
            </button>
            <button
              className="btn sm"
              disabled={!s.source}
              onClick={() => commitBounds(playTime, Math.max(playTime + 1, outSec))}
              title="Поставить начало (клавиша I)"
            >
              [ I ] Начало
            </button>
            <button
              className="btn sm"
              disabled={!s.source}
              onClick={() => commitBounds(Math.min(inSec, Math.max(0, playTime - 1)), playTime)}
              title="Поставить конец (клавиша O)"
            >
              [ O ] Конец
            </button>
            <button
              className="btn-accent"
              style={{ height: 28, fontSize: 11.5 }}
              disabled={!s.source}
              onClick={addNewClip}
            >
              <Plus size={13} />
              Добавить клип
            </button>
          </div>
        </div>

        {/* Основной предпросмотр всего видео */}
        <div className="preview" style={{ padding: 14, minHeight: 280 }}>
          {s.source ? (
            <div
              style={{
                position: 'relative',
                width: '100%',
                maxWidth: 680,
                aspectRatio: '16 / 9',
                borderRadius: 12,
                overflow: 'hidden',
                border: '1px solid #2B313C',
                background: '#05060A',
                boxShadow: '0 24px 60px rgba(0,0,0,.55)',
                cursor: 'pointer',
              }}
              onClick={() => playerRef.current?.togglePlay()}
            >
              <CompositionPlayer
                ref={playerRef}
                path={s.source.path}
                codec={s.source.info.videoCodec}
                layout="clean"
                format="16:9"
                start={loopRange ? inSec : 0}
                end={loopRange ? outSec : undefined}
                loop={loopRange}
                active={active}
                onTime={setPlayTime}
                onPlayingChange={setPlaying}
                className="absolute inset-0"
              />
              {!playing ? (
                <button
                  type="button"
                  className="play"
                  aria-label="Смотреть"
                  onClick={e => {
                    e.stopPropagation();
                    playerRef.current?.togglePlay();
                  }}
                  style={{
                    position: 'absolute',
                    left: '50%',
                    top: '50%',
                    transform: 'translate(-50%, -50%)',
                    zIndex: 5,
                    opacity: 0.9,
                  }}
                >
                  <Play size={14} />
                </button>
              ) : null}
              {activeCue ? (
                <div
                  style={{
                    position: 'absolute',
                    left: 24,
                    right: 24,
                    bottom: 20,
                    textAlign: 'center',
                    fontSize: 16,
                    fontWeight: 800,
                    color: '#fff',
                    textShadow: '0 2px 10px rgba(0,0,0,.95), 0 1px 2px #000',
                    pointerEvents: 'none',
                  }}
                >
                  {activeCue.text}
                </div>
              ) : null}
            </div>
          ) : (
            <div style={{ color: 'var(--v2-text3)', fontSize: 12 }}>
              Сначала выберите видео на шаге «Источник»
            </div>
          )}
        </div>

        {/* Интерактивный таймлайн всего исходника с зумом и реальной звуковой волной */}
        <div className="timeline" style={{ minHeight: 206 }}>
          <div className="tl-bar">
            <span className="tl-title">Таймлайн исходника</span>
            <span className="pill">
              выделено:{' '}
              <b>
                {fmtClock(inSec)} — {fmtClock(outSec)}
              </b>{' '}
              ({fmtClock(rangeDur)})
            </span>
            <div
              className="chips"
              style={{ gap: 3, marginLeft: 4 }}
              title="Масштаб таймлайна для точной подрезки длинных видео"
            >
              <ZoomIn
                size={12}
                style={{ color: 'var(--v2-text3)', alignSelf: 'center', marginRight: 2 }}
              />
              {ZOOM_LEVELS.map(z => (
                <button
                  key={z}
                  className={cn('chip', zoom === z && 'on')}
                  style={{ height: 22, padding: '0 7px', fontSize: 10 }}
                  onClick={() => setZoom(z)}
                >
                  {z}×
                </button>
              ))}
            </div>
            <span className="sec-note" style={{ marginLeft: 'auto' }}>
              Пробел — пуск · ←/→ ±1с (Alt ±0.2с) · I/O — границы
            </span>
          </div>

          <div
            ref={scrollRef}
            style={{
              flex: 1,
              padding: '10px 16px 10px',
              overflowX: zoom > 1 ? 'auto' : 'hidden',
              overflowY: 'hidden',
              display: 'flex',
            }}
          >
            <div
              style={{
                width: `${zoom * 100}%`,
                minWidth: '100%',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              {/* Шкала времени */}
              <div
                ref={trackRef}
                style={{
                  position: 'relative',
                  flex: 1,
                  minHeight: 112,
                  borderRadius: 8,
                  border: '1px solid #242B36',
                  background: '#11141B',
                  cursor: 'pointer',
                  userSelect: 'none',
                }}
                onPointerDown={e => {
                  if (!total) return;
                  const rect = e.currentTarget.getBoundingClientRect();
                  const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                  const t = ratio * total;
                  playerRef.current?.seek(t);
                  setPlayTime(t);
                  setDragMode('playhead');
                }}
              >
                {/* Реальная звуковая волна (речь и паузы) */}
                <div
                  style={{
                    position: 'absolute',
                    left: 0,
                    right: 0,
                    top: 38,
                    bottom: 6,
                    display: 'flex',
                    alignItems: 'flex-end',
                    gap: 1,
                    padding: '0 2px',
                    pointerEvents: 'none',
                    opacity: s.waveform.length ? 0.85 : 0.25,
                  }}
                >
                  {waveBars.map((h, idx) => (
                    <i
                      key={idx}
                      style={{
                        flex: 1,
                        height: `${h}%`,
                        borderRadius: '1px 1px 0 0',
                        background: s.waveform.length
                          ? 'linear-gradient(180deg, rgba(123,227,174,0.62), rgba(90,169,255,0.28))'
                          : '#252C38',
                      }}
                    />
                  ))}
                </div>

                {/* Все существующие клипы на дорожке */}
                {s.moments.map(m => {
                  const left = total ? (m.start / total) * 100 : 0;
                  const width = total ? Math.max(0.6 / zoom, (m.duration / total) * 100) : 1;
                  const isEdited = editingId === m.id;
                  return (
                    <div
                      key={m.id}
                      onPointerDown={e => {
                        e.stopPropagation();
                        loadClip(m.id);
                      }}
                      title={`${m.basis === 'manual' ? 'Ручной' : 'Момент'} · ${fmtClock(m.start)}–${fmtClock(m.end)}`}
                      style={{
                        position: 'absolute',
                        top: 8,
                        height: 26,
                        left: `${left}%`,
                        width: `${width}%`,
                        borderRadius: 5,
                        background: isEdited
                          ? 'rgba(255,107,53,.32)'
                          : m.basis === 'manual'
                            ? 'rgba(53,208,127,.22)'
                            : 'rgba(90,169,255,.18)',
                        border: isEdited
                          ? '1px solid #FF6B35'
                          : m.basis === 'manual'
                            ? '1px solid rgba(53,208,127,.55)'
                            : '1px solid rgba(90,169,255,.4)',
                        fontSize: 9,
                        color: '#E6EAF0',
                        padding: '2px 4px',
                        overflow: 'hidden',
                        whiteSpace: 'nowrap',
                        zIndex: 2,
                      }}
                    >
                      {fmtClock(m.duration)}
                    </div>
                  );
                })}

                {/* Активное окно выделения In..Out с перетаскиваемыми ручками */}
                {total > 0 ? (
                  <div
                    onPointerDown={e => {
                      e.stopPropagation();
                      const rect = trackRef.current?.getBoundingClientRect();
                      if (!rect || !rect.width) return;
                      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                      rangeDragOffsetRef.current = ratio * total - inSec;
                      setDragMode('range');
                    }}
                    title="Тяните окно выделения целиком по таймлайну"
                    style={{
                      position: 'absolute',
                      top: 38,
                      bottom: 6,
                      left: `${inPct}%`,
                      width: `${Math.max(0.6 / zoom, outPct - inPct)}%`,
                      background: 'rgba(255,107,53,.20)',
                      borderTop: '2px solid var(--v2-accent)',
                      borderBottom: '2px solid var(--v2-accent)',
                      borderRadius: 4,
                      cursor: 'grab',
                      zIndex: 3,
                    }}
                  >
                    {/* Левая ручка (In) */}
                    <div
                      onPointerDown={e => {
                        e.stopPropagation();
                        setDragMode('in');
                      }}
                      title="Тяните, чтобы изменить начало (In)"
                      style={{
                        position: 'absolute',
                        left: -6,
                        top: -2,
                        bottom: -2,
                        width: 12,
                        borderRadius: '4px 0 0 4px',
                        background: 'var(--v2-accent)',
                        cursor: 'ew-resize',
                        pointerEvents: 'auto',
                        display: 'grid',
                        placeItems: 'center',
                        color: '#1A0E08',
                        fontSize: 9,
                        fontWeight: 800,
                      }}
                    >
                      ‹
                    </div>
                    {/* Правая ручка (Out) */}
                    <div
                      onPointerDown={e => {
                        e.stopPropagation();
                        setDragMode('out');
                      }}
                      title="Тяните, чтобы изменить конец (Out)"
                      style={{
                        position: 'absolute',
                        right: -6,
                        top: -2,
                        bottom: -2,
                        width: 12,
                        borderRadius: '0 4px 4px 0',
                        background: 'var(--v2-accent)',
                        cursor: 'ew-resize',
                        pointerEvents: 'auto',
                        display: 'grid',
                        placeItems: 'center',
                        color: '#1A0E08',
                        fontSize: 9,
                        fontWeight: 800,
                      }}
                    >
                      ›
                    </div>
                  </div>
                ) : null}

                {/* Линия воспроизведения (Playhead) */}
                <div
                  className="playhead"
                  style={{ left: `${playPct}%`, pointerEvents: 'none', zIndex: 4 }}
                />
              </div>

              <div className="map-ruler" style={{ position: 'relative' }}>
                {Array.from({ length: 6 * zoom + 1 }, (_, i) => {
                  const steps = 6 * zoom;
                  return (
                    <span key={i} style={{ position: 'absolute', left: `${(i / steps) * 100}%` }}>
                      {fmtClock((total * i) / steps)}
                    </span>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      </main>

      {/* Правый инспектор свободного редактора */}
      <aside className="inspector" style={{ display: active ? 'flex' : 'none' }}>
        <div className="panels">
          <div className="panel" style={{ display: 'flex', overflowY: 'auto' }}>
            <div className="ph">
              <div className="ph-top">
                <span className="eyebrow">Свободный редактор</span>
                {editingId !== null ? (
                  <button
                    className="link"
                    onClick={() => {
                      setEditingId(null);
                      const start = Math.max(0, playTime);
                      setInSec(start);
                      setOutSec(Math.min(total, start + 30));
                    }}
                  >
                    + Новый отрезок
                  </button>
                ) : null}
              </div>
              <div className="insp-title">
                {editingId !== null ? 'Правка выбранного клипа' : 'Свой отрезок из видео'}
              </div>
              <div className="insp-meta">
                {fmtClock(inSec)} — {fmtClock(outSec)} · длина {fmtClock(rangeDur)}
              </div>
            </div>

            <div className="sec">
              <div className="sec-h">
                <div className="sec-t">Точные границы</div>
                <span className="sec-note">{fmtClock(rangeDur)}</span>
              </div>
              <div className="bounds">
                <div className="bound">
                  <div className="bl">Начало (I)</div>
                  <div className="bf">
                    <input
                      type="text"
                      value={inDraft}
                      onChange={e => setInDraft(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter') {
                          const v = parseClockSec(inDraft);
                          if (v !== null) commitBounds(v, Math.max(v + 0.5, outSec));
                          else setInDraft(fmtClock(inSec));
                          e.currentTarget.blur();
                        }
                      }}
                      onBlur={() => {
                        const v = parseClockSec(inDraft);
                        if (v !== null) commitBounds(v, Math.max(v + 0.5, outSec));
                        else setInDraft(fmtClock(inSec));
                      }}
                      title="Введите время (мм:сс или секунды)"
                      style={{
                        width: 68,
                        background: 'none',
                        border: 0,
                        outline: 0,
                        color: 'var(--v2-text)',
                        fontWeight: 700,
                        fontSize: 13,
                      }}
                    />
                    <span>{inSec.toFixed(1)}с</span>
                  </div>
                </div>
                <div className="bound">
                  <div className="bl">Конец (O)</div>
                  <div className="bf">
                    <input
                      type="text"
                      value={outDraft}
                      onChange={e => setOutDraft(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter') {
                          const v = parseClockSec(outDraft);
                          if (v !== null) commitBounds(Math.min(inSec, Math.max(0, v - 0.5)), v);
                          else setOutDraft(fmtClock(outSec));
                          e.currentTarget.blur();
                        }
                      }}
                      onBlur={() => {
                        const v = parseClockSec(outDraft);
                        if (v !== null) commitBounds(Math.min(inSec, Math.max(0, v - 0.5)), v);
                        else setOutDraft(fmtClock(outSec));
                      }}
                      title="Введите время (мм:сс или секунды)"
                      style={{
                        width: 68,
                        background: 'none',
                        border: 0,
                        outline: 0,
                        color: 'var(--v2-text)',
                        fontWeight: 700,
                        fontSize: 13,
                      }}
                    />
                    <span>{outSec.toFixed(1)}с</span>
                  </div>
                </div>
              </div>
              <div className="nudges" style={{ flexWrap: 'wrap' }}>
                <button className="nudge" onClick={() => commitBounds(inSec - 1, outSec)}>
                  Нач −1с
                </button>
                <button className="nudge" onClick={() => commitBounds(inSec + 1, outSec)}>
                  Нач +1с
                </button>
                <button className="nudge" onClick={() => commitBounds(inSec, outSec - 1)}>
                  Кон −1с
                </button>
                <button className="nudge" onClick={() => commitBounds(inSec, outSec + 1)}>
                  Кон +1с
                </button>
                <button className="nudge" onClick={() => commitBounds(inSec - 0.2, outSec)}>
                  Нач −0.2с
                </button>
                <button className="nudge" onClick={() => commitBounds(inSec + 0.2, outSec)}>
                  Нач +0.2с
                </button>
                <button className="nudge" onClick={() => commitBounds(inSec, outSec - 0.2)}>
                  Кон −0.2с
                </button>
                <button className="nudge" onClick={() => commitBounds(inSec, outSec + 0.2)}>
                  Кон +0.2с
                </button>
              </div>
              {editingClip ? (
                <div style={{ marginTop: 10 }}>
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      marginBottom: 4,
                    }}
                  >
                    <span style={{ fontSize: 10.5, color: 'var(--v2-text2)', fontWeight: 600 }}>
                      Заголовок-хук клипа
                    </span>
                    <span
                      className={cn('sw', s.hookConfig.enabled && 'on')}
                      style={{ cursor: 'pointer' }}
                      title="Показывать плашку-хук в первые секунды клипа"
                      onClick={() => s.patchHookConfig({ enabled: !s.hookConfig.enabled })}
                    />
                  </div>
                  <input
                    type="text"
                    value={editingClip.hook ?? ''}
                    placeholder="Короткий вирусный заголовок…"
                    onChange={e => s.updateMomentHook(editingClip.id, e.target.value)}
                    style={{
                      width: '100%',
                      padding: '6px 8px',
                      borderRadius: 6,
                      border: '1px solid #2A303B',
                      background: '#101319',
                      color: 'var(--v2-text)',
                      fontSize: 11,
                    }}
                  />
                </div>
              ) : null}
              <div style={{ display: 'flex', gap: 6, marginTop: 10 }}>
                <button
                  className="btn btn-wide"
                  disabled={!s.source}
                  onClick={() => {
                    setLoopRange(true);
                    playerRef.current?.seek(inSec);
                    playerRef.current?.play();
                  }}
                >
                  <Play size={13} />
                  Смотреть отрезок
                </button>
                <button className="btn-accent btn-wide" disabled={!s.source} onClick={addNewClip}>
                  <Plus size={13} />
                  {editingId === null ? 'В пачку' : 'Добавить новым'}
                </button>
                {editingId !== null ? (
                  <button className="btn btn-wide" onClick={() => onCompose(editingId)}>
                    <Layers size={13} />
                    Оформить
                  </button>
                ) : null}
              </div>
            </div>

            <div
              className="sec"
              style={{
                flex: 1,
                minHeight: 0,
                display: 'flex',
                flexDirection: 'column',
                borderBottom: 0,
              }}
            >
              <div className="sec-h">
                <div className="sec-t">Все клипы ({s.moments.length})</div>
                <span className="sec-note">в пачке {s.selected.size}</span>
              </div>
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                  overflowY: 'auto',
                  flex: 1,
                }}
              >
                {s.moments.map((m, idx) => {
                  const inBatch = s.selected.has(m.id);
                  const isCurr = editingId === m.id;
                  return (
                    <div
                      key={m.id}
                      onClick={() => loadClip(m.id)}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        padding: '6px 8px',
                        borderRadius: 8,
                        border: isCurr ? '1px solid var(--v2-accent-line)' : '1px solid #232833',
                        background: isCurr ? '#1D1917' : '#141821',
                        cursor: 'pointer',
                      }}
                    >
                      <button
                        className={cn('madd', inBatch && 'in')}
                        style={{ width: 22, height: 22 }}
                        onClick={e => {
                          e.stopPropagation();
                          s.toggle(m.id);
                        }}
                        title={inBatch ? 'Убрать из пачки' : 'Добавить в пачку'}
                      >
                        {inBatch ? <Check size={12} /> : <Plus size={12} />}
                      </button>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div
                          style={{
                            fontSize: 11,
                            fontWeight: 600,
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {String(idx + 1).padStart(2, '0')} · {fmtClock(m.start)}–{fmtClock(m.end)}
                        </div>
                        <div style={{ fontSize: 9.5, color: 'var(--v2-text3)' }}>
                          {fmtClock(m.duration)} ·{' '}
                          {m.basis === 'manual' ? 'ручной' : `балл ${m.score.toFixed(1)}`}
                        </div>
                      </div>
                      <button
                        className="iconbtn"
                        style={{ width: 24, height: 24 }}
                        title="Перейти в композицию"
                        onClick={e => {
                          e.stopPropagation();
                          onCompose(m.id);
                        }}
                      >
                        <Layers size={12} />
                      </button>
                      <button
                        className="iconbtn"
                        style={{ width: 24, height: 24 }}
                        title="Удалить клип"
                        onClick={e => {
                          e.stopPropagation();
                          if (editingId === m.id) setEditingId(null);
                          s.removeMoment(m.id);
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  );
                })}
                {!s.moments.length ? (
                  <div className="sec-sub">
                    Пока нет клипов. Поставьте [I] и [O] на таймлайне и нажмите «Добавить клип» — он
                    сразу появится здесь и в пачке.
                  </div>
                ) : null}
              </div>
            </div>

            <div className="insp-foot">
              <button
                className="btn-accent btn-wide"
                disabled={s.selected.size === 0}
                onClick={onExport}
              >
                Перейти к экспорту · {s.selected.size}{' '}
                {plural(s.selected.size, 'клип', 'клипа', 'клипов')}
              </button>
            </div>
          </div>
        </div>
      </aside>
    </>
  );
}
