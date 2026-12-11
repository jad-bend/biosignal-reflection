/**
 * Researcher page (?view=profiles): participant profiles, used in every session of a participant. The researcher
 * uploads the baseline survey's Qualtrics export (.csv); memory-palace/pilot/survey.py scores each response
 * (personality: TIPI or BFI-10; emotion regulation: ERQ; immersion: IRI Fantasy; three open life-context questions;
 * film questions are ignored), the page shows what it read, and saving writes datasets/pilot/profiles/<pid>.json,
 * which the pick agent reads. The researcher's own notes on a participant are edited here too. Server side:
 * server/pilot.ts. Not for participants.
 */
import { Fragment, useCallback, useEffect, useState } from 'react';

interface Part { instrument: string; scale: string; [trait: string]: number | string | null }
interface Baseline {
  personality?: Part;
  emotion_regulation?: Part;
  immersion?: Part;
  life_context?: { headspace?: string; cares_about?: string; rather_not_reflect_on?: string };
  avoid_topics?: string[];
  source?: { file: string; response_id: string | null; recorded: string | null };
  imported_at?: string;
}
interface Profile { summary?: string; baseline?: Baseline; traits?: Record<string, number>; updated_at?: string }
interface ReadParticipant { pid: string; existing: boolean; baseline: Baseline; problems: string[] }
interface SurveyRead {
  id?: string;
  error?: string;
  file?: string;
  responses?: number;
  participants?: ReadParticipant[];
  skipped?: string[];
  problems?: string[];
  columns?: Record<string, string>;
  ignored_columns?: string[];
  written?: string[];
}

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, init);
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error ?? `HTTP ${r.status}`);
  return body as T;
}

const nice = (k: string) => k.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
const num = (v: unknown) => (typeof v === 'number' ? v.toFixed(1) : '–');
const traitsOf = (p?: Part) => Object.entries(p ?? {}).filter(([k]) => k !== 'instrument' && k !== 'scale');
const LIFE: Array<[keyof NonNullable<Baseline['life_context']>, string]> = [
  ['headspace', 'Headspace lately'], ['cares_about', 'Cares about most'], ['rather_not_reflect_on', 'Rather not reflect on'],
];

/** The scores and answers of one baseline, as a definition list. */
function BaselineFacts({ b }: { b: Baseline }) {
  const scored = (label: string, p?: Part) => p && (
    <>
      <dt>{label}</dt>
      <dd>
        {traitsOf(p).map(([k, v], i) => <span key={k}>{i ? ', ' : ''}{nice(k).toLowerCase()} <strong>{num(v)}</strong></span>)}
        <span className="muted"> · {p.instrument}, {p.scale}</span>
      </dd>
    </>
  );
  return (
    <dl>
      {scored('Personality', b.personality)}
      {scored('Emotion regulation', b.emotion_regulation)}
      {scored('Immersion', b.immersion)}
      {LIFE.map(([k, label]) => b.life_context?.[k] ? <Fragment key={k}><dt>{label}</dt><dd>{b.life_context[k]}</dd></Fragment> : null)}
      <dt>Avoid</dt>
      <dd>{b.avoid_topics?.length ? b.avoid_topics.map((t) => <span key={t} className="chip chip-red">{t}</span>) : <span className="muted">nothing named</span>}</dd>
    </dl>
  );
}

