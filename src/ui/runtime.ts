/** Browser wiring: prompts, LLM provider, session storage. */
import { withActivity } from '../core/activity';
import { CONFIG } from '../core/config';
import { ScriptedProvider } from '../core/llm/scripted';
import { dataSource } from '../core/memoryPalace';
import type { LLMProvider, LLMRequest, LLMResponse } from '../core/llm/types';
import { checkBundle, type PromptBundle } from '../core/prompts';
import type { SessionRecord } from '../core/session';

// ---------- prompts (bundled at build time from prompts/<version>/*.md) ----------
const files = import.meta.glob('../../prompts/*/*.md', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

export function loadPrompts(version: string = CONFIG.promptVersion): PromptBundle {
  const bundle: PromptBundle = {};
  for (const [p, text] of Object.entries(files)) {
    const m = /prompts\/([^/]+)\/([^/]+)\.md$/.exec(p);
    if (m && m[1] === version) bundle[m[2]] = text;
  }
  return checkBundle(bundle);
}

// ---------- LLM ----------
class HttpProxyProvider implements LLMProvider {
  readonly kind = 'live' as const;
  constructor(readonly model: string) {}
  async complete(req: LLMRequest): Promise<LLMResponse> {
    const r = await fetch('/api/llm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(req) });
    const body = await r.json();
    if (!r.ok) throw new Error(body.error ?? `HTTP ${r.status}`);
    return body as LLMResponse;
  }
}

export async function chooseProvider(forced: string | null): Promise<LLMProvider> {
  return withActivity(await pickProvider(forced));
}

async function pickProvider(forced: string | null): Promise<LLMProvider> {
  if (forced === 'scripted') return new ScriptedProvider();
  try {
    const r = await fetch('/api/status');
    const s = await r.json();
    if (s.llm === 'live') return new HttpProxyProvider(s.model);
  } catch {
    /* no server: static build → scripted */
  }
  return new ScriptedProvider();
}

// ---------- URL params ----------
export function readParams() {
  const q = new URLSearchParams(location.search);
  return {
    pid: q.get('pid') ?? dataSource().defaultParticipant ?? 'P2026',
    llm: q.get('llm'),
    date: q.get('date'),
    /** study manipulation override: similar | contrasting | none (default: rotates per participant) */
    precedent: q.get('precedent'),
    /** pilot A/B override: agent | self (default: alternates per moment, counterbalanced by person) */
    review: q.get('review'),
    /** pilot: reflect on this one film (its container id), chosen by the researcher on the console */
    film: q.get('film'),
    /** ?dev=1 opens the agent activity viewer */
    dev: q.get('dev') === '1',
    /** ?debug=1 shows the researcher controls (study bar, data switch, participant picker). Off for participants. */
    debug: q.has('debug') && q.get('debug') !== '0',
  };
}

// ---------- sessions: localStorage first, mirrored to the local server ----------
const KEY = 'wisermind.sessions.v1';

export function loadSessions(): SessionRecord[] {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? '[]');
  } catch {
    return [];
  }
}

const pending = new Map<string, ReturnType<typeof setTimeout>>();
export function saveSession(s: SessionRecord) {
  const all = loadSessions().filter((x) => x.session_id !== s.session_id);
  all.push(s);
  localStorage.setItem(KEY, JSON.stringify(all));
  // Debounced mirror to data/sessions/<id>.json; harmless if no server.
  // (one timer per session, so a session saved right before the next one starts still gets there)
  clearTimeout(pending.get(s.session_id));
  const snapshot = JSON.stringify(s);
  pending.set(s.session_id, setTimeout(() => {
    pending.delete(s.session_id);
    fetch('/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: snapshot }).catch(() => {});
  }, 300));
}

export function exportSessions(pid?: string) {
  const all = loadSessions().filter((s) => !pid || s.pid === pid);
  const blob = new Blob([JSON.stringify(all, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `biosignal-reflection-sessions${pid ? `-${pid}` : ''}-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
}
