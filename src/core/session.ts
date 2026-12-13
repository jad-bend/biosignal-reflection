/**
 * The research record (§7). One per session; saved after every change, so
 * incomplete sessions are kept. Field names follow the handoff; extra fields
 * are additive.
 */
import type { AccuracyChange, AccuracyProfile } from './accuracy';
import { CONFIG } from './config';
import type { CueRung } from './cues';
import type { ApiMessage } from './llm/types';
import type { PatternReport } from './patternAgent';
import type { Fit, Precedent, PrecedentMode } from './patterns';
import type { PickResult } from './pickAgent';
import type { RecallMatch } from './recallMatch';
import type { ClaimCheck, DetailScore } from './recallMeasures';
import type { PolicyFeatures, TextFlags, TrustChoice } from './policy';
import type { Curve, Dim, Divergence } from './sketch';
import type { RefineAsk } from './emotionWords';
import type { ReplyMove, TurnCheck, TurnPlan, ValidationMove } from './turnCheck';
import type { ScoredEpisode } from './selector';
import type { SignalsSummary } from './signals';
import type { AffectReport } from './types';

/** Remember · Pick · Sketch · Reveal · Talk · Revise ('final' is the last view of Revise). 'recall' only when starting from Reflect on today. */
/**
 * Pilot A/B (within-person): 'agent' = the reflection guide talks it through with the evidence;
 * 'self' = no guide: they re-watch the clip and look at the same evidence on their own.
 */
export type ReviewMode = 'agent' | 'self';

/** Where the two 7-point recall questions are asked: when the reveal, the chat (or look back) and the second recall end. */
export type RatedPhase = 'reveal' | 'chat' | 'revise';
/** granular: semantic granularity (recalled what happened in more detail); emotional: emotional vocabulary granularity
 * (described the feeling in more specific words). Sessions saved before the split have no emotional, and their
 * granular asked "more granularly (i.e. more detailed)". */
export interface RecallRating { accurate: number; granular: number; emotional?: number; time_ms: number; ts: string }

