/**
 * Field-study session plan: which recorded moments a participant reflects on, in which condition,
 * in which order. The researcher view builds and reviews it; the session flow reads it.
 *
 * Design (decided by the group, Dec 2026): two recording days, one reflection session on day 3.
 * - N events (default 4), split evenly over the recording days.
 * - Within each day, half are "system" (memory help from the recording + guided chat) and half
 *   "control" (the same time with an unguided prompt), so condition is balanced across event age.
 * - Presentation order alternates conditions; whether it starts with system or control is
 *   counterbalanced across participants (`firstCondition`).
 * Every moment is seen once. Selection is seeded, so a plan can be rebuilt exactly from its seed.
 *
 * Saved by the local API as data/study/plans/<dataset>/<participant>.json (server/study.ts).
 */
import { canReveal, scoreEpisodes } from './selector';
import type { Episode, MemoryStore } from './types';
import { durationMinutes, toMinutes } from './types';

export type StudyCondition = 'system' | 'control';

export interface StudyDesign {
  events: number;
  /** a moment must last this long (minutes) to be used */
  minMinutes: number;
  maxMinutes: number;
  /** two chosen moments on the same day must be at least this far apart (minutes), when possible */
  minGapMinutes: number;
  firstCondition: StudyCondition;
}

export const DEFAULT_DESIGN: StudyDesign = { events: 4, minMinutes: 10, maxMinutes: 60, minGapMinutes: 15, firstCondition: 'system' };

export interface StudyPlanEvent {
  /** 1-based presentation order */
  order: number;
  episode_id: string;
  date: string;
  start: string;
  end: string;
  title: string;
  duration_min: number;
  condition: StudyCondition;
}

export interface StudyPlanChange {
  at: string;
  action: 'generate' | 'swap' | 'lock' | 'unlock' | 'note';
  detail?: string;
}

export interface StudyPlan {
  version: 1;
  dataset: string;
  participant: string;
  seed: string;
  design: StudyDesign;
  status: 'draft' | 'locked';
  created_at: string;
  updated_at: string;
  locked_at?: string;
  events: StudyPlanEvent[];
  /** what the researcher changed, in order (generated, swapped, locked) */
  changes: StudyPlanChange[];
  /** problems the researcher should know about (too few moments, no body record, …) */
  warnings: string[];
  note?: string;
}

/** Seeded random numbers in [0, 1), the same for the same seed. */
export function seededRandom(seed: string): () => number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return ((h ^= h >>> 16) >>> 0) / 4294967296;
  };
}

function shuffle<T>(xs: T[], rand: () => number): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Moments that can be used: right length, and the body record covers enough of them to score a sketch. */
export function eligible(ep: Episode, store: MemoryStore, design: StudyDesign = DEFAULT_DESIGN): boolean {
  const d = durationMinutes(ep);
  return d >= design.minMinutes && d <= design.maxMinutes && canReveal(ep, store);
}

/** Why a moment can't be used (for the review list), or null if it can. */
export function ineligibleReason(ep: Episode, store: MemoryStore, design: StudyDesign = DEFAULT_DESIGN): string | null {
  const d = durationMinutes(ep);
  if (d < design.minMinutes) return `shorter than ${design.minMinutes} min`;
  if (d > design.maxMinutes) return `longer than ${design.maxMinutes} min`;
  if (!canReveal(ep, store)) return 'body record too thin';
  return null;
}

const far = (a: Episode, b: Pick<Episode, 'start' | 'end'>, gap: number) =>
  toMinutes(a.start) >= toMinutes(b.end) + gap || toMinutes(b.start) >= toMinutes(a.end) + gap;

/**
 * Pick `n` moments from one day: the selector's ranking, preferring moments that are apart in time
 * and of different kinds, so the recalls don't lean on each other. Constraints are relaxed in turn
 * when a day is sparse.
 */
function pickDay(cands: Episode[], n: number, store: MemoryStore, design: StudyDesign): Episode[] {
  const ranked = scoreEpisodes(store, cands, 'full').map((s) => cands.find((e) => e.id === s.id)!);
  const chosen: Episode[] = [];
  const rules: Array<(e: Episode) => boolean> = [
    (e) => chosen.every((c) => far(e, c, design.minGapMinutes) && (c.category ?? c.kind) !== (e.category ?? e.kind)),
    (e) => chosen.every((c) => far(e, c, design.minGapMinutes)),
    (e) => chosen.every((c) => far(e, c, 0)),
  ];
  for (const ok of rules)
    for (const e of ranked) if (chosen.length < n && !chosen.includes(e) && ok(e)) chosen.push(e);
  return chosen;
}

