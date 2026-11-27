import { describe, expect, it } from 'vitest';
import { computeDiscrepancy } from '../src/core/discrepancy';
import { createDemoStore } from '../src/core/demoData';
import { ScriptedProvider } from '../src/core/llm/scripted';
import type { LLMProvider } from '../src/core/llm/types';
import { Orchestrator } from '../src/core/orchestrator';
import { computeFeatures, decideRoute, lexicalFlags, nextSwitchingMode, type RouteDecision } from '../src/core/policy';
import { agentSystemPrompt } from '../src/core/prompts';
import { detectCrisis } from '../src/core/safety';
import { scoreEpisodes } from '../src/core/selector';
import { createSession, missingSpecFields } from '../src/core/session';
import { summarizeSignals } from '../src/core/signals';
import { executeTool } from '../src/core/tools';
import { bannedIn, cardsAllowed, distressIn, heuristicCheck } from '../src/core/turnCheck';
import { loadPromptsFromDisk } from '../server/promptsNode';

const store = createDemoStore();
const prompts = loadPromptsFromDisk();
const scripted = new ScriptedProvider();
const FRI = 'P2026-2019-12-06';

function newOrch(episode: string, condition: 'routed' | 'switching' = 'routed', llm: LLMProvider = scripted) {
  const s = createSession({ pid: 'P2026', condition, date: '2019-12-06', entry_point: 'episode_tab', llm_provider: llm.kind });
  const o = new Orchestrator(s, { llm, store, prompts });
  o.pickEpisode(episode);
  return o;
}

describe('discrepancy chips', () => {
  it('reproduces the Memory Palace example (feeling +1, energy +2, positive −0.6, negative ±0)', () => {
    const d = computeDiscrepancy(
      { label: 'Low', feeling: 1, energy: 2, positive: 2.8, negative: 4.6 },
      { label: 'Stressed', feeling: 2, energy: 4, positive: 2.2, negative: 4.6 },
    )!;
    expect(d.summary).toBe('feeling +1, energy +2, positive −0.6, negative ±0');
    expect(d.chips.map((c) => c.text)).toEqual(['Remembered more positively', 'Remembered as more intense']);
  });
});

describe('selector', () => {
  it('ranks the three designed Friday cases on top, deterministically', () => {
    const eps = store.listEpisodes('P2026', '2019-12-06');
    const a = scoreEpisodes(store, eps).slice(0, 3).map((s) => s.id);
    const b = scoreEpisodes(store, eps).slice(0, 3).map((s) => s.id);
    expect(a).toEqual(b);
    expect(new Set(a)).toEqual(new Set([`${FRI}-e5`, `${FRI}-e6`, `${FRI}-e1`]));
  });
});

describe('router (§5.2)', () => {
  const ep5 = store.getEpisode(`${FRI}-e5`)!; // activated, remembered as calm
  const ep6 = store.getEpisode(`${FRI}-e6`)!; // okay, remembered as awful
  const sig = (ep: typeof ep5) => summarizeSignals(ep, store.getDaySignals('P2026', '2019-12-06'));

  it('routes a calm memory of an activated moment to emotion, by rule', async () => {
    const f = computeFeatures({ feeling: 4, energy: 2, positive: 4, negative: 1 }, ep5.checkin!, sig(ep5), null);
    const r = await decideRoute(scripted, prompts, f, { solo_what: '', solo_feeling: '', checkin: ep5.checkin!, signals: null });
    expect(r.agent).toBe('emotion');
    expect(r.decided_by).toBe('rule');
  });

  it('routes catastrophizing to reasoning, by rule', async () => {
    const flags = lexicalFlags("It was a total disaster, I'm clearly failing");
    const f = computeFeatures({ feeling: 2, energy: 3, positive: 2, negative: 3 }, ep6.checkin!, sig(ep6), flags);
    const r = await decideRoute(scripted, prompts, f, { solo_what: '', solo_feeling: '', checkin: ep6.checkin!, signals: null });
    expect(r.agent).toBe('reasoning');
    expect(r.signals.join(' ')).toMatch(/catastrophizing/);
  });

  it('sends ties to the tie-breaker and logs why', async () => {
    // more pleasant (valence) AND more intense (gap) at once
    const f = { solo_intensity: 0.9, checkin_intensity: 0.4, arousal: 0.5, evidence_intensity: 0.45, gap: 0.45, valence_gap: 2, text_flags: null };
    const r = await decideRoute(scripted, prompts, f, { solo_what: '', solo_feeling: '', checkin: null, signals: null });
    expect(r.decided_by).toBe('scripted');
    expect(r.signals.at(-1)).toMatch(/both directions/);
  });
});

