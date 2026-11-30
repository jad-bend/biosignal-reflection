/** Small wording helpers shared by the selector's reasons and the UI. */

/** Roles that read naturally with "your" ("with your teacher"). */
const SINGULAR_ROLES = new Set(['teacher', 'advisor', 'friend', 'partner', 'mother', 'father', 'sister', 'brother', 'boss', 'supervisor', 'roommate', 'family']);
/** Group words that stay as they are, lowercased ("with classmates"). */
const GROUP_WORDS = new Set(['classmates', 'strangers', 'friends', 'colleagues', 'family members', 'others']);

/** "a", "a and b", "a, b and c" */
export function listPhrase(xs: string[]): string {
  if (xs.length <= 1) return xs[0] ?? '';
  return `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`;
}

/** ["Teacher", "Classmates", "Strangers"] → "your teacher, classmates and strangers". Names keep their case. */
export function peoplePhrase(people: string[]): string {
  return listPhrase(
    people.map((p) => {
      const w = p.toLowerCase();
      if (SINGULAR_ROLES.has(w)) return `your ${w}`;
      if (GROUP_WORDS.has(w)) return w;
      return p;
    }),
  );
}

/** "45 min", "1 h", "1 h 30 min" */
export function durationPhrase(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}
