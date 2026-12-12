/**
 * The swirl while the agents look over the day: the day's body signals (heart
 * rate and skin conductance, relative to the person's usual) drawn across the
 * waking hours as overlapping waves that pulse slowly, with the day's moments
 * circling over them. The agents' current step shows in the middle.
 */
import { useEffect, useMemo, useRef } from 'react';
import type { DaySignals, Episode } from '../../core/types';
import { toMinutes } from '../../core/types';
import { Icon } from '../parts';

const W = 1000;
const H = 460;
const FROM = 7 * 60;
const TO = 23 * 60;
const PTS = 96;

/** z-scores vs the person's baseline over waking hours, smoothed ±12 min; null where there's no data. */
function series(sig: DaySignals | undefined, key: 'hr' | 'sc'): Array<number | null> {
  if (!sig || !sig[key].length) return [];
  const base = sig.baseline[key];
  if (!(base.sd > 0)) return [];
  return Array.from({ length: PTS }, (_, i) => {
    const m = FROM + ((TO - FROM) * i) / (PTS - 1);
    let sum = 0;
    let n = 0;
    for (let k = -12; k <= 12; k++) {
      const v = sig[key][Math.round((m + k - sig.startMinute) / sig.stepMinutes)];
      if (Number.isFinite(v)) {
        sum += (v - base.mean) / base.sd;
        n++;
      }
    }
    return n >= 5 ? sum / n : null;
  });
}

