/**
 * Memory Palace adapter (src/core/palace.ts) and data API (server/palace.ts), on a small
 * synthetic fixture in the Memory Palace format. Real participant data is never used here.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { computeDiscrepancy } from '../src/core/discrepancy';
import { ScriptedProvider } from '../src/core/llm/scripted';
import { Orchestrator } from '../src/core/orchestrator';
import { bundleToDump, createPalaceStore, fillShortGaps, mapEpisode, type PalaceBundle, type PalaceDay, type PalaceEpisode } from '../src/core/palace';
import { isSuggestible, scoreEpisodes, suggestEpisodes } from '../src/core/selector';
import { peoplePhrase } from '../src/core/phrases';
import { weekLabel } from '../src/ui/ParticipantPicker';
import { createSession } from '../src/core/session';
import { sliceSignals, summarizeSignals } from '../src/core/signals';
import { bodyCurve, describeDivergence, divergence, fillSketch, N_POINTS } from '../src/core/sketch';
import type { UserMemory } from '../src/core/types';
import { loadPromptsFromDisk } from '../server/promptsNode';
import { loadParticipant } from '../server/palace';

const DAY0 = 1574611200; // 2019-11-25 00:00 at UTC+8
const at = (h: number, m = 0) => DAY0 + h * 3600 + m * 60;
const emo = (valence: number, arousal: number, pa: number, na: number) => ({ valence, arousal, pa, na });

/** 30 s samples from 07:00 to 20:00; nothing 12:00–13:00 (wristband off), and a 3-minute dropout at 10:00. */
function samples(f: (t: number) => number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let t = at(7); t < at(20); t += 30) {
    if ((t >= at(12) && t < at(13)) || (t >= at(10) && t < at(10, 3))) continue;
    out.push([t + 15, Math.round(f(t) * 1000) / 1000]);
  }
  return out;
}
const activated = (t: number) => t >= at(9) && t < at(9, 50);
const hr = (t: number) => 64 + 3 * Math.sin(t / 900) + (activated(t) ? 30 : 0);
const eda = (t: number) => 0.5 + 0.05 * Math.sin(t / 1300) + (activated(t) ? 0.6 : 0);

const EPISODES: PalaceEpisode[] = [
  {
    id: '9001_2019-11-25_drm_01', start: at(9), end: at(9, 50), title: 'Coursework · Department', summary: 'Morning coursework in the department.',
    summary_synthetic: true, category: 'work', source: 'drm', location: { name: 'Department' }, people: [{ name: 'Teacher' }],
    activity: 'major-related academic', emotion_momentary: emo(2, 2, 2, 3), emotion_recalled: emo(2, 4, 2, 4.2),
    // feeling did not change, but negative affect rose: the palace flags say "more negatively"
    recall_gap: { amplified_negative: true, softened: false, amplified_arousal: true, dampened_arousal: false },
  },
  { id: '9001_2019-11-25_esm_02', start: at(12, 10), end: at(12, 40), title: 'Lunch · Canteen', category: 'meal', source: 'esm_only', location: { name: 'Canteen' }, emotion_momentary: emo(4, 3, 3, 1) },
  { id: '9001_2019-11-25_drm_03', start: at(14), end: at(15), title: 'Recalled event', category: 'uncategorized', source: 'drm_unmatched', location: null, emotion_recalled: emo(3, 3, 3, 2) },
  { id: '9001_2019-11-25_drm_04', start: at(16), end: at(16), title: 'Zero-length', category: 'uncategorized', source: 'drm_unmatched', emotion_recalled: emo(3, 3, 3, 2) },
];

const day = (date: string, start: number, withEda: boolean): PalaceDay => ({
  date,
  day_start: start,
  tz_offset_min: 480,
  participant_id: '9001',
  episodes: date === '2019-11-25' ? EPISODES : [],
  signals: {
    hr: { label: 'Heart rate', unit: 'bpm', samples: samples(hr).map(([t, v]) => [t - DAY0 + start, v]) },
    ...(withEda ? { eda: { label: 'Skin conductance', unit: 'µS', samples: samples(eda) } } : {}),
    motion: { label: 'Movement', unit: 'm/s²', samples: samples(() => 0.2).map(([t, v]) => [t - DAY0 + start, v]) },
  },
});

const bundle = (memories: Record<string, UserMemory> = {}): PalaceBundle => ({
  dataset: { id: 'toy', name: 'Toy dataset', device: 'wristband' },
  participants: [{ id: '9001', days: [{ date: '2019-11-25' }, { date: '2019-11-26' }] }],
  participant: '9001',
  days: [day('2019-11-25', DAY0, true), day('2019-11-26', DAY0 + 86400, false)],
  memories,
});

