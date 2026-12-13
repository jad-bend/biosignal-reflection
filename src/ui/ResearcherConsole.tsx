/**
 * Researcher console (?view=console): every participant and every reflection session as it comes in (refreshes
 * every few seconds), one session's whole trace on click, and the export of everything as one JSON.
 * Server side: server/console.ts (reads only). Not for participants.
 */
import { Fragment, useCallback, useEffect, useState } from 'react';
import type { SessionRecord, TurnLog } from '../core/session';

interface Line {
  session_id: string;
  pid: string;
  date: string;
  run: { id: string; index: number; planned: number; conditions: string[] | null } | null;
  condition: 'agent' | 'self';
  episode_id: string | null;
  moment: { title: string; film: string | null; film_position: { start_s: number; end_s: number } | null } | null;
  step: string;
  completed: boolean;
  ended_reason: string | null;
  safety_flagged: boolean;
  agent_turns: number;
  user_turns: number;
  tools_used: number;
  cards: string[];
  self_review: { seconds: number; clip_plays: number } | null;
  recall_ratings: SessionRecord['recall_ratings'] | null;
  clip_plays: number;
  details: { before: number | null; after: number | null };
  has_insight: boolean;
  llm: string;
  model: string;
  started_at: string;
  updated_at: string;
}
interface UserModel {
  version: number;
  updated_at: string;
  summary?: string;
  how_they_remember?: string[];
  what_helps?: string[];
  what_to_avoid?: string[];
  how_they_talk?: string;
  check_next?: string[];
  changed?: string;
  measured?: { moments: number; plain: string[] };
}
interface Person {
  pid: string;
  profile: boolean;
  questionnaire: boolean;
  user_model: UserModel | null;
  films: Array<{ date: string; processed_at: string | null; film: string | null; moments: number }>;
  film_list?: Array<{ id: string; date: string; title: string; moments: number; reflected: number }>;
  sessions: Line[];
}

const REFRESH_MS = 5000;
const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;
const ago = (iso: string, now: number) => {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : new Date(iso).toLocaleString();
};
const condLabel = (c: string) => (c === 'self' ? 'B · self' : 'A · agent');

