/**
 * Researcher page (?view=researcher): add one participant's study day. For each film the researcher uploads its
 * viewing export (the .zip saved after the session: watcher log, Film Clock, ratings and the Biosignal Live recording),
 * which fills in the participant, the day and the film; then the Zoom recording (and its sound-only file) and, if
 * there is one, a webcam recording. The server processes the day (memory-palace/tools/process_pilot_day.py) into
 * the pilot dataset, where the participant's reflection picks its moments. Not for participants: it lists every
 * participant's days. Server side: server/pilot.ts.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

type MediaKind = 'zoom' | 'webcam';
type Kind = MediaKind | `viewing${1 | 2 | 3 | 4}`;
type Source = 'public-domain' | 'movienet';
type Sound = 'mixed' | 'participant' | 'film';
interface Film { title: string; year: string; source: Source; movienet_id: string; notes: string }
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
/** pilot/viewing.py summary() */
interface Viewing {
  file: string;
  error?: string;
  viewing_id?: string; pid?: string; title?: string; host?: string; duration_s?: number; label_scale?: number;
  start?: number; end?: number; tz_offset_min?: number | null; problems?: string[];
  played_s?: number; pauses?: number; seeks?: number; ratings?: number; marks?: number; hr_rows?: number; recordings?: number; flashes?: number;
}
interface Overview { participants: Array<{ id: string; days: Array<{ date: string; films: string[]; state: Status['state'] | null; events: number | null }> }> }
interface Pending { file: File; received: number }
interface RecOpts { start?: string; sound?: Sound }

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const CHUNK = 8 * 1024 * 1024;
const MAX_FILMS = 4;
const MEDIA: Array<{ kind: MediaKind; label: string; hint: string; sound: Sound }> = [
  { kind: 'zoom', label: 'Zoom recording', sound: 'participant',
    hint: "The recording of the shared screen (mp4) and Zoom's sound-only file (m4a or mp3). Its start comes from Biosignal Live's white sync flash if that window is on the shared screen, or else from Zoom's timestamp (\"Add a timestamp to the recording\"). With \"Place video next to the shared screen\" on, the participant's video is cut out of it. Zoom records the voices in the call, and the film's sound only if \"Share sound\" was on." },
  { kind: 'webcam', label: 'Webcam recording (optional)', sound: 'participant', hint: "The participant's face and voice, if recorded separately." },
];
const SOUNDS: Array<[Sound, string]> = [['participant', "participant's voice"], ['mixed', 'film and voice'], ['film', 'film only']];
const emptyFilm = (): Film => ({ title: '', year: '', source: 'movienet', movienet_id: '', notes: '' });
const today = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
const mb = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
const qs = (o: Record<string, string | number>) => new URLSearchParams(Object.entries(o).map(([k, v]) => [k, String(v)])).toString();
const vkind = (i: number) => `viewing${i + 1}` as Kind;
const noFiles = (): Record<Kind, ServerFile[]> => ({ zoom: [], webcam: [], viewing1: [], viewing2: [], viewing3: [], viewing4: [] });
const noPending = (): Record<MediaKind, Pending[]> => ({ zoom: [], webcam: [] });

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, init);
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error ?? `HTTP ${r.status}`);
  return body as T;
}

/** A text file inside a .zip, read in the browser (so the page can fill in the participant and day before uploading). */
async function zipText(file: File, want: (name: string) => boolean): Promise<string | null> {
  const tail = new DataView(await file.slice(Math.max(0, file.size - 65_557)).arrayBuffer());
  let eocd = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) if (tail.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) return null;
  const cdSize = tail.getUint32(eocd + 12, true);
  const cdOffset = tail.getUint32(eocd + 16, true);
  const cd = new DataView(await file.slice(cdOffset, cdOffset + cdSize).arrayBuffer());
  const names: Array<{ name: string; method: number; size: number; offset: number }> = [];
  for (let p = 0; p + 46 <= cd.byteLength && cd.getUint32(p, true) === 0x02014b50;) {
    const n = cd.getUint16(p + 28, true);
    const name = new TextDecoder().decode(new Uint8Array(cd.buffer, p + 46, n));
    names.push({ name, method: cd.getUint16(p + 10, true), size: cd.getUint32(p + 20, true), offset: cd.getUint32(p + 42, true) });
    p += 46 + n + cd.getUint16(p + 30, true) + cd.getUint16(p + 32, true);
  }
  const hit = names.filter((e) => !e.name.startsWith('__MACOSX/') && want(e.name)).sort((a, b) => a.name.length - b.name.length)[0];
  if (!hit || (hit.method !== 0 && hit.method !== 8)) return null;
  const head = new DataView(await file.slice(hit.offset, hit.offset + 30).arrayBuffer());
  const start = hit.offset + 30 + head.getUint16(26, true) + head.getUint16(28, true);
  const data = file.slice(start, start + hit.size);
  const stream = hit.method === 8 ? data.stream().pipeThrough(new DecompressionStream('deflate-raw')) : data.stream();
  return new Response(stream).text();
}

