import { useEffect, useMemo, useRef, useState } from 'react';
import { Clapperboard, Plus, Check, RefreshCw, Play, Pause, Scissors, Layers } from 'lucide-react';

import { CompositionPlayer, type CompositionPlayerHandle } from '@/components/CompositionPlayer';
import { useSession } from '@/state';
import { fmtClock, plural, resampleWaveform } from '@/lib/format';
import { useMomentFrame } from './useMomentFrame';
import type { Moment } from '@/types';
import { cn } from '@/lib/utils';

type FilterId = 'all' | 'hot' | 'speech' | 'short' | 'manual';

export function MomentsStage({
  onCompose,
  onEditor,
}: {
  onCompose: (id: number) => void;
  onEditor: () => void;
}) {
  const s = useSession();
  const total = s.source?.info.duration ?? 0;
  const [filter, setFilter] = useState<FilterId>('all');

  const filtered = useMemo(() => {
    return s.moments.filter(m => {
      if (filter === 'hot') return m.score >= 7;
      if (filter === 'speech') return m.speechRatio >= 0.6;
      if (filter === 'short') return m.duration <= 35;
      if (filter === 'manual') return m.basis === 'manual';
      return true;
    });
  }, [s.moments, filter]);

  const bars = useMemo(() => resampleWaveform(s.waveform, 160), [s.waveform]);

  const focus = s.moments.find(m => m.id === s.focusId) ?? filtered[0] ?? s.moments[0] ?? null;

  return (
    <>
      <div className="stagebar">
        <div className="pill">
          <b>{filtered.length}</b> {plural(filtered.length, 'момент', 'момента', 'моментов')} ·{' '}
          {fmtClock(total)}
        </div>
        <div className="chips" style={{ marginLeft: 6 }}>
          {(
            [
              { id: 'all', label: 'Все' },
              { id: 'hot', label: '7+ баллов' },
              { id: 'speech', label: 'С речью' },
              { id: 'short', label: 'До 35 с' },
              { id: 'manual', label: `Ручные (${s.manualCount})` },
            ] as { id: FilterId; label: string }[]
          ).map(chip => (
            <button
              key={chip.id}
              className={cn('chip', filter === chip.id && 'on')}
              onClick={() => setFilter(chip.id)}
            >
              {chip.label}
            </button>
          ))}
        </div>
        <div className="sb-right">
          {s.analysis.status === 'running' ? (
            <span className="sec-note">
              {s.analysis.message || 'анализ…'} {Math.round(s.analysis.percent)}%
            </span>
          ) : (
            <span className="sec-note">
              найдено {s.found} · показано {s.returned}
            </span>
          )}
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <select
              value={s.count}
              aria-label="Количество клипов"
              onChange={e => s.setCount(Number(e.target.value))}
              style={{
                height: 26,
                borderRadius: 6,
                border: '1px solid #2A303B',
                background: '#141821',
                color: 'var(--v2-text)',
                padding: '0 6px',
                fontSize: 10.5,
              }}
            >
              {[5, 10, 20, 30, 50, 100].map(n => (
                <option key={n} value={n}>
                  {n} клип.
                </option>
              ))}
              {![0, 5, 10, 20, 30, 50, 100].includes(s.count) ? (
                <option value={s.count}>{s.count} клип.</option>
              ) : null}
              <option value={0}>Все (до 500)</option>
            </select>
            <input
              type="number"
              min={1}
              max={500}
              key={s.count}
              defaultValue={s.count === 0 ? '' : s.count}
              placeholder="Своё"
              title="Введите своё количество клипов (1–500) и нажмите Enter"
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
                width: 52,
                height: 26,
                padding: '0 6px',
                borderRadius: 6,
                border: '1px solid #2A303B',
                background: '#101319',
                color: 'var(--v2-text)',
                fontSize: 10.5,
              }}
            />
          </div>
          <button className="btn sm" onClick={onEditor} disabled={!s.source}>
            <Scissors size={13} />
            + Свой фрагмент
          </button>
          <button
            className="btn sm"
            onClick={() => void s.runAnalysis()}
            disabled={!s.source || s.analysis.status === 'running'}
          >
            <RefreshCw size={13} />
            {s.source ? 'Пересчитать' : 'Нужен источник'}
          </button>
        </div>
      </div>

      {filtered.length ? (
        <div className="mbody" style={{ overflowY: 'auto' }}>
          {filtered.map((m, i) => (
            <MomentCard
              key={m.id}
              m={m}
              i={i}
              path={s.source?.path ?? null}
              active={focus?.id === m.id}
              chosen={s.selected.has(m.id)}
              basis={m.basis || s.basis}
              onFocus={() => s.focus(m.id)}
              onDoubleClick={() => {
                s.focus(m.id);
                onCompose(m.id);
              }}
              onToggle={() => s.toggle(m.id)}
            />
          ))}
        </div>
      ) : (
        <div
          style={{
            flex: 1,
            display: 'grid',
            placeItems: 'center',
            color: 'var(--v2-text3)',
            fontSize: 12,
          }}
        >
          <div style={{ textAlign: 'center', display: 'grid', gap: 10 }}>
            <Clapperboard size={26} style={{ margin: '0 auto', opacity: 0.5 }} />
            {s.moments.length
              ? 'По этому фильтру нет моментов — переключите на «Все»'
              : s.source
                ? 'Моменты ещё не искали — нажмите «Пересчитать» или вырежьте свой в редакторе'
                : 'Сначала выберите источник на первом шаге'}
          </div>
        </div>
      )}

      <div className="smap">
        <div className="smap-h">
          <span>
            <b>Карта исходника</b> · {fmtClock(total)} · {s.moments.length}{' '}
            {plural(s.moments.length, 'момент', 'момента', 'моментов')}
            {s.waveform.length > 0 ? ' · реальная волна звука' : ''}
          </span>
          <span>клик — предпросмотр · двойной клик — композиция</span>
        </div>
        <div className="map">
          <div className="wave">
            {bars.map((h, i) => (
              <i key={i} style={{ height: `${h}%` }} />
            ))}
          </div>
          {s.moments.map(m => {
            const left = total ? (m.start / total) * 100 : 0;
            const width = total ? Math.max(0.8, (m.duration / total) * 100) : 1;
            return (
              <button
                key={m.id}
                className={cn('mrange', focus?.id === m.id && 'on')}
                style={{ left: `${left}%`, width: `${width}%` }}
                onClick={() => s.focus(m.id)}
                onDoubleClick={() => {
                  s.focus(m.id);
                  onCompose(m.id);
                }}
                title={`${fmtClock(m.start)} – ${fmtClock(m.end)} (${m.score.toFixed(1)})`}
              >
                {m.basis === 'manual' ? '★' : m.score >= 8 ? m.score.toFixed(1) : ''}
              </button>
            );
          })}
          {focus && total ? (
            <div className="mline" style={{ left: `${(focus.start / total) * 100}%` }} />
          ) : null}
        </div>
        <div className="map-ruler">
          {[0, 1, 2, 3, 4, 5, 6].map(i => (
            <span key={i} style={{ position: 'absolute', left: `${(i / 6) * 100}%` }}>
              {fmtClock((total * i) / 6)}
            </span>
          ))}
        </div>
      </div>
    </>
  );
}

