/**
 * The research record (§7). One per session; saved after every change, so
 * incomplete sessions are kept. Field names follow the handoff; extra fields
 * are additive.
 */
import { CONFIG, type Condition, type Mode, type Route } from './config';
import type { ApiMessage } from './llm/types';
import type { PolicyFeatures, TextFlags, TrustChoice } from './policy';
import type { Curve, Divergence } from './sketch';
import type { TurnCheck, TurnPlan, ValidationMove } from './turnCheck';
import type { ScoredEpisode } from './selector';
import type { SignalsSummary } from './signals';
import type { AffectReport } from './types';

/** Flow v3: Pick · Sketch · Reveal · Talk · Revise ('final' is the last view of Revise). */
export type Step = 'pick' | 'sketch' | 'reveal' | 'chat' | 'revise' | 'final' | 'done' | 'crisis';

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

export type CardType = 'heart_rate' | 'skin_conductance' | 'movement' | 'checkin' | 'night_recall';

export interface EvidenceCardLog {
  type: CardType;
  episode_id: string;
  /** "in-the-moment check-in" | "body sensor (Ring)" | … */
  source: string;
  ts: string;
}

export interface TurnLog {
  index: number;
  role: 'agent' | 'user' | 'system';
  /** agent turns: the mode the policy chose for this turn */
  mode?: Mode;
  mode_reason?: string;
  mode_decided_by?: 'rule' | 'model' | 'scripted' | 'carry';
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
  /** v0.4 main validation move in the reply (from the turn check) */
  validation_move?: ValidationMove;
  has_question?: boolean;
  /** v0.4 turn check on the reply that was shown */
  check?: TurnCheck | null;
  /** v0.4 drafts that failed the check and were regenerated (not shown to the person) */
  regenerated?: Array<{ text: string; problems: string[] }>;
  /** user turns: the person pressed "Ready to remember it again" (asks for the closing reply) */
  ready_signal?: boolean;
  // ---- user-turn diagnostics ----
  /** classifier run on this user message (both conditions, for comparability) */
  text_flags?: TextFlags;
  error?: string;
}

export interface RouteLog {
  agent: Route;
  /** user-facing "Why this agent?" text */
  reason: string;
  decided_by: 'rule' | 'model' | 'scripted';
  /** rule signals that fired, for analysis */
  signals: string[];
  features: PolicyFeatures;
  ts: string;
}

/** Flow v3 §6: the approach in the spec's words, plus what it was decided from. */
export interface RoutingLog {
  mode: 'feelings' | 'what_happened';
  reason: string;
  inputs: PolicyFeatures;
}

export const approachOf = (m: Mode): RoutingLog['mode'] => (m === 'emotion' ? 'feelings' : 'what_happened');

export interface SessionRecord {
  session_id: string;
  pid: string;
  condition: Condition;
  /** day the session was opened on */
  date: string;
  entry_point: 'reflect_today' | 'episode_tab';
  episode_id: string | null;
  suggested_episodes: Array<Pick<ScoredEpisode, 'id' | 'score' | 'rank' | 'features' | 'raw' | 'reason'>>;
  user_override: boolean;
  step: Step;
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
  /** the optional note under the sketch */
  sketch_note: string;
  /** Feeling, 1 unpleasant … 5 pleasant, rated with the sketch */
  valence_before: number | null;
  trust_choice: TrustChoice | null;
  trust_choice_after: TrustChoice | null;
  description_before: string | null;
  description_after: string | null;
  description_diff: { added: string; removed: string } | null;
  routing: RoutingLog | null;
  disclosure_shown: boolean;
  interaction: { sketch_redraws: number; time_on_sketch_ms: number; time_on_reveal_ms: number; revise_redraws: number; time_on_revise_ms: number };
  // ----
  route: RouteLog | null;
  turns: TurnLog[];
  evidence: {
    checkin: AffectReport | null;
    night_recall: AffectReport | null;
    signals_summary: SignalsSummary | null;
  } | null;
  /** v0.4: the closing summary was given; no more chat replies */
  chat_closed: boolean;
  completed: boolean;
  ended_reason: 'completed' | 'crisis' | 'none_route' | null;
  safety: { flagged: boolean; source: 'sketch_note' | 'chat' | 'description' | 'agent_tool'; match: string; ts: string } | null;
  prompt_version: string;
  model: string;
  llm_provider: 'live' | 'scripted';
  started_at: string;
  updated_at: string;
  /** raw API transcript (thinking blocks included) for exact replay */
  api_transcript: ApiMessage[];
}

export function newSessionId(pid: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${pid}-${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${rand}`;
}

export function createSession(args: {
  pid: string;
  condition: Condition;
  date: string;
  entry_point: SessionRecord['entry_point'];
  llm_provider: SessionRecord['llm_provider'];
  model?: string;
}): SessionRecord {
  const now = new Date().toISOString();
  return {
    session_id: newSessionId(args.pid),
    pid: args.pid,
    condition: args.condition,
    date: args.date,
    entry_point: args.entry_point,
    episode_id: null,
    suggested_episodes: [],
    user_override: false,
    step: 'pick',
    sketch_before: null,
    sketch_after: null,
    body_curve: null,
    body_curve_meta: null,
    divergence_before: null,
    divergence_after: null,
    divergence_plain: null,
    sketch_note: '',
    valence_before: null,
    trust_choice: null,
    trust_choice_after: null,
    description_before: null,
    description_after: null,
    description_diff: null,
    routing: null,
    disclosure_shown: false,
    interaction: { sketch_redraws: 0, time_on_sketch_ms: 0, time_on_reveal_ms: 0, revise_redraws: 0, time_on_revise_ms: 0 },
    route: null,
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

/** Every top-level field the handoff's §7 record and flow v3 §6 list. Used by tests and the simulator. */
export const SPEC_FIELDS = [
  'session_id', 'pid', 'condition', 'episode_id', 'suggested_episodes', 'user_override', 'route', 'turns', 'evidence',
  'completed', 'prompt_version', 'model',
  'sketch_before', 'sketch_after', 'body_curve', 'divergence_before', 'divergence_after', 'valence_before', 'trust_choice',
  'trust_choice_after', 'description_before', 'description_after', 'description_diff', 'routing', 'disclosure_shown', 'interaction',
] as const;
export const SPEC_TURN_FIELDS = ['role', 'mode', 'text', 'tool_calls', 'evidence_cards', 'correction', 'ts'] as const;

export function missingSpecFields(s: SessionRecord): string[] {
  const missing: string[] = SPEC_FIELDS.filter((f) => !(f in s));
  s.turns.forEach((t, i) => {
    for (const f of SPEC_TURN_FIELDS) if (!(f in t) && !(f === 'mode' && t.role !== 'agent')) missing.push(`turns[${i}].${f}`);
  });
  return missing;
}
