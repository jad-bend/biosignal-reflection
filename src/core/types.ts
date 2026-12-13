/**
 * Episode data model the reflection layer reads.
 *
 * Memory Palace data is mapped onto these types by src/core/palace.ts; the
 * agents only ever see this model.
 */

/** One self-report on the Memory Palace scales. */
export interface AffectReport {
  /** Short label shown in the UI, e.g. "Low", "Stressed". */
  label: string;
  /** 1 = unpleasant … 5 = pleasant */
  feeling: number;
  /** 1 = calm … 5 = excited */
  energy: number;
  /** 1–5, may be fractional (mean of items), shown as "2.8 / 5". Absent when only valence and arousal were rated. */
  positive?: number;
  /** 1–5, may be fractional */
  negative?: number;
}

export type EpisodeKind = 'work' | 'home' | 'social' | 'leisure' | 'commute' | 'recalled';

/**
 * recalled+checkin: reported at night AND checked in during the moment.
 * recalled-only:    reported at night only (grey blocks in Memory Palace).
 * checkin-only:     checked in during the moment, not recalled that night (DAPPER esm_only).
 * recorded:         segmented from a camera/microphone recording, no reports (EgoLife).
 * detected:         found from sensors/calendar, no reports (dashed blocks).
 */
export type EpisodeSource = 'recalled+checkin' | 'recalled-only' | 'checkin-only' | 'recorded' | 'detected';

/** Memory Palace's recall flags (remembered vs in the moment), from its data pipeline. */
export interface RecallFlags {
  /** negative affect up by ≥1, or feeling down by ≥1 */
  amplified_negative: boolean;
  /** the reverse: negative affect down by ≥1, or feeling up by ≥1 */
  softened: boolean;
  /** energy up by ≥1 */
  amplified_arousal: boolean;
  /** energy down by ≥1 */
  dampened_arousal: boolean;
}

export interface Episode {
  id: string;
  participantId: string;
  /** YYYY-MM-DD */
  date: string;
  /** HH:MM, local time */
  start: string;
  end: string;
  /** "Coursework · Department" */
  title: string;
  activity: string;
  place: string;
  people: string[];
  kind: EpisodeKind;
  /** Memory Palace's finer category (work, learning, meal, exercise, …), when known. */
  category?: string;
  source: EpisodeSource;
  /** Short description; Memory Palace generates it (labelled GENERATED). */
  description: string;
  descriptionGenerated: boolean;
  /**
   * The person's own description and sketch, saved from a reflection (flow v3).
   * The generated `description` above is kept unchanged alongside it.
   */
  userMemory?: UserMemory;
  /** In-the-moment check-in, if any. */
  checkin?: AffectReport;
  /** End-of-day recall ("Remembered that night"), if any. */
  nightRecall?: AffectReport;
  /** Memory Palace's recall flags; the chips use these when present. */
  recallFlags?: RecallFlags;
  /** Frames from a camera recording of the moment, "HH:MM:SS" local time + an image URL. */
  keyframes?: Array<{ time: string; src: string; caption?: string }>;
  /** What was said during the moment (English), from a microphone recording. */
  transcript?: Array<{ time: string; speaker: string; text: string }>;
  /**
   * Memory hierarchy (pilot: day → film → event). 'container' moments (a whole film) hold
   * 'event' moments and are never reflected on themselves. Absent = an ordinary moment.
   */
  level?: 'container' | 'event';
  /** The container this moment belongs to (e.g. the film), when it has one. */
  parentId?: string;
  /** The film this moment is from (pilot). */
  film?: FilmInfo;
  /** Where the moment sits in the film, in seconds from its start (pilot). */
  filmPosition?: { start_s: number; end_s: number };
  /** A video clip of the whole moment (pilot, public-domain films only). */
  clip?: string;
  /** The film file is on hand, so a still or short clip can be cut at any film time in the moment (pilot). */
  canCut?: boolean;
}

export interface FilmInfo {
  title: string;
  year?: number;
  /** 'public-domain' (1930s films, screen shown) or 'movienet' (screen masked) */
  source?: string;
  /** the film's own frames are masked out of the screen recording */
  masked?: boolean;
}