export function ResearcherConsole() {
  const [people, setPeople] = useState<Person[] | null>(null);
  const [error, setError] = useState('');
  const [live, setLive] = useState(true);
  const [showEmpty, setShowEmpty] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const [links, setLinks] = useState<Record<string, { reflect: string; questionnaire: string }>>({});

  const load = useCallback(async () => {
    try {
      const r = await fetch('/api/console/overview', { cache: 'no-store' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      setPeople(((await r.json()) as { participants: Person[] }).participants);
      fetch('/api/console/links', { cache: 'no-store' }).then((x) => x.json()).then(setLinks).catch(() => {});
      setError('');
    } catch (e) {
      setError((e as Error).message);
    }
    setNow(Date.now());
  }, []);

  useEffect(() => {
    void load();
    if (!live) return;
    const t = setInterval(load, REFRESH_MS);
    return () => clearInterval(t);
  }, [live, load]);

  const all = people?.flatMap((p) => p.sessions) ?? [];
  const done = all.filter((s) => s.completed);
  return (
    <div className="app">
      <div className="topbar">
        <div className="brand">Film&nbsp;Study</div>
        <nav className="topbar-right researcher-nav">
          <a href="?view=researcher">Participants &amp; films</a>
          <a href="?view=profiles">Profiles</a>
          <span className="muted" aria-current="page">Console</span>
        </nav>
      </div>
      <main className="upload-page console-page">
        <div className="console-head">
          <h1 className="step-title">Console</h1>
          <div className="console-actions">
            <label className="small"><input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} /> live</label>
            <label className="small"><input type="checkbox" checked={showEmpty} onChange={(e) => setShowEmpty(e.target.checked)} /> show sessions with no moment</label>
            <a className="btn primary" href="/api/console/export" download>Export everything (JSON)</a>
          </div>
        </div>
        <AddParticipant onAdded={load} />
        <p className="muted small">
          {people ? `${people.length} participant${people.length === 1 ? '' : 's'} · ${done.length} moment${done.length === 1 ? '' : 's'} done `
            + `(A ${done.filter((s) => s.condition === 'agent').length} · B ${done.filter((s) => s.condition === 'self').length})` : 'Loading…'}
          {error && <span className="form-error"> · could not refresh: {error}</span>}
          {people && <> · updated {ago(new Date(now).toISOString(), Date.now())}</>}
        </p>

        {people?.map((p) => {
          const rows = p.sessions.filter((s) => showEmpty || s.episode_id);
          return (
            <section key={p.pid} className="upload-section console-person">
              <div className="console-person-head">
                <h2>{p.pid}</h2>
                <span className={p.questionnaire ? 'ok' : 'warn'}>{p.questionnaire ? 'questionnaire ✓' : 'no questionnaire yet'}</span>
                {links[p.pid] && <CopyLink label="their link" url={`${location.origin}${p.questionnaire ? links[p.pid].reflect : links[p.pid].questionnaire}`} />}
                {p.films.length === 0 && <span className="muted small">no film yet (add it on Participants & films)</span>}
                {p.films.map((f) => (
                  <span key={f.date} className="muted small">{f.date}: {f.film ?? 'no film'} · {f.moments} moments{f.processed_at ? '' : ' · not processed'}</span>
                ))}
                <a className="small" href={`/api/console/export?pid=${encodeURIComponent(p.pid)}`} download>export {p.pid}</a>
                <RemoveParticipant pid={p.pid} onRemoved={load} />
              </div>
              {links[p.pid] && p.questionnaire && !!p.film_list?.length && <FilmPick films={p.film_list} reflect={links[p.pid].reflect} />}
              <UserModelView pid={p.pid} model={p.user_model} date={p.films[p.films.length - 1]?.date} onUpdated={load} />
              {rows.length === 0 ? (
                <p className="muted small">No reflections yet.</p>
              ) : (
                <table className="console-table">
                  <thead>
                    <tr>
                      <th>#</th><th>Moment</th><th>Condition</th><th>Step</th><th>Talk</th><th>Evidence</th><th>Details before → after</th><th>Updated</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((s) => (
                      <Fragment key={s.session_id}>
                        <tr className={`${open === s.session_id ? 'on' : ''} ${s.safety_flagged ? 'flag' : ''}`} onClick={() => setOpen(open === s.session_id ? null : s.session_id)}>
                          <td>{s.run ? `${s.run.index}/${s.run.planned}` : '–'}</td>
                          <td>
                            {s.moment ? <>{s.moment.film_position && <span className="muted">{mmss(s.moment.film_position.start_s)} </span>}{s.moment.title.split(' · ')[0]}</> : <span className="muted">not chosen</span>}
                          </td>
                          <td><span className={`cond cond-${s.condition}`}>{condLabel(s.condition)}</span></td>
                          <td>{s.completed ? 'done' : s.ended_reason === 'crisis' ? 'crisis' : s.step}{s.safety_flagged && ' ⚠'}</td>
                          <td>
                            {s.condition === 'self'
                              ? s.self_review ? `${s.self_review.seconds}s · clip ×${s.self_review.clip_plays}` : '–'
                              : `${s.agent_turns} agent · ${s.user_turns} them · clip ×${s.clip_plays}`}
                          </td>
                          <td className="small">{s.cards.length ? s.cards.join(', ') : '–'}</td>
                          <td>{s.details.before ?? '–'} → {s.details.after ?? '–'}</td>
                          <td className="muted small">{ago(s.updated_at, now)}</td>
                        </tr>
                        {open === s.session_id && (
                          <tr className="console-trace-row">
                            <td colSpan={8}><Trace id={s.session_id} updated={s.updated_at} /></td>
                          </tr>
                        )}
                      </Fragment>
                    ))}
                  </tbody>
                </table>
              )}
            </section>
          );
        })}
      </main>
    </div>
  );
}

