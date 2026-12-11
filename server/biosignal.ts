/**
 * Biosignal Live's recordings on this computer: ~/BiosignalLive/recordings/<pid>/<date_time>_<label>/
 * (hr.csv, ppg.csv, accel.csv, ratings.csv, events.csv, battery.csv, wrist.csv, session.json; t = unix ms on this
 * computer's clock, the same clock as the Film Clock extension and the viewing logs). Set BIOSIGNAL_LIVE_DIR to look elsewhere.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ID = /^[\w.-]+$/;
export const RECORDINGS = process.env.BIOSIGNAL_LIVE_DIR ?? path.join(os.homedir(), 'BiosignalLive', 'recordings');
/** Biosignal Live's folder name for a participant id */
const safePid = (pid: string) => pid.trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 60);
export function recordingDirs(pid?: string | null): string[] {
  if (!fs.existsSync(RECORDINGS)) return [];
  const pids = pid ? [safePid(pid)] : fs.readdirSync(RECORDINGS).filter((d) => fs.statSync(path.join(RECORDINGS, d)).isDirectory());
  return pids.flatMap((p) => {
    const d = path.join(RECORDINGS, p);
    return fs.existsSync(d) ? fs.readdirSync(d).map((x) => path.join(d, x)).filter((x) => fs.existsSync(path.join(x, 'session.json'))) : [];
  });
}
export function readCsv(f: string): { cols: string[]; rows: string[][] } {
  if (!fs.existsSync(f)) return { cols: [], rows: [] };
  const [head = '', ...lines] = fs.readFileSync(f, 'utf8').split(/\r?\n/);
  return { cols: head.split(','), rows: lines.filter(Boolean).map((l) => l.split(',')) };
}
/** Biosignal Live's 5-minute ratings (1–7, answered at unix ms), for a person. */
export function loadRatings(pid: string): Array<{ t: number; shown: number; valence: number; arousal: number }> {
  return recordingDirs(pid).flatMap((d) => {
    const { cols, rows } = readCsv(path.join(d, 'ratings.csv'));
    const i = (k: string) => cols.indexOf(k);
    return rows
      .filter((r) => r[i('status')] === 'answered')
      .map((r) => ({ t: Number(r[i('answered')]), shown: Number(r[i('shown')] || r[i('scheduled')]), valence: Number(r[i('valence')]), arousal: Number(r[i('arousal')]) }))
      .filter((r) => Number.isFinite(r.t) && r.valence >= 1 && r.arousal >= 1);
  });
}

/** A person's Biosignal Live recordings, newest first: what the console shows under "Add a film". */
export function recordingsFor(pid: string) {
  return recordingDirs(pid)
    .map((d) => {
      let j: { label?: string; started?: number; duration_s?: number; rows?: Record<string, number>; watch_at_start?: { name?: string } } = {};
      try {
        j = JSON.parse(fs.readFileSync(path.join(d, 'session.json'), 'utf8'));
      } catch {
        /* a recording still being written has no complete session.json yet */
      }
      return { folder: d, label: j.label ?? path.basename(d), started: j.started ?? null, duration_s: j.duration_s ?? null, hr: j.rows?.hr ?? null, ratings: j.rows?.ratings ?? null, watch: j.watch_at_start?.name ?? null };
    })
    .sort((a, b) => (b.started ?? 0) - (a.started ?? 0));
}

export function liveStatus(pid: string): { recording: boolean; label: string | null; bpm: number | null; age_ms: number | null; battery: string | null; on_wrist: string | null } {
  const none = { recording: false, label: null, bpm: null, age_ms: null, battery: null, on_wrist: null };
  if (!ID.test(pid)) return none;
  const d = recordingDirs(pid).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
  if (!d) return none;
  const meta = JSON.parse(fs.readFileSync(path.join(d, 'session.json'), 'utf8')) as { label: string; stopped?: number };
  // the last ~2 KB of hr.csv is enough for the latest row
  const f = path.join(d, 'hr.csv');
  let last: string[] | null = null;
  if (fs.existsSync(f)) {
    const size = fs.statSync(f).size;
    const fd = fs.openSync(f, 'r');
    const buf = Buffer.alloc(Math.min(2048, size));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    fs.closeSync(fd);
    const lines = buf.toString('utf8').trim().split(/\r?\n/);
    last = lines.at(-1)?.split(',') ?? null;
  }
  const t = last ? Number(last[0]) : NaN;
  const bpm = last ? Number(last[2]) : NaN;
  const ok = Number.isFinite(t) && bpm > 25 && Number(last?.[3]) >= 0;
  const bat = readCsv(path.join(d, 'battery.csv')).rows.at(-1)?.[2] ?? null;
  const wr = readCsv(path.join(d, 'wrist.csv')).rows.at(-1)?.[2] ?? null;
  return { recording: !meta.stopped, label: meta.label, bpm: ok ? bpm : null, age_ms: Number.isFinite(t) ? Date.now() - t : null, battery: bat, on_wrist: wr };
}
