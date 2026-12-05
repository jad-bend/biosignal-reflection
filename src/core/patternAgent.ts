/**
 * The pattern agent: looks through a person's past moments (MemoryIndex) and
 * picks the few patterns most worth reflecting on, with a suggested name and
 * why. Code tests every pattern it submits (patterns.ts); the agent only
 * chooses and words them. Without a live model it falls back to the code's
 * strongest patterns, unnamed.
 */
import { runToolLoop, type AgentStep } from './agentLoop';
import type { ApiTool, LLMProvider } from './llm/types';
import { contextWords, findPatterns, makePattern, MEASURES, specId, stabilityOf, type Pattern, type PatternMeasure, type PatternSpec } from './patterns';
import type { ContextDim, ContextValue, MemoryIndex, MomentFacts } from './memorySearch';
import type { PromptBundle } from './prompts';

export const MAX_PATTERNS_SHOWN = 4;

export interface PatternReport {
  participant_id: string;
  /** patterns were found on days before this date (the day being reflected on is left out) */
  before: string | null;
  days_used: string[];
  /** what the agent chose, each re-tested in code */
  chosen: Pattern[];
  /** every pattern code found (the agent's starting list) */
  candidates: Pattern[];
  /** patterns the agent submitted that the code's test rejected */
  rejected: Array<{ spec: PatternSpec; why_not: string }>;
  by: 'agent' | 'code';
  steps: AgentStep[];
  model: string | null;
  error?: string;
}

const DIMS: ContextDim[] = ['person', 'place', 'activity', 'category', 'time_of_day', 'body'];
const contextSchema = {
  type: ['object', 'null'],
  properties: { dim: { type: 'string', enum: DIMS }, value: { type: 'string' } },
  required: ['dim', 'value'],
  additionalProperties: false,
  description: 'null = across all their moments',
};
const measureSchema = {
  type: 'string',
  enum: MEASURES,
  description: 'recall_feeling: end-of-day recall minus in-the-moment feeling (+ = remembered as more pleasant). recall_energy: same for energy (+ = remembered as more intense). body: body activation vs their usual (+ = revved up).',
};

export const PATTERN_TOOLS: ApiTool[] = [
  { name: 'list_contexts', description: 'What their moments can be grouped by (people, places, activities, categories, time of day, body), with how many moments each has.', input_schema: { type: 'object', properties: {}, additionalProperties: false } },
  {
    name: 'find_moments',
    description: 'Their moments in a context (or all, if context is null): date, time, title, people, place, in-the-moment and end-of-day ratings and how they shifted, body level. At most 30.',
    input_schema: { type: 'object', properties: { context: contextSchema }, required: ['context'], additionalProperties: false },
  },
  {
    name: 'test_pattern',
    description: "The code's test of one pattern: how many moments, the average, the average elsewhere, how many go this way and how many go against it (with their ids), whether it holds and why not, and the plain sentence the person would see.",
    input_schema: { type: 'object', properties: { measure: measureSchema, context: contextSchema }, required: ['measure', 'context'], additionalProperties: false },
  },
  {
    name: 'submit_patterns',
    description: `Submit up to ${MAX_PATTERNS_SHOWN} patterns, most worth reflecting on first. Each is re-tested; any that doesn't hold is sent back.`,
    input_schema: {
      type: 'object',
      properties: {
        patterns: {
          type: 'array',
          maxItems: MAX_PATTERNS_SHOWN,
          items: {
            type: 'object',
            properties: { measure: measureSchema, context: contextSchema, suggested_name: { type: 'string' }, rationale: { type: 'string' } },
            required: ['measure', 'context', 'suggested_name', 'rationale'],
            additionalProperties: false,
          },
        },
      },
      required: ['patterns'],
      additionalProperties: false,
    },
  },
];

export const compactMoment = (m: MomentFacts) => ({
  id: m.id, date: m.date, time: `${m.start}–${m.end}`, title: m.title, people: m.people, place: m.place,
  in_the_moment: m.checkin && `${m.checkin.label} (feeling ${m.checkin.feeling}, energy ${m.checkin.energy})`,
  end_of_day: m.recall && `${m.recall.label} (feeling ${m.recall.feeling}, energy ${m.recall.energy})`,
  shift: m.shift, body: m.body?.level ?? 'no record', own_words: m.own_words,
});

