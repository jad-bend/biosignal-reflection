/**
 * A recorded person reflects on their day in the app: a model plays the wearer (e.g. EgoLife's
 * Jake), with only their own day as memory, and goes through the whole flow with the live guide:
 * pick a suggested moment → sketch how intense it felt → see the body's record → talk → redraw → save.
 *
 *   npx tsx scripts/simulate-egolife.ts                          # EgoLife A1_JAKE, first day
 *   npx tsx scripts/simulate-egolife.ts --ds egolife --pid A1_JAKE --date 2025-03-03 --condition switching
 *
 * Needs a live key (OPENAI_API_KEY or ANTHROPIC_API_KEY; environment or .env.local). The wearer and the
 * guide use the same configured model, with separate instructions. The wearer never sees body data
 * before sketching, as in the app.
 *
 * Writes data/exports/egolife-sim-<ts>/{report.md, session.json, curves.svg}, and saves the revised
 * description and sketch to the person's memories, so the app shows them under "In your words".
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Condition } from '../src/core/config';
import { textOf, type LLMProvider } from '../src/core/llm/types';
import { Orchestrator } from '../src/core/orchestrator';
import { createPalaceStore } from '../src/core/palace';
import { durationPhrase, peoplePhrase } from '../src/core/phrases';
import type { TrustChoice } from '../src/core/policy';
import { suggestEpisodes } from '../src/core/selector';
import { createSession } from '../src/core/session';
import { fillSketch, N_POINTS, type Curve } from '../src/core/sketch';
import type { Episode, UserMemory } from '../src/core/types';
import { durationMinutes } from '../src/core/types';
import { llmMode, loadLocalEnv } from '../server/env';
import { loadParticipant, palaceConfig } from '../server/palace';
import { createLiveProvider } from '../server/providers';
import { loadPromptsFromDisk } from '../server/promptsNode';

const args = process.argv.slice(2);
const opt = (n: string) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : undefined);
const ds = opt('ds') ?? 'egolife';
const pid = opt('pid') ?? 'A1_JAKE';
const condition = (opt('condition') ?? 'routed') as Condition;

loadLocalEnv();
if (llmMode() !== 'live') {
  console.error('A live key is needed (OPENAI_API_KEY or ANTHROPIC_API_KEY in the environment or .env.local).');
  process.exit(1);
}

const bundle = loadParticipant(pid, ds);
if (!bundle) throw new Error(`No participant ${pid} in dataset ${ds}`);
const date = opt('date') ?? bundle.days[0].date;
const name = pid.includes('_') ? pid.split('_')[1][0] + pid.split('_')[1].slice(1).toLowerCase() : pid;

// Saved memories go where the app reads them (server/palace.ts).
const memFile = path.join(palaceConfig(ds).memories, `${pid}.json`);
const store = createPalaceStore(bundle, (episodeId: string, memory: UserMemory) => {
  fs.mkdirSync(path.dirname(memFile), { recursive: true });
  const all = fs.existsSync(memFile) ? JSON.parse(fs.readFileSync(memFile, 'utf8')) : {};
  all[episodeId] = memory;
  fs.writeFileSync(memFile, JSON.stringify(all, null, 2));
});
const guide: LLMProvider & { model: string } = createLiveProvider();
const wearerModel: LLMProvider & { model: string } = createLiveProvider();
const prompts = loadPromptsFromDisk();
const usage = { guide_calls: 0, wearer_calls: 0, wearer_in: 0, wearer_out: 0 };

const episodes = store.listEpisodes(pid, date);
const suggestions = suggestEpisodes(store, episodes);
if (!suggestions.length) throw new Error(`No moment on ${date} can be reflected on (needs a body record, 15–120 min)`);

// ---------------- the wearer ----------------
const meta = (e: Episode) =>
  [`${e.start}–${e.end}`, durationPhrase(durationMinutes(e)), e.people.length ? `with ${peoplePhrase(e.people)}` : ''].filter(Boolean).join(' · ');
const dayNotes = episodes.map((e) => `- ${e.start}–${e.end} ${e.title}: ${e.description}`).join('\n');

const WEARER = `You are ${name}, one of six friends sharing a house for a week while wearing camera glasses for a study. It is the evening of this day, and you are using a reflection app to look back on one moment.

What you remember of your day (your own memory, not app data):
${dayNotes}

Stay in character: first person, natural and brief (chat replies 1 to 3 sentences), honest, sometimes unsure. Small feelings, thoughts and impressions are yours to imagine plausibly from what happened; don't invent events that contradict your memory. You have not seen any body or sensor data unless the app shows it to you.`;

async function ask<T>(prompt: string, schema: Record<string, unknown>): Promise<T> {
  const res = await wearerModel.complete({ purpose: 'classify', system: WEARER, messages: [{ role: 'user', content: prompt }], outputSchema: schema });
  usage.wearer_calls++;
  usage.wearer_in += res.usage?.input_tokens ?? 0;
  usage.wearer_out += res.usage?.output_tokens ?? 0;
  return JSON.parse(textOf(res.content)) as T;
}

const POINTS = {
  type: 'array',
  description: 'Your line, left to right: 5 to 10 points; at = 0 (start) .. 1 (end), intensity = 0 (calm) .. 1 (very intense)',
  items: { type: 'object', additionalProperties: false, required: ['at', 'intensity'], properties: { at: { type: 'number' }, intensity: { type: 'number' } } },
};
type Pt = { at: number; intensity: number };
/** Anchor points → the app's 60 bins (linear between points, flat at the ends). */
function binsFrom(points: Pt[]): number[] {
  const p = [...points].map((x) => ({ at: Math.min(1, Math.max(0, x.at)), v: Math.min(1, Math.max(0, x.intensity)) })).sort((a, b) => a.at - b.at);
  return Array.from({ length: N_POINTS }, (_, i) => {
    const t = i / (N_POINTS - 1);
    const hi = p.findIndex((x) => x.at >= t);
    if (hi <= 0) return hi === 0 ? p[0].v : p[p.length - 1].v;
    const lo = p[hi - 1];
    return lo.v + ((p[hi].v - lo.v) * (t - lo.at)) / (p[hi].at - lo.at || 1);
  });
}
const coarse = (c: Curve) => [0, 6, 12, 18, 24, 30, 36, 42, 48, 54, 59].map((i) => c[i][1].toFixed(2)).join(', ');
const transcriptOf = (e: Episode, n = 90) =>
  (e.transcript ?? []).filter((_, i, a) => a.length <= n || i % Math.ceil(a.length / n) === 0).map((l) => `${l.time.slice(0, 5)} ${l.speaker}: ${l.text}`).join('\n');

