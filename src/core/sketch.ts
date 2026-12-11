/**
 * Sketch vs body (flow v3): the person draws how intense a moment felt, then
 * sees their body's record over it. Everything here is pure and shared by the
 * UI, the orchestrator, the simulator and the tests.
 *
 * Curves are 60 points [t_sec, v] over the episode window, t from 0 (start)
 * to the episode's length in seconds, v on 0..1 (0 = calm, 1 = very intense).
 */
import { sliceSignals } from './signals';
import type { DaySignals, Episode } from './types';
import { durationMinutes, fromMinutes, toMinutes } from './types';

export const N_POINTS = 60;
export type Curve = Array<[t_sec: number, v: number]>;

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const r3 = (x: number) => Math.round(x * 1000) / 1000;

/** Seconds from the episode start for point i. */
export const tAt = (ep: Pick<Episode, 'start' | 'end'>, i: number) => Math.round((i / (N_POINTS - 1)) * durationMinutes(ep) * 60);

// ---------------- the person's sketch ----------------

/** Share of the 60 points the person has drawn (Next needs ≥ 60%). */
export const coverage = (bins: Array<number | null>) => bins.filter((v) => v !== null).length / bins.length;

/** Drawn points (with gaps) → a full curve: gaps are filled linearly, ends held flat. */
export function fillSketch(ep: Pick<Episode, 'start' | 'end'>, bins: Array<number | null>): Curve {
  const known = bins.map((v, i) => [i, v] as const).filter((p): p is readonly [number, number] => p[1] !== null);
  if (!known.length) return bins.map((_, i) => [tAt(ep, i), 0]);
  return bins.map((v, i) => {
    if (v !== null) return [tAt(ep, i), r3(clamp01(v))];
    const next = known.find(([j]) => j > i);
    const prev = [...known].reverse().find(([j]) => j < i);
    const val = !prev ? next![1] : !next ? prev[1] : prev[1] + ((next[1] - prev[1]) * (i - prev[0])) / (next[0] - prev[0]);
    return [tAt(ep, i), r3(clamp01(val))];
  });
}

export const binsOf = (c: Curve): Array<number | null> => c.map(([, v]) => v);

// ---------------- the body's record ----------------

export interface BodyCurve {
  curve: Curve;
  /** where "your usual" (the person's resting baseline) sits on the 0..1 scale */
  usual: number;
  uses_skin: boolean;
  /** the day range the curve is scaled to, for the log */
  scale: { lo: number; hi: number; smoothing_min: number };
}

const AWAKE = [7 * 60, 23 * 60] as const;
const SMOOTH = 7;
/** Below this share of the episode's minutes with a valid heart rate, there is no body record to show. */
export const MIN_BODY_COVERAGE = 0.5;

function quantile(sorted: number[], q: number) {
  const i = (sorted.length - 1) * q;
  const lo = Math.floor(i);
  return sorted[lo] + (sorted[Math.min(lo + 1, sorted.length - 1)] - sorted[lo]) * (i - lo);
}

/**
 * Heart rate relative to the person's baseline (averaged with skin conductance
 * when available), smoothed over 7 minutes, and scaled 0..1 using the person's
 * own range across the waking day (2nd percentile to the day's highest point,
 * so the day's peak just reaches the top instead of flattening against it).
 */
export function bodyCurve(ep: Episode, sig: DaySignals | undefined): BodyCurve | null {
  if (!sig || !sig.hr.length) return null;
  const a = toMinutes(ep.start);
  const dur = durationMinutes(ep);
  if (dur <= 0) return null;
  // Real recordings have gaps: the episode needs enough valid minutes of its own.
  const inEp = sliceSignals(sig, a, a + dur).minutes.length;
  if (inEp < MIN_BODY_COVERAGE * (dur / sig.stepMinutes)) return null;
  const awake = sig.awakeMinutes ?? AWAKE;
  const day = sliceSignals(sig, Math.min(awake[0], a), Math.max(awake[1], a + dur));
  if (!day.hr.length) return null;
  const usesSkin = sig.sc.length === sig.hr.length && sig.baseline.sc.sd > 0;
  const raw = day.hr.map((h, i) => {
    const zh = (h - sig.baseline.hr.mean) / sig.baseline.hr.sd;
    // A minute without skin conductance counts on heart rate alone.
    return usesSkin && Number.isFinite(day.sc[i]) ? (zh + (day.sc[i] - sig.baseline.sc.mean) / sig.baseline.sc.sd) / 2 : zh;
  });
  const smoothMin = sig.smoothMinutes ?? SMOOTH;
  const half = Math.floor(smoothMin / 2);
  const smooth = raw.map((_, i) => {
    const w = raw.slice(Math.max(0, i - half), i + half + 1);
    return w.reduce((a, b) => a + b, 0) / w.length;
  });
  const sorted = [...smooth].sort((a, b) => a - b);
  const lo = quantile(sorted, 0.02);
  const hi = Math.max(sorted[sorted.length - 1], lo + 1e-6);
  const scale = (z: number) => clamp01((z - lo) / (hi - lo));
  // Interpolate by time (not by index), so minutes skipped for gaps are bridged correctly.
  const mins = day.minutes;
  const at = (minute: number) => {
    let hiIdx = mins.findIndex((m) => m >= minute);
    if (hiIdx === -1) return smooth[smooth.length - 1];
    if (hiIdx === 0) return smooth[0];
    const loIdx = hiIdx - 1;
    const f = (minute - mins[loIdx]) / (mins[hiIdx] - mins[loIdx]);
    return smooth[loIdx] + (smooth[hiIdx] - smooth[loIdx]) * f;
  };
  const curve: Curve = Array.from({ length: N_POINTS }, (_, i) => [tAt(ep, i), r3(scale(at(a + (i / (N_POINTS - 1)) * dur)))]);
  return { curve, usual: r3(scale(0)), uses_skin: usesSkin, scale: { lo: r3(lo), hi: r3(hi), smoothing_min: smoothMin } };
}

