/**
 * The sketch pad and the sketch-vs-body chart (flow v3). One frame for both:
 * x = time across the episode window, y = the line's scale (intensity: calm to
 * very intense; pilot: arousal, calm to excited, or valence, unpleasant to
 * pleasant). Rendered at the measured pixel width so text stays readable on a phone.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { Orchestrator } from '../../core/orchestrator';
import { gapRuns, levelWord, levelWordFor, N_POINTS, SCALES, type Curve, type Dim, type Divergence, type Scale } from '../../core/sketch';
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

function Frame({ g, ep, scale = 'intensity' }: { g: Geo; ep: Pick<Episode, 'start' | 'end' | 'filmPosition'>; scale?: Scale }) {
  const ticks = timeTicks(ep);
  const sc = SCALES[scale];
  return (
    <g className="frame" aria-hidden>
      {[0, 0.5, 1].map((v) => (
        <line key={v} x1={M.left} x2={g.W - M.right} y1={g.y(v)} y2={g.y(v)} className={v === 0 ? 'axis' : 'grid'} />
      ))}
      <text x={M.left - 8} y={g.y(1) + 4} className="ylab" textAnchor="end">{sc.top[0]}</text>
      {sc.top[1] && <text x={M.left - 8} y={g.y(1) + 16} className="ylab" textAnchor="end">{sc.top[1]}</text>}
      <text x={M.left - 8} y={g.y(0)} className="ylab" textAnchor="end">{sc.bottom}</text>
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
  /** sketch | body (heart-rate record) | first (faded first sketch) | model (pilot: the emotion estimate) | heart (the heart-rate record beside an estimate, dashed) */
  kind: 'sketch' | 'body' | 'first' | 'model' | 'heart';
  label: string;
  animate?: boolean;
}

