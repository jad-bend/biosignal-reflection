import { describe, expect, it } from 'vitest';
import { createDemoStore } from '../src/core/demoData';
import { ScriptedProvider } from '../src/core/llm/scripted';
import { buildMemoryIndex, type MomentFacts } from '../src/core/memorySearch';
import { Orchestrator } from '../src/core/orchestrator';
import { findPatternsWithAgent } from '../src/core/patternAgent';
import { findPrecedent, fitOf, makePattern, minePatterns, patternStatement, testPattern } from '../src/core/patterns';
import { matchByWords } from '../src/core/recallMatch';
import { heuristicDetails } from '../src/core/recallMeasures';
import { createSession } from '../src/core/session';
import { fillSketch, N_POINTS } from '../src/core/sketch';
import { executeTool } from '../src/core/tools';
import { loadPromptsFromDisk } from '../server/promptsNode';

const prompts = loadPromptsFromDisk();
const scripted = new ScriptedProvider();

/** A moment with a given recall shift, for pattern tests. */
const mom = (id: string, date: string, people: string[], feelingShift: number | null, arousal: number | null = null): MomentFacts => ({
  id, date, start: '10:00', end: '11:00', title: 'Coursework · Department', activity: 'coursework', place: 'Department', people, category: 'work',
  time_of_day: 'morning',
  checkin: feelingShift === null ? null : { label: 'x', feeling: 3, energy: 3 },
  recall: feelingShift === null ? null : { label: 'y', feeling: 3 + feelingShift, energy: 3 },
  shift: feelingShift === null ? null : { feeling: feelingShift, energy: 0 },
  body: arousal === null ? null : { level: arousal > 0.3 ? 'activated' : 'calm', arousal, hr_high_z: null },
  own_words: null,
});

describe('patterns (tested in code)', () => {
  const ms = [
    mom('a', 'd1', ['Teacher'], -1), mom('b', 'd2', ['Teacher'], -2), mom('c', 'd3', ['Teacher'], -1), mom('d', 'd4', ['Teacher'], 1),
    mom('e', 'd1', ['Classmates'], 0), mom('f', 'd2', ['Classmates'], 1), mom('g', 'd3', ['Classmates'], 0),
  ];
  const teacher = { measure: 'recall_feeling' as const, context: { dim: 'person' as const, value: 'Teacher' } };

  it('counts support and keeps the exceptions', () => {
    const st = testPattern(teacher, ms);
    expect(st).toMatchObject({ n: 4, mean: -0.75, supporting: ['a', 'b', 'c'], counter: ['d'], holds: true });
    expect(st.mean_elsewhere).toBeCloseTo(0.33, 2);
    expect(patternStatement(teacher, st)).toBe('Time with teacher: by the end of the day you tend to remember it as less pleasant than you rated it in the moment (3 of 4 times).');
  });

  it('rejects patterns with too few moments or too many exceptions, and says why', () => {
    expect(testPattern(teacher, ms.slice(0, 2)).why_not).toMatch(/only 2 moments/);
    const mixed = [mom('a', 'd1', ['Teacher'], -1), mom('b', 'd2', ['Teacher'], -2), mom('c', 'd3', ['Teacher'], 1), mom('d', 'd4', ['Teacher'], 1), mom('e', 'd5', ['Teacher'], -2)];
    expect(testPattern(teacher, mixed).holds).toBe(false);
  });

  it('says whether a moment fits or breaks a pattern', () => {
    const p = makePattern(teacher, ms);
    expect(fitOf(mom('x', 'd5', ['Teacher'], -2), p)).toBe('fits');
    expect(fitOf(mom('x', 'd5', ['Teacher'], 2), p)).toBe('breaks');
    expect(fitOf(mom('x', 'd5', ['Classmates'], 2), p)).toBe('neither');
    expect(fitOf(mom('x', 'd5', ['Teacher'], null), p)).toBe('unknown');
  });
});

