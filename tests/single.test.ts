import { describe, expect, it } from 'vitest';
import { createDemoStore } from '../src/core/demoData';
import { ScriptedProvider } from '../src/core/llm/scripted';
import type { LLMProvider } from '../src/core/llm/types';
import { buildMemoryIndex } from '../src/core/memorySearch';
import { Orchestrator } from '../src/core/orchestrator';
import { rulePick } from '../src/core/pickAgent';
import { createSession } from '../src/core/session';
import type { PlanItem, SingleAgent } from '../src/core/singleAgent';
import { singleAgentFor } from '../src/core/singleAgent';
import { fillSketch, N_POINTS } from '../src/core/sketch';
import { loadPromptsFromDisk } from '../server/promptsNode';

const prompts = loadPromptsFromDisk();
const scripted = new ScriptedProvider();
/** A "live" model that answers like the scripted one: the single agent only runs with a live model. */
const live: LLMProvider = { kind: 'live', model: 'fake-live', complete: (r) => scripted.complete(r) };
const DATE = '2019-12-06';

const meta = { model: 'fake', seconds: 0.1, steps: [], tools_used: [], usage: { input_tokens: 1, output_tokens: 1 } };

function fakeAgent(over: Partial<SingleAgent> & { planned?: PlanItem[] } = {}) {
  const calls = { plan: 0, reply: 0, insight: 0, requests: [] as Array<Record<string, unknown>> };
  const agent: SingleAgent = {
    plan: async (req) => (calls.plan++, calls.requests.push(req), { ...meta, plan: over.planned ?? null }),
    reply: over.reply ?? (async (req, runTool) => {
      calls.reply++;
      calls.requests.push(req);
      runTool('show_evidence_card', { type: 'heart_rate', episode_id: req.episode_id as string });
      return { ...meta, steps: [{ tool: 'get_their_reaction', input: {}, note: '', output: { said: [] }, is_error: false, ts: 'x' }], text: 'What stands out to you about that moment?' };
    }),
    insight: over.insight ?? (async () => (calls.insight++, { ...meta, insight: { insight: 'Notices the build-up more than the peak.', their_words: 'it got easier', about: 'remembering' } })),
  };
  return { agent, calls };
}

function ranked(store = createDemoStore()) {
  const index = buildMemoryIndex(store, 'P2026');
  return rulePick(store, store.listEpisodes('P2026', DATE), index, null, []).map((r) => r.s.id);
}

