/**
 * Pilot: one reflection run over several moments of the day, one session each.
 *
 * How many → [Remember → swirl → pick → sketch → reveal → talk → revise] → next moment → …
 *
 * Pilot study: the moments come from every film not yet reflected on, from any upload (core/pool.ts), fixed when
 * the run starts so a film reflected on in this run stays on offer until the run ends.
 *
 * The person chooses how many moments they plan to revisit. Remember (listing what they recall)
 * happens once, in the first session; each later moment is chosen by the pick agent again,
 * leaving out the moments already done (session.run). After the first moment it moves on to the
 * next one; from moment `askAnotherFrom` on it asks "Recall another one?", so the person can stop
 * early or go past what they planned. The run ends on the timeline.
 */
import { useMemo, useRef, useState } from 'react';
import { CONFIG } from '../../core/config';
import type { AgentStep } from '../../core/agentLoop';
import type { LLMProvider } from '../../core/llm/types';
import { dataSource } from '../../core/memoryPalace';
import { Orchestrator } from '../../core/orchestrator';
import { singleAgentFor } from '../../core/singleAgent';
import type { PrecedentMode } from '../../core/patterns';
import type { PromptBundle } from '../../core/prompts';
import { isSuggestible, suggestEpisodes } from '../../core/selector';
import { createSession, newSessionId, shuffledConditions, type ReviewMode } from '../../core/session';
import type { DaySignals, Episode, MemoryStore } from '../../core/types';
import { saveSession } from '../runtime';
import { DaySwirl } from './DaySwirl';
import { ReflectSession } from './ReflectFlow';

const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x));

export function ReflectRun(props: {
  store: MemoryStore;
  llm: LLMProvider;
  prompts: PromptBundle;
  pid: string;
  date: string;
  /** the moments to choose from: every film not yet reflected on (pilot), else the day's */
  dayEpisodes: Episode[];
  /** for the swirl before a moment is chosen; each moment then shows its own day's signals */
  signals?: DaySignals;
  precedentMode: () => PrecedentMode;
  /** ?review=agent|self forces one condition for every moment (testing); otherwise the run's random order */
  reviewOverride: ReviewMode | null;
  /** a session was saved (refresh the app's list) */
  onSaved: () => void;
  /** the run is over: go to the timeline */
  onFinish: () => void;
}) {
  const { store, pid, date } = props;
  const [pool] = useState(props.dayEpisodes);
  const [planned, setPlanned] = useState<number | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [notes, setNotes] = useState<string[]>([]);
  const [, setTick] = useState(0);
  const orchRef = useRef<Orchestrator | null>(null);
  const runId = useRef(newSessionId(pid).replace(`${pid}-`, `${pid}-run-`));
  /** this run's conditions, one per moment: half 'agent', half 'self', shuffled at the start */
  const conditions = useRef<ReviewMode[]>([]);
  const refresh = () => {
    setTick((t) => t + 1);
    props.onSaved();
  };

  const available = useMemo(() => pool.filter((e) => isSuggestible(e, store)), [pool, store]);
  const orch = orchRef.current;
  const s = orch?.session;
  /** moments chosen in this run so far, the current one included */
  const chosen = s ? [...(s.run?.exclude ?? []), ...(s.episode_id ? [s.episode_id] : [])] : [];
  const open = available.filter((e) => !(s?.run?.exclude ?? []).includes(e.id));
  const left = available.filter((e) => !chosen.includes(e.id)).length;

  const newOrch = (index: number, exclude: string[], plan: number) => {
    const review_mode = props.reviewOverride ?? conditions.current[index - 1] ?? 'agent';
    const sess = createSession({
      pid, date, entry_point: 'reflect_today', llm_provider: props.llm.kind, model: props.llm.model,
      precedent_mode: props.precedentMode(), review_mode,
      run: { id: runId.current, index, planned: plan, exclude, conditions: props.reviewOverride ? undefined : conditions.current },
    });
    const rest = available.filter((e) => !exclude.includes(e.id));
    sess.suggested_episodes = suggestEpisodes(store, rest, CONFIG.selector.topK).map(({ id, score, rank, features, raw, reason }) => ({ id, score, rank, features, raw, reason }));
    const o = new Orchestrator(sess, { llm: props.llm, store, prompts: props.prompts, single: singleAgentFor(dataSource().datasetKey), episodes: pool, onChange: (x) => saveSession(clone(x)) });
    saveSession(clone(sess));
    orchRef.current = o;
    return o;
  };

  const start = (n: number) => {
    conditions.current = shuffledConditions(n);
    setPlanned(n);
    newOrch(1, [], n);
    refresh();
  };

  const next = () => {
    const prev = orchRef.current!.session;
    const o = newOrch((prev.run?.index ?? 1) + 1, [...(prev.run?.exclude ?? []), ...(prev.episode_id ? [prev.episode_id] : [])], planned!);
    setNotes([]);
    setPreparing(true);
    const onStep = (_who: string, step: AgentStep) => step.note && setNotes((n) => [...n, step.note]);
    // Even with no model (instant), let the swirl play a moment so the step reads as a step.
    const minShow = new Promise((r) => setTimeout(r, 2500));
    void Promise.all([o.pickNext(prev, onStep), minShow]).finally(() => {
      setPreparing(false);
      refresh();
    });
  };

  if (planned === null)
    return (
      <div className="session" role="dialog" aria-label="Reflection">
        <header className="session-top">
          <div className="session-ep"><span>Reflection</span></div>
          <span />
          <button className="btn ghost" onClick={props.onFinish}>Not now</button>
        </header>
        <div className="session-body">
          <StudyIntro available={available.length} pool={pool} onStart={start} />
        </div>
      </div>
    );

  if (preparing || !orch || !s)
    return (
      <div className="session" role="dialog" aria-label="Reflection">
        <header className="session-top"><div className="session-ep"><span>Finding the next moment…</span></div></header>
        <div className="session-body"><DaySwirl episodes={pool} signals={props.signals} notes={notes} /></div>
      </div>
    );

  const index = s.run?.index ?? 1;
  const finish = () => {
    orch.updateUserModelSoon(); // between films: fold this run into the user model
    props.onFinish();
  };
  let doneActions: React.ReactNode;
  if (!left)
    doneActions = (
      <>
        <p className="lede">That was the last moment you can revisit for now.</p>
        <div className="step-actions center"><button className="btn primary" onClick={finish}>Go to your timeline</button></div>
      </>
    );
  else if (index >= planned && index >= CONFIG.pilot.askAnotherFrom)
    doneActions = (
      <>
        <h2 className="ask-another">Recall another one?</h2>
        {index < planned && <p className="muted">You planned {planned}; {planned - index} to go.</p>}
        <div className="step-actions center">
          <button className="btn primary" onClick={next}>Yes, another moment</button>
          <button className="btn" onClick={finish}>No, I'm done</button>
        </div>
      </>
    );
  else if (index < planned)
    doneActions = (
      <div className="step-actions center">
        <button className="btn primary" onClick={next}>Next moment →</button>
        <button className="link quiet" onClick={finish}>Stop here</button>
      </div>
    );
  else doneActions = <div className="step-actions center"><button className="btn primary" onClick={finish}>Go to your timeline</button></div>;

  const ep = s.episode_id ? store.getEpisode(s.episode_id) : undefined;
  return (
    <ReflectSession
      orch={orch}
      ep={ep}
      dayEpisodes={pool}
      episodes={open}
      suggestions={suggestEpisodes(store, open, CONFIG.selector.topK)}
      signals={ep ? store.getDaySignals(ep.participantId, ep.date) : props.signals}
      onChange={refresh}
      onClose={finish}
      doneActions={doneActions}
      label={`Moment ${index} of ${Math.max(planned, index)}`}
    />
  );
}

