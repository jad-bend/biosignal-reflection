/**
 * The reflection session, shown full screen in one quiet reading column:
 *   Pick → Remember (write, then rate) → Talk → Again (write, then rate) → Compare
 * Nothing about the episode (check-in, night recall, body signals) is on
 * screen until the solo recall is submitted.
 */
import { useState } from 'react';
import type { Orchestrator } from '../../core/orchestrator';
import { CRISIS_RESOURCES } from '../../core/safety';
import type { ScoredEpisode } from '../../core/selector';
import type { RecallEntry, Scales, Step } from '../../core/session';
import type { DaySignals, Episode } from '../../core/types';
import { toMinutes } from '../../core/types';
import { Icon, SCALE_LABELS } from '../parts';
import { Chat } from './Chat';
import { RecallForm } from './RecallForm';

const STEPS: Array<{ key: Step[]; label: string }> = [
  { key: ['pick'], label: 'Pick' },
  { key: ['recall'], label: 'Recall' },
  { key: ['chat'], label: 'Talk' },
  { key: ['rerecall'], label: 'Recall again' },
  { key: ['compare', 'done'], label: 'Compare' },
];

function Progress({ step }: { step: Step }) {
  const cur = STEPS.findIndex((s) => s.key.includes(step));
  if (cur < 0) return <div />;
  return (
    <ol className="progress" aria-label={`Step ${cur + 1} of ${STEPS.length}`}>
      {STEPS.map((s, i) => (
        <li key={s.label} className={i < cur ? 'done' : i === cur ? 'on' : ''} aria-current={i === cur ? 'step' : undefined}>
          {s.label}
        </li>
      ))}
    </ol>
  );
}

