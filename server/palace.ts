/**
 * Memory Palace data, served by the local API (mounted from server/api.ts).
 *
 *   GET  /api/palace/status                → { available, dataset, name, participants, default_participant }
 *   GET  /api/palace/participant?pid=<id>  → PalaceBundle: one participant's days (+ their saved memories)
 *   POST /api/palace/memories              → { participant, episode_id, memory }: "Save to Memory Palace"
 *
 * Reads the dataset files written by the memory-palace add-on (memory-palace/docs/DATA_FORMAT.md):
 *   <data>/datasets/<dataset>/manifest.json
 *   <data>/datasets/<dataset>/days/<participant>/<YYYY-MM-DD>.json
 * If that isn't built, the committed sample is used instead:
 *   <data>/samples/<dataset>-sample/   (DAPPER: 3 participants, memory-palace/tools/make_samples.py)
 * Saved memories go to <data>/user-memories/<dataset folder>/<participant>.json, outside the dataset
 * folder, because rebuilding the dataset (tools/build_dapper.py) replaces that folder.
 *
 * <data> is PALACE_DATA_DIR or ./data; <dataset> is PALACE_DATASET or "dapper".
 *
 * Only participants with body signals (DAPPER: the 87 wristband participants) are served:
 * the reflection compares the person's sketch with their body's record, so people without
 * one are left out entirely. PALACE_ALL_PARTICIPANTS=1 serves everyone (e.g. for analysis).
 */
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import type { PalaceBundle, PalaceDay, PalaceParticipant } from '../src/core/palace';
import type { UserMemory } from '../src/core/types';

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const EPISODE_ID = /^[\w.-]{1,128}$/;
/** The participant the demo data was modelled on; used when the URL names none. */
const PREFERRED_DEFAULT = '2026';

export function palaceConfig() {
  const dataDir = path.resolve(process.env.PALACE_DATA_DIR ?? path.join(process.cwd(), 'data'));
  const dataset = process.env.PALACE_DATASET ?? 'dapper';
  // The full dataset (built locally, gitignored) wins; otherwise the committed sample.
  const candidates = [
    path.join(dataDir, 'datasets', dataset),
    path.join(dataDir, 'samples', `${dataset}-sample`),
    path.join(dataDir, 'samples', dataset),
  ];
  const root = candidates.find((c) => fs.existsSync(path.join(c, 'manifest.json'))) ?? candidates[0];
  const folder = path.basename(root);
  return { dataDir, dataset, root, sample: root !== candidates[0], memories: path.join(dataDir, 'user-memories', folder) };
}

interface Manifest {
  id?: string;
  name?: string;
  devices?: Array<{ kind: string }>;
  participants?: PalaceParticipant[];
}

function readManifest(root: string): Manifest | null {
  let m: Manifest;
  try {
    m = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  } catch {
    return null;
  }
  if (process.env.PALACE_ALL_PARTICIPANTS === '1' || !m.participants) return m;
  // Study population: people with body signals. A manifest without the flag keeps everyone.
  const kept = m.participants.filter((p) => p.has_physio !== false);
  if (kept.length === m.participants.length) return m;
  const base = (m.name ?? m.id ?? 'Dataset').replace(/\s*\(.*\)\s*$/, '');
  return { ...m, name: `${base} (${kept.length} participant${kept.length === 1 ? '' : 's'} with body signals)`, participants: kept };
}

function readMemories(file: string): Record<string, UserMemory> {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

const deviceName = (m: Manifest) => {
  const kind = m.devices?.[0]?.kind;
  return kind === 'watch' ? 'wristband' : kind ?? 'wearable';
};

/** One participant's days as a PalaceBundle, or null if the dataset or participant isn't there. */
export function loadParticipant(pid: string | null): PalaceBundle | null {
  const cfg = palaceConfig();
  const m = readManifest(cfg.root);
  if (!m?.participants?.length) return null;
  const id = pid ?? (m.participants.some((p) => p.id === PREFERRED_DEFAULT) ? PREFERRED_DEFAULT : m.participants[0].id);
  const p = m.participants.find((x) => x.id === id);
  if (!p || !ID.test(p.id)) return null;
  const days: PalaceDay[] = [];
  for (const d of p.days) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d.date)) continue;
    try {
      days.push(JSON.parse(fs.readFileSync(path.join(cfg.root, 'days', p.id, `${d.date}.json`), 'utf8')));
    } catch {
      /* a missing day file is left out */
    }
  }
  return {
    dataset: { id: m.id ?? cfg.dataset, name: m.name ?? cfg.dataset, device: deviceName(m) },
    participants: m.participants.map((x) => ({ id: x.id, has_physio: x.has_physio, days: x.days.map((d) => ({ date: d.date, label: d.label })) })),
    participant: p.id,
    days,
    memories: readMemories(path.join(cfg.memories, `${p.id}.json`)),
  };
}

/** Every participant (for offline scripts). */
export function loadAllParticipants(): PalaceBundle[] {
  const m = readManifest(palaceConfig().root);
  return (m?.participants ?? []).map((p) => loadParticipant(p.id)).filter((b): b is PalaceBundle => b !== null);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}

export async function handlePalace(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (!url.pathname.startsWith('/api/palace/')) return false;
  const cfg = palaceConfig();

  if (url.pathname === '/api/palace/status' && req.method === 'GET') {
    const m = readManifest(cfg.root);
    const ids = m?.participants?.map((p) => p.id) ?? [];
    send(res, 200, {
      available: ids.length > 0,
      sample: cfg.sample,
      dataset: m?.id ?? cfg.dataset,
      name: m?.name ?? null,
      participants: ids.length,
      default_participant: ids.includes(PREFERRED_DEFAULT) ? PREFERRED_DEFAULT : ids[0] ?? null,
    });
    return true;
  }

  if (url.pathname === '/api/palace/participant' && req.method === 'GET') {
    const pid = url.searchParams.get('pid');
    if (pid !== null && !ID.test(pid)) return send(res, 400, { error: 'Bad participant id' }), true;
    const b = loadParticipant(pid);
    if (!b) return send(res, 404, { error: pid ? `No participant ${pid} in ${cfg.dataset}` : `No Memory Palace dataset at ${cfg.root}` }), true;
    send(res, 200, b);
    return true;
  }

  if (url.pathname === '/api/palace/memories' && req.method === 'POST') {
    const body = (await readJson(req)) as { participant?: string; episode_id?: string; memory?: UserMemory };
    const { participant, episode_id, memory } = body;
    if (!participant || !ID.test(participant) || !episode_id || !EPISODE_ID.test(episode_id) || !memory || typeof memory.description !== 'string')
      return send(res, 400, { error: 'Bad memory' }), true;
    fs.mkdirSync(cfg.memories, { recursive: true });
    const file = path.join(cfg.memories, `${participant}.json`);
    const all = readMemories(file);
    all[episode_id] = memory;
    fs.writeFileSync(file, JSON.stringify(all, null, 2));
    send(res, 200, { ok: true });
    return true;
  }

  send(res, 404, { error: 'Not found' });
  return true;
}
