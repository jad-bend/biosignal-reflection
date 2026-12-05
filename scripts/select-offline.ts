/**
 * Offline episode selector for the rater study (§8A).
 *
 *   npm run select                              # demo data, all participants, per day
 *   npm run select -- --input dump.json         # a real dataset in jsonStore.ts format
 *   npm run select -- --palace                  # the Memory Palace dataset in data/datasets/ (e.g. DAPPER)
 *   npm run select -- --palace --pid 2026       # ... one participant
 *   npm run select -- --unit week --pid P2026   # rank over a whole week instead of a day
 *   npm run select -- --dump-demo demo.json     # write the demo store as a JSON dump
 *
 * Writes to data/exports/selector-<timestamp>/:
 *   episodes.csv   one row per suggestible episode (15–120 min, with a body record; same pool as the app):
 *                  features, score, rank, and the rank under each baseline
 *   picks.json     per unit: selector top-k with reasons, plus each baseline's top-k
 *   config.json    weights, thresholds, version, so results can be reproduced
 */
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG } from '../src/core/config';
import { createDemoStore } from '../src/core/demoData';
import { createJsonStore, dumpStore, type StoreDump } from '../src/core/jsonStore';
import { bundleToDump } from '../src/core/palace';
import { loadAllParticipants, loadParticipant, palaceConfig } from '../server/palace';
import { baselineArousalOnly, baselineMostRecent, baselineRandom, isSuggestible, scoreEpisodes } from '../src/core/selector';
import type { Episode, MemoryStore } from '../src/core/types';

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const input = opt('input');

/** Memory Palace: every participant (or just --pid), merged into one dump. */
function palaceDump(pid: string | undefined): StoreDump {
  const bundles = pid ? [loadParticipant(pid)].filter((b) => b !== null) : loadAllParticipants();
  if (!bundles.length) throw new Error(`No Memory Palace data at ${palaceConfig().root}${pid ? ` for participant ${pid}` : ''}`);
  const dumps = bundles.map(bundleToDump);
  return {
    participants: dumps[0].participants.filter((p) => !pid || p.id === pid),
    episodes: dumps.flatMap((d) => d.episodes),
    signals: dumps.flatMap((d) => d.signals),
  };
}

const store: MemoryStore = args.includes('--palace')
  ? createJsonStore(palaceDump(opt('pid')))
  : input
    ? createJsonStore(JSON.parse(fs.readFileSync(input, 'utf8')) as StoreDump)
    : createDemoStore();

const dumpTo = opt('dump-demo');
if (dumpTo) {
  fs.writeFileSync(dumpTo, JSON.stringify(dumpStore(store)));
  console.log(`Wrote ${dumpTo}`);
  process.exit(0);
}

const unit = (opt('unit') ?? 'day') as 'day' | 'week';
const onlyPid = opt('pid');
const k = Number(opt('k') ?? CONFIG.selector.topK);
const outDir = opt('out') ?? path.join('data', 'exports', `selector-${new Date().toISOString().replace(/[:.]/g, '-')}`);
fs.mkdirSync(outDir, { recursive: true });

type Unit = { pid: string; label: string; episodes: Episode[] };
const units: Unit[] = [];
for (const p of store.listParticipants()) {
  if (onlyPid && p.id !== onlyPid) continue;
  const pool = (d: string) => store.listEpisodes(p.id, d).filter((e) => isSuggestible(e, store));
  if (unit === 'day') for (const d of p.days) units.push({ pid: p.id, label: d, episodes: pool(d) });
  else units.push({ pid: p.id, label: `${p.days[0]}..${p.days.at(-1)}`, episodes: p.days.flatMap(pool) });
}

const featureKeys = ['arousal_peak', 'recall_gap', 'negativity', 'duration', 'has_people'] as const;
const rawKeys = ['hr_peak_z', 'sc_peak_z', 'hr_high_z', 'sc_high_z', 'exertion', 'arousal_mean', 'recall_gap_size', 'negative_score', 'negative_source', 'duration_min', 'n_people', 'source'] as const;
const header = [
  'pid', 'unit', 'episode_id', 'date', 'start', 'end', 'title',
  'rank', 'score', 'in_top_k', ...featureKeys, ...rawKeys.map((x) => `raw_${x}`),
  'rank_random', 'rank_most_recent', 'rank_arousal_only', 'reason',
];
const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const rows: string[] = [header.join(',')];
const picks: unknown[] = [];

for (const u of units) {
  if (!u.episodes.length) continue;
  const scored = scoreEpisodes(store, u.episodes);
  const random = baselineRandom(u.episodes, `${u.pid}|${u.label}`);
  const recent = baselineMostRecent(u.episodes);
  const arousal = baselineArousalOnly(store, u.episodes);
  const rankIn = (list: string[], id: string) => list.indexOf(id) + 1;
  for (const s of scored) {
    const ep = u.episodes.find((e) => e.id === s.id)!;
    rows.push(
      [
        u.pid, u.label, s.id, ep.date, s.start, s.end, s.title, s.rank, s.score, s.rank <= k ? 1 : 0,
        ...featureKeys.map((f) => s.features[f]), ...rawKeys.map((r) => s.raw[r]),
        rankIn(random, s.id), rankIn(recent, s.id), rankIn(arousal, s.id), s.reason,
      ].map(csvCell).join(','),
    );
  }
  picks.push({
    pid: u.pid,
    unit: u.label,
    n_episodes: u.episodes.length,
    selector: scored.slice(0, k).map(({ id, title, start, score, features, contributions, raw, reason }) => ({ id, title, start, score, features, contributions, raw, reason })),
    baselines: { random: random.slice(0, k), most_recent: recent.slice(0, k), arousal_only: arousal.slice(0, k) },
  });
}

fs.writeFileSync(path.join(outDir, 'episodes.csv'), rows.join('\n') + '\n');
fs.writeFileSync(path.join(outDir, 'picks.json'), JSON.stringify(picks, null, 2));
fs.writeFileSync(
  path.join(outDir, 'config.json'),
  JSON.stringify({ unit, k, input: input ?? 'demo (synthetic)', selector: CONFIG.selector, prompt_version: CONFIG.promptVersion, generated_at: new Date().toISOString() }, null, 2),
);
console.log(`${picks.length} ${unit}s, ${rows.length - 1} episodes → ${outDir}/ (episodes.csv, picks.json, config.json)`);