function PickStep({ suggestions, episodes, onPick }: { suggestions: ScoredEpisode[]; episodes: Episode[]; onPick: (id: string) => void }) {
  const [more, setMore] = useState(false);
  const others = episodes
    .filter((e) => !suggestions.some((s) => s.id === e.id))
    .sort((a, b) => toMinutes(a.start) - toMinutes(b.start));
  return (
    <section className="step">
      <h1 className="step-title">Which moment would you like to revisit?</h1>
      <p className="lede">A few moments from today stood out in your data. Choose one.</p>
      <div className="choices">
        {suggestions.map((s) => {
          const ep = episodes.find((e) => e.id === s.id)!;
          return (
            <button key={s.id} className="choice" onClick={() => onPick(s.id)}>
              <span className="choice-time">{ep.start}</span>
              <span className="choice-main">
                <span className="choice-title">{ep.title}</span>
                <span className="choice-reason">{s.reason}</span>
              </span>
              <span className="choice-go" aria-hidden>→</span>
            </button>
          );
        })}
      </div>
      {!more ? (
        <button className="link quiet" onClick={() => setMore(true)}>Choose a different moment</button>
      ) : (
        <div className="choices compact">
          {others.map((e) => (
            <button key={e.id} className="choice" onClick={() => onPick(e.id)}>
              <span className="choice-time">{e.start}</span>
              <span className="choice-main"><span className="choice-title">{e.title}</span></span>
              <span className="choice-go" aria-hidden>→</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

/** One scale, three markers on a single 1–5 line: at the time, before, after. */
function ScaleTrack({ name, lo, hi, then, before, after }: { name: string; lo: string; hi: string; then: number | null; before: number; after: number | null }) {
  const pts = [
    { k: 'then', v: then },
    { k: 'before', v: before },
    { k: 'after', v: after },
  ].filter((p): p is { k: string; v: number } => p.v !== null);
  // Markers at the same value sit side by side instead of on top of each other.
  const groups = new Map<number, number>();
  return (
    <div className="track-row">
      <div className="track-name">{name}</div>
      <div className="track">
        <div className="track-line" />
        {[1, 2, 3, 4, 5].map((t) => <span key={t} className="track-tick" style={{ left: `${(t - 1) * 25}%` }} />)}
        {pts.map((p) => {
          const key = Math.round(p.v * 2) / 2;
          const n = groups.get(key) ?? 0;
          groups.set(key, n + 1);
          return (
            <span
              key={p.k}
              className={`marker m-${p.k}`}
              style={{ left: `calc(${((p.v - 1) / 4) * 100}% + ${n * 14}px)` }}
              title={`${p.k === 'then' ? 'At the time' : p.k === 'before' ? 'Before talking' : 'After talking'}: ${Number.isInteger(p.v) ? p.v : p.v.toFixed(1)}`}
            />
          );
        })}
      </div>
      <div className="track-ends"><span>{lo}</span><span>{hi}</span></div>
    </div>
  );
}

function CompareStep({ ep, solo, after, noneRoute, onSave }: {
  ep: Episode; solo: RecallEntry; after: RecallEntry | null; noneRoute: boolean; onSave: (t: string) => void;
}) {
  const [takeaway, setTakeaway] = useState('');
  const [showText, setShowText] = useState(false);
  const keys = Object.keys(SCALE_LABELS) as (keyof Scales)[];
  return (
    <section className="step">
      <h1 className="step-title">Before and after</h1>
      {noneRoute && <p className="lede">Your memory was already close to how it was at the time, so there was no conversation this time.</p>}

      <div className="legend">
        {ep.checkin && <span><i className="marker m-then" /> At the time</span>}
        <span><i className="marker m-before" /> Before talking</span>
        {after && <span><i className="marker m-after" /> After talking</span>}
      </div>
      <div className="tracks">
        {keys.map((k) => (
          <ScaleTrack
            key={k}
            name={SCALE_LABELS[k][0]}
            lo={SCALE_LABELS[k][1]}
            hi={SCALE_LABELS[k][2]}
            then={ep.checkin ? ep.checkin[k] : null}
            before={solo.scales[k]}
            after={after ? after.scales[k] : null}
          />
        ))}
      </div>

      <div className="felt">
        <figure>
          <figcaption>How it felt, before</figcaption>
          <blockquote>{solo.feeling}</blockquote>
        </figure>
        {after && (
          <figure>
            <figcaption>How it felt, after</figcaption>
            <blockquote>{after.feeling}</blockquote>
          </figure>
        )}
      </div>
      <button className="link quiet" onClick={() => setShowText(!showText)}>
        {showText ? 'Hide' : 'Show'} what you wrote about what happened
      </button>
      {showText && (
        <div className="felt">
          <figure><figcaption>Before</figcaption><p>{solo.what}</p></figure>
          {after && <figure><figcaption>After</figcaption><p>{after.what}</p></figure>}
        </div>
      )}

      <label className="field takeaway">
        <span>Anything you want to remember about this moment?</span>
        <textarea rows={2} value={takeaway} onChange={(e) => setTakeaway(e.target.value)} placeholder="Optional" />
      </label>
      <div className="step-actions">
        <button className="btn primary" onClick={() => onSave(takeaway)}>Save to this moment</button>
      </div>
    </section>
  );
}

export function CrisisPanel({ onClose }: { onClose: () => void }) {
  return (
    <section className="step crisis">
      <h1 className="step-title">Let's pause here</h1>
      <p className="lede">Something you wrote suggests you might be going through a lot right now. You don't have to work through it with an app. Please reach out to someone who can help:</p>
      <ul>
        {CRISIS_RESOURCES.map((r) => (
          <li key={r.label}>
            <strong>{r.label}:</strong> {r.detail}
          </li>
        ))}
      </ul>
      {/* REPLACE with the study protocol's wording (who is notified, and how). Nothing is sent automatically. */}
      <p className="muted small">This session has been stopped and saved.</p>
      <div className="step-actions"><button className="btn" onClick={onClose}>Close</button></div>
    </section>
  );
}

export function ReflectSession(props: {
  orch: Orchestrator;
  ep?: Episode;
  episodes: Episode[];
  suggestions: ScoredEpisode[];
  signals?: DaySignals;
  onChange: () => void;
  onClose: () => void;
}) {
  const { orch, ep, signals, onChange } = props;
  const s = orch.session;

  let body: React.ReactNode = null;
  if (s.step === 'crisis') body = <CrisisPanel onClose={props.onClose} />;
  else if (s.step === 'pick')
    body = <PickStep suggestions={props.suggestions} episodes={props.episodes} onPick={(id) => { orch.pickEpisode(id); onChange(); }} />;
  else if (!ep) body = null;
  else if (s.step === 'recall')
    body = (
      <RecallForm
        key="solo"
        title="What do you remember?"
        intro="Before looking at anything, write it in your own words."
        note="Your check-in and body data stay hidden until you've done this."
        rateTitle="How did it feel at the time?"
        submitLabel="Continue"
        onSubmit={async (entry) => {
          try {
            await orch.submitSoloRecall(entry);
          } finally {
            onChange();
          }
        }}
      />
    );
  else if (s.step === 'chat') body = <Chat orch={orch} ep={ep} signals={signals} onChange={onChange} />;
  else if (s.step === 'rerecall')
    body = (
      <RecallForm
        key="again"
        title="Now, write it again"
        intro="From the start, as you remember it now. It's fine if it's the same as before."
        rateTitle="And how did it feel at the time?"
        submitLabel="See before and after"
        onSubmit={(entry) => { orch.submitReRecall(entry); onChange(); }}
      />
    );
  else if (s.step === 'compare')
    body = (
      <CompareStep
        ep={ep}
        solo={s.solo_recall!}
        after={s.re_recall}
        noneRoute={s.route?.agent === 'none'}
        onSave={(t) => { orch.complete(t); onChange(); }}
      />
    );
  else if (s.step === 'done')
    body = (
      <section className="step done">
        <div className="done-mark">{Icon.spark(20)}</div>
        <h1 className="step-title">Saved to this moment</h1>
        {s.takeaway && <blockquote>{s.takeaway}</blockquote>}
        <p className="lede">You'll find it with this moment in your day.</p>
        <div className="step-actions center"><button className="btn primary" onClick={props.onClose}>Back to your day</button></div>
      </section>
    );

  return (
    <div className={`session ${s.step === 'chat' ? 'is-chat' : ''}`} role="dialog" aria-label="Reflection">
      <header className="session-top">
        <div className="session-ep">
          {ep && s.step !== 'pick' ? <><span>{ep.start}</span> {ep.title}</> : <span>Reflect on today</span>}
        </div>
        <Progress step={s.step} />
        <button className="btn ghost icon" onClick={props.onClose} aria-label="Close">{Icon.close(16)}</button>
      </header>
      <div className="session-body">{body}</div>
    </div>
  );
}
