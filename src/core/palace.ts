/**
 * Memory Palace adapter: maps Memory Palace day documents (memory-palace/docs/DATA_FORMAT.md,
 * e.g. the DAPPER export in data/datasets/dapper/) onto the reflection layer's Episode and
 * DaySignals. Pure, so the browser, the Node scripts and the tests share it.
 *
 * Mapping decisions:
 * - Times: unix seconds → local "HH:MM" from the day's local midnight (`day_start`). A moment after the next midnight
 *   reads "24:30" and the minute grid runs on past 24 h to cover it (pilot: a film that ran past midnight).
 * - Sources: drm → recalled+checkin, drm_unmatched → recalled-only, esm_only → checkin-only.
 * - Ratings: valence/arousal/pa/na (1–5) → feeling/energy/positive/negative.
 * - Chips: Memory Palace's recall flags (`recall_gap`), not the ±1 placeholder.
 * - Signals: 30 s bins → a 1-minute grid. A minute without a valid heart rate is NaN, and
 *   sliceSignals() skips it, so gaps stay gaps (short gaps up to GAP_FILL_MIN are interpolated).
 * - Baseline: median and MAD-scaled spread over awake minutes outside measured exertion.
 *   A day with less than MIN_BASELINE_MIN of heart rate has no usable body record.
 * - Zero-length episodes are dropped: there is no window to sketch over.
 */
import type { StoreDump } from './jsonStore';
import { createJsonStore } from './jsonStore';
import { affectLabel } from './discrepancy';
import type { AffectReport, DaySignals, EmotionEstimate, Episode, EpisodeKind, EpisodeSource, FilmInfo, MemoryStore, ParticipantMeta, ParticipantProfile, RecallFlags, UserMemory } from './types';
import { fromMinutes } from './types';

// ---------- Memory Palace format (the fields used here) ----------
export interface PalaceEmotion {
  valence: number;
  arousal: number;
  /** positive / negative affect; absent when only valence and arousal were rated (pilot) */
  pa?: number | null;
  na?: number | null;
  panas?: Record<string, number>;
}

export interface PalaceEpisode {
  id: string;
  start: number;
  end: number;
  title: string;
  summary?: string;
  summary_synthetic?: boolean;
  category?: string;
  source?: 'drm' | 'drm_unmatched' | 'esm_only' | 'recorded';
  location?: { name: string; kind?: string } | null;
  people?: Array<{ name: string; relation?: string }>;
  activity?: string | null;
  emotion_momentary?: PalaceEmotion | null;
  emotion_recalled?: PalaceEmotion | null;
  recall_gap?: (Partial<RecallFlags> & Record<string, unknown>) | null;
  physio?: { exertion?: boolean } | null;
  video?: { src?: string | null; keyframes?: Array<{ t: number; src: string; caption?: string | null }>; cut?: unknown } | null;
  audio?: { src?: string | null; transcript?: Array<{ t: number; speaker: string; text: string }> } | null;
  /** memory hierarchy: 'container' (a whole film) holds 'event' moments */
  level?: 'container' | 'event';
  parent?: string | null;
  film?: FilmInfo | null;
  film_position?: { start_s: number; end_s: number } | null;
}

export interface PalaceSignal {
  label: string;
  unit: string;
  source?: string;
  simulated?: boolean;
  samples: Array<[number, number]>;
}

/** Processing's per-minute estimate from the emotion models (memory-palace/docs/DATA_FORMAT.md, emotion_est). */
export interface PalaceEmotionEst {
  /** [minute end (unix s), arousal 1-5, valence 1-5] */
  samples: Array<[number, number | null, number | null]>;
  window_s?: number;
  accuracy?: Record<string, { plain?: string } | undefined>;
  model?: Record<string, { file?: string } | string | undefined>;
  personal_model?: { pid: string } | null;
}

export interface PalaceDay {
  date: string;
  day_start: number;
  tz_offset_min: number;
  participant_id?: string;
  label?: string;
  episodes: PalaceEpisode[];
  signals: Record<string, PalaceSignal>;
  emotion_est?: PalaceEmotionEst | null;
}

export interface PalaceParticipant {
  id: string;
  has_physio?: boolean;
  days: Array<{ date: string; label?: string }>;
}

/** A dataset's own settings for the reflection (manifest `reflect`). */
export interface PalaceReflectSettings {
  min_minutes?: number;
  max_minutes?: number;
  smoothing_min?: number;
  /** hours of the day whose heart rate sets the person's usual level, e.g. [0, 24] when films are watched late at night */
  awake_hours?: [number, number];
}