/** Start a reflection on one film of the participant's: their link with ?film=, opened here or copied for them. Only
 * that film's moments are offered, whether or not it has been reflected on already. */
function FilmPick({ films, reflect }: { films: NonNullable<Person['film_list']>; reflect: string }) {
  const [id, setId] = useState('');
  const url = id ? `${location.origin}${reflect}${reflect.includes('?') ? '&' : '?'}film=${encodeURIComponent(id)}` : '';
  return (
    <div className="console-film-pick">
      <label className="start-input">
        <span className="muted small">reflect on one film</span>
        <select value={id} onChange={(e) => setId(e.target.value)}>
          <option value="">choose a film…</option>
          {films.map((f) => (
            <option key={f.id} value={f.id} disabled={!f.moments}>
              {f.title} ({f.date}) · {f.moments} moments{f.reflected ? ` · reflected on ${f.reflected}×` : ''}
            </option>
          ))}
        </select>
      </label>
      <a className={`btn small ${id ? 'primary' : 'disabled'}`} href={url || undefined} target="_blank" rel="noreferrer" aria-disabled={!id}
        onClick={(e) => { if (!id) e.preventDefault(); }}>Start reflecting</a>
      {id && <CopyLink label="link for this film" url={url} />}
    </div>
  );
}

/** A participant's link: copy it to send them (it carries their access code when the app is hosted). */
function CopyLink({ label, url }: { label: string; url: string }) {
  const [done, setDone] = useState(false);
  return (
    <button type="button" className="link quiet small" title={url} onClick={() => { void navigator.clipboard?.writeText(url); setDone(true); setTimeout(() => setDone(false), 1500); }}>
      {done ? 'copied' : `copy ${label}`}
    </button>
  );
}

