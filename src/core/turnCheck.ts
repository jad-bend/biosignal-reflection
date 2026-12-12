/**
 * Turn planning and turn checking (prompts v0.4).
 *
 * Planning (before a reply), in code so the rules can't drift:
 *   first        — reply 1: points at where the sketch and the body's record differ most, and asks about it
 *   closing      — the last allowed reply, or the person asked to move on
 *   distress     — the person's latest words show strong distress → validation only
 *   reflect_only — the previous two replies both asked a question → validation only
 *   open         — validation first, then at most one question
 *
 * Checking (after a reply): code counts questions and banned words; a small
 * model call judges whether it opens with validation and labels the move. A
 * reply that fails is regenerated once (see Orchestrator.agentTurn).
 */
import { CONFIG } from './config';
import type { LLMProvider } from './llm/types';
import { textOf } from './llm/types';
import { lexicalDistress, type TextFlags } from './policy';
import type { PromptBundle } from './prompts';
import type { SessionRecord, TurnLog } from './session';
import { agentTurns } from './session';

export type TurnPlan = 'first' | 'open' | 'reflect_only' | 'distress' | 'closing';
export type ValidationMove = 'reflection' | 'unspoken' | 'make-sense' | 'normalize' | 'none';

// ---------------- distress ----------------

/** Strong distress from the language check, OR-ed with the keyword list. */
export function distressIn(text: string, flags: TextFlags | null): string | null {
  const lex = lexicalDistress(text);
  if (lex) return lex;
  if (flags?.strong_distress) return flags.quotes[0] ?? 'language check: strong distress';
  return null;
}

// ---------------- planning ----------------

/** The person asked the guide something: a question mark, or a question word or "can you / tell me / show me" up front. */
export function asksDirectly(text: string): boolean {
  const t = text.trim().toLowerCase();
  if (!t) return false;
  return /\?\s*$/.test(t) || /^(yea(h)?|ok(ay)?|so|but|and|wait|hm+)?[\s,]*(what|who|why|how|when|where|which|did|does|do|is|was|were|are|can (you|u|we|i)|could (you|u|we|i)|tell me|show me)\b/.test(t)
    || asksToSee(t);
}

/** They ask to see the film ("can u pull it up", "show me", "play it"): the reply must show it, not reflect. */
export function asksToSee(text: string): boolean {
  return /\b(pull (it|that|this|the \w+) up|show (it|me|us|that|the \w+)|play (it|that|this|the \w+)|let me see|can (i|we) see|re-?watch|watch (it|that) again|see (it|the scene|the clip) again)\b/i.test(text);
}

