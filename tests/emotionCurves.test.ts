import { describe, expect, it } from 'vitest';
import { createDemoStore } from '../src/core/demoData';
import { ScriptedProvider } from '../src/core/llm/scripted';
import { Orchestrator } from '../src/core/orchestrator';
import { mapEmotion, type PalaceDay } from '../src/core/palace';
import { createSession } from '../src/core/session';
import { describeEmotionGap, divergence, emotionCurve, fillSketch, N_POINTS } from '../src/core/sketch';
import { executeTool } from '../src/core/tools';
import type { EmotionEstimate, MemoryStore } from '../src/core/types';
import { loadPromptsFromDisk } from '../server/promptsNode';

const prompts = loadPromptsFromDisk();
const FRI = 'P2026-2019-12-06';
const EP = `${FRI}-e5`;

/** The demo store with an emotion estimate on every minute of the day (1..5 scale). */
function withEmotion(arousal: number, valence: number, personal = true): MemoryStore {
  const base = createDemoStore();
  const st = Object.create(base) as MemoryStore;
  st.getDaySignals = (p, d) => {
    const s = base.getDaySignals(p, d);
    if (!s) return s;
    const emotion: EmotionEstimate = {
      arousal: s.hr.map(() => arousal),
      valence: s.hr.map(() => (personal ? valence : NaN)),
      personal,
      trust: { arousal: 'a little better than chance for this person', valence: personal ? 'a little better than chance for this person' : 'not estimated' },
      models: 'personal/P2026/arousal_7class.lr.json',
    };
    return { ...s, emotion };
  };
  return st;
}

const bins = (v: number) => new Array<number | null>(N_POINTS).fill(v);

describe('emotion estimate from processing (palace mapping)', () => {
  const day0 = 1740931200;
  const day = (personal: boolean): PalaceDay => ({
    date: '2025-03-03', day_start: day0, tz_offset_min: 0, episodes: [], signals: {},
    emotion_est: {
      // each sample is the end of its minute
      samples: [[day0 + 600, 3.5, 2], [day0 + 660, 4, 2.5]],
      accuracy: { arousal: { plain: 'a little better than chance' }, valence: { plain: 'about chance' } },
      model: { arousal: { file: 'personal/HYUNG/arousal_7class.lr.json' }, valence: { file: 'personal/HYUNG/valence_7class.lr.json' } },
      personal_model: personal ? { pid: 'HYUNG' } : null,
    },
  });

  it('puts each sample on the minute it ends, and keeps valence only from the person\'s own models', () => {
    const own = mapEmotion(day(true))!;
    expect([own.arousal[9], own.arousal[10]]).toEqual([3.5, 4]);
    expect([own.valence[9], own.valence[10]]).toEqual([2, 2.5]);
    expect(own.personal).toBe(true);
    expect(own.models).toContain('personal/HYUNG');
    const general = mapEmotion(day(false))!;
    expect(general.arousal[9]).toBe(3.5);
    expect(general.valence.every((v) => Number.isNaN(v))).toBe(true);
    expect(general.trust.valence).toMatch(/not estimated/);
  });
});