/** Remove a participant: their files move to an archive (data/removed/), after typing the ID to confirm. */
/** The running user model (agent/usermodel.py): updated between films, read by the guide. */
function UserModelView({ pid, model, date, onUpdated }: { pid: string; model: UserModel | null; date?: string; onUpdated: () => void }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const update = async () => {
    if (!date) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await fetch('/api/agent/update_model', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pid, date }) });
      const lines = (await r.text()).trim().split('\n').map((l) => JSON.parse(l) as { type: string; result?: { error?: string; skipped?: string; new_sessions?: number } });
      const res = lines.find((l) => l.type === 'result')?.result;
      setMsg(!r.ok ? `failed (${r.status})` : res?.error ? `failed: ${res.error}` : res?.skipped ?? `updated from ${res?.new_sessions ?? 0} reflections`);
      onUpdated();
    } catch (e) {
      setMsg(`failed: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };
  const list = (label: string, xs?: string[]) => (xs?.length ? <><dt>{label}</dt><dd><ul>{xs.map((x, i) => <li key={i}>{x}</li>)}</ul></dd></> : null);
  return (
    <details className="console-user-model">
      <summary>
        User model {model ? `v${model.version} · ${new Date(model.updated_at).toLocaleString()}` : '· none yet'}
        {' '}<button className="link small" disabled={busy || !date} onClick={(e) => { e.preventDefault(); void update(); }}>{busy ? 'updating…' : 'update now'}</button>
        {msg && <span className="muted small"> {msg}</span>}
      </summary>
      {model ? (
        <dl>
          {model.summary && <><dt>Summary</dt><dd>{model.summary}</dd></>}
          {list('How they remember', model.how_they_remember)}
          {list('What helps', model.what_helps)}
          {list('What to avoid', model.what_to_avoid)}
          {model.how_they_talk && <><dt>How they talk</dt><dd>{model.how_they_talk}</dd></>}
          {list('Check next', model.check_next)}
          {list(`Measured (first recalls, ${model.measured?.moments ?? 0} moments)`, model.measured?.plain)}
          {model.changed && <><dt>Changed last time</dt><dd>{model.changed}</dd></>}
        </dl>
      ) : (
        <p className="muted small">Made after their first film's reflections (automatically when they finish, or with "update now").</p>
      )}
    </details>
  );
}

function RemoveParticipant({ pid, onRemoved }: { pid: string; onRemoved: () => void }) {
  const remove = async () => {
    const typed = window.prompt(`Remove ${pid}? Their profile, films, clips and sessions move to an archive folder (data/removed/) and disappear from the app. Type ${pid} to confirm.`);
    if (typed == null) return;
    if (typed.trim() !== pid) return window.alert('The ID did not match; nothing was removed.');
    const r = await fetch('/api/console/remove', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pid, confirm: typed.trim() }) });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) return window.alert(`Could not remove ${pid}: ${body.error ?? r.status}`);
    onRemoved();
  };
  return <button type="button" className="link quiet small console-remove" onClick={remove}>remove</button>;
}

/** Register someone new: they get an ID, answer the questionnaire in the browser, then watch and reflect. */
function AddParticipant({ onAdded }: { onAdded: () => void }) {
  const [pid, setPid] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string; link?: string } | null>(null);
  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    const r = await fetch('/api/pilot/participant', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pid: pid.trim() }) });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) return setMsg({ ok: false, text: body.error ?? `HTTP ${r.status}` });
    const all = await fetch('/api/console/links', { cache: 'no-store' }).then((x) => x.json()).catch(() => ({}));
    setMsg({ ok: true, text: `Added ${body.pid}. Send them:`, link: `${location.origin}${all[body.pid]?.questionnaire ?? body.questionnaire}` });
    setPid('');
    onAdded();
  };
  return (
    <form className="console-add" onSubmit={add}>
      <label className="small">New participant ID <input value={pid} onChange={(e) => setPid(e.target.value)} placeholder="e.g. P04" spellCheck={false} autoComplete="off" /></label>
      <button className="btn" type="submit" disabled={!pid.trim()}>Add participant</button>
      {msg && (
        <span className={msg.ok ? 'ok small' : 'form-error small'}>
          {msg.text} {msg.link && <><a href={msg.link} target="_blank" rel="noreferrer">{msg.link}</a> <button type="button" className="link quiet" onClick={() => navigator.clipboard?.writeText(msg.link!)}>copy</button></>}
        </span>
      )}
    </form>
  );
}

/** One session, whole: what they wrote, the conversation (or the self review), and the measures. */
function Trace({ id, updated }: { id: string; updated: string }) {
  const [s, setS] = useState<SessionRecord | null>(null);
  const [raw, setRaw] = useState(false);
  useEffect(() => {
    fetch(`/api/console/session?id=${encodeURIComponent(id)}`, { cache: 'no-store' }).then((r) => r.json()).then(setS).catch(() => {});
  }, [id, updated]);
  if (!s) return <p className="muted small">Loading…</p>;
  const insight = s.insight && 'insight' in s.insight ? s.insight : null;
  return (
    <div className="console-trace">
      <div className="console-trace-meta muted small">
        {s.session_id} · {s.llm_provider} {s.model} · prompts {s.prompt_version} · started {new Date(s.started_at).toLocaleTimeString()}
        {s.run?.conditions && <> · run order: {s.run.conditions.map(condLabel).join(' → ')}</>}
        {' · '}<button className="link quiet" onClick={() => setRaw(!raw)}>{raw ? 'hide' : 'raw JSON'}</button>
      </div>
      {raw ? (
        <pre className="console-raw">{JSON.stringify(s, null, 2)}</pre>
      ) : (
        <>
          <Block label="Before (their sketch note)" text={s.description_before ?? s.sketch_note} />
          {s.review_mode === 'self' ? (
            <div className="console-block">
              <div className="section-label">Looked back on their own (no agent)</div>
              {s.self_review ? (
                <p className="small">{Math.round(s.self_review.time_ms / 1000)} s on the page · clip played {s.self_review.clip_plays}×{s.self_review.plays.length ? ` · ${s.self_review.plays.map((p) => new Date(p.ts).toLocaleTimeString()).join(', ')}` : ''}</p>
              ) : <p className="muted small">Not finished.</p>}
            </div>
          ) : (
            <div className="console-block">
              <div className="section-label">Conversation</div>
              {s.turns.length === 0 && <p className="muted small">No turns yet.</p>}
              {s.turns.map((t) => <TurnLine key={t.index} t={t} />)}
            </div>
          )}
          <Block label="After (rewritten)" text={s.description_after} />
          <div className="console-block">
            <div className="section-label">Helped recall more accurately / what happened in more detail / feelings in more specific words (1 to 7)</div>
            <p className="small">
              {(['reveal', 'chat', 'revise'] as const).map((k) => {
                const r = s.recall_ratings?.[k];
                return `${k === 'chat' && s.review_mode === 'self' ? 'look back' : k}: ${r ? `${r.accurate} / ${r.granular} / ${r.emotional ?? '–'}` : '–'}`;
              }).join(' · ')}
            </p>
          </div>
          {insight && <Block label="Insight saved" text={`${insight.insight} (“${insight.their_words}”)`} />}
          <p className="muted small">
            Internal details {s.details_before?.total_internal ?? '–'} → {s.details_after?.total_internal ?? '–'}
            {' '}(what happened {semantic(s.details_before)} → {semantic(s.details_after)}, feelings and thoughts {s.details_before?.internal.emotion_thought ?? '–'} → {s.details_after?.internal.emotion_thought ?? '–'})
            {' · '}claims supported {s.claims_before?.counts.supported ?? '–'} → {s.claims_after?.counts.supported ?? '–'},
            contradicted {s.claims_before?.counts.contradicted ?? '–'} → {s.claims_after?.counts.contradicted ?? '–'}
            {s.divergence_before && <> · sketch vs body (before) {JSON.stringify(s.divergence_before.largest_divergence ?? null)}</>}
          </p>
        </>
      )}
    </div>
  );
}

/** Semantic granularity: the internal details about what happened (event, time, place, perceptual), without the
 * emotion and thought details, which count toward emotional granularity. */
const semantic = (d: SessionRecord['details_before']) => (d ? d.total_internal - d.internal.emotion_thought : '–');

function Block({ label, text }: { label: string; text: string | null | undefined }) {
  return (
    <div className="console-block">
      <div className="section-label">{label}</div>
      {text ? <p className="small">{text}</p> : <p className="muted small">–</p>}
    </div>
  );
}

function TurnLine({ t }: { t: TurnLog }) {
  const [openTools, setOpenTools] = useState(false);
  if (t.role === 'user')
    return <div className="console-turn user"><strong>{t.ready_signal ? '(ready)' : t.correction ? 'Them (not right):' : 'Them:'}</strong> {t.text}</div>;
  if (t.role === 'system') return <div className="console-turn system muted small">{t.text}</div>;
  return (
    <div className="console-turn agent">
      <strong>Agent:</strong> {t.text || <span className="muted">{t.error ? `error: ${t.error}` : '…'}</span>}
      <div className="muted small">
        {t.turn_plan && <>plan {t.turn_plan}{t.plan_reason ? ` (${t.plan_reason})` : ''} · </>}
        {t.evidence_cards.length > 0 && <>cards: {t.evidence_cards.map((c) => c.type + (c.at_s != null ? `@${mmss(c.at_s)}` : c.frame_index != null ? `#${c.frame_index}` : '')).join(', ')} · </>}
        {t.tool_calls.length > 0 && <button className="link quiet" onClick={() => setOpenTools(!openTools)}>{t.tool_calls.length} tool call{t.tool_calls.length === 1 ? '' : 's'}</button>}
        {t.latency_ms != null && <> · {(t.latency_ms / 1000).toFixed(1)}s</>}
      </div>
      {openTools && (
        <ul className="console-tools small">
          {t.tool_calls.map((c, i) => (
            <li key={i} className={c.is_error ? 'err' : ''}>
              <code>{c.name}</code> {JSON.stringify(c.input)}
              <details><summary className="muted">output</summary><pre className="console-raw">{JSON.stringify(c.output, null, 2)}</pre></details>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
