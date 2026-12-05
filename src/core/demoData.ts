/**
 * SYNTHETIC demo data shaped like DAPPER (recalled daily events + check-ins +
 * wrist/ring biosignals). It is NOT DAPPER: values are generated from a fixed
 * seed so the app, tests and offline selector run without the real dataset.
 * Replace by plugging Memory Palace's store into memoryPalace.ts.
 *
 * Friday 2019-12-06 for P2026 is hand-written to mirror the Memory Palace demo
 * and to contain one clear case for each agent:
 *   - 14:00 project meeting: body very activated, remembered as calm/content → emotion
 *   - 16:00 group presentation: neutral check-in, remembered as awful       → reasoning
 *   - 09:00 coursework: remembered more positively AND more intense         → tie-break
 */
import { affectLabel } from './discrepancy';
import type { AffectReport, DaySignals, Episode, EpisodeKind, EpisodeSource, MemoryStore, ParticipantMeta, UserMemory } from './types';
import { toMinutes } from './types';

// ---------- seeded RNG ----------
function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}
type Rng = () => number;
const gauss = (rng: Rng) => {
  const u = Math.max(rng(), 1e-9);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng());
};
const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));
const r1 = (x: number) => Math.round(x * 10) / 10;

// ---------- episode specs ----------
type Scales = [feeling: number, energy: number, positive: number, negative: number];
interface EpisodeSpec {
  start: string;
  end: string;
  title: string;
  activity: string;
  place: string;
  people: string[];
  kind: EpisodeKind;
  source: EpisodeSource;
  description: string;
  checkin?: Scales;
  night?: Scales;
  /** 0..1, drives the body signals */
  activation: number;
  /** explicit labels (otherwise derived) */
  checkinLabel?: string;
  nightLabel?: string;
}

const report = (s: Scales | undefined, label?: string): AffectReport | undefined =>
  s && { label: label ?? affectLabel(s[0], s[1]), feeling: s[0], energy: s[1], positive: s[2], negative: s[3] };

const FRIDAY_P2026: EpisodeSpec[] = [
  {
    start: '09:00', end: '10:00', title: 'Coursework · Department', activity: 'Coursework', place: 'Department', people: ['Teacher'],
    kind: 'work', source: 'recalled+checkin', description: 'Morning coursework in the department building with teacher.',
    checkin: [1, 2, 2.8, 4.6], night: [2, 4, 2.2, 4.6], checkinLabel: 'Low', nightLabel: 'Stressed', activation: 0.7,
  },
  {
    start: '10:00', end: '11:30', title: 'Coursework · Department', activity: 'Coursework', place: 'Department', people: ['Teacher'],
    kind: 'work', source: 'recalled+checkin', description: 'Continued coursework in the department with teacher.',
    checkin: [2, 2, 2.6, 3.4], night: [3, 2, 3.0, 2.8], checkinLabel: 'Low', activation: 0.45,
  },
  {
    start: '12:00', end: '13:00', title: 'Recalled event', activity: 'Lunch', place: 'Cafeteria', people: ['Classmates'],
    kind: 'recalled', source: 'recalled-only', description: 'Lunch with classmates in the cafeteria.',
    night: [2, 4, 1.8, 3.8], nightLabel: 'Stressed', activation: 0.65,
  },
  {
    start: '13:15', end: '13:45', title: 'Recalled event', activity: 'Phone call', place: 'Department', people: ['Friend'],
    kind: 'recalled', source: 'recalled-only', description: 'A short phone call with a friend between classes.',
    night: [4, 4, 3.8, 1.4], nightLabel: 'Excited', activation: 0.4,
  },
  {
    start: '14:00', end: '15:00', title: 'Project meeting · Department', activity: 'Project meeting', place: 'Department', people: ['Advisor'],
    kind: 'work', source: 'recalled+checkin', description: 'Afternoon project meeting with advisor in the department.',
    checkin: [2, 4, 2.2, 3.6], night: [4, 2, 3.6, 1.6], checkinLabel: 'Tense', nightLabel: 'Content', activation: 0.9,
  },
  {
    start: '16:00', end: '17:00', title: 'Group presentation · Seminar room', activity: 'Group presentation', place: 'Seminar room', people: ['Classmates', 'Teacher'],
    kind: 'work', source: 'recalled+checkin', description: 'Group presentation in the seminar room with classmates and teacher.',
    checkin: [3, 3, 3.0, 2.2], night: [1, 5, 1.4, 4.4], checkinLabel: 'Okay', nightLabel: 'Awful', activation: 0.35,
  },
  {
    start: '17:45', end: '18:15', title: 'Detected · Department', activity: 'Work', place: 'Department', people: [],
    kind: 'work', source: 'detected', description: 'Time in the department, detected from location.', activation: 0.2,
  },
  {
    start: '20:00', end: '20:30', title: 'Detected · Library', activity: 'Study', place: 'Library', people: [],
    kind: 'work', source: 'detected', description: 'Time in the library, detected from location.', activation: 0.15,
  },
  {
    start: '21:30', end: '22:00', title: 'Detected · Home', activity: 'Home', place: 'Home', people: [],
    kind: 'home', source: 'detected', description: 'Back home in the evening, detected from location.', activation: 0.05,
  },
];