describe('Memory Palace adapter: episodes', () => {
  const store = createPalaceStore(bundle());
  const eps = store.listEpisodes('9001', '2019-11-25');

  it('maps times, sources, kinds, ratings and drops zero-length episodes', () => {
    expect(eps.map((e) => [e.start, e.end, e.source, e.kind])).toEqual([
      ['09:00', '09:50', 'recalled+checkin', 'work'],
      ['12:10', '12:40', 'checkin-only', 'leisure'],
      ['14:00', '15:00', 'recalled-only', 'recalled'],
    ]);
    const [e1, e2, e3] = eps;
    expect(e1.checkin).toEqual({ label: 'Low', feeling: 2, energy: 2, positive: 2, negative: 3 });
    expect(e1.nightRecall?.energy).toBe(4);
    expect([e1.place, e1.people, e1.descriptionGenerated, e1.category, e1.activity]).toEqual(['Department', ['Teacher'], true, 'work', 'coursework']);
    expect(e2.nightRecall).toBeUndefined();
    expect(e3.checkin).toBeUndefined();
    expect(e3.place).toBe('');
    expect(store.listParticipants()).toEqual([{ id: '9001', label: 'Participant 9001', days: ['2019-11-25', '2019-11-26'] }]);
  });

  it('takes the chips from the palace recall flags, not the ±1 placeholder', () => {
    const e1 = eps[0];
    const placeholder = computeDiscrepancy(e1.checkin, e1.nightRecall)!.chips.map((c) => c.text);
    const palace = computeDiscrepancy(e1.checkin, e1.nightRecall, e1.recallFlags)!.chips.map((c) => c.text);
    expect(placeholder).toEqual(['Remembered as more intense']);
    expect(palace).toEqual(['Remembered more negatively', 'Remembered as more intense']);
  });

  it('applies saved memories and persists new ones', () => {
    const mem: UserMemory = { description: 'Tense, then fine.', sketch: [[0, 0.5]], session_id: 's1', saved_at: '2026-11-29T00:00:00Z' };
    const saved: string[] = [];
    const s = createPalaceStore(bundle({ [eps[0].id]: mem }), (id) => saved.push(id));
    expect(s.getEpisode(eps[0].id)?.userMemory).toEqual(mem);
    s.saveUserMemory(eps[1].id, { ...mem, session_id: 's2' });
    expect(s.getEpisode(eps[1].id)?.userMemory?.session_id).toBe('s2');
    expect(saved).toEqual([eps[1].id]);
  });
});

describe('Memory Palace adapter: signals with gaps', () => {
  const store = createPalaceStore(bundle());
  const sig = store.getDaySignals('9001', '2019-11-25')!;

  it('fills short dropouts and keeps long gaps as gaps', () => {
    expect(fillShortGaps([1, NaN, NaN, 4, NaN, NaN, NaN, NaN, NaN, NaN, 9], 5)).toEqual([1, 2, 3, 4, NaN, NaN, NaN, NaN, NaN, NaN, 9]);
    expect(Number.isFinite(sig.hr[10 * 60 + 1])).toBe(true); // 3-minute dropout filled
    expect(Number.isNaN(sig.hr[12 * 60 + 30])).toBe(true); // hour off-wrist stays a gap
    const s = sliceSignals(sig, 11 * 60, 14 * 60);
    expect(s.minutes.some((m) => m >= 12 * 60 && m < 13 * 60)).toBe(false);
    expect(s.hr.every(Number.isFinite)).toBe(true);
  });

  it('sets a robust baseline from awake minutes and summarizes an episode with finite numbers', () => {
    expect(sig.baseline.hr.mean).toBeGreaterThan(60);
    expect(sig.baseline.hr.mean).toBeLessThan(70);
    const sum = summarizeSignals(store.listEpisodes('9001', '2019-11-25')[0], sig);
    expect(sum.available).toBe(true);
    expect(sum.heart_rate!.peak).toBeGreaterThan(90);
    expect(sum.skin_conductance!.peak_z).toBeGreaterThan(2);
    expect(sum.arousal!.level).toMatch(/activated/);
    expect(JSON.stringify(sum)).not.toMatch(/null|NaN/);
  });

  it('builds a body curve where there is data, and none for a moment inside a gap', () => {
    const [e1, e2] = store.listEpisodes('9001', '2019-11-25');
    const b = bodyCurve(e1, sig)!;
    expect(b.curve).toHaveLength(N_POINTS);
    expect(b.curve.every(([, v]) => v >= 0 && v <= 1)).toBe(true);
    expect(b.uses_skin).toBe(true);
    expect(bodyCurve(e2, sig)).toBeNull();
  });

  it('a day without skin conductance falls back to heart rate alone', () => {
    const s2 = store.getDaySignals('9001', '2019-11-26')!;
    expect(s2.baseline.sc.sd).toBe(0);
    const ep = { ...store.listEpisodes('9001', '2019-11-25')[0], date: '2019-11-26' };
    expect(bodyCurve(ep, s2)!.uses_skin).toBe(false);
    expect(summarizeSignals(ep, s2).skin_conductance).toBeUndefined();
  });

  it('ranks real-format episodes without NaN scores', () => {
    const scored = scoreEpisodes(store, store.listEpisodes('9001', '2019-11-25'));
    expect(scored[0].id).toBe('9001_2019-11-25_drm_01');
    expect(scored.every((s) => Number.isFinite(s.score))).toBe(true);
  });
});

