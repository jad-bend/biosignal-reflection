/**
 * Memory Palace's day view (timeline + moment list). This app's look is the
 * one to keep; the Memory Palace data add-on supplies the data. The reflection
 * itself opens full screen, so nothing on the day can bias the solo recall.
 */
import { useState } from 'react';
import type { SessionRecord } from '../core/session';
import { peoplePhrase } from '../core/phrases';
import { sliceSignals } from '../core/signals';
import type { DaySignals, Episode, ParticipantMeta } from '../core/types';
import { durationMinutes, toMinutes } from '../core/types';
import { weekOf } from './ParticipantPicker';
import { ArousalBand, Icon, kindIcon, LineChart } from './parts';

/** Moments shorter than this get an icon only on the timeline (a title would show as one letter). */
const NARROW_MIN = 45;

/**
 * Display smoothing for the whole-day view: the mean over +-`half` minutes, never across a gap.
 * One point per minute over 15 hours reads as noise at this scale; the episode cards stay unsmoothed.
 */
function smoothForDay(minutes: number[], values: number[], half = 2): number[] {
  return values.map((v, i) => {
    if (!Number.isFinite(v)) return v;
    let sum = 0;
    let n = 0;
    for (let j = Math.max(0, i - half); j <= Math.min(values.length - 1, i + half); j++)
      if (Math.abs(minutes[j] - minutes[i]) <= half && Number.isFinite(values[j])) {
        sum += values[j];
        n++;
      }
    return sum / n;
  });
}

/** Awake hours by default, widened to the hour to fit early or late episodes. */
function dayRange(episodes: Episode[]): [number, number] {
  const from = Math.min(8 * 60, ...episodes.map((e) => Math.floor(toMinutes(e.start) / 60) * 60));
  const to = Math.max(23 * 60, ...episodes.map((e) => Math.ceil(toMinutes(e.end) / 60) * 60));
  return [from, to];
}

