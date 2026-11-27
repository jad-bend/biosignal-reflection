/**
 * Tools the agents can call (§5.3). Read-only, and scoped to the session's
 * one episode: asking for any other id returns an error (no cross-episode
 * retrieval, §10).
 */
import type { ApiTool } from './llm/types';
import type { CardType, SessionRecord } from './session';
import { summarizeSignals } from './signals';
import type { MemoryStore } from './types';

const idParam = { type: 'string', description: 'The episode id from the session start message.' };

export const TOOL_DEFS: ApiTool[] = [
  {
    name: 'get_episode',
    description: 'Basic facts about the episode: title, date, start and end time, place, people, and a short description written by software (marked generated).',
    strict: true,
    input_schema: { type: 'object', properties: { episode_id: idParam }, required: ['episode_id'], additionalProperties: false },
  },
  {
    name: 'get_checkin',
    description: 'The check-in the person made during the moment: label, feeling (1 unpleasant to 5 pleasant), energy (1 calm to 5 excited), positive and negative (1 to 5). Says so if there was no check-in.',
    strict: true,
    input_schema: { type: 'object', properties: { episode_id: idParam }, required: ['episode_id'], additionalProperties: false },
  },
  {
    name: 'get_night_recall',
    description: 'What the person reported about this moment at the end of that day, on the same scales as the check-in. Says so if there was none.',
    strict: true,
    input_schema: { type: 'object', properties: { episode_id: idParam }, required: ['episode_id'], additionalProperties: false },
  },
  {
    name: 'get_signals_summary',
    description: "Body signals during the episode relative to this person's usual levels: heart rate and skin conductance (usual level, peak, peak time, how far above usual, minutes above usual), movement, an overall arousal level, and minutes for heart rate to settle after its peak.",
    strict: true,
    input_schema: { type: 'object', properties: { episode_id: idParam }, required: ['episode_id'], additionalProperties: false },
  },
  {
    name: 'get_solo_recall',
    description: 'What the person wrote on their own just before this conversation: what happened, how it felt, and their ratings on the same four scales.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: { session_id: { type: 'string', description: 'The session id from the session start message.' } },
      required: ['session_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'show_evidence_card',
    description: 'Show the person a small card in the chat with one piece of evidence and its source: heart_rate or skin_conductance or movement (chart over the episode), checkin (in-the-moment ratings), night_recall (end-of-day ratings). Use it whenever your reply refers to that evidence.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['heart_rate', 'skin_conductance', 'movement', 'checkin', 'night_recall'] },
        episode_id: idParam,
      },
      required: ['type', 'episode_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'flag_safety_concern',
    description: 'Call this, and nothing else, if the person may be in danger, may hurt themselves or someone else, or is in crisis. The app will stop the reflection and show support resources.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: { reason: { type: 'string', description: 'One short sentence on what prompted this.' } },
      required: ['reason'],
      additionalProperties: false,
    },
  },
];

export const CARD_SOURCES: Record<CardType, (device: string) => string> = {
  heart_rate: (d) => `body sensor (${d})`,
  skin_conductance: (d) => `body sensor (${d})`,
  movement: (d) => `body sensor (${d})`,
  checkin: () => 'in-the-moment check-in',
  night_recall: () => 'end-of-day recall',
};

export interface ToolResult {
  output: unknown;
  is_error: boolean;
  card?: { type: CardType; episode_id: string; source: string };
  safety?: { reason: string };
}

/** opts.cards: whether this turn may show an evidence card (v0.4 limits), with the reason if not. */
export function executeTool(
  name: string,
  input: Record<string, unknown>,
  store: MemoryStore,
  session: SessionRecord,
  opts: { cards?: { ok: boolean; why?: string } } = {},
): ToolResult {
  const err = (message: string): ToolResult => ({ output: { error: message }, is_error: true });
  const epId = session.episode_id;
  if (!epId) return err('No episode selected.');

  if (name === 'flag_safety_concern') return { output: { ok: true }, is_error: false, safety: { reason: String(input.reason ?? '') } };

  if (name === 'get_solo_recall') {
    if (input.session_id !== session.session_id) return err(`Unknown session id. Use ${session.session_id}.`);
    if (!session.solo_recall) return err('The person has not submitted their recall yet.');
    const s = session.solo_recall;
    return {
      output: {
        what_happened: s.what,
        how_it_felt: s.feeling,
        ratings: { ...s.scales, scale_note: 'feeling 1 unpleasant–5 pleasant; energy 1 calm–5 excited; positive and negative 1–5' },
        source: "the person's own recall, written before seeing any evidence",
      },
      is_error: false,
    };
  }

  if (input.episode_id !== epId) return err(`Only episode ${epId} is available in this session.`);
  const ep = store.getEpisode(epId);
  if (!ep) return err('Episode not found.');

  switch (name) {
    case 'get_episode':
      return {
        output: {
          id: ep.id, title: ep.title, date: ep.date, start: ep.start, end: ep.end,
          place: ep.place, people: ep.people, activity: ep.activity,
          description: ep.description,
          description_source: ep.descriptionGenerated ? 'generated by software' : 'written by the person',
        },
        is_error: false,
      };
    case 'get_checkin':
      return {
        output: ep.checkin
          ? { available: true, ...ep.checkin, source: 'in-the-moment check-in' }
          : { available: false, note: 'There was no in-the-moment check-in for this episode.' },
        is_error: false,
      };
    case 'get_night_recall':
      return {
        output: ep.nightRecall
          ? { available: true, ...ep.nightRecall, source: 'end-of-day recall that night' }
          : { available: false, note: 'There was no end-of-day recall for this episode.' },
        is_error: false,
      };
    case 'get_signals_summary':
      return { output: summarizeSignals(ep, store.getDaySignals(ep.participantId, ep.date)), is_error: false };
    case 'show_evidence_card': {
      const type = input.type as CardType;
      if (!(type in CARD_SOURCES)) return err('Unknown card type.');
      if (opts.cards && !opts.cards.ok) return err(`${opts.cards.why} The card was not shown; don't refer to it.`);
      const sig = store.getDaySignals(ep.participantId, ep.date);
      if ((type === 'checkin' && !ep.checkin) || (type === 'night_recall' && !ep.nightRecall))
        return err(`No ${type === 'checkin' ? 'check-in' : 'night recall'} exists for this episode, so the card was not shown.`);
      if (['heart_rate', 'skin_conductance', 'movement'].includes(type) && !sig) return err('No body signals for this episode.');
      const source = CARD_SOURCES[type](sig?.device ?? 'sensor');
      return { output: { shown: true, type, source }, is_error: false, card: { type, episode_id: ep.id, source } };
    }
    default:
      return err(`Unknown tool ${name}.`);
  }
}