describe('single agent (pilot): plan, replies, insight; the classic agents as fallback', () => {
  it('takes the plan\'s first usable moment, and carries the plan to the next pick without asking again', async () => {
    const store = createDemoStore();
    const ids = ranked(store);
    const { agent, calls } = fakeAgent({
      planned: [
        { episode_id: 'nope', reason: 'Not a moment.', why: '', pattern_id: null },
        { episode_id: ids[1], reason: 'This one might be worth a second look.', why: 'second by the rule', pattern_id: null },
        { episode_id: ids[2], reason: 'And this one, after.', why: '', pattern_id: null },
      ],
    });
    const s = createSession({ pid: 'P2026', date: DATE, entry_point: 'reflect_today', llm_provider: 'live', precedent_mode: 'none' });
    const o = new Orchestrator(s, { llm: live, store, prompts, single: agent });
    await o.submitFreeRecall(['meeting with my advisor'], 1000);
    expect(s.patterns?.by).toBe('code'); // no pattern agent with the single agent
    expect(s.pick).toMatchObject({ agent: 'single', episode_id: ids[1], plan_source: 'new', rule_pick: ids[0] });
    const req = calls.requests[0] as { candidates: Array<{ id: string; can_reflect_on: boolean; rule_rank: number | null }> };
    expect(req.candidates.find((c) => c.id === ids[0])).toMatchObject({ can_reflect_on: true, rule_rank: 1 });

    const next = createSession({ pid: 'P2026', date: DATE, entry_point: 'reflect_today', llm_provider: 'live', precedent_mode: 'none', run: { id: 'r', index: 2, exclude: [ids[1]] } } as never);
    const o2 = new Orchestrator(next, { llm: live, store, prompts, single: agent });
    await o2.pickNext(s);
    expect(next.pick).toMatchObject({ agent: 'single', episode_id: ids[2], plan_source: 'carried' });
    expect(calls.plan).toBe(1);
  });

  it('a plan whose reasons talk about the body is not used: the classic path picks, and says why', async () => {
    const store = createDemoStore();
    const ids = ranked(store);
    const { agent } = fakeAgent({ planned: [{ episode_id: ids[0], reason: 'Your heart rate was 120 here.', why: '', pattern_id: null }] });
    const s = createSession({ pid: 'P2026', date: DATE, entry_point: 'reflect_today', llm_provider: 'live', precedent_mode: 'none' });
    const o = new Orchestrator(s, { llm: live, store, prompts, single: agent });
    await o.submitFreeRecall([], 1000);
    expect(s.pick?.agent).toBe('classic');
    expect(s.pick?.single_error).toMatch(/nothing usable/);
  });

  it('replies through the single agent: its card requests run in the app, its own tools are logged; it falls back on failure', async () => {
    const store = createDemoStore();
    const ids = ranked(store);
    let fail = false;
    const base = fakeAgent();
    const { agent, calls } = fakeAgent({
      reply: async (req, runTool, onStep) => {
        if (fail) throw new Error('python went away');
        return base.agent.reply(req, runTool, onStep);
      },
    });
    const s = createSession({ pid: 'P2026', date: DATE, entry_point: 'episode_tab', llm_provider: 'live', precedent_mode: 'none' });
    const o = new Orchestrator(s, { llm: live, store, prompts, single: agent });
    o.pickEpisode(ids[0]);
    const ep = store.getEpisode(ids[0])!;
    o.submitSketch({ sketch: fillSketch(ep, new Array(N_POINTS).fill(0.3)), note: 'I was nervous before it started.', valence: 3, redraws: 0, time_ms: 1 });
    await o.submitTrust('between', 1);
    const t1 = await o.agentTurn();
    expect(t1).toMatchObject({ agent: 'single', text: 'What stands out to you about that moment?' });
    expect(t1!.tool_calls.map((c) => c.name)).toEqual(['show_evidence_card', 'get_their_reaction']);
    expect(t1!.evidence_cards[0].type).toBe('heart_rate');
    const req = base.calls.requests.at(-1) as { turn_note: string; sketch_note: string; app_tools: unknown[] };
    expect(req.turn_note).toMatch(/\S/);
    expect(req.sketch_note).toBe('I was nervous before it started.');
    expect(req.app_tools.length).toBeGreaterThan(5);
    expect(s.api_transcript.at(-1)).toMatchObject({ role: 'assistant' });

    fail = true;
    const t2 = await o.userMessage('It got easier once I was talking.');
    expect(t2).toMatchObject({ agent: 'classic', single_error: 'python went away' });
    expect(t2!.text).toMatch(/\S/);

    fail = false;
    o.finishChat();
    o.submitRevision({ sketch: fillSketch(ep, new Array(N_POINTS).fill(0.4)), trust: 'between', description: 'Nervous, then easier.', redraws: 0, time_ms: 1 });
    await o.measureAfter();
    expect(s.insight).toMatchObject({ insight: 'Notices the build-up more than the peak.' });
    expect(calls.insight).toBe(1);
  });

  it('a safety flag from the single agent stops the session', async () => {
    const store = createDemoStore();
    const ids = ranked(store);
    const { agent } = fakeAgent({
      reply: async (_req, runTool) => {
        const r = runTool('flag_safety_concern', { reason: 'They said they might hurt themselves.' });
        expect(r.stop).toBe('safety');
        return { ...meta, text: '', stopped: 'safety' };
      },
    });
    const s = createSession({ pid: 'P2026', date: DATE, entry_point: 'episode_tab', llm_provider: 'live', precedent_mode: 'none' });
    const o = new Orchestrator(s, { llm: live, store, prompts, single: agent });
    o.pickEpisode(ids[0]);
    o.submitSketch({ sketch: fillSketch(store.getEpisode(ids[0])!, new Array(N_POINTS).fill(0.3)), note: '', valence: 3, redraws: 0, time_ms: 1 });
    await o.submitTrust('between', 1);
    expect(await o.agentTurn()).toBeNull();
    expect(s.step).toBe('crisis');
  });

  it('is used on pilot days only, and not with ?agent=classic or a scripted model', async () => {
    expect(singleAgentFor('pilot', '')).toBeDefined();
    expect(singleAgentFor('pilot', '?agent=classic')).toBeUndefined();
    expect(singleAgentFor('dapper', '')).toBeUndefined();
    const store = createDemoStore();
    const { agent, calls } = fakeAgent({ planned: [] });
    const s = createSession({ pid: 'P2026', date: DATE, entry_point: 'reflect_today', llm_provider: 'scripted', precedent_mode: 'none' });
    await new Orchestrator(s, { llm: scripted, store, prompts, single: agent }).submitFreeRecall([], 1);
    expect(calls.plan).toBe(0);
    expect(s.pick?.by).toBe('rule');
  });
});