describe('emotion curves and the two lines', () => {
  it('maps the 1..5 estimate onto 0..1 over the moment, and needs half the minutes', () => {
    const st = withEmotion(4, 2);
    const ep = st.getEpisode(EP)!;
    const sig = st.getDaySignals(ep.participantId, ep.date);
    const a = emotionCurve(ep, sig, 'arousal')!;
    expect(a.curve).toHaveLength(N_POINTS);
    expect(a.curve.every(([, v]) => v === 0.75)).toBe(true);
    expect(a.personal).toBe(true);
    expect(emotionCurve(ep, sig, 'valence')!.curve[0][1]).toBe(0.25);
    expect(emotionCurve(ep, withEmotion(4, 2, false).getDaySignals(ep.participantId, ep.date), 'valence')).toBeNull();
    expect(emotionCurve(ep, createDemoStore().getDaySignals(ep.participantId, ep.date), 'arousal')).toBeNull();
  });

  it('says which way a line differs from its estimate, in plain words', () => {
    const st = withEmotion(4, 2);
    const ep = st.getEpisode(EP)!;
    const est = emotionCurve(ep, st.getDaySignals(ep.participantId, ep.date), 'valence')!.curve;
    const above = describeEmotionGap(ep, divergence(fillSketch(ep, bins(0.9)), est), 'valence');
    expect(above).toMatch(/unpleasant-to-pleasant line/);
    expect(above).toMatch(/more pleasant/);
    expect(describeEmotionGap(ep, divergence(fillSketch(ep, bins(0.26)), est), 'valence')).toMatch(/follows the estimate from your heart closely/);
    expect(above).not.toMatch(/arousal|valence|model/);
  });

  it('asks for two lines when there is an estimate, compares each, and tells the guide', async () => {
    const st = withEmotion(4.5, 2);
    const s = createSession({ pid: 'P2026', date: '2019-12-06', entry_point: 'episode_tab', llm_provider: 'scripted' });
    const o = new Orchestrator(s, { llm: new ScriptedProvider(), store: st, prompts });
    o.pickEpisode(EP);
    expect(s.sketch_scale).toBe('arousal');
    const ep = st.getEpisode(EP)!;
    o.submitSketch({ sketch: fillSketch(ep, bins(0.2)), valenceSketch: fillSketch(ep, bins(0.85)), note: '', valence: 4, redraws: 0, time_ms: 1 });
    expect(s.emotion_curves?.personal).toBe(true);
    expect(s.emotion_compare_before?.arousal?.divergence.mean_signed_gap).toBeLessThan(0);
    expect(s.emotion_compare_before?.valence?.divergence.mean_signed_gap).toBeGreaterThan(0);
    expect(s.emotion_plain).toMatch(/calm-to-excited line.*calmer/);
    expect(s.emotion_plain).toMatch(/unpleasant-to-pleasant line.*more pleasant/);
    // the first line is still compared with the heart-rate record, as before
    expect(s.divergence_before).not.toBeNull();

    const recall = executeTool('get_solo_recall', { session_id: s.session_id }, st, s).output as { emotion_lines: { whose_models: string; valence: { their_line: unknown[]; estimate_from_heart: unknown[] } } };
    expect(recall.emotion_lines.whose_models).toMatch(/their own/);
    expect(recall.emotion_lines.valence.their_line.length).toBeGreaterThan(0);
    expect(recall.emotion_lines.valence.estimate_from_heart.length).toBeGreaterThan(0);

    await o.submitTrust('between', 1);
    o.rateRecall('reveal', 4, 4, 1);
    await o.agentTurn();
    const start = String(s.api_transcript[0].content);
    expect(start).toMatch(/Two lines/);
    expect(start).toMatch(/chosen for them by testing on their own earlier ratings/);
    expect(start).toMatch(/unpleasant-to-pleasant line/);
    expect(start).toMatch(/Against the heart-rate record alone/);

    o.finishChat();
    o.rateRecall('chat', 4, 4, 1);
    o.submitRevision({ sketch: fillSketch(ep, bins(0.7)), valenceSketch: fillSketch(ep, bins(0.3)), valence: 3, description: 'It was tense.', redraws: 0, time_ms: 1 });
    expect(s.sketch_valence_after).toHaveLength(N_POINTS);
    expect(s.emotion_compare_after?.arousal?.divergence.mean_abs_gap).toBeLessThan(s.emotion_compare_before!.arousal!.divergence.mean_abs_gap);
  });

  it('keeps one line of intensity without an estimate', () => {
    const st = createDemoStore();
    const s = createSession({ pid: 'P2026', date: '2019-12-06', entry_point: 'episode_tab', llm_provider: 'scripted' });
    const o = new Orchestrator(s, { llm: new ScriptedProvider(), store: st, prompts });
    o.pickEpisode(EP);
    expect(s.sketch_scale).toBe('intensity');
    o.submitSketch({ sketch: fillSketch(st.getEpisode(EP)!, bins(0.2)), note: '', valence: 4, redraws: 0, time_ms: 1 });
    expect(s.emotion_curves).toBeNull();
    expect(s.emotion_plain).toBeNull();
  });
});
