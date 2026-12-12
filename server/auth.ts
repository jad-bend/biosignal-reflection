/**
 * Login for the hosted app. Off unless STUDY_PASSWORD is set (local runs stay open, as before).
 *
 * Researchers sign in with STUDY_PASSWORD and can use everything. A participant opens their link
 * (/?pid=<id>&k=<code>); the code is derived from the participant id and STUDY_SECRET (or the password), so nothing
 * is stored, and it lets them use only what their own reflection needs: their data, their media and cuts, their
 * questionnaire, the agent and the model, and saving their sessions. Every other API is for researchers.
 *
 *   GET  /api/auth/me                     → { required, researcher, participant }
 *   POST /api/auth/login        {password}→ sets the researcher cookie
 *   POST /api/auth/participant  {pid, k}  → sets the participant cookie
 *   POST /api/auth/logout
 */
import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

const required = () => !!process.env.STUDY_PASSWORD;
const secret = () => process.env.STUDY_SECRET || process.env.STUDY_PASSWORD || '';
const mac = (s: string) => crypto.createHmac('sha256', secret()).update(s).digest('base64url');
const researcherToken = () => mac('researcher');
/** A participant's access code (in their link). */
export const participantCode = (pid: string) => mac(`participant:${pid.toLowerCase()}`).slice(0, 10);

function same(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function cookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function setCookie(req: IncomingMessage, res: ServerResponse, name: string, value: string, maxAge = 30 * 24 * 3600) {
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  const prev = res.getHeader('Set-Cookie');
  const list = Array.isArray(prev) ? prev : prev ? [String(prev)] : [];
  res.setHeader('Set-Cookie', [...list, `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`]);
}

function isResearcher(req: IncomingMessage): boolean {
  const c = cookies(req).fs_r;
  return !!c && same(c, researcherToken());
}

/** The participant this browser signed in as, if any. */
function participantOf(req: IncomingMessage): string | null {
  const c = cookies(req).fs_p ?? '';
  const i = c.lastIndexOf('.');
  if (i <= 0) return null;
  const pid = c.slice(0, i);
  return same(c.slice(i + 1), participantCode(pid)) ? pid : null;
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > 10_000) break;
    chunks.push(c as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    return {};
  }
}

function send(res: ServerResponse, status: number, b: unknown) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(b));
}

/** The participant a request is about (query ?pid, or the id in a media path), to check against the signed-in one. */
function pidOf(url: URL): string | null {
  const q = url.searchParams.get('pid');
  if (q) return q;
  // /api/palace/media/<ds>/media/<pid>/... and /api/palace/media/<ds>/media/cuts/<pid>/...
  const m = /^\/api\/palace\/media\/[^/]+\/media\/(?:cuts\/)?([^/]+)\//.exec(url.pathname);
  return m ? decodeURIComponent(m[1]) : null;
}

const PARTICIPANT_ROUTES: Array<[string, RegExp]> = [
  ['GET', /^\/api\/status$/],
  ['GET', /^\/api\/palace\/(status|exists|participant)$/],
  ['GET', /^\/api\/palace\/media\//],
  ['POST', /^\/api\/palace\/memories$/],
  ['POST', /^\/api\/sessions$/],
  ['POST', /^\/api\/llm$/],
  ['POST', /^\/api\/agent\//],
  ['GET', /^\/api\/pilot\/cut$/],
  ['GET', /^\/api\/pilot\/questionnaire$/],
  ['POST', /^\/api\/pilot\/questionnaire$/],
];

/** Handles /api/auth/* and refuses what this browser may not use. true = answered (the caller stops). */
export async function handleAuth(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (url.pathname === '/api/auth/me' && req.method === 'GET') {
    send(res, 200, { required: required(), researcher: !required() || isResearcher(req), participant: participantOf(req) });
    return true;
  }
  if (url.pathname === '/api/auth/login' && req.method === 'POST') {
    const b = await body(req);
    if (!required()) return send(res, 200, { ok: true }), true;
    if (typeof b.password !== 'string' || !same(mac(`pw:${b.password}`), mac(`pw:${process.env.STUDY_PASSWORD}`))) {
      await new Promise((r) => setTimeout(r, 800)); // slow down guessing
      return send(res, 401, { error: 'Wrong password' }), true;
    }
    setCookie(req, res, 'fs_r', researcherToken());
    return send(res, 200, { ok: true }), true;
  }
  if (url.pathname === '/api/auth/participant' && req.method === 'POST') {
    const b = await body(req);
    const pid = typeof b.pid === 'string' ? b.pid.trim() : '';
    const k = typeof b.k === 'string' ? b.k.trim() : '';
    if (!required()) return send(res, 200, { ok: true }), true;
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(pid) || !same(k, participantCode(pid))) {
      await new Promise((r) => setTimeout(r, 800));
      return send(res, 401, { error: 'That link or code is not right' }), true;
    }
    setCookie(req, res, 'fs_p', `${pid}.${k}`);
    return send(res, 200, { ok: true, pid }), true;
  }
  if (url.pathname === '/api/auth/logout' && req.method === 'POST') {
    setCookie(req, res, 'fs_r', '', 0);
    setCookie(req, res, 'fs_p', '', 0);
    return send(res, 200, { ok: true }), true;
  }

  if (!required() || isResearcher(req)) return false;
  const who = participantOf(req);
  const allowed = PARTICIPANT_ROUTES.some(([m, re]) => m === req.method && re.test(url.pathname));
  if (!who || !allowed) return send(res, 401, { error: 'Please sign in' }), true;
  const about = pidOf(url);
  if (about && about.toLowerCase() !== who.toLowerCase()) return send(res, 403, { error: 'Not your data' }), true;
  return false;
}