/** They do not remember the scene at all ("i dont even remember the scene", "not sure which scene"). Typos allowed. */
export function forgotScene(text: string): boolean {
  return /\b(do ?n[o'’]?t|can'?t|cannot|never|barely)\s+(even\s+|really\s+|quite\s+|actually\s+)?(re+m+e*m*be?r|recall|place)\b/i.test(text)
    || /\bnot sure (which|what) (scene|part|moment|bit|one)\b/i.test(text)
    || /\b(no|zero) (idea|clue|memory) (of |about )?(which|what)\b/i.test(text)
    || /\bwhich (scene|part|moment) (is this|are we|was (this|that|it))\b/i.test(text);
}

/**
 * opts.film: a film moment. Strong words there ("horrible", "gut wrenching") are about the film, so they do not plan a
 * distress reply (the crisis check on every message still applies); not remembering the scene, or asking to see it,
 * plans an open reply so the film can be shown.
 */
export function planTurn(s: SessionRecord, latestUserText: string, latestFlags: TextFlags | null, requestedClose: boolean, opts: { film?: boolean } = {}): { plan: TurnPlan; reason: string } {
  const done = agentTurns(s);
  const turnNo = done.length + 1;
  if (requestedClose) return { plan: 'closing', reason: 'the person chose to move on' };
  if (turnNo >= CONFIG.maxAgentTurns) return { plan: 'closing', reason: `reply ${turnNo} is the last allowed` };
  if (turnNo === 1) return { plan: 'first', reason: 'first reply: ask about the largest divergence' };
  const d = opts.film ? null : distressIn(latestUserText, latestFlags);
  if (d) return { plan: 'distress', reason: `strong distress: "${d}"` };
  if (opts.film && asksToSee(latestUserText)) return { plan: 'open', reason: 'they asked to see the film' };
  if (opts.film && forgotScene(latestUserText)) return { plan: 'open', reason: 'they do not remember the scene' };
  // A direct question from the person ("what did he say") is answered, never met with reflection only.
  if (asksDirectly(latestUserText)) return { plan: 'open', reason: 'the person asked a direct question' };
  const last2 = done.filter((t) => t.text).slice(-2);
  if (last2.length === 2 && last2.every((t) => t.has_question))
    return { plan: 'reflect_only', reason: 'the previous two replies both asked a question' };
  return { plan: 'open', reason: 'default' };
}

/** Evidence cards may be shown on first and open turns only, and at most maxEvidenceCards per session. */
export function cardsAllowed(s: SessionRecord, plan: TurnPlan): { ok: boolean; why?: string; left: number } {
  const left = CONFIG.maxEvidenceCards - agentTurns(s).reduce((n, t) => n + t.evidence_cards.length, 0);
  if (plan !== 'open' && plan !== 'first') return { ok: false, why: 'This reply is reflection only; no evidence on this turn.', left };
  if (left <= 0) return { ok: false, why: `Evidence limit reached (${CONFIG.maxEvidenceCards} per conversation).`, left };
  return { ok: true, left };
}

// ---------------- checking ----------------

/** Jargon and grading the replies must never contain. */
export const BANNED: Array<{ re: RegExp; kind: 'jargon' | 'grading' }> = [
  { re: /\b(activation|activated|arousal|physiolog\w*|skin conductance\w*|conductance|baseline|data points?|biometric\w*|electrodermal)\b/i, kind: 'jargon' },
  { re: /\b(that'?s|that is|that was|you'?re being|you were being|sounds|that sounds) (very |really |so )(specific|precise|insightful|detailed|articulate)\b/i, kind: 'grading' },
  { re: /\b(great|good|nice|excellent|wonderful) (insight|point|answer|question|observation|job|work|description)\b/i, kind: 'grading' },
  { re: /\bthat'?s (helpful|a great|a good|insightful|really useful)\b/i, kind: 'grading' },
  { re: /\bwell (said|put)\b/i, kind: 'grading' },
];

export function bannedIn(text: string): string[] {
  return BANNED.flatMap(({ re, kind }) => {
    const m = re.exec(text);
    return m ? [`${kind}: "${m[0]}"`] : [];
  });
}

export const questionCount = (t: string) => (t.match(/\?/g) ?? []).length;

/** First four words, lowercased without punctuation: two replies opening the same way read as a template (v0.5). */
export const opening = (t: string) => t.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/).filter(Boolean).slice(0, 4).join(' ');

export interface TurnCheck {
  passed: boolean;
  problems: string[];
  starts_with_validation: boolean | null;
  validation_move: ValidationMove;
  grades_answer: boolean | null;
  tells_feeling: boolean | null;
  /** v0.5: advice, coping tips, reframes, or suggestions for next time */
  gives_advice: boolean | null;
  mentions_next_step: boolean | null;
  refers_to_data: boolean | null;
  is_summary: boolean | null;
  source: 'model' | 'heuristic';
}

const CHECK_SCHEMA = {
  type: 'object',
  properties: {
    starts_with_validation: { type: 'boolean' },
    validation_move: { type: 'string', enum: ['reflection', 'unspoken', 'make-sense', 'normalize', 'none'] },
    grades_answer: { type: 'boolean' },
    tells_feeling: { type: 'boolean' },
    gives_advice: { type: 'boolean' },
    mentions_next_step: { type: 'boolean' },
    refers_to_data: { type: 'boolean' },
    is_summary: { type: 'boolean' },
  },
  required: ['starts_with_validation', 'validation_move', 'grades_answer', 'tells_feeling', 'gives_advice', 'mentions_next_step', 'refers_to_data', 'is_summary'],
  additionalProperties: false,
};

/** Used when the model check is unavailable (scripted mode, or the call failed). */
export function heuristicCheck(reply: string): Omit<TurnCheck, 'passed' | 'problems'> {
  const first = reply.split(/(?<=[.?!])\s/)[0] ?? '';
  const move: ValidationMove = /makes sense|of course|no wonder/i.test(reply)
    ? 'make-sense'
    : /a lot of people|many people|most people|anyone would/i.test(reply)
      ? 'normalize'
      : /can be the|often the hardest|might have been/i.test(reply)
        ? 'unspoken'
        : /^(so|it sounds|that sounds|you felt|you said|it felt)/i.test(first.trim())
          ? 'reflection'
          : 'none';
  return {
    starts_with_validation: move !== 'none' && !first.trim().endsWith('?'),
    validation_move: move,
    grades_answer: bannedIn(reply).some((b) => b.startsWith('grading')),
    tells_feeling: null,
    gives_advice: /\b(next time|you (should|could try|might try)|try to|it helps to|remember to)\b/i.test(reply),
    mentions_next_step: /\b(write it again|rewrite|re-?write|redraw|next step)\b/i.test(reply),
    refers_to_data: /\b(heart|bpm|beats a minute|check(ed)?[- ]in|signals?|racing|record|your line|you drew)\b|\byour body (was|went|stayed)\b/i.test(reply),
    is_summary: /^so[:,]/i.test(reply.trim()),
    source: 'heuristic',
  };
}

export async function checkTurn(
  llm: LLMProvider,
  prompts: PromptBundle,
  args: { lastUser: string; reply: string; plan: TurnPlan; earlier?: string[] },
): Promise<TurnCheck> {
  let judged: Omit<TurnCheck, 'passed' | 'problems'>;
  if (llm.kind === 'live') {
    try {
      const res = await llm.complete({
        purpose: 'check',
        system: prompts.check.trim(),
        messages: [{ role: 'user', content: `What the person last said:\n<<<\n${args.lastUser}\n>>>\n\nThe guide's reply:\n<<<\n${args.reply}\n>>>` }],
        outputSchema: CHECK_SCHEMA,
      });
      judged = { ...JSON.parse(textOf(res.content)), source: 'model' };
    } catch {
      judged = heuristicCheck(args.reply);
    }
  } else judged = heuristicCheck(args.reply);

  const problems: string[] = [];
  const q = questionCount(args.reply);
  const words = (args.reply.match(/\S+/g) ?? []).length;
  if (words > CONFIG.wordLimit) problems.push(`${words} words; keep it under ${CONFIG.wordLimit}`);
  if (args.plan === 'first' && q !== 1) problems.push(`${q} questions; the first reply asks exactly one, about where the sketch and the record differ`);
  if (args.plan === 'first' && judged.refers_to_data === false) problems.push('the first reply must point to where the sketch and the record differ most');
  if (args.plan === 'open' && q > 1) problems.push(`${q} questions; ask at most one`);
  if (args.plan !== 'open' && args.plan !== 'first' && q > 0) problems.push(`this reply must have no question (${args.plan.replace('_', ' ')})`);
  if (judged.starts_with_validation === false) problems.push('does not start with a validating sentence');
  problems.push(...bannedIn(args.reply).map((b) => `banned wording, ${b}`));
  if (judged.grades_answer) problems.push("grades or praises the person's answer");
  if (judged.tells_feeling) problems.push('tells the person what they felt');
  if (judged.gives_advice) problems.push('gives advice or coaching');
  const open4 = opening(args.reply);
  if (open4.split(' ').length === 4 && (args.earlier ?? []).some((e) => opening(e) === open4))
    problems.push(`opens the same way as an earlier reply ("${open4}…"); validate in fresh words`);
  if (judged.mentions_next_step && args.plan !== 'closing') problems.push('mentions the next step while the feeling is still open');
  if (args.plan === 'closing' && judged.is_summary === false) problems.push('the closing reply must sum up the moment');
  return { ...judged, passed: problems.length === 0, problems };
}

/** One line per problem, sent to the model when a reply is regenerated. */
export function regenerateNote(problems: string[]): string {
  return `Your draft reply was not shown to the person because: ${problems.join('; ')}. Write the reply again, following the reply type and the rules.`;
}

/**
 * Only a planned closing reply ends the chat: the last allowed reply, or the one
 * the person asked for with "Ready to remember it again". A reply that merely
 * sounds like a summary never locks the person out of answering.
 */
export const isClosing = (t: TurnLog) => t.turn_plan === 'closing';