export function MomentsInspector({
  active,
  onCompose,
  onEditor,
  onExport,
}: {
  active: boolean;
  onCompose: (id: number) => void;
  onEditor: (id: number) => void;
  onExport: () => void;
}) {
  const s = useSession();
  const index = s.moments.findIndex(m => m.id === (s.focusId ?? s.moments[0]?.id));
  const m = index >= 0 ? s.moments[index] : null;
  const playerRef = useRef<CompositionPlayerHandle | null>(null);
  const [playing, setPlaying] = useState(false);
  const [playTime, setPlayTime] = useState(0);

  useEffect(() => {
    setPlayTime(m?.start ?? 0);
  }, [m?.id, m?.start]);

  if (!m) {
    return (
      <div className="panels">
        <div className="panel" style={{ display: 'flex' }}>
          <div className="sec">
            <div className="sec-t">Момент не выбран</div>
            <div className="sec-sub" style={{ marginTop: 6 }}>
              После анализа здесь появятся живой предпросмотр, оценка, причины и границы.
            </div>
          </div>
        </div>
      </div>
    );
  }

  const clipElapsed = Math.max(0, Math.min(m.duration, playTime - m.start));
  const progressPct = m.duration > 0 ? Math.min(100, (clipElapsed / m.duration) * 100) : 0;

  const bars = [
    { label: 'Оценка', value: m.score, top: true },
    { label: 'Плотность речи', value: m.speechRatio * 10, top: false },
    {
      label: 'Энергия',
      value: Math.min(10, Math.max(0, ((m.loudness ?? -25) + 45) / 4)),
      top: false,
    },
  ];

  const activeCue = s.cues.find(c => playTime >= c.start && playTime <= c.end);

  return (
    <div className="panels">
      <div className="panel" style={{ display: 'flex', overflowY: 'auto' }}>
        <div className="ph">
          <div className="ph-top">
            <span className="eyebrow">
              {m.basis === 'manual'
                ? 'Ручной клип'
                : `Момент ${String(index + 1).padStart(2, '0')}`}{' '}
              · из {s.moments.length}
            </span>
            <span className="score-big">
              {m.score.toFixed(1)}
              <small>/ 10</small>
            </span>
          </div>
          <div className="insp-title">
            Отрезок {fmtClock(m.start)} — {fmtClock(m.end)}
          </div>
          <div className="insp-meta">
            {fmtClock(m.duration)} · {Math.round(m.speechRatio * 100)}% речи · {m.basis || s.basis}
          </div>
        </div>

        {/* Живой предпросмотр выбранного момента */}
        {s.source ? (
          <div className="sec" style={{ paddingBottom: 12 }}>
            <div className="sec-h" style={{ marginBottom: 8 }}>
              <div className="sec-t">Предпросмотр</div>
              <span className="sec-note">
                {fmtClock(clipElapsed)} / {fmtClock(m.duration)}
              </span>
            </div>
            <div
              style={{
                position: 'relative',
                aspectRatio: '16 / 9',
                borderRadius: 9,
                overflow: 'hidden',
                border: '1px solid #2E3644',
                background: '#05060A',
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
                start={m.start}
                end={m.end}
                active={active}
                onTime={setPlayTime}
                onPlayingChange={setPlaying}
                className="absolute inset-0"
              />
              {activeCue ? (
                <div
                  style={{
                    position: 'absolute',
                    left: 10,
                    right: 10,
                    bottom: 28,
                    textAlign: 'center',
                    fontSize: 11,
                    fontWeight: 700,
                    color: '#fff',
                    textShadow: '0 1px 6px rgba(0,0,0,.95)',
                    pointerEvents: 'none',
                  }}
                >
                  {activeCue.text}
                </div>
              ) : null}
              <button
                type="button"
                className="play"
                aria-label={playing ? 'Пауза' : 'Смотреть'}
                onClick={e => {
                  e.stopPropagation();
                  playerRef.current?.togglePlay();
                }}
                style={{
                  position: 'absolute',
                  left: '50%',
                  top: '50%',
                  transform: 'translate(-50%, -50%)',
                  opacity: playing ? 0.25 : 0.92,
                  transition: 'opacity .15s',
                }}
              >
                {playing ? <Pause size={13} /> : <Play size={13} />}
              </button>
              <div
                style={{
                  position: 'absolute',
                  left: 0,
                  right: 0,
                  bottom: 0,
                  height: 6,
                  background: 'rgba(255,255,255,.18)',
                  cursor: 'ew-resize',
                }}
                onClick={e => {
                  e.stopPropagation();
                  const rect = e.currentTarget.getBoundingClientRect();
                  const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                  playerRef.current?.seek(m.start + ratio * m.duration);
                }}
              >
                <div
                  style={{
                    width: `${progressPct}%`,
                    height: '100%',
                    background: 'var(--v2-accent)',
                  }}
                />
              </div>
            </div>
          </div>
        ) : null}

        <div className="sec">
          <div className="sec-h">
            <div className="sec-t">Почему выбран</div>
            <span className="sec-note">{m.basis === 'manual' ? 'вручную' : 'оценка'}</span>
          </div>
          <div className="bars">
            {bars.map(b => (
              <div key={b.label} className={cn('bar-row', b.top && 'top')}>
                <span className="bn">{b.label}</span>
                <span className="bar">
                  <i style={{ width: `${Math.min(100, Math.max(4, b.value * 10))}%` }} />
                </span>
                <b>{b.value.toFixed(1)}</b>
              </div>
            ))}
          </div>
          {m.reason ? (
            <div className="sec-sub" style={{ marginTop: 8, color: 'var(--v2-text2)' }}>
              {m.reason}
            </div>
          ) : null}
        </div>

        <div className="sec">
          <div className="sec-h">
            <div className="sec-t">Границы</div>
            <span className="sec-note">длина {fmtClock(m.duration)}</span>
          </div>
          <div className="bounds">
            <div className="bound">
              <div className="bl">Начало</div>
              <div className="bf">{fmtClock(m.start)}</div>
            </div>
            <div className="bound">
              <div className="bl">Конец</div>
              <div className="bf">{fmtClock(m.end)}</div>
            </div>
          </div>
          <div className="nudges" style={{ flexWrap: 'wrap' }}>
            <button
              className="nudge"
              onClick={() => s.editBounds(m.id, Math.max(0, m.start - 1), m.end)}
            >
              Нач −1с
            </button>
            <button className="nudge" onClick={() => s.editBounds(m.id, m.start + 1, m.end)}>
              Нач +1с
            </button>
            <button className="nudge" onClick={() => s.editBounds(m.id, m.start, m.end - 1)}>
              Кон −1с
            </button>
            <button className="nudge" onClick={() => s.editBounds(m.id, m.start, m.end + 1)}>
              Кон +1с
            </button>
            <button
              className="nudge"
              onClick={() => s.editBounds(m.id, Math.max(0, m.start - 0.2), m.end)}
            >
              Нач −0.2с
            </button>
            <button className="nudge" onClick={() => s.editBounds(m.id, m.start + 0.2, m.end)}>
              Нач +0.2с
            </button>
            <button className="nudge" onClick={() => s.editBounds(m.id, m.start, m.end - 0.2)}>
              Кон −0.2с
            </button>
            <button className="nudge" onClick={() => s.editBounds(m.id, m.start, m.end + 0.2)}>
              Кон +0.2с
            </button>
          </div>
        </div>

        <div className="sec">
          <div className="sec-h">
            <div className="sec-t">Заголовок-хук клипа</div>
            <div
              className="switch-row"
              style={{ cursor: 'pointer', fontSize: 10.5 }}
              onClick={() => s.patchHookConfig({ enabled: !s.hookConfig.enabled })}
              title="Показывать плашку-хук в первые секунды ролика"
            >
              <span className={cn('sw', s.hookConfig.enabled && 'on')} />В кадре
            </div>
          </div>
          <input
            type="text"
            value={m.hook ?? ''}
            placeholder="Например: Вот почему 90% сливают бюджет…"
            onChange={e => s.updateMomentHook(m.id, e.target.value)}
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
        </div>

        <div className="insp-foot">
          <div className="row" style={{ display: 'flex', gap: 6, marginBottom: 6 }}>
            <button className="btn btn-wide" onClick={() => onEditor(m.id)}>
              <Scissors size={13} />
              Редактор
            </button>
            <button className="btn btn-wide" onClick={() => onCompose(m.id)}>
              <Layers size={13} />
              Композиция
            </button>
          </div>
          <div className="row" style={{ display: 'flex', gap: 6 }}>
            <button className="btn-accent btn-wide" onClick={() => s.toggle(m.id)}>
              {s.selected.has(m.id) ? 'Убрать из пачки' : 'В пачку'}
            </button>
            <button className="btn btn-wide" onClick={onExport}>
              Экспорт
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function MomentCard({
  m,
  i,
  path,
  active,
  chosen,
  basis,
  onFocus,
  onDoubleClick,
  onToggle,
}: {
  m: Moment;
  i: number;
  path: string | null;
  active: boolean;
  chosen: boolean;
  basis: string;
  onFocus: () => void;
  onDoubleClick: () => void;
  onToggle: () => void;
}) {
  const frame = useMomentFrame(path, m.start + Math.min(1.5, m.duration / 3));
  return (
    <div className={cn('mcard', active && 'on')} onClick={onFocus} onDoubleClick={onDoubleClick}>
      <div
        className="mthumb"
        style={
          frame
            ? {
                backgroundImage: `url(${frame})`,
                backgroundSize: 'cover',
                backgroundPosition: '50% 35%',
              }
            : { background: `linear-gradient(150deg, hsl(${(i * 37) % 360} 18% 26%), #12151B)` }
        }
      >
        <span className={cn('sc', m.score >= 8 && 'hot')}>
          {basis === 'manual' ? 'РУЧН' : m.score.toFixed(1)}
        </span>
        <span className="du">{fmtClock(m.duration)}</span>
      </div>
      <div className="mtxt">
        <div className="mtitle">
          {m.hook
            ? m.hook
            : `${basis === 'manual' ? 'Ручной' : 'Момент'} ${String(i + 1).padStart(2, '0')} · ${fmtClock(m.start)}`}
        </div>
        <div className="mmeta">
          {basis === 'manual' ? (
            <span className="mtag g">свободный</span>
          ) : basis === 'speech' ? (
            <span className="mtag g">речь + хук</span>
          ) : basis === 'audio' ? (
            <span className="mtag">звук</span>
          ) : (
            <span className="mtag">движение</span>
          )}
          <span className="mtag">{Math.round(m.speechRatio * 100)}%</span>
          <span>{fmtClock(m.start)}</span>
        </div>
        <div className="mmeta" style={{ color: chosen ? '#7BE3AE' : 'var(--v2-text3)' }}>
          {chosen ? 'в пачке' : 'не в пачке'}
        </div>
      </div>
      <span
        className={cn('madd', chosen && 'in')}
        onClick={e => {
          e.stopPropagation();
          onToggle();
        }}
      >
        {chosen ? <Check size={13} /> : <Plus size={13} />}
      </span>
    </div>
  );
}
