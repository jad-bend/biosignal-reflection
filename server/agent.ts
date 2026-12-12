/**
 * The single reflection agent (memory-palace/agent, Python + smolagents), for pilot days.
 *
 *   POST /api/agent/<plan|reply|insight|update_model>   body: the request (memory-palace/agent/single.py). Streams JSON lines back:
 *        {"type":"run","run":id} first, then the agent's {"type":"step"}, {"type":"call"} and finally {"type":"result"}.
 *   POST /api/agent/answer?run=<id>        body: {id, output, is_error, stop}: the app's answer to one "call" (its own
 *        tools, such as evidence cards and the safety flag, run in the browser where the session lives).
 *
 * One Python process per task; it is stopped when the browser goes away or after AGENT_TIMEOUT_MS. The OpenAI key is
 * read by the Python side from .env.local, as for pilot processing; it never reaches the browser.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { liveBackend, llmMode } from './env';

const TASKS = new Set(['plan', 'reply', 'insight', 'update_model']);
const AGENT_TIMEOUT_MS = 180_000;
const runs = new Map<string, ChildProcessWithoutNullStreams>();

function python(root: string): string {
  if (process.env.PILOT_PYTHON) return process.env.PILOT_PYTHON;
  for (const p of ['memory-palace/.venv/python.exe', 'memory-palace/.venv/Scripts/python.exe', 'memory-palace/.venv/bin/python']) {
    if (fs.existsSync(path.join(root, p))) return path.join(root, p);
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

async function body(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function send(res: ServerResponse, status: number, b: unknown) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(b));
}

export async function handleAgent(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (!url.pathname.startsWith('/api/agent/')) return false;
  if (req.method !== 'POST') return send(res, 405, { error: 'POST only' }), true;
  const task = url.pathname.slice('/api/agent/'.length);

  if (task === 'answer') {
    const child = runs.get(url.searchParams.get('run') ?? '');
    if (!child) return send(res, 404, { error: 'No such agent run (it finished or timed out).' }), true;
    const line = JSON.stringify(JSON.parse((await body(req)) || '{}'));
    child.stdin.write(line + '\n');
    return send(res, 200, { ok: true }), true;
  }
  if (!TASKS.has(task)) return send(res, 404, { error: 'Unknown agent task' }), true;
  if (llmMode() !== 'live' || liveBackend() !== 'openai')
    return send(res, 503, { error: 'The single agent needs the OpenAI key (live mode); the app uses its classic agents instead.' }), true;

  const request = JSON.parse((await body(req)) || '{}') as { pid?: string; date?: string };
  if (!request.pid || !/^[\w.-]{1,64}$/.test(request.pid) || !request.date || !/^\d{4}-\d{2}-\d{2}$/.test(request.date))
    return send(res, 400, { error: 'pid and date are required' }), true;

  const root = process.cwd();
  const id = crypto.randomUUID();
  const child = spawn(python(root), ['-m', 'agent.run', task], {
    cwd: path.join(root, 'memory-palace'), windowsHide: true,
    env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' },
  });
  runs.set(id, child);
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/x-ndjson');
  res.setHeader('Cache-Control', 'no-store');
  res.write(JSON.stringify({ type: 'run', run: id }) + '\n');

  let ended = false;
  let stderr = '';
  let gotResult = false;
  const finish = (extra?: unknown) => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    runs.delete(id);
    if (extra) res.write(JSON.stringify(extra) + '\n');
    res.end();
    if (child.exitCode === null) child.kill();
  };
  const timer = setTimeout(() => finish({ type: 'result', result: { error: `The agent took longer than ${AGENT_TIMEOUT_MS / 1000} s.` } }), AGENT_TIMEOUT_MS);
  let buf = '';
  child.stdout.on('data', (d: Buffer) => {
    buf += d.toString('utf8');
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line || ended) continue;
      if (line.startsWith('{"type": "result"') || line.startsWith('{"type":"result"')) gotResult = true;
      res.write(line + '\n');
    }
  });
  child.stderr.on('data', (d: Buffer) => (stderr = (stderr + d.toString('utf8')).slice(-4000)));
  child.on('error', (e) => finish({ type: 'result', result: { error: `Could not start Python (${python(root)}): ${e.message}` } }));
  child.on('close', (code) => finish(gotResult ? undefined : { type: 'result', result: { error: `The agent stopped (exit ${code}): ${stderr.trim().split('\n').slice(-3).join(' ')}` } }));
  res.on('close', () => finish());
  child.stdin.write(JSON.stringify(request) + '\n');
  return true;
}
