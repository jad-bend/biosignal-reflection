/**
 * Study configuration. Everything here is identical across conditions (§4):
 * model, effort, turn limits, prompt version. Change values here, not inline.
 */
export const CONFIG = {
  /** Folder under prompts/ that is loaded. Freeze before the study (§5.4). */
  promptVersion: 'v0.5',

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
  /** Agent replies per session, reflection-only and closing replies included (flow v3: 6). */
  maxAgentTurns: 6,
  /** Evidence cards the agent may show per session (v0.4: body data at most twice). */
  maxEvidenceCards: 2,
  /** A reply that fails the turn check is regenerated this many times. */
  maxRegenerations: 1,
  wordLimit: 50,
  /** Tool-use rounds allowed inside one agent turn before we force a reply. */
  maxToolRoundsPerTurn: 4,

  /** §4 open decision: third route that skips the chat when recall is already accurate. */
  enableNoneRoute: false,

  /** §5.2 router thresholds. Sketch gaps are on 0..1; valence on the 1..5 feeling scale. */
  router: {
    /** flow v3: mean signed gap (sketch − body) at or beyond ±this decides the route by rule */
    sketchGapThreshold: 0.1,
    valenceThreshold: 1.5,
    /** "none" route only: max |gap| and |valence gap| to count as already accurate. */
    accurateGap: 0.1,
  },

  /** §5.1 selector: transparent weighted sum over features in 0..1. */
  selector: {
    topK: 3,
    /**
     * Recall distortion (remembered vs in the moment) is what the reflection targets, so it
     * weighs most. On real data (DAPPER) arousal had dominated: 46% of the score at 0.3.
     */
    weights: {
      arousal_peak: 0.25,
      recall_gap: 0.35,
      negativity: 0.2,
      duration: 0.1,
      has_people: 0.1,
    },
    /**
     * Which moments can be suggested: long enough to draw, short enough to be one moment, and
     * with a body record the reveal can show (see isSuggestible). Moments with both an
     * in-the-moment check-in and a night recall are ranked first.
     */
    minMinutes: 15,
    maxMinutes: 120,
    /**
     * 'tease' (flow v3, default): short reasons that make the moment worth a look
     * without explaining it, different for each suggestion. 'full' follows the
     * original handoff ("Your body was very activated here, and you remembered it as calm").
     */
    reasonStyle: 'tease' as 'full' | 'tease',
  },
} as const;

export type Mode = 'emotion' | 'reasoning';
export type Route = Mode | 'none';
export type Condition = 'routed' | 'switching';
