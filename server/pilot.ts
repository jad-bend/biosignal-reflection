/**
 * Pilot uploads and processing, for the researcher page (?view=researcher). Mounted from server/api.ts.
 *
 *   GET    /api/pilot/overview                         → participants, their days, and each day's processing state
 *   GET    /api/pilot/day?pid&date                     → { form, files, status, profile } for one study day
 *   POST   /api/pilot/day                              → { form, profile }: save what the researcher entered
 *   GET    /api/pilot/viewing?pid&date&n               → what film n's uploaded viewing export holds (pilot/viewing.py)
 *   GET    /api/pilot/movienet?pid&date&n&id           → what film n's MovieNet data holds (uploaded, or else found by
 *                                                        its IMDb ID in the local MovieNet copy; pilot/movienet.py)
 *   GET    /api/pilot/zoom?pid&date&name&tz            → what pilot/zoom.py finds in an uploaded Zoom recording: its
 *                                                        layout, Zoom's timestamp and when it started
 *   GET    /api/pilot/zoom/preview?pid&date&name       → that check's preview.jpg (the boxes drawn on one frame)
 *                                                        (both take &from=<pid>/<date> for a recording used from another upload)
 *   GET    /api/pilot/transcript?pid&date&name[&from]  → what pilot/transcript.py reads in a call's transcript: its
 *                                                        speakers, span, and which speaker is likely the participant
 *   GET    /api/pilot/shared?pid&date                  → Zoom recordings and transcripts in other uploads, to use here
 *                                                        too (a group call recorded once, under one participant)
 *   GET    /api/pilot/upload?pid&date&kind&name&size   → { received }: how much of a file is already here (resume)
 *   POST   /api/pilot/upload?pid&date&kind&name&size&offset   body = the next chunk → { received }
 *   DELETE /api/pilot/file?pid&date&kind&name          → remove a file uploaded by mistake
 *   POST   /api/pilot/process                          → { pid, date }: start memory-palace/tools/process_pilot_day.py
 *                                                        { pid, date, only: 'body' }: heart rate only (keeps the moments,
 *                                                        speech and frames; nothing goes to OpenAI)
 *                                                        { pid, only: 'body', all: true }: that, for each processed upload
 *                                                        of the participant in turn (a queued one shows "waiting")
 *
 * Profiles, across all of a participant's sessions (?view=profiles):
 *   GET    /api/pilot/profiles                         → every participant's profile, and whether they have study days
 *   POST   /api/pilot/survey?name[&with=id]              body = the participant survey's Qualtrics export (the .zip
 *                                                        Qualtrics gives, or its .csv) → what memory-palace/pilot/survey.py
 *                                                        reads from it together with the exports named in `with` (the
 *                                                        other export of the same data: choice text or numbers), and
 *                                                        the ids of all of them
 *   POST   /api/pilot/survey/save                      → { ids }: write those participants' profiles
 *   POST   /api/pilot/profile                          → { pid, summary }: the researcher's own notes on a participant
 *
 * Kinds: viewing1..viewing4 (each film's viewing export: the .zip, or its files one by one), zoom (the Zoom recording),
 * transcript (the call's transcript from Zoom, .txt or .vtt) and webcam (optional). The form's shared list names files
 * of another upload this one uses too ({ kind, from: '<pid>/<date>', name }); processing reads them where they are. Files go to <data>/pilot/raw/<pid>/<date>/<kind>/<name> (a ".part" file until complete); processing state is
 * <data>/pilot/interim/<pid>/<date>/status.json, written by the Python side. The participant profile goes to
 * <data>/datasets/pilot/profiles/<pid>.json, where the pick agent reads it: the researcher's notes ("summary") and the
 * baseline survey's scores ("baseline", "traits"). Survey exports are kept in <data>/pilot/surveys/; a column map for
 * items worded differently can go in <data>/pilot/survey_columns.json. All of <data> is gitignored.
 * Uploads come in chunks, so a large recording survives a dropped connection or a reload: the page asks how much
 * arrived and continues from there.
 */
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { palaceConfig, serveFile } from './palace';

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const DATE = /^\d{4}-\d\d-\d\d$/;
const NAME = /^[\w .()+,-]{1,200}$/;
const KINDS: Record<string, RegExp> = {
  zoom: /\.(mp4|mov|m4v|mkv|webm|avi|m4a|mp3|wav|aac|ogg|opus|flac)$/i,
  webcam: /\.(mp4|mov|m4v|mkv|webm|avi|m4a|mp3|wav|aac|ogg|opus|flac)$/i,
  // the call's transcript, from Zoom: the saved .txt ("[Name] HH:MM:SS" blocks) or the cloud recording's .vtt
  transcript: /\.(txt|vtt)$/i,
  viewing1: /\.(zip|json|jsonl|csv)$/i,
  viewing2: /\.(zip|json|jsonl|csv)$/i,
  viewing3: /\.(zip|json|jsonl|csv)$/i,
  viewing4: /\.(zip|json|jsonl|csv)$/i,
  // a public-domain film's own video
  film1: /\.(mp4|mov|m4v|mkv|webm|avi)$/i,
  film2: /\.(mp4|mov|m4v|mkv|webm|avi)$/i,
  film3: /\.(mp4|mov|m4v|mkv|webm|avi)$/i,
  film4: /\.(mp4|mov|m4v|mkv|webm|avi)$/i,
  // a copyrighted film's MovieNet data: meta, annotation, subtitles, video info, or a .zip of them
  movienet1: /\.(json|srt|zip)$/i,
  movienet2: /\.(json|srt|zip)$/i,
  movienet3: /\.(json|srt|zip)$/i,
  movienet4: /\.(json|srt|zip)$/i,
};
const IMDB = /^tt\d{6,10}$/;
const ZIP = /\.zip$/i;
const running = new Map<string, ChildProcess>();
/** uploads waiting their turn in a heart-rate-only run over all of a participant's uploads */
const queued = new Set<string>();

