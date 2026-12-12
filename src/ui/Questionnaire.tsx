/**
 * The study questionnaire, in the app (it was a Qualtrics survey): personality (TIPI), emotion regulation (ERQ),
 * immersion (IRI Fantasy subscale), three open questions about their life, and how they are right now. Shown once,
 * before anything else, to a participant with no questionnaire on file (one imported from Qualtrics counts).
 * The answers are scored on the server by the same code as a Qualtrics export (memory-palace/pilot/survey.py).
 * Item wording as in the published scales and the study's Qualtrics survey.
 */
import { useState } from 'react';

const TIPI = ['Extraverted, enthusiastic.', 'Critical, quarrelsome.', 'Dependable, self-disciplined.', 'Anxious, easily upset.',
  'Open to new experiences, complex.', 'Reserved, quiet.', 'Sympathetic, warm.', 'Disorganized, careless.',
  'Calm, emotionally stable.', 'Conventional, uncreative.'];
const TIPI_SCALE = ['Disagree strongly', 'Disagree moderately', 'Disagree a little', 'Neither agree nor disagree', 'Agree a little',
  'Agree moderately', 'Agree strongly'];
const ERQ = [
  'When I want to feel more positive emotion (such as joy or amusement), I change what I’m thinking about.',
  'I keep my emotions to myself.',
  'When I want to feel less negative emotion (such as sadness or anger), I change what I’m thinking about.',
  'When I am feeling positive emotions, I am careful not to express them.',
  'When I’m faced with a stressful situation, I make myself think about it in a way that helps me stay calm.',
  'I control my emotions by not expressing them.',
  'When I want to feel more positive emotion, I change the way I’m thinking about the situation.',
  'I control my emotions by changing the way I think about the situation I’m in.',
  'When I am feeling negative emotions, I make sure not to express them.',
  'When I want to feel less negative emotion, I change the way I’m thinking about the situation.',
];
const ERQ_SCALE = ['1 Strongly disagree', '2', '3', '4 Neutral', '5', '6', '7 Strongly agree'];
const IRI = [
  'I daydream and fantasize, with some regularity, about things that might happen to me.',
  'I really get involved with the feelings of the characters in a novel.',
  "I am usually objective when I watch a movie or play, and I don't often get completely caught up in it.",
  'Becoming extremely involved in a good book or movie is somewhat rare for me.',
  'After seeing a play or movie, I have felt as though I were one of the characters.',
  'When I watch a good movie, I can very easily put myself in the place of a leading character.',
  'When I am reading an interesting story or novel, I imagine how I would feel if the events in the story were happening to me.',
];
const IRI_SCALE = ['A · does not describe me well', 'B', 'C', 'D', 'E · describes me very well'];
const OPEN: Array<[string, string]> = [
  ['headspace', "What's taking up most of your headspace lately?"],
  ['cares_about', 'What do you care about most right now?'],
  ['rather_not_reflect_on', 'Are there any topics you would rather not be asked to reflect on? The guide will avoid moments related to them.'],
];

type Answers = Record<string, string | number | null>;

