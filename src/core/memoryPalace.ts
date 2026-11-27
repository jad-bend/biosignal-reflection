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
 *   3. Return their store from getMemoryStore() below.
 *
 * Nothing else should need to change.
 */
import { createDemoStore } from './demoData';
import type { MemoryStore } from './types';

let store: MemoryStore | null = null;

export function getMemoryStore(): MemoryStore {
  if (!store) store = createDemoStore();
  return store;
}

/** For tests or for injecting the real Memory Palace store at startup. */
export function setMemoryStore(s: MemoryStore) {
  store = s;
}
