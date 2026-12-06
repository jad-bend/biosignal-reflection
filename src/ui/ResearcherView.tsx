/**
 * Researcher view (?view=researcher&ds=study): check what processing produced for each participant,
 * build their session plan (which moments, which condition, which order), adjust it, and lock it
 * before the day-3 session. Not for participants: it shows every moment and the conditions.
 */
import { useEffect, useMemo, useState } from 'react';
import { dataSource, getMemoryStore } from '../core/memoryPalace';
import { alternatives, buildPlan, DEFAULT_DESIGN, ineligibleReason, setLocked, type StudyCondition, type StudyPlan, swapEvent } from '../core/studyPlan';
import type { Episode } from '../core/types';
import { durationMinutes, toMinutes } from '../core/types';

interface OverviewParticipant {
  id: string;
  has_physio: boolean;
  days: Array<{ date: string; label?: string; episodes?: number; has_physio?: boolean }>;
  plan: { status: 'draft' | 'locked'; events: number; updated_at: string; warnings: string[] } | null;
  report: { steps?: Record<string, number>; bytes?: Record<string, number>; models?: Record<string, string> } | null;
}

const store = getMemoryStore();
const CONDITION_LABEL: Record<StudyCondition, string> = { system: 'System', control: 'Control' };
const dayLabel = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
const mins = (s: number) => (s >= 90 ? `${Math.round(s / 60)} min` : `${Math.round(s)} s`);

function go(params: Record<string, string>) {
  const q = new URLSearchParams(location.search);
  for (const [k, v] of Object.entries(params)) q.set(k, v);
  location.search = q.toString();
}

