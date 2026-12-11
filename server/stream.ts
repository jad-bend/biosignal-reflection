/**
 * Films watched in any browser tab, recorded by the server from the Film Clock extension (extension/film-clock).
 *
 *   POST /api/stream/clock    from the extension, every second and on play / pause / seek:
 *                             {source, wall, t, paused, duration, rate, title, host}
 *                             a mark:   {..., mark: true, valence?, arousal?, answered?}
 *                             a scheduled question's answer: {..., label: true, due_film_s, shown, answered?, valence?, arousal?, missed}
 *   GET  /api/stream/clock    → {now, latest, age_ms, marks}            (the watcher page's "In a browser tab" mode)
 *   GET  /api/stream/session  → the session now running, for the extension's panel and its questions
 *   POST /api/stream/session  {action: 'start', pid, title, every, film_id?} | {action: 'baseline', minutes} | {action: 'end'}
 *
 * While a session runs, the server writes it as an ordinary watcher log (data/viewings/<id>.json, mode 'tab'), so the
 * export, the study console and everything downstream read it unchanged. Doing it here rather than in a page means a
 * full-screen film can hide every other window without the recording slowing down. Every report is also appended to
 * data/stream-clock/<date>.jsonl. All times are Date.now() on this computer: the same clock as Biosignal Live's `t`.
 */
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { newViewing, type ViewingLog } from '../src/core/viewing';
import { liveStatus } from './biosignal';

const DATA = path.join(process.cwd(), 'data');
const CLOCK_DIR = path.join(DATA, 'stream-clock');
const VIEWINGS = path.join(DATA, 'viewings');
const ACTIVE_FILE = path.join(CLOCK_DIR, 'active.json');
/** no report for this long while playing = the film stopped (tab closed, an ad, buffering) */
const STALE_MS = 3000;
const SCALE = 7;

export interface StreamSample {
  /** which video: the tab's host + path, so a preview playing elsewhere doesn't take over */
  source: string;
  wall: number;
  t: number;
  paused: boolean;
  duration: number | null;
  rate: number;
  title: string;
  host: string;
}

