/**
 * Memory search over one person's moments, across days. This is the surface the
 * agents traverse (patterns, the pick, the guide's context tools).
 *
 * It is a stand-in for Hyung's memory tree: anything that implements MemoryIndex
 * can replace buildMemoryIndex() without touching the agents.
 */
import { summarizeSignals, type ArousalLevel } from './signals';
import type { Episode, MemoryStore } from './types';
import { toMinutes } from './types';

export type TimeOfDay = 'morning' | 'afternoon' | 'evening' | 'night';

/** One moment as the agents see it: flat, small, no raw signals. */
export interface MomentFacts {
  id: string;
  date: string;
  start: string;
  end: string;
  title: string;
  activity: string;
  place: string;
  people: string[];
  category: string;
  time_of_day: TimeOfDay;
  /** in-the-moment check-in */
  checkin: { label: string; feeling: number; energy: number } | null;
  /** end-of-day recall of the same moment */
  recall: { label: string; feeling: number; energy: number } | null;
  /** recall − check-in: + feeling = remembered as more pleasant, + energy = remembered as more intense */
  shift: { feeling: number; energy: number } | null;
  /** body relative to the person's usual, when the recording covers the moment */
  body: { level: ArousalLevel; arousal: number; hr_high_z: number | null } | null;
  /** the person's own words from an earlier reflection */
  own_words: string | null;
}

/** A context a moment can be in. Patterns and similarity are built from these. */
export type ContextDim = 'person' | 'place' | 'activity' | 'category' | 'time_of_day' | 'body';
export interface ContextValue {
  dim: ContextDim;
  value: string;
}

export interface MemoryIndex {
  participantId: string;
  days: string[];
  /** Moments in time order, optionally only some days, or only days before a date. */
  moments(opts?: { days?: string[]; before?: string; context?: ContextValue[] }): MomentFacts[];
  get(id: string): MomentFacts | undefined;
  /** Every context value with how many moments are in it. */
  contexts(opts?: { before?: string }): Array<ContextValue & { count: number }>;
  /** Earlier moments that share context with this one, most shared first. */
  similar(id: string, opts?: { before?: string; limit?: number }): Array<{ moment: MomentFacts; shared: ContextValue[] }>;
}

const EMPTY = new Set(['', 'not recorded', 'uncategorized', 'unknown']);

export function timeOfDay(hhmm: string): TimeOfDay {
  const m = toMinutes(hhmm);
  if (m < 5 * 60) return 'night';
  if (m < 12 * 60) return 'morning';
  if (m < 17 * 60) return 'afternoon';
  if (m < 22 * 60) return 'evening';
  return 'night';
}

export function contextOf(m: MomentFacts): ContextValue[] {
  const out: ContextValue[] = [];
  for (const p of m.people) if (!EMPTY.has(p.toLowerCase())) out.push({ dim: 'person', value: p });
  if (!EMPTY.has(m.place.toLowerCase())) out.push({ dim: 'place', value: m.place });
  if (!EMPTY.has(m.activity.toLowerCase())) out.push({ dim: 'activity', value: m.activity });
  if (!EMPTY.has(m.category.toLowerCase())) out.push({ dim: 'category', value: m.category });
  out.push({ dim: 'time_of_day', value: m.time_of_day });
  if (m.body) {
    if (m.body.level === 'activated' || m.body.level === 'very activated') out.push({ dim: 'body', value: 'activated' });
    if (m.body.level === 'calm') out.push({ dim: 'body', value: 'calm' });
  }
  return out;
}

export const sameContext = (a: ContextValue, b: ContextValue) => a.dim === b.dim && a.value.toLowerCase() === b.value.toLowerCase();
export const inContext = (m: MomentFacts, c: ContextValue) => contextOf(m).some((x) => sameContext(x, c));

export function momentFacts(ep: Episode, store: MemoryStore): MomentFacts {
  const r = (a: Episode['checkin']) => (a ? { label: a.label, feeling: a.feeling, energy: a.energy } : null);
  const checkin = r(ep.checkin);
  const recall = r(ep.nightRecall);
  const sum = summarizeSignals(ep, store.getDaySignals(ep.participantId, ep.date));
  return {
    id: ep.id,
    date: ep.date,
    start: ep.start,
    end: ep.end,
    title: ep.title,
    activity: ep.activity ?? '',
    place: ep.place ?? '',
    people: ep.people ?? [],
    category: ep.category ?? ep.kind,
    time_of_day: timeOfDay(ep.start),
    checkin,
    recall,
    shift: checkin && recall ? { feeling: recall.feeling - checkin.feeling, energy: recall.energy - checkin.energy } : null,
    body: sum.available && sum.arousal ? { level: sum.arousal.level, arousal: sum.arousal.mean, hr_high_z: sum.heart_rate?.high_z ?? null } : null,
    own_words: ep.userMemory?.description ?? null,
  };
}

export function buildMemoryIndex(store: MemoryStore, participantId: string): MemoryIndex {
  const meta = store.listParticipants().find((p) => p.id === participantId);
  const days = meta?.days ?? [];
  const all: MomentFacts[] = [];
  // Containers (a whole film) are not moments of their own; their events are.
  for (const d of days) for (const e of store.listEpisodes(participantId, d)) if (e.level !== 'container') all.push(momentFacts(e, store));
  all.sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start));
  const byId = new Map(all.map((m) => [m.id, m]));

  const moments: MemoryIndex['moments'] = (opts = {}) =>
    all.filter(
      (m) =>
        (!opts.days || opts.days.includes(m.date)) &&
        (!opts.before || m.date < opts.before) &&
        (opts.context ?? []).every((c) => inContext(m, c)),
    );

  return {
    participantId,
    days,
    moments,
    get: (id) => byId.get(id),
    contexts: (opts = {}) => {
      const counts = new Map<string, ContextValue & { count: number }>();
      for (const m of moments({ before: opts.before }))
        for (const c of contextOf(m)) {
          const k = `${c.dim}|${c.value.toLowerCase()}`;
          const cur = counts.get(k);
          if (cur) cur.count += 1;
          else counts.set(k, { ...c, count: 1 });
        }
      return [...counts.values()].sort((a, b) => b.count - a.count);
    },
    similar: (id, opts = {}) => {
      const target = byId.get(id);
      if (!target) return [];
      // time of day alone isn't similarity; it only adds to a shared person/place/activity
      const tc = contextOf(target);
      return moments({ before: opts.before ?? target.date })
        .filter((m) => m.id !== id)
        .map((m) => ({ moment: m, shared: contextOf(m).filter((c) => tc.some((t) => sameContext(t, c))) }))
        .filter((x) => x.shared.some((c) => c.dim !== 'time_of_day' && c.dim !== 'body'))
        .sort((a, b) => b.shared.length - a.shared.length || (b.moment.date + b.moment.start).localeCompare(a.moment.date + a.moment.start))
        .slice(0, opts.limit ?? 8);
    },
  };
}
