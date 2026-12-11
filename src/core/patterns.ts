/**
 * Patterns in how a person remembers and reacts, tested in code.
 *
 * A pattern is a claim like "you remember time with your Teacher as less
 * pleasant than you rated it at the time". The pattern agent (patternAgent.ts)
 * proposes and names them; this file decides whether they hold, so every
 * number shown to a person is reproducible. Every pattern keeps its
 * counterexamples: the study asks whether patterns help self-knowledge or
 * pull memories toward the pattern, and the exceptions are where that shows.
 */
import { contextOf, inContext, sameContext, type ContextValue, type MemoryIndex, type MomentFacts } from './memorySearch';

/**
 * recall_feeling: night recall − check-in feeling (+ = remembered as more pleasant)
 * recall_energy:  night recall − check-in energy (+ = remembered as more intense)
 * body:           arousal relative to the person's usual (+ = activated)
 */
export type PatternMeasure = 'recall_feeling' | 'recall_energy' | 'body';
export const MEASURES: PatternMeasure[] = ['recall_feeling', 'recall_energy', 'body'];

export interface PatternSpec {
  measure: PatternMeasure;
  /** null = across all their moments */
  context: ContextValue | null;
}

export interface PatternStats {
  n: number;
  mean: number;
  /** mean pulled toward 0 for small n: sum / (n + 2) */
  shrunk: number;
  /** mean of the same measure in their other moments (null for a global pattern) */
  mean_elsewhere: number | null;
  supporting: string[];
  counter: string[];
  neutral: string[];
  /** supporting / (supporting + counter) */
  consistency: number;
  holds: boolean;
  why_not?: string;
}

export interface Pattern {
  id: string;
  spec: PatternSpec;
  stats: PatternStats;
  /** plain sentence with counts, from code */
  statement: string;
  /** what the agent suggests calling it (the person names it in their own words) */
  suggested_name?: string;
  /** the agent's note on why it matters, if proposed by the agent */
  rationale?: string;
  /**
   * Share of their days that, left out one at a time, still leave this pattern
   * standing. Descriptive only: on DAPPER it did NOT predict which patterns hold
   * on a new day (scripts/patterns-eval.ts), so every pattern is shown as a hunch.
   */
  stability?: number;
  proposed_by: 'code' | 'agent';
}

/** Mutable only so the evaluation script can sweep it; the app uses these values. */
export const PATTERN_RULES: Record<'minMoments' | 'minSupporting' | 'minConsistency' | 'minRecallShift' | 'minBody' | 'recallStep' | 'bodyStep' | 'minContrast' | 'maxPatterns', number> = {
  minMoments: 3,
  minSupporting: 2,
  minConsistency: 2 / 3,
  /** minimum |mean| on the 1–5 rating scales */
  minRecallShift: 0.5,
  /** minimum |mean arousal| (−1..1) */
  minBody: 0.2,
  /** a value at least this far from 0 counts for or against */
  recallStep: 1,
  bodyStep: 0.15,
  /** a context pattern must differ from their overall tendency by this much to add anything */
  minContrast: 0.5,
  maxPatterns: 8,
};

export function valueOf(m: MomentFacts, measure: PatternMeasure): number | null {
  if (measure === 'recall_feeling') return m.shift?.feeling ?? null;
  if (measure === 'recall_energy') return m.shift?.energy ?? null;
  return m.body?.arousal ?? null;
}

const round = (x: number) => Math.round(x * 100) / 100;
const step = (measure: PatternMeasure) => (measure === 'body' ? PATTERN_RULES.bodyStep : PATTERN_RULES.recallStep);
const minMean = (measure: PatternMeasure) => (measure === 'body' ? PATTERN_RULES.minBody : PATTERN_RULES.minRecallShift);

export function specId(s: PatternSpec): string {
  return `${s.measure}:${s.context ? `${s.context.dim}=${s.context.value.toLowerCase()}` : 'all'}`;
}

