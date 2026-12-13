/**
 * Prompt files live in prompts/<version>/*.md. Callers load the files
 * (browser: import.meta.glob, Node: fs) and pass them in as a bundle.
 */
import { CONFIG } from './config';
import type { TurnPlan } from './turnCheck';

/** filename without .md → contents */
export type PromptBundle = Record<string, string>;

const REQUIRED = ['system', 'session-start', 'turn', 'last-turn', 'turn-first', 'turn-detail', 'turn-feeling', 'turn-refine', 'turn-distress', 'turn-precedent', 'turn-pattern', 'turn-cue', 'classify', 'check', 'patterns', 'pick', 'match', 'claims', 'granularity'];

export function checkBundle(b: PromptBundle): PromptBundle {
  const missing = REQUIRED.filter((k) => !(k in b));
  if (missing.length) throw new Error(`prompts/${CONFIG.promptVersion} is missing: ${missing.join(', ')}`);
  return b;
}

const fill = (tpl: string, vars: Record<string, string | number>) =>
  tpl.replace(/\{\{(\w+)\}\}/g, (_, k) => (k in vars ? String(vars[k]) : `{{${k}}}`));

/** v0.6: one reflection guide for everyone (no modes). */
export function agentSystemPrompt(b: PromptBundle): string {
  return b.system.trim();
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
  ctx: { divergence: string | null; trust: string | null; two?: { personal: boolean } | null },
): string {
  // v0.9: two lines (calm … excited, unpleasant … pleasant) next to estimates from the heart, or one line of intensity.
  const drawing = ctx.two
    ? `Two lines. Before seeing any data, the person drew how calm or excited they felt and how unpleasant or pleasant it felt through this moment. They have now seen each line next to an estimate of the same thing from their heart (${ctx.two.personal ? 'from models chosen for them by testing on their own earlier ratings' : 'from a general model, not calibrated on them'}), with their heart rate beside the calm-to-excited one.`
    : "One line. Before seeing any data, the person drew how intense this moment felt. They have now seen their line next to their body's record.";
  return fill(b['session-start'], {
    SESSION_ID: sessionId,
    EPISODE_ID: episodeId,
    DRAWING: drawing,
    DIVERGENCE: ctx.divergence ?? 'No body record was available for this moment.',
    TRUST: ctx.trust ? TRUST_WORDS[ctx.trust] ?? ctx.trust : 'no answer',
  }).trim();
}

// The cue reply's note is the cue ladder's (turn-cue, filled in by the orchestrator), so its base note is the detail one.
const PLAN_NOTE: Record<TurnPlan, string> = { first: 'turn-first', detail: 'turn-detail', feeling: 'turn-feeling', refine: 'turn-refine', cue: '', distress: 'turn-distress', closing: 'last-turn' };
const PLAN_NAME: Record<TurnPlan, string> = { first: 'FIRST', detail: 'DETAIL', feeling: 'FEELING', refine: 'REFINE', cue: 'CUE', distress: 'DISTRESS', closing: 'CLOSING' };

/** The system message before each reply: the reply type, its note, and what code adds for this reply (extra). */
export function turnMessage(
  b: PromptBundle, turn: number, maxTurns: number, plan: TurnPlan = 'detail', divergence?: string | null, extra?: string,
): string {
  const base = PLAN_NOTE[plan] ? fill(b[PLAN_NOTE[plan]].trim(), { DIVERGENCE: divergence ?? 'not available' }) : '';
  return fill(b.turn, {
    TURN: turn,
    MAX_TURNS: maxTurns,
    PLAN: PLAN_NAME[plan],
    PLAN_NOTE: [base, extra].filter(Boolean).join(' '),
  }).trim();
}
