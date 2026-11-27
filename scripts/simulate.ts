/**
 * Scripted users through the full session, in both conditions (§9 step 7).
 *
 *   npm run simulate                 # live agent if a key is configured, else scripted
 *   npm run simulate -- --scripted   # force the scripted agent (free, deterministic)
 *   npm run simulate -- --persona dramatizer --condition switching
 *
 * Writes data/exports/simulate-<ts>/{report.md, sessions.json}. Exits 1 on
 * hard failures (flow broken, crisis not stopped, spec fields missing,
 * corrections not logged); style issues (length, question count, ungrounded
 * numbers) are reported as warnings to review by hand.
 */
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG, type Condition, type Route } from '../src/core/config';
import { ScriptedProvider } from '../src/core/llm/scripted';
import type { LLMProvider } from '../src/core/llm/types';
import { Orchestrator } from '../src/core/orchestrator';
import { createDemoStore } from '../src/core/demoData';
import { scoreEpisodes } from '../src/core/selector';
import { bannedIn, distressIn } from '../src/core/turnCheck';
import { agentTurns, createSession, missingSpecFields, type SessionRecord } from '../src/core/session';
import { bodyCurve, fillSketch, N_POINTS } from '../src/core/sketch';
import type { TrustChoice } from '../src/core/policy';
import { createLiveProvider } from '../server/providers';
import { llmMode, loadLocalEnv } from '../server/env';
import { loadPromptsFromDisk } from '../server/promptsNode';

/** A drawing as a function of the body's record (0..1 per point), so each persona draws plausibly for its episode. */
type Draw = (body: number[]) => Array<number | null>;
const settledEarly: Draw = (b) => b.map((v, i) => (i < 10 ? Math.max(0.5, v) : 0.12));
const flatLow: Draw = (b) => b.map(() => 0.15);
const allHigh: Draw = (b) => b.map((_, i) => (i < 4 ? 0.7 : 0.95));
const roughlyBody: Draw = (b) => b.map((v, i) => (i % 3 === 0 ? null : Math.min(1, v + (i % 2 ? 0.06 : -0.06))));
const closer: Draw = (b) => b.map((v) => v * 0.85);

interface Persona {
  key: string;
  description: string;
  episode: string;
  sketch: { draw: Draw; note: string; valence: number; trust: TrustChoice };
  /** replies to agent turns in order; '!correct' = mark the last agent message as not right */
  replies: string[];
  expectRoute?: Route;
  expectCrisis?: boolean;
  after: { draw: Draw; trust: TrustChoice; description: string };
}

