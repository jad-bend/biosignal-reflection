/**
 * Tiny local backend, mounted in the Vite dev server and in server/start.ts.
 *   GET  /api/status        → { llm: 'live'|'scripted', backend, model }
 *   POST /api/llm           → proxies one LLMRequest to Claude or OpenAI (key stays here)
 *   POST /api/sessions      → writes data/sessions/<session_id>.json
 *   GET  /api/sessions      → all saved sessions (for export)
 *   /api/palace/*           → Memory Palace data (server/palace.ts)
 *   /api/pilot/*            → pilot uploads and processing, for the researcher page (server/pilot.ts)
 *   /api/agent/*            → the single reflection agent for pilot days (server/agent.ts, memory-palace/agent)
 *   /api/stream/*           → films watched in any browser tab, from the Film Clock extension (server/stream.ts)
 *   POST /api/export        → one viewing + its Biosignal Live recording, aligned and zipped (server/export.ts)
 */
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { CONFIG } from '../src/core/config';
import type { LLMRequest } from '../src/core/llm/types';
import OpenAI from 'openai';
import type { LLMProvider } from '../src/core/llm/types';
import { liveBackend, llmMode, loadLocalEnv } from './env';
import { handleAgent } from './agent';
import { handleAuth } from './auth';
import { handleConsole, sessionsDir } from './console';
import { handleExport } from './export';
import { handlePalace } from './palace';
import { handlePilot } from './pilot';
import { createLiveProvider } from './providers';
import { handleStream } from './stream';

loadLocalEnv();
let provider: (LLMProvider & { model: string }) | null = null;
const liveModel = () => (provider ??= createLiveProvider()).model;

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}

const ALLOWED_PURPOSES = new Set(['agent', 'patterns', 'pick', 'match', 'claims', 'granularity', 'classify', 'check']);

export async function handleApi(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (!url.pathname.startsWith('/api/')) return false;

  try {
    if (await handleAuth(req, res, url)) return true; // login, and refuses what this browser may not use (hosted only)
    if (await handlePalace(req, res, url)) return true;
    if (await handlePilot(req, res, url)) return true;
    if (await handleAgent(req, res, url)) return true;
    if (await handleConsole(req, res, url)) return true;
    if (await handleStream(req, res, url)) return true;
    if (await handleExport(req, res, url)) return true;

    if (url.pathname === '/api/status' && req.method === 'GET') {
      const live = llmMode() === 'live';
      send(res, 200, { llm: llmMode(), backend: live ? (liveBackend() ?? 'anthropic') : null, model: live ? liveModel() : null, prompt_version: CONFIG.promptVersion });
      return true;
    }

    if (url.pathname === '/api/llm' && req.method === 'POST') {
      if (llmMode() !== 'live') return send(res, 503, { error: 'No API key configured; the app is in scripted mode.' }), true;
      const body = (await readJson(req)) as LLMRequest;
      if (!ALLOWED_PURPOSES.has(body.purpose) || !Array.isArray(body.messages) || typeof body.system !== 'string')
        return send(res, 400, { error: 'Bad request' }), true;
      provider ??= createLiveProvider();
      // The model, effort and fallback come from server config; the browser cannot choose them.
      const out = await provider.complete(body);
      send(res, 200, out);
      return true;
    }

    if (url.pathname === '/api/sessions' && req.method === 'POST') {
      const s = (await readJson(req)) as { session_id?: string };
      if (!s.session_id || !/^[\w.-]+$/.test(s.session_id)) return send(res, 400, { error: 'Bad session id' }), true;
      fs.mkdirSync(sessionsDir(), { recursive: true });
      fs.writeFileSync(path.join(sessionsDir(), `${s.session_id}.json`), JSON.stringify(s, null, 2));
      send(res, 200, { ok: true });
      return true;
    }

    if (url.pathname === '/api/sessions' && req.method === 'GET') {
      const files = fs.existsSync(sessionsDir()) ? fs.readdirSync(sessionsDir()).filter((f) => f.endsWith('.json')) : [];
      send(res, 200, files.map((f) => JSON.parse(fs.readFileSync(path.join(sessionsDir(), f), 'utf8'))));
      return true;
    }

    send(res, 404, { error: 'Not found' });
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) send(res, 401, { error: 'Claude API key was rejected.' });
    else if (e instanceof Anthropic.RateLimitError) send(res, 429, { error: 'Rate limited; try again shortly.' });
    else if (e instanceof Anthropic.BadRequestError) send(res, 400, { error: `Claude API: ${e.message}` });
    else if (e instanceof Anthropic.APIError) send(res, 502, { error: `Claude API error ${e.status}: ${e.message}` });
    else if (e instanceof OpenAI.AuthenticationError) send(res, 401, { error: 'OpenAI API key was rejected.' });
    else if (e instanceof OpenAI.RateLimitError) send(res, 429, { error: 'Rate limited; try again shortly.' });
    else if (e instanceof OpenAI.APIError) send(res, e.status === 400 ? 400 : 502, { error: `OpenAI API error ${e.status}: ${e.message}` });
    else send(res, 500, { error: (e as Error).message });
  }
  return true;
}
