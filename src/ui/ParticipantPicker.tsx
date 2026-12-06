/**
 * Participant + week picker (top bar). Left: a month calendar where each week with
 * recordings can be picked (with how many people were recorded that week). Right:
 * the people recorded in the chosen week, searchable. Choosing a person opens that
 * week for them.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ParticipantMeta } from '../core/types';

// Dates are plain YYYY-MM-DD strings, handled in UTC so the browser's time zone never shifts a day.
const DAY_MS = 86400000;
const toTime = (d: string) => Date.parse(`${d}T00:00:00Z`);
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const addDays = (d: string, n: number) => iso(toTime(d) + n * DAY_MS);
/** Monday of the week containing `d`. */
export const weekOf = (d: string) => addDays(d, -((new Date(toTime(d)).getUTCDay() + 6) % 7));
// en-US, like the rest of the app ("December 6, 2019").
const fmt = (d: string, o: Intl.DateTimeFormatOptions) => new Date(toTime(d)).toLocaleDateString('en-US', { timeZone: 'UTC', ...o });

/** "Dec 2–6, 2019", "Nov 29 – Dec 3, 2019", over the days given (or Monday–Friday). */
export function weekLabel(monday: string, days?: string[]): string {
  const inWeek = (days ?? []).filter((d) => weekOf(d) === monday).sort();
  const a = inWeek[0] ?? monday;
  const b = inWeek.at(-1) ?? addDays(monday, 4);
  const sameMonth = a.slice(0, 7) === b.slice(0, 7);
  const year = b.slice(0, 4);
  if (a === b) return `${fmt(a, { month: 'short', day: 'numeric' })}, ${year}`;
  return sameMonth
    ? `${fmt(a, { month: 'short', day: 'numeric' })}–${fmt(b, { day: 'numeric' })}, ${year}`
    : `${fmt(a, { month: 'short', day: 'numeric' })} – ${fmt(b, { month: 'short', day: 'numeric' })}, ${year}`;
}

interface WeekInfo {
  days: Set<string>;
  people: ParticipantMeta[];
}

const monthStart = (key: string) => `${key}-01`;
const nextMonth = (key: string, n: number) => {
  const [y, m] = key.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return d.toISOString().slice(0, 7);
};

