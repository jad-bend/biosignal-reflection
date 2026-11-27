import { useEffect, useMemo, useRef, useState } from 'react';
import { CONFIG } from '../core/config';
import type { LLMProvider } from '../core/llm/types';
import { getMemoryStore } from '../core/memoryPalace';
import { Orchestrator } from '../core/orchestrator';
import { scoreEpisodes } from '../core/selector';
import { createSession, type SessionRecord } from '../core/session';
import { DayView } from './DayView';
import { EpisodeDrawer, type DrawerTab, PastReflections } from './EpisodeDrawer';
import { ReflectSession } from './reflect/ReflectFlow';
import { chooseProvider, exportSessions, loadPrompts, loadSessions, readParams, saveSession } from './runtime';

const store = getMemoryStore();
const prompts = loadPrompts();
const params = readParams();

export function App() {
  const participant = store.listParticipants().find((p) => p.id === params.pid);
  const [date, setDate] = useState(() => (params.date && participant?.days.includes(params.date) ? params.date : participant?.days.at(-1) ?? ''));
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [tab, setTab] = useState<DrawerTab>('overview');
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
  const scored = useMemo(() => scoreEpisodes(store, episodes), [episodes]);
  const suggestions = scored.slice(0, CONFIG.selector.topK);

  if (!participant) return <div className="fatal">Unknown participant “{params.pid}”. Use ?pid=P2026 (demo ids: {store.listParticipants().map((p) => p.id).join(', ')}).</div>;

  /** The session being run in this tab (kept until the drawer is closed, also after done/crisis). */
  const active = orchRef.current;
  const sessEp = active?.session.episode_id ? store.getEpisode(active.session.episode_id) : undefined;

  const refresh = () => {
    setSessions(loadSessions());
    setTick((t) => t + 1);
  };

  const startSession = (entry: SessionRecord['entry_point'], episodeId?: string) => {
    if (!llm) return;
    const s = createSession({ pid: participant.id, condition: params.condition, date, entry_point: entry, llm_provider: llm.kind, model: llm.model });
    s.suggested_episodes = suggestions.map(({ id, score, rank, features, raw, reason }) => ({ id, score, rank, features, raw, reason }));
    const o = new Orchestrator(s, { llm, store, prompts, onChange: (x) => saveSession(JSON.parse(JSON.stringify(x))) });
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

  const reflectTab = selected && (
    <div className="reflect-start">
      <p>Look at this moment again. First you draw how intense it felt, then see what your body recorded, talk it through, and redraw it.</p>
      <p className="muted small">About 10 minutes.</p>
      <button className="btn primary" disabled={!llm} onClick={() => startSession('episode_tab', selected.id)}>
        Start
      </button>
      <PastReflections sessions={sessions.filter((s) => s.episode_id === selected.id)} />
    </div>
  );

  return (
    <div className="app">
      <div className="study-bar">
        <span>
          Study · {participant.id} · condition <strong>{params.condition}</strong>
          {!params.conditionGiven && <em> (default; set ?condition=routed|switching)</em>}
        </span>
        <span>
          agent: <strong>{llm ? (llm.kind === 'live' ? `live · ${llm.model ?? CONFIG.model}` : 'scripted (no LLM)') : '…'}</strong> · prompts {CONFIG.promptVersion}
        </span>
        <button className="link" onClick={() => exportSessions(participant.id)}>Export sessions (JSON)</button>
      </div>
      <div className="topbar">
        <div className="brand">
          Memory&nbsp;Palace
        </div>
        <span className="muted">{participant.label}</span>
      </div>

      {active ? (
        <ReflectSession orch={active} ep={sessEp} episodes={episodes} suggestions={suggestions} signals={signals} onChange={refresh} onClose={closeSession} />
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
            onReflectToday={() => startSession('reflect_today')}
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
