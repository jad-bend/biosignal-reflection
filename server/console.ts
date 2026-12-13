/**
 * Researcher console (?view=console): what has come in, live, and the export of everything.
 *
 *   GET /api/console/overview            every participant: profile, films processed, and each reflection session
 *                                        (one line each: moment, condition, step, turns, cards, timing)
 *   GET /api/console/session?id=         one session record, whole (conversation trace included)
 *   GET /api/console/export[?pid=]       one JSON with everything per participant (download)
 *
 * Reads the session files the app mirrors to data/sessions/, the processed days, the profiles and the insights saved
 * to user memories. The one write:
 *   POST /api/console/remove {pid, confirm}  moves everything of one participant into data/removed/<pid>-<time>/
 *                                            (an archive, not a deletion: move it back to undo)
 */
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import type { SessionRecord } from '../src/core/session';
import { participantCode } from './auth';
import { palaceConfig } from './palace';

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const SESSION_ID = /^[\w.-]{1,160}$/;

const dataDir = () => palaceConfig('pilot').dataDir;
export const sessionsDir = () => path.join(dataDir(), 'sessions');
const pilotRoot = () => palaceConfig('pilot').root;

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}
const list = (dir: string, re: RegExp) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((x) => re.test(x)).sort() : []);

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body, null, 2));
}

function loadSessions(): SessionRecord[] {
  return list(sessionsDir(), /\.json$/)
    .map((f) => readJson<SessionRecord>(path.join(sessionsDir(), f)))
    .filter((s): s is SessionRecord => !!s?.session_id)
    .sort((a, b) => (a.started_at ?? '').localeCompare(b.started_at ?? ''));
}

interface DayFile {
  date: string;
  processed_at?: string;
  episodes?: Array<{ id: string; title?: string; summary?: string; level?: string; parent?: string; film?: { title?: string; year?: number }; film_position?: { start_s: number; end_s: number } }>;
}

function days(pid: string): DayFile[] {
  const dir = path.join(pilotRoot(), 'days', pid);
  return list(dir, /^\d{4}-\d\d-\d\d\.json$/).map((f) => readJson<DayFile>(path.join(dir, f))).filter((d): d is DayFile => !!d);
}

function participants(sessions: SessionRecord[]): string[] {
  const ids = new Set<string>(sessions.map((s) => s.pid));
  for (const p of list(path.join(pilotRoot(), 'days'), ID)) ids.add(p);
  for (const f of list(path.join(pilotRoot(), 'profiles'), /\.json$/)) ids.add(f.slice(0, -5));
  return [...ids].filter((p) => ID.test(p)).sort();
}

const epTitle = (d: DayFile[], id: string | null) => {
  for (const day of d) for (const e of day.episodes ?? []) if (e.id === id) return e;
  return undefined;
};

/** One line per session, for the console's table. */
function summary(s: SessionRecord, d: DayFile[]) {
  const ep = epTitle(d, s.episode_id);
  const agent = s.turns.filter((t) => t.role === 'agent' && t.text);
  const user = s.turns.filter((t) => t.role === 'user' && !t.ready_signal);
  return {
    session_id: s.session_id,
    pid: s.pid,
    date: s.date,
    run: s.run ? { id: s.run.id, index: s.run.index, planned: s.run.planned, conditions: s.run.conditions ?? null } : null,
    condition: s.review_mode ?? 'agent',
    episode_id: s.episode_id,
    moment: ep ? { title: ep.title ?? '', film: ep.film?.title ?? null, film_position: ep.film_position ?? null } : null,
    step: s.step,
    completed: s.completed,
    ended_reason: s.ended_reason,
    safety_flagged: !!s.safety?.flagged,
    agent_turns: agent.length,
    user_turns: user.length,
    tools_used: agent.reduce((n, t) => n + t.tool_calls.length, 0),
    cards: s.turns.flatMap((t) => t.evidence_cards.map((c) => c.type)),
    clip_plays: s.clip_plays?.length ?? 0,
    // the questions after the reveal are answered inside the chat step: not part of the review time
    review_seconds: (({ v, r }) => (v == null ? null : v - Math.round((r ?? 0) / 1000)))({ v: stepSeconds(s.step_log, 'chat', 'revise'), r: s.recall_ratings?.reveal?.time_ms }),
    recall_ratings: s.recall_ratings ?? null,
    self_review: s.self_review ? { seconds: Math.round(s.self_review.time_ms / 1000), clip_plays: s.self_review.clip_plays } : null,
    details: { before: s.details_before?.total_internal ?? null, after: s.details_after?.total_internal ?? null },
    has_insight: !!(s.insight && 'insight' in s.insight),
    llm: s.llm_provider,
    model: s.model,
    started_at: s.started_at,
    updated_at: s.updated_at,
  };
}