/** What server/palace.ts returns for one participant. */
export interface PalaceBundle {
  /** key: the id requests use (?ds=), also for media URLs */
  dataset: { id: string; key?: string; name: string; device: string; signalsSimulated?: boolean; reflect?: PalaceReflectSettings };
  /** researcher-entered profile (profiles/<participant>.json) */
  profile?: ParticipantProfile | null;
  participants: PalaceParticipant[];
  participant: string;
  days: PalaceDay[];
  memories: Record<string, UserMemory>;
}

// ---------- tunables ----------
const GAP_FILL_MIN = 5;
const MIN_BASELINE_MIN = 30;
const AWAKE = [7 * 60, 23 * 60] as const;
/** Spread floors, so a very steady baseline doesn't make every bump look huge. */
const SD_FLOOR = { hr: 5, sc: 0.05, movement: 0.05 };

/** DAPPER activity types → short noun phrases ("most of the coursework", "with your teacher"). */
const ACTIVITY: Record<string, string> = {
  'major-related academic': 'coursework',
  'personal-interest academic': 'self-study',
  'non-academic group': 'time with others',
  'non-academic personal': 'personal time',
};

const SOURCE: Record<string, EpisodeSource> = { drm: 'recalled+checkin', drm_unmatched: 'recalled-only', esm_only: 'checkin-only', recorded: 'recorded' };
/** Memory Palace's finer categories → the reflection app's episode kinds. */
const KIND: Record<string, EpisodeKind> = {
  work: 'work', learning: 'work', home: 'home', rest: 'home', social: 'social',
  meal: 'leisure', leisure: 'leisure', outdoors: 'leisure', exercise: 'leisure', commute: 'commute', errand: 'commute',
};

function affect(e: PalaceEmotion | null | undefined): AffectReport | undefined {
  if (!e) return undefined;
  return {
    label: affectLabel(e.valence, e.arousal), feeling: e.valence, energy: e.arousal,
    ...(e.pa != null ? { positive: e.pa } : {}), ...(e.na != null ? { negative: e.na } : {}),
  };
}

