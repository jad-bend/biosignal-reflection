/**
 * The reflection session, full screen:
 *   Remember (list what you remember; the agents look over the day while it swirls)
 *   → Pick (the agent's moment, or another) → Sketch (draw it, then write about it)
 *   → Reveal (body's record over it) → Talk (one guide) → Revise (redraw, rewrite) → save
 * Reveal, Talk (or Look back) and Revise each end with the three 7-point recall questions (RatingStep).
 * Nothing about the body is on screen, or in the record, until the sketch is submitted.
 */
import { useEffect, useRef, useState } from 'react';
import type { AgentStep } from '../../core/agentLoop';
import type { Orchestrator } from '../../core/orchestrator';
import type { TrustChoice } from '../../core/policy';
import { CRISIS_RESOURCES } from '../../core/safety';
import type { ScoredEpisode } from '../../core/selector';
import { pendingRating, type RatedPhase, type Step } from '../../core/session';
import { coverage, fillSketch, N_POINTS, type Dim, type Scale } from '../../core/sketch';
import type { DaySignals, Episode } from '../../core/types';
import { durationMinutes, toMinutes } from '../../core/types';
import { durationPhrase, peoplePhrase } from '../../core/phrases';
import { Dots, Icon } from '../parts';
import { Chat } from './Chat';
import { SelfReview } from './SelfReview';
import { DaySwirl } from './DaySwirl';
import { CurveChart, EMOTION_CAVEAT, EMOTION_TITLE, EmotionChart, hasEmotion, Legend, revealSeries, shadeKinds, SketchPad, type Series } from './Curves';

const STEPS: Array<{ key: Step[]; label: string }> = [
  // No "Remember" step: the list of what they remember is skipped (SKIP_RECALL_LIST), so recall counts as Pick.
  { key: ['recall', 'pick'], label: 'Pick' },
  { key: ['sketch'], label: 'Sketch' },
  { key: ['reveal'], label: 'Reveal' },
  { key: ['chat'], label: 'Talk' },
  { key: ['revise', 'final', 'done'], label: 'Revise' },
];

const COVER_MIN = 0.6;

function Progress({ step, self }: { step: Step; self?: boolean }) {
  const cur = STEPS.findIndex((s) => s.key.includes(step));
  if (cur < 0) return <div />;
  return (
    <ol className="progress" aria-label={`Step ${cur + 1} of ${STEPS.length}`}>
      {STEPS.map((s, i) => (
        <li key={s.label} className={i < cur ? 'done' : i === cur ? 'on' : ''} aria-current={i === cur ? 'step' : undefined}>
          {self && s.label === 'Talk' ? 'Look back' : s.label}
        </li>
      ))}
    </ol>
  );
}

/** "10:00–11:30 · 1 h 30 min · with your teacher": tells apart moments with the same title. */
function momentMeta(ep: Episode): string {
  return [`${ep.start}–${ep.end}`, durationPhrase(durationMinutes(ep)), ep.people.length ? `with ${peoplePhrase(ep.people)}` : ''].filter(Boolean).join(' · ');
}

// ---------------- Remember ----------------

/** Pilot: the free-recall list before choosing moments is skipped (films, not a day). */
const SKIP_RECALL_LIST = true;

function RecallStep({ onSubmit }: { onSubmit: (entries: string[], ms: number) => void }) {
  const [entries, setEntries] = useState<string[]>(['', '', '']);
  const t0 = useRef(Date.now());
  const filled = entries.filter((e) => e.trim()).length;
  return (
    <form
      className="step"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit(entries, Date.now() - t0.current);
      }}
    >
      <h1 className="step-title">What happened today?</h1>
      <p className="lede">Before anything is shown, list the moments you remember, big or small, one per line.</p>
      <div className="recall-list">
        {entries.map((v, i) => (
          <input
            key={i}
            value={v}
            autoFocus={i === 0}
            placeholder={i === 0 ? 'e.g. Group meeting about the project' : ''}
            onChange={(e) => setEntries(entries.map((x, j) => (j === i ? e.target.value : x)))}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && i === entries.length - 1 && v.trim()) {
                e.preventDefault();
                setEntries([...entries, '']);
              }
            }}
          />
        ))}
        <button type="button" className="link quiet" onClick={() => setEntries([...entries, ''])}>+ Another moment</button>
      </div>
      <div className="step-actions">
        <button className="btn primary" type="submit">{filled ? "That's my day →" : 'Continue →'}</button>
      </div>
    </form>
  );
}