const dataDir = () => palaceConfig().dataDir;
const rawDir = (pid: string, date: string) => path.join(dataDir(), 'pilot', 'raw', pid, date);
const interimDir = (pid: string, date: string) => path.join(dataDir(), 'pilot', 'interim', pid, date);
/** the processed upload (the day file processing writes; PILOT_EXPORT_DIR is not used by the hosted site) */
const processedFile = (pid: string, date: string) => path.join(dataDir(), 'datasets', 'pilot', 'days', pid, `${date}.json`);
/** The participant's id as stored (case-insensitive match on profiles, raw uploads and processed days), if known. */
function knownPid(pid: string): string | null {
  const want = pid.toLowerCase();
  const dirs = [path.dirname(profileFile('x')), path.join(dataDir(), 'pilot', 'raw'), path.join(palaceConfig('pilot').root, 'days')];
  for (const d of dirs) {
    if (!fs.existsSync(d)) continue;
    const hit = fs.readdirSync(d).map((x) => x.replace(/\.json$/, '')).find((x) => x.toLowerCase() === want && ID.test(x));
    if (hit) return hit;
  }
  return null;
}
const profileFile = (pid: string) => path.join(dataDir(), 'datasets', 'pilot', 'profiles', `${pid}.json`);
/** A participant's Zoom layout (pilot/zoom.py --save-layout), if their setup needs fixed boxes. */
const surveyDir = () => path.join(dataDir(), 'pilot', 'surveys');
const SURVEY = /^\d{8}-\d{6}_[\w .()+,-]{1,200}\.(csv|zip)$/i;
const surveyArgs = (ids: string[], write = false) => {
  const map = path.join(dataDir(), 'pilot', 'survey_columns.json');
  return ['-m', 'pilot.survey', ...ids.map((id) => path.join(surveyDir(), id)), ...(fs.existsSync(map) ? ['--columns', map] : []), ...(write ? ['--write'] : [])];
};
/** Ids of uploaded survey exports, if every one is a stored export (at most two: choice text and numbers). */
const surveyIds = (ids: unknown): string[] | null => {
  const list = Array.isArray(ids) ? ids : [];
  return list.length >= 1 && list.length <= 2 && list.every((id) => typeof id === 'string' && SURVEY.test(id) && fs.existsSync(path.join(surveyDir(), id)))
    ? (list as string[]) : null;
};
const layoutFile = (pid: string) => path.join(dataDir(), 'pilot', 'layouts', `${pid}.json`);
const repoRoot = () => process.cwd();

function readJsonFile<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

async function readRaw(req: IncomingMessage, limit: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > limit) return null;
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}

const size = (f: string) => (fs.existsSync(f) ? fs.statSync(f).size : 0);

function files(pid: string, date: string) {
  const out: Record<string, Array<{ name: string; size: number; complete: boolean }>> = {};
  for (const kind of Object.keys(KINDS)) {
    const dir = path.join(rawDir(pid, date), kind);
    out[kind] = fs.existsSync(dir)
      ? fs.readdirSync(dir).sort().map((n) => ({ name: n.replace(/\.part$/, ''), size: size(path.join(dir, n)), complete: !n.endsWith('.part') }))
      : [];
  }
  return out;
}

interface Status {
  state: 'running' | 'done' | 'failed' | 'stopped';
  pid?: number;
  [k: string]: unknown;
}

/** The day's processing status; "running" with no live process (the server restarted, or it was killed) is "stopped". */
function status(pid: string, date: string): Status | null {
  const s = readJsonFile<Status>(path.join(interimDir(pid, date), 'status.json'));
  if (s?.state === 'running' && !running.has(`${pid}/${date}`) && !queued.has(`${pid}/${date}`)) {
    let alive = false;
    try {
      if (s.waiting || !s.pid) throw new Error('never started'); // a queued run the server forgot (it restarted)
      process.kill(s.pid, 0);
      alive = true;
    } catch {
      /* not running */
    }
    if (!alive) return { ...s, state: 'stopped', error: 'Processing stopped before it finished (the server restarted?). Start it again.' };
  }
  return s;
}