/** "HH:MM:SS" local time for a unix time on this day. */
function clock(t: number, day: PalaceDay): string {
  const s = Math.max(0, Math.round(t - day.day_start));
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(Math.floor(s / 3600))}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`;
}

/** A dataset-relative media path ("media/...") → the URL the local API serves it at; http(s) URLs stay. */
const mediaUrl = (src: string, datasetKey: string) => (/^https?:/.test(src) ? src : `/api/palace/media/${encodeURIComponent(datasetKey)}/${src}`);

export function mapEpisode(e: PalaceEpisode, day: PalaceDay, participantId: string, datasetKey = 'dapper'): Episode {
  const min = (t: number) => Math.round((t - day.day_start) / 60);
  const source = SOURCE[e.source ?? ''] ?? 'detected';
  const g = e.recall_gap;
  return {
    id: e.id,
    participantId,
    date: day.date,
    start: fromMinutes(min(e.start)),
    end: fromMinutes(min(e.end)),
    title: e.title,
    activity: e.activity ? ACTIVITY[e.activity] ?? e.activity : '',
    place: e.location?.name ?? '',
    people: (e.people ?? []).map((p) => p.name),
    kind: source === 'recalled-only' ? 'recalled' : KIND[e.category ?? ''] ?? 'leisure',
    category: e.category,
    source,
    description: e.summary ?? '',
    descriptionGenerated: e.summary_synthetic ?? false,
    checkin: affect(e.emotion_momentary),
    nightRecall: affect(e.emotion_recalled),
    recallFlags: g
      ? { amplified_negative: !!g.amplified_negative, softened: !!g.softened, amplified_arousal: !!g.amplified_arousal, dampened_arousal: !!g.dampened_arousal }
      : undefined,
    keyframes: e.video?.keyframes?.length
      ? e.video.keyframes.map((k) => ({ time: clock(k.t, day), src: mediaUrl(k.src, datasetKey), ...(k.caption ? { caption: k.caption } : {}) }))
      : undefined,
    transcript: e.audio?.transcript?.length ? e.audio.transcript.map((l) => ({ time: clock(l.t, day), speaker: l.speaker, text: l.text })) : undefined,
    ...(e.level ? { level: e.level } : {}),
    ...(e.parent ? { parentId: e.parent } : {}),
    ...(e.film ? { film: e.film } : {}),
    ...(e.film_position ? { filmPosition: e.film_position } : {}),
    ...(e.video?.src ? { clip: mediaUrl(e.video.src, datasetKey) } : {}),
    ...(e.video?.cut && e.film_position ? { canCut: true } : {}),
  };
}

// ---------- signals ----------
const DAY_MIN = 24 * 60;
const MAX_MIN = 48 * 60;

/** Minutes the day's grid covers: a day, or up to two when a moment ends after midnight (a film past midnight). */
export function dayMinutes(day: PalaceDay): number {
  const last = Math.max(day.day_start, ...day.episodes.map((e) => e.end));
  return Math.min(MAX_MIN, Math.max(DAY_MIN, Math.ceil((last - day.day_start) / 60) + 10));
}

/** 30 s samples → per-minute means on [0, N), NaN where there is nothing. */
function toGrid(sig: PalaceSignal | undefined, dayStart: number, N_MIN: number): number[] {
  const sum = new Array<number>(N_MIN).fill(0);
  const n = new Array<number>(N_MIN).fill(0);
  for (const [t, v] of sig?.samples ?? []) {
    const m = Math.floor((t - dayStart) / 60);
    if (m >= 0 && m < N_MIN && Number.isFinite(v)) {
      sum[m] += v;
      n[m] += 1;
    }
  }
  return sum.map((s, i) => (n[i] ? s / n[i] : NaN));
}

/** Linear fill of gaps up to `maxGap` minutes between two valid values; longer gaps stay NaN. */
export function fillShortGaps(xs: number[], maxGap = GAP_FILL_MIN): number[] {
  const out = [...xs];
  let last = -1;
  for (let i = 0; i < out.length; i++) {
    if (!Number.isFinite(out[i])) continue;
    const gap = i - last - 1;
    if (last >= 0 && gap > 0 && gap <= maxGap) for (let j = 1; j <= gap; j++) out[last + j] = out[last] + ((out[i] - out[last]) * j) / (gap + 1);
    last = i;
  }
  return out;
}

/**
 * The emotion estimate on the day's minute grid. Each sample stamps the end of its window, so it goes on the minute that
 * just ended. Valence is kept only from the person's own models (the general valence model is at chance).
 */
export function mapEmotion(day: PalaceDay): EmotionEstimate | undefined {
  const est = day.emotion_est;
  if (!est?.samples?.length) return undefined;
  const personal = !!est.personal_model;
  const N_MIN = dayMinutes(day);
  const arousal = new Array<number>(N_MIN).fill(NaN);
  const valence = new Array<number>(N_MIN).fill(NaN);
  for (const [t, a, v] of est.samples) {
    const m = Math.round((t - day.day_start) / 60) - 1;
    if (m < 0 || m >= N_MIN) continue;
    if (a != null && Number.isFinite(a)) arousal[m] = a;
    if (personal && v != null && Number.isFinite(v)) valence[m] = v;
  }
  const words = (k: string) => est.accuracy?.[k]?.plain ?? '';
  const files = Object.entries(est.model ?? {})
    .filter(([k]) => k !== 'kind')
    .map(([, v]) => (typeof v === 'object' && v?.file) || '')
    .filter(Boolean)
    .join(', ');
  return {
    arousal: fillShortGaps(arousal, 2),
    valence: fillShortGaps(valence, 2),
    personal,
    trust: { arousal: words('arousal'), valence: personal ? words('valence') : 'not estimated (the general valence model is at chance)' },
    models: files,
  };
}

function robust(values: number[], floor: number): { mean: number; sd: number } {
  if (!values.length) return { mean: 0, sd: 0 };
  const s = [...values].sort((a, b) => a - b);
  const med = s[Math.floor(s.length / 2)];
  const mad = [...values.map((v) => Math.abs(v - med))].sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const r2 = (x: number) => Math.round(x * 100) / 100;
  return { mean: r2(med), sd: r2(Math.max(1.4826 * mad, floor)) };
}

export function mapSignals(day: PalaceDay, participantId: string, device: string, simulated = false, reflect: PalaceReflectSettings = {}): DaySignals | undefined {
  const smoothMinutes = reflect.smoothing_min;
  const ah = reflect.awake_hours;
  const N = dayMinutes(day);
  // [0, 24] means every hour: then the minutes past midnight count too
  const awake: [number, number] = ah && ah[1] > ah[0] ? [ah[0] * 60, ah[0] <= 0 && ah[1] >= 24 ? N : ah[1] * 60] : [AWAKE[0], AWAKE[1]];
  if (!day.signals.hr?.samples.length) return undefined;
  const emotion = mapEmotion(day);
  const hr = fillShortGaps(toGrid(day.signals.hr, day.day_start, N));
  const hasSc = !!day.signals.eda?.samples.length;
  const sc = fillShortGaps(toGrid(day.signals.eda, day.day_start, N));
  const movement = fillShortGaps(toGrid(day.signals.motion, day.day_start, N));

  // Baseline minutes: awake, valid heart rate, not inside an episode with measured exertion.
  const exert = day.episodes.filter((e) => e.physio?.exertion).map((e) => [(e.start - day.day_start) / 60, (e.end - day.day_start) / 60]);
  const idx = hr.map((_, m) => m).filter((m) => m >= awake[0] && m < awake[1] && Number.isFinite(hr[m]) && !exert.some(([a, b]) => m >= a && m < b));
  if (idx.length < MIN_BASELINE_MIN) return undefined;
  const pick = (xs: number[]) => idx.map((m) => xs[m]).filter(Number.isFinite);
  const scBase = hasSc ? robust(pick(sc), SD_FLOOR.sc) : { mean: 0, sd: 0 };
  const baseline = { hr: robust(pick(hr), SD_FLOOR.hr), sc: scBase, movement: robust(pick(movement), SD_FLOOR.movement) };

  // Same arousal formula as the demo data: heart rate and skin conductance relative to the person's usual.
  const arousal = hr.map((h, i) => {
    if (!Number.isFinite(h)) return NaN;
    const zh = (h - baseline.hr.mean) / baseline.hr.sd;
    const z = baseline.sc.sd > 0 && Number.isFinite(sc[i]) ? 0.5 * zh + 0.5 * ((sc[i] - baseline.sc.mean) / baseline.sc.sd) : zh;
    return Math.round(Math.tanh(z / 2.2) * 100) / 100;
  });
  const r = (d: number) => (x: number) => (Number.isFinite(x) ? Math.round(x * d) / d : NaN);
  return {
    participantId,
    date: day.date,
    startMinute: 0,
    stepMinutes: 1,
    hr: hr.map(r(10)),
    sc: sc.map(r(1000)),
    movement: movement.map(r(100)),
    arousal,
    baseline,
    device,
    ...(simulated || day.signals.hr.simulated ? { simulated: true } : {}),
    ...(smoothMinutes ? { smoothMinutes } : {}),
    ...(ah ? { awakeMinutes: awake } : {}),
    ...(emotion ? { emotion } : {}),
  };
}

// ---------- store ----------
export function bundleToDump(b: PalaceBundle): StoreDump {
  const participants: ParticipantMeta[] = b.participants.map((p) => ({
    id: p.id,
    label: `Participant ${p.id}`,
    days: p.days.map((d) => d.date),
    ...(p.has_physio === undefined ? {} : { hasBody: p.has_physio }),
  }));
  const episodes: Episode[] = [];
  const signals: DaySignals[] = [];
  for (const day of b.days) {
    const pid = day.participant_id ?? b.participant;
    for (const e of day.episodes) {
      if (e.end <= e.start) continue;
      const ep = mapEpisode(e, day, pid, b.dataset.key ?? b.dataset.id);
      if (b.memories[ep.id]) ep.userMemory = b.memories[ep.id];
      episodes.push(ep);
    }
    const sig = mapSignals(day, pid, b.dataset.device, b.dataset.signalsSimulated, b.dataset.reflect);
    if (sig) signals.push(sig);
  }
  return { participants, episodes, signals };
}

/** A MemoryStore over Memory Palace data; `persist` stores "Save to Memory Palace". */
export function createPalaceStore(b: PalaceBundle, persist?: (episodeId: string, memory: UserMemory) => void): MemoryStore {
  const inner = createJsonStore(bundleToDump(b));
  const r = b.dataset.reflect;
  return {
    ...inner,
    ...(r?.min_minutes != null && r?.max_minutes != null ? { limits: { minMinutes: r.min_minutes, maxMinutes: r.max_minutes } } : {}),
    getProfile: (pid) => (pid === b.participant && b.profile ? b.profile : undefined),
    saveUserMemory(id, memory) {
      inner.saveUserMemory(id, memory);
      persist?.(id, memory);
    },
  };
}
