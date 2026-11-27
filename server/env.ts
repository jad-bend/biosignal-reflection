import fs from 'node:fs';
import path from 'node:path';

/** Load .env.local / .env (gitignored) into process.env without overriding real env vars. */
export function loadLocalEnv(root = process.cwd()) {
  for (const name of ['.env.local', '.env']) {
    const file = path.join(root, name);
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (!m || line.trim().startsWith('#')) continue;
      const value = m[2].replace(/^["']|["']$/g, '');
      if (value && !(m[1] in process.env)) process.env[m[1]] = value;
    }
  }
}

export type LiveBackend = 'anthropic' | 'openai';

/**
 * Which live API to use. REFLECTION_PROVIDER=anthropic|openai forces one; otherwise
 * the first key found wins (Anthropic, then OpenAI).
 */
export function liveBackend(): LiveBackend | null {
  const forced = process.env.REFLECTION_PROVIDER ?? process.env.WISER_PROVIDER; // WISER_* = old name, still accepted
  if (forced === 'anthropic' || forced === 'openai') return forced;
  if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) return 'anthropic';
  if (process.env.OPENAI_API_KEY) return 'openai';
  return null;
}

/**
 * 'live' when a credential is configured, unless REFLECTION_LLM=scripted.
 * (An `ant auth login` profile also works: set REFLECTION_LLM=live to use it.)
 */
export function llmMode(): 'live' | 'scripted' {
  const forced = process.env.REFLECTION_LLM ?? process.env.WISER_LLM; // WISER_* = old name, still accepted
  if (forced === 'scripted' || forced === 'live') return forced;
  return liveBackend() ? 'live' : 'scripted';
}
