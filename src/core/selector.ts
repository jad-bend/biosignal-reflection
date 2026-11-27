/**
 * Episode selector (§5.1). A transparent weighted sum over 0..1 features.
 * Runs in the browser (suggestions) and offline (scripts/select-offline.ts).
 */
import { CONFIG } from './config';
import { computeDiscrepancy, recallGapSize } from './discrepancy';
import { summarizeSignals } from './signals';
import type { Episode, MemoryStore } from './types';
import { durationMinutes, toMinutes } from './types';

export interface SelectorFeatures {
  arousal_peak: number;
  recall_gap: number;
  negativity: number;
  duration: number;
  has_people: number;
}

/** Unnormalised values behind each feature, logged for the rater study. */
export interface SelectorRaw {
  hr_peak_z: number | null;
  sc_peak_z: number | null;
  arousal_mean: number | null;
  recall_gap_size: number | null;
  recall_diff: { feeling: number; energy: number; positive: number; negative: number } | null;
  negative_score: number | null;
  negative_source: 'checkin' | 'night_recall' | null;
  duration_min: number;
  n_people: number;
  source: Episode['source'];
}

export interface ScoredEpisode {
  id: string;
  title: string;
  start: string;
  end: string;
  rank: number;
  score: number;
  features: SelectorFeatures;
  contributions: SelectorFeatures;
  raw: SelectorRaw;
  reason: string;
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const r3 = (x: number) => Math.round(x * 1000) / 1000;

export function episodeFeatures(ep: Episode, store: MemoryStore): { features: SelectorFeatures; raw: SelectorRaw } {
  const sig = summarizeSignals(ep, store.getDaySignals(ep.participantId, ep.date));
  const hrZ = sig.heart_rate?.peak_z ?? null;
  const scZ = sig.skin_conductance?.peak_z ?? null;
  const peakZ = Math.max(hrZ ?? 0, scZ ?? 0);
  const gap = recallGapSize(ep.checkin, ep.nightRecall);
  const disc = computeDiscrepancy(ep.checkin, ep.nightRecall);
  const negSource = ep.checkin ? 'checkin' : ep.nightRecall ? 'night_recall' : null;
  const neg = ep.checkin?.negative ?? ep.nightRecall?.negative ?? null;
  const dur = durationMinutes(ep);

  return {
    features: {
      arousal_peak: r3(clamp01(peakZ / 4)),
      recall_gap: r3(gap ?? 0),
      negativity: r3(neg === null ? 0 : clamp01((neg - 1) / 4)),
      duration: r3(clamp01(dur / 120)),
      has_people: ep.people.length > 0 ? 1 : 0,
    },
    raw: {
      hr_peak_z: hrZ,
      sc_peak_z: scZ,
      arousal_mean: sig.arousal?.mean ?? null,
      recall_gap_size: gap === null ? null : r3(gap),
      recall_diff: disc?.diff ?? null,
      negative_score: neg,
      negative_source: negSource,
      duration_min: dur,
      n_people: ep.people.length,
      source: ep.source,
    },
  };
}

/**
 * Neutral reasons name what made the moment stand out (its largest weighted
 * feature) but never the direction of a gap, so they can't hint at the answer.
 */
function neutralReason(ep: Episode, f: SelectorFeatures): string {
  const w = CONFIG.selector.weights;
  const who = ep.people.length ? ep.people.join(' and ').toLowerCase() : 'other people';
  const phrase: Record<keyof SelectorFeatures, string> = {
    arousal_peak: 'your body signals stood out',
    recall_gap: 'your notes from the time and from that evening differ',
    negativity: 'you noted strong feelings at the time',
    has_people: `you were with ${who}`,
    duration: 'it was one of the longer moments of your day',
  };
  const top = (Object.keys(w) as (keyof SelectorFeatures)[])
    .filter((k) => f[k] >= 0.5)
    .sort((a, b) => f[b] * w[b] - f[a] * w[a])
    .slice(0, 2)
    .map((k) => phrase[k]);
  if (!top.length) return 'One of the moments from your day.';
  const s = top.join(', and ');
  return `${s[0].toUpperCase()}${s.slice(1)}.`;
}

function reasonFor(ep: Episode, f: SelectorFeatures, raw: SelectorRaw, style: 'full' | 'neutral'): string {
  if (style === 'neutral') return neutralReason(ep, f);
  const d = raw.recall_diff;
  const veryActivated = f.arousal_peak >= 0.75;
  const activated = f.arousal_peak >= 0.4;
  const gapNotable = (raw.recall_gap_size ?? 0) >= 0.3 && d !== null;

  if (gapNotable) {
    const better = d.feeling >= 1 || d.energy <= -1;
    const worse = d.feeling <= -1 || d.energy >= 1;
    if (better && !worse)
      return activated
        ? `Your body was ${veryActivated ? 'very ' : ''}activated here, and you remembered it as calmer.`
        : 'You remembered this more positively than you checked in at the time.';
    if (worse && !better) return 'You remembered this as harder than your check-in at the time showed.';
    return 'Your check-in at the time and your memory that night pull in different directions.';
  }
  if (activated)
    return `Your body was ${veryActivated ? 'very ' : ''}activated during this moment.`;
  if (f.negativity >= 0.5) {
    return raw.negative_source === 'checkin'
      ? 'You checked in feeling quite negative during this moment.'
      : 'You remembered this moment as quite negative.';
  }
  const who = ep.people.length ? ` with ${ep.people.join(' and ').toLowerCase()}` : '';
  return `One of the longer moments of your day${who}.`;
}

export function scoreEpisodes(store: MemoryStore, episodes: Episode[], style = CONFIG.selector.reasonStyle): ScoredEpisode[] {
  const w = CONFIG.selector.weights;
  const scored = episodes.map((ep) => {
    const { features, raw } = episodeFeatures(ep, store);
    const contributions = {
      arousal_peak: r3(w.arousal_peak * features.arousal_peak),
      recall_gap: r3(w.recall_gap * features.recall_gap),
      negativity: r3(w.negativity * features.negativity),
      duration: r3(w.duration * features.duration),
      has_people: r3(w.has_people * features.has_people),
    };
    const score = r3(Object.values(contributions).reduce((a, b) => a + b, 0));
    return {
      id: ep.id, title: ep.title, start: ep.start, end: ep.end, rank: 0, score, features, contributions, raw,
      reason: reasonFor(ep, features, raw, style),
    };
  });
  // Ties broken by earlier start so the ranking is deterministic.
  scored.sort((a, b) => b.score - a.score || toMinutes(a.start) - toMinutes(b.start));
  scored.forEach((s, i) => (s.rank = i + 1));
  return scored;
}

export function suggestEpisodes(store: MemoryStore, episodes: Episode[], k = CONFIG.selector.topK): ScoredEpisode[] {
  return scoreEpisodes(store, episodes).slice(0, k);
}

// ---------- baselines for the rater study (§8A) ----------

export function baselineMostRecent(episodes: Episode[]): string[] {
  return [...episodes].sort((a, b) => b.date.localeCompare(a.date) || toMinutes(b.end) - toMinutes(a.end)).map((e) => e.id);
}

export function baselineArousalOnly(store: MemoryStore, episodes: Episode[]): string[] {
  return episodes
    .map((e) => ({ id: e.id, a: episodeFeatures(e, store).features.arousal_peak, s: toMinutes(e.start) }))
    .sort((x, y) => y.a - x.a || x.s - y.s)
    .map((x) => x.id);
}

/** Seeded shuffle so "random" is reproducible per day. */
export function baselineRandom(episodes: Episode[], seed: string): string[] {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  const rand = () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return ((h ^= h >>> 16) >>> 0) / 4294967296;
  };
  const ids = episodes.map((e) => e.id);
  for (let i = ids.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [ids[i], ids[j]] = [ids[j], ids[i]];
  }
  return ids;
}
