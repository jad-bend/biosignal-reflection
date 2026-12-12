import { describe, expect, it } from 'vitest';
import { createSession, shuffledConditions } from '../src/core/session';
import { clockOf, cutUrl, executeTool, filmSeconds } from '../src/core/tools';
import { asksDirectly, asksToSee, forgotScene, planTurn } from '../src/core/turnCheck';
import type { Episode, MemoryStore } from '../src/core/types';

const ep: Episode = {
  id: 'P-2026-12-11-film1-e01', participantId: 'P', date: '2026-12-11', start: '10:17', end: '10:24',
  title: 'A moment', activity: '', place: '', people: [], kind: 'leisure', source: 'detected', description: '', descriptionGenerated: false,
  keyframes: [{ time: '10:18:00', src: '/k0.jpg' }, { time: '10:21:00', src: '/k1.jpg' }],
  filmPosition: { start_s: 1047, end_s: 1485 }, clip: '/clip.mp4', canCut: true,
};
const store = { getEpisode: (id: string) => (id === ep.id ? ep : undefined), getDaySignals: () => undefined } as unknown as MemoryStore;
const card = (input: Record<string, unknown>, s = withAccount()) =>
  executeTool('show_evidence_card', { episode_id: ep.id, frame_index: null, at: null, ...input }, store, s);
function withAccount() {
  const s = createSession({ pid: 'P', date: ep.date, entry_point: 'reflect_today', llm_provider: 'scripted' });
  s.episode_id = ep.id;
  s.sketch_note = 'The two of them argued and I felt tense.';
  return s;
}

describe('film times', () => {
  it('reads and writes m:ss and h:mm:ss', () => {
    expect(filmSeconds('17:27')).toBe(1047);
    expect(filmSeconds('1:02:03')).toBe(3723);
    expect(filmSeconds('nope')).toBeNull();
    expect(clockOf(1047)).toBe('17:27');
    expect(clockOf(3723)).toBe('1:02:03');
    expect(cutUrl(ep, 'clip', 1100)).toBe('/api/pilot/cut?pid=P&date=2026-12-11&eid=P-2026-12-11-film1-e01&kind=clip&at=1100&dur=20');
  });
});

describe('the agent cuts the film', () => {
  it('cuts a still or a clip at a film time inside the moment', () => {
    expect(card({ type: 'frame', at: '18:20' }).card).toMatchObject({ type: 'frame', at_s: 1100 });
    expect(card({ type: 'clip', at: '18:20' }).card).toMatchObject({ type: 'clip', at_s: 1100 });
    expect(card({ type: 'clip' }).card).toEqual({ type: 'clip', episode_id: ep.id, source: 'the film' });
  });

  it('refuses times outside the moment, bad times, and films it cannot cut', () => {
    expect(card({ type: 'frame', at: '2:00' }).is_error).toBe(true);
    expect(card({ type: 'clip', at: 'later' }).is_error).toBe(true);
    ep.canCut = false;
    try {
      expect(card({ type: 'frame', at: '18:20' }).is_error).toBe(true);
      expect(card({ type: 'frame', frame_index: 1 }).card).toMatchObject({ type: 'frame', frame_index: 1 });
    } finally {
      ep.canCut = true;
    }
  });

  it('waits for their own account first', () => {
    const s = withAccount();
    s.sketch_note = '';
    expect(card({ type: 'clip' }, s).is_error).toBe(true);
  });
});

describe('study conditions (within film)', () => {
  it('gives 2 agent and 2 self moments in a random order', () => {
    const seen = new Set<string>();
    for (let k = 0; k < 200; k++) {
      const c = shuffledConditions(4);
      expect(c.filter((x) => x === 'agent')).toHaveLength(2);
      expect(c.filter((x) => x === 'self')).toHaveLength(2);
      seen.add(c.join(','));
    }
    expect(seen.size).toBe(6); // all orders occur
    expect(shuffledConditions(3).length).toBe(3);
  });
});

describe('film moments: not remembering, or asking to see it', () => {
  it('recognises both, typos included, and not ordinary talk', () => {
    expect(forgotScene('i dont even reemmber the scene not sure which we are talking about')).toBe(true);
    expect(forgotScene("I can't recall it")).toBe(true);
    expect(forgotScene('not sure which scene this is')).toBe(true);
    expect(forgotScene('I remember the boy getting shot')).toBe(false);
    expect(asksToSee('can u pull it up')).toBe(true);
    expect(asksToSee('show me the scene')).toBe(true);
    expect(asksToSee('it was a sad scene')).toBe(false);
    expect(asksDirectly('can u pull it up')).toBe(true);
  });

  it('plans a detail reply (evidence allowed) in a film moment when they ask to see it or cannot place it', () => {
    const s = withAccount();
    const agent = (i: number) => ({ index: i, role: 'agent' as const, text: 'What do you notice?', tool_calls: [], evidence_cards: [], correction: false, ts: '', has_question: true, agent_turn: i });
    s.turns = [agent(0), { ...agent(1), role: 'user' as const, text: 'hm' }, agent(2)];
    expect(planTurn(s, 'can u pull it up', null, false, { film: true }).plan).toBe('detail');
    expect(planTurn(s, 'i dont even remember the scene', null, false, { film: true }).plan).toBe('detail');
    expect(planTurn(s, 'it was gut wrenching', null, false, { film: true }).plan).not.toBe('distress');
  });
});