describe('memory search + patterns on demo data', () => {
  const store = createDemoStore();
  const index = buildMemoryIndex(store, 'P2026');
  const last = index.days.at(-1)!;

  it('indexes every moment across days with its contexts', () => {
    expect(index.days.length).toBeGreaterThan(1);
    expect(index.moments().length).toBeGreaterThan(10);
    expect(index.contexts().some((c) => c.dim === 'person')).toBe(true);
    expect(index.moments({ before: last }).every((m) => m.date < last)).toBe(true);
  });

  it('finds patterns only from earlier days, all passing the test', () => {
    const ps = minePatterns(index, { before: last });
    for (const p of ps) expect(p.stats.holds).toBe(true);
  });

  it('the scripted pattern agent falls back to the code patterns', async () => {
    const r = await findPatternsWithAgent({ llm: scripted, prompts, index, before: last });
    expect(r.by).toBe('code');
    expect(r.days_used.every((d) => d < last)).toBe(true);
  });

  it('a precedent shares context, comes from an earlier day, and is null in the none condition', () => {
    const target = index.moments({ days: [last] }).find((m) => index.similar(m.id).length > 0)!;
    expect(target).toBeDefined();
    const ps = minePatterns(index, { before: last });
    for (const mode of ['similar', 'contrasting'] as const) {
      const p = findPrecedent(index, target, ps, mode);
      if (p) {
        expect(p.moment.date < target.date).toBe(true);
        expect(p.shared.length).toBeGreaterThan(0);
      }
    }
    expect(findPrecedent(index, target, ps, 'none')).toBeNull();
  });
});

describe('free recall matching (word fallback)', () => {
  it('matches loose wording to recorded moments and lists what was missed', () => {
    const store = createDemoStore();
    const day = store.listEpisodes('P2026', '2019-12-06');
    const m = matchByWords(['lunch in the canteen', 'went skydiving'], day);
    expect(m.entries[1].episode_ids).toEqual([]);
    expect(m.unrecorded).toEqual([1]);
    expect(m.missed.length + m.remembered.length).toBe(day.length);
  });
});

describe('detail score (heuristic fallback)', () => {
  it('counts more internal detail in a richer description', () => {
    const thin = heuristicDetails('It was fine.');
    const rich = heuristicDetails('In the morning I sat in the department and presented; my heart was racing and I felt nervous, then relieved after she asked a question.');
    expect(rich.total_internal).toBeGreaterThan(thin.total_internal);
    expect(thin.total_internal).toBe(0);
  });
});

