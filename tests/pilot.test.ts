/**
 * Pilot: movie days (film containers holding events), the dataset's own reflect limits, the
 * researcher-entered profile, and a reflection run over several moments (pickNext).
 */
import { describe, expect, it } from 'vitest';
import { ScriptedProvider } from '../src/core/llm/scripted';
import { buildMemoryIndex } from '../src/core/memorySearch';
import { Orchestrator } from '../src/core/orchestrator';
import { createPalaceStore, type PalaceBundle, type PalaceDay, type PalaceEpisode } from '../src/core/palace';
import { pickMoment, rulePick, touchesAvoided } from '../src/core/pickAgent';
import { chosenFilmMoments, openFilmMoments } from '../src/core/pool';
import { canReveal, isSuggestible } from '../src/core/selector';
import { createSession } from '../src/core/session';
import { bodyCurve } from '../src/core/sketch';
import { loadPromptsFromDisk } from '../server/promptsNode';

const prompts = loadPromptsFromDisk();
const DAY0 = 1796619600; // 2026-12-07 00:00 US Eastern
const at = (h: number, m = 0) => DAY0 + h * 3600 + m * 60;
const film = { title: 'The Harbour Light', year: 1934, source: 'public-domain', masked: false };

/** one film 14:00–15:30 with four 6–10 min events; heart rate rises in the second and fourth */
const events: Array<[number, number, string, number]> = [
  [5, 8, 'Last night', 2],
  [20, 10, 'Storm', 5],
  [40, 6, 'Stranger', 3],
  [60, 9, 'Daughter', 4],
];
const eps: PalaceEpisode[] = [
  { id: 'f1', start: at(14), end: at(15, 30), title: 'The Harbour Light', category: 'leisure', source: 'recorded', level: 'container', film },
  ...events.map(([off, dur, title, a], i) => ({
    id: `f1-e${i + 1}`, start: at(14, off), end: at(14, off + dur), title: `${title} · The Harbour Light`, summary: `${title} scene.`,
    category: 'leisure', source: 'recorded' as const, level: 'event' as const, parent: 'f1', film,
    emotion_momentary: { valence: 3, arousal: a },
  })),
];
const hrAt = (t: number) => 66 + (t >= at(14, 20) && t < at(14, 30) ? 25 : 0) + (t >= at(14, 60) && t < at(14, 69) ? 15 : 0) + Math.sin(t / 700);
const samples: Array<[number, number]> = [];
for (let t = at(13, 30); t < at(16); t += 10) samples.push([t, hrAt(t)]);
const day: PalaceDay = { date: '2026-12-07', day_start: DAY0, tz_offset_min: -300, episodes: eps, signals: { hr: { label: 'Heart rate', unit: 'bpm', samples } } };
const bundle: PalaceBundle = {
  dataset: { id: 'pilot-demo', key: 'pilot-demo', name: 'Pilot', device: 'Galaxy Watch', reflect: { min_minutes: 4, max_minutes: 30, smoothing_min: 3 } },
  profile: { summary: 'Reserved; describes strong feelings as fine.' },
  participants: [{ id: 'P01', has_physio: true, days: [{ date: '2026-12-07' }] }],
  participant: 'P01',
  days: [day],
  memories: {},
};

describe('pilot data: films and their events', () => {
  const store = createPalaceStore(bundle);
  const all = store.listEpisodes('P01', '2026-12-07');

  it('keeps the hierarchy and the film', () => {
    const e = all.find((x) => x.id === 'f1-e2')!;
    expect(e).toMatchObject({ level: 'event', parentId: 'f1', film: { title: 'The Harbour Light', masked: false } });
    expect(e.checkin).toMatchObject({ feeling: 3, energy: 5 });
    expect(e.checkin && 'positive' in e.checkin).toBe(false); // only valence and arousal were rated
  });

  it('uses the dataset limits: short events can be reflected on, the film itself cannot', () => {
    expect(store.limits).toEqual({ minMinutes: 4, maxMinutes: 30 });
    expect(all.filter((e) => isSuggestible(e, store)).map((e) => e.id)).toEqual(['f1-e1', 'f1-e2', 'f1-e3', 'f1-e4']);
    expect(canReveal(all.find((e) => e.id === 'f1')!, store)).toBe(false);
  });

  it('smooths the body curve over the dataset setting', () => {
    const c = bodyCurve(all.find((e) => e.id === 'f1-e2')!, store.getDaySignals('P01', '2026-12-07'));
    expect(c?.scale.smoothing_min).toBe(3);
  });

  it('serves the researcher-entered profile for this participant only', () => {
    expect(store.getProfile?.('P01')?.summary).toMatch(/Reserved/);
    expect(store.getProfile?.('P02')).toBeUndefined();
  });

  it('leaves the film out of the memory index (its events are the moments)', () => {
    expect(buildMemoryIndex(store, 'P01').get('f1')).toBeUndefined();
  });
});

