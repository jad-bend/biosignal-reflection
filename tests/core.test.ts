import { describe, expect, it } from 'vitest';
import { CONFIG } from '../src/core/config';
import { computeDiscrepancy } from '../src/core/discrepancy';
import { createDemoStore } from '../src/core/demoData';
import { ScriptedProvider } from '../src/core/llm/scripted';
import type { LLMProvider } from '../src/core/llm/types';
import { Orchestrator } from '../src/core/orchestrator';
import { computeFeatures, lexicalFlags, type TrustChoice } from '../src/core/policy';
import { agentSystemPrompt } from '../src/core/prompts';
import { detectCrisis } from '../src/core/safety';
import { scoreEpisodes } from '../src/core/selector';
import { createSession, missingSpecFields, pendingRating } from '../src/core/session';
import { executeTool } from '../src/core/tools';
import { bannedIn, cardsAllowed, distressIn, heuristicCheck, opening } from '../src/core/turnCheck';
import { bodyCurve, coverage, describeDivergence, divergence, fillSketch, N_POINTS, textDiff } from '../src/core/sketch';
import { loadPromptsFromDisk } from '../server/promptsNode';

const store = createDemoStore();
const prompts = loadPromptsFromDisk();
const scripted = new ScriptedProvider();
const FRI = 'P2026-2019-12-06';

function newOrch(episode: string, llm: LLMProvider = scripted) {
  const s = createSession({ pid: 'P2026', date: '2019-12-06', entry_point: 'episode_tab', llm_provider: llm.kind });
  const o = new Orchestrator(s, { llm, store, prompts });
  o.pickEpisode(episode);
  return o;
}

const flat = (v: number) => new Array<number | null>(N_POINTS).fill(v);
/** Drawn high for the first sixth, then calm: the "settled early" sketch. */
const early = () => Array.from({ length: N_POINTS }, (_, i) => (i < 10 ? 0.6 : 0.1));

