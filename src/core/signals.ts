import type { DaySignals, Episode } from './types';
import { fromMinutes, toMinutes } from './types';

export interface SignalStat {
  unit: string;
  baseline_mean: number;
  mean: number;
  peak: number;
  peak_time: string;
  /** peak − baseline mean, in the signal's unit */
  peak_above_baseline: number;
  /** (peak − baseline mean) / baseline sd */
  peak_z: number;
  /**
   * A robust high level: the 90th percentile of the episode's values, as (value − baseline mean) / sd.
   * Unlike peak_z it isn't driven by one spiky minute, and it doesn't grow just because the episode is long.
   */
  high_z: number;
  /** minutes in the episode more than 1 sd above baseline */
  minutes_above_usual: number;
}

export type ArousalLevel = 'calm' | 'moderate' | 'activated' | 'very activated';

export interface SignalsSummary {
  episode_id: string;
  available: boolean;
  source: string;
  window: { start: string; end: string };
  heart_rate?: SignalStat;
  skin_conductance?: SignalStat;
  movement?: { unit: string; mean: number; peak: number; level: 'still' | 'light' | 'active' };
  arousal?: { mean: number; peak: number; level: ArousalLevel; note: string };
  /**
   * Minutes after the heart-rate peak until it was back within the usual
   * range for 5 minutes in a row. null = never left the usual range.
   */
  time_to_settle_minutes?: number | null;
}

export interface SignalSlice {
  minutes: number[];
  hr: number[];
  sc: number[];
  movement: number[];
  arousal: number[];
}

const r1 = (x: number) => Math.round(x * 10) / 10;
const r2 = (x: number) => Math.round(x * 100) / 100;

export function arousalLevel(mean: number): ArousalLevel {
  if (mean < -0.2) return 'calm';
  if (mean < 0.2) return 'moderate';
  if (mean < 0.5) return 'activated';
  return 'very activated';
}

/** Arousal on 0..1 for the router/selector (−1..1 → 0..1). */
export function arousal01(x: number): number {
  return Math.max(0, Math.min(1, (x + 1) / 2));
}

/** Minutes in [fromMin, toMin) with a valid heart rate. `sc` / `movement` may still hold NaN. */
export function sliceSignals(sig: DaySignals, fromMin: number, toMin: number): SignalSlice {
  const out: SignalSlice = { minutes: [], hr: [], sc: [], movement: [], arousal: [] };
  for (let i = 0; i < sig.hr.length; i++) {
    const m = sig.startMinute + i * sig.stepMinutes;
    if (m < fromMin || m >= toMin || !Number.isFinite(sig.hr[i])) continue;
    out.minutes.push(m);
    out.hr.push(sig.hr[i]);
    out.sc.push(sig.sc[i]);
    out.movement.push(sig.movement[i]);
    out.arousal.push(sig.arousal[i]);
  }
  return out;
}

function quantile(values: number[], q: number): number {
  const s = [...values].sort((a, b) => a - b);
  const i = (s.length - 1) * q;
  const lo = Math.floor(i);
  return s[lo] + (s[Math.min(lo + 1, s.length - 1)] - s[lo]) * (i - lo);
}

/** Keeps the finite values and their minutes. */
function finitePairs(values: number[], minutes: number[]): [number[], number[]] {
  const v: number[] = [];
  const m: number[] = [];
  values.forEach((x, i) => {
    if (Number.isFinite(x)) {
      v.push(x);
      m.push(minutes[i]);
    }
  });
  return [v, m];
}

function stat(allValues: number[], allMinutes: number[], base: { mean: number; sd: number }, unit: string, digits: (x: number) => number): SignalStat | undefined {
  const [values, minutes] = finitePairs(allValues, allMinutes);
  if (!values.length || !(base.sd > 0)) return undefined;
  let peakIdx = 0;
  for (let i = 1; i < values.length; i++) if (values[i] > values[peakIdx]) peakIdx = i;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const above = values.filter((v) => v > base.mean + base.sd).length;
  return {
    unit,
    baseline_mean: digits(base.mean),
    mean: digits(mean),
    peak: digits(values[peakIdx]),
    peak_time: fromMinutes(minutes[peakIdx]),
    peak_above_baseline: digits(values[peakIdx] - base.mean),
    peak_z: r1((values[peakIdx] - base.mean) / base.sd),
    high_z: r1((quantile(values, 0.9) - base.mean) / base.sd),
    minutes_above_usual: above,
  };
}

export function summarizeSignals(ep: Episode, sig: DaySignals | undefined): SignalsSummary {
  const window = { start: ep.start, end: ep.end };
  if (!sig) return { episode_id: ep.id, available: false, source: 'none', window };
  const s = sliceSignals(sig, toMinutes(ep.start), toMinutes(ep.end));
  if (s.hr.length === 0) return { episode_id: ep.id, available: false, source: sig.device, window };

  const hr = stat(s.hr, s.minutes, sig.baseline.hr, 'bpm', Math.round)!;
  const sc = stat(s.sc, s.minutes, sig.baseline.sc, 'µS', r2);
  const [mv] = finitePairs(s.movement, s.minutes);
  const mvMean = mv.length ? mv.reduce((a, b) => a + b, 0) / mv.length : NaN;
  const arMean = s.arousal.reduce((a, b) => a + b, 0) / s.arousal.length;
  const arPeak = Math.max(...s.arousal);
  const level = arousalLevel(arMean);

  // Time to settle: from the HR peak, scan forward (into the next 90 min) for
  // 5 consecutive minutes within baseline + 1 sd.
  let settle: number | null = null;
  const limit = sig.baseline.hr.mean + sig.baseline.hr.sd;
  if (hr.minutes_above_usual > 0) {
    const after = sliceSignals(sig, toMinutes(hr.peak_time), toMinutes(ep.end) + 90);
    let run = 0;
    for (let i = 0; i < after.hr.length; i++) {
      run = after.hr[i] <= limit ? run + 1 : 0;
      if (run >= 5) {
        settle = after.minutes[i - 4] - after.minutes[0];
        break;
      }
    }
    if (settle === null) settle = after.minutes.length ? after.minutes[after.minutes.length - 1] - after.minutes[0] : 0;
  }

  return {
    episode_id: ep.id,
    available: true,
    source: sig.simulated ? `${sig.device} (not a body sensor)` : `body sensor (${sig.device})`,
    window,
    heart_rate: hr,
    skin_conductance: sc,
    movement: mv.length
      ? {
          unit: 'm/s²',
          mean: r2(mvMean),
          peak: r2(Math.max(...mv)),
          level: mvMean < sig.baseline.movement.mean ? 'still' : mvMean < sig.baseline.movement.mean + 2 * sig.baseline.movement.sd ? 'light' : 'active',
        }
      : undefined,
    arousal: {
      mean: r2(arMean),
      peak: r2(arPeak),
      level,
      note: 'Arousal combines heart rate and skin conductance relative to this person\'s usual levels; −1 calm … +1 activated.',
    },
    time_to_settle_minutes: settle,
  };
}