describe('pilot reflection run', () => {
  it('the rule leaves out moments already chosen', () => {
    const store = createPalaceStore(bundle);
    const index = buildMemoryIndex(store, 'P01');
    const ranked = rulePick(store, store.listEpisodes('P01', '2026-12-07'), index, null, [], ['f1-e2']);
    expect(ranked.map((r) => r.s.id)).not.toContain('f1-e2');
    expect(ranked).toHaveLength(3);
  });

  it('the rule fallback leaves out moments that touch a topic from the survey to avoid', async () => {
    const pick = async (avoid?: string[]) => {
      const store = createPalaceStore({ ...bundle, profile: { summary: '', baseline: { avoid_topics: avoid ?? [] } } });
      return (await pickMoment({ llm: new ScriptedProvider(), prompts, store, index: buildMemoryIndex(store, 'P01'), date: '2026-12-07', match: null,
        patterns: [], precedentMode: 'none', profile: store.getProfile?.('P01') }))!.episode_id;
    };
    const first = await pick();
    const title = bundle.days[0].episodes.find((e) => e.id === first)!.title.split(' · ')[0];
    const other = await pick([`the ${title.toLowerCase()} kind of thing`, 'None of that']);
    expect(other).not.toBe(first);
    expect(touchesAvoided({ title: 'Storm · The Harbour Light', description: '' }, ['storms at sea'])).toBe(false); // whole words only
    expect(touchesAvoided({ title: 'Storm · The Harbour Light', description: '' }, ['a storm'])).toBe(true);
    expect(touchesAvoided({ title: 'Storm', description: '' }, ['nothing really'])).toBe(false);
  });

  it('remembers once, then picks a different moment for each next session', async () => {
    const store = createPalaceStore(bundle);
    const llm = new ScriptedProvider();
    const run = { id: 'P01-run-1', index: 1, planned: 2, exclude: [] as string[] };
    const o1 = new Orchestrator(createSession({ pid: 'P01', date: '2026-12-07', entry_point: 'reflect_today', llm_provider: 'scripted', run }), { llm, store, prompts });
    await o1.submitFreeRecall(['the storm scene', 'the daughter coming home'], 30000);
    const first = o1.session.pick!.episode_id;
    o1.pickEpisode(first);

    const next = { ...run, index: 2, exclude: [first] };
    const o2 = new Orchestrator(createSession({ pid: 'P01', date: '2026-12-07', entry_point: 'reflect_today', llm_provider: 'scripted', run: next }), { llm, store, prompts });
    await o2.pickNext(o1.session);
    expect(o2.session.step).toBe('pick');
    expect(o2.session.free_recall?.entries).toEqual(['the storm scene', 'the daughter coming home']);
    expect(o2.session.pick?.episode_id).toBeTruthy();
    expect(o2.session.pick!.episode_id).not.toBe(first);
    expect(o2.session.run).toMatchObject({ id: 'P01-run-1', index: 2, exclude: [first] });
  });
});