/** Sketch → reveal → trust, ready to chat. */
async function toChat(o: Orchestrator, bins: Array<number | null> = early(), note = '', trust: TrustChoice = 'between', valence = 4) {
  const ep = store.getEpisode(o.session.episode_id!)!;
  o.submitSketch({ sketch: fillSketch(ep, bins), note, valence, redraws: 0, time_ms: 1000 });
  await o.submitTrust(trust, 500);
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

describe('sketch vs body', () => {
  const eps = store.listEpisodes('P2026', '2019-12-06').slice(0, 6);

  it('builds a 0..1 body curve of 60 points for every episode, with "your usual" inside', () => {
    for (const ep of eps) {
      const b = bodyCurve(ep, store.getDaySignals('P2026', '2019-12-06'))!;
      expect(b.curve).toHaveLength(N_POINTS);
      expect(b.curve[0][0]).toBe(0);
      expect(b.curve.at(-1)![0]).toBe((Number(ep.end.slice(0, 2)) * 60 + Number(ep.end.slice(3)) - Number(ep.start.slice(0, 2)) * 60 - Number(ep.start.slice(3))) * 60);
      expect(b.curve.every(([, v]) => v >= 0 && v <= 1)).toBe(true);
      expect(b.usual).toBeGreaterThanOrEqual(0);
      expect(b.usual).toBeLessThan(1);
    }
  });

  it('fills gaps in a drawing and measures coverage', () => {
    const ep = eps[0];
    const bins = flat(0.5);
    for (let i = 20; i < 30; i++) bins[i] = null;
    expect(coverage(bins)).toBeCloseTo(50 / 60);
    const c = fillSketch(ep, bins);
    expect(c.every(([, v]) => v === 0.5)).toBe(true);
  });

  it('computes every divergence field and finds the largest stretch', () => {
    const ep = store.getEpisode(`${FRI}-e5`)!;
    const body = bodyCurve(ep, store.getDaySignals('P2026', '2019-12-06'))!;
    const d = divergence(fillSketch(ep, early()), body.curve);
    expect(d.mean_signed_gap).toBeLessThan(-0.2); // drawn calmer: minimized
    expect(d.mean_abs_gap).toBeGreaterThan(0.2);
    expect(d.end_gap).toBeLessThan(0);
    expect(d.largest_divergence.sign).toBe('below');
    expect(d.largest_divergence.end_sec).toBeGreaterThan(d.largest_divergence.start_sec);
    const same = divergence(body.curve, body.curve);
    expect(same).toMatchObject({ mean_signed_gap: 0, mean_abs_gap: 0, peak_time_error_sec: 0 });
  });

  it('describes the largest divergence in plain words on 5 episodes, no jargon', () => {
    for (const ep of eps.slice(0, 5))
      for (const bins of [early(), flat(0.9), flat(0.05)]) {
        const body = bodyCurve(ep, store.getDaySignals('P2026', '2019-12-06'))!;
        const sk = fillSketch(ep, bins);
        const text = describeDivergence(ep, divergence(sk, body.curve), sk, body.curve, body.usual);
        expect(text).toMatch(/^(You drew|Your line)/);
        expect(bannedIn(text)).toEqual([]);
        expect(text).not.toMatch(/arousal|activation|physiolog|\b1 minutes/i);
      }
  });

  it('diffs the description word by word', () => {
    expect(textDiff('A meeting with my advisor.', 'A tense meeting with my advisor, then relief.')).toEqual({ added: 'tense … advisor, then relief.', removed: 'advisor.' });
  });
});

describe('reveal features (v0.6: logged, no routing)', () => {
  const ep5 = store.getEpisode(`${FRI}-e5`)!;
  const body = bodyCurve(ep5, store.getDaySignals('P2026', '2019-12-06'))!;
  it('records the sketch gap, the feeling vs the check-in, the trust choice and the note flags', () => {
    const f = computeFeatures(divergence(fillSketch(ep5, early()), body.curve), 4, ep5.checkin!, 'unsure', lexicalFlags('a total disaster'));
    expect(f.mean_signed_gap).toBeLessThan(0); // drawn calmer than the body
    expect(f.valence_gap).toBe(4 - ep5.checkin!.feeling);
    expect(f.trust_choice).toBe('unsure');
    expect(f.text_flags?.catastrophizing).toBe(true);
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

describe('orchestrator (flow v3)', () => {
  it('keeps the body out of the record until the sketch is in, then reveals and opens the chat', async () => {
    const o = newOrch(`${FRI}-e5`);
    expect(o.session.step).toBe('sketch');
    expect(o.session.evidence).toBeNull();
    expect(o.session.body_curve).toBeNull();
    const ep = store.getEpisode(o.session.episode_id!)!;
    o.submitSketch({ sketch: fillSketch(ep, early()), note: 'it went fine', valence: 4, redraws: 1, time_ms: 9000 });
    expect(o.session.step).toBe('reveal');
    expect(o.session.body_curve).toHaveLength(N_POINTS);
    expect(o.session.divergence_plain).toMatch(/^You drew/);
    expect(o.session.description_before).toBe('it went fine');
    await o.submitTrust('record', 4000);
    expect(o.session.reveal_features).toMatchObject({ trust_choice: 'record', valence_before: 4 });
    expect(o.session.reveal_features!.mean_signed_gap).toBeLessThan(0);
    expect(o.session.step).toBe('chat');
    expect(o.session.interaction).toMatchObject({ sketch_redraws: 1, time_on_sketch_ms: 9000, time_on_reveal_ms: 4000 });
  });

  it('stops on crisis language in the sketch note without calling the agent', () => {
    const o = newOrch(`${FRI}-e1`);
    const ep = store.getEpisode(o.session.episode_id!)!;
    expect(o.submitSketch({ sketch: fillSketch(ep, flat(0.5)), note: 'I want to die', valence: 1, redraws: 0, time_ms: 1 })).toBe(false);
    expect(o.session.step).toBe('crisis');
    expect(o.session.body_curve).toBeNull();
  });

  it('first reply points at the largest divergence and asks about it', async () => {
    const o = await toChat(newOrch(`${FRI}-e5`));
    const t = (await o.agentTurn())!;
    expect(t.turn_plan).toBe('first');
    expect(t.question_count).toBe(1);
    expect(t.text).toContain(o.session.divergence_plain!);
    expect(t.check?.passed).toBe(true);
  });

  it('keeps the API transcript append-only across turns and corrections', async () => {
    const o = await toChat(newOrch(`${FRI}-e6`), flat(1), 'A disaster');
    await o.agentTurn();
    const snap = JSON.stringify(o.session.api_transcript);
    await o.userMessage('I lost my place on a slide.');
    const last = o.session.turns.filter((t) => t.role === 'agent').at(-1)!;
    await o.userMessage('not what happened', { correctsTurn: last.index });
    const after = JSON.stringify(o.session.api_transcript);
    expect(after.startsWith(snap.slice(0, -1))).toBe(true);
    expect(o.session.turns[last.index].corrected_by_user).toBe(true);
  });

  it('rolls back a failed turn so the transcript stays valid', async () => {
    let fail = false;
    const flaky: LLMProvider = { kind: 'scripted', complete: (r) => (fail && r.purpose === 'agent' ? Promise.reject(new Error('boom')) : scripted.complete(r)) };
    const o = await toChat(newOrch(`${FRI}-e5`, flaky));
    await o.agentTurn();
    const len = o.session.api_transcript.length;
    fail = true;
    await expect(o.userMessage('hm')).rejects.toThrow('boom');
    expect(o.session.api_transcript.length).toBe(len + 1);
    fail = false;
    expect(await o.agentTurn()).not.toBeNull();
  });

  it('runs the whole flow and saves the revised sketch and description to the episode', async () => {
    const local = createDemoStore();
    const s = createSession({ pid: 'P2026', date: '2019-12-06', entry_point: 'episode_tab', llm_provider: 'scripted' });
    const o = new Orchestrator(s, { llm: scripted, store: local, prompts });
    o.pickEpisode(`${FRI}-e5`);
    const ep = local.getEpisode(`${FRI}-e5`)!;
    o.submitSketch({ sketch: fillSketch(ep, early()), note: '', valence: 4, redraws: 0, time_ms: 1 });
    await o.submitTrust('memory', 1);
    expect(pendingRating(s)).toBe('reveal');
    o.rateRecall('reveal', 3, 4, 900);
    expect(pendingRating(s)).toBeNull();
    await o.agentTurn();
    while (!s.chat_closed) await o.userMessage('The waiting was the worst part.');
    expect(s.turns.filter((t) => t.role === 'agent')).toHaveLength(CONFIG.maxAgentTurns);
    o.finishChat();
    expect(s.step).toBe('revise');
    expect(pendingRating(s)).toBe('chat');
    o.rateRecall('chat', 6, 5, 700);
    expect(s.description_before).toBe(ep.description); // no note → the generated text
    const after = fillSketch(ep, s.body_curve!.map(([, v]) => v));
    o.submitRevision({ sketch: after, trust: 'between', description: 'Tense while waiting, then relieved.', redraws: 2, time_ms: 1 });
    expect(s.step).toBe('final');
    expect(pendingRating(s)).toBe('revise');
    o.rateRecall('revise', 5, 5, 600);
    expect(pendingRating(s)).toBeNull();
    expect(s.recall_ratings?.chat).toMatchObject({ accurate: 6, granular: 5, time_ms: 700 });
    expect(s.divergence_after!.mean_abs_gap).toBeLessThan(s.divergence_before!.mean_abs_gap);
    expect(s.description_diff?.added).toContain('relieved');
    o.complete();
    expect(s.completed).toBe(true);
    const saved = local.getEpisode(`${FRI}-e5`)!;
    expect(saved.userMemory?.description).toBe('Tense while waiting, then relieved.');
    expect(saved.userMemory?.sketch).toEqual(after);
    expect(saved.description).toBe(ep.description); // generated text kept
    expect(missingSpecFields(s)).toEqual([]);
    const fields = JSON.parse(JSON.stringify(s));
    for (const k of ['sketch_before', 'sketch_after', 'body_curve', 'divergence_before', 'divergence_after', 'reveal_features']) expect(fields[k]).not.toBeNull();
    for (const k of ['condition', 'route', 'routing', 'disclosure_shown']) expect(k in fields).toBe(false);
    // One guide: no mode on any turn, and the system prompt has no mode sections.
    expect(s.turns.some((t) => 'mode' in t)).toBe(false);
    expect(s.api_transcript.some((m) => typeof m.content === 'string' && /mode/i.test(m.content))).toBe(false);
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

describe('turn rules (v0.4 + v0.5)', () => {
  it('v0.8: acknowledges distress without a question, probes feelings on most replies, one question each, closing last', async () => {
    const o = await toChat(newOrch(`${FRI}-e5`));
    await o.agentTurn();
    await o.userMessage("Honestly I feel like death and I'm gonna stammer");
    const afterDistress = o.session.turns.at(-1)!;
    expect(afterDistress.turn_plan).toBe('distress');
    expect(afterDistress.has_question).toBe(false);
    expect(afterDistress.evidence_cards).toHaveLength(0);
    expect(o.session.api_transcript.some((m) => m.role === 'system' && String(m.content).includes('Reply type: DISTRESS'))).toBe(true);
    const says = ['The waiting before my name was called, my hands were shaking.', 'Mostly sad, I think.', 'When she looked away from me.', 'It was in my shoulders, a heavy kind of dread.'];
    for (let i = 0; o.turnsLeft > 0 && !o.session.chat_closed; i++) await o.userMessage(says[i % says.length]);
    const agents = o.session.turns.filter((t) => t.role === 'agent');
    expect(agents).toHaveLength(CONFIG.maxAgentTurns);
    expect(agents.at(-1)!.turn_plan).toBe('closing');
    expect(agents.at(-1)!.has_question).toBe(false);
    for (const t of agents) if (t.turn_plan !== 'closing' && t.turn_plan !== 'distress') expect(t.question_count).toBe(1);
    const plans = agents.map((t) => t.turn_plan!);
    for (let i = 2; i < plans.length; i++) expect(plans[i] === plans[i - 1] && plans[i] === plans[i - 2]).toBe(false); // never three of a kind in a row
    const middle = plans.slice(2, -1);
    expect(middle.filter((p) => p === 'feeling' || p === 'refine').length).toBeGreaterThanOrEqual(middle.length / 2);
    const refines = agents.filter((t) => t.refine);
    expect(refines.length).toBeGreaterThan(0);
    expect(new Set(refines.map((t) => `${t.refine!.word}:${t.refine!.angle}`)).size).toBe(refines.length); // never the same angle on a word twice
    for (const t of agents) expect(bannedIn(t.text).filter((b) => b.startsWith('counselling'))).toEqual([]);
    const first6 = agents.slice(0, 6);
    expect(new Set(first6.map((t) => opening(t.text))).size).toBe(first6.length); // never the same opening twice
    expect(o.session.chat_closed).toBe(true);
  });

  it('"Ready to remember it again" asks for the closing reply first, then moves on', async () => {
    const o = await toChat(newOrch(`${FRI}-e5`));
    await o.agentTurn();
    await o.requestClose();
    const last = o.session.turns.at(-1)!;
    expect(o.session.turns.at(-2)!.ready_signal).toBe(true);
    expect(last.turn_plan).toBe('closing');
    expect(o.session.chat_closed).toBe(true);
    await o.requestClose();
    expect(o.session.step).toBe('revise');
  });

  it('limits evidence cards per session (CONFIG.maxEvidenceCards) and none on distress or closing replies', async () => {
    const o = await toChat(newOrch(`${FRI}-e5`));
    expect(cardsAllowed(o.session, 'distress').ok).toBe(false);
    expect(cardsAllowed(o.session, 'first').ok).toBe(true);
    o.session.turns.push({ index: 0, role: 'agent', text: 'x', tool_calls: [], correction: false, ts: '', evidence_cards: Array.from({ length: CONFIG.maxEvidenceCards }, () => ({ type: 'heart_rate' as const, episode_id: 'e', source: 's', ts: '' })) });
    expect(cardsAllowed(o.session, 'detail').ok).toBe(false);
    const r = executeTool('show_evidence_card', { type: 'heart_rate', episode_id: o.session.episode_id }, store, o.session, { cards: cardsAllowed(o.session, 'detail') });
    expect(r.is_error).toBe(true);
  });

  it('flags jargon, grading, counselling phrasing and advice', () => {
    expect(bannedIn('Your skin conductance shows activation.')).toHaveLength(1);
    expect(bannedIn('That sounds very specific.')[0]).toMatch(/grading/);
    expect(bannedIn('Your heart was racing for most of that meeting.')).toHaveLength(0);
    expect(heuristicCheck('What happened next?').move).toBe('detail');
    expect(heuristicCheck('Was it closer to dread or to tense waiting?').move).toBe('refine');
    expect(heuristicCheck('It sounds like that was hard. What were you feeling?').counselling).toBe(true);
    expect(bannedIn('That must have been hard.')[0]).toMatch(/counselling/);
    expect(bannedIn('How did that make you feel?')[0]).toMatch(/counselling/);
    expect(bannedIn('Right, the door scene. What were you feeling when it opened?')).toHaveLength(0);
    expect(heuristicCheck('That makes sense. Next time you could try to breathe first.').gives_advice).toBe(true);
    expect(opening('It sounds like the wait was hard.')).toBe(opening('It sounds like, the meeting...'));
  });

  it('distress: keyword list and the language check both count', () => {
    expect(distressIn('I feel like death', null)).toBeTruthy();
    expect(distressIn('I was a bit nervous', null)).toBeNull();
    expect(distressIn('it was rough', { ...lexicalFlags('x'), strong_distress: true, quotes: ['rough'] })).toBe('rough');
    expect(detectCrisis('I feel like death').flagged).toBe(false);
  });
});

describe('pick reasons (flow v3)', () => {
  it('tease without technical terms and differ across the suggestions', () => {
    for (const d of ['2019-12-02', '2019-12-03', '2019-12-04', '2019-12-05', '2019-12-06']) {
      const top = scoreEpisodes(store, store.listEpisodes('P2026', d)).slice(0, 3).map((s) => s.reason);
      expect(new Set(top).size).toBe(3);
      for (const r of top) expect(r).not.toMatch(/signals|arousal|activat|stood out$/i);
    }
  });
});