// ---------------- divergence ----------------

export interface Divergence {
  /** positive = remembered as more intense (magnified), negative = calmer (minimized) */
  mean_signed_gap: number;
  mean_abs_gap: number;
  /** |argmax(sketch) − argmax(body)| */
  peak_time_error_sec: number;
  /** mean signed gap over the last 20% of the window (peak-end check) */
  end_gap: number;
  /** the contiguous stretch with the biggest gap; this is what the guide talks about */
  largest_divergence: { start_sec: number; end_sec: number; sign: 'above' | 'below'; mean_gap: number };
}

/** A gap smaller than this is "the same" for shading and for finding stretches. */
export const GAP_MIN = 0.1;

const argmax = (xs: number[]) => xs.reduce((best, x, i) => (x > xs[best] ? i : best), 0);

/** Contiguous runs where the curves differ by at least `min`, with the same sign. */
export function gapRuns(gap: number[], min = GAP_MIN): Array<{ from: number; to: number; sign: 'above' | 'below'; area: number }> {
  const runs: Array<{ from: number; to: number; sign: 'above' | 'below'; area: number }> = [];
  let cur: (typeof runs)[number] | null = null;
  gap.forEach((g, i) => {
    const sign = g > 0 ? 'above' : 'below';
    if (Math.abs(g) >= min && (!cur || cur.sign === sign)) {
      cur ??= { from: i, to: i, sign, area: 0 };
      cur.to = i;
      cur.area += Math.abs(g);
    } else {
      if (cur) runs.push(cur);
      cur = Math.abs(g) >= min ? { from: i, to: i, sign, area: Math.abs(g) } : null;
    }
  });
  if (cur) runs.push(cur);
  return runs;
}

export function divergence(sketch: Curve, body: Curve): Divergence {
  const gap = sketch.map(([, v], i) => v - body[i][1]);
  const n = gap.length;
  const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const tail = gap.slice(Math.floor(n * 0.8));
  let region = gapRuns(gap).sort((a, b) => b.area - a.area)[0];
  if (!region) {
    // No stretch passes the threshold: take the biggest single gap and the run around it at ≥ half its size.
    const k = gap.reduce((best, g, i) => (Math.abs(g) > Math.abs(gap[best]) ? i : best), 0);
    const sign = gap[k] >= 0 ? 'above' : 'below';
    const keep = (g: number) => (sign === 'above' ? g > 0 : g < 0) && Math.abs(g) >= Math.abs(gap[k]) / 2;
    let from = k;
    let to = k;
    while (from > 0 && keep(gap[from - 1])) from--;
    while (to < n - 1 && keep(gap[to + 1])) to++;
    region = { from, to, sign, area: 0 };
  }
  return {
    mean_signed_gap: r3(mean(gap)),
    mean_abs_gap: r3(mean(gap.map(Math.abs))),
    peak_time_error_sec: Math.abs(sketch[argmax(sketch.map(([, v]) => v))][0] - body[argmax(body.map(([, v]) => v))][0]),
    end_gap: r3(mean(tail)),
    largest_divergence: {
      start_sec: sketch[region.from][0],
      end_sec: sketch[region.to][0],
      sign: region.sign,
      mean_gap: r3(mean(gap.slice(region.from, region.to + 1))),
    },
  };
}

// ---------------- plain words ----------------