/** ffmpeg: $FFMPEG, else the one imageio-ffmpeg installed in memory-palace/.venv, else the PATH's. */
function ffmpegBin(): string {
  if (process.env.FFMPEG) return process.env.FFMPEG;
  const lib = path.join(repoRoot(), 'memory-palace', '.venv', 'lib');
  try {
    for (const py of fs.readdirSync(lib)) {
      const bin = path.join(lib, py, 'site-packages', 'imageio_ffmpeg', 'binaries');
      const exe = fs.existsSync(bin) ? fs.readdirSync(bin).find((f) => f.startsWith('ffmpeg')) : undefined;
      if (exe) return path.join(bin, exe);
    }
  } catch {
    /* no venv */
  }
  return 'ffmpeg';
}

interface FilmCut { file: string; offset_s: number; from_s: number; to_s: number }

/**
 * A still (kind frame) or a short clip (kind clip, dur s) of a public-domain film at film time `at` (s), inside the
 * moment (± 30 s): what the agent chose to show. Cut once from the uploaded film and cached under media/cuts.
 */
async function cutFilm(pid: string, date: string, eid: string, kind: 'frame' | 'clip', at: number, dur: number): Promise<string | { error: string; status: number }> {
  const root = palaceConfig('pilot').root;
  const day = readJsonFile<{ episodes?: Array<{ id: string; video?: { cut?: FilmCut } | null }> }>(path.join(root, 'days', pid, `${date}.json`));
  const cut = day?.episodes?.find((e) => e.id === eid)?.video?.cut;
  if (!cut) return { error: 'No film to cut for this moment (copyrighted films keep none)', status: 404 };
  if (at < cut.from_s - 30 || at > cut.to_s + 30) return { error: 'That time is outside the moment', status: 400 };
  const rawRoot = path.resolve(dataDir(), 'pilot', 'raw');
  const src = path.resolve(rawRoot, cut.file);
  if (!src.startsWith(rawRoot + path.sep) || !fs.existsSync(src)) return { error: 'The film file is missing', status: 404 };
  const dir = path.join(root, 'media', 'cuts', pid, date);
  const out = path.join(dir, kind === 'clip' ? `${eid}_clip_${Math.round(at)}_${Math.round(dur)}.mp4` : `${eid}_frame_${Math.round(at)}.jpg`);
  if (fs.existsSync(out)) return out;
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${out}.${process.pid}.${Date.now()}.part${path.extname(out)}`;
  const t = Math.max(0, at + cut.offset_s - (kind === 'clip' ? 2 : 0)).toFixed(3);
  const args = kind === 'clip'
    ? ['-hide_banner', '-y', '-v', 'error', '-ss', t, '-t', String(dur), '-i', src, '-vf', "scale=-2:'min(720,ih)',fps=30", '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', tmp]
    : ['-hide_banner', '-y', '-v', 'error', '-ss', t, '-i', src, '-frames:v', '1', '-vf', "scale='min(960,iw)':-2", '-q:v', '4', tmp];
  await new Promise<void>((resolve) => execFile(ffmpegBin(), args, { timeout: 180_000 }, () => resolve()));
  if (!fs.existsSync(tmp) || fs.statSync(tmp).size === 0) {
    fs.rmSync(tmp, { force: true });
    return { error: 'Could not cut the film', status: 500 };
  }
  fs.renameSync(tmp, out);
  return out;
}

function python(): string {
  if (process.env.PILOT_PYTHON) return process.env.PILOT_PYTHON;
  for (const p of ['memory-palace/.venv/python.exe', 'memory-palace/.venv/Scripts/python.exe', 'memory-palace/.venv/bin/python']) {
    if (fs.existsSync(path.join(repoRoot(), p))) return path.join(repoRoot(), p);
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

interface Film {
  title?: string;
  year?: string;
  source: 'public-domain' | 'movienet';
  movienet_id?: string;
  /** film file / MovieNet time = position in the film watched + offset_s */
  offset_s?: number | string;
  notes?: string;
}

function runPython(args: string[], timeout: number): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    execFile(python(), args, { cwd: path.join(repoRoot(), 'memory-palace'), timeout, windowsHide: true, maxBuffer: 8 << 20 }, (err, stdout, stderr) => {
      try {
        resolve(JSON.parse(stdout));
      } catch {
        resolve({ error: `Could not read it: ${(stderr || err?.message || '').trim().split(/\r?\n/).pop()}` });
      }
    });
  });
}

/** Film n's viewing export as uploaded: the newest .zip, or else its files one by one (watcher_log.json at least). */
function viewingSource(pid: string, date: string, n: number): { path: string; file: string } | null {
  const dir = path.join(rawDir(pid, date), `viewing${n}`);
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => !f.endsWith('.part')).sort() : [];
  const zip = names.filter((f) => ZIP.test(f)).pop();
  if (zip) return { path: path.join(dir, zip), file: zip };
  return names.includes('watcher_log.json') ? { path: dir, file: 'separate files' } : null;
}

/** The summary of film n's viewing export, or null if there is none yet. */
async function inspectViewing(pid: string, date: string, n: number): Promise<Record<string, unknown> | null> {
  const src = viewingSource(pid, date, n);
  return src ? { file: src.file, ...(await runPython(['-m', 'pilot.viewing', src.path], 60_000)) } : null;
}

/** A file of this upload, or of the upload `from` ("<pid>/<date>") when it is used from there. */
function sourceFile(pid: string, date: string, kind: string, name: string, from?: string | null): string | null {
  if (!from) return path.join(rawDir(pid, date), kind, name);
  const [p, d, extra] = from.split('/');
  return extra === undefined && ID.test(p ?? '') && DATE.test(d ?? '') ? path.join(rawDir(p, d), kind, name) : null;
}

/** pilot/zoom.py's check of an uploaded Zoom recording, reused while the recording and the time zone stay the same. */
async function inspectZoom(pid: string, date: string, name: string, tz: number, from?: string | null): Promise<Record<string, unknown>> {
  const src = sourceFile(pid, date, 'zoom', name, from);
  if (!src) return { error: 'bad upload to use it from' };
  if (!fs.existsSync(src)) return { error: 'not uploaded yet' };
  const out = path.join(interimDir(pid, date), 'zoom', path.parse(name).name);
  const done = readJsonFile<Record<string, unknown>>(path.join(out, 'zoom.json'));
  const fresh = done && fs.statSync(path.join(out, 'zoom.json')).mtimeMs > fs.statSync(src).mtimeMs && done.tz_offset_min === tz
    && done.file === name && !fs.existsSync(layoutFile(pid));
  if (fresh) return done;
  const args = ['-m', 'pilot.zoom', 'check', src, '--out', out, '--year', date.slice(0, 4), '--tz', String(tz)];
  if (fs.existsSync(layoutFile(pid))) args.push('--layout', layoutFile(pid));
  return runPython(args, 300_000);
}

/** What film n's MovieNet data holds: the files uploaded for it, or else the local MovieNet copy's files for its ID. */
function inspectMovienet(pid: string, date: string, n: number, id: string): Promise<Record<string, unknown>> {
  const dir = path.join(rawDir(pid, date), `movienet${n}`);
  const args = ['-m', 'pilot.movienet', 'inspect'];
  if (fs.existsSync(dir) && fs.readdirSync(dir).some((f) => !f.endsWith('.part'))) {
    args.push(dir, '--unzip-to', path.join(interimDir(pid, date), 'movienet', String(n)));
  }
  if (id) args.push('--id', id);
  return runPython(args, 120_000);
}

/** Complete Zoom recordings and transcripts in every other upload: { kind, from, name, size }. */
function sharedList(pid: string, date: string) {
  const root = path.join(dataDir(), 'pilot', 'raw');
  const out: Array<{ kind: string; from: string; name: string; size: number }> = [];
  for (const p of fs.existsSync(root) ? fs.readdirSync(root).filter((x) => ID.test(x)) : []) {
    for (const d of fs.readdirSync(path.join(root, p)).filter((x) => DATE.test(x))) {
      if (p === pid && d === date) continue;
      for (const kind of ['zoom', 'transcript']) {
        const dir = path.join(root, p, d, kind);
        for (const n of fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []) {
          if (!n.endsWith('.part') && KINDS[kind].test(n)) out.push({ kind, from: `${p}/${d}`, name: n, size: size(path.join(dir, n)) });
        }
      }
    }
  }
  return out;
}

interface Shared { kind?: string; from?: string; name?: string }

function validForm(f: unknown, pid: string, date: string): string | null {
  const x = f as { films?: Film[]; tz_offset_min?: number; shared?: Shared[];
    recordings?: Record<string, { start?: string; sound?: string; group?: number; self_name?: string }> };
  if (!x || typeof x !== 'object') return 'form missing';
  if (!Number.isInteger(x.tz_offset_min) || Math.abs(x.tz_offset_min!) > 900) return 'time zone missing';
  if (!Array.isArray(x.films) || x.films.length < 1 || x.films.length > 4) return 'one to four films';
  const clock = /^\d{1,2}:\d\d(:\d\d)?$/;
  for (const [i, film] of x.films.entries()) {
    if (film.source !== 'public-domain' && film.source !== 'movienet') return `Film ${i + 1}: choose the kind of film`;
    if (!viewingSource(pid, date, i + 1)) return `Film ${i + 1}: upload its viewing export (the .zip, or at least watcher_log.json) first`;
    if (film.movienet_id && !IMDB.test(film.movienet_id)) return `Film ${i + 1}: the MovieNet ID is the film's IMDb ID, like tt0120338`;
    const off = film.offset_s === undefined || film.offset_s === '' ? 0 : Number(film.offset_s);
    if (!Number.isFinite(off) || Math.abs(off) > 4 * 3600) return `Film ${i + 1}: the time offset is a number of seconds`;
  }
  for (const [k, v] of Object.entries(x.recordings ?? {})) {
    if (!/^(zoom|webcam|transcript)\//.test(k) || (v.start && !clock.test(v.start))) return `recording start time for ${k}: HH:MM:SS`;
    if (v.sound && !['mixed', 'participant', 'film'].includes(v.sound)) return `what the sound of ${k} holds`;
    if (v.group !== undefined && v.group !== 0 && (!Number.isInteger(v.group) || v.group < 2 || v.group > 30)) return `${k}: a group call has 2 to 30 people`;
    if (v.self_name !== undefined && (typeof v.self_name !== 'string' || v.self_name.length > 120)) return `${k}: the participant's name in Zoom is too long`;
  }
  if (x.shared !== undefined && (!Array.isArray(x.shared) || x.shared.length > 8)) return 'files used from other uploads: at most 8';
  for (const s of x.shared ?? []) {
    const file = s && typeof s.name === 'string' && NAME.test(s.name) && !s.name.startsWith('.') && (s.kind === 'zoom' || s.kind === 'transcript')
      && s.from && s.from !== `${pid}/${date}` ? sourceFile(pid, date, s.kind, s.name, s.from) : null;
    if (!file || !fs.existsSync(file)) return `${s?.name ?? 'a file'} is no longer in the upload it was used from`;
  }
  return null;
}