export function Legend({ series, usual, shade, scale = 'intensity' }: { series: Series[]; usual?: boolean; shade?: Array<'above' | 'below'>; scale?: Scale }) {
  const sc = SCALES[scale];
  return (
    <div className="curve-legend">
      {series.map((s) => (
        <span key={s.key}><i className={`sw sw-${s.kind}`} /> {s.label}</span>
      ))}
      {usual && <span><i className="sw sw-usual" /> Your usual</span>}
      {shade?.includes('above') && <span><i className="sw sw-above" /> Remembered as {sc.above}</span>}
      {shade?.includes('below') && <span><i className="sw sw-below" /> Remembered as {sc.below}</span>}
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
  /** what the y axis measures (default: intensity) */
  scale?: Scale;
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
          <Frame g={g} ep={props.ep} scale={props.scale} />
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
            <span key={s.key}><i className={`sw sw-${s.kind}`} /> {s.label}: {s.kind === 'body' || s.kind === 'heart' ? levelWord(s.curve[hi][1]) : levelWordFor(props.scale ?? 'intensity', s.curve[hi][1])}</span>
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
  /** what the line measures (default: intensity) */
  scale?: Scale;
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
          aria-label={`Drawing area: drag from left to right; higher is ${SCALES[props.scale ?? 'intensity'].above}`}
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
          <Frame g={g} ep={props.ep} scale={props.scale} />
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

/** Pilot: whether the session has the two emotion lines and an estimate to show them against. */
export const hasEmotion = (o: Orchestrator) => o.session.sketch_scale === 'arousal' && !!o.session.emotion_curves && !!o.session.sketch_before;

/**
 * Pilot: one emotion chart's lines. Their line, the estimate from their heart and, on the arousal chart, the
 * heart-rate record (dashed). which = 'before' (the first lines) or 'after' (the second recall's).
 */
export function emotionSeries(o: Orchestrator, dim: Dim, animate = false, which: 'before' | 'after' = 'before'): Series[] {
  const s = o.session;
  const line = dim === 'arousal' ? (which === 'after' ? s.sketch_after : s.sketch_before) : which === 'after' ? s.sketch_valence_after : s.sketch_valence_before;
  const est = s.emotion_curves?.[dim];
  return [
    ...(line ? [{ key: 'sketch', curve: line, kind: 'sketch' as const, label: 'Your line' }] : []),
    ...(est ? [{ key: 'model', curve: est, kind: 'model' as const, label: 'Estimate from your heart', animate }] : []),
    // not drawn in: the draw-in animation uses the dash pattern, and this line is dashed
    ...(dim === 'arousal' && s.body_curve ? [{ key: 'heart', curve: s.body_curve, kind: 'heart' as const, label: 'Heart rate (your day, low to high)' }] : []),
  ];
}

/** Pilot: the shading for one emotion chart (their line vs the estimate), if both exist. */
export function emotionShade(o: Orchestrator, dim: Dim): { sketch: Curve; body: Curve; largest?: Divergence['largest_divergence'] } | undefined {
  const s = o.session;
  const line = dim === 'arousal' ? s.sketch_before : s.sketch_valence_before;
  const est = s.emotion_curves?.[dim];
  if (!line || !est) return undefined;
  return { sketch: line, body: est, largest: s.emotion_compare_before?.[dim]?.divergence.largest_divergence };
}

export const EMOTION_TITLE: Record<Dim, string> = { arousal: 'How calm or excited', valence: 'How unpleasant or pleasant' };
/** Shown once under the emotion charts: what the estimates are, without saying which to believe. */
export const EMOTION_CAVEAT = 'The estimates are rough guesses from your heart alone, and they can be wrong.';

/** Pilot: one emotion chart (their line, the estimate and, for arousal, heart rate) with its legend and sentence. */
export function EmotionChart(props: { orch: Orchestrator; ep: Pick<Episode, 'start' | 'end' | 'filmPosition'>; dim: Dim; reveal?: boolean; compact?: boolean; height?: number }) {
  const { orch, dim } = props;
  const s = orch.session;
  const series = emotionSeries(orch, dim, props.reveal);
  const shade = emotionShade(orch, dim);
  const sentence = s.emotion_compare_before?.[dim]?.plain ?? (s.emotion_curves?.[dim] ? null : 'There is no estimate of this from your heart, so only your line is shown.');
  return (
    <div className="emotion-chart">
      <h3>{EMOTION_TITLE[dim]}</h3>
      <CurveChart
        ep={props.ep}
        scale={dim}
        series={series}
        shade={shade}
        reveal={props.reveal}
        hover
        height={props.height ?? (props.compact ? 170 : 220)}
        label={`Your ${dim === 'arousal' ? 'calm to excited' : 'unpleasant to pleasant'} line with the estimate from your heart${dim === 'arousal' ? ' and your heart rate' : ''}`}
      />
      <Legend series={series} scale={dim} shade={shade ? shadeKinds(shade.sketch, shade.body) : undefined} />
      {!props.compact && sentence && <p className={`reveal-sentence ${props.reveal ? 'fade-late' : ''}`}>{sentence}</p>}
    </div>
  );
}

/**
 * The chart(s) pinned above the chat and the look back: the two emotion charts side by side (pilot), or the line
 * against the body's record. The clip's playhead and click-to-seek work on each.
 */
export function HeadCharts(props: { orch: Orchestrator; ep: Pick<Episode, 'start' | 'end' | 'filmPosition'>; hover?: boolean; playhead?: number | null; onSeek?: (f: number) => void }) {
  const s = props.orch.session;
  if (hasEmotion(props.orch))
    return (
      <div className="head-charts">
        {(['arousal', 'valence'] as const).map((dim) => {
          const series = emotionSeries(props.orch, dim);
          return (
            <div className="emotion-chart" key={dim}>
              <h3>{EMOTION_TITLE[dim]}</h3>
              <CurveChart ep={props.ep} scale={dim} series={series} shade={emotionShade(props.orch, dim)} height={118} hover={props.hover} playhead={props.playhead} onSeek={props.onSeek} label={`Your ${dim} line and the estimate from your heart`} />
              <Legend series={series} scale={dim} />
            </div>
          );
        })}
      </div>
    );
  if (!s.sketch_before || !s.body_curve) return null;
  return (
    <>
      <CurveChart
        ep={props.ep}
        series={revealSeries(props.orch)}
        usual={s.body_curve_meta?.usual}
        shade={{ sketch: s.sketch_before, body: s.body_curve, largest: s.divergence_before?.largest_divergence }}
        height={132}
        hover={props.hover}
        playhead={props.playhead}
        onSeek={props.onSeek}
        label="Your sketch and your body's record"
      />
      <Legend series={revealSeries(props.orch)} />
    </>
  );
}