export function ParticipantPicker(props: {
  participants: ParticipantMeta[];
  current: ParticipantMeta;
  date: string;
  onChoose: (pid: string, date: string) => void;
}) {
  const { participants, current, date } = props;
  const [open, setOpen] = useState(false);
  const [week, setWeek] = useState(() => weekOf(date));
  const [month, setMonth] = useState(() => weekOf(date).slice(0, 7));
  const [query, setQuery] = useState('');
  const ref = useRef<HTMLDivElement>(null);

  // week (Monday) → the days recorded that week and who was recorded
  const weeks = useMemo(() => {
    const m = new Map<string, WeekInfo>();
    for (const p of participants)
      for (const d of p.days) {
        const w = weekOf(d);
        if (!m.has(w)) m.set(w, { days: new Set(), people: [] });
        const info = m.get(w)!;
        info.days.add(d);
        if (info.people.at(-1) !== p) info.people.push(p);
      }
    return m;
  }, [participants]);
  const allDays = useMemo(() => [...weeks.values()].flatMap((w) => [...w.days]).sort(), [weeks]);
  const firstMonth = allDays[0]?.slice(0, 7) ?? month;
  const lastMonth = allDays.at(-1)?.slice(0, 7) ?? month;

  // Show the person being viewed, even far down a long list.
  useEffect(() => {
    if (!open) return;
    const center = () => {
      const list = ref.current?.querySelector<HTMLElement>('.pp-list');
      const row = list?.querySelector<HTMLElement>('.pp-row.on');
      if (list && row) list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top - (list.clientHeight - row.offsetHeight) / 2;
    };
    // after layout, and again once web fonts have settled the row heights
    const id = requestAnimationFrame(center);
    document.fonts?.ready.then(center);
    return () => cancelAnimationFrame(id);
  }, [open, week]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    const onClick = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onClick);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onClick);
    };
  }, [open]);

  const toggle = () => {
    if (!open) {
      setWeek(weekOf(date));
      setMonth(weekOf(date).slice(0, 7));
      setQuery('');
    }
    setOpen(!open);
  };

  // calendar rows for the shown month: Mondays from the week of the 1st to the end of the month
  const rows: string[] = [];
  for (let w = weekOf(monthStart(month)); w.slice(0, 7) <= month; w = addDays(w, 7)) rows.push(w);

  const people = (weeks.get(week)?.people ?? []).filter((p) => p.id.toLowerCase().includes(query.trim().toLowerCase()));

  /** Open the same weekday as now if the person has it that week, else their last day that week. */
  const choose = (p: ParticipantMeta) => {
    const inWeek = p.days.filter((d) => weekOf(d) === week);
    const sameWeekday = addDays(week, (new Date(toTime(date)).getUTCDay() + 6) % 7);
    setOpen(false);
    props.onChoose(p.id, inWeek.includes(sameWeekday) ? sameWeekday : inWeek.at(-1) ?? p.days.at(-1)!);
  };

  return (
    <div className="picker" ref={ref}>
      <button className="btn small picker-btn" onClick={toggle} aria-expanded={open} aria-haspopup="dialog">
        <span>{current.label}</span>
        <span className="muted">· {weekLabel(weekOf(date), current.days)}</span>
        <span aria-hidden className="picker-caret">▾</span>
      </button>
      {open && (
        <div className="picker-pop" role="dialog" aria-label="Choose a week and a person">
          <section className="cal">
            <div className="eyebrow">Week</div>
            <div className="cal-head">
              <button className="btn ghost icon" onClick={() => setMonth(nextMonth(month, -1))} disabled={month <= firstMonth} aria-label="Previous month">‹</button>
              <strong>{fmt(monthStart(month), { month: 'long', year: 'numeric' })}</strong>
              <button className="btn ghost icon" onClick={() => setMonth(nextMonth(month, 1))} disabled={month >= lastMonth} aria-label="Next month">›</button>
            </div>
            <div className="cal-grid">
              {['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'].map((d) => <span key={d} className="cal-dow">{d}</span>)}
              <span className="cal-dow cal-count-head">people</span>
              {rows.map((w) => {
                const info = weeks.get(w);
                return (
                  <button
                    key={w}
                    className={`cal-week ${w === week ? 'on' : ''} ${w === weekOf(date) ? 'current' : ''}`}
                    disabled={!info}
                    onClick={() => setWeek(w)}
                    aria-label={info ? `Week of ${weekLabel(w, [...info.days])}, ${info.people.length} ${info.people.length === 1 ? 'person' : 'people'}` : undefined}
                    aria-pressed={w === week}
                  >
                    {[0, 1, 2, 3, 4, 5, 6].map((i) => {
                      const d = addDays(w, i);
                      return (
                        <span key={d} className={`cal-day ${d.slice(0, 7) !== month ? 'out' : ''} ${info?.days.has(d) ? 'has' : ''} ${d === date ? 'today' : ''}`}>
                          {Number(d.slice(8))}
                        </span>
                      );
                    })}
                    <span className="cal-count">{info ? info.people.length : ''}</span>
                  </button>
                );
              })}
            </div>
            <p className="muted small cal-note">Weeks with recordings can be picked. Dots mark recorded days.</p>
          </section>

          <section className="pp">
            <div className="eyebrow">
              {weeks.get(week) ? <>Recorded {weekLabel(week, [...(weeks.get(week)?.days ?? [])])}</> : 'No recordings this week'}
            </div>
            <input className="pp-search" type="search" placeholder="Search participant id" value={query} onChange={(e) => setQuery(e.target.value)} autoFocus />
            <div className="pp-list">
              {people.map((p) => {
                const n = p.days.filter((d) => weekOf(d) === week).length;
                const isCurrent = p.id === current.id && week === weekOf(date);
                return (
                  <button key={p.id} className={`pp-row ${isCurrent ? 'on' : ''}`} onClick={() => choose(p)}>
                    <span className="pp-name">{p.label}</span>
                    <span className="muted small">
                      {n} day{n === 1 ? '' : 's'}
                      {p.hasBody === false ? ' · no body signals' : ''}
                    </span>
                    {isCurrent && <span className="pp-mark">Viewing</span>}
                  </button>
                );
              })}
              {!people.length && <div className="muted small pp-empty">No one matches.</div>}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