/** Start processing one upload (only 'body': heart rate only); then() runs once it has finished, either way. */
function startProcessing(p: string, d: string, only?: 'body', then?: () => void) {
  const key = `${p}/${d}`;
  fs.mkdirSync(interimDir(p, d), { recursive: true });
  const log = fs.openSync(path.join(interimDir(p, d), 'log.txt'), 'w');
  const child = spawn(python(), [path.join(repoRoot(), 'memory-palace', 'tools', 'process_pilot_day.py'), '--pid', p, '--date', d, ...(only ? ['--only', only] : [])], {
    cwd: path.join(repoRoot(), 'memory-palace'),
    env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' },
    stdio: ['ignore', log, log],
    windowsHide: true,
  });
  running.set(key, child);
  // replace the last run's status right away (Python writes its own within a second)
  fs.writeFileSync(path.join(interimDir(p, d), 'status.json'), JSON.stringify({ state: 'running', pid: child.pid, ...(only ? { mode: only } : {}), steps: [], warnings: [] }));
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    then?.();
  };
  child.on('exit', (code) => {
    running.delete(key);
    fs.closeSync(log);
    // Python died before it could report (crash at start, killed): say so instead of leaving the page waiting
    const s = readJsonFile<Status>(path.join(interimDir(p, d), 'status.json'));
    if (!s || s.state === 'running') {
      const tail = fs.readFileSync(path.join(interimDir(p, d), 'log.txt'), 'utf8').trim().split('\n').slice(-6).join('\n');
      fs.writeFileSync(path.join(interimDir(p, d), 'status.json'), JSON.stringify({
        ...(s ?? { steps: [] }), state: 'failed', error: `Processing exited (code ${code}) before finishing.${tail ? ` Last lines of log.txt:\n${tail}` : ''}`,
      }));
    }
    end();
  });
  child.on('error', (e) => {
    running.delete(key);
    fs.writeFileSync(path.join(interimDir(p, d), 'status.json'), JSON.stringify({ state: 'failed', error: `Could not start Python (${python()}): ${e.message}`, steps: [] }));
    end();
  });
}

