/**
 * Prompt files live in prompts/<version>/*.md. Callers load the files
 * (browser: import.meta.glob, Node: fs) and pass them in as a bundle.
 */
import { CONFIG, type Mode } from './config';
import type { TurnPlan } from './turnCheck';

/** filename without .md → contents */
export type PromptBundle = Record<string, string>;

const REQUIRED = ['system', 'emotion', 'reasoning', 'session-start', 'mode', 'last-turn', 'turn-first', 'turn-open', 'turn-reflect', 'turn-distress', 'turn-vary', 'classify', 'tiebreak', 'check'];

export function checkBundle(b: PromptBundle): PromptBundle {
  const missing = REQUIRED.filter((k) => !(k in b));
  if (missing.length) throw new Error(`prompts/${CONFIG.promptVersion} is missing: ${missing.join(', ')}`);
  return b;
}

const fill = (tpl: string, vars: Record<string, string | number>) =>
  tpl.replace(/\{\{(\w+)\}\}/g, (_, k) => (k in vars ? String(vars[k]) : `{{${k}}}`));

/** Same system prompt in both conditions; only the per-turn mode message differs. */
export function agentSystemPrompt(b: PromptBundle): string {
  return fill(b.system, { EMOTION_MODE: b.emotion.trim(), REASONING_MODE: b.reasoning.trim() }).trim();
}

const TRUST_WORDS: Record<string, string> = {
  memory: 'their memory',
  record: 'the record',
  between: 'somewhere in between',
  unsure: "they're not sure",
};

export function sessionStartMessage(
  b: PromptBundle,
  sessionId: string,
  episodeId: string,
  ctx: { divergence: string | null; trust: string | null },
): string {
  return fill(b['session-start'], {
    SESSION_ID: sessionId,
    EPISODE_ID: episodeId,
    DIVERGENCE: ctx.divergence ?? 'No body record was available for this moment.',
    TRUST: ctx.trust ? TRUST_WORDS[ctx.trust] ?? ctx.trust : 'no answer',
  }).trim();
}

const PLAN_NOTE: Record<TurnPlan, string> = { first: 'turn-first', open: 'turn-open', reflect_only: 'turn-reflect', distress: 'turn-distress', closing: 'last-turn' };
const PLAN_NAME: Record<TurnPlan, string> = { first: 'FIRST', open: 'OPEN', reflect_only: 'REFLECT_ONLY', distress: 'REFLECT_ONLY', closing: 'CLOSING' };

const MOVE_NAME: Record<string, string> = { reflection: 'saying back what they felt', unspoken: "naming what's unspoken", 'make-sense': 'making sense of the feeling', normalize: 'normalizing' };

/** lastMove: the previous reply's validation move, if any (the note asks for a different one). */
export function modeMessage(
  b: PromptBundle, mode: Mode, turn: number, maxTurns: number, plan: TurnPlan = 'open', lastMove?: string, divergence?: string | null,
): string {
  const vary = lastMove && plan !== 'closing' ? ` ${fill(b['turn-vary'].trim(), { MOVE: MOVE_NAME[lastMove] ?? lastMove })}` : '';
  const note = fill(b[PLAN_NOTE[plan]].trim(), { DIVERGENCE: divergence ?? 'not available' });
  return fill(b.mode, {
    MODE: mode.toUpperCase(),
    MODE_TITLE: mode === 'emotion' ? 'Emotion' : 'Reasoning',
    TURN: turn,
    MAX_TURNS: maxTurns,
    PLAN: PLAN_NAME[plan],
    PLAN_NOTE: note + vary,
  }).trim();
}

export function tiebreakSystemPrompt(b: PromptBundle, allowNone: boolean): string {
  return fill(b.tiebreak, {
    NONE_OPTION: allowNone
      ? "- none: the person's memory already matches the evidence closely and the moment doesn't call for either kind of support.\n"
      : '',
  }).trim();
}
