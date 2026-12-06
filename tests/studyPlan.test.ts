/**
 * Field-study session plans (src/core/studyPlan.ts) on a small synthetic participant:
 * two recording days, recorded moments of different lengths, a watch heart rate all day.
 */
import { describe, expect, it } from 'vitest';
import { createPalaceStore, type PalaceBundle, type PalaceDay, type PalaceEpisode } from '../src/core/palace';
import { alternatives, buildPlan, eligible, setLocked, swapEvent } from '../src/core/studyPlan';

const TZ = -300; // UTC-5
const dayStart = (d: string) => Date.parse(`${d}T00:00:00Z`) / 1000 - TZ * 60;

function day(date: string, eps: Array<[string, number, number, string]>): PalaceDay {
  const base = dayStart(date);
  const samples: Array<[number, number]> = [];
  for (let t = base + 8 * 3600; t < base + 22 * 3600; t += 30) samples.push([t, 70 + 10 * Math.sin(t / 900)]);
  const episodes: PalaceEpisode[] = eps.map(([id, h0, h1, category]) => ({
    id,
    start: base + Math.round(h0 * 3600),
    end: base + Math.round(h1 * 3600),
    title: `${id} · Place`,
    summary: `Summary of ${id}.`,
    summary_synthetic: true,
    category,
    source: 'recorded',
    people: [],
  }));
  return {
    date,
    label: date,
    participant_id: 'S01',
    tz_offset_min: TZ,
    day_start: base,
    episodes,
    signals: { hr: { label: 'Heart rate', unit: 'bpm', samples } },
    annotations: [],
  } as unknown as PalaceDay;
}

const bundle: PalaceBundle = {
  dataset: { id: 'study', key: 'study', name: 'Field study', device: 'watch', signalsSimulated: false },
  participants: [{ id: 'S01', has_physio: true, days: [{ date: '2026-12-08', label: 'd1' }, { date: '2026-12-09', label: 'd2' }] }],
  participant: 'S01',
  days: [
    day('2026-12-08', [
      ['a1', 9, 9.5, 'work'],
      ['a2', 9.5, 10.25, 'meal'],
      ['a3', 12, 12.1, 'errand'], // 6 min: too short
      ['a4', 14, 14.6, 'social'],
      ['a5', 18, 20, 'home'], // 120 min: too long
    ]),
    day('2026-12-09', [
      ['b1', 10, 10.5, 'work'],
      ['b2', 13, 13.75, 'social'],
      ['b3', 16, 16.4, 'meal'],
    ]),
  ],
  memories: {},
} as unknown as PalaceBundle;

const store = createPalaceStore(bundle);

describe('study plan', () => {
  it('uses only moments of the right length with a body record', () => {
    const ids = ['2026-12-08', '2026-12-09'].flatMap((d) => store.listEpisodes('S01', d)).filter((e) => eligible(e, store)).map((e) => e.id);
    expect(ids).toEqual(['a1', 'a2', 'a4', 'b1', 'b2', 'b3']);
  });

  it('splits events over the days and balances conditions within each day, alternating in order', () => {
    const plan = buildPlan(store, { dataset: 'study', participant: 'S01', seed: 'x1' });
    expect(plan.events).toHaveLength(4);
    for (const d of ['2026-12-08', '2026-12-09']) {
      const evs = plan.events.filter((e) => e.date === d);
      expect(evs).toHaveLength(2);
      expect(evs.map((e) => e.condition).sort()).toEqual(['control', 'system']);
    }
    expect(plan.events.map((e) => e.condition)).toEqual(['system', 'control', 'system', 'control']);
    expect(plan.events.map((e) => e.order)).toEqual([1, 2, 3, 4]);
    expect(new Set(plan.events.map((e) => e.episode_id)).size).toBe(4);
    expect(plan.warnings).toEqual([]);
  });

  it('counterbalances: a control-first plan starts with control', () => {
    const plan = buildPlan(store, { dataset: 'study', participant: 'S01', seed: 'x1', design: { firstCondition: 'control' } });
    expect(plan.events.map((e) => e.condition)).toEqual(['control', 'system', 'control', 'system']);
  });

  it('prefers moments apart in time: never two back-to-back moments from one day when others exist', () => {
    for (const seed of ['s1', 's2', 's3', 's4']) {
      const d1 = buildPlan(store, { dataset: 'study', participant: 'S01', seed }).events.filter((e) => e.date === '2026-12-08').map((e) => e.episode_id).sort();
      expect(d1).not.toEqual(['a1', 'a2']);
    }
  });

  it('is the same for the same seed', () => {
    const a = buildPlan(store, { dataset: 'study', participant: 'S01', seed: 'same', now: new Date(0) });
    const b = buildPlan(store, { dataset: 'study', participant: 'S01', seed: 'same', now: new Date(0) });
    expect(a).toEqual(b);
  });

  it('warns when there are too few moments', () => {
    const plan = buildPlan(store, { dataset: 'study', participant: 'S01', seed: 'x', design: { events: 8 } });
    expect(plan.events).toHaveLength(6);
    expect(plan.warnings.join(' ')).toMatch(/Only 6 usable moments for 8 events/);
  });

  it('swaps a moment within its day, keeping condition and order, and logs it; a locked plan refuses', () => {
    const plan = buildPlan(store, { dataset: 'study', participant: 'S01', seed: 'x1' });
    const ev = plan.events[0];
    const alts = alternatives(plan, ev.order, store);
    expect(alts.every((e) => e.date === ev.date && !plan.events.some((p) => p.episode_id === e.id))).toBe(true);
    const next = swapEvent(plan, ev.order, alts[0]);
    expect(next.events[0]).toMatchObject({ order: 1, condition: ev.condition, episode_id: alts[0].id });
    expect(next.changes.at(-1)).toMatchObject({ action: 'swap' });
    const locked = setLocked(next, true);
    expect(locked.status).toBe('locked');
    expect(() => swapEvent(locked, 1, alts[0])).toThrow(/locked/);
    expect(setLocked(locked, false).status).toBe('draft');
  });
});
