/**
 * Study configuration, the same for every participant: model, effort, turn
 * limits, prompt version. Change values here, not inline.
 */
export const CONFIG = {
  /** Folder under prompts/ that is loaded. Freeze before the study (§5.4). */
  promptVersion: 'v0.7',

  /**
   * Pilot (movie-watching days). The site opens on a participant-ID screen and looks the ID up
   * in the first of these datasets the server has: the real pilot data, else the synthetic one
   * (memory-palace/tools/make_pilot_demo.py). ?ds= still opens any other dataset.
   */
  pilot: {
    datasets: ['pilot', 'pilot-demo'],
    /** most moments a person can plan for one reflection */
    maxPlanned: 4,
    /** planned count preselected on the "how many" screen */
    defaultPlanned: 2,
    /** from this moment on, each finished moment asks "Recall another one?" (study runs: after the last one only) */
    askAnotherFrom: 2,
    /**
     * Study design (within film): each reflection run is this many moments, half with the guide
     * (condition A, 'agent') and half on their own (condition B, 'self'), in a random order.
     */
    studyMoments: 4,
  },

  /** One model for every LLM call (agent turns, language check, turn check). */
  model: 'claude-opus-5-5',
  /**
   * Claude Opus 5.5 does not accept temperature/top_p, so the temperature is the
   * same for every session by construction. Depth is set with effort instead.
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
  maxAgentTurns: 10, // pilot: room to break the moment down with evidence (was 6; the person can still end early)
  /** Evidence cards the agent may show per session (v0.4: body data at most twice). */
  maxEvidenceCards: 4, // pilot: stills and signals carry the conversation (was 2)
  /** A reply that fails the turn check is regenerated this many times. */
  maxRegenerations: 1,
  wordLimit: 50,
  /** Tool-use rounds allowed inside one agent turn before we force a reply. */
  maxToolRoundsPerTurn: 4,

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