describe('Memory Palace: the whole reflection flow on palace data', () => {
  it('sketches, reveals, talks, revises and saves back through the store', async () => {
    const saved: Array<[string, UserMemory]> = [];
    const store = createPalaceStore(bundle(), (id, m) => saved.push([id, m]));
    const id = '9001_2019-11-25_drm_01';
    const s = createSession({ pid: '9001', date: '2019-11-25', entry_point: 'episode_tab', llm_provider: 'scripted' });
    const o = new Orchestrator(s, { llm: new ScriptedProvider(), store, prompts: loadPromptsFromDisk() });
    o.pickEpisode(id);
    const ep = store.getEpisode(id)!;
    o.submitSketch({ sketch: fillSketch(ep, new Array(N_POINTS).fill(0.1)), note: '', valence: 3, redraws: 0, time_ms: 1 });
    expect(s.body_curve).not.toBeNull();
    expect(s.divergence_before!.mean_signed_gap).toBeLessThan(0); // drawn calmer than the body
    await o.submitTrust('record', 1);
    await o.agentTurn();
    while (!s.chat_closed) await o.userMessage('It was more stressful than I drew.');
    o.finishChat();
    o.submitRevision({ sketch: fillSketch(ep, s.body_curve!.map(([, v]) => v)), trust: 'between', description: 'Stressful in the department.', redraws: 1, time_ms: 1 });
    o.complete();
    expect(s.completed).toBe(true);
    expect(saved.map(([k, m]) => [k, m.description])).toEqual([[id, 'Stressful in the department.']]);
  });
});

describe('server/palace.ts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palace-'));
  const prev = process.env.PALACE_DATA_DIR;
  afterAll(() => {
    process.env.PALACE_DATA_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('loads a participant bundle from the dataset files, with saved memories', () => {
    const root = path.join(dir, 'datasets', 'dapper');
    fs.mkdirSync(path.join(root, 'days', '9001'), { recursive: true });
    fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ id: 'dapper', name: 'Toy', devices: [{ kind: 'watch' }], participants: [{ id: '9001', days: [{ date: '2019-11-25' }] }] }));
    fs.writeFileSync(path.join(root, 'days', '9001', '2019-11-25.json'), JSON.stringify(day('2019-11-25', DAY0, true)));
    fs.mkdirSync(path.join(dir, 'user-memories', 'dapper'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'user-memories', 'dapper', '9001.json'), JSON.stringify({ x: { description: 'd' } }));
    process.env.PALACE_DATA_DIR = dir;
    const b = loadParticipant(null)!; // no 2026 here: falls back to the first participant
    expect([b.participant, b.dataset.device, b.days.length, b.memories.x.description]).toEqual(['9001', 'wristband', 1, 'd']);
    expect(bundleToDump(b).episodes).toHaveLength(3);
    expect(loadParticipant('nobody')).toBeNull();
    expect(loadParticipant('../9001')).toBeNull();
  });

  it('serves a participant or a day the manifest missed, from the day files (two uploads processed at once)', () => {
    const root = path.join(dir, 'datasets', 'dapper');
    fs.mkdirSync(path.join(root, 'days', '9002'), { recursive: true });
    fs.writeFileSync(path.join(root, 'days', '9002', '2019-11-26.json'), JSON.stringify(day('2019-11-26', DAY0 + 86400, true)));
    fs.writeFileSync(path.join(root, 'days', '9001', '2019-11-26.json'), JSON.stringify(day('2019-11-26', DAY0 + 86400, true)));
    process.env.PALACE_DATA_DIR = dir;
    const b = loadParticipant('9002')!;
    expect([b.participant, b.days.map((d) => d.date)]).toEqual(['9002', ['2019-11-26']]);
    expect(loadParticipant('9001')!.days.map((d) => d.date)).toEqual(['2019-11-25', '2019-11-26']);
    expect(b.participants.map((p) => p.id)).toEqual(['9001', '9002']);
  });
});

