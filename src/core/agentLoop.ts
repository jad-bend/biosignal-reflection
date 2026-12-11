/**
 * A small tool-use loop shared by the background agents (pattern finder, pick,
 * recall matching). The model calls read-only tools until it calls the finish
 * tool; every call is kept as a step, with a plain-language line the UI can
 * show while the agent works (the swirl).
 */
import { emitActivity, whoForPurpose } from './activity';
import type { ApiContentBlock, ApiMessage, ApiTool, LLMProvider, LLMPurpose } from './llm/types';
import { textOf } from './llm/types';

export interface AgentStep {
  tool: string;
  input: unknown;
  /** what the person may see while it works, e.g. "Looking at your mornings" */
  note: string;
  output: unknown;
  is_error: boolean;
  ts: string;
}

export interface LoopResult<T> {
  result: T | null;
  steps: AgentStep[];
  /** the model's last text, if it stopped without finishing */
  text: string;
  rounds: number;
  model: string | null;
  usage: Array<{ input_tokens: number; output_tokens: number }>;
  error?: string;
}

export interface ToolRun {
  output: unknown;
  is_error?: boolean;
  /** plain words for the swirl; omit to show nothing */
  note?: string;
}

export async function runToolLoop<T>(args: {
  llm: LLMProvider;
  purpose: LLMPurpose;
  system: string;
  user: string;
  tools: ApiTool[];
  finishTool: string;
  execute: (name: string, input: Record<string, unknown>) => ToolRun;
  /** validates the finish input; return an error string to send back to the model */
  finish: (input: Record<string, unknown>) => { value: T } | { error: string };
  maxRounds?: number;
  onStep?: (s: AgentStep) => void;
}): Promise<LoopResult<T>> {
  const messages: ApiMessage[] = [{ role: 'user', content: args.user }];
  const steps: AgentStep[] = [];
  const usage: LoopResult<T>['usage'] = [];
  let model: string | null = null;
  const max = args.maxRounds ?? 8;
  for (let round = 1; round <= max; round++) {
    const res = await args.llm.complete({ purpose: args.purpose, system: args.system, messages, tools: args.tools });
    model = res.model;
    if (res.usage) usage.push({ input_tokens: res.usage.input_tokens, output_tokens: res.usage.output_tokens });
    messages.push({ role: 'assistant', content: res.content as unknown as ApiMessage['content'] } as ApiMessage);
    const uses = res.content.filter((b): b is Extract<ApiContentBlock, { type: 'tool_use' }> => b.type === 'tool_use');
    if (!uses.length) return { result: null, steps, text: textOf(res.content), rounds: round, model, usage, error: 'stopped without finishing' };
    const results = [];
    for (const u of uses) {
      const input = (u.input ?? {}) as Record<string, unknown>;
      if (u.name === args.finishTool) {
        const f = args.finish(input);
        emitActivity({ who: whoForPurpose(args.purpose), kind: 'tool', title: u.name, detail: 'value' in f ? 'finished' : `sent back: ${f.error}`, input, is_error: !('value' in f) });
        if ('value' in f) return { result: f.value, steps, text: '', rounds: round, model, usage };
        results.push({ type: 'tool_result' as const, tool_use_id: u.id, content: JSON.stringify({ error: f.error }), is_error: true });
        continue;
      }
      let run: ToolRun;
      try {
        run = args.execute(u.name, input);
      } catch (e) {
        run = { output: { error: (e as Error).message }, is_error: true };
      }
      const step: AgentStep = { tool: u.name, input, note: run.note ?? '', output: run.output, is_error: !!run.is_error, ts: new Date().toISOString() };
      steps.push(step);
      args.onStep?.(step);
      emitActivity({ who: whoForPurpose(args.purpose), kind: 'tool', title: u.name, detail: step.note || undefined, input, output: run.output, is_error: step.is_error });
      results.push({ type: 'tool_result' as const, tool_use_id: u.id, content: JSON.stringify(run.output), is_error: !!run.is_error });
    }
    messages.push({ role: 'user', content: results });
  }
  return { result: null, steps, text: '', rounds: max, model, usage, error: `no result after ${max} rounds` };
}
