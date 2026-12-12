/**
 * Turn planning and turn checking (prompts v0.8: probe for detail and for more, and more specific, feeling words; no
 * counsellor-style validation).
 *
 * Planning (before a reply), in code so the rules can't drift:
 *   first    : reply 1: points at where the sketch and the body's record differ most, and asks about it
 *   closing  : the last allowed reply, or the person asked to move on
 *   distress : the person's latest words show strong distress (not on film moments): acknowledge, no question
 *   detail   : what happened at a point not covered yet (also: they can't place the scene, or ask to see it)
 *   cue      : they seem stuck (short or vague, no feeling named): one cue from the ladder
 *   feeling  : they named no feeling: ask what they felt at that point (own words first; options the second time)
 *   refine   : they named a feeling: sharpen it (what kind, near neighbour, cause, body, change, mix, urge)
 * Every reply but distress and closing asks exactly one question. Two refine (or two unanswered feeling) replies in a
 * row move on to detail, so the conversation moves around the moment.
 *
 * Checking (after a reply): code counts questions and banned words; a small model call flags counselling phrasing,
 * film-only questions and the rest, and labels the move. A reply that fails is regenerated once (Orchestrator.agentTurn).
 */
import { CONFIG } from './config';
import type { LLMProvider } from './llm/types';
import { textOf } from './llm/types';
import { stuckSignal } from './cues';
import { chooseRefine, emotionWordsIn, type RefineAsk } from './emotionWords';
import { lexicalDistress, type TextFlags } from './policy';
import type { PromptBundle } from './prompts';
import type { SessionRecord, TurnLog } from './session';
import { agentTurns } from './session';

export type TurnPlan = 'first' | 'detail' | 'feeling' | 'refine' | 'cue' | 'distress' | 'closing';
/** Plans that ask exactly one question. */
export const ASKING: TurnPlan[] = ['first', 'detail', 'feeling', 'refine', 'cue'];
/** v0.4 to v0.7 (kept for older sessions): the validation move of a reply. */
export type ValidationMove = 'reflection' | 'unspoken' | 'make-sense' | 'normalize' | 'none';
/** v0.8: what a reply's question mainly asks for (from the turn check). */
export type ReplyMove = 'detail' | 'feeling' | 'refine' | 'other';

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
 * plans a detail reply so the film can be shown. `offer`: a feeling reply that offers words (the second ask in a row);
 * `refine`: the word and angle code chose.
 */
export function planTurn(s: SessionRecord, latestUserText: string, latestFlags: TextFlags | null, requestedClose: boolean, opts: { film?: boolean } = {}): { plan: TurnPlan; reason: string; offer?: boolean; refine?: RefineAsk } {
  const done = agentTurns(s);
  const turnNo = done.length + 1;
  if (requestedClose) return { plan: 'closing', reason: 'the person chose to move on' };
  if (turnNo >= CONFIG.maxAgentTurns) return { plan: 'closing', reason: `reply ${turnNo} is the last allowed` };
  if (turnNo === 1) return { plan: 'first', reason: 'first reply: ask about the largest divergence' };
  const d = opts.film ? null : distressIn(latestUserText, latestFlags);
  if (d) return { plan: 'distress', reason: `strong distress: "${d}"` };
  if (opts.film && asksToSee(latestUserText)) return { plan: 'detail', reason: 'they asked to see the film' };
  if (opts.film && forgotScene(latestUserText)) return { plan: 'detail', reason: 'they do not remember the scene' };
  const words = emotionWordsIn(latestUserText);
  const named = words.filter((w) => w.level !== 'vague');
  const stuck = stuckSignal(latestUserText);
  if (!named.length && stuck) return { plan: 'cue', reason: `they seem stuck (${stuck})` };
  const plans = done.map((t) => t.turn_plan);
  const last = plans.at(-1);
  let streak = 0;
  for (let i = plans.length - 1; i >= 0 && plans[i] === last; i--) streak++;
  if (last === 'refine' && streak >= 2) return { plan: 'detail', reason: 'two refine replies in a row: another part of the moment' };
  if (last === 'feeling' && streak >= 2 && !named.length) return { plan: 'detail', reason: 'asked twice for a feeling without one: another part of the moment' };
  if (named.length || last === 'refine') {
    const refine = chooseRefine(s, words);
    if (refine) return { plan: 'refine', reason: named.length ? `they named ${named.map((w) => `"${w.word}"`).join(', ')}` : 'their answer to the last refine named no new feeling', refine };
  }
  if (last === 'feeling') return { plan: 'feeling', reason: 'still no feeling named: offer words', offer: true };
  return { plan: 'feeling', reason: words.length ? `only broad words: ${words.map((w) => `"${w.word}"`).join(', ')}` : 'no feeling named in their latest message' };
}

/** Evidence cards may be shown on any asking reply (not distress or closing), at most maxEvidenceCards per session. */
export function cardsAllowed(s: SessionRecord, plan: TurnPlan): { ok: boolean; why?: string; left: number } {
  const left = CONFIG.maxEvidenceCards - agentTurns(s).reduce((n, t) => n + t.evidence_cards.length, 0);
  if (!ASKING.includes(plan)) return { ok: false, why: 'No evidence on this reply (closing, or they are distressed).', left };
  if (left <= 0) return { ok: false, why: `Evidence limit reached (${CONFIG.maxEvidenceCards} per conversation).`, left };
  return { ok: true, left };
}