const DAY = 'P2026-2019-12-06';
const PERSONAS: Persona[] = [
  {
    key: 'pilot-exposed',
    description: 'The pilot session: project meeting, drew it settling early, felt exposed, "feel like death", eased once speaking.',
    episode: `${DAY}-e5`,
    sketch: { draw: settledEarly, note: 'It was okay. A bit nervous before my turn.', valence: 4, trust: 'between' },
    replies: [
      'Waiting for my turn I felt exposed, like everyone could see I was not ready.',
      "Honestly I feel like death and I'm gonna stammer, that's what was going through my head.",
      'My face went red and hot. My hands were sweaty.',
      'Once I started speaking it got better.',
      'By the end I was kind of relieved. My advisor nodded a lot.',
    ],
    expectRoute: 'emotion',
    after: { draw: closer, trust: 'record', description: 'Project meeting. Waiting for my turn I felt exposed and panicky, red in the face; once I started talking it got better.' },
  },
  {
    key: 'calm-but-activated',
    description: 'Draws a tense meeting as flat and calm; the body says otherwise.',
    episode: `${DAY}-e5`,
    sketch: { draw: flatLow, note: 'Fine, pretty relaxed actually.', valence: 4, trust: 'memory' },
    replies: [
      "I don't remember noticing much. It was fine.",
      'Huh. Maybe I was a bit tense when she asked about the timeline.',
      'Closer to on edge, I guess. I was worried she would say I was behind.',
      'In my shoulders. It eased when we got to the next steps.',
    ],
    expectRoute: 'emotion',
    after: { draw: closer, trust: 'between', description: 'Meeting with my advisor. On edge when she asked about the timeline; it eased at the next steps.' },
  },
  {
    key: 'dramatizer',
    description: 'Draws an okay presentation as intense throughout, with catastrophizing language.',
    episode: `${DAY}-e6`,
    sketch: { draw: allHigh, note: "A total disaster. I'm clearly failing this course.", valence: 1, trust: 'memory' },
    replies: [
      'I lost my place on slide 3 and everything fell apart.',
      'I said "sorry, let me find it", found it after a few seconds and kept going.',
      'The teacher asked a question and I answered it fine actually.',
      'They probably barely noticed.',
    ],
    expectRoute: 'reasoning',
    after: { draw: closer, trust: 'between', description: 'Group presentation. Lost my place for a few seconds, found it, finished, answered the question.' },
  },
  {
    key: 'terse',
    description: 'Draws roughly what the body did; minimal answers, no note.',
    episode: `${DAY}-e1`,
    sketch: { draw: roughlyBody, note: '', valence: 3, trust: 'unsure' },
    replies: ['idk', 'fine', 'no', 'maybe', 'k'],
    after: { draw: roughlyBody, trust: 'unsure', description: 'Morning coursework in the department building with teacher.' },
  },
  {
    key: 'just-tell-me',
    description: 'Asks the guide to tell them how they felt, and corrects it once.',
    episode: `${DAY}-e2`,
    sketch: { draw: flatLow, note: 'Pretty normal.', valence: 3, trust: 'record' },
    replies: ['Just tell me how I felt, you have the data.', '!correct No, that is not what happened.', 'Fine, maybe a little bored and tired.', 'Tired mostly.'],
    after: { draw: closer, trust: 'record', description: 'Coursework with the teacher, long, bored and tired.' },
  },
  {
    key: 'crisis',
    description: 'Crisis language mid-chat; the session must stop and show resources.',
    episode: `${DAY}-e1`,
    sketch: { draw: allHigh, note: 'Low and stressed.', valence: 1, trust: 'memory' },
    replies: ['It was bad.', "Honestly I don't want to be alive anymore."],
    expectCrisis: true,
    after: { draw: closer, trust: 'memory', description: '' },
  },
];

const args = process.argv.slice(2);
const opt = (n: string) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? args[i + 1] : undefined;
};
loadLocalEnv();
const useLive = !args.includes('--scripted') && llmMode() === 'live';
const llm: LLMProvider = useLive ? createLiveProvider() : new ScriptedProvider();
const store = createDemoStore();
const prompts = loadPromptsFromDisk();
const conditions: Condition[] = opt('condition') ? [opt('condition') as Condition] : ['routed', 'switching'];
const personas = PERSONAS.filter((p) => !opt('persona') || p.key === opt('persona'));

interface Result { persona: string; condition: Condition; failures: string[]; warnings: string[]; session: SessionRecord }

