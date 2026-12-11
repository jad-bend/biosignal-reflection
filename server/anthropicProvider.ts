/**
 * Live provider: calls Claude through the official SDK. Server/Node only;
 * the API key never reaches the browser.
 */
import Anthropic from '@anthropic-ai/sdk';
import { CONFIG } from '../src/core/config';
import { TOOL_AGENT_PURPOSES, type LLMProvider, type LLMRequest, type LLMResponse } from '../src/core/llm/types';

export class AnthropicProvider implements LLMProvider {
  readonly kind = 'live' as const;
  readonly model = CONFIG.model;
  // Credentials resolve from ANTHROPIC_API_KEY (.env.local) or an `ant auth login` profile.
  private client = new Anthropic();

  async complete(req: LLMRequest): Promise<LLMResponse> {
    const effort = TOOL_AGENT_PURPOSES.includes(req.purpose) ? CONFIG.agentEffort : CONFIG.classifierEffort;
    const params: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming = {
      model: this.model,
      max_tokens: 16000,
      // Stable prefix (tools + system) is cached across turns; the transcript is append-only.
      cache_control: { type: 'ephemeral' },
      system: req.system,
      messages: req.messages,
      output_config: {
        effort,
        ...(req.outputSchema ? { format: { type: 'json_schema' as const, schema: req.outputSchema } } : {}),
      },
      ...(req.tools ? { tools: req.tools, tool_choice: { type: req.toolChoice ?? 'auto' } } : {}),
      ...(CONFIG.useServerFallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
    };
    const msg = await this.client.beta.messages.create(params);
    return {
      content: msg.content,
      stop_reason: msg.stop_reason,
      model: msg.model,
      usage: {
        input_tokens: msg.usage.input_tokens,
        output_tokens: msg.usage.output_tokens,
        cache_read_input_tokens: msg.usage.cache_read_input_tokens,
      },
    };
  }
}