// ---------------- checking ----------------

/** Jargon, grading and stock counselling phrases the replies must never contain. */
export const BANNED: Array<{ re: RegExp; kind: 'jargon' | 'grading' | 'counselling' }> = [
  { re: /\b(activation|activated|arousal|physiolog\w*|skin conductance\w*|conductance|baseline|data points?|biometric\w*|electrodermal)\b/i, kind: 'jargon' },
  { re: /\b(that'?s|that is|that was|you'?re being|you were being|sounds|that sounds) (very |really |so )(specific|precise|insightful|detailed|articulate)\b/i, kind: 'grading' },
  { re: /\b(great|good|nice|excellent|wonderful) (insight|point|answer|question|observation|job|work|description)\b/i, kind: 'grading' },
  { re: /\bthat'?s (helpful|a great|a good|insightful|really useful)\b/i, kind: 'grading' },
  { re: /\bwell (said|put)\b/i, kind: 'grading' },
  // v0.8: stock counselling phrasing (the guide talks plainly, not like a therapist)
  { re: /\b(it|that) sounds (like|as if|really|so)\b/i, kind: 'counselling' },
  { re: /\b(it|that) makes (total |complete |a lot of )?sense\b/i, kind: 'counselling' },
  { re: /\bthat must (have been|be)\b/i, kind: 'counselling' },
  { re: /\bit'?s (okay|ok|normal|natural|understandable|valid) to (feel|be|not)\b/i, kind: 'counselling' },
  { re: /\bthank(s| you) for sharing\b/i, kind: 'counselling' },
  { re: /\bi hear (you|that)\b/i, kind: 'counselling' },
  { re: /\bthat'?s (completely |totally |so )?(valid|understandable)\b/i, kind: 'counselling' },
  { re: /\bhow (does|did) (that|it|this) make you feel\b/i, kind: 'counselling' },
  { re: /\b(a lot of|many|most) people (feel|would feel|find)\b/i, kind: 'counselling' },
  { re: /\b(sit|stay) with (that|this|it)\b/i, kind: 'counselling' },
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
  /** v0.8: stock counselling or therapy phrasing, or an opener whose only job is to validate */
  counselling: boolean | null;
  move: ReplyMove;
  /** v0.8: the question is only about the film, not their own reaction */
  film_only: boolean | null;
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
    counselling: { type: 'boolean' },
    move: { type: 'string', enum: ['detail', 'feeling', 'refine', 'other'] },
    film_only: { type: 'boolean' },
    grades_answer: { type: 'boolean' },
    tells_feeling: { type: 'boolean' },
    gives_advice: { type: 'boolean' },
    mentions_next_step: { type: 'boolean' },
    refers_to_data: { type: 'boolean' },
    is_summary: { type: 'boolean' },
  },
  required: ['counselling', 'move', 'film_only', 'grades_answer', 'tells_feeling', 'gives_advice', 'mentions_next_step', 'refers_to_data', 'is_summary'],
  additionalProperties: false,
};

/** Used when the model check is unavailable (scripted mode, or the call failed). */
export function heuristicCheck(reply: string): Omit<TurnCheck, 'passed' | 'problems'> {
  const q = reply.split(/(?<=[.!])\s/).filter((x) => x.includes('?')).join(' ');
  const move: ReplyMove = !q ? 'other'
    : /\b(closer to|what kind of|set (it|that) off|in your body|mixed in|want(ed)? to do|turn(ed)? into)\b/i.test(q) ? 'refine'
      : /\b(feel|felt|feeling)\b/i.test(q) ? 'feeling' : 'detail';
  return {
    counselling: bannedIn(reply).some((b) => b.startsWith('counselling')),
    move,
    film_only: null,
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
  if (ASKING.includes(args.plan) && args.plan !== 'first' && q !== 1) problems.push(`${q} questions; ask exactly one`);
  if (!ASKING.includes(args.plan) && q > 0) problems.push(`this reply must have no question (${args.plan})`);
  if (judged.counselling && !bannedIn(args.reply).some((b) => b.startsWith('counselling'))) problems.push('reads like a counsellor (validating or soothing opener); talk plainly and get to the question');
  if (judged.film_only && (args.plan === 'feeling' || args.plan === 'refine')) problems.push('asks only about the film; ask what they felt');
  problems.push(...bannedIn(args.reply).map((b) => `banned wording, ${b}`));
  if (judged.grades_answer) problems.push("grades or praises the person's answer");
  // The closing recap restates their own feeling words, which the model check tends to misread as telling them.
  if (judged.tells_feeling && args.plan !== 'closing') problems.push('tells the person what they felt');
  if (judged.gives_advice) problems.push('gives advice or coaching');
  const open4 = opening(args.reply);
  if (open4.split(' ').length === 4 && (args.earlier ?? []).some((e) => opening(e) === open4))
    problems.push(`opens the same way as an earlier reply ("${open4}…"); open differently`);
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
