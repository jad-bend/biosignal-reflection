/**
 * Router (condition A) and per-turn mode policy (condition B), §5.2.
 *
 * Code decides whenever the rules are clear. The model is only used for
 *   (1) the language check (catastrophizing / all-or-nothing / minimizing), and
 *   (2) tie-breaks, when neither or both directions fire.
 * Every decision returns its reason and features so it can be logged.
 */
import { CONFIG, type Mode, type Route } from './config';
import type { LLMProvider } from './llm/types';
import { textOf } from './llm/types';
import { tiebreakSystemPrompt, type PromptBundle } from './prompts';
import type { Scales, SessionRecord } from './session';
import { arousal01, type SignalsSummary } from './signals';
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

export interface PolicyFeatures {
  /** 0..1 from the person's solo recall: mean of (energy−1)/4 and (negative−1)/4 */
  solo_intensity: number;
  checkin_intensity: number | null;
  /** 0..1 arousal during the episode (mean, from body signals) */
  arousal: number | null;
  /** mean of the available evidence intensities */
  evidence_intensity: number | null;
  /** solo − evidence; negative = remembered as calmer than the evidence */
  gap: number | null;
  /** solo feeling − check-in feeling (1..5 scale); positive = remembered as more pleasant */
  valence_gap: number | null;
  text_flags: TextFlags | null;
}

export const intensity = (s: Pick<Scales, 'energy' | 'negative'>) => ((s.energy - 1) / 4 + (s.negative - 1) / 4) / 2;
const r3 = (x: number) => Math.round(x * 1000) / 1000;

export function computeFeatures(solo: Scales, checkin: AffectReport | null, signals: SignalsSummary | null, flags: TextFlags | null): PolicyFeatures {
  const soloI = intensity(solo);
  const checkinI = checkin ? intensity(checkin) : null;
  const ar = signals?.arousal ? arousal01(signals.arousal.mean) : null;
  const parts = [checkinI, ar].filter((x): x is number => x !== null);
  const evidence = parts.length ? parts.reduce((a, b) => a + b, 0) / parts.length : null;
  return {
    solo_intensity: r3(soloI),
    checkin_intensity: checkinI === null ? null : r3(checkinI),
    arousal: ar === null ? null : r3(ar),
    evidence_intensity: evidence === null ? null : r3(evidence),
    gap: evidence === null ? null : r3(soloI - evidence),
    valence_gap: checkin ? solo.feeling - checkin.feeling : null,
    text_flags: flags,
  };
}

// ---------------- routing ----------------

export interface RouteDecision {
  agent: Route;
  reason: string;
  decided_by: 'rule' | 'model' | 'scripted';
  signals: string[];
}

const USER_REASON: Record<Route, string> = {
  emotion:
    'What you wrote sounds calmer than your check-in or body signals at the time. This guide helps you look at what you felt, in your own words.',
  reasoning:
    'What you wrote sounds more intense than your check-in or body signals at the time. This guide helps you walk back through what happened, step by step.',
  none: 'What you wrote is already close to your check-in and body signals at the time, so there is no conversation this time.',
};

export function ruleSignals(f: PolicyFeatures): { under: string[]; over: string[] } {
  const T = CONFIG.router.intensityGapThreshold;
  const V = CONFIG.router.valenceThreshold;
  const under: string[] = [];
  const over: string[] = [];
  if (f.gap !== null && f.gap <= -T) under.push(`gap ${f.gap} ≤ −${T}: recall calmer than evidence`);
  if (f.valence_gap !== null && f.valence_gap >= V) under.push(`valence +${f.valence_gap} ≥ ${V}: recall more pleasant than check-in`);
  if (f.gap !== null && f.gap >= T) over.push(`gap +${f.gap} ≥ ${T}: recall more intense than evidence`);
  const tf = f.text_flags;
  if (tf?.catastrophizing) over.push(`catastrophizing language (${tf.source}): ${tf.quotes.slice(0, 3).map((q) => `"${q}"`).join(', ')}`);
  return { under, over };
}

const TIEBREAK_SCHEMA = (allowNone: boolean) => ({
  type: 'object',
  properties: {
    route: { type: 'string', enum: allowNone ? ['emotion', 'reasoning', 'none'] : ['emotion', 'reasoning'] },
    justification: { type: 'string' },
  },
  required: ['route', 'justification'],
  additionalProperties: false,
});