/** What the researchers entered about a participant, for choosing moments (pilot). */
export interface ParticipantProfile {
  /** free text, e.g. personality notes from the intake */
  summary?: string;
  /** named scores, e.g. Big Five from a questionnaire */
  traits?: Record<string, number | string>;
  [k: string]: unknown;
}

/** Which moments can be reflected on, when a dataset sets its own limits (pilot film events are short). */
export interface ReflectLimits {
  minMinutes: number;
  maxMinutes: number;
}

export interface UserMemory {
  description: string;
  /** revised sketch, [t_sec from episode start, intensity 0..1] */
  sketch: Array<[number, number]>;
  session_id: string;
  saved_at: string;
}

/**
 * Per-day body signals on a fixed grid. Real recordings have gaps: a minute with
 * no valid heart rate is NaN (sliceSignals skips it), and `sc` / `movement` may
 * be NaN on their own. A day without skin conductance has baseline.sc.sd = 0.
 */
export interface DaySignals {
  participantId: string;
  date: string;
  /** Minute of day of the first sample. */
  startMinute: number;
  stepMinutes: number;
  /** Heart rate, bpm */
  hr: number[];
  /** Skin conductance, µS */
  sc: number[];
  /** Movement, m/s² */
  movement: number[];
  /** Arousal band, −1 (calm) … +1 (activated), derived from HR + SC */
  arousal: number[];
  /** Person's own baseline (awake, at rest) used for "relative to you". */
  baseline: {
    hr: { mean: number; sd: number };
    sc: { mean: number; sd: number };
    movement: { mean: number; sd: number };
  };
  /** Where the signal comes from, shown on evidence cards. */
  device: string;
  /** The signals were simulated (e.g. from video), not measured by a body sensor. */
  simulated?: boolean;
  /** Smoothing of the body curve in minutes (default 7; short film events need less). */
  smoothMinutes?: number;
  /** Minutes of the day whose heart rate counts as the person's usual (default 07:00 to 23:00). */
  awakeMinutes?: [number, number];
  /** Arousal and valence per minute estimated from the heart (pilot: the emotion models), 1..5, NaN where none. */
  emotion?: EmotionEstimate;
}

/** The emotion models' per-minute estimate on the day's grid (same startMinute and stepMinutes as the heart rate). */
export interface EmotionEstimate {
  /** 1 calm … 5 excited */
  arousal: number[];
  /** 1 unpleasant … 5 pleasant (NaN throughout unless the person has their own models) */
  valence: number[];
  /** models chosen for this person by testing on their earlier ratings (calibrated, or the general one when that was best) */
  personal: boolean;
  /** how far to trust each, in words, from processing */
  trust: { arousal: string; valence: string };
  /** model files, for the record */
  models: string;
}

export interface ParticipantMeta {
  id: string;
  label: string;
  /** YYYY-MM-DD, in order */
  days: string[];
  /** Has body signals (wristband/ring) at all; shown in the participant picker. */
  hasBody?: boolean;
}

/**
 * View of Memory Palace. The agents only ever read through this; the one write
 * is the person saving their own description and sketch at the end of a reflection.
 */
export interface MemoryStore {
  listParticipants(): ParticipantMeta[];
  listEpisodes(participantId: string, date: string): Episode[];
  getEpisode(id: string): Episode | undefined;
  getDaySignals(participantId: string, date: string): DaySignals | undefined;
  /** "Save to Memory Palace": the person's own words and sketch for one episode. */
  saveUserMemory(episodeId: string, memory: UserMemory): void;
  /** The dataset's own limits on which moments can be reflected on (else CONFIG.selector). */
  limits?: ReflectLimits;
  /** Researcher-entered profile of the participant, if any. */
  getProfile?(participantId: string): ParticipantProfile | undefined;
}

export function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

export function fromMinutes(min: number): string {
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function durationMinutes(ep: Pick<Episode, 'start' | 'end'>): number {
  return toMinutes(ep.end) - toMinutes(ep.start);
}