function AgentPick({ orch, episodes, suggestions, onPick }: { orch: Orchestrator; episodes: Episode[]; suggestions: ScoredEpisode[]; onPick: (id: string) => void }) {
  const [other, setOther] = useState(false);
  const p = orch.session.pick;
  const ep = p ? episodes.find((e) => e.id === p.episode_id) : undefined;
  if (!p || !ep || other) return <PickStep suggestions={suggestions} episodes={episodes} onPick={onPick} />;
  const m = orch.session.recall_match;
  return (
    <section className="step">
      <h1 className="step-title">A moment to revisit</h1>
      {m && m.entries.length > 0 && <p className="lede">You listed {m.entries.length} thing{m.entries.length === 1 ? '' : 's'} from today.</p>}
      <button className="choice featured" onClick={() => onPick(ep.id)}>
        <span className="choice-time">{ep.start}</span>
        <span className="choice-main">
          <span className="choice-title">{ep.title}</span>
          <span className="choice-meta">{momentMeta(ep)}</span>
          <span className="choice-reason">{p.reason}</span>
        </span>
        <span className="choice-go" aria-hidden>→</span>
      </button>
      <button className="link quiet" onClick={() => setOther(true)}>Choose a different moment</button>
    </section>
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
      <p className="lede">A few moments {episodes.some((e) => e.film) ? 'of the film' : 'from today'} stood out. Choose one.</p>
      <div className="choices">
        {suggestions.map((s) => {
          const ep = episodes.find((e) => e.id === s.id)!;
          return (
            <button key={s.id} className="choice" onClick={() => onPick(s.id)}>
              <span className="choice-time">{ep.start}</span>
              <span className="choice-main">
                <span className="choice-title">{ep.title}</span>
                <span className="choice-meta">{momentMeta(ep)}</span>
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
              <span className="choice-main">
                <span className="choice-title">{e.title}</span>
                <span className="choice-meta">{momentMeta(e)}</span>
              </span>
              <span className="choice-go" aria-hidden>→</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

// ---------------- Sketch ----------------

const emptyBins = () => new Array<number | null>(N_POINTS).fill(null);

/** One drawing pad with its "keep going" hint and Clear. */
function Pad({ ep, scale, title, bins, setBins, onStroke, onClear }: {
  ep: Episode; scale: Scale; title?: string; bins: Array<number | null>; setBins: (b: Array<number | null>) => void; onStroke: () => void; onClear: () => void;
}) {
  const cov = coverage(bins);
  return (
    <>
      {title && <h2 className="pad-title">{title}</h2>}
      <SketchPad ep={ep} scale={scale} bins={bins} onBins={setBins} onStroke={onStroke} />
      <div className="pad-row">
        <span className="muted small">{cov === 0 ? '' : cov < COVER_MIN ? 'Keep going, across most of the moment.' : ''}</span>
        <button type="button" className="link quiet" disabled={cov === 0} onClick={() => { onClear(); setBins(emptyBins()); }}>Clear</button>
      </div>
    </>
  );
}

/** Pilot (two): how calm or excited, then how unpleasant or pleasant. Otherwise one line, how intense. */
const PAD_TITLES = { arousal: '1. How calm or excited you felt', valence: '2. How unpleasant or pleasant it felt' };

function SketchStep({ ep, two, onSubmit }: { ep: Episode; two: boolean; onSubmit: (e: Parameters<Orchestrator['submitSketch']>[0]) => void }) {
  const [bins, setBins] = useState<Array<number | null>>(emptyBins);
  const [vbins, setVbins] = useState<Array<number | null>>(emptyBins);
  const [note, setNote] = useState('');
  const [valence, setValence] = useState<number | null>(null);
  const strokes = useRef(0);
  const clears = useRef(0);
  const t0 = useRef(Date.now());
  // Writing is optional and has no minimum: how much people write is part of what we measure.
  const ready = coverage(bins) >= COVER_MIN && (!two || coverage(vbins) >= COVER_MIN) && valence !== null;
  return (
    <form
      className="step"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready) return;
        onSubmit({
          sketch: fillSketch(ep, bins),
          valenceSketch: two ? fillSketch(ep, vbins) : null,
          note,
          valence: valence!,
          redraws: clears.current + Math.max(0, strokes.current - (two ? 2 : 1)),
          time_ms: Date.now() - t0.current,
        });
      }}
    >
      {two ? (
        <>
          <h1 className="step-title">Draw how you felt through this moment, from start to end.</h1>
          <p className="lede">Two lines: first how calm or excited you felt, then how unpleasant or pleasant it felt. Drag across with your mouse or finger, and draw over any part to change it.</p>
        </>
      ) : (
        <>
          <h1 className="step-title">Draw how intense this moment felt, from start to end.</h1>
          <p className="lede">Drag across with your mouse or finger. Higher is more intense. Draw over any part to change it.</p>
        </>
      )}
      <Pad ep={ep} scale={two ? 'arousal' : 'intensity'} title={two ? PAD_TITLES.arousal : undefined} bins={bins} setBins={setBins} onStroke={() => (strokes.current += 1)} onClear={() => (clears.current += 1)} />
      {two && <Pad ep={ep} scale="valence" title={PAD_TITLES.valence} bins={vbins} setBins={setVbins} onStroke={() => (strokes.current += 1)} onClear={() => (clears.current += 1)} />}
      <label className="field">
        <span>What happened, and how did it feel?</span>
        <textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder="In your own words" />
      </label>
      <div className="rate-row single">
        <span className="rate-name">Overall, how did it feel?</span>
        <span className="rate-scale">
          <span className="rate-end">unpleasant</span>
          <Dots name="Feeling" value={valence} onChange={setValence} />
          <span className="rate-end">pleasant</span>
        </span>
      </div>
      <p className="note">{Icon.lock(12)} {two ? "The estimates from your heart and your heart rate stay hidden until you've drawn both lines." : "Your body's record stays hidden until you've drawn this."}</p>
      <div className="step-actions">
        <button className="btn primary" type="submit" disabled={!ready}>Show me</button>
      </div>
    </form>
  );
}

// ---------------- Reveal ----------------

const TRUST: Array<{ k: TrustChoice; label: string }> = [
  { k: 'memory', label: 'My memory' },
  { k: 'record', label: 'The record' },
  { k: 'between', label: 'Somewhere in between' },
  { k: 'unsure', label: 'Not sure' },
];

function TrustQuestion({ value, onChange }: { value: TrustChoice | null; onChange: (t: TrustChoice) => void }) {
  return (
    <fieldset className="trust">
      <legend>Which feels more right to you here, your memory or this record?</legend>
      <div className="segmented" role="radiogroup">
        {TRUST.map((t) => (
          <button key={t.k} type="button" role="radio" aria-checked={value === t.k} className={value === t.k ? 'on' : ''} onClick={() => onChange(t.k)}>
            {t.label}
          </button>
        ))}
      </div>
    </fieldset>
  );
}

function CheckinChip({ ep }: { ep: Episode }) {
  if (!ep.checkin) return null;
  return (
    <div className="checkin-chip">
      <span className="muted">Your check-in at the time</span> <strong>{ep.checkin.label}</strong>
      <span className="source-note">from the check-in you made during this moment</span>
    </div>
  );
}

function RevealStep({ orch, ep, onChange }: { orch: Orchestrator; ep: Episode; onChange: () => void }) {
  const s = orch.session;
  const [trust, setTrust] = useState<TrustChoice | null>(null);
  const [busy, setBusy] = useState(false);
  const t0 = useRef(Date.now());
  const series = revealSeries(orch, true);
  const two = hasEmotion(orch);
  return (
    <section className="step wide">
      <h1 className="step-title">{two ? 'Your lines, and what your heart suggests' : 'Your line, and what your body recorded'}</h1>
      {two ? (
        <div className="emotion-charts">
          <EmotionChart orch={orch} ep={ep} dim="arousal" reveal />
          <EmotionChart orch={orch} ep={ep} dim="valence" reveal />
          <p className="note">{EMOTION_CAVEAT}</p>
        </div>
      ) : s.body_curve ? (
        <>
          <CurveChart
            ep={ep}
            series={series}
            usual={s.body_curve_meta?.usual}
            shade={{ sketch: s.sketch_before!, body: s.body_curve, largest: s.divergence_before?.largest_divergence }}
            reveal
            hover
            label="Your sketch with your body's record over it"
          />
          <Legend series={series} usual shade={shadeKinds(s.sketch_before!, s.body_curve)} />
          <p className="reveal-sentence fade-late">{s.divergence_plain}</p>
        </>
      ) : (
        <p className="lede">There's no body record for this moment, so there's nothing to compare your line with.</p>
      )}
      <CheckinChip ep={ep} />
      <TrustQuestion value={trust} onChange={setTrust} />
      <div className="step-actions">
        <button
          className="btn primary"
          disabled={!trust || busy}
          onClick={async () => {
            setBusy(true);
            try {
              await orch.submitTrust(trust!, Date.now() - t0.current);
            } finally {
              setBusy(false);
              onChange();
            }
          }}
        >
          {busy ? 'One moment…' : orch.session.review_mode === 'self' ? 'Look back at it →' : 'Talk it through →'}
        </button>
      </div>
    </section>
  );
}

// ---------------- Ratings (end of each phase) ----------------

// granular: semantic granularity (what happened); emotional: emotional vocabulary granularity (how it felt)
const RATING_QUESTIONS: Array<{ k: 'accurate' | 'granular' | 'emotional'; text: string }> = [
  { k: 'accurate', text: 'Do you think the reflection helped you recall the event more accurately?' },
  { k: 'granular', text: 'Do you think the reflection helped you recall what happened in more detail (what you saw and heard, and what happened in the film)?' },
  { k: 'emotional', text: 'Do you think the reflection helped you describe how you felt in more specific words (for example "dread" or "unease" instead of "bad")?' },
];

function Likert7({ name, value, onChange }: { name: string; value: number | null; onChange: (v: number) => void }) {
  return (
    <div className="likert">
      <div className="segmented" role="radiogroup" aria-label={name}>
        {[1, 2, 3, 4, 5, 6, 7].map((v) => (
          <button key={v} type="button" role="radio" aria-checked={value === v} aria-label={`${v} of 7`} className={value === v ? 'on' : ''} onClick={() => onChange(v)}>
            {v}
          </button>
        ))}
      </div>
      <div className="likert-ends"><span className="rate-end">Not at all</span><span className="rate-end">Very much</span></div>
    </div>
  );
}

/** The three 7-point questions, asked when the reveal, the chat (or look back) and the second recall end. */
function RatingStep({ phase, self, two, onSubmit }: { phase: RatedPhase; self: boolean; two?: boolean; onSubmit: (accurate: number, granular: number, ms: number, emotional: number) => void }) {
  const [v, setV] = useState<{ accurate: number | null; granular: number | null; emotional: number | null }>({ accurate: null, granular: null, emotional: null });
  const t0 = useRef(Date.now());
  const lede = phase === 'reveal' ? (two ? 'About seeing your lines next to the estimates from your heart.' : 'About seeing your line next to what your body recorded.')
    : phase === 'chat' ? (self ? 'About looking back at the moment on your own.' : 'About the conversation you just had.')
    : 'About remembering the moment a second time.';
  return (
    <form
      className="step"
      onSubmit={(e) => {
        e.preventDefault();
        if (v.accurate && v.granular && v.emotional) onSubmit(v.accurate, v.granular, Date.now() - t0.current, v.emotional);
      }}
    >
      <h1 className="step-title">Three quick questions</h1>
      <p className="lede">{lede}</p>
      {RATING_QUESTIONS.map((q) => (
        <fieldset key={q.k} className="trust">
          <legend>{q.text}</legend>
          <Likert7 name={q.text} value={v[q.k]} onChange={(x) => setV((p) => ({ ...p, [q.k]: x }))} />
        </fieldset>
      ))}
      <div className="step-actions">
        <button className="btn primary" type="submit" disabled={!v.accurate || !v.granular || !v.emotional}>Continue →</button>
      </div>
    </form>
  );
}

// ---------------- Revise ----------------

/**
 * The second recall, from scratch: the same task as the first sketch (line, words, feeling), on a blank pad, with
 * neither the first attempt nor the body's record in view, so the two can be compared as two recalls.
 */
function ReviseStep({ orch, ep, onChange }: { orch: Orchestrator; ep: Episode; onChange: () => void }) {
  const two = orch.session.sketch_scale === 'arousal';
  const [bins, setBins] = useState<Array<number | null>>(emptyBins);
  const [vbins, setVbins] = useState<Array<number | null>>(emptyBins);
  const [valence, setValence] = useState<number | null>(null);
  const [text, setText] = useState('');
  const strokes = useRef(0);
  const t0 = useRef(Date.now());
  const ready = coverage(bins) >= COVER_MIN && (!two || coverage(vbins) >= COVER_MIN) && valence !== null;
  return (
    <form
      className="step wide"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready) return;
        orch.submitRevision({ sketch: fillSketch(ep, bins), valenceSketch: two ? fillSketch(ep, vbins) : null, valence, description: text, redraws: strokes.current, time_ms: Date.now() - t0.current });
        void orch.measureAfter().then(onChange);
        onChange();
      }}
    >
      <h1 className="step-title">Now remember it once more, from scratch.</h1>
      <p className="lede">
        {two
          ? 'Draw both lines again as you remember the moment now: first how calm or excited you felt, then how unpleasant or pleasant it felt.'
          : 'Draw how intense this moment felt, from start to end, as you remember it now. Higher is more intense.'}
      </p>
      <Pad ep={ep} scale={two ? 'arousal' : 'intensity'} title={two ? PAD_TITLES.arousal : undefined} bins={bins} setBins={setBins} onStroke={() => (strokes.current += 1)} onClear={() => {}} />
      {two && <Pad ep={ep} scale="valence" title={PAD_TITLES.valence} bins={vbins} setBins={setVbins} onStroke={() => (strokes.current += 1)} onClear={() => {}} />}
      <label className="field">
        <span>What happened, and how did it feel?</span>
        <textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder="In your own words" />
      </label>
      <div className="rate-row single">
        <span className="rate-name">Overall, how did it feel?</span>
        <span className="rate-scale">
          <span className="rate-end">unpleasant</span>
          <Dots name="Feeling" value={valence} onChange={setValence} />
          <span className="rate-end">pleasant</span>
        </span>
      </div>
      <div className="step-actions">
        <button className="btn primary" type="submit" disabled={!ready}>See them together →</button>
      </div>
    </form>
  );
}