function scriptedTiebreak(f: PolicyFeatures): { route: Route; justification: string } {
  const under = Math.max(0, -(f.gap ?? 0)) + Math.max(0, f.valence_gap ?? 0) / 4;
  const over = Math.max(0, f.gap ?? 0) + (f.text_flags?.catastrophizing ? 0.25 : 0) + (f.text_flags?.all_or_nothing ? 0.1 : 0);
  if (CONFIG.enableNoneRoute && Math.abs(f.gap ?? 0) <= CONFIG.router.accurateGap && Math.abs(f.valence_gap ?? 0) < 1)
    return { route: 'none', justification: 'Recall is close to the evidence on every measure.' };
  return over > under
    ? { route: 'reasoning', justification: `Signs of a more intense memory (${over.toFixed(2)}) outweigh signs of a calmer one (${under.toFixed(2)}).` }
    : { route: 'emotion', justification: `Signs of a calmer memory (${under.toFixed(2)}) outweigh or equal signs of a more intense one (${over.toFixed(2)}).` };
}

export async function decideRoute(
  llm: LLMProvider,
  prompts: PromptBundle,
  f: PolicyFeatures,
  context: { solo_what: string; solo_feeling: string; checkin: AffectReport | null; signals: SignalsSummary | null },
): Promise<RouteDecision> {
  const { under, over } = ruleSignals(f);
  if (under.length && !over.length) return { agent: 'emotion', reason: USER_REASON.emotion, decided_by: 'rule', signals: under };
  if (over.length && !under.length) return { agent: 'reasoning', reason: USER_REASON.reasoning, decided_by: 'rule', signals: over };

  const signals = [...under, ...over, under.length ? 'tie: both directions fired' : 'tie: neither direction fired'];
  if (llm.kind === 'scripted') {
    const t = scriptedTiebreak(f);
    return { agent: t.route, reason: `${t.justification}`, decided_by: 'scripted', signals };
  }
  try {
    const res = await llm.complete({
      purpose: 'tiebreak',
      system: tiebreakSystemPrompt(prompts, CONFIG.enableNoneRoute),
      messages: [
        {
          role: 'user',
          content: JSON.stringify(
            {
              rule_signals: signals,
              features: f,
              in_the_moment_checkin: context.checkin,
              body_signals: context.signals && {
                arousal: context.signals.arousal,
                heart_rate: context.signals.heart_rate,
                time_to_settle_minutes: context.signals.time_to_settle_minutes,
              },
              solo_recall: { what_happened: context.solo_what, how_it_felt: context.solo_feeling },
            },
            null,
            2,
          ),
        },
      ],
      outputSchema: TIEBREAK_SCHEMA(CONFIG.enableNoneRoute),
    });
    const parsed = JSON.parse(textOf(res.content)) as { route: Route; justification: string };
    return { agent: parsed.route, reason: parsed.justification, decided_by: 'model', signals };
  } catch (e) {
    const t = scriptedTiebreak(f);
    return { agent: t.route, reason: t.justification, decided_by: 'scripted', signals: [...signals, `model tie-break failed: ${(e as Error).message}`] };
  }
}

// ---------------- per-turn mode (condition B) ----------------

export interface ModeDecision {
  mode: Mode;
  reason: string;
  decided_by: 'rule' | 'model' | 'scripted' | 'carry' | 'user_override';
}

/**
 * Condition B, every agent turn. First turn: the session route. Later turns:
 * the latest user message's language decides; with no new signal, the
 * previous mode carries over (so modes don't flip on noise).
 */
export function nextSwitchingMode(prev: Mode | null, route: RouteDecision, latest: TextFlags | null): ModeDecision {
  const base: Mode = route.agent === 'none' ? 'emotion' : route.agent;
  if (!prev) return { mode: base, reason: `first turn: session route (${route.decided_by}): ${route.signals.join('; ') || route.reason}`, decided_by: route.decided_by };
  if (latest?.catastrophizing || latest?.all_or_nothing) {
    const what = latest.catastrophizing ? 'catastrophizing' : 'all-or-nothing';
    return { mode: 'reasoning', reason: `latest message: ${what} language (${latest.source}) ${latest.quotes.slice(0, 3).map((q) => `"${q}"`).join(', ')}`, decided_by: latest.source === 'model' ? 'model' : 'rule' };
  }
  if (latest?.minimizing)
    return { mode: 'emotion', reason: `latest message: minimizing language (${latest.source}) ${latest.quotes.slice(0, 3).map((q) => `"${q}"`).join(', ')}`, decided_by: latest.source === 'model' ? 'model' : 'rule' };
  return { mode: prev, reason: 'no new signal in latest message; keeping mode', decided_by: 'carry' };
}

/** Condition A: the routed agent, unless the person switched (logged as agent_override). */
export function routedMode(session: SessionRecord): ModeDecision {
  const last = session.agent_override?.[session.agent_override.length - 1];
  if (last) return { mode: last.to, reason: `user switched agent at turn ${last.at_turn}`, decided_by: 'user_override' };
  const r = session.route!;
  const mode: Mode = r.agent === 'none' ? 'emotion' : r.agent;
  return { mode, reason: `session route (${r.decided_by})`, decided_by: r.decided_by };
}