/** Smooth wave through the points, broken at gaps (gaps stay gaps): a line, and the same shape closed down to the usual level for a soft fill. */
function wave(vals: Array<number | null>, y0: number, amp: number): { line: string; area: string } {
  const segs: Array<Array<[number, number]>> = [];
  let cur: Array<[number, number]> | null = null;
  vals.forEach((v, i) => {
    if (v === null) {
      cur = null;
      return;
    }
    if (!cur) segs.push((cur = []));
    cur.push([(i * W) / (PTS - 1), y0 - Math.max(-2.5, Math.min(3.5, v)) * amp]);
  });
  let line = '';
  let area = '';
  for (const pts of segs) {
    if (pts.length < 2) continue;
    // Catmull-Rom → cubic Bézier
    let d = `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i - 1] ?? pts[i];
      const p1 = pts[i];
      const p2 = pts[i + 1];
      const p3 = pts[i + 2] ?? p2;
      d += ` C${(p1[0] + (p2[0] - p0[0]) / 6).toFixed(1)},${(p1[1] + (p2[1] - p0[1]) / 6).toFixed(1)} ${(p2[0] - (p3[0] - p1[0]) / 6).toFixed(1)},${(p2[1] - (p3[1] - p1[1]) / 6).toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`;
    }
    line += d + ' ';
    area += `${d} L${pts.at(-1)![0].toFixed(1)},${y0} L${pts[0][0].toFixed(1)},${y0} Z `;
  }
  return { line, area };
}

/** Overlapping copies of each signal, each pulsing at its own pace. */
const LAYERS = [
  { amp: 1, dur: 4.6, delay: 0, fill: 0.1, stroke: 1 },
  { amp: 0.72, dur: 6.2, delay: -2.1, fill: 0.08, stroke: 0.45 },
  { amp: 1.3, dur: 7.4, delay: -4.3, fill: 0.05, stroke: 0.3 },
];
const BASE = H * 0.62;

const hourX = (h: number) => ((h * 60 - FROM) / (TO - FROM)) * 100;

export function DaySwirl({ episodes, signals, notes }: { episodes: Episode[]; signals?: DaySignals; notes: string[] }) {
  const hr = useMemo(() => series(signals, 'hr'), [signals]);
  const sc = useMemo(() => series(signals, 'sc'), [signals]);
  const synthetic = useMemo(() => (hr.length ? [] : Array.from({ length: PTS }, (_, i) => 0.8 * Math.sin(i / 9) + 0.4 * Math.sin(i / 3.7))), [hr.length]);
  // Pilot: the moments are scenes of a film, so it speaks of the film (and film time), not of a day.
  const isFilm = episodes.some((e) => e.film);
  const moments = useMemo(
    () => [...episodes].filter((e) => !(e.film && e.level === 'container')).sort((a, b) => toMinutes(a.start) - toMinutes(b.start)),
    [episodes],
  );

  // Moments on slow elliptical orbits; nearer ones (lower on screen) larger and clearer.
  const stage = useRef<HTMLDivElement>(null);
  const cards = useRef<Array<HTMLDivElement | null>>([]);
  useEffect(() => {
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const n = moments.length;
    const orbit = moments.map((_, i) => ({ a0: (i / Math.max(1, n)) * Math.PI * 2, ring: i % 3, speed: 0.07 + (i % 3) * 0.025 }));
    let raf = 0;
    const t0 = performance.now();
    const frame = (now: number) => {
      const el = stage.current;
      if (!el) return;
      const { width, height } = el.getBoundingClientRect();
      const t = reduce ? 0 : (now - t0) / 1000;
      orbit.forEach((o, i) => {
        const card = cards.current[i];
        if (!card) return;
        const a = o.a0 + t * o.speed * (o.ring === 1 ? -1 : 1);
        const rx = width * (0.24 + o.ring * 0.075);
        const ry = height * (0.2 + o.ring * 0.06);
        const depth = (Math.sin(a) + 1) / 2; // 0 back … 1 front
        card.style.transform = `translate(-50%, -50%) translate(${width / 2 + rx * Math.cos(a)}px, ${height / 2 + ry * Math.sin(a)}px) scale(${0.82 + 0.22 * depth})`;
        card.style.opacity = String(0.45 + 0.55 * depth);
        card.style.zIndex = String(Math.round(depth * 10));
      });
      if (!reduce) raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [moments]);

  return (
    <section className="step swirl-step" aria-live="polite">
      <div className="ds" ref={stage}>
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden>
          {/* the moments' times as faint bands along the day */}
          {moments.map((e) => {
            const x0 = ((toMinutes(e.start) - FROM) / (TO - FROM)) * W;
            const x1 = ((toMinutes(e.end) - FROM) / (TO - FROM)) * W;
            return <rect key={e.id} className={`ds-band kind-${e.kind}`} x={x0} y={0} width={Math.max(2, x1 - x0)} height={H} />;
          })}
          <line className="ds-usual" x1={0} x2={W} y1={BASE} y2={BASE} />
          {[
            { key: 'sc', vals: sc, amp: 34 },
            { key: 'hr', vals: hr, amp: 46 },
            { key: 'ghost', vals: synthetic, amp: 40 },
          ].filter((g) => g.vals.length).map((g) =>
            LAYERS.map((l, i) => {
              const w = wave(g.vals, BASE, g.amp * l.amp);
              return (
                <g key={`${g.key}${i}`} className={`ds-wave ds-${g.key}`} style={{ animationDuration: `${l.dur}s`, animationDelay: `${l.delay}s` }}>
                  <path className="ds-fill" d={w.area} style={{ fillOpacity: l.fill }} />
                  <path className="ds-line" d={w.line} style={{ strokeOpacity: l.stroke }} />
                </g>
              );
            }),
          )}
        </svg>
        {!isFilm && <div className="ds-hours" aria-hidden>
          {[8, 12, 16, 20].map((h) => (
            <span key={h} style={{ left: `${hourX(h)}%` }}>{h <= 12 ? `${h}${h === 12 ? 'pm' : 'am'}` : `${h - 12}pm`}</span>
          ))}
        </div>}
        <div className="ds-legend" aria-hidden>
          {hr.length > 0 && <span className="hr">heart rate</span>}
          {sc.length > 0 && <span className="sc">skin</span>}
          <span className="usual">your usual</span>
        </div>
        {moments.map((e, i) => (
          <div key={e.id} ref={(el) => { cards.current[i] = el; }} className={`ds-card kind-${e.kind}`}>
            <span className="ds-icon">{(Icon[e.kind as keyof typeof Icon] ?? Icon.recalled)(13)}</span>
            <span className="ds-time">{e.filmPosition ? `${Math.floor(e.filmPosition.start_s / 60)}m` : e.start}</span>
            <span className="ds-title">{e.title.split(' · ')[0]}</span>
          </div>
        ))}
        <div className="ds-center">
          <p className="swirl-now" key={notes.length}>{notes.at(-1) ?? (isFilm ? 'Going back through the film' : 'Looking over your day')}</p>
        </div>
      </div>
      <p className="lede center">{isFilm ? 'Finding a moment of the film worth a second look, for you.' : 'Finding a moment worth a second look, for you.'}</p>
    </section>
  );
}