async function savePlan(plan: StudyPlan): Promise<string | null> {
  try {
    const r = await fetch('/api/study/plan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ plan }) });
    return r.ok ? null : ((await r.json()).error ?? `HTTP ${r.status}`);
  } catch (e) {
    return String(e);
  }
}

/** "next to #2" when a replacement would sit within the plan's minimum gap of another event that day. */
function closeTo(plan: StudyPlan, order: number, ep: Episode): string | null {
  const near = plan.events.find(
    (e) =>
      e.order !== order && e.date === ep.date &&
      toMinutes(ep.start) < toMinutes(e.end) + plan.design.minGapMinutes && toMinutes(e.start) < toMinutes(ep.end) + plan.design.minGapMinutes,
  );
  return near ? `within ${plan.design.minGapMinutes} min of #${near.order}` : null;
}

function Thumbs({ ep, n = 5 }: { ep: Episode; n?: number }) {
  if (!ep.keyframes?.length) return <div className="muted small">No frames</div>;
  return (
    <div className="rv-thumbs">
      {ep.keyframes.slice(0, n).map((k) => (
        <img key={k.src} src={k.src} alt={`Frame at ${k.time}`} loading="lazy" />
      ))}
    </div>
  );
}

function EventCard({ ev, ep, locked, onSwap }: { ev: StudyPlan['events'][number]; ep?: Episode; locked: boolean; onSwap: () => void }) {
  return (
    <div className="card rv-event">
      <div className="rv-event-head">
        <span className="rv-order">{ev.order}</span>
        <span className={`chip ${ev.condition === 'system' ? 'chip-blue' : 'chip-red'}`}>{CONDITION_LABEL[ev.condition]}</span>
        <span className="muted small">
          {dayLabel(ev.date)} · {ev.start}–{ev.end} · {ev.duration_min} min
        </span>
        <span className="grow" />
        {!locked && (
          <button className="btn small" onClick={onSwap}>
            Swap moment
          </button>
        )}
      </div>
      <div className="rv-event-title">{ev.title}</div>
      {ep ? (
        <>
          <p className="muted small">{ep.description}</p>
          <Thumbs ep={ep} />
          <div className="muted small">
            {ep.transcript?.length ?? 0} transcript lines · {ep.people.length ? ep.people.join(', ') : 'alone'}
          </div>
        </>
      ) : (
        <p className="form-error">This moment is no longer in the data (reprocessed?). Swap it.</p>
      )}
    </div>
  );
}

export function ResearcherView() {
  const src = dataSource();
  const ds = src.datasetKey ?? 'study';
  const participant = store.listParticipants().find((p) => p.id === src.defaultParticipant) ?? store.listParticipants()[0];
  const [overview, setOverview] = useState<OverviewParticipant[] | null>(null);
  const [plan, setPlan] = useState<StudyPlan | null>(null);
  const [saved, setSaved] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [swapping, setSwapping] = useState<number | null>(null);
  const [first, setFirst] = useState<StudyCondition>(DEFAULT_DESIGN.firstCondition);
  const [events, setEvents] = useState(DEFAULT_DESIGN.events);

  const pid = participant?.id;
  useEffect(() => {
    fetch(`/api/study/overview?ds=${encodeURIComponent(ds)}`)
      .then((r) => (r.ok ? r.json() : { participants: [] }))
      .then((o) => setOverview(o.participants))
      .catch(() => setOverview([]));
    if (!pid) return;
    fetch(`/api/study/plan?ds=${encodeURIComponent(ds)}&pid=${encodeURIComponent(pid)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((p: StudyPlan | null) => {
        setPlan(p);
        if (p) setFirst(p.design.firstCondition);
      })
      .catch(() => setPlan(null));
  }, [ds, pid]);

  const episodes = useMemo(() => (participant ? participant.days.flatMap((d) => store.listEpisodes(participant.id, d)) : []), [participant]);
  const byId = useMemo(() => new Map(episodes.map((e) => [e.id, e])), [episodes]);
  const me = overview?.find((p) => p.id === pid);

  if (!participant) return <div className="fatal">No participants in {src.label}. Process one with memory-palace/tools/build_study.py.</div>;

  const update = (p: StudyPlan) => {
    setPlan(p);
    setSaved(false);
  };
  const generate = () =>
    update(buildPlan(store, { dataset: ds, participant: participant.id, design: { firstCondition: first, events } }));
  const save = async (p: StudyPlan) => {
    const err = await savePlan(p);
    setError(err);
    if (!err) {
      setPlan(p);
      setSaved(true);
      setOverview((o) => o?.map((x) => (x.id === p.participant ? { ...x, plan: { status: p.status, events: p.events.length, updated_at: p.updated_at, warnings: p.warnings } } : x)) ?? o);
    }
  };
  const locked = plan?.status === 'locked';

  return (
    <div className="app">
      <div className="study-bar">
        <span>
          Researcher view · <strong>{src.label}</strong> · not for participants
        </span>
        <button className="link" onClick={() => go({ view: 'day' })}>
          Open {participant.id}'s day view
        </button>
      </div>
      <div className="topbar">
        <div className="brand">Memory&nbsp;Palace · Study</div>
      </div>
      <div className="rv">
        <aside className="rv-side card">
          <div className="section-label">PARTICIPANTS</div>
          {!overview && <div className="muted small">Loading…</div>}
          {overview?.map((p) => (
            <button key={p.id} className={`rv-person ${p.id === participant.id ? 'on' : ''}`} onClick={() => go({ pid: p.id })}>
              <span className="rv-person-id">{p.id}</span>
              <span className={`chip ${p.plan?.status === 'locked' ? 'chip-green' : p.plan ? 'chip-blue' : 'chip-grey'}`}>{p.plan ? p.plan.status : 'no plan'}</span>
              <span className="muted small">
                {p.days.length} day{p.days.length === 1 ? '' : 's'} · {p.days.reduce((n, d) => n + (d.episodes ?? 0), 0)} moments · {p.has_physio ? 'watch ✓' : 'no watch'}
              </span>
            </button>
          ))}
        </aside>

        <main className="rv-main">
          <div className="eyebrow">PARTICIPANT</div>
          <h2>{participant.id}</h2>
          {me?.report && (
            <p className="muted small">
              Processed with {Object.values(me.report.models ?? {}).join(', ')} ·{' '}
              {Object.entries(me.report.steps ?? {})
                .map(([k, v]) => `${k} ${mins(v)}`)
                .join(' · ')}
            </p>
          )}

          <div className="section-label">SESSION PLAN</div>
          {!plan && <p className="muted">No plan yet. Build one from the processed moments, check it, then lock it before the session.</p>}
          <div className="rv-controls">
            {!locked && (
              <>
                <label className="small">
                  Events{' '}
                  <select value={events} onChange={(e) => setEvents(Number(e.target.value))}>
                    {[2, 4, 6].map((n) => (
                      <option key={n} value={n}>
                        {n}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="small">
                  Starts with{' '}
                  <select value={first} onChange={(e) => setFirst(e.target.value as StudyCondition)}>
                    <option value="system">system</option>
                    <option value="control">control</option>
                  </select>
                </label>
                <button className="btn small" onClick={generate}>
                  {plan ? 'Rebuild (new draw)' : 'Build plan'}
                </button>
              </>
            )}
            {plan && !saved && (
              <button className="btn small primary" onClick={() => save(plan)}>
                Save
              </button>
            )}
            {plan && saved && !locked && (
              <button className="btn small primary" onClick={() => save(setLocked(plan, true))}>
                Lock for the session
              </button>
            )}
            {plan && locked && (
              <button className="btn small" onClick={() => window.confirm('Unlock this plan? Only do this before the session starts.') && save(setLocked(plan, false))}>
                Unlock
              </button>
            )}
            {plan && <span className="muted small">{locked ? `Locked ${new Date(plan.locked_at!).toLocaleString('en-US')}` : saved ? 'Saved draft' : 'Not saved'}</span>}
          </div>
          {error && <p className="form-error">{error}</p>}
          {plan?.warnings.map((w) => (
            <p key={w} className="note">
              ⚠ {w}
            </p>
          ))}
          {plan && (
            <div className="stack">
              {plan.events.map((ev) => (
                <div key={ev.order}>
                  <EventCard ev={ev} ep={byId.get(ev.episode_id)} locked={locked} onSwap={() => setSwapping(swapping === ev.order ? null : ev.order)} />
                  {swapping === ev.order && (
                    <div className="card rv-alts">
                      <div className="section-label">OTHER USABLE MOMENTS ON {dayLabel(ev.date).toUpperCase()}</div>
                      {alternatives(plan, ev.order, store).map((alt) => (
                        <button
                          key={alt.id}
                          className="rv-alt"
                          onClick={() => {
                            update(swapEvent(plan, ev.order, alt));
                            setSwapping(null);
                          }}
                        >
                          <span className="muted small">
                            {alt.start}–{alt.end} · {durationMinutes(alt)} min
                          </span>{' '}
                          {alt.title} {closeTo(plan, ev.order, alt) && <span className="chip chip-grey">{closeTo(plan, ev.order, alt)}</span>}
                        </button>
                      ))}
                      {!alternatives(plan, ev.order, store).length && <div className="muted small">None left on this day.</div>}
                    </div>
                  )}
                </div>
              ))}
              <p className="muted small">
                Seed {plan.seed} · {plan.changes.length} change{plan.changes.length === 1 ? '' : 's'} logged
              </p>
            </div>
          )}

          <div className="section-label">ALL MOMENTS (CHECK WHAT PROCESSING PRODUCED)</div>
          {participant.days.map((d) => (
            <div key={d} className="rv-day">
              <h3>{dayLabel(d)}</h3>
              {store.listEpisodes(participant.id, d).map((ep) => {
                const why = ineligibleReason(ep, store, plan?.design ?? DEFAULT_DESIGN);
                const inPlan = plan?.events.find((e) => e.episode_id === ep.id);
                return (
                  <div key={ep.id} className={`rv-moment ${why ? 'rv-off' : ''}`}>
                    <div>
                      <span className="muted small">
                        {ep.start}–{ep.end} · {durationMinutes(ep)} min
                      </span>{' '}
                      <strong>{ep.title}</strong> {inPlan && <span className={`chip ${inPlan.condition === 'system' ? 'chip-blue' : 'chip-red'}`}>#{inPlan.order} {inPlan.condition}</span>}{' '}
                      {why && <span className="chip chip-grey">{why}</span>}
                      <div className="muted small">{ep.description}</div>
                    </div>
                    <Thumbs ep={ep} n={3} />
                  </div>
                );
              })}
              {!store.listEpisodes(participant.id, d).length && <div className="muted small">No recorded moments (watch only).</div>}
            </div>
          ))}
        </main>
      </div>
    </div>
  );
}