const TEMPLATES: Array<Omit<EpisodeSpec, 'start' | 'end' | 'source' | 'checkin' | 'night' | 'activation' | 'description'> & { minutes: [number, number]; act: [number, number]; when: [number, number] }> = [
  { when: [8, 17], title: 'Coursework · Department', activity: 'Coursework', place: 'Department', people: ['Teacher'], kind: 'work', minutes: [50, 100], act: [0.3, 0.8] },
  { when: [9, 17], title: 'Lab meeting · Department', activity: 'Lab meeting', place: 'Department', people: ['Advisor', 'Lab mates'], kind: 'work', minutes: [45, 90], act: [0.4, 0.9] },
  { when: [8, 21], title: 'Studying · Library', activity: 'Studying', place: 'Library', people: [], kind: 'work', minutes: [60, 120], act: [0.1, 0.5] },
  { when: [9, 16], title: 'Exam · Lecture hall', activity: 'Exam', place: 'Lecture hall', people: ['Classmates'], kind: 'work', minutes: [60, 90], act: [0.6, 1.0] },
  { when: [10, 20], title: 'Part-time job · Café', activity: 'Part-time job', place: 'Café', people: ['Customers', 'Manager'], kind: 'work', minutes: [90, 180], act: [0.3, 0.7] },
  { when: [11.5, 14], title: 'Lunch · Cafeteria', activity: 'Lunch', place: 'Cafeteria', people: ['Friends'], kind: 'social', minutes: [30, 60], act: [0.1, 0.5] },
  { when: [17, 22], title: 'Call with parent · Home', activity: 'Phone call', place: 'Home', people: ['Parent'], kind: 'social', minutes: [15, 40], act: [0.2, 0.8] },
  { when: [18, 21], title: 'Dinner · Home', activity: 'Dinner', place: 'Home', people: ['Roommate'], kind: 'home', minutes: [30, 60], act: [0.05, 0.4] },
  { when: [7, 21], title: 'Workout · Gym', activity: 'Workout', place: 'Gym', people: [], kind: 'leisure', minutes: [40, 75], act: [0.5, 0.9] },
  { when: [7, 19], title: 'Commute · Bus', activity: 'Commute', place: 'Bus', people: [], kind: 'commute', minutes: [20, 45], act: [0.1, 0.4] },
  { when: [19, 23], title: 'Relaxing · Home', activity: 'Relaxing', place: 'Home', people: [], kind: 'home', minutes: [45, 120], act: [0.0, 0.2] },
];

function partOfDay(min: number) {
  return min < 12 * 60 ? 'Morning' : min < 17 * 60 ? 'Afternoon' : 'Evening';
}

