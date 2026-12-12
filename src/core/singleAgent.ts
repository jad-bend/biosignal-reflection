/**
 * Client for the single reflection agent (memory-palace/agent via server/agent.ts), used on pilot days instead of
 * the pattern, pick and guide agents. The app's code still owns the turn rules, cue ladder, crisis check and study
 * controls (orchestrator.ts); the agent's calls to the app's own tools come back here and run in the browser.
 * Every caller falls back to the classic path when this throws.
 */
import type { AgentStep } from './agentLoop';

export interface PlanItem {
  episode_id: string;
  reason: string;
  why: string;
  pattern_id: string | null;
}

export interface AgentMeta {
  model: string | null;
  seconds: number;
  steps: AgentStep[];
  tools_used: string[];
  usage: { input_tokens: number; output_tokens: number } | null;
  error?: string | null;
}

export interface ToolAnswer {
  output: unknown;
  is_error: boolean;
  /** "safety" stops the agent at once */
  stop?: string | null;
}

export interface SingleAgent {
  plan(req: Record<string, unknown>, onStep?: (s: AgentStep) => void): Promise<AgentMeta & { plan: PlanItem[] | null }>;
  reply(req: Record<string, unknown>, runTool: (name: string, input: Record<string, unknown>) => ToolAnswer, onStep?: (s: AgentStep) => void): Promise<AgentMeta & { text: string | null; stopped?: string; user_model_version?: number | null }>;
  insight(req: Record<string, unknown>): Promise<AgentMeta & { insight: { insight: string; their_words: string; about: string } | null }>;
  /** between films: revise the running user model from the reflections it hasn't seen (a no-op when there are none) */
  updateModel?(req: { pid: string; date: string }): Promise<AgentMeta & { user_model: Record<string, unknown> | null; skipped?: string; new_sessions?: number }>;
}

type Line = { type: 'run'; run: string } | { type: 'step'; step: AgentStep } | { type: 'call'; id: number; name: string; input: Record<string, unknown> } | { type: 'result'; result: Record<string, unknown> };

/** One task over HTTP: streams steps, answers the agent's tool calls, resolves with the result (throws on error). */
async function runTask<T>(base: string, task: string, req: Record<string, unknown>, onStep?: (s: AgentStep) => void,
  runTool?: (name: string, input: Record<string, unknown>) => ToolAnswer): Promise<T> {
  const res = await fetch(`${base}/api/agent/${task}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(req) });
  if (!res.ok || !res.body) throw new Error(`single agent ${task}: ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let run = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const raw = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!raw) continue;
      const line = JSON.parse(raw) as Line;
      if (line.type === 'run') run = line.run;
      else if (line.type === 'step') onStep?.(line.step);
      else if (line.type === 'call') {
        let ans: ToolAnswer;
        try {
          ans = runTool ? runTool(line.name, line.input) : { output: `${line.name} is not available.`, is_error: true };
        } catch (e) {
          ans = { output: (e as Error).message, is_error: true };
        }
        await fetch(`${base}/api/agent/answer?run=${encodeURIComponent(run)}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: line.id, ...ans }),
        });
      } else if (line.type === 'result') {
        if (line.result.error) throw new Error(`single agent ${task}: ${String(line.result.error)}`);
        return line.result as T;
      }
    }
  }
  throw new Error(`single agent ${task}: no result`);
}

export function httpSingleAgent(base = ''): SingleAgent {
  return {
    plan: (req, onStep) => runTask(base, 'plan', req, onStep),
    reply: (req, runTool, onStep) => runTask(base, 'reply', req, onStep, runTool),
    insight: (req) => runTask(base, 'insight', req),
    updateModel: (req) => runTask(base, 'update_model', req),
  };
}

/** Pilot days use the single agent unless the URL says ?agent=classic. */
export function singleAgentFor(datasetKey: string | undefined, search = typeof location !== 'undefined' ? location.search : ''): SingleAgent | undefined {
  if (datasetKey !== 'pilot') return undefined;
  if (new URLSearchParams(search).get('agent') === 'classic') return undefined;
  return httpSingleAgent();
}