describe('orchestrator: Remember → agent pick → guide tools', () => {
  it('lists, picks, sets the earlier moment by condition, and gives the guide patterns and naming', async () => {
    const store = createDemoStore();
    const s = createSession({ pid: 'P2026', date: '2019-12-06', entry_point: 'reflect_today', llm_provider: 'scripted', precedent_mode: 'similar' });
    expect(s.step).toBe('recall');
    const o = new Orchestrator(s, { llm: scripted, store, prompts });
    const steps: string[] = [];
    await o.submitFreeRecall(['meeting with my advisor', 'lunch', ''], 5000, (who) => steps.push(who));
    expect(s.step).toBe('pick');
    expect(s.free_recall?.entries).toEqual(['meeting with my advisor', 'lunch']);
    expect(s.recall_match).not.toBeNull();
    expect(s.patterns?.by).toBe('code');
    expect(s.pick?.by).toBe('rule');
    expect(s.pick?.reason).not.toMatch(/\d|heart|rated/i);
    expect(s.pick?.rule_pick).toBe(s.pick?.episode_id);

    o.pickEpisode(s.pick!.episode_id);
    expect(s.user_override).toBe(false);
    expect(s.pattern_fit).not.toBeNull();
    if (s.precedent) expect(s.precedent.moment.date < s.date).toBe(true);

    const ep = store.getEpisode(s.episode_id!)!;
    const pats = executeTool('get_patterns', { episode_id: ep.id }, store, s).output as { patterns?: Array<{ pattern_id: string }> };
    const ctx = executeTool('get_moment_context', { episode_id: ep.id, at_time: ep.start }, store, s);
    expect(ctx.is_error).toBe(false);
    expect(executeTool('get_moment_context', { episode_id: ep.id, at_time: '03:00' }, store, s).is_error).toBe(true);
    expect((executeTool('get_egocentric_context', { episode_id: ep.id, at_time: null }, store, s).output as { available: boolean }).available).toBe(false);
    expect(executeTool('record_pattern_name', { pattern_id: 'nope', name: 'x' }, store, s).is_error).toBe(true);
    if (pats.patterns?.length) {
      executeTool('record_pattern_name', { pattern_id: pats.patterns[0].pattern_id, name: 'the Friday dip' }, store, s);
      expect(s.pattern_names[0]).toMatchObject({ pattern_id: pats.patterns[0].pattern_id, name: 'the Friday dip' });
    }

    // the rest of the flow still runs and measures the blurb and the rewrite
    o.submitSketch({ sketch: fillSketch(ep, new Array(N_POINTS).fill(0.2)), note: 'We met in the department and I felt nervous before presenting.', valence: 2, redraws: 0, time_ms: 1 });
    await o.submitTrust('between', 1);
    expect(s.details_before?.total_internal).toBeGreaterThan(0);
    expect(s.claims_before?.by).toBe('none'); // no model in scripted mode
    await o.agentTurn();
    while (!s.chat_closed) await o.userMessage('I was nervous at first, then it got easier.');
    o.finishChat();
    o.submitRevision({ sketch: fillSketch(ep, new Array(N_POINTS).fill(0.5)), trust: 'between', description: 'Nervous before presenting in the department, then relieved when she asked a question.', redraws: 1, time_ms: 1 });
    await o.measureAfter();
    expect(s.details_after!.total_internal).toBeGreaterThan(0);
    o.complete();
    expect(s.completed).toBe(true);
  });

  it('runs with no list, no blurb and an emptied rewrite (inputs are free), keeping their earlier words', async () => {
    const store = createDemoStore();
    const s = createSession({ pid: 'P2026', date: '2019-12-06', entry_point: 'reflect_today', llm_provider: 'scripted', precedent_mode: 'none' });
    const o = new Orchestrator(s, { llm: scripted, store, prompts });
    await o.submitFreeRecall([], 100);
    expect(s.step).toBe('pick');
    expect(s.recall_match?.remembered).toEqual([]);
    o.pickEpisode(s.pick!.episode_id);
    const ep = store.getEpisode(s.episode_id!)!;
    expect(o.submitSketch({ sketch: fillSketch(ep, new Array(N_POINTS).fill(0.3)), note: '', valence: 3, redraws: 0, time_ms: 1 })).toBe(true);
    await o.submitTrust('unsure', 1);
    expect(s.details_before?.total_internal).toBe(0);
    await o.agentTurn();
    o.finishChat();
    o.submitRevision({ sketch: fillSketch(ep, new Array(N_POINTS).fill(0.3)), trust: 'unsure', description: '', redraws: 0, time_ms: 1 });
    await o.measureAfter();
    o.complete();
    expect(s.completed).toBe(true);
    expect(store.getEpisode(ep.id)!.userMemory!.description).toBe('');
  });

  it('opening from an episode skips Remember and still gets patterns (code) and the condition', () => {
    const store = createDemoStore();
    const s = createSession({ pid: 'P2026', date: '2019-12-06', entry_point: 'episode_tab', llm_provider: 'scripted', precedent_mode: 'none' });
    expect(s.step).toBe('pick');
    const o = new Orchestrator(s, { llm: scripted, store, prompts });
    o.pickEpisode(store.listEpisodes('P2026', '2019-12-06')[0].id);
    expect(s.patterns?.by).toBe('code');
    expect(s.precedent).toBeNull();
  });
});
