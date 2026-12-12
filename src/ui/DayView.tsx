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

/** Film time as m:ss (or h:mm:ss). */
function filmClock(s: number): string {
  const t = Math.max(0, Math.round(s));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const ss = String(t % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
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
  /** How many of today's moments have enough of a body record to reflect on. */
  reflectableCount?: number;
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

  // Film days (pilot): the page is about the films watched, not the clock of the day.
  const films = episodes.filter((e) => e.level === 'container' && e.film);
  const filmTitles = films.map((f) => f.film?.title ?? f.title);
  const scenes = films.length ? episodes.filter((e) => e.level !== 'container') : episodes;

  return (
    <main className="day">
      <header className="day-head">
        <div>
          {films.length ? (
            <>
              <h1>{filmTitles.join(' · ')}</h1>
              <p className="day-sub muted">
                Watched {dayTitle(props.date).split(', ').slice(0, 2).join(', ')} · {scenes.length} {scenes.length === 1 ? 'moment' : 'moments'} from the film{films.length > 1 ? 's' : ''}
                {props.reflectableCount !== undefined && props.reflectableCount < scenes.length && ` · ${props.reflectableCount} you can reflect on`}
              </p>
            </>
          ) : (
            <>
              <h1>{dayTitle(props.date).split(', ').slice(0, 2).join(', ')}</h1>
              <p className="day-sub muted">
                {dayTitle(props.date).split(', ')[2]} · {episodes.length} {episodes.length === 1 ? 'moment' : 'moments'}
                {props.reflectableCount !== undefined && props.reflectableCount < episodes.length && ` · ${props.reflectableCount} you can reflect on`}
              </p>
            </>
          )}
        </div>
        <button
          className="btn primary"
          onClick={props.onReflectToday}
          disabled={!props.onReflectToday}
          title={props.onReflectToday ? undefined : films.length ? 'No moment of the film has enough of a body record to reflect on' : 'No moment today has enough of a body record to reflect on'}
        >
          {films.length ? (films.length > 1 ? 'Reflect on the films' : 'Reflect on the film') : 'Reflect on today'}
        </button>
      </header>
      <nav className="day-tabs" aria-label="Day">
        {props.participant.days.filter((d) => weekOf(d) === weekOf(props.date)).map((d) => {
          const dt = new Date(`${d}T12:00:00`);
          return (
            <button key={d} className={d === props.date ? 'on' : ''} aria-pressed={d === props.date} onClick={() => props.onDate(d)}>
              {dt.toLocaleDateString('en-US', { weekday: 'short' })} {dt.getDate()}
            </button>
          );
        })}
      </nav>

      <section className="timeline" aria-label="Body signals">
        <div className="timeline-bar">
          <span className="eyebrow">Body signals{signals?.simulated ? ` · ${signals.device}` : ''}</span>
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
        <h2>Moments</h2>
        <div className="list">
          {episodes.map((e) => {
            const dur = durationMinutes(e);
            // film moments: where in the film (m:ss into it), and the title without the film's name when there is one film
            const inFilm = films.length > 0 && e.level !== 'container';
            const when = inFilm && e.filmPosition ? filmClock(e.filmPosition.start_s) : e.level === 'container' && films.length ? 'Whole film' : e.start;
            const title = films.length === 1 && inFilm ? e.title.replace(/\s*·\s*[^·]+$/, '') : e.title;
            return (
              <button key={e.id} className={`moment ${props.selectedId === e.id ? 'selected' : ''}`} onClick={() => props.onSelect(e.id)}>
                <div className="moment-time">
                  <strong>{when}</strong>
                  <span className="muted small">{inFilm && e.filmPosition ? 'into the film · ' : ''}{dur >= 60 ? `${Math.floor(dur / 60)}h${dur % 60 ? ` ${dur % 60}m` : ''}` : `${dur}m`}</span>
                </div>
                <span className={`moment-icon src-${e.source} kind-${e.kind}`}>{kindIcon(e, 16)}</span>
                <div className="moment-main">
                  <div>{title}</div>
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
