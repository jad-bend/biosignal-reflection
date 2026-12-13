/**
 * Pilot home: after the participant ID, the person chooses to reflect or to look at their timeline.
 * Reflecting goes straight into the run (ReflectRun) and ends on the timeline. With films (pooled),
 * the run offers every film not yet reflected on, whichever day it was uploaded for, or the one film the researcher
 * chose on the console (chosen).
 */
import type { Episode } from '../core/types';

const dayName = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });

export function Home(props: { pid: string; date: string; episodes: Episode[]; pooled?: boolean; chosen?: boolean; canReflect: boolean; onReflect: () => void; onTimeline: () => void }) {
  const films = props.episodes.filter((e) => e.level === 'container');
  const titles = films.map((f) => f.film?.title ?? f.title).join(' and ');
  return (
    <main className="landing">
      <div className="landing-card wide">
        <p className="eyebrow">Participant {props.pid}</p>
        {props.chosen ? (
          <>
            <h1 className="step-title">{films.length ? 'A film to revisit' : 'This film is not here'}</h1>
            <p className="lede">{films.length ? `Today: ${titles}.` : 'The film in this link is not among your films. Ask the researcher for a new link.'}</p>
          </>
        ) : props.pooled ? (
          <>
            <h1 className="step-title">{films.length ? (films.length > 1 ? 'Films to revisit' : 'A film to revisit') : 'Nothing new to revisit'}</h1>
            <p className="lede">
              {films.length ? `Not revisited yet: ${titles}.` : 'You have revisited every film so far. A new film shows up here once it has been uploaded.'}
            </p>
          </>
        ) : (
          <>
            <h1 className="step-title">{dayName(props.date)}</h1>
            {films.length > 0 && <p className="lede">Today you watched {titles}.</p>}
          </>
        )}
        <div className="home-choices">
          <button className="choice featured no-time" onClick={props.onReflect} disabled={!props.canReflect}>
            <span className="choice-main">
              <span className="choice-title">{films.length ? (films.length > 1 ? 'Reflect on the films' : 'Reflect on the film') : 'Reflect on today'}</span>
              <span className="choice-meta">
                {props.canReflect
                  ? 'Revisit a few moments from the film: draw how they felt, see what your body recorded, then look back at them.'
                  : !props.pooled ? 'No moment from today can be revisited yet.'
                  : films.length ? 'None of its moments can be revisited: too short, or too little heart rate recorded.'
                  : 'No new film to revisit yet.'}
              </span>
            </span>
            <span className="choice-go" aria-hidden>→</span>
          </button>
          <button className="choice no-time" onClick={props.onTimeline}>
            <span className="choice-main">
              <span className="choice-title">See your timeline</span>
              <span className="choice-meta">Your days, the films and what your body recorded.</span>
            </span>
            <span className="choice-go" aria-hidden>→</span>
          </button>
        </div>
      </div>
    </main>
  );
}