export function testPattern(spec: PatternSpec, moments: MomentFacts[]): PatternStats {
  const inside = spec.context ? moments.filter((m) => inContext(m, spec.context!)) : moments;
  const vals = inside.map((m) => ({ id: m.id, v: valueOf(m, spec.measure) })).filter((x): x is { id: string; v: number } => x.v !== null);
  const n = vals.length;
  const sum = vals.reduce((a, x) => a + x.v, 0);
  const mean = n ? sum / n : 0;
  const dir = Math.sign(mean);
  const s = step(spec.measure);
  const supporting = vals.filter((x) => dir !== 0 && Math.sign(x.v) === dir && Math.abs(x.v) >= s).map((x) => x.id);
  const counter = vals.filter((x) => dir !== 0 && Math.sign(x.v) === -dir && Math.abs(x.v) >= s).map((x) => x.id);
  const neutral = vals.filter((x) => !supporting.includes(x.id) && !counter.includes(x.id)).map((x) => x.id);
  const consistency = supporting.length + counter.length ? supporting.length / (supporting.length + counter.length) : 0;
  let mean_elsewhere: number | null = null;
  if (spec.context) {
    const out = moments.filter((m) => !inContext(m, spec.context!)).map((m) => valueOf(m, spec.measure)).filter((v): v is number => v !== null);
    mean_elsewhere = out.length ? round(out.reduce((a, b) => a + b, 0) / out.length) : null;
  }
  const R = PATTERN_RULES;
  const why_not =
    n < R.minMoments ? `only ${n} moment${n === 1 ? '' : 's'} with this measure (need ${R.minMoments})`
    : Math.abs(mean) < minMean(spec.measure) ? `average ${round(mean)} is too small (need ±${minMean(spec.measure)})`
    : supporting.length < R.minSupporting ? `only ${supporting.length} moment(s) clearly go this way`
    : consistency < R.minConsistency ? `${counter.length} of ${supporting.length + counter.length} clear moments go the other way`
    : undefined;
  return { n, mean: round(mean), shrunk: round(sum / (n + 2)), mean_elsewhere, supporting, counter, neutral, consistency: round(consistency), holds: !why_not, why_not };
}

// ---------------- words ----------------

export function contextWords(c: ContextValue | null): string {
  if (!c) return 'your moments';
  switch (c.dim) {
    case 'person': return `time with ${/^(classmates|strangers|family|friends|teachers?)$/i.test(c.value) ? c.value.toLowerCase() : c.value}`;
    case 'place': return `time at ${c.value.toLowerCase() === 'dorm' ? 'the dorm' : c.value}`;
    case 'activity': return c.value.toLowerCase();
    case 'category': return `${c.value.toLowerCase()} moments`;
    case 'time_of_day': return `your ${c.value}s`;
    case 'body': return c.value === 'activated' ? 'moments when your body was revved up' : 'moments when your body was calm';
  }
}

export function patternStatement(spec: PatternSpec, st: PatternStats): string {
  const ctx = contextWords(spec.context);
  const Ctx = ctx[0].toUpperCase() + ctx.slice(1);
  const clear = st.supporting.length + st.counter.length;
  const counts = `${st.supporting.length} of ${clear} time${clear === 1 ? '' : 's'}`;
  const up = st.mean > 0;
  const it = spec.context && ['person', 'place', 'activity'].includes(spec.context.dim) ? 'it' : 'them';
  switch (spec.measure) {
    case 'recall_feeling':
      return `${Ctx}: by the end of the day you tend to remember ${it} as ${up ? 'more pleasant' : 'less pleasant'} than you rated ${it} in the moment (${counts}).`;
    case 'recall_energy':
      return `${Ctx}: by the end of the day you tend to remember ${it} as ${up ? 'more intense' : 'calmer'} than you rated ${it} in the moment (${counts}).`;
    case 'body':
      return `${Ctx}: your body tends to be ${up ? 'more revved up' : 'calmer'} than your usual (${counts}).`;
  }
}

export function makePattern(spec: PatternSpec, moments: MomentFacts[], extra: Partial<Pick<Pattern, 'suggested_name' | 'rationale' | 'proposed_by'>> = {}): Pattern {
  const stats = testPattern(spec, moments);
  return { id: specId(spec), spec, stats, statement: patternStatement(spec, stats), proposed_by: extra.proposed_by ?? 'code', suggested_name: extra.suggested_name, rationale: extra.rationale };
}

/** Does a context pattern say more than the person's overall tendency? */
export function addsToOverall(p: Pattern, overall: Pattern | undefined): boolean {
  if (!p.spec.context || !overall?.stats.holds) return true;
  if (p.stats.mean_elsewhere === null) return true;
  return Math.sign(p.stats.mean) !== Math.sign(overall.stats.mean) || Math.abs(p.stats.mean - p.stats.mean_elsewhere) >= PATTERN_RULES.minContrast;
}

const strength = (p: Pattern) => Math.abs(p.stats.shrunk) * Math.sqrt(p.stats.n) * p.stats.consistency * (p.spec.measure === 'body' ? 2 : 1);

/**
 * Every pattern that holds, strongest first: one per measure overall, plus one
 * per context with enough moments. This is the scripted pattern finder and the
 * candidate list the agent starts from.
 */
export function minePatterns(index: MemoryIndex, opts: { before?: string; days?: string[] } = {}): Pattern[] {
  const moments = index.moments(opts);
  const contexts = index.contexts({ before: opts.before }).filter((c) => c.count >= PATTERN_RULES.minMoments);
  const out: Pattern[] = [];
  for (const measure of MEASURES) {
    const overall = makePattern({ measure, context: null }, moments);
    if (overall.stats.holds) out.push(overall);
    for (const c of contexts) {
      // "body" patterns in a body context are circular
      if (measure === 'body' && c.dim === 'body') continue;
      const p = makePattern({ measure, context: { dim: c.dim, value: c.value } }, moments);
      if (p.stats.holds && addsToOverall(p, overall)) out.push(p);
    }
  }
  return out.sort((a, b) => strength(b) - strength(a)).slice(0, PATTERN_RULES.maxPatterns);
}

