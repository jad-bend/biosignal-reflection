import { describe, expect, it } from 'vitest';
import { chooseRefine, emotionHistory, emotionNote, emotionWordsIn, refineNote } from '../src/core/emotionWords';
import { createSession, type TurnLog } from '../src/core/session';
import { planTurn } from '../src/core/turnCheck';

const user = (i: number, text: string): TurnLog => ({ index: i, role: 'user', text, tool_calls: [], evidence_cards: [], correction: false, ts: '' });
const agent = (i: number, text: string, extra: Partial<TurnLog> = {}): TurnLog => ({ index: i, role: 'agent', text, tool_calls: [], evidence_cards: [], correction: false, ts: '', has_question: true, agent_turn: i, ...extra });
const session = (turns: TurnLog[], note = '') => {
  const s = createSession({ pid: 'P1', date: '2026-12-12', entry_point: 'reflect_today', llm_provider: 'scripted' });
  s.sketch_note = note;
  s.turns = turns;
  return s;
};

describe('emotion words (v0.8 steering)', () => {
  it('finds words and phrases in order, with family and level, a phrase hiding the words inside it', () => {
    const w = emotionWordsIn("I was on edge, then sad, and weird. Kind of heartbroken; it’s gross");
    expect(w.map((x) => x.word)).toEqual(['on edge', 'sad', 'weird', 'heartbroken', 'gross']);
    expect(w.map((x) => x.level)).toEqual(['specific', 'basic', 'vague', 'specific', 'specific']);
    expect(w[0].family).toBe('tension');
    expect(emotionWordsIn('The sadness was in the sad bits.').map((x) => x.word)).toEqual(['sad']); // forms count as one word
    expect(emotionWordsIn('Some worry, then I was worried.').map((x) => x.word)).toEqual(['worried']);
    expect(emotionWordsIn("low-level concern more than fear, not full dread, and I wasn't scared").map((x) => x.word)).toEqual(['concerned']);
    expect(emotionWordsIn('not scared at first, then scared').map((x) => x.word)).toEqual(['scared']);
    expect(emotionWordsIn('I felt sort of hopeful, then this sinking feeling').map((x) => [x.word, x.level])).toEqual([['hopeful', 'specific'], ['sinking', 'vague']]);
    expect(emotionWordsIn('a tiny bit of hope').map((x) => x.word)).toEqual(['hopeful']);
    expect(emotionWordsIn('He madeup a story about the lockout.')).toEqual([]);
  });

  it('tells their own words from words the guide used first', () => {
    const s = session([agent(0, 'Was it closer to dread or to tense waiting?'), user(1, 'Dread, yes. And lonely.')], 'It was intense');
    const h = emotionHistory(s);
    expect(h.own.map((w) => w.word)).toEqual(['intense', 'lonely']);
    expect(h.adopted.map((w) => w.word)).toEqual(['dread']);
    expect(emotionNote(s, 'Dread, yes. And lonely.')).toMatch(/Taken up from your earlier replies.*dread/);
  });

  it('asks "what kind" of a broad word first, then offers two specific options, then rotates angles', () => {
    const s = session([user(0, 'Sad.')]);
    expect(chooseRefine(s, emotionWordsIn('Sad.'))).toEqual({ word: 'sad', angle: 'kind' });
    s.turns.push(agent(1, 'What kind of sad?', { refine: { word: 'sad', angle: 'kind' } }), user(2, 'Just sad.'));
    const r = chooseRefine(s, emotionWordsIn('Just sad.'))!;
    expect(r.angle).toBe('options');
    expect(r.options).toHaveLength(2);
    expect(refineNote(r)).toMatch(/Feeling to sharpen: "sad" \(angle: options\)/);
    s.turns.push(agent(3, 'x', { refine: r }), user(4, 'More wistful'));
    const r2 = chooseRefine(s, emotionWordsIn('More wistful'))!;
    expect(r2.word).toBe('wistful');
    expect(r2.angle).toBe('cause');
  });

  it('offers options when a "what kind" was answered with another broad word', () => {
    const s = session([user(0, 'tense'), agent(1, 'What kind of tense?', { refine: { word: 'tense', angle: 'kind' } }), user(2, 'like nervous')]);
    expect(chooseRefine(s, emotionWordsIn('like nervous'))).toMatchObject({ word: 'nervous', angle: 'options' });
  });

  it('plans: feeling when none is named, refine when one is, offer on the second ask, detail after two refines', () => {
    const s = session([agent(0, 'Your heart stayed up. What happened?', { turn_plan: 'first' })]);
    expect(planTurn(s, 'He opened the door and walked into the dark kitchen.', null, false, { film: true }).plan).toBe('feeling');
    expect(planTurn(s, 'He opened the door and I felt a sick dread.', null, false, { film: true })).toMatchObject({ plan: 'refine', refine: { word: 'dread' } });
    s.turns.push(user(1, 'He opened the door.'), agent(2, 'What were you feeling?', { turn_plan: 'feeling' }));
    expect(planTurn(s, 'He walked into the kitchen and looked around.', null, false, { film: true })).toMatchObject({ plan: 'feeling', offer: true });
    s.turns.push(user(3, 'a sick dread'), agent(4, 'x', { turn_plan: 'refine', refine: { word: 'dread', angle: 'cause' } }), user(5, 'the music'), agent(6, 'y', { turn_plan: 'refine', refine: { word: 'dread', angle: 'contrast' } }));
    expect(planTurn(s, 'More dread than tension, I think.', null, false, { film: true }).plan).toBe('detail');
    expect(planTurn(s, 'idk', null, false, { film: true }).plan).toBe('cue'); // stuck: the cue ladder comes first
  });

  it('a short answer that names a feeling is not "stuck"', () => {
    const s = session([agent(0, 'q', { turn_plan: 'first' })]);
    expect(planTurn(s, 'idk', null, false, { film: true }).plan).toBe('cue');
    expect(planTurn(s, 'Dread, mostly.', null, false, { film: true }).plan).toBe('refine');
  });
});