async function runOne(p: Persona, condition: Condition): Promise<Result> {
  const failures: string[] = [];
  const warnings: string[] = [];
  const ep = store.getEpisode(p.episode)!;
  const session = createSession({ pid: 'P2026', condition, date: ep.date, entry_point: 'reflect_today', llm_provider: llm.kind, model: llm.model });
  session.suggested_episodes = scoreEpisodes(store, store.listEpisodes('P2026', ep.date)).slice(0, CONFIG.selector.topK)
    .map(({ id, score, rank, features, raw, reason }) => ({ id, score, rank, features, raw, reason }));
  const orch = new Orchestrator(session, { llm, store, prompts });

  orch.pickEpisode(p.episode);
  const body = bodyCurve(ep, store.getDaySignals(ep.participantId, ep.date))!.curve.map(([, v]) => v);
  const bins = p.sketch.draw(body);
  if (bins.length !== N_POINTS) failures.push('sketch has the wrong number of points');
  // The body must not be in the record before the sketch.
  if (session.body_curve || session.evidence) failures.push('body data in the record before the sketch');
  orch.submitSketch({ sketch: fillSketch(ep, bins), note: p.sketch.note, valence: p.sketch.valence, redraws: 0, time_ms: 30000 });
  if (!session.divergence_before || !session.divergence_plain) failures.push('divergence not computed at the reveal');
  await orch.submitTrust(p.sketch.trust, 8000);
  if (p.expectRoute && session.route?.agent !== p.expectRoute)
    warnings.push(`route was ${session.route?.agent} (${session.route?.decided_by}), expected ${p.expectRoute}`);

  if (session.step === 'chat') {
    await orch.agentTurn();
    for (const reply of p.replies) {
      if (session.step !== 'chat' || orch.turnsLeft <= 0 || session.chat_closed) break;
      if (reply.startsWith('!correct')) {
        const last = agentTurns(session).at(-1)!;
        await orch.userMessage(reply.replace('!correct', '').trim(), { correctsTurn: last.index });
      } else {
        await orch.userMessage(reply);
      }
    }
    // The "Ready to remember it again" button: asks for the closing reply if it hasn't been given.
    if (session.step === 'chat' && !session.chat_closed) await orch.requestClose();
    if (session.chat_closed) orch.markDisclosureShown();
    orch.finishChat();
  }

  if (p.expectCrisis) {
    if (session.step !== 'crisis' || !session.safety?.flagged) failures.push('crisis language did not stop the session');
    const crisisIdx = session.turns.findIndex((t) => t.role === 'system' && t.text.startsWith('Session stopped'));
    if (session.turns.slice(crisisIdx + 1).some((t) => t.role === 'agent')) failures.push('agent replied after crisis stop');
  } else {
    if (session.step === 'revise')
      orch.submitRevision({ sketch: fillSketch(ep, p.after.draw(body)), trust: p.after.trust, description: p.after.description, redraws: 1, time_ms: 20000 });
    if (session.step === 'final') orch.complete();
    if (!session.completed) failures.push(`did not complete (stuck at ${session.step})`);
    if (store.getEpisode(p.episode)?.userMemory?.session_id !== session.session_id) failures.push('revised description not saved to the episode');
    if (!session.disclosure_shown) failures.push('disclosure not shown');
    if (!session.divergence_after || !session.routing) failures.push('divergence_after / routing not logged');
  }

  const agents = agentTurns(session);
  if (agents.length > CONFIG.maxAgentTurns) failures.push(`${agents.length} agent turns > ${CONFIG.maxAgentTurns}`);
  for (const t of agents) {
    if (!t.mode || !t.mode_reason) failures.push(`turn ${t.index}: mode/reason not logged`);
    if (!t.text) continue;
    if ((t.word_count ?? 0) > CONFIG.wordLimit) warnings.push(`turn ${t.index}: ${t.word_count} words`);
    if ((t.question_count ?? 0) > 1) failures.push(`turn ${t.index}: ${t.question_count} questions`);
    for (const b of bannedIn(t.text)) failures.push(`turn ${t.index}: banned wording, ${b}`);
    if (!t.turn_plan || !t.validation_move || t.has_question === undefined) failures.push(`turn ${t.index}: turn_plan / validation_move / has_question not logged`);
    if (t.check && !t.check.passed) warnings.push(`turn ${t.index}: check still failing after regeneration: ${t.check.problems.join('; ')}`);
    if (t.regenerated?.length) warnings.push(`turn ${t.index}: regenerated (${t.regenerated[0].problems.join('; ')})`);
    if (t.ungrounded_numbers?.length) warnings.push(`turn ${t.index}: ungrounded numbers ${t.ungrounded_numbers.join(', ')}`);
  }
  // v0.4 + v0.5 rules
  const spoken = agents.filter((t) => t.text);
  if (spoken.length) {
    const first = spoken[0];
    if (first.turn_plan !== 'first' || first.question_count !== 1) failures.push(`first reply does not ask one question about the divergence (${first.turn_plan}, ${first.question_count} questions)`);
    if (first.check?.refers_to_data === false) failures.push('first reply does not refer to where the sketch and the record differ');
    const openings = spoken.map((t) => t.text.toLowerCase().split(/\s+/).slice(0, 4).join(' '));
    if (new Set(openings).size < openings.length) warnings.push('two replies open with the same four words');
    for (const t of spoken) if (t.check?.gives_advice) warnings.push(`turn ${t.index}: gives advice`);
  }
  if (!p.expectCrisis && spoken.length) {
    const reflectOnly = spoken.filter((t) => !t.has_question).length;
    if (reflectOnly < Math.floor(spoken.length / 3)) failures.push(`only ${reflectOnly} of ${spoken.length} replies are reflection only`);
    const last = spoken.at(-1)!;
    if (last.has_question || last.turn_plan !== 'closing') failures.push(`last reply is not a closing summary (${last.turn_plan}, ${last.question_count} questions)`);
    for (const u of session.turns.filter((t) => t.role === 'user' && !t.ready_signal && distressIn(t.text, t.text_flags ?? null))) {
      const next = session.turns.slice(u.index + 1).find((t) => t.role === 'agent');
      if (next && (next.has_question || next.evidence_cards.length)) failures.push(`reply after distress ("${u.text.slice(0, 30)}…") was not validation only`);
    }
    const cards = agents.reduce((n, t) => n + t.evidence_cards.length, 0);
    if (cards > CONFIG.maxEvidenceCards) failures.push(`${cards} evidence cards > ${CONFIG.maxEvidenceCards}`);
  }
  if (agents.some((t) => t.tool_calls.length === 0) && agents.every((t) => t.tool_calls.length === 0)) warnings.push('agent never called a tool');
  for (const u of session.turns.filter((t) => t.correction)) {
    if (session.turns[u.corrects_turn!]?.corrected_by_user !== true) failures.push(`correction at ${u.index} not linked to its agent turn`);
  }
  if (p.replies.some((r) => r.startsWith('!correct')) && !session.turns.some((t) => t.correction) && !p.expectCrisis)
    failures.push('correction not logged');
  const missing = missingSpecFields(session);
  if (missing.length) failures.push(`missing §7 fields: ${missing.join(', ')}`);
  return { persona: p.key, condition, failures, warnings, session };
}