const brief = (p: Pattern) => ({
  measure: p.spec.measure, context: p.spec.context, statement: p.statement, n: p.stats.n, average: p.stats.mean,
  average_elsewhere: p.stats.mean_elsewhere, going_this_way: p.stats.supporting.length, going_against: p.stats.counter,
  holds: p.stats.holds, why_not: p.stats.why_not,
});

function asSpec(input: Record<string, unknown>): PatternSpec | null {
  const measure = input.measure as PatternMeasure;
  if (!MEASURES.includes(measure)) return null;
  const c = input.context as ContextValue | null;
  if (c && (!DIMS.includes(c.dim) || typeof c.value !== 'string')) return null;
  return { measure, context: c ? { dim: c.dim, value: c.value } : null };
}

export async function findPatternsWithAgent(args: {
  llm: LLMProvider;
  prompts: PromptBundle;
  index: MemoryIndex;
  /** leave this day and later out (the day being reflected on) */
  before?: string;
  onStep?: (s: AgentStep) => void;
}): Promise<PatternReport> {
  const { index, before } = args;
  const days = index.days.filter((d) => !before || d < before);
  const moments = index.moments({ days });
  const candidates = findPatterns(index, { days });
  const base: PatternReport = { participant_id: index.participantId, before: before ?? null, days_used: days, chosen: [], candidates, rejected: [], by: 'code', steps: [], model: null };
  const fallback = (error?: string): PatternReport => ({ ...base, chosen: candidates.slice(0, MAX_PATTERNS_SHOWN), error });
  if (days.length < 2 || args.llm.kind === 'scripted') return fallback(days.length < 2 ? 'fewer than 2 earlier days' : undefined);

  const rejected: PatternReport['rejected'] = [];
  let loop;
  try {
    loop = await runToolLoop<Pattern[]>({
      llm: args.llm,
      purpose: 'patterns',
      system: args.prompts.patterns.replace('{{MAX}}', String(MAX_PATTERNS_SHOWN)).trim(),
      user: JSON.stringify({ days: days, moments_with_both_ratings: moments.filter((m) => m.shift).length, candidates: candidates.map(brief) }, null, 1),
      tools: PATTERN_TOOLS,
      finishTool: 'submit_patterns',
      onStep: args.onStep,
      execute: (name, input) => {
        if (name === 'list_contexts') return { output: index.contexts({ before }), note: 'Looking at the people, places and times in your days' };
        if (name === 'find_moments') {
          const c = input.context as ContextValue | null;
          const found = index.moments({ days, context: c ? [c] : [] });
          return { output: { count: found.length, moments: found.slice(0, 30).map(compactMoment) }, note: `Going back through ${c ? contextWords(c) : 'your moments'}` };
        }
        if (name === 'test_pattern') {
          const spec = asSpec(input);
          if (!spec) return { output: { error: 'Unknown measure or context.' }, is_error: true };
          return { output: brief(makePattern(spec, moments)), note: `Checking ${contextWords(spec.context)}` };
        }
        return { output: { error: `Unknown tool ${name}` }, is_error: true };
      },
      finish: (input) => {
        const list = Array.isArray(input.patterns) ? (input.patterns as Array<Record<string, unknown>>) : [];
        const out: Pattern[] = [];
        const bad: string[] = [];
        for (const raw of list.slice(0, MAX_PATTERNS_SHOWN)) {
          const spec = asSpec(raw);
          if (!spec) {
            bad.push('one pattern has an unknown measure or context');
            continue;
          }
          const p = makePattern(spec, moments, { proposed_by: 'agent', suggested_name: String(raw.suggested_name ?? ''), rationale: String(raw.rationale ?? '') });
          if (!p.stats.holds) {
            rejected.push({ spec, why_not: p.stats.why_not! });
            bad.push(`${specId(spec)}: ${p.stats.why_not}`);
          } else if (!out.some((x) => x.id === p.id)) out.push({ ...p, stability: stabilityOf(index, spec, days) });
        }
        if (bad.length) return { error: `These don't hold in the code's test; drop or replace them: ${bad.join('; ')}` };
        if (!out.length) return { error: 'Submit at least one pattern that holds.' };
        return { value: out };
      },
    });
  } catch (e) {
    return fallback(`pattern agent call failed: ${(e as Error).message}`);
  }
  if (!loop.result) return { ...fallback(loop.error), steps: loop.steps, rejected, model: loop.model };
  return { ...base, chosen: loop.result, rejected, by: 'agent', steps: loop.steps, model: loop.model };
}
