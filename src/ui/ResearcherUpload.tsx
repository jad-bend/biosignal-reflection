/**
 * Researcher page (?view=researcher): add one participant's study day. The researcher enters the participant,
 * the day and its two films, uploads the Zoom and webcam recordings, the Galaxy Watch files and the emotion labels,
 * and the server processes them (memory-palace/tools/process_pilot_day.py) into the pilot dataset, where the
 * participant's reflection picks its moments. Not for participants: it lists every participant's days.
 * Server side: server/pilot.ts.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

type Kind = 'zoom' | 'webcam' | 'watch' | 'labels';
type Source = 'public-domain' | 'movienet';
interface Film { title: string; year: string; source: Source; movienet_id: string; start: string; end: string; notes: string }
interface ServerFile { name: string; size: number; complete: boolean }
interface Step { id: string; label: string; state: 'pending' | 'running' | 'done' | 'skipped' | 'failed'; detail: string }
interface Status {
  state: 'running' | 'done' | 'failed' | 'stopped';
  steps: Step[];
  warnings?: string[];
  error?: string | null;
  result?: { events: number; has_hr: boolean; seconds: number } | null;
  usage?: { input_tokens: number; output_tokens: number; audio_s: number };
}
interface Overview { participants: Array<{ id: string; days: Array<{ date: string; films: string[]; state: Status['state'] | null; events: number | null }> }> }
interface Pending { file: File; received: number; error?: string }

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const CHUNK = 8 * 1024 * 1024;
const GROUPS: Array<{ kind: Kind; label: string; hint: string; accept: string; timed: boolean }> = [
  { kind: 'zoom', label: 'Zoom recording', hint: 'Screen and device audio. MovieNet films are masked in a copy during processing.', accept: 'video/*,audio/*,.mkv', timed: true },
  { kind: 'webcam', label: 'Webcam recording', hint: "The participant's face and speech.", accept: 'video/*,audio/*,.mkv', timed: true },
  { kind: 'watch', label: 'Galaxy Watch files', hint: 'The logger\'s CSVs (hr_…, accel_…, offbody_…). Or copy them with tools/pull_watch.py.', accept: '.csv,.gz', timed: false },
  { kind: 'labels', label: 'Emotion labels', hint: 'CSV or JSON: a time column and valence / arousal columns.', accept: '.csv,.json,.tsv,.txt', timed: false },
];
const emptyFilm = (): Film => ({ title: '', year: '', source: 'public-domain', movienet_id: '', start: '', end: '', notes: '' });
const today = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
const mb = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
const qs = (o: Record<string, string | number>) => new URLSearchParams(Object.entries(o).map(([k, v]) => [k, String(v)])).toString();

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, init);
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error ?? `HTTP ${r.status}`);
  return body as T;
}

export function ResearcherUpload() {
  const q = new URLSearchParams(location.search);
  const [pid, setPid] = useState(q.get('pid') ?? '');
  const [date, setDate] = useState(q.get('date') ?? today());
  const [profile, setProfile] = useState('');
  const [films, setFilms] = useState<Film[]>([emptyFilm(), emptyFilm()]);
  const [scale, setScale] = useState({ min: '1', max: '5' });
  const [starts, setStarts] = useState<Record<string, string>>({});
  const [server, setServer] = useState<Record<Kind, ServerFile[]>>({ zoom: [], webcam: [], watch: [], labels: [] });
  const [pending, setPending] = useState<Record<Kind, Pending[]>>({ zoom: [], webcam: [], watch: [], labels: [] });
  const [status, setStatus] = useState<Status | null>(null);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [busy, setBusy] = useState<'' | 'uploading' | 'starting'>('');
  const [error, setError] = useState('');
  const loaded = useRef('');

  const dayOk = ID.test(pid) && /^\d{4}-\d\d-\d\d$/.test(date);
  const refreshOverview = useCallback(() => api<Overview>('/api/pilot/overview').then(setOverview).catch(() => {}), []);
  useEffect(() => void refreshOverview(), [refreshOverview]);

  // load what is already saved for this participant and day
  useEffect(() => {
    if (!dayOk) return;
    const key = `${pid}/${date}`;
    const t = setTimeout(async () => {
      try {
        const d = await api<{ form: Record<string, unknown> | null; files: Record<Kind, ServerFile[]>; status: Status | null; profile: { summary?: string } | null }>(
          `/api/pilot/day?${qs({ pid, date })}`);
        setServer(d.files);
        setStatus(d.status);
        if (loaded.current !== key) {
          loaded.current = key;
          setProfile(d.profile?.summary ?? '');
          const f = d.form as { films?: Film[]; label_scale?: { min: number; max: number }; recordings?: Record<string, { start?: string }> } | null;
          setFilms(f?.films?.length ? f.films.map((x) => ({ ...emptyFilm(), ...x })) : [emptyFilm(), emptyFilm()]);
          if (f?.label_scale) setScale({ min: String(f.label_scale.min), max: String(f.label_scale.max) });
          setStarts(Object.fromEntries(Object.entries(f?.recordings ?? {}).map(([k, v]) => [k, v.start ?? ''])));
          setPending({ zoom: [], webcam: [], watch: [], labels: [] });
        }
      } catch (e) {
        setError(String((e as Error).message));
      }
    }, 300);
    return () => clearTimeout(t);
  }, [pid, date, dayOk]);

  // follow processing
  useEffect(() => {
    if (status?.state !== 'running' || !dayOk) return;
    const t = setInterval(async () => {
      const d = await api<{ status: Status | null }>(`/api/pilot/day?${qs({ pid, date })}`).catch(() => null);
      if (d) setStatus(d.status);
      if (d?.status?.state !== 'running') refreshOverview();
    }, 2000);
    return () => clearInterval(t);
  }, [status?.state, pid, date, dayOk, refreshOverview]);

  const setFilm = (i: number, patch: Partial<Film>) => setFilms((fs) => fs.map((f, k) => (k === i ? { ...f, ...patch } : f)));
  const addFiles = (kind: Kind, list: FileList | null) => {
    if (!list) return;
    const add = [...list].map((file) => ({ file, received: 0 }));
    setPending((p) => ({ ...p, [kind]: [...p[kind].filter((x) => !add.some((a) => a.file.name === x.file.name)), ...add] }));
  };
  const dropPending = (kind: Kind, name: string) => setPending((p) => ({ ...p, [kind]: p[kind].filter((x) => x.file.name !== name) }));
  const removeServer = async (kind: Kind, name: string) => {
    if (!confirm(`Remove ${name} from this day? The uploaded file is deleted.`)) return;
    await api(`/api/pilot/file?${qs({ pid, date, kind, name })}`, { method: 'DELETE' }).catch((e) => setError(e.message));
    setServer((s) => ({ ...s, [kind]: s[kind].filter((f) => f.name !== name) }));
  };

  const problems = (): string | null => {
    if (!ID.test(pid)) return 'Enter the participant ID (letters, digits, - and _).';
    for (const [i, f] of films.entries()) {
      if (!f.title.trim()) return `Film ${i + 1}: enter its title.`;
      if (!f.start || !f.end) return `Film ${i + 1}: enter when it started and ended.`;
    }
    if (!(Number(scale.max) > Number(scale.min))) return 'Label scale: the highest rating must be above the lowest.';
    return null;
  };

  async function upload(kind: Kind, p: Pending) {
    const base = { pid, date, kind, name: p.file.name, size: p.file.size };
    let { received } = await api<{ received: number }>(`/api/pilot/upload?${qs(base)}`);
    const update = (n: number) => setPending((s) => ({ ...s, [kind]: s[kind].map((x) => (x.file === p.file ? { ...x, received: n } : x)) }));
    update(received);
    let failures = 0;
    while (received < p.file.size) {
      const chunk = p.file.slice(received, Math.min(received + CHUNK, p.file.size));
      try {
        ({ received } = await api<{ received: number }>(`/api/pilot/upload?${qs({ ...base, offset: received })}`, { method: 'POST', body: chunk }));
        failures = 0;
      } catch (e) {
        if (++failures >= 4) throw new Error(`${p.file.name}: ${(e as Error).message}`);
        await new Promise((r) => setTimeout(r, 1500 * failures));
        ({ received } = await api<{ received: number }>(`/api/pilot/upload?${qs(base)}`)); // continue from what arrived
      }
      update(received);
    }
  }

  async function submit() {
    const p = problems();
    setError(p ?? '');
    if (p) return;
    const tz = -new Date(`${date}T12:00:00`).getTimezoneOffset();
    const recordings = Object.fromEntries(Object.entries(starts).filter(([, v]) => v).map(([k, v]) => [k, { start: v }]));
    try {
      setBusy('uploading');
      await api('/api/pilot/day', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          form: { participant: pid, date, tz_offset_min: tz, films, label_scale: { min: Number(scale.min), max: Number(scale.max) }, recordings },
          profile: { summary: profile },
        }),
      });
      for (const g of GROUPS) for (const x of pending[g.kind]) await upload(g.kind, x);
      setBusy('starting');
      await api('/api/pilot/process', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pid, date }) });
      const d = await api<{ files: Record<Kind, ServerFile[]>; status: Status | null }>(`/api/pilot/day?${qs({ pid, date })}`);
      setServer(d.files);
      setPending({ zoom: [], webcam: [], watch: [], labels: [] });
      setStatus(d.status ?? { state: 'running', steps: [] });
      refreshOverview();
    } catch (e) {
      setError(`${(e as Error).message}. Uploads resume where they stopped: press the button again.`);
    } finally {
      setBusy('');
    }
  }

  const running = status?.state === 'running';
  const anyPending = GROUPS.some((g) => pending[g.kind].length);

  return (
    <div className="app">
      <div className="topbar">
        <div className="brand">Memory&nbsp;Palace</div>
        <span className="muted">Researcher · study days</span>
      </div>
      <main className="upload-page">
        <h1 className="step-title">Add a study day</h1>
        <p className="lede">One participant, one day, two films. Everything uploads to this computer; processing then uses the OpenAI API for speech, frames and events.</p>

        {overview && overview.participants.length > 0 && (
          <section className="upload-section">
            <h2 className="section-label">Days so far</h2>
            <ul className="upload-days">
              {overview.participants.flatMap((p) => p.days.map((d) => (
                <li key={`${p.id}/${d.date}`}>
                  <button type="button" className={`btn small ${p.id === pid && d.date === date ? 'primary' : ''}`} onClick={() => { setPid(p.id); setDate(d.date); }}>
                    {p.id} · {d.date}
                  </button>
                  <span className="muted">{d.films.join(', ') || 'no films entered'}</span>
                  <span className={`state-chip ${d.state ?? 'none'}`}>{d.state === 'done' ? `${d.events} events` : d.state ?? 'not processed'}</span>
                </li>
              )))}
            </ul>
          </section>
        )}

        <section className="upload-section">
          <h2 className="section-label">Participant and day</h2>
          <div className="upload-row">
            <label className="field">
              <span>Participant ID</span>
              <input value={pid} onChange={(e) => { setPid(e.target.value.trim()); loaded.current = ''; }} placeholder="e.g. P01" autoComplete="off" spellCheck={false} list="pilot-pids" />
              <datalist id="pilot-pids">{overview?.participants.map((p) => <option key={p.id} value={p.id} />)}</datalist>
            </label>
            <label className="field">
              <span>Study day</span>
              <input type="date" value={date} onChange={(e) => { setDate(e.target.value); loaded.current = ''; }} />
            </label>
          </div>
          <label className="field">
            <span>About this participant</span>
            <textarea rows={3} value={profile} onChange={(e) => setProfile(e.target.value)}
              placeholder="Personality and anything that helps choose moments, e.g. reserved, tends to downplay strong feelings; dislikes horror." />
            <small className="muted">The agent reads this when choosing moments to revisit. The participant never sees it.</small>
          </label>
        </section>

        {films.map((f, i) => (
          <section className="upload-section" key={i}>
            <h2 className="section-label">Film {i + 1}</h2>
            <div className="upload-row">
              <label className="field grow"><span>Title</span><input value={f.title} onChange={(e) => setFilm(i, { title: e.target.value })} /></label>
              <label className="field narrow"><span>Year</span><input value={f.year} onChange={(e) => setFilm(i, { year: e.target.value.replace(/\D/g, '').slice(0, 4) })} inputMode="numeric" /></label>
            </div>
            <div className="seg-choice" role="radiogroup" aria-label={`Film ${i + 1} kind`}>
              {([['public-domain', '1930s, public domain'], ['movienet', 'MovieNet (masked)']] as const).map(([v, label]) => (
                <button type="button" key={v} role="radio" aria-checked={f.source === v} className={f.source === v ? 'on' : ''} onClick={() => setFilm(i, { source: v })}>{label}</button>
              ))}
            </div>
            <div className="upload-row">
              <label className="field"><span>Started</span><input type="time" value={f.start} onChange={(e) => setFilm(i, { start: e.target.value })} /></label>
              <label className="field"><span>Ended</span><input type="time" value={f.end} onChange={(e) => setFilm(i, { end: e.target.value })} /></label>
              {f.source === 'movienet' && (
                <label className="field"><span>MovieNet ID</span><input value={f.movienet_id} onChange={(e) => setFilm(i, { movienet_id: e.target.value.trim() })} placeholder="tt0000000" /></label>
              )}
            </div>
            <label className="field">
              <span>Notes (optional)</span>
              <textarea rows={2} value={f.notes} onChange={(e) => setFilm(i, { notes: e.target.value })}
                placeholder={f.source === 'movienet' ? 'A short synopsis helps: the agent cannot see masked films.' : 'Anything that happened during the session.'} />
            </label>
          </section>
        ))}

        <section className="upload-section">
          <h2 className="section-label">Recordings and data</h2>
          {GROUPS.map((g) => (
            <div className="upload-group" key={g.kind}>
              <div className="upload-group-head">
                <div>
                  <strong>{g.label}</strong>
                  <div className="muted small-text">{g.hint}</div>
                </div>
                <label className="btn small">
                  Choose files
                  <input type="file" multiple accept={g.accept} hidden onChange={(e) => { addFiles(g.kind, e.target.files); e.target.value = ''; }} />
                </label>
              </div>
              <ul className="upload-files">
                {server[g.kind].filter((s) => !pending[g.kind].some((p) => p.file.name === s.name)).map((s) => (
                  <li key={`s-${s.name}`}>
                    <span className={s.complete ? 'ok' : 'partial'}>{s.complete ? '✓' : '…'}</span>
                    <span className="name">{s.name}</span>
                    <span className="muted">{mb(s.size)}{s.complete ? '' : ' (incomplete: choose it again to resume)'}</span>
                    {g.timed && <StartInput k={`${g.kind}/${s.name}`} starts={starts} setStarts={setStarts} />}
                    <button type="button" className="btn ghost small" disabled={running || !!busy} onClick={() => removeServer(g.kind, s.name)}>Remove</button>
                  </li>
                ))}
                {pending[g.kind].map((p) => (
                  <li key={`p-${p.file.name}`}>
                    <progress max={p.file.size} value={p.received} />
                    <span className="name">{p.file.name}</span>
                    <span className="muted">{p.received ? `${mb(p.received)} of ` : ''}{mb(p.file.size)}</span>
                    {g.timed && <StartInput k={`${g.kind}/${p.file.name}`} starts={starts} setStarts={setStarts} />}
                    <button type="button" className="btn ghost small" disabled={!!busy} onClick={() => dropPending(g.kind, p.file.name)}>Remove</button>
                  </li>
                ))}
              </ul>
              {g.kind === 'labels' && (
                <div className="upload-row scale-row">
                  <span className="muted">Rating scale</span>
                  <label className="field narrow"><span>lowest</span><input value={scale.min} inputMode="numeric" onChange={(e) => setScale((s) => ({ ...s, min: e.target.value }))} /></label>
                  <label className="field narrow"><span>highest</span><input value={scale.max} inputMode="numeric" onChange={(e) => setScale((s) => ({ ...s, max: e.target.value }))} /></label>
                </div>
              )}
            </div>
          ))}
          <p className="note">Recording start times are read from the file name (Zoom cloud: GMT…) or the file itself; enter one when neither has it.</p>
        </section>

        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="step-actions">
          <button type="button" className="btn primary" disabled={!dayOk || !!busy || running} onClick={submit}>
            {busy === 'uploading' ? 'Uploading…' : busy === 'starting' ? 'Starting…' : running ? 'Processing…'
              : anyPending ? 'Upload and process' : status ? 'Save and process again' : 'Save and process'}
          </button>
        </div>

        {status && <StatusPanel status={status} pid={pid} />}
      </main>
    </div>
  );
}

function StartInput({ k, starts, setStarts }: { k: string; starts: Record<string, string>; setStarts: (f: (s: Record<string, string>) => Record<string, string>) => void }) {
  return (
    <label className="start-input" title="When this recording started (leave empty to read it from the file)">
      <span className="muted">started</span>
      <input type="time" step={1} value={starts[k] ?? ''} onChange={(e) => setStarts((s) => ({ ...s, [k]: e.target.value }))} />
    </label>
  );
}

function StatusPanel({ status, pid }: { status: Status; pid: string }) {
  const icon = { pending: '○', running: '◌', done: '✓', skipped: '–', failed: '✕' } as const;
  return (
    <section className="upload-section status-panel" aria-live="polite">
      <h2 className="section-label">
        Processing{' '}
        <span className={`state-chip ${status.state}`}>{status.state === 'done' ? 'done' : status.state === 'running' ? 'running' : status.state}</span>
      </h2>
      <ol className="status-steps">
        {status.steps.map((s) => (
          <li key={s.id} className={s.state}>
            <span className="icon">{icon[s.state]}</span>
            <span>{s.label}</span>
            <span className="muted">{s.detail}</span>
          </li>
        ))}
      </ol>
      {status.error && <p className="form-error">{status.error}</p>}
      {!!status.warnings?.length && (
        <ul className="status-warnings">{status.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
      )}
      {status.state === 'done' && status.result && (
        <p className="status-done">
          {status.result.events} events, processed in {status.result.seconds < 90 ? `${status.result.seconds} s` : `${Math.round(status.result.seconds / 60)} min`}.{' '}
          {status.result.has_hr ? '' : 'No heart rate, so the participant cannot reflect on this day yet. '}
          <a href={`?${new URLSearchParams({ pid, ds: 'pilot' })}`} target="_blank" rel="noreferrer">Open as the participant →</a>
        </p>
      )}
    </section>
  );
}