export async function handlePilot(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (!url.pathname.startsWith('/api/pilot/')) return false;
  const q = url.searchParams;
  const pid = q.get('pid') ?? '';
  const date = q.get('date') ?? '';
  const dayOk = () => ID.test(pid) && DATE.test(date);

  // GET /api/pilot/cut?pid&date&eid&kind=frame|clip&at=<film s>[&dur=<s>]: a still or clip the agent chose (see cutFilm).
  if (url.pathname === '/api/pilot/cut' && req.method === 'GET') {
    const eid = q.get('eid') ?? '';
    const kind = q.get('kind') === 'clip' ? 'clip' : 'frame';
    const at = Number(q.get('at'));
    const dur = Math.min(60, Math.max(5, Number(q.get('dur')) || 20));
    if (!dayOk() || !/^[\w.-]{1,120}$/.test(eid) || !Number.isFinite(at)) return send(res, 400, { error: 'Bad cut' }), true;
    const got = await cutFilm(pid, date, eid, kind, at, dur);
    if (typeof got !== 'string') return send(res, got.status, { error: got.error }), true;
    serveFile(req, res, got);
    return true;
  }

  if (url.pathname === '/api/pilot/overview' && req.method === 'GET') {
    const root = path.join(dataDir(), 'pilot', 'raw');
    // Everyone registered (a profile) or with uploads, so someone just added shows up before their first film.
    const profs = path.dirname(profileFile('x'));
    const ids = new Set([...(fs.existsSync(root) ? fs.readdirSync(root) : []),
      ...(fs.existsSync(profs) ? fs.readdirSync(profs).filter((x) => x.endsWith('.json')).map((x) => x.slice(0, -5)) : [])].filter((p) => ID.test(p)));
    const participants = [...ids].sort().map((p) => ({
          id: p,
          days: (fs.existsSync(path.join(root, p)) ? fs.readdirSync(path.join(root, p)) : []).filter((d) => DATE.test(d)).sort().map((d) => {
            const form = readJsonFile<{ films?: Film[] }>(path.join(rawDir(p, d), 'day.json'));
            const s = status(p, d);
            return { date: d, films: form?.films?.map((f, i) => f.title || `Film ${i + 1}`) ?? [], state: s?.state ?? null, events: (s?.result as { events?: number } | null)?.events ?? null,
              waiting: !!s?.waiting, processed: fs.existsSync(processedFile(p, d)) };
          }),
        }));
    send(res, 200, { participants });
    return true;
  }

  if (url.pathname === '/api/pilot/day' && req.method === 'GET') {
    if (!dayOk()) return send(res, 400, { error: 'bad pid or date' }), true;
    send(res, 200, {
      form: readJsonFile(path.join(rawDir(pid, date), 'day.json')),
      files: files(pid, date),
      status: status(pid, date),
      profile: readJsonFile(profileFile(pid)),
    });
    return true;
  }

  if (url.pathname === '/api/pilot/viewing' && req.method === 'GET') {
    const n = Number(q.get('n'));
    if (!dayOk() || !Number.isInteger(n) || n < 1 || n > 4) return send(res, 400, { error: 'bad pid, date or film' }), true;
    send(res, 200, { viewing: await inspectViewing(pid, date, n) });
    return true;
  }

  if (url.pathname === '/api/pilot/movienet' && req.method === 'GET') {
    const n = Number(q.get('n'));
    const id = q.get('id') ?? '';
    if (!dayOk() || !Number.isInteger(n) || n < 1 || n > 4 || (id && !IMDB.test(id))) return send(res, 400, { error: 'bad pid, date, film or IMDb ID' }), true;
    send(res, 200, { movienet: await inspectMovienet(pid, date, n, id) });
    return true;
  }

  if (url.pathname === '/api/pilot/zoom' && req.method === 'GET') {
    const name = q.get('name') ?? '';
    const tz = Number(q.get('tz'));
    if (!dayOk() || !NAME.test(name) || name.startsWith('.') || !Number.isInteger(tz) || Math.abs(tz) > 900) {
      return send(res, 400, { error: 'bad pid, date, file or time zone' }), true;
    }
    send(res, 200, { zoom: await inspectZoom(pid, date, name, tz, q.get('from')) });
    return true;
  }

  if (url.pathname === '/api/pilot/shared' && req.method === 'GET') {
    if (!dayOk()) return send(res, 400, { error: 'bad pid or date' }), true;
    send(res, 200, { shared: sharedList(pid, date) });
    return true;
  }

  if (url.pathname === '/api/pilot/transcript' && req.method === 'GET') {
    const name = q.get('name') ?? '';
    const src = dayOk() && NAME.test(name) && !name.startsWith('.') && KINDS.transcript.test(name) ? sourceFile(pid, date, 'transcript', name, q.get('from')) : null;
    if (!src) return send(res, 400, { error: 'bad pid, date or file' }), true;
    if (!fs.existsSync(src)) return send(res, 200, { transcript: { error: 'not uploaded yet' } }), true;
    send(res, 200, { transcript: await runPython(['-m', 'pilot.transcript', 'inspect', src, '--pid', pid], 30_000) });
    return true;
  }

  if (url.pathname === '/api/pilot/zoom/preview' && req.method === 'GET') {
    const name = q.get('name') ?? '';
    if (!dayOk() || !NAME.test(name) || name.startsWith('.')) return send(res, 400, { error: 'bad pid, date or file' }), true;
    const file = path.join(interimDir(pid, date), 'zoom', path.parse(name).name, 'preview.jpg');
    if (!fs.existsSync(file)) return send(res, 404, { error: 'no preview yet' }), true;
    res.statusCode = 200;
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'no-store');
    fs.createReadStream(file).pipe(res);
    return true;
  }

  if (url.pathname === '/api/pilot/day' && req.method === 'POST') {
    const body = (await readBody(req)) as { form?: Record<string, unknown>; profile?: { summary?: string } };
    const p = String(body.form?.participant ?? '');
    const d = String(body.form?.date ?? '');
    if (!ID.test(p) || !DATE.test(d)) return send(res, 400, { error: 'Participant ID (letters, digits, - and _) and date are needed' }), true;
    const err = validForm(body.form, p, d);
    if (err) return send(res, 400, { error: err }), true;
    fs.mkdirSync(rawDir(p, d), { recursive: true });
    fs.writeFileSync(path.join(rawDir(p, d), 'day.json'), JSON.stringify({ ...body.form, version: 1, updated_at: new Date().toISOString() }, null, 1));
    const summary = body.profile?.summary?.trim();
    if (summary !== undefined) {
      const old = readJsonFile<Record<string, unknown>>(profileFile(p)) ?? {};
      fs.mkdirSync(path.dirname(profileFile(p)), { recursive: true });
      fs.writeFileSync(profileFile(p), JSON.stringify({ ...old, summary, updated_at: new Date().toISOString() }, null, 2));
    }
    send(res, 200, { ok: true });
    return true;
  }

  if (url.pathname === '/api/pilot/upload' || url.pathname === '/api/pilot/file') {
    const kind = q.get('kind') ?? '';
    const name = q.get('name') ?? '';
    if (!dayOk() || !(kind in KINDS) || !NAME.test(name) || name.startsWith('.') || !KINDS[kind].test(name)) {
      return send(res, 400, { error: `Not accepted as ${kind || 'a'} file: ${name}` }), true;
    }
    const dir = path.join(rawDir(pid, date), kind);
    const final = path.join(dir, name);
    const part = `${final}.part`;
    if (req.method === 'DELETE' && url.pathname === '/api/pilot/file') {
      if (running.has(`${pid}/${date}`) || queued.has(`${pid}/${date}`)) return send(res, 409, { error: 'Processing is running for this day' }), true;
      fs.rmSync(final, { force: true });
      fs.rmSync(part, { force: true });
      return send(res, 200, { ok: true }), true;
    }
    const total = Number(q.get('size'));
    if (!Number.isSafeInteger(total) || total <= 0) return send(res, 400, { error: 'size missing' }), true;
    if (req.method === 'GET') {
      // a complete file of another size is a different file with the same name: start over
      return send(res, 200, { received: size(final) === total ? total : fs.existsSync(final) ? 0 : size(part) }), true;
    }
    if (req.method === 'POST') {
      const offset = Number(q.get('offset'));
      fs.mkdirSync(dir, { recursive: true });
      if (offset === 0) {
        fs.rmSync(final, { force: true });
        fs.writeFileSync(part, '');
      }
      if (offset !== size(part)) {
        req.resume();
        return send(res, 409, { error: 'offset does not match', received: size(part) }), true;
      }
      await new Promise<void>((resolve, reject) => {
        const out = fs.createWriteStream(part, { flags: 'a' });
        req.pipe(out);
        out.on('finish', resolve);
        out.on('error', reject);
        req.on('error', reject);
      });
      const got = size(part);
      if (got > total) {
        fs.rmSync(part, { force: true });
        return send(res, 400, { error: 'more bytes than the file size' }), true;
      }
      if (got === total) {
        fs.renameSync(part, final);
        // one export per film: a new .zip replaces everything before it, and separate files replace a .zip
        if (kind.startsWith('viewing')) {
          for (const old of fs.readdirSync(dir)) if (old !== name && (ZIP.test(name) || ZIP.test(old))) fs.rmSync(path.join(dir, old), { force: true });
        }
      }
      return send(res, 200, { received: got }), true;
    }
  }

  if (url.pathname === '/api/pilot/process' && req.method === 'POST') {
    const body = (await readBody(req)) as { pid?: string; date?: string; only?: string; all?: boolean };
    const p = body.pid ?? '';
    const only = body.only === 'body' ? 'body' : undefined;
    if (body.all && only) {
      if (!ID.test(p)) return send(res, 400, { error: 'bad pid' }), true;
      const root = path.join(dataDir(), 'pilot', 'raw', p);
      const dates = (fs.existsSync(root) ? fs.readdirSync(root) : []).filter((d) => DATE.test(d) && fs.existsSync(processedFile(p, d))).sort();
      if (!dates.length) return send(res, 400, { error: 'No processed films for this participant yet' }), true;
      const busy = dates.filter((d) => running.has(`${p}/${d}`) || queued.has(`${p}/${d}`) || status(p, d)?.state === 'running');
      if (busy.length) return send(res, 409, { error: `Already processing: ${busy.join(', ')}` }), true;
      for (const d of dates.slice(1)) {
        queued.add(`${p}/${d}`);
        fs.mkdirSync(interimDir(p, d), { recursive: true });
        fs.writeFileSync(path.join(interimDir(p, d), 'status.json'), JSON.stringify({ state: 'running', waiting: true, mode: only, steps: [], warnings: [] }));
      }
      // one after another, in date order: a participant without their own model is calibrated on their earlier films
      const next = (i: number) => {
        if (i >= dates.length) return;
        queued.delete(`${p}/${dates[i]}`);
        startProcessing(p, dates[i], only, () => next(i + 1));
      };
      next(0);
      return send(res, 200, { started: true, dates }), true;
    }
    const d = body.date ?? '';
    if (!ID.test(p) || !DATE.test(d)) return send(res, 400, { error: 'bad pid or date' }), true;
    if (!fs.existsSync(path.join(rawDir(p, d), 'day.json'))) return send(res, 400, { error: 'Save the day first' }), true;
    if (only && !fs.existsSync(processedFile(p, d))) return send(res, 400, { error: 'Process this upload in full first (Save and process)' }), true;
    const key = `${p}/${d}`;
    if (running.has(key) || queued.has(key) || status(p, d)?.state === 'running') return send(res, 409, { error: 'Already processing' }), true;
    startProcessing(p, d, only);
    send(res, 200, { started: true });
    return true;
  }

  if (url.pathname === '/api/pilot/profiles' && req.method === 'GET') {
    const dir = path.dirname(profileFile('x'));
    const raw = path.join(dataDir(), 'pilot', 'raw');
    const ids = new Set([...(fs.existsSync(dir) ? fs.readdirSync(dir).filter((x) => x.endsWith('.json')).map((x) => x.slice(0, -5)) : []),
      ...(fs.existsSync(raw) ? fs.readdirSync(raw) : [])].filter((x) => ID.test(x)));
    const surveys = fs.existsSync(surveyDir()) ? fs.readdirSync(surveyDir()).filter((x) => SURVEY.test(x)).sort() : [];
    send(res, 200, {
      profiles: [...ids].sort().map((p) => ({
        pid: p,
        profile: readJsonFile(profileFile(p)),
        days: fs.existsSync(path.join(raw, p)) ? fs.readdirSync(path.join(raw, p)).filter((d) => DATE.test(d)).length : 0,
      })),
      last_survey: surveys.at(-1) ?? null,
    });
    return true;
  }

  if (url.pathname === '/api/pilot/survey' && req.method === 'POST') {
    const name = path.basename(q.get('name') ?? '').replace(/[^\w .()+,-]/g, '_');
    if (!/\.(csv|zip)$/i.test(name) || name.length > 200) return send(res, 400, { error: "Choose the .zip from Qualtrics (Data & Analysis → Export & Import → Export data → CSV), or the .csv in it" }), true;
    const before = q.getAll('with').filter(Boolean); // export names hold commas, so one parameter per id
    if (before.length && !surveyIds(before)) return send(res, 400, { error: 'Upload the survey export again' }), true;
    const body = await readRaw(req, 20 << 20);
    if (!body) return send(res, 413, { error: 'That file is over 20 MB: is it the survey export?' }), true;
    const id = `${new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}_${name}`;
    fs.mkdirSync(surveyDir(), { recursive: true });
    fs.writeFileSync(path.join(surveyDir(), id), body);
    const ids = [...before.slice(-1), id];
    send(res, 200, { id, ids, ...(await runPython(surveyArgs(ids), 60_000)) });
    return true;
  }

  if (url.pathname === '/api/pilot/survey/save' && req.method === 'POST') {
    const body = (await readBody(req)) as { id?: string; ids?: string[] };
    const ids = surveyIds(body.ids ?? (body.id ? [body.id] : []));
    if (!ids) return send(res, 400, { error: 'Upload the survey export first' }), true;
    send(res, 200, await runPython(surveyArgs(ids, true), 60_000));
    return true;
  }

  // The questionnaire in the app (instead of Qualtrics): GET says whether this person still needs to fill it in;
  // POST {pid, answers} keeps the answers (pilot/surveys/<stamp>_app_<pid>.json) and scores them with the same code as
  // a Qualtrics export (pilot/survey.py --answers), writing the profile's baseline. An existing baseline (e.g. imported
  // from Qualtrics) is never replaced from here.
  if (url.pathname === '/api/pilot/questionnaire' && req.method === 'GET') {
    if (!ID.test(pid)) return send(res, 400, { error: 'bad participant' }), true;
    const known = knownPid(pid);
    const prof = known ? readJsonFile<{ baseline?: unknown }>(profileFile(known)) : null;
    send(res, 200, { pid: known ?? pid, exists: !!known, has_baseline: !!prof?.baseline });
    return true;
  }

  // Researcher: register a new participant (an empty profile), before they answer the questionnaire or watch anything.
  if (url.pathname === '/api/pilot/participant' && req.method === 'POST') {
    const body = (await readBody(req)) as { pid?: string };
    const p = (body.pid ?? '').trim();
    if (!ID.test(p)) return send(res, 400, { error: 'Use letters, digits, - or _ (up to 64)' }), true;
    const known = knownPid(p);
    if (known) return send(res, 409, { error: `${known} already exists` }), true;
    fs.mkdirSync(path.dirname(profileFile(p)), { recursive: true });
    const now = new Date().toISOString();
    fs.writeFileSync(profileFile(p), JSON.stringify({ summary: '', created_at: now, updated_at: now }, null, 2));
    send(res, 200, { pid: p, questionnaire: `/?view=questionnaire&pid=${encodeURIComponent(p)}`, reflect: `/?pid=${encodeURIComponent(p)}` });
    return true;
  }
  if (url.pathname === '/api/pilot/questionnaire' && req.method === 'POST') {
    const body = (await readBody(req)) as { pid?: string; answers?: Record<string, unknown> };
    const p = body.pid ?? '';
    const answers = body.answers;
    if (!ID.test(p) || !answers || typeof answers !== 'object' || Array.isArray(answers)) return send(res, 400, { error: 'bad participant or answers' }), true;
    if (Object.values(answers).some((v) => v != null && typeof v !== 'string' && typeof v !== 'number') || JSON.stringify(answers).length > 50_000)
      return send(res, 400, { error: 'bad answers' }), true;
    if (readJsonFile<{ baseline?: unknown }>(profileFile(p))?.baseline) return send(res, 409, { error: 'This participant already has a questionnaire on file' }), true;
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    fs.mkdirSync(surveyDir(), { recursive: true });
    const file = path.join(surveyDir(), `${stamp}_app_${p}.json`);
    fs.writeFileSync(file, JSON.stringify(answers, null, 2));
    const got = await runPython(['-m', 'pilot.survey', '--answers', file, '--pid', p, '--write'], 60_000);
    send(res, got.error ? 500 : 200, got);
    return true;
  }

  if (url.pathname === '/api/pilot/profile' && req.method === 'POST') {
    const body = (await readBody(req)) as { pid?: string; summary?: string };
    const p = body.pid ?? '';
    if (!ID.test(p) || typeof body.summary !== 'string') return send(res, 400, { error: 'bad participant or notes' }), true;
    const old = readJsonFile<Record<string, unknown>>(profileFile(p)) ?? {};
    fs.mkdirSync(path.dirname(profileFile(p)), { recursive: true });
    fs.writeFileSync(profileFile(p), JSON.stringify({ ...old, summary: body.summary.trim(), updated_at: new Date().toISOString() }, null, 2));
    send(res, 200, { ok: true });
    return true;
  }

  send(res, 404, { error: 'not found' });
  return true;
}