function dayTitle(date: string) {
  return new Date(`${date}T12:00:00`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
}

export function DayView(props: {
  participant: ParticipantMeta;
  date: string;
  onDate: (d: string) => void;
  episodes: Episode[];
  signals?: DaySignals;
  selectedId: string | null;
  sessions: SessionRecord[];
  onSelect: (id: string) => void;
  /** Undefined when no moment today can be reflected on (no body record). */
  onReflectToday?: () => void;
}) {
  const { episodes, signals } = props;
  const [FROM, TO] = dayRange(episodes);
  const pct = (m: number) => `${((m - FROM) / (TO - FROM)) * 100}%`;
  const hours = Array.from({ length: Math.floor((TO - FROM) / 120) + 1 }, (_, i) => FROM / 60 + 2 * i).filter((h) => h * 60 > FROM && h * 60 < TO);
  const [show, setShow] = useState({ arousal: true, hr: true, sc: false, mv: false });
  const [menu, setMenu] = useState(false);
  const raw = signals ? sliceSignals(signals, FROM, TO) : null;
  const s = raw?.minutes.length
    ? { ...raw, hr: smoothForDay(raw.minutes, raw.hr), sc: smoothForDay(raw.minutes, raw.sc), movement: smoothForDay(raw.minutes, raw.movement) }
    : null;
  const reflected = new Set(props.sessions.filter((x) => x.completed && x.episode_id).map((x) => x.episode_id));

  return (
    <main className="day">
      <header className="day-head hero">
        <div>
          <h1>{dayTitle(props.date).split(',')[0]}</h1>
          <p className="hero-sub">{dayTitle(props.date).split(', ').slice(1).join(', ')}</p>
        </div>
        <div className="day-actions">
          <nav className="day-tabs">
            {props.participant.days.filter((d) => weekOf(d) === weekOf(props.date)).map((d) => {
              const dt = new Date(`${d}T12:00:00`);
              return (
                <button key={d} className={d === props.date ? 'on' : ''} onClick={() => props.onDate(d)}>
                  <span>{dt.toLocaleDateString('en-US', { weekday: 'short' }).toUpperCase()}</span>
                  <strong>{dt.getDate()}</strong>
                </button>
              );
            })}
          </nav>
          <button
            className="btn primary"
            onClick={props.onReflectToday}
            disabled={!props.onReflectToday}
            title={props.onReflectToday ? undefined : "No moment today has enough of a body record to reflect on"}
          >
            Reflect on today
          </button>
        </div>
      </header>

      <section className="card timeline">
        <div className="timeline-bar">
          <span className="eyebrow">Timeline · awake hours{signals?.simulated ? ` · body signals ${signals.device}` : ''}</span>
          <div className="signals-menu" hidden={!s}>
            <button className="btn ghost small" onClick={() => setMenu(!menu)}>
              Signals {Object.values(show).filter(Boolean).length}/4
            </button>
            {menu && (
              <div className="menu">
                {(
                  [
                    ['arousal', 'Arousal', 'calm ↔ activated, from your body signals'],
                    ['hr', 'Heart rate', 'bpm'],
                    ['sc', 'Skin conductance', 'µS'],
                    ['mv', 'Movement', 'm/s²'],
                  ] as const
                ).map(([k, label, sub]) => (
                  <label key={k}>
                    <input type="checkbox" checked={show[k]} onChange={() => setShow({ ...show, [k]: !show[k] })} />
                    <span>
                      {label}
                      <small className="muted"> {sub}</small>
                    </span>
                  </label>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="tl-grid">
          <div className="tl-labels">
            <div style={{ height: 22 }} />
            <div className="tl-label" style={{ height: 48 }}>
              Episodes<small>{episodes.length} recorded</small>
            </div>
            {!s && <div className="tl-label" style={{ height: 40 }}>Body signals</div>}
            {s && show.arousal && <div className="tl-label" style={{ height: 18 }}>Arousal</div>}
            {s && show.hr && <div className="tl-label" style={{ height: 56 }}><span><span style={{ color: 'var(--hr)' }}>—</span> Heart rate</span></div>}
            {s && show.sc && <div className="tl-label" style={{ height: 56 }}><span><span style={{ color: 'var(--sc)' }}>—</span> Skin cond.</span></div>}
            {s && show.mv && <div className="tl-label" style={{ height: 40 }}><span><span style={{ color: 'var(--mv)' }}>—</span> Movement</span></div>}
          </div>
          <div className="tl-track">
            <div className="tl-axis">
              {hours.map((h) => (
                <span key={h} style={{ left: pct(h * 60) }}>
                  {h}:00
                </span>
              ))}
            </div>
            <div className="tl-episodes">
              {episodes.map((e) => (
                <button
                  key={e.id}
                  className={`ep-block src-${e.source} kind-${e.kind} ${durationMinutes(e) < NARROW_MIN ? 'narrow' : ''} ${props.selectedId === e.id ? 'selected' : ''}`}
                  style={{ left: pct(toMinutes(e.start)), width: `calc(${pct(toMinutes(e.end))} - ${pct(toMinutes(e.start))} - 3px)` }}
                  onClick={() => props.onSelect(e.id)}
                  title={`${e.title} ${e.start}–${e.end}`}
                >
                  {kindIcon(e, 12)}
                  {e.source !== 'detected' && durationMinutes(e) >= NARROW_MIN && <span>{e.title}</span>}
                </button>
              ))}
            </div>
            <div className="tl-signals">
              {!s && <div className="tl-empty muted small">No body signals were recorded this day.</div>}
              {s && show.arousal && <ArousalBand minutes={s.minutes} values={s.arousal} from={FROM} to={TO} height={18} />}
              {s && show.hr && <LineChart minutes={s.minutes} values={s.hr} from={FROM} to={TO} color="var(--hr)" height={56} baseline={signals!.baseline.hr.mean} />}
              {s && show.sc && <LineChart minutes={s.minutes} values={s.sc} from={FROM} to={TO} color="var(--sc)" height={56} baseline={signals!.baseline.sc.mean} />}
              {s && show.mv && <LineChart minutes={s.minutes} values={s.movement} from={FROM} to={TO} color="var(--mv)" height={40} fill={false} />}
            </div>
          </div>
        </div>
      </section>

      <section className="moments">
        <h2>
          The day, moment by moment <span className="count">{episodes.length}</span>
        </h2>
        <div className="card list">
          {episodes.map((e) => {
            const dur = durationMinutes(e);
            return (
              <button key={e.id} className={`moment ${props.selectedId === e.id ? 'selected' : ''}`} onClick={() => props.onSelect(e.id)}>
                <div className="moment-time">
                  <strong>{e.start}</strong>
                  <span className="muted small">{dur >= 60 ? `${Math.floor(dur / 60)}h${dur % 60 ? ` ${dur % 60}m` : ''}` : `${dur}m`}</span>
                </div>
                <span className={`moment-icon src-${e.source} kind-${e.kind}`}>{kindIcon(e, 16)}</span>
                <div className="moment-main">
                  <div>{e.title}</div>
                  {e.people.length > 0 && <div className="muted small">with {peoplePhrase(e.people)}</div>}
                </div>
                <div className="moment-chips">{reflected.has(e.id) && <span className="reflected">{Icon.spark(12)} Reflected</span>}</div>
              </button>
            );
          })}
        </div>
      </section>
    </main>
  );
}