// ---------------- the session ----------------
async function main() {
  const session = createSession({ pid, condition, date, entry_point: 'reflect_today', llm_provider: guide.kind, model: guide.model });
  session.suggested_episodes = suggestions.map(({ id, score, rank, features, raw, reason }) => ({ id, score, rank, features, raw, reason }));
  const orch = new Orchestrator(session, { llm: guide, store, prompts });
  const log: string[] = [];

  // Pick
  const cards = suggestions.map((s, i) => {
    const e = episodes.find((x) => x.id === s.id)!;
    return `${i + 1}. ${e.start} ${e.title} (${meta(e)}). "${s.reason}"`;
  });
  const pick = await ask<{ choice: number; why: string }>(
    `The app asks: "Which moment would you like to revisit? A few moments from today stood out." Options:\n${cards.join('\n')}\nChoose one.`,
    { type: 'object', additionalProperties: false, required: ['choice', 'why'], properties: { choice: { type: 'integer', description: `1..${cards.length}` }, why: { type: 'string' } } },
  );
  const chosen = suggestions[Math.min(Math.max(pick.choice, 1), suggestions.length) - 1];
  const ep = store.getEpisode(chosen.id)!;
  orch.pickEpisode(ep.id);
  log.push(`Picked ${ep.start} ${ep.title}: ${pick.why}`);

  // Sketch (no body data yet)
  const sk = await ask<{ points: Pt[]; valence: number; note: string }>(
    `You chose: ${ep.start}–${ep.end} ${ep.title}. ${ep.description}\nWhat was said then (excerpt):\n${transcriptOf(ep)}\n\nThe app asks you to draw how intense this moment felt, from start to end, from memory. Then: "Overall, how did it feel?" (1 unpleasant .. 5 pleasant), and an optional note in a sentence.`,
    { type: 'object', additionalProperties: false, required: ['points', 'valence', 'note'], properties: { points: POINTS, valence: { type: 'integer', description: '1..5' }, note: { type: 'string', description: 'optional; empty string for none' } } },
  );
  const sketch = fillSketch(ep, binsFrom(sk.points));
  orch.submitSketch({ sketch, note: sk.note, valence: Math.min(5, Math.max(1, sk.valence)), redraws: 0, time_ms: 45000 });
  if (!session.body_curve) throw new Error('No body record for the chosen moment');

  // Reveal
  const trust = await ask<{ trust: TrustChoice; thought: string }>(
    `The app now shows your body's record over your line (0 calm .. 1 very intense, 11 points from start to end).\nYour line: ${coarse(sketch)}\nBody's record: ${coarse(session.body_curve!)}\nIt says: "${session.divergence_plain ?? ''}"\nThen asks: "Which feels more right to you here, your memory or this record?"`,
    { type: 'object', additionalProperties: false, required: ['trust', 'thought'], properties: { trust: { type: 'string', enum: ['memory', 'record', 'between', 'unsure'] }, thought: { type: 'string' } } },
  );
  await orch.submitTrust(trust.trust, 20000);

  // Talk
  await orch.agentTurn();
  usage.guide_calls++;
  for (let i = 0; i < 10 && !session.chat_closed; i++) {
    const chat = session.turns.filter((t) => t.role !== 'system').map((t) => `${t.role === 'agent' ? 'Guide' : 'You'}: ${t.text}`).join('\n');
    const r = await ask<{ reply: string }>(
      `You are chatting with the app's reflection guide about ${ep.title} (${ep.start}–${ep.end}).\nConversation so far:\n${chat}\n\nWrite your next reply to the guide.`,
      { type: 'object', additionalProperties: false, required: ['reply'], properties: { reply: { type: 'string' } } },
    );
    await orch.userMessage(r.reply);
    usage.guide_calls++;
  }
  orch.markDisclosureShown();
  orch.finishChat();

  // Revise
  const chat = session.turns.filter((t) => t.role !== 'system').map((t) => `${t.role === 'agent' ? 'Guide' : 'You'}: ${t.text}`).join('\n');
  const rev = await ask<{ points: Pt[]; trust: TrustChoice; description: string }>(
    `After talking it through:\n${chat}\n\nYour first line: ${coarse(sketch)}\nBody's record: ${coarse(session.body_curve!)}\nThe app asks you to redraw your line (draw it as you now remember the moment; it doesn't have to match the record), to answer "Which feels more right: your memory or this record?" again, and to describe the moment in your own words (1 to 3 sentences).`,
    { type: 'object', additionalProperties: false, required: ['points', 'trust', 'description'], properties: { points: POINTS, trust: { type: 'string', enum: ['memory', 'record', 'between', 'unsure'] }, description: { type: 'string' } } },
  );
  const after = fillSketch(ep, binsFrom(rev.points));
  orch.submitRevision({ sketch: after, trust: rev.trust, description: rev.description, redraws: 1, time_ms: 40000 });
  orch.complete();

  // ---------------- report ----------------
  const dir = path.join('data', 'exports', `egolife-sim-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify(session, null, 2));
  fs.writeFileSync(path.join(dir, 'curves.svg'), svg(ep, sketch, session.body_curve!, after));
  const d0 = session.divergence_before!;
  const d1 = session.divergence_after;
  const md = [
    `# ${name} reflects on ${ep.title}`,
    '',
    `Dataset **${bundle!.dataset.name}**, participant ${pid}, ${date} (${condition}). Guide and wearer: ${guide.model}. Body record: ${bundle!.dataset.device}.`,
    '',
    '## Pick',
    ...suggestions.map((s, i) => `${i + 1}. ${s.start} ${s.title}: *${s.reason}*${s.id === ep.id ? ' **← chosen**' : ''}`),
    '',
    `> ${pick.why}`,
    '',
    `## The moment: ${ep.start}–${ep.end} ${ep.title}`,
    '',
    ep.description,
    '',
    '## Sketch (from memory)',
    `Line (11 points): ${coarse(sketch)} · feeling ${sk.valence}/5${sk.note ? ` · note: "${sk.note}"` : ''}`,
    '',
    '## Reveal',
    `Body's record: ${coarse(session.body_curve!)}`,
    '',
    `> ${session.divergence_plain}`,
    '',
    `Divergence: mean signed gap ${d0.mean_signed_gap} (negative = drawn calmer), mean |gap| ${d0.mean_abs_gap}. Route: **${session.routing?.mode ?? '?'}** (${session.routing?.reason ?? ''}).`,
    `Which feels more right: **${trust.trust}**. "${trust.thought}"`,
    '',
    '## Talk',
    ...session.turns.filter((t) => t.role !== 'system').map((t) => `**${t.role === 'agent' ? `Guide${t.mode ? ` (${t.mode})` : ''}` : name}:** ${t.text}\n`),
    `*${orch.disclosureText()}*`,
    '',
    '## Revise',
    `New line: ${coarse(after)} · which feels more right now: **${rev.trust}**`,
    '',
    `> ${rev.description}`,
    '',
    d1 ? `Divergence after: mean |gap| ${d1.mean_abs_gap} (before ${d0.mean_abs_gap}).` : '',
    '',
    `Saved to ${path.relative(process.cwd(), memFile)} (shown in the app under "In your words"). Curves: curves.svg. Calls: guide ${usage.guide_calls}+, wearer ${usage.wearer_calls} (${usage.wearer_in} in / ${usage.wearer_out} out tokens).`,
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'report.md'), md);
  console.log(md);
  console.log(`\n→ ${dir}`);
}

