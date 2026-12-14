/**
 * Memory Palace data, served by the local API (mounted from server/api.ts).
 *
 *   GET  /api/palace/status[?ds=<id>]                → { available, dataset, name, participants, default_participant, datasets }
 *   GET  /api/palace/participant?ds=<id>&pid=<id>    → PalaceBundle: one participant's days (+ their saved memories)
 *   GET  /api/palace/media/<ds>/media/...            → keyframes (and clips) the day files refer to
 *   POST /api/palace/memories                        → { dataset, participant, episode_id, memory }: "Save to Memory Palace"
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
import type { PalaceBundle, PalaceDay, PalaceParticipant, PalaceReflectSettings } from '../src/core/palace';
import type { ParticipantProfile, UserMemory } from '../src/core/types';

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const EPISODE_ID = /^[\w.-]{1,128}$/;
/** The participant the demo data was modelled on; used when the URL names none. */
const PREFERRED_DEFAULT = '2026';

/** The dataset used when a request names none: PALACE_DATASET, or "dapper". */
const defaultDataset = () => process.env.PALACE_DATASET ?? 'dapper';

/**
 * Where a dataset lives. The full build (data/datasets/<id>, gitignored) wins over a committed
 * sample (data/samples/<id>-sample). `key` is the id used in requests.
 */
export function palaceConfig(ds: string = defaultDataset()) {
  const dataDir = path.resolve(process.env.PALACE_DATA_DIR ?? path.join(process.cwd(), 'data'));
  const candidates = [path.join(dataDir, 'datasets', ds), path.join(dataDir, 'samples', `${ds}-sample`), path.join(dataDir, 'samples', ds)];
  const root = candidates.find((c) => fs.existsSync(path.join(c, 'manifest.json'))) ?? candidates[0];
  const folder = path.basename(root);
  return { dataDir, dataset: ds, key: ds, root, sample: root !== candidates[0], memories: path.join(dataDir, 'user-memories', folder) };
}

interface Manifest {
  id?: string;
  name?: string;
  short_name?: string;
  devices?: Array<{ kind: string }>;
  device_label?: string;
  signals_simulated?: boolean;
  participants?: PalaceParticipant[];
  /** the dataset's own reflection settings (pilot: short film events) */
  reflect?: PalaceReflectSettings;
}

/**
 * The manifest's participants, completed from the day files themselves (<root>/days/<participant>/<date>.json): a
 * participant or day missing from the manifest is still served. Processing rewrites the manifest after each upload, and
 * two runs close together on the mounted bucket can each read an older copy, so the day files are what counts.
 */
function withDayFiles(root: string, m: Manifest): Manifest {
  const dir = path.join(root, 'days');
  let ids: string[];
  try {
    ids = fs.readdirSync(dir).filter((x) => ID.test(x));
  } catch {
    return m;
  }
  const byId = new Map((m.participants ?? []).map((p) => [p.id, { ...p, days: [...p.days] }]));
  for (const id of ids) {
    let dates: string[];
    try {
      dates = fs.readdirSync(path.join(dir, id)).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).map((f) => f.slice(0, 10));
    } catch {
      continue;
    }
    if (!dates.length) continue;
    const p = byId.get(id) ?? { id, days: [] };
    const known = new Set(p.days.map((d) => d.date));
    for (const d of dates) if (!known.has(d)) p.days.push({ date: d });
    p.days.sort((a, b) => a.date.localeCompare(b.date));
    byId.set(id, p);
  }
  return { ...m, participants: [...byId.values()].sort((a, b) => a.id.localeCompare(b.id)) };
}

function readManifest(root: string): Manifest | null {
  let m: Manifest;
  try {
    m = withDayFiles(root, JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8')));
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

/** Where the signals come from, as the evidence cards and the guide say it. */
const deviceName = (m: Manifest) => {
  if (m.device_label) return m.device_label;
  const kind = m.devices?.[0]?.kind;
  return kind === 'watch' ? 'wristband' : kind ?? 'wearable';
};

/** A short name for the dataset switch: "DAPPER", "EgoLife". */
const shortName = (m: Manifest, key: string) => m.short_name ?? (m.name ?? key).replace(/\s*\(.*\)\s*$/, '').replace(/\s+sample$/i, '');

/** Every dataset with a manifest, one entry per key (a full build hides its sample). */
export function listDatasets(): Array<{ key: string; name: string; short_name: string; sample: boolean; participants: number; default_participant: string | null }> {
  const dataDir = palaceConfig().dataDir;
  const keys = new Set<string>();
  for (const [sub, strip] of [['datasets', false], ['samples', true]] as const) {
    const dir = path.join(dataDir, sub);
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir))
      if (ID.test(name) && fs.existsSync(path.join(dir, name, 'manifest.json'))) keys.add(strip ? name.replace(/-sample$/, '') : name);
  }
  const out = [];
  for (const key of [...keys].sort((a, b) => (a === defaultDataset() ? -1 : b === defaultDataset() ? 1 : a.localeCompare(b)))) {
    const cfg = palaceConfig(key);
    const m = readManifest(cfg.root);
    const ids = m?.participants?.map((p) => p.id) ?? [];
    if (!m || !ids.length) continue;
    out.push({ key, name: m.name ?? key, short_name: shortName(m, key), sample: cfg.sample, participants: ids.length, default_participant: ids.includes(PREFERRED_DEFAULT) ? PREFERRED_DEFAULT : ids[0] });
  }
  return out;
}

/** One participant's days as a PalaceBundle, or null if the dataset or participant isn't there. */
export function loadParticipant(pid: string | null, ds: string = defaultDataset()): PalaceBundle | null {
  const cfg = palaceConfig(ds);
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
    dataset: { id: m.id ?? cfg.dataset, key: cfg.key, name: m.name ?? cfg.dataset, device: deviceName(m), signalsSimulated: !!m.signals_simulated, ...(m.reflect ? { reflect: m.reflect } : {}) },
    profile: readProfile(cfg.root, p.id),
    participants: m.participants.map((x) => ({ id: x.id, has_physio: x.has_physio, days: x.days.map((d) => ({ date: d.date, label: d.label })) })),
    participant: p.id,
    days,
    memories: readMemories(path.join(cfg.memories, `${p.id}.json`)),
  };
}

