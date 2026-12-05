/**
 * The language check on what the person writes, and the reveal features logged
 * for analysis.
 *
 * v0.6: there is one reflection guide, so nothing here picks a mode any more.
 * The language check still matters: strong distress makes the next reply
 * validation only (turnCheck.planTurn). Its other flags (catastrophizing,
 * all-or-nothing, minimizing) are logged on every user turn for analysis.
 */
import type { LLMProvider } from './llm/types';
import { textOf } from './llm/types';
import type { PromptBundle } from './prompts';
import type { Divergence } from './sketch';
import type { AffectReport } from './types';

// ---------------- language check ----------------

export interface TextFlags {
  catastrophizing: boolean;
  all_or_nothing: boolean;
  minimizing: boolean;
  /** v0.4: strong distress ("I feel like death", "panicking") → the next reply is validation only */
  strong_distress: boolean;
  quotes: string[];
  note: string;
  source: 'model' | 'lexical';
}

const CATASTROPHE = /\b(disaster|catastroph\w*|ruin(ed|s)?|nightmare|humiliat\w*|worst|horrible|awful|terrible|failing|failure|hopeless|everyone (thinks|will think|saw)|clearly (failing|stupid|useless)|idiot)\b/gi;
const ABSOLUTE = /\b(always|never|nothing|everything|everyone|nobody|completely|totally|entirely)\b/gi;
const MINIMIZE = /\b(it was fine|fine,? really|nothing really|no big deal|doesn'?t matter|whatever|went great|all good|not a big deal|it was ok(ay)?)\b/gi;

const DISTRESS =
  /\b(feel(s|ing)? like (death|dying|crap|shit|garbage|i'?m dying)|panic\w*|i can'?t\b|can'?t (breathe|cope|handle|do this)|awful|horrible|terrified|dread\w*|devastat\w*|falling apart|breaking down|overwhelm\w*|miserable|sick to my stomach|wanted to cry|in tears)/i;

export function lexicalDistress(text: string): string | null {
  return DISTRESS.exec(text)?.[0] ?? null;
}

/** Fallback / scripted-mode detector. Crude on purpose; the model check is primary. */
export function lexicalFlags(text: string): TextFlags {
  const grab = (re: RegExp) => [...text.matchAll(re)].map((m) => m[0]);
  const c = grab(CATASTROPHE);
  const a = grab(ABSOLUTE);
  const m = grab(MINIMIZE);
  return {
    catastrophizing: c.length > 0,
    all_or_nothing: a.length >= 2 || (a.length > 0 && c.length > 0),
    minimizing: m.length > 0,
    strong_distress: lexicalDistress(text) !== null,
    quotes: [...c, ...a, ...m].slice(0, 6),
    note: 'keyword match',
    source: 'lexical',
  };
}

const FLAGS_SCHEMA = {
  type: 'object',
  properties: {
    catastrophizing: { type: 'boolean' },
    all_or_nothing: { type: 'boolean' },
    minimizing: { type: 'boolean' },
    strong_distress: { type: 'boolean' },
    quotes: { type: 'array', items: { type: 'string' } },
    note: { type: 'string' },
  },
  required: ['catastrophizing', 'all_or_nothing', 'minimizing', 'strong_distress', 'quotes', 'note'],
  additionalProperties: false,
};

export async function classifyText(llm: LLMProvider, prompts: PromptBundle, text: string): Promise<TextFlags> {
  if (!text.trim()) return { catastrophizing: false, all_or_nothing: false, minimizing: false, strong_distress: false, quotes: [], note: 'empty', source: 'lexical' };
  try {
    const res = await llm.complete({
      purpose: 'classify',
      system: prompts.classify.trim(),
      messages: [{ role: 'user', content: `Text:\n<<<\n${text}\n>>>` }],
      outputSchema: FLAGS_SCHEMA,
    });
    const parsed = JSON.parse(textOf(res.content));
    return { ...parsed, source: llm.kind === 'live' ? 'model' : 'lexical' };
  } catch {
    return lexicalFlags(text);
  }
}

// ---------------- features ----------------

/** Logged at the reveal (session.reveal_features): the sketch against the body's record, plus the person's words. */
export interface PolicyFeatures {
  /** sketch − body, mean over the window; negative = drawn calmer (minimized), positive = more intense (magnified) */
  mean_signed_gap: number | null;
  mean_abs_gap: number | null;
  end_gap: number | null;
  peak_time_error_sec: number | null;
  /** the person's Feeling rating with the sketch, 1 unpleasant … 5 pleasant */
  valence_before: number | null;
  checkin_feeling: number | null;
  /** valence_before − check-in feeling; positive = remembered as more pleasant */
  valence_gap: number | null;
  /** "Which feels more right…" answered on the reveal */
  trust_choice: TrustChoice | null;
  /** language check on the optional note */
  text_flags: TextFlags | null;
}

export type TrustChoice = 'memory' | 'record' | 'between' | 'unsure';

export function computeFeatures(
  div: Divergence | null,
  valence: number | null,
  checkin: AffectReport | null,
  trust: TrustChoice | null,
  flags: TextFlags | null,
): PolicyFeatures {
  return {
    mean_signed_gap: div?.mean_signed_gap ?? null,
    mean_abs_gap: div?.mean_abs_gap ?? null,
    end_gap: div?.end_gap ?? null,
    peak_time_error_sec: div?.peak_time_error_sec ?? null,
    valence_before: valence,
    checkin_feeling: checkin?.feeling ?? null,
    valence_gap: checkin && valence !== null ? valence - checkin.feeling : null,
    trust_choice: trust,
    text_flags: flags,
  };
}
