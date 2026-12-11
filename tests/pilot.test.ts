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
