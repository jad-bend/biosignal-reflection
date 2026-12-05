/**
 * The one wrapper every LLM call goes through (§5.5). Swap the model in
 * config.ts; swap the provider by implementing LLMProvider.
 *
 * Message/tool shapes are the Anthropic SDK's beta types, so transcripts can
 * be replayed verbatim (thinking blocks included).
 */
import type Anthropic from '@anthropic-ai/sdk';

export type ApiMessage = Anthropic.Beta.Messages.BetaMessageParam;
export type ApiTool = Anthropic.Beta.Messages.BetaTool;
export type ApiContentBlock = Anthropic.Beta.Messages.BetaContentBlock;

/**
 * agent: the reflection guide. patterns / pick: background agents with tools (same effort as the guide).
 * match / claims / granularity / classify / check: single structured calls (low effort).
 */
export type LLMPurpose = 'agent' | 'patterns' | 'pick' | 'match' | 'claims' | 'granularity' | 'classify' | 'check';
export const TOOL_AGENT_PURPOSES: LLMPurpose[] = ['agent', 'patterns', 'pick'];

export interface LLMRequest {
  purpose: LLMPurpose;
  system: string;
  messages: ApiMessage[];
  tools?: ApiTool[];
  /** 'none' forces a text reply without changing the tool list. */
  toolChoice?: 'auto' | 'none';
  /** JSON schema for structured output (classifier, tie-break). */
  outputSchema?: Record<string, unknown>;
}

export interface LLMResponse {
  content: ApiContentBlock[];
  stop_reason: string | null;
  /** The model that actually served the call (differs if a fallback ran). */
  model: string;
  usage?: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null };
}

export interface LLMProvider {
  readonly kind: 'live' | 'scripted';
  /** Configured model id, logged on the session (each turn also logs the model that served it). */
  readonly model?: string;
  complete(req: LLMRequest): Promise<LLMResponse>;
}

export function textOf(content: ApiContentBlock[]): string {
  return content
    .filter((b): b is Extract<ApiContentBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('')
    .trim();
}