describe('study population and suggestions (audit fixes)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palace-pop-'));
  const prev = { data: process.env.PALACE_DATA_DIR, all: process.env.PALACE_ALL_PARTICIPANTS };
  afterAll(() => {
    process.env.PALACE_DATA_DIR = prev.data;
    process.env.PALACE_ALL_PARTICIPANTS = prev.all;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('serves only participants with body signals, unless PALACE_ALL_PARTICIPANTS=1', () => {
    const root = path.join(dir, 'datasets', 'dapper');
    for (const id of ['9001', '9101']) fs.mkdirSync(path.join(root, 'days', id), { recursive: true });
    fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({
      id: 'dapper', name: 'DAPPER (2 students, 5 days)',
      participants: [{ id: '9001', has_physio: true, days: [{ date: '2019-11-25' }] }, { id: '9101', has_physio: false, days: [{ date: '2019-11-25' }] }],
    }));
    for (const id of ['9001', '9101']) fs.writeFileSync(path.join(root, 'days', id, '2019-11-25.json'), JSON.stringify(day('2019-11-25', DAY0, true)));
    process.env.PALACE_DATA_DIR = dir;
    delete process.env.PALACE_ALL_PARTICIPANTS;
    const b = loadParticipant('9001')!;
    expect(b.participants.map((p) => p.id)).toEqual(['9001']);
    expect(b.dataset.name).toBe('DAPPER (1 participant with body signals)');
    expect(loadParticipant('9101')).toBeNull();
    process.env.PALACE_ALL_PARTICIPANTS = '1';
    expect(loadParticipant('9101')?.participant).toBe('9101');
  });

  const store = createPalaceStore(bundle());
  const eps = store.listEpisodes('9001', '2019-11-25');

  it('suggests only moments the reveal can show, 15–120 min, recalled + check-in first', () => {
    expect(eps.map((e) => [e.id.slice(-6), isSuggestible(e, store)])).toEqual([['drm_01', true], ['esm_02', false], ['drm_03', true]]);
    const long = { ...eps[2], end: '17:30' }; // 3.5 h: not one moment
    const short = { ...eps[2], end: '14:10' };
    expect([isSuggestible(long, store), isSuggestible(short, store)]).toEqual([false, false]);
    expect(suggestEpisodes(store, eps).map((s) => s.id.slice(-6))).toEqual(['drm_01', 'drm_03']);
    // tiers: a recalled + check-in moment outranks a recalled-only one even with a lower score
    const ranked = scoreEpisodes(store, [eps[2], eps[0]]);
    expect(ranked[0].id.slice(-6)).toBe('drm_01');
  });

  it('scores arousal from a robust high level, and not during physical exertion', () => {
    const calm = scoreEpisodes(store, [eps[0]])[0];
    expect(calm.raw.exertion).toBe(false);
    expect(calm.raw.hr_high_z).toBeGreaterThan(2);
    expect(calm.features.arousal_peak).toBeGreaterThan(0.5);
    const moving = bundle();
    moving.days[0].signals.motion.samples = moving.days[0].signals.motion.samples.map(([t, v]) => [t, t >= at(9) && t < at(9, 50) ? 3 : v]);
    const ms = createPalaceStore(moving);
    const ex = scoreEpisodes(ms, [ms.listEpisodes('9001', '2019-11-25')[0]])[0];
    expect(ex.raw.exertion).toBe(true);
    expect(ex.features.arousal_peak).toBe(0);
  });

  it('words activities and people naturally', () => {
    expect(eps[0].activity).toBe('coursework');
    expect(peoplePhrase(['Teacher', 'Classmates', 'Strangers'])).toBe('your teacher, classmates and strangers');
    expect(peoplePhrase(['Jordan'])).toBe('Jordan');
    const b = bodyCurve(eps[0], store.getDaySignals('9001', '2019-11-25'))!;
    const flat = fillSketch(eps[0], new Array(N_POINTS).fill(0.05));
    expect(describeDivergence(eps[0], divergence(flat, b.curve), flat, b.curve, b.usual)).not.toMatch(/academic|non-/);
  });

  it('labels weeks in the app’s US date style', () => {
    expect(weekLabel('2019-12-02', ['2019-12-02', '2019-12-06'])).toBe('Dec 2–6, 2019');
    expect(weekLabel('2019-11-25')).toBe('Nov 25–29, 2019');
    expect(weekLabel('2019-12-30')).toBe('Dec 30 – Jan 3, 2020');
  });
});