/** Study runs: a fixed number of moments (CONFIG.pilot.studyMoments), no choice of how many. */
function StudyIntro({ available, pool, onStart }: { available: number; pool: Episode[]; onStart: (n: number) => void }) {
  const n = Math.min(CONFIG.pilot.studyMoments, available);
  if (!n)
    return (
      <section className="step">
        <h1 className="step-title">Nothing to revisit yet</h1>
        <p className="lede">There is no new film to revisit yet.</p>
      </section>
    );
  return (
    <section className="step">
      <h1 className="step-title">{n === 1 ? 'One moment' : `${n} moments`} from {new Set(pool.filter((e) => e.film).map((e) => e.film!.title)).size > 1 ? 'the films' : 'the film'}</h1>
      <p className="lede">
        For each one you draw how it felt and see what your body recorded. For some you'll talk it through with a
        reflection guide; for others you'll look back at the film and your data on your own.
      </p>
      <div className="step-actions">
        <button className="btn primary" onClick={() => onStart(n)}>Start</button>
      </div>
    </section>
  );
}

/** Kept for non-study use: lets the person choose how many moments. */
export function HowMany({ available, onChoose }: { available: number; onChoose: (n: number) => void }) {
  const max = Math.min(CONFIG.pilot.maxPlanned, available);
  const [n, setN] = useState(Math.min(CONFIG.pilot.defaultPlanned, max));
  if (!max)
    return (
      <section className="step">
        <h1 className="step-title">Nothing to revisit yet</h1>
        <p className="lede">None of today's moments can be revisited yet. Your timeline still shows your day.</p>
      </section>
    );
  return (
    <section className="step">
      <h1 className="step-title">How many moments would you like to revisit?</h1>
      <p className="lede">We'll pick moments from the films you watched today. For each one you draw how it felt, see what your body recorded, and talk it through. Going through one takes about 10 minutes.</p>
      <div className="count-choices" role="radiogroup" aria-label="Number of moments">
        {Array.from({ length: max }, (_, i) => i + 1).map((k) => (
          <button key={k} role="radio" aria-checked={k === n} className={`count-choice${k === n ? ' on' : ''}`} onClick={() => setN(k)}>{k}</button>
        ))}
      </div>
      <p className="muted small">You can stop early, or add more at the end.</p>
      <div className="step-actions">
        <button className="btn primary" onClick={() => onChoose(n)}>Start</button>
      </div>
    </section>
  );
}
