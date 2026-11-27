/**
 * The research record (§7). One per session; saved after every change, so
 * incomplete sessions are kept. Field names follow the handoff; extra fields
 * are additive.
 */
import { CONFIG, type Condition, type Mode, type Route } from './config';
import type { ApiMessage } from './llm/types';
import type { PolicyFeatures, TextFlags } from './policy';
import type { TurnCheck, TurnPlan, ValidationMove } from './turnCheck';
import type { ScoredEpisode } from './selector';
import type { SignalsSummary } from './signals';
import type { AffectReport } from './types';

export type Step = 'pick' | 'recall' | 'chat' | 'rerecall' | 'compare' | 'done' | 'crisis';

export interface Scales {
  feeling: number;
  energy: number;
  positive: number;
  negative: number;
}

export interface RecallEntry {
  what: string;
  feeling: string;
  scales: Scales;
  ts: string;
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
  mode_decided_by?: 'rule' | 'model' | 'scripted' | 'carry' | 'user_override';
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

export interface AgentOverrideLog {
  from: Mode;
  to: Mode;
  at_turn: number;
  ts: string;
}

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
  solo_recall: RecallEntry | null;
  route: RouteLog | null;
  /** null if never used; otherwise every switch (routed condition only) */
  agent_override: AgentOverrideLog[] | null;
  turns: TurnLog[];
  re_recall: RecallEntry | null;
  evidence: {
    checkin: AffectReport | null;
    night_recall: AffectReport | null;
    signals_summary: SignalsSummary | null;
  } | null;
  takeaway: string;
  /** v0.4: the closing summary was given; no more chat replies */
  chat_closed: boolean;
  completed: boolean;
  ended_reason: 'completed' | 'crisis' | 'none_route' | null;
  safety: { flagged: boolean; source: 'solo_recall' | 'chat' | 're_recall' | 'agent_tool'; match: string; ts: string } | null;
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
    solo_recall: null,
    route: null,
    agent_override: null,
    turns: [],
    re_recall: null,
    evidence: null,
    takeaway: '',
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

/** Every top-level field the handoff's §7 record lists. Used by tests and the simulator. */
export const SPEC_FIELDS = [
  'session_id', 'pid', 'condition', 'episode_id', 'suggested_episodes', 'user_override', 'solo_recall', 'route',
  'agent_override', 'turns', 're_recall', 'evidence', 'takeaway', 'completed', 'prompt_version', 'model',
] as const;
export const SPEC_TURN_FIELDS = ['role', 'mode', 'text', 'tool_calls', 'evidence_cards', 'correction', 'ts'] as const;

export function missingSpecFields(s: SessionRecord): string[] {
  const missing: string[] = SPEC_FIELDS.filter((f) => !(f in s));
  s.turns.forEach((t, i) => {
    for (const f of SPEC_TURN_FIELDS) if (!(f in t) && !(f === 'mode' && t.role !== 'agent')) missing.push(`turns[${i}].${f}`);
  });
  return missing;
}