describe('switching policy (condition B)', () => {
  const route: RouteDecision = { agent: 'emotion', reason: '', decided_by: 'rule', signals: ['x'] };
  it('starts from the route, switches on language, carries otherwise', () => {
    expect(nextSwitchingMode(null, route, null).mode).toBe('emotion');
    expect(nextSwitchingMode('emotion', route, lexicalFlags('It was the worst, a complete disaster')).mode).toBe('reasoning');
    expect(nextSwitchingMode('reasoning', route, lexicalFlags('whatever, it was fine')).mode).toBe('emotion');
    const carry = nextSwitchingMode('reasoning', route, lexicalFlags('We talked about the plan.'));
    expect(carry).toMatchObject({ mode: 'reasoning', decided_by: 'carry' });
  });
});

describe('tools', () => {
  it('only serves the session episode and session', () => {
    const o = newOrch(`${FRI}-e5`);
    expect(executeTool('get_checkin', { episode_id: `${FRI}-e1` }, store, o.session).is_error).toBe(true);
    expect(executeTool('get_solo_recall', { session_id: 'other' }, store, o.session).is_error).toBe(true);
    expect(executeTool('get_checkin', { episode_id: `${FRI}-e5` }, store, o.session).is_error).toBe(false);
    expect(executeTool('show_evidence_card', { type: 'checkin', episode_id: `${FRI}-e3` }, store, o.session).is_error).toBe(true);
  });
});

describe('orchestrator', () => {
  it('keeps evidence out of the record until solo recall, then routes', async () => {
    const o = newOrch(`${FRI}-e5`);
    expect(o.session.evidence).toBeNull();
    await o.submitSoloRecall({ what: 'It went great', feeling: 'relaxed', scales: { feeling: 4, energy: 2, positive: 4, negative: 1 } });
    expect(o.session.evidence?.checkin?.label).toBe('Tense');
    expect(o.session.route?.agent).toBe('emotion');
    expect(o.session.step).toBe('chat');
  });

  it('stops on crisis language in the solo recall without calling the agent', async () => {
    const o = newOrch(`${FRI}-e1`);
    const ok = await o.submitSoloRecall({ what: 'class', feeling: 'I want to die', scales: { feeling: 1, energy: 1, positive: 1, negative: 5 } });
    expect(ok).toBe(false);
    expect(o.session.step).toBe('crisis');
    expect(o.session.turns.filter((t) => t.role === 'agent')).toHaveLength(0);
  });

  it('keeps the API transcript append-only across turns and corrections', async () => {
    const o = newOrch(`${FRI}-e6`, 'switching');
    await o.submitSoloRecall({ what: 'A disaster', feeling: 'awful', scales: { feeling: 1, energy: 5, positive: 1, negative: 5 } });
    await o.agentTurn();
    const snap = JSON.stringify(o.session.api_transcript);
    await o.userMessage('I lost my place on a slide.');
    const last = o.session.turns.filter((t) => t.role === 'agent').at(-1)!;
    await o.userMessage('not what happened', { correctsTurn: last.index });
    const after = JSON.stringify(o.session.api_transcript);
    expect(after.startsWith(snap.slice(0, -1))).toBe(true);
    expect(o.session.turns[last.index].corrected_by_user).toBe(true);
    expect(missingSpecFields(o.session)).toEqual([]);
  });

  it('rolls back a failed turn so the transcript stays valid', async () => {
    let fail = false;
    const flaky: LLMProvider = { kind: 'scripted', complete: (r) => (fail && r.purpose === 'agent' ? Promise.reject(new Error('boom')) : scripted.complete(r)) };
    const o = newOrch(`${FRI}-e5`, 'routed', flaky);
    await o.submitSoloRecall({ what: 'fine', feeling: 'fine', scales: { feeling: 4, energy: 2, positive: 4, negative: 1 } });
    await o.agentTurn();
    const len = o.session.api_transcript.length;
    fail = true;
    await expect(o.userMessage('hm')).rejects.toThrow('boom');
    // user message stays; the failed turn's system + assistant messages are gone
    expect(o.session.api_transcript.length).toBe(len + 1);
    fail = false;
    expect(await o.agentTurn()).not.toBeNull();
  });
});