export function ResearcherProfiles() {
  const [profiles, setProfiles] = useState<Array<{ pid: string; profile: Profile | null; days: number }> | null>(null);
  const [survey, setSurvey] = useState<SurveyRead | null>(null);
  const [busy, setBusy] = useState<'' | 'reading' | 'saving'>('');
  const [error, setError] = useState('');
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [savedNote, setSavedNote] = useState('');

  const refresh = useCallback(async () => {
    const d = await api<{ profiles: Array<{ pid: string; profile: Profile | null; days: number }> }>('/api/pilot/profiles');
    setProfiles(d.profiles);
    setNotes(Object.fromEntries(d.profiles.map((p) => [p.pid, p.profile?.summary ?? ''])));
  }, []);
  useEffect(() => { refresh().catch((e) => setError((e as Error).message)); }, [refresh]);

  const choose = async (file: File | undefined) => {
    if (!file) return;
    setError('');
    setSurvey(null);
    setBusy('reading');
    try {
      setSurvey(await api<SurveyRead>(`/api/pilot/survey?${new URLSearchParams({ name: file.name })}`, { method: 'POST', body: file }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy('');
    }
  };

  const save = async () => {
    if (!survey?.id) return;
    setBusy('saving');
    setError('');
    try {
      const r = await api<SurveyRead>('/api/pilot/survey/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: survey.id }) });
      if (r.error) throw new Error(r.error);
      setSurvey({ ...survey, written: r.written });
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy('');
    }
  };

  const saveNote = async (pid: string) => {
    try {
      await api('/api/pilot/profile', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pid, summary: notes[pid] ?? '' }) });
      setSavedNote(pid);
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const people = survey?.participants ?? [];
  return (
    <div className="app">
      <div className="topbar">
        <div className="brand">Memory&nbsp;Palace</div>
        <nav className="topbar-right researcher-nav">
          <a href="?view=researcher">Study days</a>
          <span className="muted" aria-current="page">Profiles</span>
        </nav>
      </div>
      <main className="upload-page">
        <h1 className="step-title">Participant profiles</h1>
        <p className="lede">One profile per participant, used in every one of their sessions: the baseline survey and your own notes. The agent reads it when choosing moments to revisit; the participant never sees it.</p>

        <section className="upload-section">
          <h2 className="section-label">Baseline survey</h2>
          <div className="upload-group">
            <div className="upload-group-head">
              <div>
                <strong>Qualtrics export (.csv)</strong>
                <div className="muted small-text">
                  Data &amp; Analysis → Export data → CSV, numbers or choice text. It reads personality (TIPI or BFI-10), emotion regulation (ERQ),
                  immersion (IRI Fantasy subscale) and the three open questions; the film questions are ignored. A participant's newest response is used.
                </div>
              </div>
              <label className={`btn small ${survey ? '' : 'primary'}`}>
                {busy === 'reading' ? 'Reading…' : survey ? 'Choose another' : 'Choose .csv'}
                <input type="file" hidden accept=".csv,text/csv" disabled={!!busy} onChange={(e) => { void choose(e.target.files?.[0]); e.target.value = ''; }} />
              </label>
            </div>
            {survey?.error && <p className="form-error">{survey.error}</p>}
            {survey && !survey.error && (
              <div className="viewing-facts survey-read">
                <div className="viewing-title">
                  <span className="ok">✓</span> <strong>{survey.file}</strong>
                  <span className="muted"> · {survey.responses} response{survey.responses === 1 ? '' : 's'}, {people.length} participant{people.length === 1 ? '' : 's'}
                    {survey.skipped?.length ? `, ${survey.skipped.length} skipped` : ''} · {Object.keys(survey.columns ?? {}).length} columns used, {survey.ignored_columns?.length ?? 0} ignored</span>
                </div>
                {!!(survey.problems?.length || survey.skipped?.length) && (
                  <ul className="status-warnings">
                    {survey.problems?.map((p) => <li key={p}>{p}</li>)}
                    {survey.skipped?.map((p) => <li key={p} className="muted">Skipped {p}</li>)}
                  </ul>
                )}
                {!!survey.ignored_columns?.length && (
                  <details className="muted small-text"><summary>Ignored columns</summary>{survey.ignored_columns.join(', ')}</details>
                )}
                {people.map((p) => (
                  <div key={p.pid} className="survey-person">
                    <div className="viewing-title">
                      <strong>{p.pid}</strong> <span className={`state-chip ${p.existing ? 'done' : ''}`}>{p.existing ? 'updates the profile' : 'new profile'}</span>
                      {p.baseline.source?.recorded && <span className="muted"> · answered {p.baseline.source.recorded}</span>}
                    </div>
                    <BaselineFacts b={p.baseline} />
                    {p.problems.length > 0 && <ul className="status-warnings">{p.problems.map((x) => <li key={x}>{x}</li>)}</ul>}
                  </div>
                ))}
                {people.length > 0 && (
                  <div className="step-actions">
                    {survey.written
                      ? <span className="note">✓ Saved {survey.written.length} profile{survey.written.length === 1 ? '' : 's'}: {survey.written.join(', ')}</span>
                      : <button type="button" className="btn primary" disabled={!!busy} onClick={save}>{busy === 'saving' ? 'Saving…' : `Save ${people.length} profile${people.length === 1 ? '' : 's'}`}</button>}
                  </div>
                )}
              </div>
            )}
          </div>
        </section>

        {error && <p className="form-error" role="alert">{error}</p>}

        <section className="upload-section">
          <h2 className="section-label">Profiles</h2>
          {profiles && !profiles.length && <p className="muted">No participants yet: upload the survey, or add a study day.</p>}
          {profiles?.map(({ pid, profile, days }) => (
            <div className="upload-group profile-card" key={pid}>
              <div className="upload-group-head">
                <div>
                  <strong>{pid}</strong>
                  <span className="muted small-text"> · {days} study day{days === 1 ? '' : 's'}
                    {profile?.baseline?.imported_at ? ` · survey from ${profile.baseline.source?.file ?? 'an export'}, saved ${profile.baseline.imported_at.slice(0, 10)}` : ''}</span>
                </div>
                {days > 0 && <a className="btn small ghost" href={`?${new URLSearchParams({ pid, ds: 'pilot' })}`} target="_blank" rel="noreferrer">Open as {pid} →</a>}
              </div>
              {profile?.baseline
                ? <div className="viewing-facts"><BaselineFacts b={profile.baseline} /></div>
                : <p className="muted small-text">No baseline survey yet.</p>}
              <label className="field">
                <span>Your notes</span>
                <textarea rows={2} value={notes[pid] ?? ''} onChange={(e) => { setNotes((n) => ({ ...n, [pid]: e.target.value })); setSavedNote(''); }}
                  placeholder="Anything else that helps choose moments, e.g. tends to downplay strong feelings; dislikes horror." />
              </label>
              <div className="film-buttons">
                <button type="button" className="btn small" disabled={(notes[pid] ?? '') === (profile?.summary ?? '')} onClick={() => saveNote(pid)}>Save notes</button>
                {savedNote === pid && <span className="note">✓ Saved</span>}
              </div>
            </div>
          ))}
        </section>
      </main>
    </div>
  );
}
