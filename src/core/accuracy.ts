/**
 * Recall accuracy, drawing vs body record, broken into the parts memory research
 * says get distorted in different ways (see docs/reflection-grounding.md):
 *
 * - shape: do the line and the record rise and fall together? Scale-free, so it
 *   isn't thrown off by the person drawing on their own scale.
 * - peak: when the most intense point was, and how intense. Retrospective
 *   judgments lean on the peak (Kahneman et al. 1993; Fredrickson & Kahneman 1993).
 * - end: how it ended. Also over-weighted in memory (same).
 * - intense share: how much of the moment was the intense part. Length is what
 *   memory tends to neglect (duration neglect, Fredrickson & Kahneman 1993).
 * - moving: stretches where the heart was up because they were moving. There the
 *   record says little about feeling, so it is not a memory error (and the guide
 *   should not open on it).
 *
 * All deterministic: the guide reads this through get_solo_recall and chooses
 * what to talk about; the change after the conversation is measured here too.
 */
import { gapRuns, type Curve, type Divergence } from './sketch';
import { sliceSignals } from './signals';
import type { DaySignals, Episode } from './types';
import { toMinutes } from './types';

export interface AccuracyProfile {
  /** correlation of the two curves over time (−1..1); null if either is flat */
  shape_r: number | null;
  /** sketch − body, averaged: + drawn more intense, − drawn calmer */
  mean_gap: number;
  peak: { drawn_at_min: number; body_at_min: number; timing_error_min: number; height_gap: number };
  /** sketch − body over the last 20% */
  end_gap: number;
  /** share of the moment each curve spends in the upper half of its own range */
  intense_share: { drawn: number; body: number; gap: number };
  /** minutes (on the 60-point grid) when they were moving well above their usual */
  moving: Array<{ from_min: number; to_min: number }>;
  /** the stretch to talk about first: the biggest gap that isn't explained by moving */
  focus: { from_sec: number; to_sec: number; sign: 'above' | 'below'; skipped_moving: boolean } | null;
}

const r2 = (x: number) => Math.round(x * 100) / 100;
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const argmax = (xs: number[]) => xs.reduce((best, x, i) => (x > xs[best] ? i : best), 0);

function corr(a: number[], b: number[]): number | null {
  const ma = mean(a);
  const mb = mean(b);
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < a.length; i++) {
    num += (a[i] - ma) * (b[i] - mb);
    da += (a[i] - ma) ** 2;
    db += (b[i] - mb) ** 2;
  }
  return da < 1e-9 || db < 1e-9 ? null : r2(num / Math.sqrt(da * db));
}

/** Share of points in the upper half of the curve's own range. */
function upperShare(v: number[]): number {
  const lo = Math.min(...v);
  const hi = Math.max(...v);
  if (hi - lo < 0.05) return 0;
  const mid = (lo + hi) / 2;
  return r2(v.filter((x) => x > mid).length / v.length);
}

/** Movement z ≥ this (vs their resting baseline) counts as moving. */
export const MOVING_Z = 1.5;

/** Which of the 60 grid points fall in minutes when the person was moving well above their usual. */
export function movingMask(ep: Pick<Episode, 'start' | 'end'>, curve: Curve, sig: DaySignals | undefined): boolean[] {
  if (!sig || !sig.movement.length || !(sig.baseline.movement.sd > 0)) return curve.map(() => false);
  const a = toMinutes(ep.start);
  const slice = sliceSignals(sig, a, a + Math.ceil(curve.at(-1)![0] / 60) + 1);
  const z = slice.movement.map((m) => (Number.isFinite(m) ? (m - sig.baseline.movement.mean) / sig.baseline.movement.sd : NaN));
  return curve.map(([t]) => {
    const minute = a + t / 60;
    // ±2 minutes around the point, matching the body curve's smoothing
    const near = z.filter((_, i) => Math.abs(slice.minutes[i] - minute) <= 2 && Number.isFinite(z[i]));
    return near.length > 0 && mean(near) >= MOVING_Z;
  });
}

function runsOf(mask: boolean[], curve: Curve): AccuracyProfile['moving'] {
  const out: AccuracyProfile['moving'] = [];
  mask.forEach((m, i) => {
    if (!m) return;
    const last = out.at(-1);
    const at = Math.round(curve[i][0] / 60);
    if (last && i > 0 && mask[i - 1]) last.to_min = at;
    else out.push({ from_min: at, to_min: at });
  });
  return out;
}

