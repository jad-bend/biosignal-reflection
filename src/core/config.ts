/**
 * Study configuration. Everything here is identical across conditions (§4):
 * model, effort, turn limits, prompt version. Change values here, not inline.
 */
export const CONFIG = {
  /** Folder under prompts/ that is loaded. Freeze before the study (§5.4). */
  promptVersion: 'v0.4',

  /** One model for every LLM call (agent turns, classifier, tie-break). */
  model: 'claude-opus-5-5',
  /**
   * Claude Opus 5.5 does not accept temperature/top_p, so "same temperature"
   * across conditions holds by construction. Depth is set with effort instead.
   */
  agentEffort: 'medium' as const,
  classifierEffort: 'low' as const,
  /**
   * Server-side refusal fallback: if the model declines a turn, the API re-runs
   * it on a fallback model inside the same call. The model that actually served
   * each turn is logged (turn.model), so these turns can be flagged in analysis.
   */
  useServerFallback: true,

  /** §3 step 3 */
  /** Agent replies per session, reflection-only and closing replies included (v0.4). */
  maxAgentTurns: 8,
  /** Evidence cards the agent may show per session (v0.4: body data at most twice). */
  maxEvidenceCards: 2,
  /** A reply that fails the turn check is regenerated this many times. */
  maxRegenerations: 1,
  wordLimit: 50,
  /** Tool-use rounds allowed inside one agent turn before we force a reply. */
  maxToolRoundsPerTurn: 4,

  /** §4 open decision: third route that skips the chat when recall is already accurate. */
  enableNoneRoute: false,

  /** §5.2 router thresholds. Intensities are on 0..1; valence on the 1..5 feeling scale. */
  router: {
    intensityGapThreshold: 0.2,
    valenceThreshold: 1.5,
    /** "none" route only: max |gap| and |valence gap| to count as already accurate. */
    accurateGap: 0.1,
  },

  /** §5.1 selector: transparent weighted sum over features in 0..1. */
  selector: {
    topK: 3,
    weights: {
      arousal_peak: 0.3,
      recall_gap: 0.3,
      negativity: 0.2,
      duration: 0.1,
      has_people: 0.1,
    },
    /**
     * 'full' follows the handoff ("Your body was very activated here, and you
     * remembered it as calm"). 'neutral' avoids hinting at the direction of the
     * gap before solo recall (see README, "Open questions").
     */
    /** 'neutral' (default): reasons never hint at the direction of a gap, so the solo recall stays a clean baseline. */
    reasonStyle: 'neutral' as 'full' | 'neutral',
  },
} as const;

export type Mode = 'emotion' | 'reasoning';
export type Route = Mode | 'none';
export type Condition = 'routed' | 'switching';
