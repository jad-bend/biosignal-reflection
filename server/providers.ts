import type { LLMProvider } from '../src/core/llm/types';
import { AnthropicProvider } from './anthropicProvider';
import { liveBackend } from './env';
import { OpenAIProvider } from './openaiProvider';

/** The live provider for whichever key is configured (see liveBackend). */
export function createLiveProvider(): LLMProvider & { model: string } {
  return liveBackend() === 'openai' ? new OpenAIProvider() : new AnthropicProvider();
}