function Scale({ id, label, points, lo, value, onChange }: { id: string; label: string; points: string[]; lo: number; value: unknown; onChange: (v: number) => void }) {
  return (
    <fieldset className="q-item">
      <legend>{label}</legend>
      <div className="q-scale" role="radiogroup">
        {points.map((p, i) => (
          <label key={i} className={`q-point ${value === lo + i ? 'on' : ''}`}>
            <input type="radio" name={id} checked={value === lo + i} onChange={() => onChange(lo + i)} />
            <span>{p}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function Choice({ id, label, options, value, onChange }: { id: string; label: string; options: string[]; value: unknown; onChange: (v: string) => void }) {
  return (
    <fieldset className="q-item">
      <legend>{label}</legend>
      <div className="q-scale q-choice" role="radiogroup">
        {options.map((o) => (
          <label key={o} className={`q-point ${value === o ? 'on' : ''}`}>
            <input type="radio" name={id} checked={value === o} onChange={() => onChange(o)} />
            <span>{o}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

const REQUIRED = [
  ...TIPI.map((_, i) => `tipi_${i + 1}`), ...ERQ.map((_, i) => `erq_${i + 1}`), ...IRI.map((_, i) => `iri_fs_${i + 1}`),
  'sam_valence', 'sam_arousal', 'caffeine_3h', 'exercise_1h', 'watch_wrist', 'view_context',
];

/** After the questionnaire, before any film is processed. */
export function QuestionnaireDone() {
  return (
    <div className="app">
      <div className="topbar"><div className="brand">Film&nbsp;Study</div></div>
      <main className="landing">
        <section className="landing-card">
          <h1 className="step-title">Thank you, you're all set</h1>
          <p className="lede">Your answers are saved. The researcher will start the film with you. Afterwards, you'll come back here to look back on a few moments from it.</p>
        </section>
      </main>
    </div>
  );
}

export function Questionnaire({ pid, onDone }: { pid: string; onDone: () => void }) {
  const [a, setA] = useState<Answers>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (k: string) => (v: string | number | null) => setA((x) => ({ ...x, [k]: v }));
  const missing = REQUIRED.filter((k) => a[k] == null || a[k] === '');

  const submit = async () => {
    if (missing.length) return setError(`${missing.length} question${missing.length === 1 ? ' is' : 's are'} still unanswered.`);
    setBusy(true);
    setError('');
    try {
      const r = await fetch('/api/pilot/questionnaire', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pid, answers: a }) });
      const body = await r.json().catch(() => ({}));
      if (!r.ok || body.error) throw new Error(body.error ?? `HTTP ${r.status}`);
      onDone();
    } catch (e) {
      setError(`Could not save your answers: ${(e as Error).message}`);
      setBusy(false);
    }
  };

  return (
    <div className="app">
      <div className="topbar"><div className="brand">Film&nbsp;Study</div></div>
      <main className="upload-page questionnaire">
        <h1 className="step-title">Before we start</h1>
        <p className="lede">A few questions about you, asked once. They take about 5 minutes. There are no right answers.</p>

        <section className="upload-section">
          <h2>About you</h2>
          <p className="muted">Here are a number of personality traits that may or may not apply to you. Rate how much you agree that each pair of traits applies to you, even if one characteristic applies more strongly than the other. I see myself as:</p>
          {TIPI.map((t, i) => <Scale key={t} id={`tipi_${i + 1}`} label={t} points={TIPI_SCALE} lo={1} value={a[`tipi_${i + 1}`]} onChange={set(`tipi_${i + 1}`)} />)}
        </section>

        <section className="upload-section">
          <h2>Your emotions</h2>
          <p className="muted">These questions ask about your emotional life, in particular how you control (regulate and manage) your emotions.</p>
          {ERQ.map((t, i) => <Scale key={t} id={`erq_${i + 1}`} label={t} points={ERQ_SCALE} lo={1} value={a[`erq_${i + 1}`]} onChange={set(`erq_${i + 1}`)} />)}
        </section>

        <section className="upload-section">
          <h2>Stories and films</h2>
          <p className="muted">How well does each statement describe you?</p>
          {IRI.map((t, i) => <Scale key={t} id={`iri_fs_${i + 1}`} label={t} points={IRI_SCALE} lo={0} value={a[`iri_fs_${i + 1}`]} onChange={set(`iri_fs_${i + 1}`)} />)}
        </section>

        <section className="upload-section">
          <h2>Your life lately</h2>
          {OPEN.map(([k, q]) => (
            <label key={k} className="q-item q-open">
              <span>{q} <span className="muted small">(optional)</span></span>
              <textarea rows={2} value={(a[k] as string) ?? ''} onChange={(e) => set(k)(e.target.value)} />
            </label>
          ))}
        </section>

        <section className="upload-section">
          <h2>Right now</h2>
          <Scale id="sam_valence" label="How do you feel? (1 = very unpleasant, 9 = very pleasant)" points={['1', '2', '3', '4', '5', '6', '7', '8', '9']} lo={1} value={a.sam_valence} onChange={set('sam_valence')} />
          <Scale id="sam_arousal" label="How calm or excited do you feel? (1 = very calm, 9 = very excited)" points={['1', '2', '3', '4', '5', '6', '7', '8', '9']} lo={1} value={a.sam_arousal} onChange={set('sam_arousal')} />
          <label className="q-item q-open">
            <span>About how many hours did you sleep last night?</span>
            <input type="number" min={0} max={24} step={0.5} value={(a.sleep_hours as number | null) ?? ''} onChange={(e) => set('sleep_hours')(e.target.value === '' ? null : Number(e.target.value))} />
          </label>
          <Choice id="caffeine_3h" label="Have you had caffeine in the last 3 hours?" options={['No', 'Yes']} value={a.caffeine_3h} onChange={set('caffeine_3h')} />
          <Choice id="exercise_1h" label="Have you exercised in the last hour?" options={['No', 'Yes']} value={a.exercise_1h} onChange={set('exercise_1h')} />
          <Choice id="watch_wrist" label="Which wrist is the watch on?" options={['Left', 'Right']} value={a.watch_wrist} onChange={set('watch_wrist')} />
          <Choice id="view_context" label="How are you watching today?" options={['Alone', 'With others']} value={a.view_context} onChange={set('view_context')} />
          <label className="q-item q-open">
            <span>Anything else about how you're feeling right now? <span className="muted small">(optional)</span></span>
            <textarea rows={2} value={(a.mood_note as string) ?? ''} onChange={(e) => set('mood_note')(e.target.value)} />
          </label>
        </section>

        {error && <p className="form-error">{error}</p>}
        <div className="step-actions">
          <button className="btn primary" disabled={busy} onClick={submit}>{busy ? 'Saving…' : 'Done'}</button>
        </div>
      </main>
    </div>
  );
}
