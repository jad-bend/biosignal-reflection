/**
 * THE PLUG-IN POINT for the teammate's Memory Palace.
 *
 * Everything in the reflection layer (selector, router, tools, UI) reads
 * episodes through the MemoryStore interface in types.ts. Today it is backed
 * by synthetic demo data. To plug in Memory Palace:
 *
 *   1. Implement MemoryStore by mapping their episode objects onto `Episode`
 *      (field names: ask the teammate, see handoff §1).
 *   2. Replace computeDiscrepancy() in discrepancy.ts with their chip logic,
 *      or call it from here so both apps show the same chips.
 *   3. Map saveUserMemory() onto their "user memory" field (the person's own
 *      description and sketch; their generated text stays as it is).
 *   4. Return their store from getMemoryStore() below.
 *
 * Nothing else should need to change.
 */
import { createDemoStore } from './demoData';
import type { MemoryStore } from './types';

let store: MemoryStore | null = null;
const KEY = 'wisermind.memories.v1';

export function getMemoryStore(): MemoryStore {
  if (!store) {
    const browser = typeof localStorage !== 'undefined';
    store = createDemoStore(
      browser
        ? {
            load: () => {
              try {
                return JSON.parse(localStorage.getItem(KEY) ?? '{}');
              } catch {
                return {};
              }
            },
            save: (all) => localStorage.setItem(KEY, JSON.stringify(all)),
          }
        : undefined,
    );
  }
  return store;
}

/** For tests or for injecting the real Memory Palace store at startup. */
export function setMemoryStore(s: MemoryStore) {
  store = s;
}
