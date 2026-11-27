import fs from 'node:fs';
import path from 'node:path';
import { CONFIG } from '../src/core/config';
import { checkBundle, type PromptBundle } from '../src/core/prompts';

export function loadPromptsFromDisk(version: string = CONFIG.promptVersion, root = process.cwd()): PromptBundle {
  const dir = path.join(root, 'prompts', version);
  const bundle: PromptBundle = {};
  for (const f of fs.readdirSync(dir)) if (f.endsWith('.md')) bundle[f.slice(0, -3)] = fs.readFileSync(path.join(dir, f), 'utf8');
  return checkBundle(bundle);
}
