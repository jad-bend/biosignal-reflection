import { describe, expect, it } from 'vitest';
import { filmTimeAt, newViewing, playSpans, wallAt } from '../src/core/viewing';

describe('viewing log: film time ↔ wall clock', () => {
  const v = newViewing('P 1', { title: 'Sintel!', file_name: 's.mp4', file_size: 1, duration_s: 900 }, { label_every_min: 5, pause_on_label: false, label_timeout_s: 45 });
  // plays 0–10 s, pauses 5 s, plays 10–15 s, seeks to 100 s and plays 100–103 s
  const W = 1_800_000_000_000;
  v.clock = [
    ...Array.from({ length: 11 }, (_, i) => [W + i * 1000, i, 1] as [number, number, 0 | 1]),
    ...Array.from({ length: 4 }, (_, i) => [W + (11 + i) * 1000, 10, 0] as [number, number, 0 | 1]),
    ...Array.from({ length: 6 }, (_, i) => [W + (15 + i) * 1000, 10 + i, 1] as [number, number, 0 | 1]),
    ...Array.from({ length: 4 }, (_, i) => [W + (21 + i) * 1000, 100 + i, 1] as [number, number, 0 | 1]),
  ];

  it('makes a safe id from the participant and title', () => {
    expect(v.viewing_id).toMatch(/^P1_sintel_\d{8}T\d{6}$/);
  });
  it('splits into play spans at pauses and seeks', () => {
    expect(playSpans(v).map((s) => [s.film_from, s.film_to])).toEqual([[0, 10], [10, 15], [100, 103]]);
  });
  it('maps both ways, and not across a pause or a seek', () => {
    expect(filmTimeAt(v, W + 4500)).toBeCloseTo(4.5);
    expect(filmTimeAt(v, W + 12_000)).toBeNull(); // paused
    expect(filmTimeAt(v, W + 20_500)).toBeNull(); // the seek happened in this second
    expect(wallAt(v, 12)).toBe(W + 17_000);
    expect(wallAt(v, 50)).toBeNull(); // skipped by the seek
  });
});
