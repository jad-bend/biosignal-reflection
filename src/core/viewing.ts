/**
 * One viewing of a film in the movie-watching app (watch.html): the film-time ↔
 * wall-clock mapping, playback events, the emotion labels every N minutes, "that
 * moment" marks, the sync flashes and the resting baseline before the film.
 * The film either plays in the app (mode "here") or on any other screen, such as a
 * streaming site (mode "elsewhere"): then the film clock comes from the viewer
 * pressing start / pause / resume in the app, corrected by hand if it drifts. Wall clock is unix milliseconds, the same
 * clock as the watch export (memory-palace/docs/WATCH_FORMAT.md), so heart rate
 * joins on it directly. The sync flash + beep also appears in the Zoom recording.
 *
 * Pure and framework-free: the app writes it, the film pipeline and the
 * reflection read it.
 */
export interface ViewingLog {
  version: 1;
  viewing_id: string;
  pid: string;
  /** film_id: the indexed film (data/films/<id>), when chosen from the library */
  film: { title: string; file_name: string; file_size: number; duration_s: number; film_id?: string };
  created_at: string;
  /** label_scale: answers run 1..label_scale (older logs: 5); mode: where the film played (older logs: here) */
  settings: { label_every_min: number; pause_on_label: boolean; label_timeout_s: number; label_scale?: 5 | 7; mode?: 'here' | 'elsewhere' | 'tab' };
  /** the resting baseline before the film (wall ms), if done in the app */
  baseline?: { from: number; to: number } | null;
  /** [wall_ms, film_s, playing 0|1], about once a second while the app is open */
  clock: Array<[number, number, 0 | 1]>;
  events: Array<{ wall_ms: number; film_s: number; type: ViewingEventType; detail?: string }>;
  labels: Label[];
  /** moments they marked; marking always asks the two 1–7 questions about it (null = not answered) */
  marks: Array<{ wall_ms: number; film_s: number; valence?: number | null; arousal?: number | null; answered_wall_ms?: number | null }>;
  syncs: Array<{ wall_ms: number; film_s: number; kind: 'start' | 'manual' }>;
  finished: boolean;
  updated_at: string;
}

/** ended = the film reached its end; stop = the viewer pressed End before that */
export type ViewingEventType = 'play' | 'pause' | 'seek' | 'ended' | 'stop' | 'rate' | 'fullscreen' | 'exit_fullscreen' | 'hidden' | 'visible';

export interface Label {
  /** film time the prompt was due (every N minutes of film) */
  due_film_s: number;
  shown_wall_ms: number;
  answered_wall_ms: number | null;
  /** 1 unpleasant … label_scale pleasant */
  valence: number | null;
  /** 1 calm … label_scale excited */
  arousal: number | null;
  /** prompt timed out unanswered */
  missed: boolean;
}

export function newViewing(pid: string, film: ViewingLog['film'], settings: ViewingLog['settings']): ViewingLog {
  const now = new Date();
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
  const slug = film.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'film';
  return {
    version: 1,
    viewing_id: `${pid.replace(/[^\w.-]/g, '')}_${slug}_${stamp}`,
    pid,
    film,
    created_at: now.toISOString(),
    settings,
    clock: [],
    events: [],
    labels: [],
    marks: [],
    syncs: [],
    finished: false,
    updated_at: now.toISOString(),
  };
}

/** Film time at a wall-clock moment, if the film was playing then (interpolated between clock samples). */
export function filmTimeAt(log: Pick<ViewingLog, 'clock'>, wallMs: number): number | null {
  const c = log.clock;
  for (let i = 0; i < c.length - 1; i++) {
    const [w0, f0, p0] = c[i];
    const [w1, f1] = c[i + 1];
    if (wallMs < w0 || wallMs > w1) continue;
    if (!p0) return null;
    // a jump bigger than the wall time passed means a seek happened in between: no mapping
    const df = f1 - f0;
    const dw = (w1 - w0) / 1000;
    if (Math.abs(df - dw) > 2) return null;
    return f0 + (wallMs - w0) / 1000;
  }
  return null;
}

/**
 * Wall-clock spans when each part of the film played: [{film_from, film_to, wall_from}].
 * Contiguous runs of playing samples; a seek or pause starts a new span. Use it to
 * cut the watch heart rate for a scene: wall = wall_from + (film_t − film_from) · 1000.
 */
export function playSpans(log: Pick<ViewingLog, 'clock'>): Array<{ film_from: number; film_to: number; wall_from: number; wall_to: number }> {
  const out: Array<{ film_from: number; film_to: number; wall_from: number; wall_to: number }> = [];
  const c = log.clock;
  let cur: (typeof out)[number] | null = null;
  for (let i = 0; i < c.length; i++) {
    const [w, f, p] = c[i];
    const prev = c[i - 1];
    const continuous = cur && prev && prev[2] && p && Math.abs(f - prev[1] - (w - prev[0]) / 1000) <= 2;
    if (p && continuous) {
      cur!.film_to = f;
      cur!.wall_to = w;
    } else if (p) {
      cur = { film_from: f, film_to: f, wall_from: w, wall_to: w };
      out.push(cur);
    } else cur = null;
  }
  return out.filter((s) => s.film_to > s.film_from);
}

/** First wall-clock time a given film time was played (null if it never was). */
export function wallAt(log: Pick<ViewingLog, 'clock'>, filmS: number): number | null {
  for (const s of playSpans(log)) if (filmS >= s.film_from && filmS <= s.film_to) return s.wall_from + (filmS - s.film_from) * 1000;
  return null;
}