function randomDay(rng: Rng): EpisodeSpec[] {
  const specs: EpisodeSpec[] = [];
  let t = 8 * 60 + Math.floor(rng() * 4) * 15;
  const n = 6 + Math.floor(rng() * 4);
  for (let i = 0; i < n && t < 21 * 60 + 30; i++) {
    const fitting = TEMPLATES.filter((x) => t >= x.when[0] * 60 && t <= x.when[1] * 60);
    const pool = fitting.length ? fitting : TEMPLATES;
    const tpl = pool[Math.floor(rng() * pool.length)];
    const dur = Math.round((tpl.minutes[0] + rng() * (tpl.minutes[1] - tpl.minutes[0])) / 15) * 15 || 15;
    const start = t;
    const end = Math.min(start + dur, 23 * 60);
    const activation = tpl.act[0] + rng() * (tpl.act[1] - tpl.act[0]);
    const u = rng();
    const source: EpisodeSource = u < 0.5 ? 'recalled+checkin' : u < 0.8 ? 'recalled-only' : 'detected';

    // "True" state, then check-in ≈ truth, night recall = truth + a recall bias.
    const valence = clamp(3 + gauss(rng) * 1.1 - activation * 0.8, 1, 5);
    const energy = clamp(1 + activation * 4 + gauss(rng) * 0.5, 1, 5);
    const truth: Scales = [valence, energy, clamp(valence * 0.8 + 0.4 + gauss(rng) * 0.3, 1, 5), clamp(5.4 - valence * 0.9 + gauss(rng) * 0.3, 1, 5)];
    const b = rng();
    const bias: Scales = b < 0.6 ? [0, 0, 0, 0] : b < 0.8 ? [1.6, -1.6, 1.0, -1.2] : [-1.6, 1.6, -1.0, 1.4];
    const noisy = (s: Scales, extra: Scales): Scales => [
      Math.round(clamp(s[0] + extra[0] + gauss(rng) * 0.4, 1, 5)),
      Math.round(clamp(s[1] + extra[1] + gauss(rng) * 0.4, 1, 5)),
      r1(clamp(s[2] + extra[2] + gauss(rng) * 0.2, 1, 5)),
      r1(clamp(s[3] + extra[3] + gauss(rng) * 0.2, 1, 5)),
    ];
    const withPeople = tpl.people.length ? ` with ${tpl.people.join(' and ').toLowerCase()}` : '';
    const { when: _when, minutes: _minutes, act: _act, ...base } = tpl;
    specs.push({
      ...base,
      title: source === 'recalled-only' ? 'Recalled event' : source === 'detected' ? `Detected · ${tpl.place}` : tpl.title,
      kind: source === 'recalled-only' ? 'recalled' : tpl.kind,
      start: hhmm(start),
      end: hhmm(end),
      source,
      activation,
      description: `${partOfDay(start)} ${tpl.activity.toLowerCase()} at ${tpl.place.toLowerCase()}${withPeople}.`,
      checkin: source === 'recalled+checkin' ? noisy(truth, [0, 0, 0, 0]) : undefined,
      night: source === 'detected' ? undefined : noisy(truth, bias),
    });
    t = end + 15 + Math.floor(rng() * 4) * 15;
  }
  return specs;
}

function hhmm(min: number) {
  return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
}

// ---------- signals ----------
function generateSignals(pid: string, date: string, specs: EpisodeSpec[], rng: Rng): DaySignals {
  const N = 1440;
  const act = new Float64Array(N);
  for (const s of specs) {
    const a = toMinutes(s.start);
    const b = toMinutes(s.end);
    for (let m = a; m < Math.min(N, b + 120); m++) {
      const rampIn = Math.min(1, (m - a + 1) / 6);
      const tail = m < b ? 1 : Math.exp(-(m - b) / 15);
      // a peak somewhere in the first half, so "time to settle" is meaningful
      const shape = m < b ? 0.75 + 0.25 * Math.sin(Math.PI * Math.min(1, (m - a) / Math.max(1, (b - a) * 0.6))) : 1;
      act[m] = Math.max(act[m], s.activation * rampIn * tail * shape);
    }
  }
  const kindMove: Record<EpisodeKind, number> = { work: 0.25, home: 0.3, social: 0.45, leisure: 1.6, commute: 1.2, recalled: 0.35 };
  const move = new Float64Array(N);
  for (let m = 0; m < N; m++) move[m] = m < 7 * 60 || m >= 23 * 60 ? 0.04 : 0.35;
  for (const s of specs) for (let m = toMinutes(s.start); m < toMinutes(s.end); m++) move[m] = kindMove[s.kind];

  const hr: number[] = [];
  const sc: number[] = [];
  const movement: number[] = [];
  const restHr = 60 + rng() * 10;
  let hrNoise = 0;
  let scLevel = 0.15;
  for (let m = 0; m < N; m++) {
    const asleep = m < 7 * 60 || m >= 23 * 60;
    hrNoise = hrNoise * 0.7 + gauss(rng) * 2.2;
    const mv = Math.max(0, move[m] + gauss(rng) * 0.15 * (asleep ? 0.2 : 1));
    // occasional small activation bumps that are not episodes
    const bump = !asleep && rng() < 0.004 ? 0.4 : 0;
    hr.push(Math.round(restHr - (asleep ? 9 : 0) + 24 * act[m] + 5 * mv + hrNoise + bump * 10));
    const target = 0.14 + 0.95 * act[m] + bump * 0.3 + (asleep ? -0.05 : 0);
    scLevel += (target - scLevel) * 0.08 + gauss(rng) * 0.01;
    sc.push(Math.round(Math.max(0.05, scLevel) * 100) / 100);
    movement.push(Math.round(mv * 100) / 100);
  }

  // Baseline = awake minutes with no episode activation.
  const idx = [...Array(N).keys()].filter((m) => m >= 7 * 60 && m < 23 * 60 && act[m] < 0.02);
  const ms = (arr: number[]) => {
    const vals = idx.map((i) => arr[i]);
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    const sd = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length) || 1;
    return { mean: Math.round(mean * 100) / 100, sd: Math.max(Math.round(sd * 100) / 100, 0.02) };
  };
  const baseline = { hr: ms(hr), sc: ms(sc), movement: ms(movement) };
  // Floor the HR sd so a very steady baseline doesn't make every bump "huge".
  baseline.hr.sd = Math.max(baseline.hr.sd, 7);
  baseline.sc.sd = Math.max(baseline.sc.sd, 0.25);
  const arousal = hr.map((h, i) => {
    const z = 0.5 * ((h - baseline.hr.mean) / baseline.hr.sd) + 0.5 * ((sc[i] - baseline.sc.mean) / baseline.sc.sd);
    return Math.round(Math.tanh(z / 2.2) * 100) / 100;
  });

  return { participantId: pid, date, startMinute: 0, stepMinutes: 1, hr, sc, movement, arousal, baseline, device: 'Ring' };
}

