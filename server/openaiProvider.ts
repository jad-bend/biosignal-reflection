/**
 * Live provider over OpenAI's Responses API. Server/Node only; the key never
 * reaches the browser. (Chat Completions rejects tools + reasoning_effort on
 * gpt-5.5, so this uses /v1/responses.)
 *
 * The app's transcript format is Anthropic-shaped (see src/core/llm/types.ts),
 * so this file translates in both directions:
 *   - text / tool_use / tool_result blocks ⇄ message / function_call / function_call_output items
 *   - the per-turn mode message (role:"system" mid-conversation) stays a system message
 *   - thinking blocks don't exist here and are skipped
 * Requests use store:false, so OpenAI keeps no copy of the conversation for
 * later retrieval.
 */
import OpenAI from 'openai';
import type { FunctionTool, ResponseCreateParamsNonStreaming, ResponseInputItem } from 'openai/resources/responses/responses';
import { CONFIG } from '../src/core/config';
import { TOOL_AGENT_PURPOSES, type ApiContentBlock, type ApiMessage, type LLMProvider, type LLMRequest, type LLMResponse } from '../src/core/llm/types';

export const OPENAI_DEFAULT_MODEL = 'gpt-5.5';

/** Reasoning models take reasoning.effort; older chat models reject it. */
const isReasoningModel = (m: string) => /^(gpt-5|gpt-6|o\d)/.test(m);

type Block = { type: string; [k: string]: unknown };

function toInput(messages: ApiMessage[]): ResponseInputItem[] {
  const out: ResponseInputItem[] = [];
  const msg = (role: string, content: string): ResponseInputItem =>
    ({ type: 'message', role: role === 'system' ? 'system' : role === 'assistant' ? 'assistant' : 'user', content }) as ResponseInputItem;
  for (const m of messages) {
    const role = m.role as string;
    if (typeof m.content === 'string') {
      out.push(msg(role, m.content));
      continue;
    }
    const blocks = m.content as unknown as Block[];
    for (const b of blocks) {
      if (b.type === 'text' && b.text) out.push(msg(role, b.text as string));
      else if (b.type === 'tool_use')
        out.push({ type: 'function_call', call_id: b.id as string, name: b.name as string, arguments: JSON.stringify(b.input ?? {}) });
      else if (b.type === 'tool_result') {
        const c = b.content;
        const text = typeof c === 'string' ? c : Array.isArray(c) ? (c as Block[]).map((x) => (x.text as string) ?? '').join('') : '';
        out.push({ type: 'function_call_output', call_id: b.tool_use_id as string, output: b.is_error ? `Error: ${text}` : text });
      }
    }
  }
  return out;
}

export class OpenAIProvider implements LLMProvider {
  readonly kind = 'live' as const;
  readonly model = process.env.OPENAI_MODEL || OPENAI_DEFAULT_MODEL;
  // Reads OPENAI_API_KEY (.env.local).
  private client = new OpenAI();

  async complete(req: LLMRequest): Promise<LLMResponse> {
    const effort = TOOL_AGENT_PURPOSES.includes(req.purpose) ? CONFIG.agentEffort : CONFIG.classifierEffort;
    const tools: FunctionTool[] | undefined = req.tools?.map((t) => ({
      type: 'function',
      name: t.name,
      description: t.description,
      parameters: t.input_schema as Record<string, unknown>,
      strict: true,
    }));
    const params: ResponseCreateParamsNonStreaming = {
      model: this.model,
      instructions: req.system,
      input: toInput(req.messages),
      max_output_tokens: 16000,
      store: false,
      ...(isReasoningModel(this.model) ? { reasoning: { effort } } : {}),
      ...(tools ? { tools, tool_choice: req.toolChoice ?? 'auto' } : {}),
      ...(req.outputSchema
        ? { text: { format: { type: 'json_schema', name: `${req.purpose}_output`, schema: req.outputSchema, strict: true } } }
        : {}),
    };
    const res = await this.client.responses.create(params);

    const content: Block[] = [];
    let refused = false;
    for (const item of res.output) {
      if (item.type === 'message') {
        for (const c of item.content) {
          if (c.type === 'output_text') content.push({ type: 'text', text: c.text, citations: null });
          else if (c.type === 'refusal') (refused = true), content.push({ type: 'text', text: c.refusal, citations: null });
        }
      } else if (item.type === 'function_call') {
        let input: unknown = {};
        try {
          input = JSON.parse(item.arguments || '{}');
        } catch {
          /* malformed arguments: the tool layer will reject the empty input */
        }
        content.push({ type: 'tool_use', id: item.call_id, name: item.name, input });
      }
    }
    const stop = refused
      ? 'refusal'
      : res.status === 'incomplete'
        ? res.incomplete_details?.reason === 'content_filter' ? 'refusal' : 'max_tokens'
        : content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn';

    return {
      content: content as unknown as ApiContentBlock[],
      stop_reason: stop,
      model: res.model,
      usage: res.usage
        ? {
            input_tokens: res.usage.input_tokens,
            output_tokens: res.usage.output_tokens,
            cache_read_input_tokens: res.usage.input_tokens_details?.cached_tokens ?? null,
          }
        : undefined,
    };
  }
}
