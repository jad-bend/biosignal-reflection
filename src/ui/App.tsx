import { useEffect, useMemo, useRef, useState } from 'react';
import { CONFIG } from '../core/config';
import type { LLMProvider } from '../core/llm/types';
import { dataSource, getMemoryStore } from '../core/memoryPalace';
import { Orchestrator } from '../core/orchestrator';
import { singleAgentFor } from '../core/singleAgent';
import { chosenFilmMoments, openFilmMoments } from '../core/pool';
import { canReveal, isSuggestible, suggestEpisodes } from '../core/selector';
import { createSession, type ReviewMode, type SessionRecord } from '../core/session';
import { activityOpenSaved, AgentActivity, saveActivityOpen, startConsoleLog } from './AgentActivity';
import { DayView } from './DayView';
import { EpisodeDrawer, type DrawerTab, PastReflections } from './EpisodeDrawer';
import { ParticipantPicker } from './ParticipantPicker';
import type { PrecedentMode } from '../core/patterns';
import { PatternsPanel } from './PatternsPanel';
import { Home } from './Home';
import { ReflectSession } from './reflect/ReflectFlow';
import { ReflectRun } from './reflect/ReflectRun';
import { chooseProvider, exportSessions, loadPrompts, loadSessions, readParams, saveSession } from './runtime';

const store = getMemoryStore();
const prompts = loadPrompts();
const params = readParams();
// Agent activity mirrors to the console in dev builds, or with ?dev=1.
if (import.meta.env.DEV || params.dev) startConsoleLog();

const PRECEDENT_ORDER: PrecedentMode[] = ['similar', 'contrasting', 'none'];
/**
 * Study manipulation: which earlier moment is set beside the chosen one. ?precedent= overrides;
 * otherwise it rotates through the three across this person's sessions (within-person design).
 */
function precedentModeFor(pid: string): PrecedentMode {
  if (PRECEDENT_ORDER.includes(params.precedent as PrecedentMode)) return params.precedent as PrecedentMode;
  const n = loadSessions().filter((x) => x.pid === pid && x.episode_id).length;
  return PRECEDENT_ORDER[n % PRECEDENT_ORDER.length];
}

/**
 * Pilot A/B, within person: 'agent' (talk it through with the guide) or 'self' (re-watch and look on their own).
 * ?review=agent|self overrides; otherwise it alternates across this person's moments, and half the people
 * (by id) start with 'self', so the order is counterbalanced.
 */
function reviewModeFor(pid: string): ReviewMode {
  if (params.review === 'agent' || params.review === 'self') return params.review;
  const n = loadSessions().filter((x) => x.pid === pid && x.episode_id).length;
  const offset = [...pid].reduce((a, c) => a + c.charCodeAt(0), 0) % 2;
  return (n + offset) % 2 === 0 ? 'agent' : 'self';
}

/** Opens another person (or week): reloads, since Memory Palace data is loaded one participant at a time. */
function openParticipant(pid: string, date: string) {
  const q = new URLSearchParams(location.search);
  q.set('pid', pid);
  q.set('date', date);
  location.search = q.toString();
}

/**
 * DAPPER ↔ demo data. Reloads into the other dataset; the participant and day are
 * dropped (the two use different ids and weeks), the guide setting kept.
 */
function DataSwitch() {
  const src = dataSource();
  if (!src.palaceAvailable) return null;
  const current = src.kind === 'demo' ? 'demo' : src.datasetKey;
  const go = (key: string) => {
    if (key === current) return;
    const q = new URLSearchParams(location.search);
    q.delete('pid');
    q.delete('date');
    if (key === 'demo') {
      q.set('data', 'demo');
      q.delete('ds');
    } else {
      q.delete('data');
      q.set('ds', key);
    }
    location.search = q.toString();
  };
  const options = [
    ...src.datasets.map((d) => ({ key: d.key, label: d.short_name, title: `${d.name}${d.sample ? ' (committed sample)' : ''}` })),
    { key: 'demo', label: 'Demo', title: 'Synthetic, DAPPER-shaped demo data' },
  ];
  return (
    <nav className="day-tabs data-switch" aria-label="Data">
      {options.map((o) => (
        <button key={o.key} className={o.key === current ? 'on' : ''} aria-pressed={o.key === current} onClick={() => go(o.key)} title={o.title}>
          {o.label}
        </button>
      ))}
    </nav>
  );
}

