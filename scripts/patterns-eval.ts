/**
 * Do the patterns predict anything? Held-out-day test on real data (DAPPER).
 *
 *   npm run patterns:eval                 # every participant in data/datasets (or the sample)
 *   npm run patterns:eval -- --pid 2026   # one person, with their patterns listed
 *
 * For each person and each day: find patterns on their other days (or, with
 * --prospective, only the days before), then predict how they will recall that
 * day's moments (night recall − check-in). Compared against:
 *   zero         memory matches the moment (no shift)
 *   population   everyone's average shift (from the training days)
 *   person       this person's average shift, pulled toward 0 for few moments
 * Writes data/exports/patterns-<ts>/{summary.json, predictions.csv, patterns.json}.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createPalaceStore } from '../src/core/palace';
import { buildMemoryIndex, type MemoryIndex } from '../src/core/memorySearch';
import { findPatterns, fitOf, PATTERN_RULES, predictShift, valueOf, type Pattern } from '../src/core/patterns';
import { loadAllParticipants, loadParticipant } from '../server/palace';

const args = process.argv.slice(2);
const opt = (n: string) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const prospective = args.includes('--prospective');
const onlyPid = opt('pid');
// --rules '{"minMoments":4}' overrides the pattern rules (for sweeps)
if (opt('rules')) Object.assign(PATTERN_RULES, JSON.parse(opt('rules')!));

const bundles = onlyPid ? [loadParticipant(onlyPid)].filter((b) => b !== null) : loadAllParticipants();
if (!bundles.length) throw new Error('No Memory Palace data found (data/datasets/dapper or data/samples/dapper-sample).');
const people: MemoryIndex[] = bundles.map((b) => buildMemoryIndex(createPalaceStore(b!), b!.participant));

type Measure = 'recall_feeling' | 'recall_energy';
interface Row { pid: string; day: string; id: string; measure: Measure; truth: number; zero: number; population: number; person: number; pattern: number; from: string; fit: string; stability: number | null }
const rows: Row[] = [];
const allPatterns: Record<string, Pattern[]> = {};

for (const idx of people) {
  for (const day of idx.days) {
    const train = prospective ? idx.days.filter((d) => d < day) : idx.days.filter((d) => d !== day);
    if (!train.length) continue;
    const patterns = findPatterns(idx, { days: train });
    if (onlyPid) allPatterns[day] = patterns;
    for (const measure of ['recall_feeling', 'recall_energy'] as Measure[]) {
      const trainVals = idx.moments({ days: train }).map((m) => valueOf(m, measure)).filter((v): v is number => v !== null);
      const personMean = trainVals.reduce((a, b) => a + b, 0) / (trainVals.length + 2);
      // population mean from everyone else's training days (no leakage of this person's test day)
      const popVals = people.flatMap((o) => o.moments(o === idx ? { days: train } : {}).map((m) => valueOf(m, measure))).filter((v): v is number => v !== null);
      const population = popVals.reduce((a, b) => a + b, 0) / Math.max(1, popVals.length);
      for (const m of idx.moments({ days: [day] })) {
        const truth = valueOf(m, measure);
        if (truth === null) continue;
        const pred = predictShift(m, patterns, measure, personMean);
        const applied = patterns.find((p) => p.id === pred.from);
        rows.push({
          pid: idx.participantId, day, id: m.id, measure, truth,
          zero: 0, population, person: personMean, pattern: pred.value, from: pred.from,
          fit: applied ? fitOf(m, applied) : '',
          stability: applied?.stability ?? null,
        });
      }
    }
  }
}

const METHODS = ['zero', 'population', 'person', 'pattern'] as const;
const r3 = (x: number) => Math.round(x * 1000) / 1000;
function score(rs: Row[]) {
  const out: Record<string, unknown> = { n: rs.length };
  for (const k of METHODS) {
    const mae = rs.reduce((a, r) => a + Math.abs(r[k] - r.truth), 0) / Math.max(1, rs.length);
    const moved = rs.filter((r) => r.truth !== 0 && Math.abs(r[k]) >= 0.25);
    const dirHit = moved.filter((r) => Math.sign(r[k]) === Math.sign(r.truth)).length;
    out[k] = { mae: r3(mae), direction_hit_rate: moved.length ? r3(dirHit / moved.length) : null, direction_calls: moved.length };
  }
  return out;
}

const summary: Record<string, unknown> = {
  setup: { people: people.length, rules: { ...PATTERN_RULES }, split: prospective ? 'prospective (earlier days only)' : 'leave one day out', generated_at: new Date().toISOString() },
};
for (const measure of ['recall_feeling', 'recall_energy'] as Measure[]) {
  const rs = rows.filter((r) => r.measure === measure);
  const used = rs.filter((r) => r.from !== 'person');
  summary[measure] = {
    all_moments: score(rs),
    // the fair test of the patterns themselves: only moments where a context pattern applied
    where_a_pattern_applied: { ...score(used), share_of_moments: r3(used.length / Math.max(1, rs.length)) },
    fit_of_applied: Object.fromEntries(['fits', 'breaks', 'neither'].map((f) => [f, used.filter((r) => r.fit === f).length])),
    // does in-sample stability mean anything out of sample? (on DAPPER: no)
    by_stability: { high: score(used.filter((r) => (r.stability ?? 0) >= 0.8)), low: score(used.filter((r) => (r.stability ?? 0) < 0.8)) },
  };
}

const outDir = opt('out') ?? path.join('data', 'exports', `patterns-${new Date().toISOString().replace(/[:.]/g, '-')}`);
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));
fs.writeFileSync(
  path.join(outDir, 'predictions.csv'),
  ['pid,day,episode_id,measure,truth,zero,population,person,pattern,pattern_used,fit,stability', ...rows.map((r) => [r.pid, r.day, r.id, r.measure, r.truth, r.zero, r3(r.population), r3(r.person), r3(r.pattern), r.from, r.fit, r.stability ?? ''].join(','))].join('\n'),
);
if (onlyPid) {
  fs.writeFileSync(path.join(outDir, 'patterns.json'), JSON.stringify(allPatterns, null, 2));
  const all = findPatterns(people[0]);
  console.log(`\nPatterns for ${onlyPid} (all days):`);
  for (const p of all) console.log(`  - ${p.statement} (stability ${p.stability})${p.stats.counter.length ? `  [exceptions: ${p.stats.counter.length}]` : ''}`);
}
console.log(JSON.stringify(summary, null, 2));
console.log(`\n→ ${outDir}`);