const roundMin = (m: number) => (m <= 10 ? Math.max(1, Math.round(m)) : Math.round(m / 5) * 5);
const clock = (ep: Pick<Episode, 'start'>, sec: number) => fromMinutes(toMinutes(ep.start) + Math.round(sec / 60));

/** "the first 15 minutes", "the last 20 minutes", "most of the project meeting", "14:20 to 14:40". */
export function stretchName(ep: Pick<Episode, 'start' | 'end' | 'activity'>, startSec: number, endSec: number): string {
  const dur = durationMinutes(ep) * 60;
  const len = endSec - startSec;
  if (len >= dur * 0.6) return `most of the ${ep.activity.toLowerCase()}`;
  const mins = (m: number) => (roundMin(m) === 1 ? 'minute' : `${roundMin(m)} minutes`);
  if (startSec <= dur * 0.1) return `the first ${mins(endSec / 60)}`;
  if (endSec >= dur * 0.9) return `the last ${mins((dur - startSec) / 60)}`;
  return `${clock(ep, startSec)} to ${clock(ep, endSec)}`;
}

/** How far above "usual" the body was over a stretch, in words. */
function bodyWords(body: Curve, usual: number, from: number, to: number): string {
  const pts = body.filter(([t]) => t >= from && t <= to).map(([, v]) => v);
  const m = pts.reduce((a, b) => a + b, 0) / Math.max(1, pts.length);
  const above = m - usual;
  // The 0..1 scale spans the person's whole day, so "usual" sits low; thresholds are relative to it.
  if (above >= 0.55) return 'was racing';
  if (above >= 0.25) return 'stayed well above your usual';
  if (above >= 0.1) return 'was a little above your usual';
  return 'was close to your usual';
}

/**
 * One plain sentence about the largest divergence, shown under the reveal
 * chart and given to the guide. No technical terms.
 */
export function describeDivergence(ep: Pick<Episode, 'start' | 'end' | 'activity'>, d: Divergence, sketch: Curve, body: Curve, usual: number): string {
  const { start_sec: a, end_sec: b, sign } = d.largest_divergence;
  const dur = durationMinutes(ep) * 60;
  const where = stretchName(ep, a, b);
  const heart = bodyWords(body, usual, a, b);
  if (d.mean_abs_gap < 0.03) return "Your line follows your body's record closely, from start to end.";
  if (d.mean_abs_gap < 0.08)
    return `Your line follows your body's record closely. The biggest difference is ${where}, where you drew it a little ${sign === 'above' ? 'more intense' : 'calmer'}.`;
  if (sign === 'below') {
    // The classic case: drawn as settling, while the heart stayed up to the end.
    if (b >= dur * 0.9 && a >= dur * 0.15 && heart !== 'was close to your usual')
      return `You drew it settling after ${roundMin(a / 60)} minutes; your heart ${heart === 'was racing' ? 'stayed up' : heart.replace('was ', 'stayed ')} until the end.`;
    return `You drew ${where} as calmer than your body's record; your heart ${heart} then.`;
  }
  if (heart === 'was close to your usual' || heart === 'was a little above your usual')
    return `You drew ${where} as more intense than your body's record shows; your heart ${heart} then.`;
  return `You drew ${where} as even more intense than your body's record, and your heart ${heart} then too.`;
}

// ---------------- the description edit ----------------

/** Word-level diff: what was added and removed (joined with " … " between separate edits). */
export function textDiff(before: string, after: string): { added: string; removed: string } {
  const a = before.split(/\s+/).filter(Boolean);
  const b = after.split(/\s+/).filter(Boolean);
  const L = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--) L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const added: string[][] = [];
  const removed: string[][] = [];
  let i = 0;
  let j = 0;
  let lastA = -2;
  let lastR = -2;
  const push = (out: string[][], w: string, step: number, last: number) => {
    if (last === step - 1 && out.length) out[out.length - 1].push(w);
    else out.push([w]);
  };
  let step = 0;
  while (i < a.length || j < b.length) {
    step++;
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i++;
      j++;
    } else if (j < b.length && (i >= a.length || L[i][j + 1] >= L[i + 1][j])) {
      push(added, b[j++], step, lastA);
      lastA = step;
    } else {
      push(removed, a[i++], step, lastR);
      lastR = step;
    }
  }
  return { added: added.map((w) => w.join(' ')).join(' … '), removed: removed.map((w) => w.join(' ')).join(' … ') };
}

/** Level words for hover read-outs (no numbers). */
export const levelWord = (v: number) => (v < 0.2 ? 'calm' : v < 0.45 ? 'a little stirred' : v < 0.7 ? 'stirred up' : 'very intense');