/** a second upload, named 2026-12-09 but holding a film that started at 23:30 on 2026-12-10 and ran past midnight */
const DAY2 = DAY0 + 3 * 86400; // 2026-12-10 00:00, the night the film started (processing anchors the clock there)
const film2 = { title: 'Night Train', year: 1936, source: 'public-domain', masked: false };
const at2 = (h: number, m = 0) => DAY2 + h * 3600 + m * 60;
const eps2: PalaceEpisode[] = [
  { id: 'f2', start: at2(23, 30), end: at2(25, 10), title: 'Night Train', category: 'leisure', source: 'recorded', level: 'container', film: film2 },
  ...[[10, 8], [40, 7], [62, 8]].map(([off, dur], i) => ({
    id: `f2-e${i + 1}`, start: at2(23, 30 + off), end: at2(23, 30 + off + dur), title: `Scene ${i + 1} · Night Train`, summary: 'A scene.',
    category: 'leisure', source: 'recorded' as const, level: 'event' as const, parent: 'f2', film: film2, emotion_momentary: { valence: 3, arousal: 3 },
  })),
];
const samples2: Array<[number, number]> = [];
for (let t = at2(23); t < at2(25, 30); t += 10) samples2.push([t, 64 + (t > at2(24, 30) ? 12 : 0) + Math.sin(t / 500)]);
const day2: PalaceDay = { date: '2026-12-09', day_start: DAY2, tz_offset_min: -300, episodes: eps2, signals: { hr: { label: 'Heart rate', unit: 'bpm', samples: samples2 } } };
const twoUploads: PalaceBundle = {
  ...bundle,
  // the pilot manifest's: films are watched late, so every hour (and the minutes past midnight) sets the usual level
  dataset: { ...bundle.dataset, reflect: { ...bundle.dataset.reflect, awake_hours: [0, 24] } },
  participants: [{ id: 'P01', has_physio: true, days: [{ date: '2026-12-07' }, { date: '2026-12-09' }] }],
  days: [day, day2],
  memories: {},
};

describe('pilot: films from any upload, each reflected on once', () => {
  it('keeps a film that ran past midnight whole, with its heart rate', () => {
    const store = createPalaceStore(structuredClone(twoUploads));
    const late = store.getEpisode('f2-e3')!;
    expect([late.start, late.end]).toEqual(['24:32', '24:40']);
    expect(store.getDaySignals('P01', '2026-12-09')!.hr.length).toBeGreaterThan(24 * 60);
    expect(isSuggestible(late, store)).toBe(true);
    expect(bodyCurve(late, store.getDaySignals('P01', '2026-12-09'))).not.toBeNull();
  });

  it('offers every film not reflected on yet, whichever upload it came in, and drops a film once reflected on', () => {
    const store = createPalaceStore(structuredClone(twoUploads));
    const p = store.listParticipants()[0];
    expect(openFilmMoments(store, p)!.filter((e) => e.level === 'event').map((e) => e.id)).toEqual(['f1-e1', 'f1-e2', 'f1-e3', 'f1-e4', 'f2-e1', 'f2-e2', 'f2-e3']);
    store.saveUserMemory('f1-e2', { description: 'the storm', sketch: [], session_id: 's1', saved_at: '2026-12-12T00:00:00Z' });
    expect(openFilmMoments(store, p)!.map((e) => e.id)).toEqual(['f2', 'f2-e1', 'f2-e2', 'f2-e3']);
    store.saveUserMemory('f2-e1', { description: 'the train', sketch: [], session_id: 's2', saved_at: '2026-12-12T00:00:00Z' });
    expect(openFilmMoments(store, p)).toEqual([]);
    // the researcher can still start a run on one film of their choice (the console's ?film=), reflected on or not
    expect(chosenFilmMoments(store, p, 'f1')!.map((e) => e.id)).toEqual(['f1', 'f1-e1', 'f1-e2', 'f1-e3', 'f1-e4']);
    expect(chosenFilmMoments(store, p, 'nope')).toEqual([]);
  });

  it('a run picks from the films on offer across uploads, and the session takes the day of the moment it reflects on', async () => {
    const store = createPalaceStore(structuredClone(twoUploads));
    store.saveUserMemory('f1-e1', { description: 'x', sketch: [], session_id: 's0', saved_at: '2026-12-12T00:00:00Z' });
    const pool = openFilmMoments(store, store.listParticipants()[0])!;
    const o = new Orchestrator(createSession({ pid: 'P01', date: pool[0].date, entry_point: 'reflect_today', llm_provider: 'scripted', run: { id: 'r', index: 1, planned: 4, exclude: [] } }),
      { llm: new ScriptedProvider(), store, prompts, episodes: pool });
    await o.submitFreeRecall([], 0);
    const id = o.session.pick!.episode_id;
    expect(id).toMatch(/^f2-e/);
    o.pickEpisode(id);
    expect(o.session.date).toBe('2026-12-09');
  });

  it('other data (no films) keeps the day shown', () => {
    const store = createPalaceStore({ ...bundle, days: [{ ...day, episodes: day.episodes.map(({ film: _f, ...e }) => e) }] });
    expect(openFilmMoments(store, store.listParticipants()[0])).toBeNull();
  });
});