// ---------- store ----------
const PARTICIPANTS = ['P2026', 'P1013', 'P3051', 'P4120', 'P5207', 'P6118'];
/** Mondays of the demo weeks; each week is Monday–Friday. */
const MONDAYS = ['2019-11-11', '2019-11-18', '2019-11-25', '2019-12-02'];
/**
 * Which weeks each demo participant was "recorded", so the calendar has something to choose.
 * P2026's week of 2–6 Dec holds the hand-written Friday the tests rely on. Days are seeded
 * per participant and date, so adding weeks never changes an existing day.
 */
const WEEKS_OF: Record<string, string[]> = {
  P2026: MONDAYS,
  P1013: ['2019-11-11', '2019-11-18'],
  P3051: ['2019-11-18', '2019-11-25'],
  P4120: ['2019-11-25', '2019-12-02'],
  P5207: ['2019-11-11', '2019-12-02'],
  P6118: ['2019-11-18', '2019-12-02'],
};
const weekdays = (monday: string) =>
  [0, 1, 2, 3, 4].map((i) => new Date(Date.parse(`${monday}T00:00:00Z`) + i * 86400000).toISOString().slice(0, 10));
const DAYS_OF: Record<string, string[]> = Object.fromEntries(Object.entries(WEEKS_OF).map(([p, ws]) => [p, ws.flatMap(weekdays)]));
const hasDay = (pid: string, date: string) => DAYS_OF[pid]?.includes(date) ?? false;

interface DayData {
  episodes: Episode[];
  signals: DaySignals;
}

function buildDay(pid: string, date: string): DayData {
  const rng = mulberry32(hashString(`${pid}|${date}`));
  const specs = pid === 'P2026' && date === '2019-12-06' ? FRIDAY_P2026 : randomDay(rng);
  const episodes: Episode[] = specs.map((s, i) => ({
    id: `${pid}-${date}-e${i + 1}`,
    participantId: pid,
    date,
    start: s.start,
    end: s.end,
    title: s.title,
    activity: s.activity,
    place: s.place,
    people: s.people,
    kind: s.kind,
    source: s.source,
    description: s.description,
    descriptionGenerated: true,
    checkin: report(s.checkin, s.checkinLabel),
    nightRecall: report(s.night, s.nightLabel),
  }));
  return { episodes, signals: generateSignals(pid, date, specs, rng) };
}

/** Where saved user memories live (localStorage in the browser; memory only in Node). */
export interface MemoryPersistence {
  load(): Record<string, UserMemory>;
  save(all: Record<string, UserMemory>): void;
}

/** Lazily generated, cached in memory. */
export function createDemoStore(persist?: MemoryPersistence): MemoryStore {
  const cache = new Map<string, DayData>();
  const memories: Record<string, UserMemory> = persist?.load() ?? {};
  const withMemory = (e: Episode): Episode => (memories[e.id] ? { ...e, userMemory: memories[e.id] } : e);
  const day = (pid: string, date: string) => {
    const key = `${pid}|${date}`;
    if (!cache.has(key)) cache.set(key, buildDay(pid, date));
    return cache.get(key)!;
  };
  return {
    listParticipants(): ParticipantMeta[] {
      return PARTICIPANTS.map((id) => ({ id, label: `Participant ${id}`, days: DAYS_OF[id], hasBody: true }));
    },
    listEpisodes(pid, date) {
      if (!hasDay(pid, date)) return [];
      return day(pid, date).episodes.map(withMemory);
    },
    getEpisode(id) {
      const m = /^(P\d+)-(\d{4}-\d{2}-\d{2})-e\d+$/.exec(id);
      if (!m) return undefined;
      return this.listEpisodes(m[1], m[2]).find((e) => e.id === id);
    },
    getDaySignals(pid, date) {
      if (!hasDay(pid, date)) return undefined;
      return day(pid, date).signals;
    },
    saveUserMemory(id, memory) {
      memories[id] = memory;
      persist?.save(memories);
    },
  };
}