export function accuracyProfile(sketch: Curve, body: Curve, moving: boolean[] = []): AccuracyProfile {
  const s = sketch.map(([, v]) => v);
  const b = body.map(([, v]) => v);
  const gap = s.map((v, i) => v - b[i]);
  const n = s.length;
  const ps = argmax(s);
  const pb = argmax(b);
  const tail = Math.floor(n * 0.8);
  const drawn = upperShare(s);
  const bodyShare = upperShare(b);
  // Largest gap stretch whose points are mostly not "moving"; fall back to the largest.
  const runs = gapRuns(gap).sort((x, y) => y.area - x.area);
  const movingShare = (r: (typeof runs)[number]) => mean(Array.from({ length: r.to - r.from + 1 }, (_, k) => (moving[r.from + k] ? 1 : 0)));
  const clean = runs.find((r) => movingShare(r) < 0.5);
  const pick = clean ?? runs[0];
  return {
    shape_r: corr(s, b),
    mean_gap: r2(mean(gap)),
    peak: {
      drawn_at_min: Math.round(sketch[ps][0] / 60),
      body_at_min: Math.round(body[pb][0] / 60),
      timing_error_min: Math.round(Math.abs(sketch[ps][0] - body[pb][0]) / 60),
      height_gap: r2(s[ps] - b[pb]),
    },
    end_gap: r2(mean(gap.slice(tail))),
    intense_share: { drawn, body: bodyShare, gap: r2(drawn - bodyShare) },
    moving: runsOf(moving, sketch),
    focus: pick ? { from_sec: sketch[pick.from][0], to_sec: sketch[pick.to][0], sign: pick.sign, skipped_moving: !!clean && clean !== runs[0] } : null,
  };
}

/** The divergence with its largest stretch replaced by the profile's focus (when moving explained the biggest one). */
export function withFocus(d: Divergence, p: AccuracyProfile, sketch: Curve, body: Curve): Divergence {
  if (!p.focus?.skipped_moving) return d;
  const idx = (t: number) => sketch.findIndex(([x]) => x === t);
  const from = idx(p.focus.from_sec);
  const to = idx(p.focus.to_sec);
  const g = sketch.slice(from, to + 1).map(([, v], k) => v - body[from + k][1]);
  return { ...d, largest_divergence: { start_sec: p.focus.from_sec, end_sec: p.focus.to_sec, sign: p.focus.sign, mean_gap: r2(mean(g)) } };
}

/** Per part: did the redraw move toward the body record (+), away (−), or stay (0)? Closer = smaller |gap| / higher shape_r. */
export interface AccuracyChange {
  shape: number | null;
  peak_timing_min: number;
  peak_height: number;
  end: number;
  intense_share: number;
  overall: number;
}

export function accuracyChange(before: AccuracyProfile, after: AccuracyProfile): AccuracyChange {
  const closer = (a: number, b: number) => r2(Math.abs(a) - Math.abs(b));
  return {
    shape: before.shape_r !== null && after.shape_r !== null ? r2(after.shape_r - before.shape_r) : null,
    peak_timing_min: before.peak.timing_error_min - after.peak.timing_error_min,
    peak_height: closer(before.peak.height_gap, after.peak.height_gap),
    end: closer(before.end_gap, after.end_gap),
    intense_share: closer(before.intense_share.gap, after.intense_share.gap),
    overall: closer(before.mean_gap, after.mean_gap),
  };
}

/** Plain words for the guide: each part of the comparison, no numbers it might repeat as a score. */
export function accuracyWords(p: AccuracyProfile, clock: (sec: number) => string): Record<string, string> {
  const out: Record<string, string> = {};
  out.shape =
    p.shape_r === null ? 'one of the two is flat, so the shapes cannot be compared'
    : p.shape_r >= 0.6 ? 'their line rises and falls with the record'
    : p.shape_r >= 0.2 ? 'their line loosely follows the record'
    : 'their line and the record move differently';
  out.peak =
    p.peak.timing_error_min <= 2 ? `they put the most intense point where the record has it (about ${clock(p.peak.body_at_min * 60)})`
    : `they put the most intense point at ${clock(p.peak.drawn_at_min * 60)}; the record's is at ${clock(p.peak.body_at_min * 60)}`;
  out.end = Math.abs(p.end_gap) < 0.1 ? 'the ending matches' : p.end_gap < 0 ? 'they drew the ending calmer than the record' : 'they drew the ending more intense than the record';
  const g = p.intense_share.gap;
  out.how_long_intense = Math.abs(g) < 0.15 ? 'about the same share of the moment is intense in both' : g < 0 ? 'in the record the intense part lasts longer than in their line' : 'their line has the intense part lasting longer than the record does';
  if (p.moving.length)
    out.moving = `they were moving around ${p.moving.map((m) => `${clock(m.from_min * 60)}–${clock(m.to_min * 60)}`).join(', ')}; the heart rate there may be from moving, not feeling, so don't treat a gap there as a memory difference`;
  return out;
}
