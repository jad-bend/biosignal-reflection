/**
 * Two measures on what the person writes about the moment (the blurb before the
 * reveal, and the rewrite after the conversation):
 *
 * - Claim check (accuracy beyond the drawing): pulls out the checkable claims
 *   (when, order, who, where, how intense, how it felt) and checks each against
 *   the records. The guide also sees the contradicted ones, as places to look.
 * - Detail score (granularity): an adaptation of the Autobiographical Interview
 *   (Levine et al., 2002): counts internal details (about this moment: event,
 *   time, place, perceptual, emotion/thought) separately from external ones
 *   (general facts, other events, comments about remembering).
 *
 * Both are model calls with a structured output and a crude fallback, and both
 * record which one produced them.
 */
import type { LLMProvider } from './llm/types';
import { textOf } from './llm/types';
import type { PromptBundle } from './prompts';
import type { SignalsSummary } from './signals';
import type { Episode } from './types';

export type ClaimType = 'when' | 'order' | 'who' | 'where' | 'what' | 'intensity' | 'feeling';
export type Verdict = 'supported' | 'contradicted' | 'unverifiable';

export interface Claim {
  text: string;
  type: ClaimType;
  verdict: Verdict;
  /** the record it was checked against, in plain words */
  evidence: string;
}

export interface ClaimCheck {
  claims: Claim[];
  counts: Record<Verdict, number>;
  by: 'model' | 'none';
}

export interface DetailScore {
  internal: { event: number; time: number; place: number; perceptual: number; emotion_thought: number };
  external: number;
  total_internal: number;
  words: number;
  /** internal details per 10 words */
  density: number;
  by: 'model' | 'heuristic';
}

const counts = (claims: Claim[]) => ({
  supported: claims.filter((c) => c.verdict === 'supported').length,
  contradicted: claims.filter((c) => c.verdict === 'contradicted').length,
  unverifiable: claims.filter((c) => c.verdict === 'unverifiable').length,
});

const CLAIM_SCHEMA = {
  type: 'object',
  properties: {
    claims: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          type: { type: 'string', enum: ['when', 'order', 'who', 'where', 'what', 'intensity', 'feeling'] },
          verdict: { type: 'string', enum: ['supported', 'contradicted', 'unverifiable'] },
          evidence: { type: 'string' },
        },
        required: ['text', 'type', 'verdict', 'evidence'],
        additionalProperties: false,
      },
    },
  },
  required: ['claims'],
  additionalProperties: false,
};

export interface ClaimContext {
  episode: Episode;
  signals: SignalsSummary | null;
  /** the moments just before and after, same day */
  neighbors: Array<Pick<Episode, 'start' | 'end' | 'title' | 'people' | 'place'>>;
  /** the sentence the reveal showed (sketch vs body), if any */
  divergence: string | null;
}

export async function checkClaims(llm: LLMProvider, prompts: PromptBundle, text: string, ctx: ClaimContext): Promise<ClaimCheck> {
  const none: ClaimCheck = { claims: [], counts: counts([]), by: 'none' };
  if (!text.trim() || llm.kind === 'scripted') return none;
  const e = ctx.episode;
  try {
    const res = await llm.complete({
      purpose: 'claims',
      system: prompts.claims.trim(),
      messages: [
        {
          role: 'user',
          content: JSON.stringify({
            what_they_wrote: text,
            records: {
              moment: { time: `${e.start}–${e.end}`, title: e.title, people: e.people, place: e.place, generated_description: e.description },
              check_in_during_it: e.checkin ?? 'none',
              end_of_day_recall: e.nightRecall ?? 'none',
              body: ctx.signals?.available
                ? { level: ctx.signals.arousal?.level, heart_rate_peak_time: ctx.signals.heart_rate?.peak_time, minutes_above_usual: ctx.signals.heart_rate?.minutes_above_usual, movement: ctx.signals.movement?.level, settle_minutes: ctx.signals.time_to_settle_minutes }
                : 'no body record',
              just_before_and_after: ctx.neighbors,
            },
          }),
        },
      ],
      outputSchema: CLAIM_SCHEMA,
    });
    const claims = (JSON.parse(textOf(res.content)) as { claims: Claim[] }).claims;
    return { claims, counts: counts(claims), by: 'model' };
  } catch {
    return none;
  }
}

const DETAIL_SCHEMA = {
  type: 'object',
  properties: {
    event: { type: 'integer' }, time: { type: 'integer' }, place: { type: 'integer' }, perceptual: { type: 'integer' }, emotion_thought: { type: 'integer' },
    external: { type: 'integer' },
  },
  required: ['event', 'time', 'place', 'perceptual', 'emotion_thought', 'external'],
  additionalProperties: false,
};

const wordCount = (t: string) => (t.match(/\S+/g) ?? []).length;

/** Fallback: counts cue words per category. Crude; for scripted runs and failures only. */
export function heuristicDetails(text: string): DetailScore {
  const t = text.toLowerCase();
  const n = (re: RegExp) => (t.match(re) ?? []).length;
  const internal = {
    event: n(/\b(said|asked|told|talked|went|walked|sat|started|finished|explained|presented|waited|ate|met|called|left|arrived|worked|studied)\b/g),
    time: n(/\b(before|after|then|when|while|first|later|at the (start|end)|morning|afternoon|evening|minutes?|\d{1,2}(:\d{2})?\s*(am|pm)?)\b/g),
    place: n(/\b(in|at) (the )?(room|class|dorm|library|office|canteen|department|hall|gym|lab|home)\b/g),
    perceptual: n(/\b(heart|chest|stomach|hands?|face|hot|cold|loud|quiet|bright|shaking|sweat\w*|racing|tight|tired)\b/g),
    emotion_thought: n(/\b(felt|feel|feeling|thought|worried|nervous|anxious|happy|relieved|stressed|calm|upset|annoyed|excited|bored|embarrassed|proud|afraid|scared|hoped|wanted)\b/g),
  };
  const total = Object.values(internal).reduce((a, b) => a + b, 0);
  const words = wordCount(text);
  return { internal, external: n(/\b(usually|always|never|in general|i think i|i don'?t remember|i guess)\b/g), total_internal: total, words, density: words ? Math.round((total / words) * 100) / 10 : 0, by: 'heuristic' };
}

export async function scoreDetails(llm: LLMProvider, prompts: PromptBundle, text: string): Promise<DetailScore> {
  if (!text.trim() || llm.kind === 'scripted') return heuristicDetails(text);
  try {
    const res = await llm.complete({ purpose: 'granularity', system: prompts.granularity.trim(), messages: [{ role: 'user', content: `Text:\n<<<\n${text}\n>>>` }], outputSchema: DETAIL_SCHEMA });
    const d = JSON.parse(textOf(res.content)) as DetailScore['internal'] & { external: number };
    const internal = { event: d.event, time: d.time, place: d.place, perceptual: d.perceptual, emotion_thought: d.emotion_thought };
    const total = Object.values(internal).reduce((a, b) => a + b, 0);
    const words = wordCount(text);
    return { internal, external: d.external, total_internal: total, words, density: words ? Math.round((total / words) * 100) / 10 : 0, by: 'model' };
  } catch {
    return heuristicDetails(text);
  }
}