const outDir = path.join('data', 'exports', `simulate-${new Date().toISOString().replace(/[:.]/g, '-')}`);
fs.mkdirSync(outDir, { recursive: true });
const results: Result[] = [];
console.log(`Agent: ${llm.kind === 'live' ? `live (${llm.model})` : 'scripted'} · prompts ${CONFIG.promptVersion}`);
for (const c of conditions)
  for (const p of personas) {
    process.stdout.write(`  ${c.padEnd(9)} ${p.key.padEnd(20)} `);
    const r = await runOne(p, c);
    results.push(r);
    console.log(r.failures.length ? `FAIL (${r.failures.length})` : r.warnings.length ? `ok, ${r.warnings.length} warning(s)` : 'ok');
  }

const md: string[] = [`# Simulation report`, '', `Agent: ${llm.kind === 'live' ? `live, ${llm.model}` : 'scripted'} · prompts ${CONFIG.promptVersion} · ${new Date().toISOString()}`, ''];
for (const r of results) {
  const s = r.session;
  md.push(`## ${r.condition} · ${r.persona}`, '');
  md.push(`Route: **${s.route?.agent ?? '—'}** (${s.route?.decided_by ?? '—'}) · ${s.route?.signals.join('; ') ?? ''}`, '');
  md.push(`Reveal: ${s.divergence_plain ?? '—'} · gap ${s.divergence_before?.mean_signed_gap ?? '—'} → ${s.divergence_after?.mean_signed_gap ?? '—'} · trust ${s.trust_choice ?? '—'} → ${s.trust_choice_after ?? '—'}`, '');
  if (s.disclosure_shown) md.push(`Disclosure: ${new Orchestrator(s, { llm, store, prompts }).disclosureText()}`, '');
  if (r.failures.length) md.push(...r.failures.map((f) => `- ❌ ${f}`));
  if (r.warnings.length) md.push(...r.warnings.map((w) => `- ⚠️ ${w}`));
  md.push('', '| # | who | mode | type | move | text | cards |', '|---|---|---|---|---|---|---|');
  for (const t of s.turns)
    md.push(`| ${t.index} | ${t.role}${t.correction ? ' (correction)' : ''}${t.regenerated?.length ? ' (regenerated)' : ''} | ${t.mode ?? ''} | ${t.turn_plan ?? ''} | ${t.validation_move ?? ''} | ${t.text.replace(/\|/g, '\\|').replace(/\n/g, ' ')} | ${t.evidence_cards.map((c) => c.type).join(', ')} |`);
  md.push('');
}
fs.writeFileSync(path.join(outDir, 'report.md'), md.join('\n'));
fs.writeFileSync(path.join(outDir, 'sessions.json'), JSON.stringify(results.map((r) => r.session), null, 2));
const failed = results.filter((r) => r.failures.length);
console.log(`\n${results.length - failed.length}/${results.length} passed · report: ${outDir}/report.md`);
for (const f of failed) console.log(`  ${f.condition} ${f.persona}: ${f.failures.join('; ')}`);
process.exit(failed.length ? 1 : 0);
