/**
 * Tools the guide can call (§5.3). Read-only and scoped to the session's one
 * episode, with three deliberate windows beyond it (v0.6): the moments just
 * before and after it (get_moment_context), the one earlier moment the study
 * condition sets beside it (get_precedent), and the person's patterns
 * (get_patterns). The only write is record_pattern_name.
 */
import { accuracyWords } from './accuracy';
import type { ApiTool } from './llm/types';
import type { CardType, SessionRecord } from './session';
import { describeShared, fitOf } from './patterns';
import { momentFacts } from './memorySearch';
import { sliceSignals, summarizeSignals } from './signals';
import type { MemoryStore } from './types';
import { fromMinutes, toMinutes } from './types';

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
    description: "The person's sketch of how intense the moment felt (drawn before seeing any data) next to their body's record, both 0 calm to 1 very intense at 12 times across the moment; where the two differ most, in plain words; the comparison part by part (shape, most intense point, ending, how long the intense part lasted, and when they were moving, where the heart rate may be from moving); their optional note; their feeling rating (1 unpleasant to 5 pleasant); and which they said feels more right, their memory or the record.",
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
    description: 'Show the person a small card in the chat with one piece of evidence and its source: heart_rate or skin_conductance or movement (chart over the episode), checkin (in-the-moment ratings), night_recall (end-of-day ratings), precedent (the earlier moment from get_precedent). Use it whenever your reply refers to that evidence.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['heart_rate', 'skin_conductance', 'movement', 'checkin', 'night_recall', 'precedent'] },
        episode_id: idParam,
      },
      required: ['type', 'episode_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_moment_context',
    description: "What surrounded the moment, to help the person place it: the moments just before and after it that day (time, title, people, place). With at_time (HH:MM inside the moment), also what their body was doing at that minute, relative to their usual. Use it to offer a specific cue when they're stuck: name what they were doing (\"right before you went in…\"), not the clock time, and only after they've said what they remember themselves.",
    strict: true,
    input_schema: {
      type: 'object',
      properties: { episode_id: idParam, at_time: { type: ['string', 'null'], description: 'HH:MM within the moment, or null.' } },
      required: ['episode_id', 'at_time'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_egocentric_context',
    description: 'What the person saw and heard during the moment (camera and audio from their glasses), at a time within it. Says so when nothing was recorded. Use one detail as a cue and ask what they remember beyond it; what they see in a recording is not the same as remembering it.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: { episode_id: idParam, at_time: { type: ['string', 'null'], description: 'HH:MM within the moment, or null for an overview.' } },
      required: ['episode_id', 'at_time'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_precedent',
    description: 'One earlier moment, from a past day, to set beside this one: same people, place or activity, and how it went then. Use it at most once, after they have described this moment themselves, as a question about whether this time was the same or different. Says so when there is none.',
    strict: true,
    input_schema: { type: 'object', properties: { episode_id: idParam }, required: ['episode_id'], additionalProperties: false },
  },
  {
    name: 'get_patterns',
    description: "The person's patterns from their earlier days (hunches from a few days, tested in code), each with counts and exceptions, and whether this moment fits or breaks it. Offer at most one, near the end, with its exceptions, as a hunch to check.",
    strict: true,
    input_schema: { type: 'object', properties: { episode_id: idParam }, required: ['episode_id'], additionalProperties: false },
  },
  {
    name: 'record_pattern_name',
    description: 'When the person names one of their patterns in their own words, record that name (their words, not yours; never suggest one).',
    strict: true,
    input_schema: {
      type: 'object',
      properties: { pattern_id: { type: 'string' }, name: { type: 'string', description: "The person's own words." } },
      required: ['pattern_id', 'name'],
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
  precedent: () => 'an earlier moment from your days',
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
    if (!session.sketch_before) return err('The person has not drawn their sketch yet.');
    const ep = store.getEpisode(epId);
    const at = (t: number) => (ep ? fromMinutes(toMinutes(ep.start) + Math.round(t / 60)) : `${Math.round(t / 60)} min`);
    const every = (c: Array<[number, number]>) => c.filter((_, i) => i % 5 === 0 || i === c.length - 1).map(([t, v]) => ({ time: at(t), level: v }));
    const d = session.divergence_before;
    return {
      output: {
        sketch: every(session.sketch_before),
        body_record: session.body_curve ? every(session.body_curve) : null,
        body_usual_level: session.body_curve_meta?.usual ?? null,
        where_they_differ_most: session.divergence_plain,
        comparison: d && {
          average_difference: d.mean_signed_gap,
          difference_note: 'sketch minus body; negative = drawn calmer than the body, positive = drawn more intense',
          largest_difference: { from: at(d.largest_divergence.start_sec), to: at(d.largest_divergence.end_sec), drawn: d.largest_divergence.sign === 'above' ? 'more intense than the body' : 'calmer than the body' },
          end_difference: d.end_gap,
        },
        part_by_part: session.accuracy_before ? accuracyWords(session.accuracy_before, at) : null,
        note: session.sketch_note || null,
        what_they_wrote_vs_records: session.claims_before?.claims.filter((c) => c.verdict !== 'unverifiable').map((c) => ({ claim: c.text, verdict: c.verdict, record: c.evidence })) ?? null,
        feeling_rating: session.valence_before,
        feels_more_right: session.trust_choice,
        source: "the person's own sketch and note, made before seeing any body data",
      },
      is_error: false,
    };
  }

  if (name === 'record_pattern_name') {
    const pid = String(input.pattern_id ?? '');
    const nm = String(input.name ?? '').trim();
    if (!session.patterns?.chosen.some((p) => p.id === pid)) return err('Unknown pattern id; use one from get_patterns.');
    if (!nm) return err('The name is empty.');
    const turn = session.turns.filter((t) => t.role === 'agent').length + 1;
    session.pattern_names = [...session.pattern_names.filter((n) => n.pattern_id !== pid), { pattern_id: pid, name: nm, agent_turn: turn, ts: new Date().toISOString() }];
    return { output: { recorded: true }, is_error: false };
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
    case 'get_moment_context': {
      const day = store.listEpisodes(ep.participantId, ep.date);
      const i = day.findIndex((e) => e.id === ep.id);
      const brief = (e: (typeof day)[number] | undefined) => e && { time: `${e.start}–${e.end}`, title: e.title, people: e.people, place: e.place };
      const out: Record<string, unknown> = { just_before: brief(day[i - 1]) ?? 'nothing recorded', just_after: brief(day[i + 1]) ?? 'nothing recorded' };
      const at = typeof input.at_time === 'string' ? input.at_time : null;
      if (at) {
        if (!/^\d{2}:\d{2}$/.test(at) || toMinutes(at) < toMinutes(ep.start) || toMinutes(at) > toMinutes(ep.end)) return err(`at_time must be HH:MM between ${ep.start} and ${ep.end}.`);
        const sig = store.getDaySignals(ep.participantId, ep.date);
        const sl = sig ? sliceSignals(sig, toMinutes(at) - 2, toMinutes(at) + 3) : null;
        const hr = sl?.hr.filter(Number.isFinite) ?? [];
        out.body_at_that_time = sig && hr.length
          ? {
              time: at,
              heart_vs_usual: (() => { const z = (hr.reduce((a, b) => a + b, 0) / hr.length - sig.baseline.hr.mean) / (sig.baseline.hr.sd || 1); return z > 2 ? 'well above usual' : z > 1 ? 'above usual' : z < -1 ? 'below usual' : 'around usual'; })(),
              moving: (() => { const mv = sl!.movement.filter(Number.isFinite); const m = mv.length ? mv.reduce((a, b) => a + b, 0) / mv.length : 0; return m > sig.baseline.movement.mean + 2 * sig.baseline.movement.sd ? 'moving a lot' : 'mostly still'; })(),
              source: CARD_SOURCES.heart_rate(sig.device),
            }
          : 'no body record at that time';
      }
      return { output: out, is_error: false };
    }
    case 'get_egocentric_context':
      // Interface for Aria glasses data (Hyung): frames + transcript around at_time. DAPPER has none.
      return { output: { available: false, note: 'No camera or audio was recorded for this moment.' }, is_error: false };
    case 'get_precedent': {
      const p = session.precedent;
      if (!p) return { output: { available: false, note: 'There is no earlier moment to set beside this one in this session.' }, is_error: false };
      return {
        output: {
          available: true, date: p.moment.date, time: `${p.moment.start}–${p.moment.end}`, title: p.moment.title, people: p.moment.people, place: p.moment.place,
          shared_with_this_moment: describeShared(p.shared), how_it_went_then: p.relation,
          their_words_then: p.moment.own_words, source: 'an earlier moment from their days',
        },
        is_error: false,
      };
    }
    case 'get_patterns': {
      const pats = session.patterns?.chosen ?? [];
      if (!pats.length) return { output: { available: false, note: 'No patterns from earlier days.' }, is_error: false };
      const m = momentFacts(ep, store);
      return {
        output: {
          note: 'Hunches from a few days, not facts about the person. Offer them as questions, with the exceptions.',
          patterns: pats.map((p) => ({
            pattern_id: p.id, statement: p.statement, suggested_name: p.suggested_name ?? null, exceptions: p.stats.counter.length,
            this_moment: fitOf(m, p), named_by_person: session.pattern_names.find((n) => n.pattern_id === p.id)?.name ?? null,
          })),
        },
        is_error: false,
      };
    }
    case 'show_evidence_card': {
      const type = input.type as CardType;
      if (!(type in CARD_SOURCES)) return err('Unknown card type.');
      if (opts.cards && !opts.cards.ok) return err(`${opts.cards.why} The card was not shown; don't refer to it.`);
      const sig = store.getDaySignals(ep.participantId, ep.date);
      if (type === 'precedent' && !session.precedent) return err('There is no earlier moment in this session, so the card was not shown.');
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