/** First sketch, revised sketch and body over the moment, like the app's final chart. */
function svg(ep: Episode, first: Curve, body: Curve, after: Curve): string {
  const W = 720, H = 260, L = 50, R = 20, T = 20, B = 40;
  const x = (i: number) => L + (i / (N_POINTS - 1)) * (W - L - R);
  const y = (v: number) => T + (1 - v) * (H - T - B);
  const line = (c: Curve, color: string, dash = '') => `<polyline fill="none" stroke="${color}" stroke-width="2.5" ${dash ? `stroke-dasharray="${dash}"` : ''} points="${c.map(([, v], i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ')}"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" font-family="system-ui" font-size="12">
<rect width="100%" height="100%" fill="#fbfaf7"/>
<line x1="${L}" x2="${W - R}" y1="${y(0)}" y2="${y(0)}" stroke="#b4b1a7"/><text x="8" y="${y(1) + 4}">intense</text><text x="8" y="${y(0)}">calm</text>
<text x="${L}" y="${H - 12}">${ep.start}</text><text x="${W - R}" y="${H - 12}" text-anchor="end">${ep.end}</text>
${line(body, '#4a7fb5')}${line(first, '#c9785c', '5 4')}${line(after, '#c9785c')}
<text x="${L + 10}" y="${T + 4}" fill="#4a7fb5">body's record</text><text x="${L + 130}" y="${T + 4}" fill="#c9785c">first sketch (dashed), revised (solid)</text>
</svg>`;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