function keep(row: object) {
  const d = new Date();
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  fs.mkdirSync(CLOCK_DIR, { recursive: true });
  fs.appendFileSync(path.join(CLOCK_DIR, `${day}.jsonl`), JSON.stringify(row) + '\n');
}
const fmt = (s: number) => {
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(s % 60).padStart(2, '0')}`;
};
const r3 = (x: number) => Math.round(x * 1000) / 1000;

// ---------------- what the extension says (for the watcher page) ----------------

const bySource = new Map<string, StreamSample>();
const marks: Array<{ wall: number; t: number; source: string; valence: number | null; arousal: number | null; answered: number | null }> = [];

/** The film being watched: the source that played most recently (a paused film stays the film until another one plays). */
function current(): StreamSample | null {
  let best: StreamSample | null = null;
  for (const s of bySource.values()) {
    if (!best) best = s;
    else if (!s.paused && best.paused) best = s;
    else if (s.paused === best.paused && s.wall > best.wall) best = s;
  }
  return best;
}

// ---------------- the session being recorded ----------------

interface Active {
  log: ViewingLog;
  /** the video being followed, and where it was at its last report */
  source: string | null;
  last: { wall: number; t: number; playing: boolean; rate: number; host: string } | null;
  saved: number;
}
let active: Active | null = null;

function save(a: Active) {
  a.log.updated_at = new Date().toISOString();
  fs.mkdirSync(VIEWINGS, { recursive: true });
  fs.writeFileSync(path.join(VIEWINGS, `${a.log.viewing_id}.json`), JSON.stringify(a.log));
  a.saved = Date.now();
}
/** survive a dev-server restart: the running session is remembered on disk */
function remember() {
  fs.mkdirSync(CLOCK_DIR, { recursive: true });
  if (active) fs.writeFileSync(ACTIVE_FILE, JSON.stringify({ viewing_id: active.log.viewing_id }));
  else fs.rmSync(ACTIVE_FILE, { force: true });
}
function restore() {
  try {
    const { viewing_id } = JSON.parse(fs.readFileSync(ACTIVE_FILE, 'utf8')) as { viewing_id: string };
    const log = JSON.parse(fs.readFileSync(path.join(VIEWINGS, `${viewing_id}.json`), 'utf8')) as ViewingLog;
    if (log.finished) return remember();
    const c = log.clock.at(-1);
    active = { log, source: null, last: c ? { wall: c[0], t: c[1], playing: c[2] === 1, rate: 1, host: '' } : null, saved: Date.now() };
  } catch {
    /* nothing running */
  }
}
restore();

/** where the film is now, by its last report */
function filmNow(a: Active, wall = Date.now()): number {
  const l = a.last;
  if (!l) return 0;
  return l.playing ? l.t + ((wall - l.wall) / 1000) * l.rate : l.t;
}
const started = (a: Active) => a.log.events.length > 0;

function onReport(s: StreamSample) {
  const a = active;
  if (!a) return;
  const playing = !s.paused;
  // follow one video: the first that plays; switch only when the followed one has gone quiet or paused and another plays
  if (a.source !== s.source) {
    if (!playing) return;
    const free = !a.source || !a.last || !a.last.playing || Date.now() - a.last.wall > STALE_MS;
    if (!free) return;
    a.source = s.source;
  }
  const L = a.log;
  if (s.duration && !L.film.duration_s) L.film.duration_s = s.duration;
  let changed = false;
  if (!started(a)) {
    if (!playing) return;
    L.syncs.push({ wall_ms: s.wall, film_s: s.t, kind: 'start' });
    L.events.push({ wall_ms: s.wall, film_s: s.t, type: 'play', detail: `followed from ${s.host}, starting at ${fmt(s.t)}` });
    L.clock.push([s.wall, s.t, 1]);
    changed = true;
  } else {
    const was = a.last!;
    const predicted = filmNow(a, s.wall);
    const jumped = Math.abs(predicted - s.t) > 2;
    if (playing !== was.playing || jumped) {
      // close the old span where it was, open the new one where it is
      L.clock.push([s.wall, r3(predicted), was.playing ? 1 : 0], [s.wall, s.t, playing ? 1 : 0]);
      if (jumped) L.events.push({ wall_ms: s.wall, film_s: s.t, type: 'seek', detail: `${fmt(predicted)} → ${fmt(s.t)} in the film’s tab` });
      if (playing !== was.playing) L.events.push({ wall_ms: s.wall, film_s: s.t, type: playing ? 'play' : 'pause' });
      changed = true;
    } else L.clock.push([s.wall, s.t, playing ? 1 : 0]);
  }
  a.last = { wall: s.wall, t: s.t, playing, rate: s.rate || 1, host: s.host };
  if (changed || Date.now() - a.saved > 5000) save(a);
}

/** the film went quiet while playing (tab closed, an ad, buffering): count it as paused a second after its last report */
function checkStale() {
  const a = active;
  if (!a || !a.last || !a.last.playing || !started(a)) return;
  if (Date.now() - a.last.wall < STALE_MS) return;
  const wall = a.last.wall + 1000;
  const t = r3(filmNow(a, wall));
  a.log.clock.push([wall, t, 1], [wall, t, 0]);
  a.log.events.push({ wall_ms: wall, film_s: t, type: 'pause', detail: 'no word from the film’s tab (an ad, buffering, or the tab closed)' });
  a.last = { ...a.last, wall, t, playing: false };
  save(a);
}
// one timer, even when the dev server reloads this file
const G = globalThis as { __filmClockTimer?: ReturnType<typeof setInterval> };
if (G.__filmClockTimer) clearInterval(G.__filmClockTimer);
G.__filmClockTimer = setInterval(checkStale, 1000);
G.__filmClockTimer.unref?.();

function startSession(pid: string, title: string, every: number, filmId: string | null) {
  if (active) endSession();
  const film: ViewingLog['film'] = { title, file_name: '', file_size: 0, duration_s: 0 };
  if (filmId) film.film_id = filmId;
  const log = newViewing(pid, film, { label_every_min: every, pause_on_label: false, label_timeout_s: 45, label_scale: SCALE, mode: 'tab' });
  log.baseline = null;
  active = { log, source: null, last: null, saved: 0 };
  save(active);
  remember();
}
function endSession() {
  const a = active;
  if (!a) return null;
  checkStale();
  if (started(a)) {
    const now = Date.now();
    const t = r3(filmNow(a, now));
    if (a.last?.playing) a.log.clock.push([now, t, 1], [now, t, 0]);
    const dur = a.log.film.duration_s;
    a.log.events.push({ wall_ms: now, film_s: t, type: dur && t >= dur - 60 ? 'ended' : 'stop' });
  }
  a.log.finished = true;
  save(a);
  active = null;
  remember();
  return a.log.viewing_id;
}

/** What the extension's panel and its questions need to know. */
function summary() {
  const a = active;
  if (!a) return { active: false as const };
  const L = a.log;
  const every = L.settings.label_every_min * 60;
  const t = filmNow(a);
  const playing = !!a.last?.playing && Date.now() - a.last.wall < STALE_MS;
  const b = L.baseline;
  return {
    active: true as const,
    viewing_id: L.viewing_id,
    pid: L.pid,
    title: L.film.title,
    every_min: L.settings.label_every_min,
    started: started(a),
    film_s: Math.round(t * 10) / 10,
    duration_s: L.film.duration_s || null,
    playing,
    source: a.source,
    host: a.last?.host || null,
    age_ms: a.last ? Date.now() - a.last.wall : null,
    next_due_s: every > 0 ? (Math.floor(t / every) + 1) * every : null,
    asked: L.labels.map((l) => l.due_film_s),
    marks: L.marks.length,
    /** the newest answered mark: one under a minute old stands in for a scheduled question */
    last_rated_mark: L.marks.filter((m) => m.valence != null && m.answered_wall_ms).at(-1) ?? null,
    answered: L.labels.filter((l) => !l.missed && l.valence !== null).length,
    missed: L.labels.filter((l) => l.missed).length,
    baseline: b ? { from: b.from, to: b.to, left_s: Math.max(0, Math.round((b.to - Date.now()) / 1000)) } : null,
    biosignal: liveStatus(L.pid),
  };
}

// ---------------- http ----------------

function send(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}
async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}
const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
const rated = (x: unknown) => (typeof x === 'number' && x >= 1 && x <= SCALE ? x : null);

export async function handleStream(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (url.pathname === '/api/stream/session') {
    if (req.method === 'GET') return send(res, 200, summary()), true;
    if (req.method !== 'POST') return false;
    const b = await readJson(req);
    if (b.action === 'start') {
      const pid = typeof b.pid === 'string' ? b.pid.trim() : '';
      const title = typeof b.title === 'string' ? b.title.trim() : '';
      if (!/^[\w.-]+$/.test(pid)) return send(res, 400, { error: 'Participant ID: letters, numbers, - _ . only' }), true;
      if (!title) return send(res, 400, { error: 'Which film?' }), true;
      const every = Math.max(0, Math.min(60, num(b.every) ?? 0));
      startSession(pid, title, every, typeof b.film_id === 'string' && b.film_id ? b.film_id : null);
      return send(res, 200, summary()), true;
    }
    if (b.action === 'baseline') {
      if (!active) return send(res, 400, { error: 'No session running' }), true;
      const minutes = Math.max(0.5, Math.min(10, num(b.minutes) ?? 5));
      active.log.baseline = { from: Date.now(), to: Date.now() + minutes * 60_000 };
      save(active);
      return send(res, 200, summary()), true;
    }
    if (b.action === 'end') return send(res, 200, { ended: endSession() }), true;
    return send(res, 400, { error: 'action: start, baseline or end' }), true;
  }

  if (url.pathname !== '/api/stream/clock') return false;
  if (req.method === 'POST') {
    const b = await readJson(req);
    const wall = num(b.wall);
    const t = num(b.t);
    if (wall === null || t === null || typeof b.source !== 'string') return send(res, 400, { error: 'wall, t and source are needed' }), true;
    const s: StreamSample = {
      source: b.source.slice(0, 200),
      wall,
      t,
      paused: !!b.paused,
      duration: num(b.duration),
      rate: num(b.rate) ?? 1,
      title: String(b.title ?? '').slice(0, 200),
      host: String(b.host ?? '').slice(0, 100),
    };
    if (b.mark) {
      const m = { wall, t, source: s.source, valence: rated(b.valence), arousal: rated(b.arousal), answered: num(b.answered) };
      marks.push(m);
      keep({ ...s, mark: true, valence: m.valence, arousal: m.arousal, answered: m.answered });
      if (active) {
        // the film's own time when the mark came from the followed video, else where the clock says the film was
        const film_s = s.source === active.source && t >= 0 ? t : filmNow(active, wall);
        active.log.marks.push({ wall_ms: wall, film_s: r3(film_s), valence: m.valence, arousal: m.arousal, answered_wall_ms: m.answered });
        save(active);
      }
    } else if (b.label) {
      const row = {
        due_film_s: num(b.due_film_s) ?? 0,
        shown_wall_ms: num(b.shown) ?? wall,
        answered_wall_ms: num(b.answered),
        valence: rated(b.valence),
        arousal: rated(b.arousal),
        missed: !!b.missed,
      };
      keep({ ...s, label: true, ...row });
      if (active && !active.log.labels.some((l) => l.due_film_s === row.due_film_s)) {
        active.log.labels.push(row);
        // an answer also answers the marks made while the question was open
        if (!row.missed && row.valence !== null)
          for (const m of active.log.marks)
            if (m.valence == null && m.wall_ms >= row.shown_wall_ms - 2000) Object.assign(m, { valence: row.valence, arousal: row.arousal, answered_wall_ms: row.answered_wall_ms });
        save(active);
      }
    } else {
      bySource.set(s.source, s);
      keep(s);
      onReport(s);
    }
    // forget sources not heard from in 10 minutes (closed tabs)
    for (const [k, v] of bySource) if (Date.now() - v.wall > 600_000) bySource.delete(k);
    return send(res, 200, { ok: true }), true;
  }
  if (req.method === 'GET') {
    const latest = current();
    const since = Number(url.searchParams.get('marks_since') ?? 0);
    return send(res, 200, { now: Date.now(), latest, age_ms: latest ? Date.now() - latest.wall : null, marks: marks.filter((m) => m.wall > since) }), true;
  }
  return false;
}
