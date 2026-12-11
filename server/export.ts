/**
 * Pack one viewing into a folder + zip for the agent web app: the raw recordings and the same data aligned on film time.
 *   POST /api/export {pid, viewing_id?}   → {folder, zip, counts}   (newest viewing of that participant when no id is given)
 *
 * data/exports/<pid>_<title>_<stamp>/
 *   README.txt
 *   watcher_log.json            the watcher page's log (film clock samples, pauses, skips, marks, its questions)
 *   film_clock.jsonl            the Film Clock extension's reports in that window (browser-tab films only)
 *   biosignal-live/<recording>/ Biosignal Live's folder(s) that overlap the viewing, copied whole
 *   aligned/heart_rate.csv      wall_ms, local_time, film_s, bpm, status, phase (rest | film)   (film_s empty while paused or resting;
 *                               rows where the watch had no reading are left out, they stay in the raw copy)
 *   aligned/self_report.csv     source, wall_ms, local_time, film_s, valence, arousal, scale
 *   aligned/film_events.csv     wall_ms, local_time, film_s, type, detail
 *
 * Every time is unix ms on this computer's clock: Biosignal Live's `t`, the watcher and the extension all use it,
 * so rows line up directly; film_s comes from the session's film clock samples (filmTimeAt in src/core/viewing.ts).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { filmTimeAt, type ViewingLog } from '../src/core/viewing';
import { recordingsFor } from './biosignal';

const DATA = path.join(process.cwd(), 'data');
const OUT = path.join(DATA, 'exports');
const VIEWINGS = path.join(DATA, 'viewings');

function loadViewings(pid: string): ViewingLog[] {
  if (!fs.existsSync(VIEWINGS)) return [];
  return fs
    .readdirSync(VIEWINGS)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(VIEWINGS, f), 'utf8')) as ViewingLog)
    .filter((v) => v.pid === pid);
}

const local = (ms: number) => {
  const d = new Date(ms);
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
};
const csvCell = (x: unknown) => {
  const s = x === null || x === undefined ? '' : String(x);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csv = (head: string[], rows: unknown[][]) => [head.join(','), ...rows.map((r) => r.map(csvCell).join(','))].join('\n') + '\n';
function readCsv(f: string): Array<Record<string, string>> {
  if (!fs.existsSync(f)) return [];
  const [head = '', ...lines] = fs.readFileSync(f, 'utf8').split(/\r?\n/).filter(Boolean);
  const cols = head.split(',');
  return lines.map((l) => Object.fromEntries(l.split(',').map((v, i) => [cols[i], v])));
}
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'film';

export function exportSession(pid: string, viewingId?: string | null) {
  const logs = loadViewings(pid).filter((v) => v.pid === pid && v.clock.length);
  const last = (v: (typeof logs)[number]) => v.clock.at(-1)![0];
  const log = viewingId ? logs.find((v) => v.viewing_id === viewingId) : [...logs].sort((a, b) => last(b) - last(a))[0];
  if (!log) throw new Error(`No watcher log for ${pid}`);
  // the window: from the resting baseline (if one was taken before the film) to the last film clock sample
  const rest = log.baseline ?? null;
  const from = Math.min(log.clock[0][0], rest?.from ?? Infinity);
  const to = last(log);
  const phase = (t: number) => (rest && t >= rest.from && t <= rest.to ? 'rest' : 'film');
  const filmAt = (wall: number) => {
    const f = filmTimeAt(log, wall);
    return f === null ? null : Math.round(f * 1000) / 1000;
  };

  const stamp = local(from).slice(0, 16).replace(/[-: ]/g, '');
  const dir = path.join(OUT, `${pid}_${slug(log.film.title)}_${stamp}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, 'aligned'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'watcher_log.json'), JSON.stringify(log, null, 1));

  // the extension's reports in the window (a minute either side)
  const clockDir = path.join(DATA, 'stream-clock');
  const clockRows = fs.existsSync(clockDir)
    ? fs
        .readdirSync(clockDir)
        .filter((f) => f.endsWith('.jsonl'))
        .flatMap((f) => fs.readFileSync(path.join(clockDir, f), 'utf8').split('\n').filter(Boolean))
        .filter((l) => {
          try {
            const w = JSON.parse(l).wall as number;
            return w >= from - 60_000 && w <= to + 60_000;
          } catch {
            return false;
          }
        })
    : [];
  if (clockRows.length) fs.writeFileSync(path.join(dir, 'film_clock.jsonl'), clockRows.join('\n') + '\n');

  // Biosignal Live recordings that overlap the viewing
  const recs = recordingsFor(pid).filter((r) => r.started !== null && r.started <= to && r.started + (r.duration_s ?? 24 * 3600) * 1000 >= from);
  const hr: unknown[][] = [];
  const reports: unknown[][] = [];
  for (const r of recs) {
    fs.cpSync(r.folder, path.join(dir, 'biosignal-live', path.basename(r.folder)), { recursive: true });
    for (const row of readCsv(path.join(r.folder, 'hr.csv'))) {
      const t = Number(row.t);
      // the watch's "no reading" rows (no skin contact yet, or 0 bpm) stay in the raw copy only
      if (t >= from && t <= to && Number(row.bpm) > 25 && Number(row.status) >= 0) hr.push([t, local(t), filmAt(t), row.bpm, row.status, phase(t)]);
    }
    for (const row of readCsv(path.join(r.folder, 'ratings.csv'))) {
      const t = Number(row.answered || row.shown || row.scheduled);
      if (Number.isFinite(t) && t >= from - 60_000 && t <= to + 60_000)
        reports.push(['biosignal_live', t, local(t), filmAt(t), row.status === 'answered' ? row.valence : '', row.status === 'answered' ? row.arousal : '', 7]);
    }
  }
  const scale = log.settings.label_scale ?? 5;
  for (const l of log.labels) {
    const t = l.answered_wall_ms ?? l.shown_wall_ms;
    reports.push([l.missed ? 'watcher_question_missed' : 'watcher_question', t, local(t), filmAt(t) ?? l.due_film_s, l.valence, l.arousal, scale]);
  }
  for (const m of log.marks) reports.push(['mark', m.wall_ms, local(m.wall_ms), Math.round(m.film_s * 1000) / 1000, m.valence ?? '', m.arousal ?? '', scale]);
  reports.sort((a, b) => (a[1] as number) - (b[1] as number));

  fs.writeFileSync(path.join(dir, 'aligned', 'heart_rate.csv'), csv(['wall_ms', 'local_time', 'film_s', 'bpm', 'status', 'phase'], hr));
  fs.writeFileSync(path.join(dir, 'aligned', 'self_report.csv'), csv(['source', 'wall_ms', 'local_time', 'film_s', 'valence', 'arousal', 'scale'], reports));
  fs.writeFileSync(
    path.join(dir, 'aligned', 'film_events.csv'),
    csv(
      ['wall_ms', 'local_time', 'film_s', 'type', 'detail'],
      [
        ...(rest ? [[rest.from, local(rest.from), '', 'rest_start', 'resting baseline before the film'], [rest.to, local(rest.to), '', 'rest_end', '']] : []),
        ...log.events.map((e) => [e.wall_ms, local(e.wall_ms), e.film_s, e.type, e.detail ?? '']),
      ].sort((a, b) => (a[0] as number) - (b[0] as number)),
    ),
  );
  const counts = { heart_rate_rows: hr.length, self_reports: reports.length, marks: log.marks.length, film_events: log.events.length, film_clock_rows: clockRows.length, biosignal_live_recordings: recs.length };
  fs.writeFileSync(
    path.join(dir, 'README.txt'),
    [
      `${pid} watching ${log.film.title}`,
      `from ${local(from)} to ${local(to)} (this computer's clock); film played in: ${log.settings.mode ?? 'here'}`,
      '',
      'All times are unix ms on the same computer clock (Biosignal Live, the watcher page, the Film Clock extension).',
      'film_s is where the film was at that moment; empty while it was paused.',
      rest ? `Resting baseline: ${local(rest.from)} to ${local(rest.to)} (heart_rate.csv phase = rest).` : 'No resting baseline was taken in the Film Clock panel.',
      '',
      ...Object.entries(counts).map(([k, v]) => `${k}: ${v}`),
      recs.length ? '' : 'No Biosignal Live recording overlapped this viewing (was it recording, with the same participant ID?).',
    ].join('\n') + '\n',
  );
  const zip = `${dir}.zip`;
  fs.rmSync(zip, { force: true });
  // --norsrc / --noextattr: no Mac-only ._ files in the zip
  execFileSync('ditto', ['-c', '-k', '--norsrc', '--noextattr', '--noacl', '--keepParent', dir, zip]);
  return { folder: path.relative(process.cwd(), dir), zip: path.relative(process.cwd(), zip), counts };
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

export async function handleExport(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (url.pathname !== '/api/export' || req.method !== 'POST') return false;
  res.setHeader('Content-Type', 'application/json');
  try {
    const b = await readJson(req);
    if (typeof b.pid !== 'string' || !/^[\w.-]+$/.test(b.pid)) throw new Error('Which participant?');
    res.end(JSON.stringify(exportSession(b.pid, typeof b.viewing_id === 'string' ? b.viewing_id : null)));
  } catch (e) {
    res.statusCode = 400;
    res.end(JSON.stringify({ error: (e as Error).message }));
  }
  return true;
}
