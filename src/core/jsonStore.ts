/**
 * MemoryStore over a plain JSON dump, so the offline selector (and the app)
 * can run on a real dataset export without code changes:
 *
 *   { "participants": ParticipantMeta[], "episodes": Episode[], "signals": DaySignals[] }
 *
 * Write a one-off converter from DAPPER / Memory Palace into this shape.
 */
import type { DaySignals, Episode, MemoryStore, ParticipantMeta } from './types';

export interface StoreDump {
  participants: ParticipantMeta[];
  episodes: Episode[];
  signals: DaySignals[];
}

export function createJsonStore(dump: StoreDump): MemoryStore {
  const byId = new Map(dump.episodes.map((e) => [e.id, e]));
  const sig = new Map(dump.signals.map((s) => [`${s.participantId}|${s.date}`, s]));
  return {
    listParticipants: () => dump.participants,
    listEpisodes: (pid, date) => dump.episodes.filter((e) => e.participantId === pid && e.date === date).sort((a, b) => a.start.localeCompare(b.start)),
    getEpisode: (id) => byId.get(id),
    getDaySignals: (pid, date) => sig.get(`${pid}|${date}`),
    saveUserMemory: (id, memory) => {
      const e = byId.get(id);
      if (e) e.userMemory = memory;
    },
  };
}

/** Dump any store (e.g. the demo store) to the JSON shape above. */
export function dumpStore(store: MemoryStore): StoreDump {
  const participants = store.listParticipants();
  const episodes: Episode[] = [];
  const signals: DaySignals[] = [];
  for (const p of participants)
    for (const d of p.days) {
      episodes.push(...store.listEpisodes(p.id, d));
      const s = store.getDaySignals(p.id, d);
      if (s) signals.push(s);
    }
  return { participants, episodes, signals };
}