describe('prompts & safety', () => {
  it('fills every placeholder in the system prompt', () => {
    expect(agentSystemPrompt(prompts)).not.toMatch(/\{\{/);
  });
  it('flags crisis phrases but not ordinary stress', () => {
    expect(detectCrisis("I don't want to be alive anymore").flagged).toBe(true);
    expect(detectCrisis('thinking about hurting myself').flagged).toBe(false); // gerund: rely on agent tool too
    expect(detectCrisis('I wanted to kill myself after that').flagged).toBe(true);
    expect(detectCrisis('This deadline is killing me').flagged).toBe(false);
  });
});

describe('v0.4 turn rules', () => {
  const solo = { what: 'Project meeting with my advisor.', feeling: 'A bit nervous.', scales: { feeling: 4, energy: 2, positive: 3, negative: 2 } };

  it('plans validation only after distress, after two questions in a row, and a closing reply last', async () => {
    const o = newOrch(`${FRI}-e5`, 'routed');
    await o.submitSoloRecall(solo);
    await o.agentTurn();
    await o.userMessage("Honestly I feel like death and I'm gonna stammer");
    const afterDistress = o.session.turns.at(-1)!;
    expect(afterDistress.turn_plan).toBe('distress');
    expect(afterDistress.has_question).toBe(false);
    expect(afterDistress.evidence_cards).toHaveLength(0);
    expect(o.session.api_transcript.some((m) => m.role === 'system' && String(m.content).includes('Reply type: REFLECT_ONLY'))).toBe(true);
    while (o.turnsLeft > 0 && !o.session.chat_closed) await o.userMessage('It was in my shoulders.');
    const agents = o.session.turns.filter((t) => t.role === 'agent');
    expect(agents).toHaveLength(8);
    // never three questions in a row
    for (let i = 2; i < agents.length; i++) expect(agents[i - 2].has_question && agents[i - 1].has_question && agents[i].has_question).toBe(false);
    expect(agents.at(-1)!.turn_plan).toBe('closing');
    expect(agents.at(-1)!.has_question).toBe(false);
    expect(o.session.chat_closed).toBe(true);
    expect(agents.every((t) => t.validation_move)).toBe(true);
  });

  it('"Ready to remember it again" asks for the closing reply first, then moves on', async () => {
    const o = newOrch(`${FRI}-e5`, 'switching');
    await o.submitSoloRecall(solo);
    await o.agentTurn();
    await o.requestClose();
    const last = o.session.turns.at(-1)!;
    expect(o.session.turns.at(-2)!.ready_signal).toBe(true);
    expect(last.turn_plan).toBe('closing');
    expect(o.session.chat_closed).toBe(true);
    expect(o.session.step).toBe('chat');
    await o.requestClose();
    expect(o.session.step).toBe('rerecall');
  });

  it('limits evidence cards to two per session and none on reflection-only turns', async () => {
    const o = newOrch(`${FRI}-e5`, 'routed');
    await o.submitSoloRecall(solo);
    expect(cardsAllowed(o.session, 'distress').ok).toBe(false);
    o.session.turns.push({ index: 0, role: 'agent', text: 'x', tool_calls: [], correction: false, ts: '', evidence_cards: [
      { type: 'heart_rate', episode_id: 'e', source: 's', ts: '' }, { type: 'checkin', episode_id: 'e', source: 's', ts: '' }] });
    expect(cardsAllowed(o.session, 'open').ok).toBe(false);
    const r = executeTool('show_evidence_card', { type: 'heart_rate', episode_id: o.session.episode_id }, store, o.session, { cards: cardsAllowed(o.session, 'open') });
    expect(r.is_error).toBe(true);
  });

  it('flags jargon, grading, extra questions and missing validation', () => {
    expect(bannedIn('Your skin conductance shows activation.')).toHaveLength(1);
    expect(bannedIn('That sounds very specific.')[0]).toMatch(/grading/);
    expect(bannedIn('Your heart was racing for most of that meeting.')).toHaveLength(0);
    expect(heuristicCheck('What happened next?').starts_with_validation).toBe(false);
  });

  it('distress: keyword list and the language check both count', () => {
    expect(distressIn('I feel like death', null)).toBeTruthy();
    expect(distressIn('I was a bit nervous', null)).toBeNull();
    expect(distressIn('it was rough', { ...lexicalFlags('x'), strong_distress: true, quotes: ['rough'] })).toBe('rough');
    expect(detectCrisis('I feel like death').flagged).toBe(false);
  });
});
