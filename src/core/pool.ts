/**
 * Pilot: what a reflection run draws from. Every film uploaded for the person, whichever upload (date) it came in,
 * that has not been reflected on yet. A film is used up once one of its moments has been reflected on and saved
 * (episode.userMemory, which the server keeps for the participant), so the next run only offers newer films.
 * Datasets without films (DAPPER, the demo) keep reflecting on the day shown: null.
 * The researcher can also start a run on one film of their choice (the console's film picker, ?film=<film id>):
 * chosenFilmMoments, whether or not it has been reflected on before.
 */
import type { Episode, MemoryStore, ParticipantMeta } from './types';

/** The film a moment belongs to (its container), or the moment itself when it has none. */
export const filmOf = (e: Episode): string => (e.level === 'container' ? e.id : e.parentId ?? e.id);

export function openFilmMoments(store: MemoryStore, participant: ParticipantMeta): Episode[] | null {
  const all = participant.days.flatMap((d) => store.listEpisodes(participant.id, d));
  if (!all.some((e) => e.film)) return null;
  const used = new Set(all.filter((e) => e.userMemory).map(filmOf));
  return all.filter((e) => !used.has(filmOf(e)));
}

/** One film's moments (its id is the film's container id), reflected on before or not; [] when the person has no such film. */
export function chosenFilmMoments(store: MemoryStore, participant: ParticipantMeta, film: string): Episode[] | null {
  const all = participant.days.flatMap((d) => store.listEpisodes(participant.id, d));
  if (!all.some((e) => e.film)) return null;
  return all.filter((e) => filmOf(e) === film);
}
