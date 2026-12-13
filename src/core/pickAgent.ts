/**
 * The pick agent: after the person lists what they remember, it looks over the
 * whole day and chooses the one moment most worth reflecting on, for this
 * person: moments they left out but that stood out, and moments that connect to
 * their patterns (fitting or breaking them). Code limits it to moments the
 * reveal can show, and finds the earlier moment to set beside it (the study's
 * similar / contrasting / none manipulation). Without a live model, a scored
 * rule picks instead.
 */
import { runToolLoop, type AgentStep } from './agentLoop';
import type { ApiTool, LLMProvider } from './llm/types';
import type { MemoryIndex } from './memorySearch';
import { compactMoment } from './patternAgent';
import { describeShared, findPrecedent, fitOf, patternsFor, type Fit, type Pattern, type Precedent, type PrecedentMode } from './patterns';
import type { PromptBundle } from './prompts';
import type { RecallMatch } from './recallMatch';
import { isSuggestible, scoreEpisodes } from './selector';
import type { AgentMeta, PlanItem } from './singleAgent';
import type { Episode, MemoryStore, ParticipantProfile } from './types';

const AVOID_STOP = new Set(['about', 'that', 'this', 'with', 'what', 'have', 'from', 'they', 'them', 'their', 'really', 'things', 'stuff',
  'anything', 'something', 'much', 'very', 'rather', 'reflect', 'talk', 'topic', 'topics', 'would', 'just', 'like', 'some', 'more', 'most',
  'lately', 'right', 'none', 'nothing', 'last', 'first', 'other', 'myself', 'everything']);

/** Whether a moment's title, summary or film touches one of the topics the person would rather not reflect on (from
 * the baseline survey), by shared words of 4+ letters. Coarse on purpose: only the rule fallback relies on it; the
 * agent judges the topics itself. */
export function touchesAvoided(e: Pick<Episode, 'title' | 'description'> & { film?: { title?: string } }, topics: string[] | undefined): boolean {
  const words = new Set((topics ?? []).flatMap((t) => t.toLowerCase().match(/[a-z]{4,}/g) ?? []).filter((w) => !AVOID_STOP.has(w)));
  if (!words.size) return false;
  const text = `${e.title} ${e.description ?? ''} ${e.film?.title ?? ''}`.toLowerCase();
  return [...words].some((w) => new RegExp(`\\b${w}\\b`).test(text));
}

export interface PickResult {
  episode_id: string;
  /** shown to the person: a teaser, no data before the sketch */
  reason: string;
  /** logged: why, in the agent's (or rule's) words */
  why: string;
  /** the pattern it connects to, if any, and whether this moment fits or breaks it */
  pattern_id: string | null;
  fit: Fit | null;
  remembered: boolean;
  by: 'agent' | 'rule';
  /** other suggestible moments, ranked by the rule (for "choose another" and the baseline comparison) */
  alternatives: string[];
  /** what the rule alone would have picked (baseline) */
  rule_pick: string | null;
  precedent_mode: PrecedentMode;
  precedent: Precedent | null;
  steps: AgentStep[];
  model: string | null;
  error?: string;
  /** which agent chose: the single agent's plan (pilot) or the classic pick agent / rule */
  agent?: 'single' | 'classic';
  /** the single agent's whole plan, in order, made at the run's first pick and carried to the next ones */
  plan?: PlanItem[];
  plan_source?: 'new' | 'carried';
  /** the single agent's run (tools used, seconds, tokens), when it planned this time */
  agent_meta?: Omit<AgentMeta, 'steps'>;
  /** why the single agent's plan was not used, if it was tried */
  single_error?: string;
}

export interface PlannerInput {
  date: string;
  listed: string[];
  exclude: string[];
  candidates: Array<{ id: string; can_reflect_on: boolean; rule_rank: number | null; rule_score: number | null; listed_by_them: boolean | null; pattern: { id: string; fit: Fit } | null }>;
  patterns: Array<{ id: string; statement: string; exceptions: number }>;
}