export function App() {
  const participant = store.listParticipants().find((p) => p.id === params.pid);
  const [date, setDate] = useState(() => (params.date && participant?.days.includes(params.date) ? params.date : participant?.days.at(-1) ?? ''));
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [tab, setTab] = useState<DrawerTab>('overview');
  const [showPatterns, setShowPatterns] = useState(false);
  /** pilot: home (reflect or timeline) → reflection run → timeline. The timeline is not shown during a run. */
  const [mode, setMode] = useState<'home' | 'reflect' | 'timeline'>('home');
  const [showActivity, setShowActivityState] = useState(() => params.dev || activityOpenSaved());
  // the floating toggle shows once the viewer has been used (or with ?dev=1), never for a fresh participant browser
  const [devOn, setDevOn] = useState(() => params.dev || localStorage.getItem('agentActivity.open') !== null);
  const setShowActivity = (v: boolean) => {
    setShowActivityState(v);
    saveActivityOpen(v);
    setDevOn(true);
  };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key === '.') {
        e.preventDefault();
        setShowActivityState((v) => {
          saveActivityOpen(!v);
          return !v;
        });
        setDevOn(true);
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  const [llm, setLlm] = useState<LLMProvider | null>(null);
  const [sessions, setSessions] = useState<SessionRecord[]>(() => loadSessions());
  const orchRef = useRef<Orchestrator | null>(null);
  const [, setTick] = useState(0);

  useEffect(() => {
    chooseProvider(params.llm).then(setLlm);
  }, []);

  // `sessions` changes after "Save to Memory Palace", so saved descriptions show up.
  const episodes = useMemo(() => (participant ? store.listEpisodes(participant.id, date) : []), [participant, date, sessions]);
  const signals = participant ? store.getDaySignals(participant.id, date) : undefined;
  // Only moments the reveal can show are suggested (15–120 min, with a body record).
  const suggestions = useMemo(() => suggestEpisodes(store, episodes, CONFIG.selector.topK), [episodes]);
  const revealable = useMemo(() => episodes.filter((e) => canReveal(e, store)), [episodes]);
  // Pilot: a reflection run draws on every film not yet reflected on, from any upload; other data, on the day shown.
  const pool = useMemo(() => (participant ? (params.film ? chosenFilmMoments(store, participant, params.film) : openFilmMoments(store, participant)) : null),
    [participant, sessions]);
  const runEpisodes = pool ?? episodes;
  const runSignals = pool?.length && participant ? store.getDaySignals(participant.id, pool[pool.length - 1].date) : signals;
  const canRun = useMemo(() => runEpisodes.some((e) => isSuggestible(e, store)), [runEpisodes]);

  if (!participant) {
    const ids = store.listParticipants().map((p) => p.id);
    return (
      <div className="fatal">
        Unknown participant “{params.pid}” in {dataSource().label}. Use ?pid={ids[0]} ({ids.length} participants: {ids.slice(0, 12).join(', ')}
        {ids.length > 12 ? ', …' : ''}). Add ?data=demo for the demo data.
      </div>
    );
  }

  /** The session being run in this tab (kept until the drawer is closed, also after done/crisis). */
  const active = orchRef.current;
  const sessEp = active?.session.episode_id ? store.getEpisode(active.session.episode_id) : undefined;

  const refresh = () => {
    setSessions(loadSessions());
    setTick((t) => t + 1);
  };

  const startSession = (entry: SessionRecord['entry_point'], episodeId?: string) => {
    if (!llm) return;
    const s = createSession({ pid: participant.id, date, entry_point: entry, llm_provider: llm.kind, model: llm.model, precedent_mode: precedentModeFor(participant.id), review_mode: reviewModeFor(participant.id) });
    s.suggested_episodes = suggestions.map(({ id, score, rank, features, raw, reason }) => ({ id, score, rank, features, raw, reason }));
    const o = new Orchestrator(s, { llm, store, prompts, single: singleAgentFor(dataSource().datasetKey), onChange: (x) => saveSession(JSON.parse(JSON.stringify(x))) });
    orchRef.current = o;
    saveSession(JSON.parse(JSON.stringify(s)));
    if (episodeId) o.pickEpisode(episodeId);
    refresh();
  };

  const closeSession = () => {
    const s = orchRef.current?.session;
    orchRef.current = null;
    // After a finished reflection, land on that moment with the reflection showing.
    if (s?.completed && s.episode_id) {
      setSelectedId(s.episode_id);
      setTab('reflect');
    } else setTab('overview');
    refresh();
  };

  const onSelect = (id: string) => {
    setSelectedId(id);
    setTab('overview');
  };

  const selected = selectedId ? episodes.find((e) => e.id === selectedId) : undefined;
  const idx = selected ? episodes.findIndex((e) => e.id === selected.id) : -1;

  const selectedRevealable = !!selected && revealable.some((e) => e.id === selected.id);
  const reflectTab = selected && (
    <div className="reflect-start">
      <p>Look at this moment again. First you draw how intense it felt, then see what your body recorded, look back at it, and remember it once more.</p>
      {selectedRevealable ? (
        <p className="muted small">About 10 minutes.</p>
      ) : (
        <p className="muted small">Your body's record doesn't cover enough of this moment to compare with, so it can't be reflected on here.</p>
      )}
      <button className="btn primary" disabled={!llm || !selectedRevealable} onClick={() => startSession('episode_tab', selected.id)}>
        Start
      </button>
      <PastReflections sessions={sessions.filter((s) => s.episode_id === selected.id)} />
    </div>
  );

  return (
    <div className={`app${showActivity ? ' with-activity' : ''}`}>
      {showActivity && <AgentActivity onClose={() => setShowActivity(false)} />}
      {devOn && !showActivity && (
        <button className="aa-toggle" onClick={() => setShowActivity(true)} title="Agent activity (Ctrl+.)">agent activity</button>
      )}
      {params.debug && (
      <div className="study-bar">
        <span>
          Study · {participant.id}{active ? <> · earlier moment: <strong>{active.session.precedent_mode}</strong> · condition: <strong>{active.session.review_mode === 'self' ? 'B · self (no agent)' : 'A · agent'}</strong></> : null}
        </span>
        <span>
          data: <strong>{dataSource().label}</strong> · agent: <strong>{llm ? (llm.kind === 'live' ? `live · ${llm.model ?? CONFIG.model}` : 'scripted (no LLM)') : '…'}</strong> · prompts {CONFIG.promptVersion}
        </span>
        <span>
          {!active && <button className="link" onClick={() => setShowPatterns(true)}>Patterns</button>}
          {' · '}
          <button className="link" onClick={() => setShowActivity(!showActivity)}>Agent activity</button>
          {' · '}
          <button className="link" onClick={() => exportSessions(participant.id)}>Export sessions (JSON)</button>
        </span>
      </div>
      )}
      {showPatterns && !active && (
        <PatternsPanel
          store={store}
          pid={participant.id}
          date={date}
          sessions={sessions}
          onClose={() => setShowPatterns(false)}
          onOpenMoment={(d, id) => {
            setShowPatterns(false);
            setDate(d);
            setSelectedId(id);
            setTab('overview');
          }}
        />
      )}
      <div className="topbar">
        <button className="brand" onClick={() => !active && mode === 'timeline' && setMode('home')} title={mode === 'timeline' ? 'Home' : undefined}>
          Film&nbsp;Study
        </button>
        {params.debug && (
          <div className="topbar-right">
            {!active && <DataSwitch />}
            {active ? (
              <span className="muted">{participant.label}</span>
            ) : (
              <ParticipantPicker participants={store.listParticipants()} current={participant} date={date} onChoose={openParticipant} />
            )}
          </div>
        )}
      </div>

      {mode === 'home' && !active ? (
        <Home
          pid={participant.id}
          date={date}
          episodes={runEpisodes}
          pooled={!!pool}
          chosen={!!pool && !!params.film}
          canReflect={!!llm && canRun}
          onReflect={() => setMode('reflect')}
          onTimeline={() => setMode('timeline')}
        />
      ) : mode === 'reflect' && llm ? (
        <ReflectRun
          store={store}
          llm={llm}
          prompts={prompts}
          pid={participant.id}
          date={pool?.[0]?.date ?? date}
          dayEpisodes={runEpisodes}
          signals={runSignals}
          precedentMode={() => precedentModeFor(participant.id)}
          reviewOverride={params.review === 'agent' || params.review === 'self' ? params.review : null}
          onSaved={refresh}
          onFinish={() => {
            setMode('timeline');
            refresh();
          }}
        />
      ) : active ? (
        <ReflectSession orch={active} ep={sessEp} dayEpisodes={episodes} episodes={revealable} suggestions={suggestions} signals={signals} onChange={refresh} onClose={closeSession} />
      ) : (
        <>
          <DayView
            participant={participant}
            date={date}
            onDate={(d) => { setDate(d); setSelectedId(null); }}
            episodes={episodes}
            signals={signals}
            selectedId={selected?.id ?? null}
            sessions={sessions}
            onSelect={onSelect}
            reflectableCount={revealable.length}
            onReflectToday={canRun && llm ? () => setMode('reflect') : undefined}
          />
          {selected && (
            <EpisodeDrawer
              ep={selected}
              index={idx}
              total={episodes.length}
              signals={signals}
              tab={tab}
              setTab={setTab}
              pastSessions={sessions.filter((s) => s.episode_id === selected.id)}
              reflect={reflectTab}
              onClose={() => setSelectedId(null)}
              onPrev={idx > 0 ? () => setSelectedId(episodes[idx - 1].id) : undefined}
              onNext={idx < episodes.length - 1 ? () => setSelectedId(episodes[idx + 1].id) : undefined}
            />
          )}
        </>
      )}
    </div>
  );
}