describe('committed DAPPER sample (data/samples/dapper-sample)', () => {
  const prev = { data: process.env.PALACE_DATA_DIR, ds: process.env.PALACE_DATASET, all: process.env.PALACE_ALL_PARTICIPANTS };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'palace-sample-'));
  afterAll(() => {
    process.env.PALACE_DATA_DIR = prev.data;
    process.env.PALACE_DATASET = prev.ds;
    process.env.PALACE_ALL_PARTICIPANTS = prev.all;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const repoData = path.join(__dirname, '..', 'data');

  it('is used when the full dataset is not built', () => {
    fs.cpSync(path.join(repoData, 'samples', 'dapper-sample'), path.join(tmp, 'samples', 'dapper-sample'), { recursive: true });
    process.env.PALACE_DATA_DIR = tmp;
    delete process.env.PALACE_DATASET;
    delete process.env.PALACE_ALL_PARTICIPANTS;
    const b = loadParticipant(null)!;
    expect(b.dataset.id).toBe('dapper-sample');
    expect(b.participants.map((p) => p.id)).toEqual(['1001', '2026', '3002']);
  });

  it('holds three full weeks the reflection can run on', () => {
    process.env.PALACE_DATA_DIR = repoData;
    process.env.PALACE_DATASET = 'dapper-sample';
    for (const pid of ['1001', '2026', '3002']) {
      const b = loadParticipant(pid)!;
      expect(b.days).toHaveLength(5);
      const st = createPalaceStore(b);
      const daysWithSuggestions = b.days.filter((d) => suggestEpisodes(st, st.listEpisodes(pid, d.date)).length > 0).length;
      expect(daysWithSuggestions).toBeGreaterThanOrEqual(4);
      for (const d of b.days)
        for (const e of st.listEpisodes(pid, d.date)) expect(JSON.stringify(summarizeSignals(e, st.getDaySignals(pid, d.date)))).not.toMatch(/NaN|Infinity/);
    }
  });
});

describe('recorded episodes (EgoLife format)', () => {
  const day0 = 1740931200; // 2025-03-03 00:00 at UTC+8
  const recorded: PalaceEpisode = {
    id: 'A1_JAKE_DAY1_e01', start: day0 + 11 * 3600, end: day0 + 11 * 3600 + 1800, title: 'Planning meeting · Living room',
    summary: 'Morning meeting at the dining table.', summary_synthetic: true, category: 'work', source: 'recorded',
    location: { name: 'Living room' }, people: [{ name: 'Lucia' }],
    video: { src: null, keyframes: [{ t: day0 + 11 * 3600 + 65, src: 'media/A1_JAKE/DAY1/A1_JAKE_DAY1_e01_0.jpg', caption: null }] },
    audio: { src: null, transcript: [{ t: day0 + 11 * 3600 + 5, speaker: 'Jake', text: 'Okay, then we need a stopwatch.' }] },
  };
  const day: PalaceDay = { date: '2025-03-03', day_start: day0, tz_offset_min: 480, episodes: [recorded], signals: {} };

  it('keeps keyframes (served by the local API) and what was said, as a recorded moment', () => {
    const e = mapEpisode(recorded, day, 'A1_JAKE', 'egolife');
    expect([e.source, e.kind, e.start, e.end]).toEqual(['recorded', 'work', '11:00', '11:30']);
    expect(e.keyframes).toEqual([{ time: '11:01:05', src: '/api/palace/media/egolife/media/A1_JAKE/DAY1/A1_JAKE_DAY1_e01_0.jpg' }]);
    expect(e.transcript).toEqual([{ time: '11:00:05', speaker: 'Jake', text: 'Okay, then we need a stopwatch.' }]);
    expect(e.checkin).toBeUndefined();
  });

  it('labels a one-day week without a range', () => {
    expect(weekLabel('2025-03-03', ['2025-03-03'])).toBe('Mar 3, 2025');
  });
});