function overview() {
  const sessions = loadSessions();
  return {
    now: new Date().toISOString(),
    participants: participants(sessions).map((pid) => {
      const d = days(pid);
      const mine = sessions.filter((s) => s.pid === pid);
      return {
        pid,
        profile: fs.existsSync(path.join(pilotRoot(), 'profiles', `${pid}.json`)),
        questionnaire: !!readJson<{ baseline?: unknown }>(path.join(pilotRoot(), 'profiles', `${pid}.json`))?.baseline,
        user_model: (({ user_model: m }) => (m ? { ...m, sessions_seen: undefined } : null))(
          readJson<{ user_model?: Record<string, unknown> }>(path.join(pilotRoot(), 'profiles', `${pid}.json`)) ?? {}),
        films: d.map((day) => ({
          date: day.date,
          processed_at: day.processed_at ?? null,
          film: day.episodes?.find((e) => e.film)?.film?.title ?? null,
          moments: (day.episodes ?? []).filter((e) => e.level !== 'container').length,
        })),
        // each film on its own, for the researcher to start a reflection on one of them
        film_list: d.flatMap((day) => (day.episodes ?? []).filter((e) => e.level === 'container').map((c) => {
          const ids = new Set((day.episodes ?? []).filter((e) => e.parent === c.id).map((e) => e.id));
          return { id: c.id, date: day.date, title: c.film?.title ?? c.title ?? c.id, moments: ids.size,
            reflected: mine.filter((s) => s.episode_id && ids.has(s.episode_id)).length };
        })),
        sessions: mine.map((s) => summary(s, d)),
      };
    }),
  };
}

/** Everything per participant: profile, insights, the processed days (moments, not the signals), and every session whole. */
function exportBundle(only?: string) {
  const sessions = loadSessions();
  const mem = palaceConfig('pilot').memories;
  return {
    exported_at: new Date().toISOString(),
    about: 'Somatic Reflection pilot export. sessions[] are the app\'s full session records: condition (review_mode, run.conditions), '
      + 'sketch and description before/after with their scores, the whole conversation (turns with tool calls and evidence cards, '
      + 'api_transcript) or the self-review log, and the end-of-moment measures.',
    participants: participants(sessions)
      .filter((p) => !only || p === only)
      .map((pid) => ({
        pid,
        profile: readJson(path.join(pilotRoot(), 'profiles', `${pid}.json`)),
        user_memory: readJson(path.join(mem, `${pid}.json`)),
        films: days(pid).map((d) => ({
          date: d.date,
          processed_at: d.processed_at ?? null,
          moments: (d.episodes ?? []).map((e) => ({ id: e.id, level: e.level ?? null, title: e.title ?? '', summary: e.summary ?? '', film: e.film?.title ?? null, film_position: e.film_position ?? null })),
        })),
        sessions: sessions.filter((s) => s.pid === pid),
      })),
  };
}

/** Moves a file or folder (copy then delete where rename can't, e.g. folders on a mounted bucket). */
function move(from: string, to: string) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    fs.renameSync(from, to);
  } catch {
    fs.cpSync(from, to, { recursive: true });
    fs.rmSync(from, { recursive: true, force: true });
  }
}

