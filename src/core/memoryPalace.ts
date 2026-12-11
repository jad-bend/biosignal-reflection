/**
 * THE PLUG-IN POINT for Memory Palace.
 *
 * Everything in the reflection layer (selector, router, tools, UI) reads
 * episodes through the MemoryStore interface in types.ts.
 *
 * - Memory Palace data: initMemoryStore() loads one participant's days from the
 *   local API (server/palace.ts reads the memory-palace add-on's dataset files)
 *   and maps them with src/core/palace.ts. "Save to Memory Palace" is written
 *   back through the API.
 * - Demo data: used when no Memory Palace dataset is built, when the server isn't
 *   running (static build), or with ?data=demo. Tests use it directly.
 * - Several Memory Palace datasets (DAPPER, EgoLife, …): ?ds=<key> picks one; the first is the default.
 */
import { CONFIG } from './config';
import { createDemoStore } from './demoData';
import { createPalaceStore, type PalaceBundle } from './palace';
import type { MemoryStore, UserMemory } from './types';

let store: MemoryStore | null = null;
let source: DataSource = { kind: 'demo', label: 'demo data (synthetic)', palaceAvailable: false, datasets: [] };
const KEY = 'wisermind.memories.v1';
const PALACE_KEY = 'biosignal-reflection.palace-memories.v1';

export interface DataSource {
  kind: 'palace' | 'demo';
  /** Shown in the study bar. */
  label: string;
  /** The participant to open when the URL names none. */
  defaultParticipant?: string;
  /** Memory Palace data can be loaded (so the UI can offer the switch). */
  palaceAvailable: boolean;
  /** The Memory Palace datasets the local API has (DAPPER, EgoLife, …), for the switch. */
  datasets: PalaceDatasetInfo[];
  /** The dataset shown, when kind is 'palace'. */
  datasetKey?: string;
  /** strict loading: the participant id asked for isn't in the dataset (nothing was loaded) */
  missingParticipant?: string;
}

/** The pilot dataset the server has (real pilot data first, then the synthetic one), else null. */
export function pilotDataset(datasets: PalaceDatasetInfo[]): string | null {
  return CONFIG.pilot.datasets.find((k) => datasets.some((d) => d.key === k)) ?? null;
}

/** The participant id as stored, if it is in the dataset (the pilot's ID screen; case-insensitive), else null. */
export async function findParticipant(ds: string, pid: string): Promise<string | null> {
  try {
    const r = await fetch(`/api/palace/exists?ds=${encodeURIComponent(ds)}&pid=${encodeURIComponent(pid.trim())}`);
    const j = r.ok ? await r.json() : null;
    return j?.exists ? String(j.id) : null;
  } catch {
    return null;
  }
}

export interface PalaceDatasetInfo {
  key: string;
  name: string;
  short_name: string;
  sample: boolean;
  participants: number;
}

/** The datasets the local API has (empty without a server). */
export async function palaceDatasets(): Promise<PalaceDatasetInfo[]> {
  try {
    const r = await fetch('/api/palace/status');
    if (!r.ok) return [];
    const s = await r.json();
    return s.available ? (s.datasets ?? []) : [];
  } catch {
    return [];
  }
}

function demoStore(): MemoryStore {
  const browser = typeof localStorage !== 'undefined';
  return createDemoStore(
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

/** Local mirror of saved memories, so a failed write to the server isn't lost. */
function mirror(): Record<string, UserMemory> {
  try {
    return JSON.parse(localStorage.getItem(PALACE_KEY) ?? '{}');
  } catch {
    return {};
  }
}

/**
 * Call once before the app renders. Loads Memory Palace data for `pid` (or the
 * dataset's default participant) if the local API has it; otherwise the demo store.
 */
export async function initMemoryStore(opts: { pid: string | null; forceDemo?: boolean; ds?: string | null; strict?: boolean }): Promise<DataSource> {
  if (store) return source;
  const datasets = await palaceDatasets();
  if (!opts.forceDemo && datasets.length) {
    try {
      const ds = opts.ds && datasets.some((d) => d.key === opts.ds) ? opts.ds : pilotDataset(datasets) ?? datasets[0].key;
      const q = (pid: string | null) => `?ds=${encodeURIComponent(ds)}${pid ? `&pid=${encodeURIComponent(pid)}` : ''}`;
      let r = await fetch(`/api/palace/participant${q(opts.pid)}`);
      // Strict (the pilot): an unknown id loads nothing, so nobody is shown someone else's day.
      if (r.status === 404 && opts.pid && opts.strict)
        return { kind: 'palace', label: ds, palaceAvailable: true, datasets, datasetKey: ds, missingParticipant: opts.pid };
      // A participant outside the study (e.g. no body signals): stay on Memory Palace data, so the
      // app says the id isn't in this dataset rather than silently switching to the demo data.
      if (r.status === 404 && opts.pid) r = await fetch(`/api/palace/participant${q(null)}`);
      if (r.ok) {
        const b = (await r.json()) as PalaceBundle;
        const local = mirror();
        for (const [id, m] of Object.entries(local)) if (!b.memories[id] || b.memories[id].saved_at < m.saved_at) b.memories[id] = m;
        store = createPalaceStore(b, (episodeId, memory) => {
          localStorage.setItem(PALACE_KEY, JSON.stringify({ ...mirror(), [episodeId]: memory }));
          fetch('/api/palace/memories', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ dataset: ds, participant: b.participant, episode_id: episodeId, memory }),
          }).catch(() => {});
        });
        source = { kind: 'palace', label: b.dataset.name, defaultParticipant: b.participant, palaceAvailable: true, datasets, datasetKey: ds };
        return source;
      }
    } catch {
      /* no server (static build): demo data */
    }
  }
  store = demoStore();
  // An unknown participant id still means the dataset exists, so the switch stays available.
  source = { kind: 'demo', label: 'demo data (synthetic)', defaultParticipant: 'P2026', palaceAvailable: datasets.length > 0, datasets };
  return source;
}

export function getMemoryStore(): MemoryStore {
  if (!store) {
    store = demoStore();
    source = { kind: 'demo', label: 'demo data (synthetic)', defaultParticipant: 'P2026', palaceAvailable: false, datasets: [] };
  }
  return store;
}

export function dataSource(): DataSource {
  return source;
}

/** For tests or for injecting another store at startup. */
export function setMemoryStore(s: MemoryStore) {
  store = s;
}
