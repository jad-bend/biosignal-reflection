/**
 * Episode data model the reflection layer reads.
 *
 * This is OUR guess at Memory Palace's model, based on what its UI shows.
 * When the teammate's code arrives, write an adapter that maps their objects
 * onto these types (see memoryPalace.ts) rather than changing the agents.
 */

/** One self-report on the Memory Palace scales. */
export interface AffectReport {
  /** Short label shown in the UI, e.g. "Low", "Stressed". */
  label: string;
  /** 1 = unpleasant … 5 = pleasant */
  feeling: number;
  /** 1 = calm … 5 = excited */
  energy: number;
  /** 1–5, may be fractional (mean of items), shown as "2.8 / 5" */
  positive: number;
  /** 1–5, may be fractional */
  negative: number;
}

export type EpisodeKind = 'work' | 'home' | 'social' | 'leisure' | 'commute' | 'recalled';

/**
 * recalled+checkin: reported at night AND checked in during the moment.
 * recalled-only:    reported at night only (grey blocks in Memory Palace).
 * detected:         found from sensors/calendar, no reports (dashed blocks).
 */
export type EpisodeSource = 'recalled+checkin' | 'recalled-only' | 'detected';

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
}

export interface UserMemory {
  description: string;
  /** revised sketch, [t_sec from episode start, intensity 0..1] */
  sketch: Array<[number, number]>;
  session_id: string;
  saved_at: string;
}

/** Per-day body signals on a fixed grid. */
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
}

export interface ParticipantMeta {
  id: string;
  label: string;
  /** YYYY-MM-DD, in order */
  days: string[];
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