/** Everything of one participant, into data/removed/<pid>-<stamp>/ with the same layout. Returns what moved. */
function removeParticipant(pid: string): string[] {
  const data = dataDir();
  const archive = path.join(data, 'removed', `${pid}-${new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15)}`);
  const rel = (p: string) => path.relative(data, p);
  const root = pilotRoot();
  const mem = palaceConfig('pilot').memories;
  const candidates = [
    path.join(root, 'profiles', `${pid}.json`),
    path.join(root, 'days', pid),
    path.join(root, 'media', pid),
    path.join(root, 'media', 'cuts', pid),
    path.join(data, 'pilot', 'raw', pid),
    path.join(data, 'pilot', 'interim', pid),
    path.join(mem, `${pid}.json`),
    ...list(path.join(data, 'pilot', 'surveys'), new RegExp(`_app_${pid}\\.json$`)).map((f) => path.join(data, 'pilot', 'surveys', f)),
    ...list(sessionsDir(), /\.json$/).map((f) => path.join(sessionsDir(), f)).filter((f) => readJson<{ pid?: string }>(f)?.pid === pid),
  ];
  const moved: string[] = [];
  for (const p of candidates) {
    if (!p.startsWith(data + path.sep) || !fs.existsSync(p)) continue;
    move(p, path.join(archive, rel(p)));
    moved.push(rel(p));
  }
  return moved;
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    return {};
  }
}

export async function handleConsole(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (url.pathname === '/api/console/remove' && req.method === 'POST') {
    const b = await readBody(req);
    const pid = typeof b.pid === 'string' ? b.pid : '';
    if (!ID.test(pid) || b.confirm !== pid) return send(res, 400, { error: 'Type the participant ID to confirm' }), true;
    if (!participants(loadSessions()).includes(pid)) return send(res, 404, { error: `No participant ${pid}` }), true;
    const moved = removeParticipant(pid);
    return send(res, 200, { pid, moved, archive: 'data/removed/' }), true;
  }
  if (!url.pathname.startsWith('/api/console/') || req.method !== 'GET') return false;
  const q = url.searchParams;
  if (url.pathname === '/api/console/overview') return send(res, 200, overview()), true;
  // Each participant's own link (with its access code when the app has a password; see server/auth.ts).
  if (url.pathname === '/api/console/links') {
    const codes = !!process.env.STUDY_PASSWORD;
    return send(res, 200, Object.fromEntries(participants(loadSessions()).map((p) => {
      const k = codes ? `&k=${participantCode(p)}` : '';
      return [p, { reflect: `/?pid=${encodeURIComponent(p)}${k}`, questionnaire: `/?view=questionnaire&pid=${encodeURIComponent(p)}${k}` }];
    }))), true;
  }
  if (url.pathname === '/api/console/session') {
    const id = q.get('id') ?? '';
    if (!SESSION_ID.test(id)) return send(res, 400, { error: 'Bad session id' }), true;
    const s = readJson(path.join(sessionsDir(), `${id}.json`));
    return s ? send(res, 200, s) : send(res, 404, { error: 'No such session' }), true;
  }
  if (url.pathname === '/api/console/export') {
    const pid = q.get('pid') || undefined;
    if (pid && !ID.test(pid)) return send(res, 400, { error: 'Bad participant' }), true;
    const name = `somatic-reflection-${pid ?? 'all'}-${new Date().toISOString().slice(0, 16).replace('T', '-').replace(':', '')}.json`;
    return send(res, 200, exportBundle(pid), { 'Content-Disposition': `attachment; filename="${name}"` }), true;
  }
  return send(res, 404, { error: 'Not found' }), true;
}

/** Seconds between entering one step and entering the next (null if either is missing). */
function stepSeconds(log: Array<{ step: string; ts: string }> | undefined, from: string, to: string): number | null {
  const a = log?.find((e) => e.step === from)?.ts;
  const b = log?.find((e) => e.step === to)?.ts;
  return a && b ? Math.round((Date.parse(b) - Date.parse(a)) / 1000) : null;
}