/** Researcher-entered profile: <dataset>/profiles/<participant>.json, or null. */
function readProfile(root: string, pid: string): ParticipantProfile | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, 'profiles', `${pid}.json`), 'utf8'));
  } catch {
    return null;
  }
}

/** Every participant of a dataset (for offline scripts). */
export function loadAllParticipants(ds: string = defaultDataset()): PalaceBundle[] {
  const m = readManifest(palaceConfig(ds).root);
  return (m?.participants ?? []).map((p) => loadParticipant(p.id, ds)).filter((b): b is PalaceBundle => b !== null);
}

const MEDIA_TYPES: Record<string, string> = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.mp4': 'video/mp4', '.m4a': 'audio/mp4' };

/** A media file, with byte ranges (a <video> needs them to seek). */
export function serveFile(req: IncomingMessage, res: ServerResponse, file: string): void {
  const size = fs.statSync(file).size;
  res.setHeader('Content-Type', MEDIA_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'max-age=3600');
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
  if (m && (m[1] || m[2])) {
    let a = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    let b = m[1] && m[2] ? Number(m[2]) : size - 1;
    a = Math.max(0, a);
    b = Math.min(size - 1, b);
    if (a > b) {
      res.statusCode = 416;
      res.setHeader('Content-Range', `bytes */${size}`);
      res.end();
      return;
    }
    res.statusCode = 206;
    res.setHeader('Content-Range', `bytes ${a}-${b}/${size}`);
    res.setHeader('Content-Length', String(b - a + 1));
    fs.createReadStream(file, { start: a, end: b }).pipe(res);
    return;
  }
  res.statusCode = 200;
  res.setHeader('Content-Length', String(size));
  fs.createReadStream(file).pipe(res);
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
  const ds = url.searchParams.get('ds') ?? defaultDataset();
  if (!ID.test(ds)) return send(res, 400, { error: 'Bad dataset id' }), true;
  const cfg = palaceConfig(ds);

  if (url.pathname === '/api/palace/status' && req.method === 'GET') {
    const m = readManifest(cfg.root);
    const ids = m?.participants?.map((p) => p.id) ?? [];
    const datasets = listDatasets();
    send(res, 200, {
      available: datasets.length > 0,
      sample: cfg.sample,
      dataset: cfg.key,
      name: m?.name ?? null,
      participants: ids.length,
      default_participant: ids.includes(PREFERRED_DEFAULT) ? PREFERRED_DEFAULT : ids[0] ?? null,
      datasets,
    });
    return true;
  }

  // The pilot's ID screen: does this participant exist? Case-insensitive; answers with the id as
  // stored. No list of ids is ever sent.
  if (url.pathname === '/api/palace/exists' && req.method === 'GET') {
    const pid = (url.searchParams.get('pid') ?? '').trim();
    const hit = ID.test(pid) ? readManifest(cfg.root)?.participants?.find((p) => p.id.toLowerCase() === pid.toLowerCase()) : undefined;
    send(res, 200, hit ? { exists: true, id: hit.id } : { exists: false });
    return true;
  }
  if (url.pathname === '/api/palace/participant' && req.method === 'GET') {
    const pid = url.searchParams.get('pid');
    if (pid !== null && !ID.test(pid)) return send(res, 400, { error: 'Bad participant id' }), true;
    const b = loadParticipant(pid, ds);
    if (!b) return send(res, 404, { error: pid ? `No participant ${pid} in ${ds}` : `No Memory Palace dataset ${ds}` }), true;
    send(res, 200, b);
    return true;
  }

  // GET /api/palace/media/<dataset>/media/...: keyframes and clips a day file refers to.
  const media = /^\/api\/palace\/media\/([A-Za-z0-9_-]{1,64})\/(media\/.+)$/.exec(url.pathname);
  if (media && req.method === 'GET') {
    const root = palaceConfig(media[1]).root;
    const file = path.resolve(root, decodeURIComponent(media[2]));
    const type = MEDIA_TYPES[path.extname(file).toLowerCase()];
    if (!type || !file.startsWith(path.resolve(root, 'media') + path.sep) || !fs.existsSync(file)) return send(res, 404, { error: 'Not found' }), true;
    serveFile(req, res, file);
    return true;
  }

  if (url.pathname === '/api/palace/memories' && req.method === 'POST') {
    const body = (await readJson(req)) as { dataset?: string; participant?: string; episode_id?: string; memory?: UserMemory };
    const { participant, episode_id, memory } = body;
    const target = body.dataset ?? ds;
    if (!ID.test(target) || !participant || !ID.test(participant) || !episode_id || !EPISODE_ID.test(episode_id) || !memory || typeof memory.description !== 'string')
      return send(res, 400, { error: 'Bad memory' }), true;
    const dir = palaceConfig(target).memories;
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${participant}.json`);
    const all = readMemories(file);
    all[episode_id] = memory;
    fs.writeFileSync(file, JSON.stringify(all, null, 2));
    send(res, 200, { ok: true });
    return true;
  }

  send(res, 404, { error: 'Not found' });
  return true;
}
