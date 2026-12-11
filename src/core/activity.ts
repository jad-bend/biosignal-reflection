/**
 * Agent activity, for watching the agents work (dev viewer, console, demos).
 * Every agent tool call, model call, cue nudge and measurement is emitted here.
 * Nothing reads it for the study: the session record stays the source of truth.
 * Framework-free and harmless in Node (no listeners).
 */
import type { LLMProvider } from './llm/types';

export type ActivityWho = 'pattern agent' | 'pick agent' | 'single agent' | 'guide' | 'orchestrator' | 'measure' | 'model';

export interface ActivityEvent {
  id: number;
  ts: number;
  who: ActivityWho;
  kind: 'tool' | 'llm' | 'step' | 'measure' | 'reply';
  /** tool name, step name, or model purpose */
  title: string;
  /** one line in plain words */
  detail?: string;
  input?: unknown;
  output?: unknown;
  is_error?: boolean;
  ms?: number;
}

type Listener = (e: ActivityEvent) => void;
const listeners = new Set<Listener>();
const history: ActivityEvent[] = [];
const MAX = 600;
let next = 1;

export function emitActivity(e: Omit<ActivityEvent, 'id' | 'ts'>): void {
  if (!listeners.size && typeof window === 'undefined') return;
  const ev: ActivityEvent = { ...e, id: next++, ts: Date.now() };
  history.push(ev);
  if (history.length > MAX) history.splice(0, history.length - MAX);
  for (const l of listeners) l(ev);
}

export function onActivity(l: Listener): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export const activityHistory = (): ActivityEvent[] => [...history];

export function clearActivity(): void {
  history.length = 0;
  for (const l of listeners) l({ id: next++, ts: Date.now(), who: 'orchestrator', kind: 'step', title: 'cleared' });
}

export const whoForPurpose = (p: string): ActivityWho => (p === 'patterns' ? 'pattern agent' : p === 'pick' ? 'pick agent' : p === 'agent' ? 'guide' : 'measure');

/** Wraps a provider so every model call shows up as activity (purpose, time, tokens). */
export function withActivity(llm: LLMProvider): LLMProvider {
  return {
    kind: llm.kind,
    model: llm.model,
    async complete(req) {
      const t0 = Date.now();
      try {
        const res = await llm.complete(req);
        const tools = res.content.filter((b) => b.type === 'tool_use').map((b) => (b as { name: string }).name);
        emitActivity({
          who: 'model', kind: 'llm', title: req.purpose, ms: Date.now() - t0,
          detail: `${res.model}${res.usage ? ` · ${res.usage.input_tokens} in / ${res.usage.output_tokens} out` : ''}${tools.length ? ` · asked for ${tools.join(', ')}` : ''} · ${res.stop_reason}`,
        });
        return res;
      } catch (e) {
        emitActivity({ who: 'model', kind: 'llm', title: req.purpose, ms: Date.now() - t0, detail: (e as Error).message, is_error: true });
        throw e;
      }
    },
  };
}