/** The participant and local day of a viewing export, from its watcher log and its local times. */
async function peekViewing(file: File): Promise<{ pid?: string; date?: string }> {
  try {
    const log = JSON.parse((await zipText(file, (n) => n.endsWith('watcher_log.json'))) ?? '{}') as { pid?: string; events?: Array<{ wall_ms: number }> };
    const csv = await zipText(file, (n) => n.endsWith('aligned/film_events.csv'));
    const local = csv?.split(/\r?\n/)[1]?.split(',')[1]; // "2026-12-10 22:27:46.223"
    const date = local?.slice(0, 10) ?? (log.events?.[0] ? new Date(log.events[0].wall_ms - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10) : undefined);
    return { pid: log.pid, date: date && /^\d{4}-\d\d-\d\d$/.test(date) ? date : undefined };
  } catch {
    return {};
  }
}

export function ResearcherUpload() {
  const q = new URLSearchParams(location.search);
  const [pid, setPid] = useState(q.get('pid') ?? '');
  const [date, setDate] = useState(q.get('date') ?? today());
  const [profile, setProfile] = useState('');
  const [films, setFilms] = useState<Film[]>([emptyFilm()]);
  const [recOpts, setRecOpts] = useState<Record<string, RecOpts>>({});
  const [server, setServer] = useState<Record<Kind, ServerFile[]>>(noFiles());
  const [viewings, setViewings] = useState<Array<Viewing | null>>([]);
  const [viewingUp, setViewingUp] = useState<Record<number, Pending>>({});
  const [pending, setPending] = useState<Record<MediaKind, Pending[]>>(noPending());
  const [status, setStatus] = useState<Status | null>(null);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [busy, setBusy] = useState<'' | 'uploading' | 'starting'>('');
  const [error, setError] = useState('');
  const loaded = useRef('');

  const dayOk = ID.test(pid) && /^\d{4}-\d\d-\d\d$/.test(date);
  const refreshOverview = useCallback(() => api<Overview>('/api/pilot/overview').then(setOverview).catch(() => {}), []);
  useEffect(() => void refreshOverview(), [refreshOverview]);

  const loadViewing = useCallback(async (p: string, d: string, i: number) => {
    const r = await api<{ viewing: Viewing | null }>(`/api/pilot/viewing?${qs({ pid: p, date: d, n: i + 1 })}`).catch(() => ({ viewing: null }));
    setViewings((v) => { const out = [...v]; out[i] = r.viewing; return out; });
    return r.viewing;
  }, []);

  // load what is already saved for this participant and day
  useEffect(() => {
    if (!dayOk) return;
    const key = `${pid}/${date}`;
    const t = setTimeout(async () => {
      try {
        const d = await api<{ form: Record<string, unknown> | null; files: Record<Kind, ServerFile[]>; status: Status | null; profile: { summary?: string } | null }>(
          `/api/pilot/day?${qs({ pid, date })}`);
        setServer({ ...noFiles(), ...d.files });
        setStatus(d.status);
        if (loaded.current !== key) {
          loaded.current = key;
          setProfile(d.profile?.summary ?? '');
          const f = d.form as { films?: Film[]; recordings?: Record<string, RecOpts> } | null;
          const n = Math.max(f?.films?.length ?? 0, ...[1, 2, 3, 4].map((k) => (d.files[`viewing${k}` as Kind]?.length ? k : 0)), 1);
          setFilms(Array.from({ length: n }, (_, k) => ({ ...emptyFilm(), ...(f?.films?.[k] ?? {}) })));
          setRecOpts(f?.recordings ?? {});
          setPending(noPending());
          setViewings([]);
          for (let k = 0; k < n; k++) if (d.files[vkind(k)]?.length) void loadViewing(pid, date, k);
        }
      } catch (e) {
        setError(String((e as Error).message));
      }
    }, 300);
    return () => clearTimeout(t);
  }, [pid, date, dayOk, loadViewing]);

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
  const setOpt = (k: string, patch: RecOpts) => setRecOpts((o) => ({ ...o, [k]: { ...o[k], ...patch } }));
  const addFiles = (kind: MediaKind, list: FileList | null) => {
    if (!list) return;
    const add = [...list].map((file) => ({ file, received: 0 }));
    setPending((p) => ({ ...p, [kind]: [...p[kind].filter((x) => !add.some((a) => a.file.name === x.file.name)), ...add] }));
  };
  const dropPending = (kind: MediaKind, name: string) => setPending((p) => ({ ...p, [kind]: p[kind].filter((x) => x.file.name !== name) }));
  const removeServer = async (kind: Kind, name: string) => {
    if (!confirm(`Remove ${name} from this day? The uploaded file is deleted.`)) return;
    await api(`/api/pilot/file?${qs({ pid, date, kind, name })}`, { method: 'DELETE' }).catch((e) => setError(e.message));
    setServer((s) => ({ ...s, [kind]: s[kind].filter((f) => f.name !== name) }));
  };

  async function upload(p: string, d: string, kind: Kind, file: File, progress: (n: number) => void) {
    const base = { pid: p, date: d, kind, name: file.name, size: file.size };
    let { received } = await api<{ received: number }>(`/api/pilot/upload?${qs(base)}`);
    progress(received);
    let failures = 0;
    while (received < file.size) {
      const chunk = file.slice(received, Math.min(received + CHUNK, file.size));
      try {
        ({ received } = await api<{ received: number }>(`/api/pilot/upload?${qs({ ...base, offset: received })}`, { method: 'POST', body: chunk }));
        failures = 0;
      } catch (e) {
        if (++failures >= 4) throw new Error(`${file.name}: ${(e as Error).message}`);
        await new Promise((r) => setTimeout(r, 1500 * failures));
        ({ received } = await api<{ received: number }>(`/api/pilot/upload?${qs(base)}`)); // continue from what arrived
      }
      progress(received);
    }
  }

  /** A viewing export is read here for the participant and day, then uploaded right away and summarised by the server. */
  async function chooseViewing(i: number, file: File | undefined) {
    if (!file) return;
    setError('');
    const peek = await peekViewing(file);
    let p = pid;
    let d = date;
    const nothingYet = !films.some((_, k) => k !== i && server[vkind(k)].length) && !server.zoom.length && !server.webcam.length;
    if (!p && peek.pid && ID.test(peek.pid)) p = peek.pid;
    if (peek.date && peek.date !== d && nothingYet) d = peek.date;
    if (!ID.test(p)) return setError('Enter the participant ID first (the export does not name one).');
    if (p !== pid || d !== date) {
      loaded.current = `${p}/${d}`; // keep what is typed on the page
      setPid(p);
      setDate(d);
    }
    try {
      setViewingUp((u) => ({ ...u, [i]: { file, received: 0 } }));
      await upload(p, d, vkind(i), file, (n) => setViewingUp((u) => ({ ...u, [i]: { file, received: n } })));
      const v = await loadViewing(p, d, i);
      if (v?.title && !films[i].title) setFilm(i, { title: v.title });
      const dd = await api<{ files: Record<Kind, ServerFile[]> }>(`/api/pilot/day?${qs({ pid: p, date: d })}`);
      setServer({ ...noFiles(), ...dd.files });
    } catch (e) {
      setError(`${(e as Error).message}. Choose the file again to resume.`);
    } finally {
      setViewingUp((u) => { const { [i]: _, ...rest } = u; return rest; });
    }
  }

  const problems = (): string | null => {
    if (!ID.test(pid)) return 'Enter the participant ID (letters, digits, - and _).';
    for (const [i] of films.entries()) {
      const v = viewings[i];
      if (!server[vkind(i)].length || !v) return `Film ${i + 1}: upload its viewing export (.zip).`;
      if (v.error) return `Film ${i + 1}: ${v.error}`;
    }
    return null;
  };

  async function submit() {
    const p = problems();
    setError(p ?? '');
    if (p) return;
    const tz = viewings.find((v) => v?.tz_offset_min != null)?.tz_offset_min ?? -new Date(`${date}T12:00:00`).getTimezoneOffset();
    const recordings = Object.fromEntries(Object.entries(recOpts).filter(([, v]) => v.start || v.sound));
    try {
      setBusy('uploading');
      await api('/api/pilot/day', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ form: { participant: pid, date, tz_offset_min: tz, films, recordings }, profile: { summary: profile } }),
      });
      for (const g of MEDIA) {
        for (const x of pending[g.kind]) {
          await upload(pid, date, g.kind, x.file, (n) => setPending((s) => ({ ...s, [g.kind]: s[g.kind].map((y) => (y.file === x.file ? { ...y, received: n } : y)) })));
        }
      }
      setBusy('starting');
      await api('/api/pilot/process', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pid, date }) });
      const d = await api<{ files: Record<Kind, ServerFile[]>; status: Status | null }>(`/api/pilot/day?${qs({ pid, date })}`);
      setServer({ ...noFiles(), ...d.files });
      setPending(noPending());
      setStatus(d.status ?? { state: 'running', steps: [] });
      refreshOverview();
    } catch (e) {
      setError(`${(e as Error).message}. Uploads resume where they stopped: press the button again.`);
    } finally {
      setBusy('');
    }
  }

  const running = status?.state === 'running';
  const anyPending = MEDIA.some((g) => pending[g.kind].length);
  const lastFilmEmpty = films.length > 1 && !server[vkind(films.length - 1)].length && !viewingUp[films.length - 1];

  return (
    <div className="app">
      <div className="topbar">
        <div className="brand">Memory&nbsp;Palace</div>
        <span className="muted">Researcher · study days</span>
      </div>
      <main className="upload-page">
        <h1 className="step-title">Add a study day</h1>
        <p className="lede">One participant, one day, one viewing export per film, and the Zoom recording. Everything uploads to this computer; processing then uses the OpenAI API for speech, frames and events.</p>

        {overview && overview.participants.length > 0 && (
          <section className="upload-section">
            <h2 className="section-label">Days so far</h2>
            <ul className="upload-days">
              {overview.participants.flatMap((p) => p.days.map((d) => (
                <li key={`${p.id}/${d.date}`}>
                  <button type="button" className={`btn small ${p.id === pid && d.date === date ? 'primary' : ''}`} onClick={() => { setPid(p.id); setDate(d.date); }}>
                    {p.id} · {d.date}
                  </button>
                  <span className="muted">{d.films.join(', ') || 'no films yet'}</span>
                  <span className={`state-chip ${d.state ?? 'none'}`}>{d.state === 'done' ? `${d.events} event${d.events === 1 ? '' : 's'}` : d.state ?? 'not processed'}</span>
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
              <input value={pid} onChange={(e) => { setPid(e.target.value.trim()); loaded.current = ''; }} placeholder="filled in from the export" autoComplete="off" spellCheck={false} list="pilot-pids" />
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

        {films.map((f, i) => {
          const v = viewings[i];
          const up = viewingUp[i];
          const file = server[vkind(i)][0];
          return (
            <section className="upload-section" key={i}>
              <h2 className="section-label">Film {i + 1}</h2>
              <div className="upload-group">
                <div className="upload-group-head">
                  <div>
                    <strong>Viewing export</strong>
                    <div className="muted small-text">The .zip saved after this film: watcher log, Film Clock, ratings and the Biosignal Live recording.</div>
                  </div>
                  <label className={`btn small ${file ? '' : 'primary'}`}>
                    {file ? 'Replace' : 'Choose .zip'}
                    <input type="file" accept=".zip,application/zip" hidden disabled={!!up || running}
                      onChange={(e) => { void chooseViewing(i, e.target.files?.[0]); e.target.value = ''; }} />
                  </label>
                </div>
                {up && (
                  <ul className="upload-files"><li>
                    <progress max={up.file.size} value={up.received} />
                    <span className="name">{up.file.name}</span>
                    <span className="muted">{up.received < up.file.size ? `uploading, ${mb(up.received)} of ${mb(up.file.size)}` : 'reading it…'}</span>
                  </li></ul>
                )}
                {!up && file && <ViewingFacts v={v} file={file} pid={pid} date={date} />}
              </div>
              <div className="upload-row">
                <label className="field grow"><span>Title</span><input value={f.title} placeholder={v?.title || 'from the export'} onChange={(e) => setFilm(i, { title: e.target.value })} /></label>
                <label className="field narrow"><span>Year</span><input value={f.year} onChange={(e) => setFilm(i, { year: e.target.value.replace(/\D/g, '').slice(0, 4) })} inputMode="numeric" /></label>
              </div>
              <div className="seg-choice" role="radiogroup" aria-label={`Film ${i + 1} kind`}>
                {([['movienet', 'Copyrighted (masked)'], ['public-domain', 'Public domain']] as const).map(([val, label]) => (
                  <button type="button" key={val} role="radio" aria-checked={f.source === val} className={f.source === val ? 'on' : ''} onClick={() => setFilm(i, { source: val })}>{label}</button>
                ))}
              </div>
              <small className="muted">
                {f.source === 'movienet'
                  ? 'The film is blacked out in a copy of the Zoom recording, and no frames of it go to OpenAI or the app.'
                  : 'Frames of the film are described by OpenAI and shown to the participant as keyframes.'}
              </small>
              <div className="upload-row">
                {f.source === 'movienet' && (
                  <label className="field"><span>MovieNet ID (if any)</span><input value={f.movienet_id} onChange={(e) => setFilm(i, { movienet_id: e.target.value.trim() })} placeholder="tt0000000" /></label>
                )}
              </div>
              <label className="field">
                <span>Notes (optional)</span>
                <textarea rows={2} value={f.notes} onChange={(e) => setFilm(i, { notes: e.target.value })}
                  placeholder={f.source === 'movienet' ? 'A short synopsis helps: the agent cannot see masked films.' : 'Anything that happened during the session.'} />
              </label>
            </section>
          );
        })}
        <div className="film-buttons">
          {films.length < MAX_FILMS && <button type="button" className="btn small" onClick={() => setFilms((fs) => [...fs, emptyFilm()])}>+ Add another film</button>}
          {lastFilmEmpty && <button type="button" className="btn ghost small" onClick={() => setFilms((fs) => fs.slice(0, -1))}>Remove film {films.length}</button>}
        </div>

        <section className="upload-section">
          <h2 className="section-label">Recordings</h2>
          {MEDIA.map((g) => (
            <div className="upload-group" key={g.kind}>
              <div className="upload-group-head">
                <div>
                  <strong>{g.label}</strong>
                  <div className="muted small-text">{g.hint}</div>
                </div>
                <label className="btn small">
                  Choose files
                  <input type="file" multiple accept="video/*,audio/*,.mkv,.m4a" hidden onChange={(e) => { addFiles(g.kind, e.target.files); e.target.value = ''; }} />
                </label>
              </div>
              <ul className="upload-files">
                {server[g.kind].filter((s) => !pending[g.kind].some((p) => p.file.name === s.name)).map((s) => (
                  <li key={`s-${s.name}`}>
                    <span className={s.complete ? 'ok' : 'partial'}>{s.complete ? '✓' : '…'}</span>
                    <span className="name">{s.name}</span>
                    <span className="muted">{mb(s.size)}{s.complete ? '' : ' (incomplete: choose it again to resume)'}</span>
                    <RecOptions k={`${g.kind}/${s.name}`} opts={recOpts} setOpt={setOpt} dflt={g.sound} />
                    <button type="button" className="btn ghost small" disabled={running || !!busy} onClick={() => removeServer(g.kind, s.name)}>Remove</button>
                  </li>
                ))}
                {pending[g.kind].map((p) => (
                  <li key={`p-${p.file.name}`}>
                    <progress max={p.file.size} value={p.received} />
                    <span className="name">{p.file.name}</span>
                    <span className="muted">{p.received ? `${mb(p.received)} of ` : ''}{mb(p.file.size)}</span>
                    <RecOptions k={`${g.kind}/${p.file.name}`} opts={recOpts} setOpt={setOpt} dflt={g.sound} />
                    <button type="button" className="btn ghost small" disabled={!!busy} onClick={() => dropPending(g.kind, p.file.name)}>Remove</button>
                  </li>
                ))}
              </ul>
            </div>
          ))}
          <p className="note">Enter a recording's start only if processing reports that the sync flash was not found and the time it fell back on is wrong.</p>
        </section>

        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="step-actions">
          <button type="button" className="btn primary" disabled={!dayOk || !!busy || running || Object.keys(viewingUp).length > 0} onClick={submit}>
            {busy === 'uploading' ? 'Uploading…' : busy === 'starting' ? 'Starting…' : running ? 'Processing…'
              : anyPending ? 'Upload and process' : status ? 'Save and process again' : 'Save and process'}
          </button>
        </div>

        {status && <StatusPanel status={status} pid={pid} />}
      </main>
    </div>
  );
}

const clockAt = (t: number, tz: number) => new Date((t + tz * 60) * 1000).toISOString().slice(11, 19);
const dur = (s: number) => (s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min` : s >= 60 ? `${Math.floor(s / 60)} min ${Math.round(s % 60)} s` : `${Math.round(s)} s`);

/** What the server read from an uploaded viewing export. */
function ViewingFacts({ v, file, pid, date }: { v: Viewing | null; file: ServerFile; pid: string; date: string }) {
  if (!v) return <ul className="upload-files"><li><span className="ok">✓</span><span className="name">{file.name}</span><span className="muted">{mb(file.size)}, reading it…</span></li></ul>;
  if (v.error) return <p className="form-error">{file.name}: {v.error}</p>;
  const tz = v.tz_offset_min ?? 0;
  const watchedOn = v.start != null ? new Date((v.start + tz * 60) * 1000).toISOString().slice(0, 10) : null;
  const hrMin = Math.round((v.hr_rows ?? 0) / 60);
  return (
    <div className="viewing-facts">
      <div className="viewing-title"><span className="ok">✓</span> <strong>{v.title || 'Untitled'}</strong>{v.host && <span className="muted"> · {v.host}</span>}<span className="muted"> · {file.name}, {mb(file.size)}</span></div>
      <dl>
        <dt>Watched</dt>
        <dd>
          {v.start != null && v.end != null ? `${clockAt(v.start, tz)} to ${clockAt(v.end, tz)} (${dur(v.end - v.start)})` : 'no play and stop times'}
          {v.tz_offset_min != null && <span className="muted"> UTC{tz >= 0 ? '+' : '−'}{Math.abs(tz / 60)}</span>}
          {`, ${dur(v.played_s ?? 0)} playing; ${v.pauses ?? 0} pause${v.pauses === 1 ? '' : 's'}, ${v.seeks ?? 0} skip${v.seeks === 1 ? '' : 's'}`}
          {v.duration_s ? <span className="muted"> · film {dur(v.duration_s)} long</span> : null}
        </dd>
        <dt>Ratings</dt>
        <dd>{v.ratings ?? 0} on a 1 to {v.label_scale ?? 7} scale, {v.marks ?? 0} of them moments the participant marked</dd>
        <dt>Heart rate</dt>
        <dd>{v.recordings ? `${hrMin} min from Biosignal Live; ${v.flashes ?? 0} sync flash${v.flashes === 1 ? '' : 'es'} to find in the Zoom recording` : 'none in the export'}</dd>
      </dl>
      {(() => {
        const notes = [...(v.problems ?? [])];
        if (v.pid && v.pid.toLowerCase() !== pid.toLowerCase()) notes.push(`The export is for participant ${v.pid}, not ${pid}.`);
        if (watchedOn && watchedOn !== date) notes.push(`It was watched on ${watchedOn}, not on this study day.`);
        if (v.recordings && hrMin < 30) notes.push(`Only ${hrMin} min of heart rate in this export: the participant needs 30 min on the day to reflect on it.`);
        return notes.length ? <ul className="status-warnings">{notes.map((n) => <li key={n}>{n}</li>)}</ul> : null;
      })()}
    </div>
  );
}

function RecOptions({ k, opts, setOpt, dflt }: { k: string; opts: Record<string, RecOpts>; setOpt: (k: string, p: RecOpts) => void; dflt: Sound }) {
  return (
    <>
      <label className="start-input" title="What this file's sound holds">
        <span className="muted">sound</span>
        <select value={opts[k]?.sound ?? dflt} onChange={(e) => setOpt(k, { sound: e.target.value as Sound })}>
          {SOUNDS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
        </select>
      </label>
      <label className="start-input" title="When this recording started, only if processing cannot find it">
        <span className="muted">started</span>
        <input type="time" step={1} value={opts[k]?.start ?? ''} onChange={(e) => setOpt(k, { start: e.target.value })} />
      </label>
    </>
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
          {status.result.events} event{status.result.events === 1 ? '' : 's'}, processed in {status.result.seconds < 90 ? `${status.result.seconds} s` : `${Math.round(status.result.seconds / 60)} min`}.{' '}
          {status.result.has_hr ? '' : 'No heart rate, so the participant cannot reflect on this day yet. '}
          <a href={`?${new URLSearchParams({ pid, ds: 'pilot' })}`} target="_blank" rel="noreferrer">Open as the participant →</a>
        </p>
      )}
    </section>
  );
}
