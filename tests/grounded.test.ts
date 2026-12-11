import { describe, expect, it } from 'vitest';
import { accuracyChange, accuracyProfile, accuracyWords } from '../src/core/accuracy';
import { CUE_LADDER, nextRung, stuckSignal } from '../src/core/cues';
import { createDemoStore } from '../src/core/demoData';
import { ScriptedProvider } from '../src/core/llm/scripted';
import { Orchestrator } from '../src/core/orchestrator';
import { createSession } from '../src/core/session';
import { fillSketch, N_POINTS, type Curve } from '../src/core/sketch';
import { loadPromptsFromDisk } from '../server/promptsNode';

const curve = (f: (x: number) => number): Curve => Array.from({ length: N_POINTS }, (_, i) => [i * 60, f(i / (N_POINTS - 1))]);

describe('accuracy profile (drawing vs record, part by part)', () => {
  // body: rises, peaks at 30%, stays up until 80%, ends calm
  const body = curve((x) => (x < 0.3 ? x / 0.3 : x < 0.8 ? 0.8 : 0.2));
  it('a good shape but a short intense part reads as duration neglect, not a wrong peak', () => {
    const sketch = curve((x) => (x < 0.3 ? x / 0.3 : x < 0.4 ? 0.8 : 0.2));
    const p = accuracyProfile(sketch, body);
    expect(p.peak.timing_error_min).toBeLessThanOrEqual(6);
    expect(p.intense_share.gap).toBeLessThan(-0.3);
    expect(accuracyWords(p, (s) => `${s / 60}m`).how_long_intense).toMatch(/lasts longer/);
  });

  it('skips a gap explained by moving when choosing what to talk about', () => {
    const sketch = curve((x) => (x > 0.85 ? 0.9 : x < 0.3 ? x / 0.3 : x < 0.8 ? 0.65 : 0.2));
    const moving = sketch.map((_, i) => i / (N_POINTS - 1) > 0.84);
    const plain = accuracyProfile(sketch, body);
    const masked = accuracyProfile(sketch, body, moving);
    expect(plain.focus!.from_sec).toBeGreaterThan(masked.focus!.from_sec);
    expect(masked.focus!.skipped_moving).toBe(true);
    expect(masked.moving.length).toBe(1);
  });

  it('measures whether the redraw moved toward the record', () => {
    const before = accuracyProfile(curve((x) => (x < 0.3 ? x / 0.3 : 0.2)), body);
    const after = accuracyProfile(curve((x) => (x < 0.3 ? x / 0.3 : x < 0.75 ? 0.75 : 0.2)), body);
    const c = accuracyChange(before, after);
    expect(c.intense_share).toBeGreaterThan(0);
    expect(c.overall).toBeGreaterThan(0);
    expect(c.shape!).toBeGreaterThan(0);
  });
});

describe('cue ladder', () => {
  it('notices when someone is stuck, and not when they are talking', () => {
    expect(stuckSignal("I don't really remember")).toMatch(/remember/);
    expect(stuckSignal('fine')).toBe('vague reply');
    expect(stuckSignal('not sure tbh')).toBeTruthy();
    expect(stuckSignal('I was nervous at first, then it got easier once she smiled.')).toBeNull();
  });
  it('goes least suggestive first, skips the body without a record, and stops', () => {
    expect(nextRung([], { hasBody: true })).toBe('invite');
    expect(nextRung(['invite', 'context'], { hasBody: true })).toBe('body');
    expect(nextRung(['invite', 'context'], { hasBody: false })).toBe('senses');
    expect(nextRung([...CUE_LADDER], { hasBody: true })).toBe('stop');
  });

  it('the orchestrator logs each cue and the detail in each reply', async () => {
    const store = createDemoStore();
    const prompts = loadPromptsFromDisk();
    const s = createSession({ pid: 'P2026', date: '2019-12-06', entry_point: 'episode_tab', llm_provider: 'scripted', precedent_mode: 'none' });
    const o = new Orchestrator(s, { llm: new ScriptedProvider(), store, prompts });
    const ep = store.listEpisodes('P2026', '2019-12-06')[0];
    o.pickEpisode(ep.id);
    o.submitSketch({ sketch: fillSketch(ep, new Array(N_POINTS).fill(0.3)), note: 'A meeting.', valence: 3, redraws: 0, time_ms: 1 });
    await o.submitTrust('between', 1);
    await o.agentTurn();
    for (let i = 0; i < 4 && !s.chat_closed; i++) await o.userMessage("I don't really remember");
    const cues = s.turns.flatMap((t) => (t.cue ? [t.cue.rung] : []));
    expect(cues[0]).toBe('invite');
    // in ladder order, never skipping back
    expect(cues.map((r) => CUE_LADDER.indexOf(r))).toEqual([...cues.map((r) => CUE_LADDER.indexOf(r))].sort((a, b) => a - b));
    expect(s.turns.filter((t) => t.role === 'user').every((t) => t.details)).toBe(true);
    if (s.body_curve) expect(s.accuracy_before).not.toBeNull();
  });
});