/** Nothing about the body or ratings may be said before the sketch (agent and rule alike). */
export const BEFORE_SKETCH_FORBIDDEN = /\d|\b(heart|pulse|body|rated|rating|check-?in|recorded)\b/i;

export const PICK_TOOLS: ApiTool[] = [
  {
    name: 'get_day',
    description: "Every moment of the day: time, title, what happened (summary), the film it is from (if any), people, place, whether the person listed it in what they remember, whether it can be reflected on (long enough and with a body record, and not already chosen earlier in this reflection), in-the-moment and end-of-day ratings, body level, and a simple score from code.",
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_patterns',
    description: "The person's patterns from earlier days, already tested in code, each with counts and exceptions.",
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'look_closer',
    description: "One moment of the day: which of their patterns it fits or breaks, and earlier moments with the same people, place or activity.",
    input_schema: { type: 'object', properties: { episode_id: { type: 'string' } }, required: ['episode_id'], additionalProperties: false },
  },
  {
    name: 'choose_moment',
    description: 'Choose the moment. It must be one that can be reflected on.',
    input_schema: {
      type: 'object',
      properties: {
        episode_id: { type: 'string' },
        reason: { type: 'string', description: 'Shown to the person before they draw: under 20 words, warm and plain, no numbers, nothing about what their body or ratings showed. It can say it connects to earlier days, or that it was not on their list.' },
        why: { type: 'string', description: 'For the research log: why this moment, citing what you saw.' },
        pattern_id: { type: ['string', 'null'], description: 'The pattern it connects to, or null.' },
      },
      required: ['episode_id', 'reason', 'why', 'pattern_id'],
      additionalProperties: false,
    },
  },
];

/** The rule: the selector's score, plus weight for moments left off the list and moments that touch a pattern (breaking it most). */
export function rulePick(store: MemoryStore, episodes: Episode[], index: MemoryIndex, match: RecallMatch | null, patterns: Pattern[], exclude: string[] = []) {
  const ok = episodes.filter((e) => isSuggestible(e, store) && !exclude.includes(e.id));
  const scored = scoreEpisodes(store, ok);
  const ranked = scored
    .map((s) => {
      const m = index.get(s.id);
      const fits = m ? patternsFor(m, patterns).filter((p) => p.spec.context).map((p) => ({ p, f: fitOf(m, p) })) : [];
      const brk = fits.find((x) => x.f === 'breaks');
      const fit = brk ?? fits.find((x) => x.f === 'fits');
      const missed = match ? match.missed.includes(s.id) : false;
      return { s, total: s.score + (missed ? 0.15 : 0) + (brk ? 0.25 : fit ? 0.15 : 0), fit, missed };
    })
    .sort((a, b) => b.total - a.total);
  return ranked;
}

