import type { AffectReport, RecallFlags } from './types';

/**
 * Discrepancy chips ("Remembered more positively", "Remembered as more intense").
 *
 * With Memory Palace data the chips come from its recall flags (`flags`), so
 * both apps agree. Without them (demo data) a ±1 rule on feeling and energy
 * stands in, reverse-engineered from Memory Palace's UI.
 */

export type ChipKind = 'more_positive' | 'more_negative' | 'more_intense' | 'calmer';

export interface Chip {
  kind: ChipKind;
  text: string;
  tone: 'blue' | 'red';
}

export interface Discrepancy {
  /** remembered − in the moment */
  diff: { feeling: number; energy: number; positive: number; negative: number };
  chips: Chip[];
  /** "feeling +1, energy +2, positive −0.6, negative ±0" */
  summary: string;
}

const THRESHOLD = 1;

export function computeDiscrepancy(
  moment: AffectReport | undefined,
  remembered: AffectReport | undefined,
  flags?: RecallFlags,
): Discrepancy | null {
  if (!moment || !remembered) return null;
  const round = (x: number) => Math.round(x * 10) / 10;
  const diff = {
    feeling: round(remembered.feeling - moment.feeling),
    energy: round(remembered.energy - moment.energy),
    positive: round((remembered.positive ?? 0) - (moment.positive ?? 0)),
    negative: round((remembered.negative ?? 0) - (moment.negative ?? 0)),
  };
  const f = flags ?? {
    amplified_negative: diff.feeling <= -THRESHOLD,
    softened: diff.feeling >= THRESHOLD,
    amplified_arousal: diff.energy >= THRESHOLD,
    dampened_arousal: diff.energy <= -THRESHOLD,
  };
  const chips: Chip[] = [];
  // Memory Palace shows one valence chip and one energy chip at most.
  if (f.amplified_negative) chips.push({ kind: 'more_negative', text: 'Remembered more negatively', tone: 'red' });
  else if (f.softened) chips.push({ kind: 'more_positive', text: 'Remembered more positively', tone: 'blue' });
  if (f.amplified_arousal) chips.push({ kind: 'more_intense', text: 'Remembered as more intense', tone: 'red' });
  else if (f.dampened_arousal) chips.push({ kind: 'calmer', text: 'Remembered as calmer', tone: 'blue' });

  const fmt = (x: number) => (x === 0 ? '±0' : x > 0 ? `+${x}` : `−${Math.abs(x)}`);
  const summary = `feeling ${fmt(diff.feeling)}, energy ${fmt(diff.energy)}, positive ${fmt(diff.positive)}, negative ${fmt(diff.negative)}`;
  return { diff, chips, summary };
}

/** 0..1 size of the recall gap across the four scales (for the selector). */
export function recallGapSize(moment?: AffectReport, remembered?: AffectReport): number | null {
  if (!moment || !remembered) return null;
  const d =
    Math.abs(remembered.feeling - moment.feeling) +
    Math.abs(remembered.energy - moment.energy) +
    Math.abs((remembered.positive ?? 0) - (moment.positive ?? 0)) +
    Math.abs((remembered.negative ?? 0) - (moment.negative ?? 0));
  return Math.min(1, d / 8); // 8 = two full points on each of four scales
}

/** Circumplex label for a pair of scale values, used for demo data and scripted replies. */
export function affectLabel(feeling: number, energy: number): string {
  if (feeling >= 4) return energy >= 4 ? 'Excited' : energy <= 2 ? 'Calm' : 'Content';
  if (feeling <= 2) return energy >= 4 ? 'Stressed' : energy <= 2 ? 'Low' : 'Tense';
  return energy >= 4 ? 'Keyed up' : energy <= 2 ? 'Flat' : 'Okay';
}
