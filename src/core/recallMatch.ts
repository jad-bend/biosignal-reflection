/**
 * Free recall → the day's moments. The person lists what they remember before
 * anything is shown; this matches each entry to recorded moments, which gives
 * what they remembered, what they missed, and what they listed that wasn't
 * recorded. A model does the matching (loose wording, "lunch with Sam" vs
 * "Meal · Canteen"); a word-overlap matcher is the fallback.
 */
import type { LLMProvider } from './llm/types';
import { textOf } from './llm/types';
import type { PromptBundle } from './prompts';
import type { Episode } from './types';
import { toMinutes } from './types';

export interface RecallMatch {
  entries: Array<{ text: string; episode_ids: string[]; note: string }>;
  /** moments at least one entry matched */
  remembered: string[];
  /** moments no entry matched */
  missed: string[];
  /** entries that matched nothing recorded */
  unrecorded: number[];
  by: 'model' | 'words';
}

const STOP = new Set('a an the and or but with at in on of to for from my me i we us our it was were had did went got some then after before about this that time day today really just'.split(' '));
const SYN: Record<string, string[]> = {
  lunch: ['meal', 'canteen', 'eat'], dinner: ['meal', 'canteen', 'eat'], breakfast: ['meal', 'eat'], ate: ['meal'], eating: ['meal'],
  class: ['classroom', 'coursework', 'lecture', 'learning'], lecture: ['classroom', 'coursework'], studied: ['self-study', 'study', 'library'], studying: ['self-study', 'library'],
  homework: ['coursework', 'self-study'], gym: ['exercise', 'gym'], workout: ['exercise', 'gym'], ran: ['exercise', 'playground'], friends: ['classmates', 'friends'],
  professor: ['teacher'], teacher: ['teacher'], advisor: ['teacher'], room: ['dorm'], dorm: ['dorm'], work: ['internship', 'work'], job: ['internship', 'work'],
};
const words = (t: string) =>
  t.toLowerCase().replace(/[^a-z0-9: -]/g, ' ').split(/[\s-]+/).filter((w) => w.length > 2 && !STOP.has(w)).flatMap((w) => [w.replace(/s$/, ''), ...(SYN[w] ?? [])]);

function timeHint(text: string): [number, number] | null {
  const t = text.toLowerCase();
  if (/\bmorning\b/.test(t)) return [5 * 60, 12 * 60];
  if (/\b(afternoon|lunch)\b/.test(t)) return [11 * 60, 17 * 60];
  if (/\b(evening|dinner|tonight)\b/.test(t)) return [17 * 60, 23 * 60];
  const m = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/.exec(t);
  if (m && m[3]) {
    let h = Number(m[1]) % 12;
    if (m[3] === 'pm') h += 12;
    return [h * 60 - 45, h * 60 + 90];
  }
  return null;
}

export function matchByWords(entries: string[], episodes: Episode[]): RecallMatch {
  const epWords = episodes.map((e) => new Set(words([e.title, e.activity, e.place, ...e.people, e.category ?? '', e.description].join(' '))));
  const out = entries.map((text) => {
    const w = words(text);
    const hint = timeHint(text);
    const scored = episodes.map((e, i) => {
      const overlap = w.filter((x) => epWords[i].has(x)).length;
      const inTime = hint ? toMinutes(e.start) < hint[1] && toMinutes(e.end) > hint[0] : false;
      return { id: e.id, s: overlap + (overlap && inTime ? 0.5 : 0) };
    });
    const best = Math.max(0, ...scored.map((x) => x.s));
    const ids = best >= 1 ? scored.filter((x) => x.s === best).map((x) => x.id).slice(0, 3) : [];
    return { text, episode_ids: ids, note: ids.length ? 'shared words' : 'no recorded moment shares its words' };
  });
  return summarize(out, episodes, 'words');
}

function summarize(entries: RecallMatch['entries'], episodes: Episode[], by: RecallMatch['by']): RecallMatch {
  const remembered = [...new Set(entries.flatMap((e) => e.episode_ids))];
  return {
    entries,
    remembered,
    missed: episodes.map((e) => e.id).filter((id) => !remembered.includes(id)),
    unrecorded: entries.map((e, i) => (e.episode_ids.length ? -1 : i)).filter((i) => i >= 0),
    by,
  };
}

const SCHEMA = {
  type: 'object',
  properties: {
    matches: {
      type: 'array',
      items: {
        type: 'object',
        properties: { entry: { type: 'integer' }, episode_ids: { type: 'array', items: { type: 'string' } }, note: { type: 'string' } },
        required: ['entry', 'episode_ids', 'note'],
        additionalProperties: false,
      },
    },
  },
  required: ['matches'],
  additionalProperties: false,
};

export async function matchRecall(llm: LLMProvider, prompts: PromptBundle, entries: string[], episodes: Episode[]): Promise<RecallMatch> {
  const clean = entries.map((e) => e.trim()).filter(Boolean);
  if (!clean.length) return summarize([], episodes, 'words');
  if (llm.kind === 'scripted') return matchByWords(clean, episodes);
  try {
    const res = await llm.complete({
      purpose: 'match',
      system: prompts.match.trim(),
      messages: [
        {
          role: 'user',
          content: JSON.stringify({
            entries: clean.map((text, i) => ({ entry: i, text })),
            recorded_moments: episodes.map((e) => ({ id: e.id, time: `${e.start}–${e.end}`, title: e.title, people: e.people, place: e.place, description: e.description })),
          }),
        },
      ],
      outputSchema: SCHEMA,
    });
    const parsed = JSON.parse(textOf(res.content)) as { matches: Array<{ entry: number; episode_ids: string[]; note: string }> };
    const ids = new Set(episodes.map((e) => e.id));
    const out = clean.map((text, i) => {
      const m = parsed.matches.find((x) => x.entry === i);
      return { text, episode_ids: (m?.episode_ids ?? []).filter((id) => ids.has(id)), note: m?.note ?? '' };
    });
    return summarize(out, episodes, 'model');
  } catch {
    return matchByWords(clean, episodes);
  }
}
