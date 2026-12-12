/**
 * The cue ladder: when the person seems stuck, the guide gets a nudge to offer
 * one cue, starting with the least suggestive and moving down only if the last
 * cue didn't help. Grounding (docs/reflection-grounding.md):
 *
 * 1. invite: say back something they already said and ask for more about it.
 *    Open, "cued invitations" get more accurate detail than direct or option
 *    questions (NICHD protocol, Lamb et al. 2007; the Cognitive Interview,
 *    Fisher & Geiselman 1992).
 * 2. context: put them back in the moment through what they were doing just
 *    before (context reinstatement, Tulving & Thomson 1973; Smith & Vela 2001).
 *    "What" cues beat "who"/"where", and "when" alone helps least (Burt 1992).
 * 3. body: one minute from the record, anchored to what was happening, not a
 *    clock time; as a question, since data can steer what people report
 *    (misinformation effect, Loftus 2005).
 * 4. senses: what they saw or heard (glasses footage if any, else one sense).
 *    Own-perspective images cue recollection (Sellen et al. 2007).
 * Then stop: pushing someone to answer what they don't remember leads to made-up
 * details they later believe (Ackil & Zaragoza 1998).
 */
export type CueRung = 'invite' | 'context' | 'body' | 'senses' | 'stop';
export const CUE_LADDER: CueRung[] = ['invite', 'context', 'body', 'senses', 'stop'];

const STUCK = [
  /\b(i )?(do ?n[o']?t|can'?t|cannot) (really |quite )?(remember|recall)\b/i,
  /\bno (idea|clue)\b/i,
  /\b(not|n'?t) (sure|certain)\b/i,
  /\bidk\b/i,
  /\b(blank|blur(ry)?|fuzzy|hazy)\b/i,
  /\b(nothing (much|really|special)|just normal|same as (always|usual))\b/i,
];
const VAGUE_ONLY = /^\s*(fine|ok(ay)?|good|bad|normal|meh|nothing|idk|i guess|not much|it was (fine|ok(ay)?|good|normal))[\s.!]*$/i;

/** Does this reply suggest they can't bring more back? Returns why, or null. */
export function stuckSignal(text: string): string | null {
  const t = text.trim();
  if (!t) return null;
  if (VAGUE_ONLY.test(t)) return 'vague reply';
  for (const re of STUCK) if (re.test(t)) return `said: "${t.match(re)![0]}"`;
  if (t.split(/\s+/).length <= 3) return 'very short reply';
  return null;
}

/** Next rung after the cues already given in this conversation. */
export function nextRung(given: CueRung[], opts: { hasBody: boolean }): CueRung {
  let i = given.length ? CUE_LADDER.indexOf(given.at(-1)!) + 1 : 0;
  if (CUE_LADDER[i] === 'body' && !opts.hasBody) i++;
  return CUE_LADDER[Math.min(i, CUE_LADDER.length - 1)];
}

export const RUNG_NOTE: Record<CueRung, string> = {
  invite: "Use something they already said, in their own words, and invite them to say more about that part (\"You mentioned the waiting. What was that part like?\"). Don't bring in anything from the records yet.",
  context:
    'Help them picture being back there: look at what came just before (get_moment_context) and name what they were doing then, and where, and ask what they remember as they picture it. Say what was happening, not the clock time.',
  body:
    'Offer one minute from the body record as a question (get_moment_context with at_time), anchored to what was happening, not the clock: "Right after you sat down, your heart jumped. What was going on then?"',
  senses:
    'Ask about one sense: what they could see or hear (if get_egocentric_context has something, use one detail from it and ask what they remember beyond it).',
  stop:
    "They've had several cues. Don't offer another. Say plainly that it's fine not to remember every part, and ask about whatever they do remember.",
};