function FinalStep({ orch, ep, onChange }: { orch: Orchestrator; ep: Episode; onChange: () => void }) {
  const s = orch.session;
  const [trust, setTrust] = useState<TrustChoice | null>(s.trust_choice_after);
  const series: Series[] = [
    { key: 'first', curve: s.sketch_before!, kind: 'first', label: 'First time' },
    { key: 'revised', curve: s.sketch_after!, kind: 'sketch', label: 'Second time' },
    ...(s.body_curve ? [{ key: 'body', curve: s.body_curve, kind: 'body' as const, label: 'Body' }] : []),
  ];
  const two = hasEmotion(orch);
  // Pilot: per dimension, the first and second lines with the estimate (and heart rate for arousal).
  const both = (dim: Dim): Series[] => {
    const first = dim === 'arousal' ? s.sketch_before : s.sketch_valence_before;
    const second = dim === 'arousal' ? s.sketch_after : s.sketch_valence_after;
    const est = s.emotion_curves?.[dim];
    return [
      ...(first ? [{ key: 'first', curve: first, kind: 'first' as const, label: 'First time' }] : []),
      ...(second ? [{ key: 'revised', curve: second, kind: 'sketch' as const, label: 'Second time' }] : []),
      ...(est ? [{ key: 'model', curve: est, kind: 'model' as const, label: 'Estimate from your heart' }] : []),
      ...(dim === 'arousal' && s.body_curve ? [{ key: 'heart', curve: s.body_curve, kind: 'heart' as const, label: 'Heart rate' }] : []),
    ];
  };
  return (
    <section className="step wide">
      <h1 className="step-title">This moment, before and after</h1>
      {two ? (
        <div className="emotion-charts">
          {(['arousal', 'valence'] as const).map((dim) => (
            <div className="emotion-chart" key={dim}>
              <h3>{EMOTION_TITLE[dim]}</h3>
              <CurveChart ep={ep} scale={dim} series={both(dim)} hover height={200} label={`Your first and second ${dim === 'arousal' ? 'calm to excited' : 'unpleasant to pleasant'} lines with the estimate from your heart`} />
              <Legend series={both(dim)} scale={dim} />
            </div>
          ))}
        </div>
      ) : (
        <>
          <CurveChart ep={ep} series={series} usual={s.body_curve_meta?.usual} hover label="Your first line, your second line and your body's record" />
          <Legend series={series} usual />
        </>
      )}
      <figure className="in-words">
        <figcaption>First time</figcaption>
        <blockquote>{s.description_before || s.sketch_note || '–'}</blockquote>
      </figure>
      <figure className="in-words">
        <figcaption>Second time</figcaption>
        <blockquote>{s.description_after || '–'}</blockquote>
      </figure>
      <TrustQuestion value={trust} onChange={(t) => { setTrust(t); orch.setTrustAfter(t); onChange(); }} />
      <div className="step-actions">
        <button className="btn primary" disabled={!trust} onClick={() => { orch.complete(); onChange(); }}>Save</button>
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
  /** every moment of the day (the swirl) */
  dayEpisodes: Episode[];
  /** moments that can be reflected on */
  episodes: Episode[];
  suggestions: ScoredEpisode[];
  signals?: DaySignals;
  onChange: () => void;
  onClose: () => void;
  /** pilot run: what to offer once this moment is saved (next moment, recall another, finish) */
  doneActions?: React.ReactNode;
  /** header text before a moment is chosen (default "Reflect on today") */
  label?: string;
}) {
  const { orch, ep, signals, onChange } = props;
  const s = orch.session;
  const [notes, setNotes] = useState<string[]>([]);
  const [working, setWorking] = useState(false);
  useEffect(() => setNotes([]), [orch]);

  const submitRecall = (entries: string[], ms: number) => {
    setWorking(true);
    const onStep = (_who: string, step: AgentStep) => step.note && setNotes((n) => [...n, step.note]);
    // Even with no model (instant), let the swirl play a moment so the step reads as a step.
    const minShow = new Promise((r) => setTimeout(r, 2500));
    void Promise.all([orch.submitFreeRecall(entries, ms, onStep), minShow]).finally(() => {
      setWorking(false);
      onChange();
    });
    onChange();
  };

  // The "list what you remember" step is skipped: go straight to choosing moments, once per session.
  // (RecallStep is kept below in case it comes back; set SKIP_RECALL_LIST to false.)
  const autoRecall = useRef<object | null>(null);
  useEffect(() => {
    if (SKIP_RECALL_LIST && s.step === 'recall' && !working && autoRecall.current !== s) {
      autoRecall.current = s;
      submitRecall([], 0);
    }
  });

  // The ratings owed for the phase that just ended come before the next step's screen.
  const owed = pendingRating(s);
  let body: React.ReactNode = null;
  if (s.step === 'crisis') body = <CrisisPanel onClose={props.onClose} />;
  else if (s.step === 'recall') body = working || SKIP_RECALL_LIST ? <DaySwirl episodes={props.dayEpisodes} signals={signals} notes={notes} /> : <RecallStep onSubmit={submitRecall} />;
  else if (s.step === 'pick' && working) body = <DaySwirl episodes={props.dayEpisodes} signals={signals} notes={notes} />;
  else if (s.step === 'pick')
    body = <AgentPick orch={orch} episodes={props.episodes} suggestions={props.suggestions} onPick={(id) => { orch.pickEpisode(id); onChange(); }} />;
  else if (!ep) body = null;
  else if (owed) body = <RatingStep key={`${s.session_id}-${owed}`} phase={owed} self={s.review_mode === 'self'} two={s.sketch_scale === 'arousal'} onSubmit={(a, g, ms, e) => { orch.rateRecall(owed, a, g, ms, e); onChange(); }} />;
  else if (s.step === 'sketch') body = <SketchStep ep={ep} two={s.sketch_scale === 'arousal'} onSubmit={(e) => { orch.submitSketch(e); onChange(); }} />;
  else if (s.step === 'reveal') body = <RevealStep orch={orch} ep={ep} onChange={onChange} />;
  else if (s.step === 'chat')
    body = s.review_mode === 'self'
      ? <SelfReview orch={orch} ep={ep} signals={signals} onChange={onChange} />
      : <Chat orch={orch} ep={ep} signals={signals} onChange={onChange} />;
  else if (s.step === 'revise') body = <ReviseStep orch={orch} ep={ep} onChange={onChange} />;
  else if (s.step === 'final') body = <FinalStep orch={orch} ep={ep} onChange={onChange} />;
  else if (s.step === 'done')
    body = (
      <section className="step done">
        <div className="done-mark">{Icon.spark(20)}</div>
        <h1 className="step-title">Saved</h1>
        {s.description_after && <blockquote>{s.description_after}</blockquote>}
        <p className="lede">Your words and your line are now with this moment.</p>
        {props.doneActions ?? <div className="step-actions center"><button className="btn primary" onClick={props.onClose}>Back to your day</button></div>}
      </section>
    );

  return (
    <div className={`session ${s.step === 'chat' && !owed ? 'is-chat' : ''}`} role="dialog" aria-label="Reflection">
      <header className="session-top">
        <div className="session-ep">
          {ep && s.step !== 'pick' && s.step !== 'recall' ? <><span>{ep.filmPosition ? `${Math.floor(ep.filmPosition.start_s / 60)}m into the film` : ep.start}</span> {ep.title}</> : <span>{props.label ?? 'Reflect on today'}</span>}
        </div>
        <Progress step={owed ?? s.step} self={s.review_mode === 'self'} />
        <button className="btn ghost icon" onClick={props.onClose} aria-label="Close">{Icon.close(16)}</button>
      </header>
      <div className="session-body">{body}</div>
    </div>
  );
}
