/**
 * The sketch pad and the sketch-vs-body chart (flow v3). One frame for both:
 * x = time across the episode window, y = intensity (bottom calm, top very
 * intense). Rendered at the measured pixel width so text stays readable on a phone.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { Orchestrator } from '../../core/orchestrator';
import { gapRuns, levelWord, N_POINTS, type Curve, type Divergence } from '../../core/sketch';
import type { Episode } from '../../core/types';
import { durationMinutes, fromMinutes, toMinutes } from '../../core/types';

const M = { left: 58, right: 14, top: 14, bottom: 30 };

function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    setW(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

interface Geo {
  W: number;
  H: number;
  x: (i: number) => number;
  y: (v: number) => number;
  /** client x → point index */
  index: (px: number) => number;
}

function geo(W: number, H: number): Geo {
  const iw = Math.max(1, W - M.left - M.right);
  const ih = H - M.top - M.bottom;
  return {
    W,
    H,
    x: (i) => M.left + (i / (N_POINTS - 1)) * iw,
    y: (v) => M.top + (1 - v) * ih,
    index: (px) => Math.max(0, Math.min(N_POINTS - 1, Math.round(((px - M.left) / iw) * (N_POINTS - 1)))),
  };
}

/** Smooth path through points (Catmull-Rom → cubic Bézier). */
function smoothPath(pts: Array<[number, number]>): string {
  if (!pts.length) return '';
  if (pts.length === 1) return `M${pts[0][0]},${pts[0][1]}`;
  let d = `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    const c1 = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6];
    const c2 = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6];
    d += ` C${c1[0].toFixed(1)},${c1[1].toFixed(1)} ${c2[0].toFixed(1)},${c2[1].toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`;
  }
  return d;
}

const curvePath = (g: Geo, c: Curve) => smoothPath(c.map(([, v], i) => [g.x(i), g.y(v)]));

/** Drawn bins may have gaps: one path per run of drawn points. */
function binsPath(g: Geo, bins: Array<number | null>): string {
  const parts: string[] = [];
  let run: Array<[number, number]> = [];
  bins.forEach((v, i) => {
    if (v === null) {
      if (run.length) parts.push(smoothPath(run));
      run = [];
    } else run.push([g.x(i), g.y(v)]);
  });
  if (run.length) parts.push(smoothPath(run));
  return parts.join(' ');
}

/** Film time as m:ss (or h:mm:ss). */
function filmClock(s: number): string {
  const t = Math.max(0, Math.round(s));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const ss = String(t % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** Ticks in film time (where the person was in the film), which is how a film is remembered, not the clock. */
function filmTicks(fp: { start_s: number; end_s: number }): Array<{ i: number; label: string }> {
  const dur = Math.max(1, fp.end_s - fp.start_s);
  const step = dur <= 600 ? 120 : dur <= 1800 ? 300 : 600;
  const ticks = [{ i: 0, label: `${filmClock(fp.start_s)} into the film` }];
  for (let s = Math.ceil((fp.start_s + 1) / step) * step; s < fp.end_s; s += step) {
    const f = (s - fp.start_s) / dur;
    if (f > 0.25 && f < 0.75) ticks.push({ i: f * (N_POINTS - 1), label: filmClock(s) });
  }
  ticks.push({ i: N_POINTS - 1, label: filmClock(fp.end_s) });
  return ticks;
}

function timeTicks(ep: Pick<Episode, 'start' | 'end' | 'filmPosition'>): Array<{ i: number; label: string }> {
  if (ep.filmPosition) return filmTicks(ep.filmPosition);
  const a = toMinutes(ep.start);
  const dur = durationMinutes(ep);
  const step = dur <= 40 ? 10 : dur <= 90 ? 15 : 30;
  const ticks = [{ i: 0, label: ep.start }];
  for (let m = Math.ceil((a + 1) / step) * step; m < a + dur; m += step) {
    const f = (m - a) / dur;
    if (f > 0.1 && f < 0.9) ticks.push({ i: f * (N_POINTS - 1), label: fromMinutes(m) });
  }
  ticks.push({ i: N_POINTS - 1, label: ep.end });
  return ticks;
}

function Frame({ g, ep }: { g: Geo; ep: Pick<Episode, 'start' | 'end' | 'filmPosition'> }) {
  const ticks = timeTicks(ep);
  return (
    <g className="frame" aria-hidden>
      {[0, 0.5, 1].map((v) => (
        <line key={v} x1={M.left} x2={g.W - M.right} y1={g.y(v)} y2={g.y(v)} className={v === 0 ? 'axis' : 'grid'} />
      ))}
      <text x={M.left - 8} y={g.y(1) + 4} className="ylab" textAnchor="end">very</text>
      <text x={M.left - 8} y={g.y(1) + 16} className="ylab" textAnchor="end">intense</text>
      <text x={M.left - 8} y={g.y(0)} className="ylab" textAnchor="end">calm</text>
      {ticks.map((t, k) => (
        <g key={t.label}>
          <line x1={g.x(t.i)} x2={g.x(t.i)} y1={g.y(0)} y2={g.y(0) + 4} className="axis" />
          <text x={g.x(t.i)} y={g.H - 8} className="xlab" textAnchor={k === 0 ? 'start' : k === ticks.length - 1 ? 'end' : 'middle'}>
            {t.label}
          </text>
        </g>
      ))}
    </g>
  );
}

/** Shading between the sketch and the body where they differ: warm = drawn more intense, cool = drawn calmer. */
function Shading({ g, sketch, body, largest, className }: { g: Geo; sketch: Curve; body: Curve; largest?: Divergence['largest_divergence']; className?: string }) {
  const gap = sketch.map(([, v], i) => v - body[i][1]);
  return (
    <g className={className}>
      {gapRuns(gap).map((r) => {
        const from = r.from === r.to ? Math.max(0, r.from - 1) : r.from;
        const to = r.from === r.to ? Math.min(N_POINTS - 1, r.to + 1) : r.to;
        const top = sketch.slice(from, to + 1).map(([, v], k) => [g.x(from + k), g.y(v)] as [number, number]);
        const bot = body.slice(from, to + 1).map(([, v], k) => [g.x(from + k), g.y(v)] as [number, number]).reverse();
        const isLargest = largest && sketch[r.from][0] <= largest.end_sec && sketch[r.to][0] >= largest.start_sec;
        return (
          <polygon
            key={r.from}
            points={[...top, ...bot].map((p) => p.join(',')).join(' ')}
            className={`shade shade-${r.sign} ${isLargest ? 'largest' : ''}`}
          />
        );
      })}
    </g>
  );
}

export interface Series {
  key: string;
  curve: Curve;
  /** sketch | body | first (faded first sketch) */
  kind: 'sketch' | 'body' | 'first';
  label: string;
  animate?: boolean;
}

export function Legend({ series, usual, shade }: { series: Series[]; usual?: boolean; shade?: Array<'above' | 'below'> }) {
  return (
    <div className="curve-legend">
      {series.map((s) => (
        <span key={s.key}><i className={`sw sw-${s.kind}`} /> {s.label}</span>
      ))}
      {usual && <span><i className="sw sw-usual" /> Your usual</span>}
      {shade?.includes('above') && <span><i className="sw sw-above" /> Remembered as more intense</span>}
      {shade?.includes('below') && <span><i className="sw sw-below" /> Remembered as calmer</span>}
    </div>
  );
}

/** Which shading kinds appear, for the legend. */
export function shadeKinds(sketch: Curve, body: Curve): Array<'above' | 'below'> {
  const runs = gapRuns(sketch.map(([, v], i) => v - body[i][1]));
  return (['above', 'below'] as const).filter((k) => runs.some((r) => r.sign === k));
}

export function CurveChart(props: {
  ep: Pick<Episode, 'start' | 'end' | 'filmPosition'>;
  series: Series[];
  height?: number;
  usual?: number | null;
  /** shade between these two series keys */
  shade?: { sketch: Curve; body: Curve; largest?: Divergence['largest_divergence'] };
  /** the body line draws in over the sketch */
  reveal?: boolean;
  hover?: boolean;
  /** where the moment's clip is (0..1 across the chart), drawn as a playhead */
  playhead?: number | null;
  /** clicking the chart plays the clip from that point (0..1) */
  onSeek?: (f: number) => void;
  label: string;
  children?: ReactNode;
}) {
  const [ref, W] = useWidth();
  const H = props.height ?? 240;
  const fp = props.ep.filmPosition;
  const when = (i: number) =>
    fp ? filmClock(fp.start_s + (i / (N_POINTS - 1)) * (fp.end_s - fp.start_s)) : fromMinutes(a + Math.round((i / (N_POINTS - 1)) * dur));
  const g = geo(W, H);
  const [hi, setHi] = useState<number | null>(null);
  const tip = hi !== null && W > 0;
  const a = toMinutes(props.ep.start);
  const dur = durationMinutes(props.ep);
  return (
    <div className="curve-chart" ref={ref} style={{ height: H }}>
      {W > 0 && (
        <svg width={W} height={H} role="img" aria-label={props.label}>
          <Frame g={g} ep={props.ep} />
          {props.shade && <Shading g={g} {...props.shade} className={props.reveal ? 'fade-late' : ''} />}
          {props.usual != null && <line x1={M.left} x2={W - M.right} y1={g.y(props.usual)} y2={g.y(props.usual)} className="usual" />}
          {props.series.map((s) => (
            <path key={s.key} d={curvePath(g, s.curve)} className={`line line-${s.kind} ${s.animate ? 'draw-in' : ''}`} pathLength={s.animate ? 1 : undefined} />
          ))}
          {props.playhead != null && (
            <g className="playhead" aria-hidden>
              <line x1={g.x(props.playhead * (N_POINTS - 1))} x2={g.x(props.playhead * (N_POINTS - 1))} y1={M.top} y2={g.y(0)} />
              <circle cx={g.x(props.playhead * (N_POINTS - 1))} cy={g.y(0)} r={4.5} />
            </g>
          )}
          {tip && (
            <g className="hover" aria-hidden>
              <line x1={g.x(hi)} x2={g.x(hi)} y1={M.top} y2={g.y(0)} />
              {props.series.map((s) => <circle key={s.key} cx={g.x(hi)} cy={g.y(s.curve[hi][1])} r={4} className={`dot-${s.kind}`} />)}
            </g>
          )}
          {(props.hover || props.onSeek) && (
            <rect
              x={M.left}
              y={0}
              width={Math.max(0, W - M.left - M.right)}
              height={H}
              fill="transparent"
              style={props.onSeek ? { cursor: 'pointer' } : undefined}
              onClick={props.onSeek ? (e) => props.onSeek!(g.index(e.clientX - e.currentTarget.ownerSVGElement!.getBoundingClientRect().left) / (N_POINTS - 1)) : undefined}
              onPointerMove={(e) => setHi(g.index(e.clientX - (e.currentTarget.ownerSVGElement!.getBoundingClientRect().left)))}
              onPointerLeave={() => setHi(null)}
            />
          )}
        </svg>
      )}
      {tip && (
        <div className="curve-tip" style={{ left: Math.min(Math.max(g.x(hi), 70), W - 70) }}>
          <strong>{when(hi)}</strong>
          {props.series.map((s) => (
            <span key={s.key}><i className={`sw sw-${s.kind}`} /> {s.label}: {levelWord(s.curve[hi][1])}</span>
          ))}
          {props.onSeek && <span className="muted">Click to watch from here</span>}
        </div>
      )}
      {props.children}
    </div>
  );
}

/**
 * Draw one line by dragging (mouse, pen or finger). Drawing over a part of the
 * line replaces that part, so redrawing is just drawing again.
 */
export function SketchPad(props: {
  ep: Pick<Episode, 'start' | 'end' | 'filmPosition'>;
  bins: Array<number | null>;
  onBins: (b: Array<number | null>) => void;
  /** called when a stroke ends */
  onStroke: () => void;
  background?: Series[];
  usual?: number | null;
  height?: number;
}) {
  const [ref, W] = useWidth();
  const H = props.height ?? 260;
  const g = geo(W, H);
  const last = useRef<{ i: number; v: number } | null>(null);
  const bins = useRef(props.bins);
  useEffect(() => {
    bins.current = props.bins;
  }, [props.bins]);

  const point = (e: React.PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const i = g.index(e.clientX - r.left);
    const v = Math.max(0, Math.min(1, 1 - (e.clientY - r.top - M.top) / (H - M.top - M.bottom)));
    return { i, v };
  };
  const paint = (p: { i: number; v: number }) => {
    const next = [...bins.current];
    const from = last.current ?? p;
    const lo = Math.min(from.i, p.i);
    const hi = Math.max(from.i, p.i);
    for (let i = lo; i <= hi; i++) {
      const f = hi === lo ? 1 : (i - from.i) / (p.i - from.i);
      next[i] = Math.round((from.v + (p.v - from.v) * f) * 1000) / 1000;
    }
    last.current = p;
    bins.current = next;
    props.onBins(next);
  };

  return (
    <div className="curve-chart sketch-pad" ref={ref} style={{ height: H }}>
      {W > 0 && (
        <svg
          width={W}
          height={H}
          role="img"
          aria-label="Drawing area: drag from left to right; higher is more intense"
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            last.current = null;
            paint(point(e));
          }}
          onPointerMove={(e) => {
            if (last.current) paint(point(e));
          }}
          onPointerUp={() => {
            if (last.current) props.onStroke();
            last.current = null;
          }}
          onPointerCancel={() => (last.current = null)}
        >
          <Frame g={g} ep={props.ep} />
          {props.usual != null && <line x1={M.left} x2={W - M.right} y1={g.y(props.usual)} y2={g.y(props.usual)} className="usual" />}
          {props.background?.map((s) => <path key={s.key} d={curvePath(g, s.curve)} className={`line line-${s.kind}`} />)}
          <path d={binsPath(g, props.bins)} className="line line-sketch live" />
          {props.bins.every((v) => v === null) && (
            <text x={(M.left + W - M.right) / 2} y={H / 2 - 6} textAnchor="middle" className="pad-hint">
              Start at the left and drag to the right
            </text>
          )}
        </svg>
      )}
    </div>
  );
}

/** The sketch and body series, as used on the reveal and in the chat. */
export function revealSeries(o: Orchestrator, animate = false): Series[] {
  const s = o.session;
  return [
    { key: 'sketch', curve: s.sketch_before!, kind: 'sketch', label: 'Your sketch' },
    ...(s.body_curve ? [{ key: 'body', curve: s.body_curve, kind: 'body' as const, label: "Your body's record", animate }] : []),
  ];
}