export async function pickMoment(args: {
  llm: LLMProvider;
  prompts: PromptBundle;
  store: MemoryStore;
  index: MemoryIndex;
  date: string;
  match: RecallMatch | null;
  patterns: Pattern[];
  precedentMode: PrecedentMode;
  /** moments already chosen earlier in this reflection run (pilot) */
  exclude?: string[];
  /** the moments to choose from (pilot: every film not yet reflected on, from any upload); else the day's */
  episodes?: Episode[];
  /** researcher-entered profile of the person (pilot) */
  profile?: ParticipantProfile;
  onStep?: (s: AgentStep) => void;
  /** the single agent (pilot): plans the run's order; the classic agent and the rule are its fallbacks */
  planner?: (input: PlannerInput, onStep?: (s: AgentStep) => void) => Promise<AgentMeta & { plan: PlanItem[] | null }>;
  /** a plan made earlier in this run: its next usable moment is taken without asking again */
  carriedPlan?: PlanItem[];
}): Promise<PickResult | null> {
  const { store, index, match, patterns } = args;
  const exclude = args.exclude ?? [];
  const episodes = args.episodes ?? store.listEpisodes(index.participantId, args.date);
  const ranked = rulePick(store, episodes, index, match, patterns, exclude);
  if (!ranked.length) return null;
  const okIds = new Set(ranked.map((r) => r.s.id));
  const finish = (id: string, reason: string, why: string, patternId: string | null, by: PickResult['by'], steps: AgentStep[], model: string | null, error?: string): PickResult => {
    const m = index.get(id)!;
    const p = patterns.find((x) => x.id === patternId) ?? null;
    return {
      episode_id: id, reason, why, pattern_id: p?.id ?? null, fit: p ? fitOf(m, p) : null,
      remembered: match ? match.remembered.includes(id) : false, by,
      alternatives: ranked.map((r) => r.s.id).filter((x) => x !== id), rule_pick: ranked[0].s.id,
      precedent_mode: args.precedentMode, precedent: findPrecedent(index, m, patterns, args.precedentMode),
      steps, model, error,
    };
  };
  const avoid = (args.profile?.baseline as { avoid_topics?: string[] } | undefined)?.avoid_topics;
  const byRule = (error?: string, steps: AgentStep[] = [], model: string | null = null) => {
    const top = ranked.find((r) => !touchesAvoided(episodes.find((e) => e.id === r.s.id) ?? { title: '', description: '' }, avoid)) ?? ranked[0];
    const why = [top.missed ? 'not on their list' : 'on their list', top.fit ? `${top.fit.f} pattern ${top.fit.p.id}` : 'no pattern applies', `selector score ${top.s.score}`].join('; ');
    const reason = top.missed
      ? "This one wasn't on your list, but it might be worth a second look."
      : top.fit
        ? 'This one connects to something from your earlier days.'
        : BEFORE_SKETCH_FORBIDDEN.test(top.s.reason) ? 'This moment might be worth a second look.' : top.s.reason;
    return finish(top.s.id, reason, why, top.fit?.p.id ?? null, 'rule', steps, model, error);
  };
  if (args.llm.kind === 'scripted') return byRule();

  // The single agent's plan: the first moment in it that the code allows (reflectable, not chosen yet, reason
  // free of numbers and body talk, not touching an avoided topic). Anything else falls through to the classic agent.
  let singleError: string | undefined;
  if (args.carriedPlan?.length || args.planner) {
    let plan = args.carriedPlan ?? null;
    let meta: (AgentMeta & { plan: PlanItem[] | null }) | null = null;
    try {
      if (!plan?.length && args.planner) {
        meta = await args.planner({
          date: args.date,
          listed: match?.entries.map((e) => e.text) ?? [],
          exclude,
          candidates: episodes.map((e) => {
            const i = ranked.findIndex((r) => r.s.id === e.id);
            const r = ranked[i];
            return {
              id: e.id, can_reflect_on: okIds.has(e.id), rule_rank: i >= 0 ? i + 1 : null, rule_score: r ? Math.round(r.total * 100) / 100 : null,
              listed_by_them: match ? match.remembered.includes(e.id) : null, pattern: r?.fit ? { id: r.fit.p.id, fit: r.fit.f } : null,
            };
          }),
          patterns: patterns.map((p) => ({ id: p.id, statement: p.statement, exceptions: p.stats.counter.length })),
        }, args.onStep);
        plan = meta.plan;
      }
      const item = plan?.find((x) => okIds.has(x.episode_id) && x.reason && !BEFORE_SKETCH_FORBIDDEN.test(x.reason)
        && !touchesAvoided(episodes.find((e) => e.id === x.episode_id) ?? { title: '', description: '' }, avoid));
      if (plan && item) {
        const agentMeta = meta ? { model: meta.model, seconds: meta.seconds, tools_used: meta.tools_used, usage: meta.usage } : undefined;
        return {
          ...finish(item.episode_id, item.reason, item.why, item.pattern_id, 'agent', meta?.steps ?? [], meta?.model ?? null),
          agent: 'single', plan, plan_source: meta ? 'new' : 'carried', ...(agentMeta ? { agent_meta: agentMeta } : {}),
        };
      }
      singleError = plan ? 'nothing usable left in the plan' : 'no plan';
    } catch (e) {
      singleError = (e as Error).message;
    }
  }

  const sel = new Map(ranked.map((r) => [r.s.id, r.s]));
  try {
    const loop = await runToolLoop<{ id: string; reason: string; why: string; pattern_id: string | null }>({
      llm: args.llm,
      purpose: 'pick',
      system: args.prompts.pick.trim(),
      user: JSON.stringify({
        date: args.date,
        what_they_listed: match?.entries.map((e) => e.text) ?? [],
        about_them: args.profile ?? null,
        already_chosen_this_reflection: exclude.map((id) => episodes.find((e) => e.id === id)?.title ?? id),
      }),
      tools: PICK_TOOLS,
      finishTool: 'choose_moment',
      onStep: args.onStep,
      maxRounds: 6,
      execute: (name, input) => {
        if (name === 'get_day')
          return {
            note: episodes.some((e) => e.film) ? 'Gathering every moment of the film' : 'Gathering every moment of your day',
            output: episodes.map((e) => {
              const m = index.get(e.id);
              if (!m) return { id: e.id, time: `${e.start}–${e.end}`, title: e.title, whole_film: true, can_reflect_on: false };
              return {
                ...compactMoment(m),
                ...(e.description ? { summary: e.description } : {}),
                ...(e.film ? { film: e.film.title } : {}),
                ...(exclude.includes(e.id) ? { already_chosen: true } : {}),
                listed_by_them: match ? match.remembered.includes(e.id) : null,
                can_reflect_on: okIds.has(e.id),
                score: sel.get(e.id)?.score ?? null,
              };
            }),
          };
        if (name === 'get_patterns')
          return { note: episodes.some((e) => e.film) ? 'Remembering your earlier reflections' : 'Remembering your earlier days', output: patterns.map((p) => ({ id: p.id, statement: p.statement, exceptions: p.stats.counter.length })) };
        if (name === 'look_closer') {
          const m = index.get(String(input.episode_id));
          if (!m || !episodes.some((e) => e.id === m.id)) return { output: { error: 'Not one of the moments on offer.' }, is_error: true };
          return {
            note: `Looking closer at ${m.title.split(' · ')[0].toLowerCase()} at ${m.start}`,
            output: {
              patterns: patternsFor(m, patterns).map((p) => ({ id: p.id, statement: p.statement, this_moment: fitOf(m, p) })),
              earlier_similar: index.similar(m.id, { limit: 5 }).map((x) => ({ ...compactMoment(x.moment), shared: describeShared(x.shared) })),
            },
          };
        }
        return { output: { error: `Unknown tool ${name}` }, is_error: true };
      },
      finish: (input) => {
        const id = String(input.episode_id);
        if (!okIds.has(id)) return { error: 'That moment cannot be reflected on (too short, too long, or no body record). Choose one with can_reflect_on: true.' };
        const reason = String(input.reason ?? '').trim();
        if (!reason || BEFORE_SKETCH_FORBIDDEN.test(reason)) return { error: 'The reason must be short plain words: no numbers, and nothing about their body, heart, ratings or check-ins (they have not drawn the moment yet).' };
        return { value: { id, reason, why: String(input.why ?? ''), pattern_id: (input.pattern_id as string | null) ?? null } };
      },
    });
    const extra = { agent: 'classic' as const, ...(singleError ? { single_error: singleError } : {}) };
    if (!loop.result) return { ...byRule(loop.error, loop.steps, loop.model), ...extra };
    return { ...finish(loop.result.id, loop.result.reason, loop.result.why, loop.result.pattern_id, 'agent', loop.steps, loop.model), ...extra };
  } catch (e) {
    return { ...byRule(`pick agent call failed: ${(e as Error).message}`), agent: 'classic', ...(singleError ? { single_error: singleError } : {}) };
  }
}