/** Leave each day out in turn: does the pattern still hold on the rest? */
export function stabilityOf(index: MemoryIndex, spec: PatternSpec, days: string[]): number {
  if (days.length < 3) return 0;
  const held = days.filter((d) => testPattern(spec, index.moments({ days: days.filter((x) => x !== d) })).holds).length;
  return Math.round((held / days.length) * 100) / 100;
}

/** minePatterns plus each pattern's stability. */
export function findPatterns(index: MemoryIndex, opts: { before?: string; days?: string[] } = {}): Pattern[] {
  const days = (opts.days ?? index.days).filter((d) => !opts.before || d < opts.before);
  return minePatterns(index, opts).map((p) => {
    const stability = stabilityOf(index, p.spec, days);
    return { ...p, stability };
  });
}

// ---------------- using patterns on one moment ----------------

export type Fit = 'fits' | 'breaks' | 'neither' | 'unknown';

/** Does this moment go the way the pattern says? 'breaks' moments are the key test of the study. */
export function fitOf(m: MomentFacts, p: Pattern): Fit {
  if (p.spec.context && !inContext(m, p.spec.context)) return 'neither';
  const v = valueOf(m, p.spec.measure);
  if (v === null) return 'unknown';
  if (Math.abs(v) < step(p.spec.measure)) return 'neither';
  return Math.sign(v) === Math.sign(p.stats.mean) ? 'fits' : 'breaks';
}

/** Patterns whose context this moment is in. */
export const patternsFor = (m: MomentFacts, patterns: Pattern[]) => patterns.filter((p) => !p.spec.context || inContext(m, p.spec.context));

/**
 * Predicted recall shift for a moment from patterns (most specific that applies),
 * else the person's overall shrunk mean. Used by the held-out-day evaluation.
 */
export function predictShift(m: MomentFacts, patterns: Pattern[], measure: 'recall_feeling' | 'recall_energy', personMean: number): { value: number; from: string } {
  const p = patternsFor(m, patterns)
    .filter((x) => x.spec.measure === measure && x.spec.context)
    .sort((a, b) => strength(b) - strength(a))[0];
  return p ? { value: p.stats.shrunk, from: p.id } : { value: personMean, from: 'person' };
}

export type PrecedentMode = 'similar' | 'contrasting' | 'none';

export interface Precedent {
  moment: MomentFacts;
  shared: ContextValue[];
  /** the pattern it was chosen against, if any */
  pattern_id: string | null;
  /** how it went compared to the chosen moment, in plain words */
  relation: string;
}

/**
 * An earlier moment to set the chosen one against (study manipulation):
 * 'similar' went the same way, 'contrasting' went the other way. Both share
 * context with it (same people, place or activity).
 */
export function findPrecedent(index: MemoryIndex, target: MomentFacts, patterns: Pattern[], mode: PrecedentMode): Precedent | null {
  if (mode === 'none') return null;
  const candidates = index.similar(target.id, { before: target.date, limit: 30 });
  if (!candidates.length) return null;
  // Judge "same way" on the pattern that applies to the target, else on the body response.
  const p = patternsFor(target, patterns).find((x) => x.spec.context) ?? patternsFor(target, patterns)[0];
  const measure = p?.spec.measure ?? 'body';
  const tv = valueOf(target, measure);
  const score = (m: MomentFacts) => {
    const v = valueOf(m, measure);
    if (v === null || tv === null) return 0;
    const same = Math.sign(v) === Math.sign(tv) && Math.abs(v) >= step(measure) / 2;
    const opposite = Math.sign(v) !== Math.sign(tv) && Math.abs(v - tv) >= step(measure);
    return mode === 'similar' ? (same ? 1 : 0) : opposite ? 1 : 0;
  };
  const best = candidates.map((c) => ({ ...c, s: score(c.moment) })).filter((c) => c.s > 0)[0];
  if (!best) return null;
  const v = valueOf(best.moment, measure);
  const relation =
    measure === 'body'
      ? `${best.moment.body?.level === 'calm' ? 'your body stayed calm' : `your body was ${best.moment.body?.level ?? 'different'}`} then`
      : `you remembered it as ${v! > 0 ? (measure === 'recall_feeling' ? 'more pleasant' : 'more intense') : measure === 'recall_feeling' ? 'less pleasant' : 'calmer'} than you rated it at the time`;
  return { moment: best.moment, shared: best.shared, pattern_id: p?.id ?? null, relation };
}

export const describeShared = (shared: ContextValue[]) =>
  shared.filter((c) => c.dim !== 'time_of_day' && c.dim !== 'body').map((c) => contextWords(c)).join(', ');

export { contextOf, sameContext };