/** Put the chosen moments in presentation order and give each its condition. */
function arrange(byDay: Array<{ date: string; eps: Episode[] }>, design: StudyDesign, rand: () => number): StudyPlanEvent[] {
  const sys: Episode[] = [];
  const ctl: Episode[] = [];
  for (const { eps } of byDay) {
    // within a day, half and half; an odd one out goes to whichever condition has fewer so far
    const s = shuffle(eps, rand);
    s.forEach((e, i) => {
      const half = Math.floor(s.length / 2);
      if (i < half) sys.push(e);
      else if (i < 2 * half) ctl.push(e);
      else (sys.length <= ctl.length ? sys : ctl).push(e);
    });
  }
  const queues = { system: shuffle(sys, rand), control: shuffle(ctl, rand) };
  const other = (c: StudyCondition): StudyCondition => (c === 'system' ? 'control' : 'system');
  const out: StudyPlanEvent[] = [];
  let next = design.firstCondition;
  while (queues.system.length || queues.control.length) {
    const c = queues[next].length ? next : other(next);
    const e = queues[c].shift()!;
    out.push({ order: out.length + 1, episode_id: e.id, date: e.date, start: e.start, end: e.end, title: e.title, duration_min: durationMinutes(e), condition: c });
    next = other(c);
  }
  return out;
}

export function buildPlan(
  store: MemoryStore,
  opts: { dataset: string; participant: string; seed?: string; design?: Partial<StudyDesign>; now?: Date },
): StudyPlan {
  const design = { ...DEFAULT_DESIGN, ...opts.design };
  const seed = opts.seed ?? `${opts.participant}-${Math.floor(Math.random() * 1e6)}`;
  const rand = seededRandom(seed);
  const p = store.listParticipants().find((x) => x.id === opts.participant);
  const warnings: string[] = [];
  const days = (p?.days ?? [])
    .map((date) => ({ date, cands: store.listEpisodes(opts.participant, date).filter((e) => eligible(e, store, design)) }))
    .filter((d) => d.cands.length);
  if (!days.length) warnings.push('No usable moments: none is the right length with enough body record.');
  // even split over the days; a day short of moments hands its share to the others
  const want = new Map(days.map((d, i) => [d.date, Math.floor(design.events / days.length) + (i < design.events % days.length ? 1 : 0)]));
  for (let pass = 0; pass < 2; pass++) {
    let spare = 0;
    for (const d of days) {
      const w = want.get(d.date)!;
      if (d.cands.length < w) {
        spare += w - d.cands.length;
        want.set(d.date, d.cands.length);
      }
    }
    for (const d of days) {
      const room = d.cands.length - want.get(d.date)!;
      const add = Math.min(room, spare);
      want.set(d.date, want.get(d.date)! + add);
      spare -= add;
    }
  }
  const byDay = days.map((d) => ({ date: d.date, eps: pickDay(d.cands, want.get(d.date)!, store, design) }));
  const total = byDay.reduce((n, d) => n + d.eps.length, 0);
  if (total < design.events) warnings.push(`Only ${total} usable moment${total === 1 ? '' : 's'} for ${design.events} events.`);
  if (days.length && days.length !== 2) warnings.push(`${days.length} recording day${days.length === 1 ? '' : 's'} with usable moments (the design expects 2).`);
  const counts = byDay.map((d) => d.eps.length);
  if (counts.length > 1 && Math.max(...counts) - Math.min(...counts) > 1) warnings.push(`Moments are uneven across days: ${byDay.map((d) => `${d.date} ${d.eps.length}`).join(', ')}.`);
  const now = (opts.now ?? new Date()).toISOString();
  return {
    version: 1,
    dataset: opts.dataset,
    participant: opts.participant,
    seed,
    design,
    status: 'draft',
    created_at: now,
    updated_at: now,
    events: arrange(byDay, design, rand),
    changes: [{ at: now, action: 'generate', detail: `seed ${seed}` }],
    warnings,
  };
}

/** Moments that could replace event `order`: same day, usable, not already in the plan. */
export function alternatives(plan: StudyPlan, order: number, store: MemoryStore): Episode[] {
  const ev = plan.events.find((e) => e.order === order);
  if (!ev) return [];
  const used = new Set(plan.events.map((e) => e.episode_id));
  return store.listEpisodes(plan.participant, ev.date).filter((e) => !used.has(e.id) && eligible(e, store, plan.design));
}

/** Replace one event's moment, keeping its condition and place in the order. */
export function swapEvent(plan: StudyPlan, order: number, ep: Episode, now = new Date()): StudyPlan {
  if (plan.status === 'locked') throw new Error('The plan is locked');
  const at = now.toISOString();
  const old = plan.events.find((e) => e.order === order);
  return {
    ...plan,
    updated_at: at,
    events: plan.events.map((e) =>
      e.order === order ? { ...e, episode_id: ep.id, date: ep.date, start: ep.start, end: ep.end, title: ep.title, duration_min: durationMinutes(ep) } : e,
    ),
    changes: [...plan.changes, { at, action: 'swap', detail: `#${order}: ${old?.episode_id} → ${ep.id}` }],
  };
}

export function setLocked(plan: StudyPlan, locked: boolean, now = new Date()): StudyPlan {
  const at = now.toISOString();
  return {
    ...plan,
    status: locked ? 'locked' : 'draft',
    updated_at: at,
    ...(locked ? { locked_at: at } : { locked_at: undefined }),
    changes: [...plan.changes, { at, action: locked ? 'lock' : 'unlock' }],
  };
}