/** n moments, half 'agent' and half 'self' (an odd one out is a coin flip), in a random order. */
export function shuffledConditions(n: number, rand: () => number = Math.random): ReviewMode[] {
  const half = Math.floor(n / 2);
  const odd: ReviewMode[] = n % 2 ? [rand() < 0.5 ? 'agent' : 'self'] : [];
  const out: ReviewMode[] = [...Array<ReviewMode>(half).fill('agent'), ...Array<ReviewMode>(half).fill('self'), ...odd];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export type Step = 'recall' | 'pick' | 'sketch' | 'reveal' | 'chat' | 'revise' | 'final' | 'done' | 'crisis';

export interface Scales {
  feeling: number;
  energy: number;
  positive: number;
  negative: number;
}

export interface ToolCallLog {
  name: string;
  input: unknown;
  output: unknown;
  is_error: boolean;
  ts: string;
}

export type CardType = 'heart_rate' | 'skin_conductance' | 'movement' | 'checkin' | 'night_recall' | 'precedent' | 'frame' | 'clip';

export interface EvidenceCardLog {
  type: CardType;
  episode_id: string;
  /** "in-the-moment check-in" | "body sensor (Ring)" | … */
  source: string;
  /** frame cards: which still of the moment (0 = earliest) */
  frame_index?: number;
  /** frame/clip cards the agent cut itself: the film time (seconds) it chose */
  at_s?: number;
  ts: string;
}

export interface TurnLog {
  index: number;
  role: 'agent' | 'user' | 'system';
  text: string;
  tool_calls: ToolCallLog[];
  evidence_cards: EvidenceCardLog[];
  /** user turns: this was a "That's not right" correction */
  correction: boolean;
  /** user correction → index of the agent turn being corrected */
  corrects_turn?: number;
  /** agent turns: the person later marked this turn as not right */
  corrected_by_user?: boolean;
  ts: string;
  // ---- agent-turn diagnostics ----
  model?: string;
  stop_reason?: string | null;
  latency_ms?: number;
  usage?: { input_tokens: number; output_tokens: number }[];
  word_count?: number;
  question_count?: number;
  /** numbers in the reply that appear in no tool result or user message */
  ungrounded_numbers?: string[];
  /** 1-based agent reply number */
  agent_turn?: number;
  /** v0.4 reply type chosen in code before the reply, and why */
  turn_plan?: TurnPlan;
  plan_reason?: string;
  /** v0.4 to v0.7: main validation move in the reply (from the turn check) */
  validation_move?: ValidationMove;
  /** v0.8: what the reply's question mainly asked for (from the turn check) */
  move?: ReplyMove;
  /** v0.8 refine replies: the feeling word code chose to sharpen, and the angle (and any words offered) */
  refine?: RefineAsk;
  has_question?: boolean;
  /** v0.4 turn check on the reply that was shown */
  check?: TurnCheck | null;
  /** v0.4 drafts that failed the check and were regenerated (not shown to the person) */
  regenerated?: Array<{ text: string; problems: string[] }>;
  /** user turns: the person pressed "Ready to remember it again" (asks for the closing reply) */
  ready_signal?: boolean;
  /** agent turns: the cue-ladder nudge this reply was given (the person seemed stuck), and why */
  cue?: { rung: CueRung; why: string };
  /** film moments: this reply was told to bring the scene back (they could not place it, or asked to see it) */
  scene_help?: boolean;
  /** agent turns: which agent wrote it (pilot: the single agent, or the classic guide when it failed: single_error) */
  agent?: 'single' | 'classic';
  single_error?: string;
  // ---- user-turn diagnostics ----
  /** user turns: detail count on this message (heuristic, instant), to see whether cues brought back more */
  details?: DetailScore;
  /** language check on this user message (distress → next reply is validation only; other flags logged) */
  text_flags?: TextFlags;
  error?: string;
}

export interface SessionRecord {
  session_id: string;
  pid: string;
  /** day the session was opened on */
  date: string;
  entry_point: 'reflect_today' | 'episode_tab';
  episode_id: string | null;
  suggested_episodes: Array<Pick<ScoredEpisode, 'id' | 'score' | 'rank' | 'features' | 'raw' | 'reason'>>;
  user_override: boolean;
  step: Step;
  // ---- agentic layer (v0.6) ----
  /** what they listed from memory before anything was shown */
  free_recall: { entries: string[]; time_ms: number } | null;
  /** their list matched to the day's moments: remembered, missed, unrecorded */
  recall_match: RecallMatch | null;
  /** patterns from their earlier days, chosen by the pattern agent (or code) */
  patterns: PatternReport | null;
  /** the pick agent's choice, its reason, and its steps (the rule's pick is logged as the baseline) */
  pick: PickResult | null;
  /** study manipulation: the earlier moment set beside the chosen one */
  precedent_mode: PrecedentMode;
  /** the earlier moment for the episode actually reflected on (null in 'none', or if there's none) */
  precedent: Precedent | null;
  /** does the moment fit or break each pattern shown? ('breaks' moments are the key test) */
  pattern_fit: Array<{ pattern_id: string; fit: Fit }> | null;
  /**
   * Pilot: one reflection run covers several moments, one session each. `index` is 1-based,
   * `planned` the number the person chose at the start, `exclude` the moments already chosen
   * earlier in the run. Remember (free recall) happens once, in the run's first session; later
   * sessions carry its list and patterns over.
   */
  run?: { id: string; index: number; planned: number; exclude: string[]; conditions?: ReviewMode[] };
  /** pilot A/B condition (absent in older sessions = 'agent') */
  review_mode?: ReviewMode;
  /** when they played the clip of the whole moment (either condition) */
  clip_plays?: string[];
  /** condition 'self': what they did on the review page instead of the conversation */
  self_review?: { time_ms: number; clip_plays: number; plays: Array<{ what: string; ts: string }> };
  /** names the person gave patterns, in their own words (recorded by the guide) */
  pattern_names: Array<{ pattern_id: string; name: string; agent_turn: number; ts: string }>;
  /** pilot: what the single agent learnt about the person after the chat (also saved to their profile) */
  insight?: { insight: string; their_words: string; about: string; model: string | null; seconds: number } | { error: string };
  /** claim check and detail score on the blurb (before the reveal) and on the rewrite */
  claims_before: ClaimCheck | null;
  claims_after: ClaimCheck | null;
  details_before: DetailScore | null;
  details_after: DetailScore | null;
  /** drawing vs body record, part by part (shape, peak, end, how long intense, moving), before and after */
  accuracy_before: AccuracyProfile | null;
  accuracy_after: AccuracyProfile | null;
  /** per part, + = the redraw moved toward the record */
  accuracy_change: AccuracyChange | null;
  // ---- flow v3 §6 ----
  /** drawn before seeing any body data, 60 points [t_sec, 0..1] */
  sketch_before: Curve | null;
  sketch_after: Curve | null;
  body_curve: Curve | null;
  /** where "your usual" sits on the 0..1 scale, and how the curve was scaled */
  body_curve_meta: { usual: number; uses_skin: boolean; scale: { lo: number; hi: number; smoothing_min: number } } | null;
  divergence_before: Divergence | null;
  divergence_after: Divergence | null;
  /** the plain sentence shown under the reveal chart (and given to the guide) */
  divergence_plain: string | null;
  /**
   * Pilot: what the first line measures. 'arousal' (calm … excited) when the emotion models have an estimate for the
   * moment, and then a second line, valence (unpleasant … pleasant), is drawn too; 'intensity' (calm … very intense)
   * otherwise. Set when the moment is picked (it says only whether an estimate exists, nothing about it).
   */
  sketch_scale?: 'arousal' | 'intensity';
  /** pilot: the unpleasant … pleasant line, 60 points [t_sec, 0..1], drawn before and on the second recall */
  sketch_valence_before?: Curve | null;
  sketch_valence_after?: Curve | null;
  /** pilot: the emotion models' estimates over the moment on 0..1, shown beside the lines (and the heart-rate record) */
  emotion_curves?: EmotionCurves | null;
  /** pilot: each line vs its estimate, before and after */
  emotion_compare_before?: EmotionCompare | null;
  emotion_compare_after?: EmotionCompare | null;
  /** pilot: the plain sentences under the two charts, joined (also given to the guide) */
  emotion_plain?: string | null;
  /** the optional note under the sketch */
  sketch_note: string;
  /** Feeling, 1 unpleasant … 5 pleasant, rated with the sketch */
  valence_before: number | null;
  /** the same feeling rating, given again when they recall the moment a second time (from scratch) */
  valence_after?: number | null;
  trust_choice: TrustChoice | null;
  trust_choice_after: TrustChoice | null;
  description_before: string | null;
  description_after: string | null;
  description_diff: { added: string; removed: string } | null;
  interaction: { sketch_redraws: number; time_on_sketch_ms: number; time_on_reveal_ms: number; revise_redraws: number; time_on_revise_ms: number };
  // ----
  /** v0.6: what the reveal produced (sketch gap, feeling vs check-in, trust choice, language check on the note), for analysis */
  reveal_features: PolicyFeatures | null;
  turns: TurnLog[];
  evidence: {
    checkin: AffectReport | null;
    night_recall: AffectReport | null;
    signals_summary: SignalsSummary | null;
  } | null;
  /** v0.4: the closing summary was given; no more chat replies */
  chat_closed: boolean;
  completed: boolean;
  ended_reason: 'completed' | 'crisis' | null;
  safety: { flagged: boolean; source: 'free_recall' | 'sketch_note' | 'chat' | 'description' | 'agent_tool'; match: string; ts: string } | null;
  prompt_version: string;
  model: string;
  llm_provider: 'live' | 'scripted';
  started_at: string;
  updated_at: string;
  /** when each step began (time on task per step, the same for both conditions: chat time = revise.ts - chat.ts) */
  step_log?: Array<{ step: string; ts: string }>;
  /**
   * The 7-point questions (1 not at all … 7 very much) asked when a phase ends: whether the reflection helped them recall
   * the event more accurately, what happened in more detail (semantic granularity), and how they felt in more specific
   * words (emotional vocabulary granularity). Phases: after the reveal, after the chat (or
   * look back, in condition 'self'), after the second recall. time_ms is time on the questions (the reveal's falls
   * inside the chat step in step_log).
   */
  recall_ratings?: Partial<Record<RatedPhase, RecallRating>>;
  /** the user model version (agent/usermodel.py) the guide's replies saw; null = none yet */
  user_model_seen?: number | null;
  /** raw API transcript (thinking blocks included) for exact replay */
  api_transcript: ApiMessage[];
}

/** The emotion models' estimates for the moment (see sketch.ts emotionCurve). */
export interface EmotionCurves {
  arousal: Curve | null;
  valence: Curve | null;
  /** the participant's own models */
  personal: boolean;
  /** how far to trust each, in plain words */
  trust: { arousal: string; valence: string };
  /** share of the moment's minutes with an estimate */
  coverage: number;
}

/** One line vs its estimate: the gap measures, the part-by-part accuracy, and the sentence shown. */
export type EmotionCompare = Partial<Record<Dim, { divergence: Divergence; accuracy: AccuracyProfile; plain: string }>>;

export function newSessionId(pid: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${pid}-${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${rand}`;
}

export function createSession(args: {
  pid: string;
  date: string;
  entry_point: SessionRecord['entry_point'];
  llm_provider: SessionRecord['llm_provider'];
  model?: string;
  precedent_mode?: PrecedentMode;
  review_mode?: ReviewMode;
  run?: SessionRecord['run'];
}): SessionRecord {
  const now = new Date().toISOString();
  return {
    session_id: newSessionId(args.pid),
    pid: args.pid,
    date: args.date,
    entry_point: args.entry_point,
    episode_id: null,
    suggested_episodes: [],
    user_override: false,
    step: args.entry_point === 'reflect_today' ? 'recall' : 'pick',
    free_recall: null,
    recall_match: null,
    patterns: null,
    pick: null,
    precedent_mode: args.precedent_mode ?? 'none',
    precedent: null,
    pattern_fit: null,
    ...(args.run ? { run: args.run } : {}),
    review_mode: args.review_mode ?? 'agent',
    pattern_names: [],
    claims_before: null,
    claims_after: null,
    details_before: null,
    details_after: null,
    accuracy_before: null,
    accuracy_after: null,
    accuracy_change: null,
    sketch_before: null,
    sketch_after: null,
    body_curve: null,
    body_curve_meta: null,
    divergence_before: null,
    divergence_after: null,
    divergence_plain: null,
    sketch_scale: 'intensity',
    sketch_valence_before: null,
    sketch_valence_after: null,
    emotion_curves: null,
    emotion_compare_before: null,
    emotion_compare_after: null,
    emotion_plain: null,
    sketch_note: '',
    valence_before: null,
    trust_choice: null,
    trust_choice_after: null,
    description_before: null,
    description_after: null,
    description_diff: null,
    interaction: { sketch_redraws: 0, time_on_sketch_ms: 0, time_on_reveal_ms: 0, revise_redraws: 0, time_on_revise_ms: 0 },
    reveal_features: null,
    turns: [],
    evidence: null,
    chat_closed: false,
    completed: false,
    ended_reason: null,
    safety: null,
    prompt_version: CONFIG.promptVersion,
    model: args.model ?? CONFIG.model,
    llm_provider: args.llm_provider,
    started_at: now,
    updated_at: now,
    api_transcript: [],
  };
}

export const agentTurns = (s: SessionRecord) => s.turns.filter((t) => t.role === 'agent');

/** The phase whose ratings are still owed; the next step's screen waits for them (so a reload asks again). */
export function pendingRating(s: SessionRecord): RatedPhase | null {
  const r = s.recall_ratings ?? {};
  if (s.step === 'chat' && !r.reveal) return 'reveal';
  if (s.step === 'revise' && !r.chat) return 'chat';
  if (s.step === 'final' && !r.revise) return 'revise';
  return null;
}

/** Every top-level field the handoff's §7 record and flow v3 §6 list (v0.6: no condition, route, routing or disclosure). Used by tests and the simulator. */
export const SPEC_FIELDS = [
  'session_id', 'pid', 'episode_id', 'suggested_episodes', 'user_override', 'reveal_features', 'turns', 'evidence',
  'completed', 'prompt_version', 'model',
  'sketch_before', 'sketch_after', 'body_curve', 'divergence_before', 'divergence_after', 'valence_before', 'trust_choice',
  'trust_choice_after', 'description_before', 'description_after', 'description_diff', 'interaction',
] as const;
export const SPEC_TURN_FIELDS = ['role', 'text', 'tool_calls', 'evidence_cards', 'correction', 'ts'] as const;

export function missingSpecFields(s: SessionRecord): string[] {
  const missing: string[] = SPEC_FIELDS.filter((f) => !(f in s));
  s.turns.forEach((t, i) => {
    for (const f of SPEC_TURN_FIELDS) if (!(f in t)) missing.push(`turns[${i}].${f}`);
  });
  return missing;
}
