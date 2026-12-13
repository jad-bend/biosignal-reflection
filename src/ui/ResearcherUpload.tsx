/**
 * Researcher page (?view=researcher): add one participant's study day. For each film the researcher uploads its
 * viewing export (the .zip saved after the session, or its files one by one: watcher log, Film Clock, ratings and the
 * Biosignal Live recording), which fills in the participant, the day and the film; then the Zoom recording, which is
 * checked right away (pilot/zoom.py: where its timestamp and the participant's thumbnail are, and when it started),
 * and, if there is one, a webcam recording. A group call (several people watching together in one Zoom call) is marked
 * on its recording with how many people and the participant's name in Zoom, and its transcript is uploaded too; one
 * recording or transcript of the call can be used from another participant's upload instead of uploading it again. Each film also gets what processing knows about the film itself: a
 * public-domain film's own video, or a copyrighted film's MovieNet data (its synopsis, cast and subtitles; uploaded, or
 * found by its IMDb ID in the local MovieNet copy). The server processes the day (memory-palace/tools/process_pilot_day.py) into
 * the pilot dataset, where the participant's reflection picks its moments. Not for participants: it lists every
 * participant's days. Server side: server/pilot.ts.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

type MediaKind = 'zoom' | 'webcam' | 'transcript';
type N = 1 | 2 | 3 | 4;
type Kind = MediaKind | `viewing${N}` | `film${N}` | `movienet${N}`;
type Source = 'public-domain' | 'movienet';
type Sound = 'mixed' | 'participant' | 'film';
/** offset_s: film file / MovieNet time = position in the film watched + offset (a different cut or an intro) */
interface Film { title: string; year: string; source: Source; movienet_id: string; offset_s: string; notes: string }
interface ServerFile { name: string; size: number; complete: boolean }
interface Step { id: string; label: string; state: 'pending' | 'running' | 'done' | 'skipped' | 'failed'; detail: string }
interface Status {
  state: 'running' | 'done' | 'failed' | 'stopped';
  steps: Step[];
  warnings?: string[];
  error?: string | null;
  result?: { events: number; has_hr: boolean; seconds: number; only?: string } | null;
  usage?: { input_tokens: number; output_tokens: number; audio_s: number };
  /** 'body': a heart-rate-only run */
  mode?: string;
  /** queued behind another upload in a heart-rate-only run over all of a participant's uploads */
  waiting?: boolean;
}
/** pilot/viewing.py summary() */
interface Viewing {
  file: string;
  error?: string;
  viewing_id?: string; pid?: string; title?: string; host?: string; duration_s?: number; label_scale?: number;
  start?: number; end?: number; tz_offset_min?: number | null; problems?: string[];
  played_s?: number; pauses?: number; seeks?: number; ratings?: number; marks?: number; hr_rows?: number; recordings?: number; flashes?: number;
}
/** pilot/zoom.py check() */
interface Zoom {
  error?: string;
  file?: string; size?: [number, number] | null; duration_s?: number; audio?: boolean; tz_offset_min?: number;
  tile?: number[] | null; name_box?: number[] | null; stamp?: number[] | null; layout_source?: string;
  reads?: unknown[]; start?: number | null; start_note?: string; problems?: string[];
}
/** pilot/movienet.py summary() */
interface Movienet {
  error?: string;
  found?: boolean; source?: string; imdb_id?: string | null; title?: string | null; year?: number | null; runtime_min?: number | null;
  genres?: string[]; cast?: number; characters?: string[]; story?: number; story_minutes?: number; subtitles?: number; scenes?: number;
  files?: Record<string, string>; problems?: string[];
}
type ViewMode = 'zip' | 'files';
interface Overview { participants: Array<{ id: string; days: Array<{ date: string; films: string[]; state: Status['state'] | null; events: number | null; waiting?: boolean; processed?: boolean }> }> }
interface Pending { file: File; received: number }
/** group: people in the call (a group call when 2 or more); self_name: the participant's name in Zoom's transcript */
interface RecOpts { start?: string; sound?: Sound; group?: number; self_name?: string }
/** a file of another upload used here too (the same call's recording or transcript) */
interface SharedFile { kind: 'zoom' | 'transcript'; from: string; name: string; size?: number }
/** pilot/transcript.py inspect */
interface Transcript { error?: string; format?: string; lines?: number; speakers?: Array<{ name: string; lines: number }>; self_guess?: string | null; span?: { from: string; to: string; clock: boolean } }

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const CHUNK = 8 * 1024 * 1024;
const MAX_FILMS = 4;
const MEDIA: Array<{ kind: MediaKind; label: string; hint: string; sound: Sound; accept: string; multiple: boolean }> = [
  { kind: 'zoom', label: 'Zoom recording', sound: 'participant', accept: 'video/*,.mkv', multiple: false,
    hint: "The mp4 from Zoom's local recording. Only three parts of it are cut out and used: Zoom's timestamp (to sync it), the participant's thumbnail (their name blacked out) and the sound. It is checked as soon as it uploads. If several people watched together in the call, mark it as a group call and upload the call's transcript below." },
  { kind: 'transcript', label: 'Call transcript (for a group call)', sound: 'participant', accept: '.txt,.vtt,text/plain,text/vtt', multiple: true,
    hint: "Zoom's transcript of the call: the saved .txt (\"[Name] 12:05:02\" blocks) or the cloud recording's .vtt. It tells the participant's words from the others', and when Zoom's thumbnail shows them; the call's sound is then not sent to speech-to-text." },
  { kind: 'webcam', label: 'Webcam recording (optional)', sound: 'participant', accept: 'video/*,audio/*,.mkv,.m4a', multiple: true,
    hint: "The participant's face and voice, if recorded separately: it replaces Zoom's small thumbnail for face descriptions." },
];
/** The files of a viewing export that processing uses, when they come one by one: [name, what for, needed]. */
const VIEW_FILES: Array<[string, string, boolean]> = [
  ['watcher_log.json', 'when the film played, paused and skipped; the ratings', true],
  ['hr.csv', "Biosignal Live's heart rate", true],
  ['film_clock.jsonl', "the film's title and site", false],
  ['accel.csv', 'movement', false],
  ['wrist.csv', 'on or off the wrist', false],
  ['events.csv', 'the time zone and sync flashes', false],
  ['session.json', 'the time zone', false],
  ['ratings.csv', 'ratings asked in Biosignal Live', false],
];
/** MovieNet's files for one film, named here by what they hold (MovieNet names several of them after the IMDb ID). */
const MOVIENET_FILES: Array<[string, string, boolean]> = [
  ['meta.json', 'title, cast and the characters they play', true],
  ['annotation.json', 'the synopsis, scene by scene, with who is in it', true],
  ['subtitle.srt', 'the dialogue, timed', false],
  ['video_info.json', 'frame rate, for the scene tags', false],
];
const SOUNDS: Array<[Sound, string]> = [['participant', "participant's voice"], ['mixed', 'film and voice'], ['film', 'film only']];
const emptyFilm = (): Film => ({ title: '', year: '', source: 'movienet', movienet_id: '', offset_s: '', notes: '' });
const today = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
const mb = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
const qs = (o: Record<string, string | number>) => new URLSearchParams(Object.entries(o).map(([k, v]) => [k, String(v)])).toString();
const vkind = (i: number) => `viewing${i + 1}` as Kind;
const fkind = (i: number) => `film${i + 1}` as Kind;
const mkind = (i: number) => `movienet${i + 1}` as Kind;
const noFiles = (): Record<Kind, ServerFile[]> => Object.fromEntries(
  ['zoom', 'webcam', 'transcript', ...[1, 2, 3, 4].flatMap((n) => [`viewing${n}`, `film${n}`, `movienet${n}`])].map((k) => [k, []])) as unknown as Record<Kind, ServerFile[]>;
const IMDB = /^tt\d{6,10}$/;

/** The name a MovieNet file is uploaded under, from what it holds (as pilot/movienet.py classify() reads it). */
async function movienetName(file: File): Promise<string> {
  if (/\.srt$/i.test(file.name)) return 'subtitle.srt';
  if (!/\.json$/i.test(file.name) || file.size > 50e6) return file.name;
  try {
    const d = JSON.parse((await file.text()).replace(/^\uFEFF/, '')) as Record<string, unknown>;
    if (['story', 'scene', 'cinematic_style'].some((k) => k in d)) return 'annotation.json';
    if ('title' in d && ['cast', 'genres', 'overview', 'director'].some((k) => k in d)) return 'meta.json';
    if ('fps' in d || Object.values(d).slice(0, 50).some((v) => !!v && typeof v === 'object' && 'fps' in v)) return 'video_info.json';
  } catch {
    /* not JSON: keep its name */
  }
  return file.name;
}
const isZip = (n: string) => /\.zip$/i.test(n);
const isVideo = (n: string) => /\.(mp4|mov|m4v|mkv|webm|avi)$/i.test(n);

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

/** The participant and local day of a viewing export, from its watcher log and a CSV with local times
 * (aligned/film_events.csv or Biosignal Live's events.csv: the local time is the second column). */
function peekFrom(logText: string | null, csv: string | null): { pid?: string; date?: string } {
  try {
    const log = JSON.parse(logText ?? '{}') as { pid?: string; events?: Array<{ wall_ms: number }> };
    const local = csv?.split(/\r?\n/)[1]?.split(',')[1]; // "2026-12-10 22:27:46.223"
    const date = local?.slice(0, 10) ?? (log.events?.[0] ? new Date(log.events[0].wall_ms - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10) : undefined);
    return { pid: log.pid, date: date && /^\d{4}-\d\d-\d\d$/.test(date) ? date : undefined };
  } catch {
    return {};
  }
}
const peekZip = async (file: File) => peekFrom(await zipText(file, (n) => n.endsWith('watcher_log.json')),
  (await zipText(file, (n) => n.endsWith('aligned/film_events.csv'))) ?? (await zipText(file, (n) => /biosignal-live\/[^/]+\/events\.csv$/.test(n))));
const peekFiles = async (files: File[]) => peekFrom((await files.find((x) => x.name === 'watcher_log.json')?.text()) ?? null,
  (await files.find((x) => x.name === 'events.csv')?.text()) ?? null);

export function ResearcherUpload() {
  const q = new URLSearchParams(location.search);
  const [pid, setPid] = useState(q.get('pid') ?? '');
  const [date, setDate] = useState(q.get('date') ?? today());
  const [profile, setProfile] = useState('');
  const [baseline, setBaseline] = useState<{ imported_at?: string } | null>(null);
  const [films, setFilms] = useState<Film[]>([emptyFilm()]);
  const [recOpts, setRecOpts] = useState<Record<string, RecOpts>>({});
  const [server, setServer] = useState<Record<Kind, ServerFile[]>>(noFiles());
  const [viewings, setViewings] = useState<Array<Viewing | null>>([]);
  const [viewingUp, setViewingUp] = useState<Record<number, Pending>>({});
  const [viewMode, setViewMode] = useState<Record<number, ViewMode>>({});
  const [mediaUp, setMediaUp] = useState<Partial<Record<MediaKind, Pending>>>({});
  const [zooms, setZooms] = useState<Record<string, Zoom | 'checking'>>({});
  const [shared, setShared] = useState<SharedFile[]>([]);
  const [sharable, setSharable] = useState<SharedFile[]>([]);
  const [transcripts, setTranscripts] = useState<Record<string, Transcript | 'checking'>>({});
  const [filmUp, setFilmUp] = useState<Record<string, Pending>>({}); // by kind (film1, movienet2, ...)
  const [movienets, setMovienets] = useState<Record<number, Movienet | 'checking'>>({});
  const [status, setStatus] = useState<Status | null>(null);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [busy, setBusy] = useState<'' | 'uploading' | 'starting'>('');
  const [error, setError] = useState('');
  const loaded = useRef('');

  const dayOk = ID.test(pid) && /^\d{4}-\d\d-\d\d$/.test(date);
  const refreshOverview = useCallback(() => api<Overview>('/api/pilot/overview').then(setOverview).catch(() => {}), []);
  useEffect(() => void refreshOverview(), [refreshOverview]);
  // while any upload is processing (e.g. heart rate redone for all of a participant's films), keep the list current
  const anyRunning = !!overview?.participants.some((p) => p.days.some((d) => d.state === 'running'));
  useEffect(() => {
    if (!anyRunning) return;
    const t = setInterval(refreshOverview, 3000);
    return () => clearInterval(t);
  }, [anyRunning, refreshOverview]);

  const tzNow = useCallback((vs: Array<Viewing | null>, d: string) =>
    vs.find((v) => v?.tz_offset_min != null)?.tz_offset_min ?? -new Date(`${d}T12:00:00`).getTimezoneOffset(), []);

  /** pilot/zoom.py's check of an uploaded Zoom recording (about 10 s the first time; the server keeps it). */
  const checkZoom = useCallback(async (p: string, d: string, name: string, tz: number, from?: string) => {
    setZooms((z) => ({ ...z, [name]: 'checking' }));
    const r = await api<{ zoom: Zoom }>(`/api/pilot/zoom?${qs({ pid: p, date: d, name, tz, ...(from ? { from } : {}) })}`).catch((e) => ({ zoom: { error: (e as Error).message } }));
    setZooms((z) => ({ ...z, [name]: r.zoom }));
  }, []);

  /** Who speaks in a call's transcript, and which of them is likely the participant. */
  const checkTranscript = useCallback(async (p: string, d: string, name: string, from?: string) => {
    setTranscripts((t) => ({ ...t, [name]: 'checking' }));
    const r = await api<{ transcript: Transcript }>(`/api/pilot/transcript?${qs({ pid: p, date: d, name, ...(from ? { from } : {}) })}`)
      .catch((e) => ({ transcript: { error: (e as Error).message } as Transcript }));
    setTranscripts((t) => ({ ...t, [name]: r.transcript }));
  }, []);

  /** What film i's MovieNet data holds: the files uploaded for it, or else the local MovieNet copy's files for its ID. */
  const checkMovienet = useCallback(async (p: string, d: string, i: number, id: string) => {
    setMovienets((m) => ({ ...m, [i]: 'checking' }));
    const r = await api<{ movienet: Movienet }>(`/api/pilot/movienet?${qs({ pid: p, date: d, n: i + 1, id: IMDB.test(id) ? id : '' })}`)
      .catch((e) => ({ movienet: { error: (e as Error).message } as Movienet }));
    setMovienets((m) => ({ ...m, [i]: r.movienet }));
    return r.movienet;
  }, []);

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
        const d = await api<{ form: Record<string, unknown> | null; files: Record<Kind, ServerFile[]>; status: Status | null; profile: { summary?: string; baseline?: { imported_at?: string } } | null }>(
          `/api/pilot/day?${qs({ pid, date })}`);
        setServer({ ...noFiles(), ...d.files });
        setStatus(d.status);
        if (loaded.current !== key) {
          loaded.current = key;
          setProfile(d.profile?.summary ?? '');
          setBaseline(d.profile?.baseline ?? null);
          const f = d.form as { films?: Film[]; recordings?: Record<string, RecOpts>; shared?: SharedFile[] } | null;
          const n = Math.max(f?.films?.length ?? 0, ...[1, 2, 3, 4].map((k) => (d.files[`viewing${k}` as Kind]?.length ? k : 0)), 1);
          setFilms(Array.from({ length: n }, (_, k) => ({ ...emptyFilm(), ...(f?.films?.[k] ?? {}) })));
          setRecOpts(f?.recordings ?? {});
          setShared(f?.shared ?? []);
          setTranscripts({});
          void api<{ shared: SharedFile[] }>(`/api/pilot/shared?${qs({ pid, date })}`).then((r) => setSharable(r.shared)).catch(() => setSharable([]));
          for (const t of d.files.transcript ?? []) if (t.complete) void checkTranscript(pid, date, t.name);
          for (const s of f?.shared ?? []) if (s.kind === 'transcript') void checkTranscript(pid, date, s.name, s.from);
          setViewings([]);
          setZooms({});
          setMovienets({});
          for (let k = 0; k < n; k++) {
            const film = f?.films?.[k];
            if ((film?.source ?? 'movienet') === 'movienet' && (d.files[mkind(k)]?.length || IMDB.test(film?.movienet_id ?? ''))) {
              void checkMovienet(pid, date, k, film?.movienet_id ?? '');
            }
          }
          setViewMode(Object.fromEntries(Array.from({ length: n }, (_, k) => [k, (d.files[vkind(k)] ?? []).some((x) => !isZip(x.name)) ? 'files' : 'zip'])));
          const vs = await Promise.all(Array.from({ length: n }, (_, k) => (d.files[vkind(k)]?.length ? loadViewing(pid, date, k) : Promise.resolve(null))));
          for (const z of d.files.zoom ?? []) if (z.complete && isVideo(z.name)) void checkZoom(pid, date, z.name, tzNow(vs, date));
          for (const s of f?.shared ?? []) if (s.kind === 'zoom' && isVideo(s.name)) void checkZoom(pid, date, s.name, tzNow(vs, date), s.from);
        }
      } catch (e) {
        setError(String((e as Error).message));
      }
    }, 300);
    return () => clearTimeout(t);
  }, [pid, date, dayOk, loadViewing, checkZoom, checkMovienet, checkTranscript, tzNow]);

  // follow processing
  useEffect(() => {
    if (status?.state !== 'running' || !dayOk) return;
    const t = setInterval(async () => {
      const d = await api<{ status: Status | null }>(`/api/pilot/day?${qs({ pid, date })}`).catch(() => null);
      if (d) setStatus(d.status);
      if (d?.status?.state !== 'running' || d?.status?.waiting !== status?.waiting) refreshOverview();
    }, 2000);
    return () => clearInterval(t);
  }, [status?.state, status?.waiting, pid, date, dayOk, refreshOverview]);

  const setFilm = (i: number, patch: Partial<Film>) => setFilms((fs) => fs.map((f, k) => (k === i ? { ...f, ...patch } : f)));
  const setOpt = (k: string, patch: RecOpts) => setRecOpts((o) => ({ ...o, [k]: { ...o[k], ...patch } }));
  const refreshFiles = async (p: string, d: string) => {
    const dd = await api<{ files: Record<Kind, ServerFile[]> }>(`/api/pilot/day?${qs({ pid: p, date: d })}`);
    setServer({ ...noFiles(), ...dd.files });
  };
  const removeServer = async (kind: Kind, name: string) => {
    if (!confirm(`Remove ${name} from this day? The uploaded file is deleted.`)) return;
    await api(`/api/pilot/file?${qs({ pid, date, kind, name })}`, { method: 'DELETE' }).catch((e) => setError(e.message));
    setServer((s) => ({ ...s, [kind]: s[kind].filter((f) => f.name !== name) }));
    setZooms((z) => { const { [name]: _, ...rest } = z; return rest; });
  };

  async function upload(p: string, d: string, kind: Kind, file: File, progress: (n: number) => void, name = file.name) {
    const base = { pid: p, date: d, kind, name, size: file.size };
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

  /** The participant and day a new viewing export belongs to: what the page says, else what the export says. */
  function adoptDay(i: number, peek: { pid?: string; date?: string }): { p: string; d: string } | null {
    let p = pid;
    let d = date;
    const nothingYet = !films.some((_, k) => k !== i && server[vkind(k)].length) && !server.zoom.length && !server.webcam.length;
    if (!p && peek.pid && ID.test(peek.pid)) p = peek.pid;
    if (peek.date && peek.date !== d && nothingYet) d = peek.date;
    if (!ID.test(p)) {
      setError('Enter the participant ID first (the export does not name one).');
      return null;
    }
    if (p !== pid || d !== date) {
      loaded.current = `${p}/${d}`; // keep what is typed on the page
      setPid(p);
      setDate(d);
    }
    return { p, d };
  }

  /** A viewing export (one .zip, or its files one by one) is read here for the participant and day, then uploaded
   * right away and summarised by the server. */
  async function chooseViewing(i: number, list: File[]) {
    setError('');
    const zip = list.find((x) => isZip(x.name));
    const files = zip ? [zip] : list.filter((x) => VIEW_FILES.some(([n]) => n === x.name));
    const ignored = zip ? [] : list.filter((x) => !files.includes(x)).map((x) => x.name);
    if (!files.length) return setError(`Film ${i + 1}: none of these files are used (${ignored.join(', ')}).`);
    const at = adoptDay(i, zip ? await peekZip(zip) : await peekFiles(files));
    if (!at) return;
    try {
      for (const file of files) {
        setViewingUp((u) => ({ ...u, [i]: { file, received: 0 } }));
        await upload(at.p, at.d, vkind(i), file, (n) => setViewingUp((u) => ({ ...u, [i]: { file, received: n } })));
      }
      const v = await loadViewing(at.p, at.d, i);
      if (v?.title && !films[i].title) setFilm(i, { title: v.title });
      await refreshFiles(at.p, at.d);
      if (ignored.length) setError(`Not used, so not uploaded: ${ignored.join(', ')}.`);
    } catch (e) {
      setError(`${(e as Error).message}. Choose the file again to resume.`);
    } finally {
      setViewingUp((u) => { const { [i]: _, ...rest } = u; return rest; });
    }
  }

  /** A recording uploads as soon as it is chosen; a Zoom video is then checked. */
  async function chooseMedia(kind: MediaKind, list: File[]) {
    if (!list.length) return;
    setError('');
    if (!dayOk) return setError('Upload the viewing export first (or enter the participant and day).');
    try {
      for (const file of list) {
        setMediaUp((u) => ({ ...u, [kind]: { file, received: 0 } }));
        await upload(pid, date, kind, file, (n) => setMediaUp((u) => ({ ...u, [kind]: { file, received: n } })));
        await refreshFiles(pid, date);
        if (kind === 'zoom' && isVideo(file.name)) void checkZoom(pid, date, file.name, tzNow(viewings, date));
        if (kind === 'transcript') void checkTranscript(pid, date, file.name);
      }
    } catch (e) {
      setError(`${(e as Error).message}. Choose the file again to resume.`);
    } finally {
      setMediaUp((u) => ({ ...u, [kind]: undefined }));
    }
  }

  /** A public-domain film's video, or a copyrighted film's MovieNet files (named by what they hold), for film i. */
  async function chooseFilmFiles(i: number, kind: Kind, list: File[]) {
    if (!list.length) return;
    setError('');
    if (!dayOk) return setError('Upload the viewing export first (or enter the participant and day).');
    const movienet = kind === mkind(i);
    const named = await Promise.all(list.map(async (file) => ({ file, name: movienet ? await movienetName(file) : file.name })));
    const unknown = named.filter((x) => movienet && x.name === x.file.name && !isZip(x.name));
    if (unknown.length) setError(`Not MovieNet files, so not uploaded: ${unknown.map((x) => x.file.name).join(', ')}.`);
    try {
      for (const { file, name } of named.filter((x) => !unknown.includes(x))) {
        if (!movienet) for (const old of server[kind]) if (old.name !== name) await api(`/api/pilot/file?${qs({ pid, date, kind, name: old.name })}`, { method: 'DELETE' });
        setFilmUp((u) => ({ ...u, [kind]: { file, received: 0 } }));
        await upload(pid, date, kind, file, (n) => setFilmUp((u) => ({ ...u, [kind]: { file, received: n } })), name);
      }
      await refreshFiles(pid, date);
      if (movienet) {
        const m = await checkMovienet(pid, date, i, films[i].movienet_id);
        if (m.found) {
          setFilm(i, {
            ...(m.imdb_id && !films[i].movienet_id ? { movienet_id: m.imdb_id } : {}),
            ...(m.title && !films[i].title ? { title: m.title } : {}),
            ...(m.year && !films[i].year ? { year: String(m.year) } : {}),
          });
        }
      }
    } catch (e) {
      setError(`${(e as Error).message}. Choose the file again to resume.`);
    } finally {
      setFilmUp((u) => { const { [kind]: _, ...rest } = u; return rest; });
    }
  }

  const problems = (): string | null => {
    if (!ID.test(pid)) return 'Enter the participant ID (letters, digits, - and _).';
    for (const [i] of films.entries()) {
      const v = viewings[i];
      if (!server[vkind(i)].length || !v) return `Film ${i + 1}: upload its viewing export (the .zip, or its files).`;
      if (v.error) return `Film ${i + 1}: ${v.error}`;
      if (films[i].movienet_id && !IMDB.test(films[i].movienet_id)) return `Film ${i + 1}: the MovieNet ID is the film's IMDb ID, like tt0120338.`;
      if (films[i].offset_s && !Number.isFinite(Number(films[i].offset_s))) return `Film ${i + 1}: the time offset is a number of seconds.`;
    }
    return null;
  };

  /** Heart rate only, for this upload or (all) every processed upload of the participant: keeps the moments, speech and frames. */
  async function redoHeartRate(all: boolean, who = pid) {
    setError('');
    try {
      setBusy('starting');
      await api('/api/pilot/process', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(all ? { pid: who, only: 'body', all: true } : { pid, date, only: 'body' }) });
      if (who === pid && dayOk) {
        const d = await api<{ status: Status | null }>(`/api/pilot/day?${qs({ pid, date })}`);
        setStatus(d.status ?? { state: 'running', steps: [] });
      }
      refreshOverview();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy('');
    }
  }

  async function submit() {
    const p = problems();
    setError(p ?? '');
    if (p) return;
    const tz = tzNow(viewings, date);
    const recordings = Object.fromEntries(Object.entries(recOpts).filter(([, v]) => v.start || v.sound || v.group || v.self_name));
    try {
      setBusy('uploading');
      await api('/api/pilot/day', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          form: { participant: pid, date, tz_offset_min: tz, films: films.map((f) => ({ ...f, offset_s: f.offset_s ? Number(f.offset_s) : 0 })), recordings,
            shared: shared.map(({ kind, from, name }) => ({ kind, from, name })) },
          profile: { summary: profile },
        }),
      });
      setBusy('starting');
      await api('/api/pilot/process', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pid, date }) });
      const d = await api<{ files: Record<Kind, ServerFile[]>; status: Status | null }>(`/api/pilot/day?${qs({ pid, date })}`);
      setServer({ ...noFiles(), ...d.files });
      setStatus(d.status ?? { state: 'running', steps: [] });
      refreshOverview();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy('');
    }
  }

  const running = status?.state === 'running';
  const processedHere = !!overview?.participants.find((p) => p.id === pid)?.days.find((d) => d.date === date)?.processed;
  // the speakers in the call's transcripts, for the participant's name in Zoom
  const speakers = [...new Set(Object.values(transcripts).flatMap((t) => (t !== 'checking' ? t.speakers?.map((s) => s.name) ?? [] : [])))];
  const uploading = Object.keys(viewingUp).length > 0 || Object.keys(filmUp).length > 0 || Object.values(mediaUp).some(Boolean);
  const lastFilmEmpty = films.length > 1 && !server[vkind(films.length - 1)].length && !viewingUp[films.length - 1];

  return (
    <div className="app">
      <div className="topbar">
        <div className="brand">Film&nbsp;Study</div>
        <nav className="topbar-right researcher-nav">
          <span className="muted" aria-current="page">Participants &amp; films</span>
          <a href="?view=profiles">Profiles</a>
          <a href="?view=console">Console</a>
        </nav>
      </div>
      <main className="upload-page">
        <h1 className="step-title">Participants and their films</h1>
        <p className="lede">Choose a participant, then add a film each time they watch one: its viewing export (with the film's own video if it is public domain, or its MovieNet data if not), and the Zoom recording. Everything uploads to this computer. Processing cuts out only what the study uses (Zoom's timestamp, the participant's thumbnail and the sound), then sends the speech, face frames and the viewing to the OpenAI API.</p>

        {overview && overview.participants.length > 0 && (
          <section className="upload-section">
            <h2 className="section-label">Participants</h2>
            <ul className="upload-days">
              {overview.participants.map((p) => (
                <li key={p.id}>
                  <strong>{p.id}</strong>
                  {p.days.length === 0 && <span className="muted">no films yet</span>}
                  {p.days.map((d) => (
                    <button key={d.date} type="button" className={`btn small ${p.id === pid && d.date === date ? 'primary' : ''}`} title={`watched ${d.date}`}
                      onClick={() => { setPid(p.id); setDate(d.date); loaded.current = ''; }}>
                      {d.films.join(', ') || 'film, no title yet'} · {d.waiting ? 'waiting' : d.state === 'done' ? `${d.events} moment${d.events === 1 ? '' : 's'}` : d.state ?? 'not processed'}
                    </button>
                  ))}
                  {p.days.some((d) => d.processed) && (
                    <button type="button" className="btn small ghost" disabled={!!busy || p.days.some((d) => d.state === 'running')}
                      title="Heart rate, movement and the emotion estimates again for every processed film, one after another, with the current rules (whole films, whatever the date). The moments, speech and frames stay as they are; nothing is sent to OpenAI."
                      onClick={() => void redoHeartRate(true, p.id)}>
                      Redo heart rate for all films
                    </button>
                  )}
                  <button type="button" className="btn small" onClick={() => { setPid(p.id); setDate(today()); setFilms([emptyFilm()]); loaded.current = ''; }}>+ Add a film</button>
                </li>
              ))}
            </ul>
            <p className="muted small">New participant? Add them on the <a href="?view=console">console</a> first; they answer the questionnaire in the browser.</p>
          </section>
        )}

        <section className="upload-section">
          <h2 className="section-label">Participant and film</h2>
          <div className="upload-row">
            <label className="field">
              <span>Participant ID</span>
              <input value={pid} onChange={(e) => { setPid(e.target.value.trim()); loaded.current = ''; }} placeholder="filled in from the export" autoComplete="off" spellCheck={false} list="pilot-pids" />
              <datalist id="pilot-pids">{overview?.participants.map((p) => <option key={p.id} value={p.id} />)}</datalist>
            </label>
            <label className="field">
              <span>Watched on</span>
              <input type="date" value={date} onChange={(e) => { setDate(e.target.value); loaded.current = ''; }} />
            </label>
          </div>
          <label className="field">
            <span>About this participant</span>
            <textarea rows={3} value={profile} onChange={(e) => setProfile(e.target.value)}
              placeholder="Personality and anything that helps choose moments, e.g. reserved, tends to downplay strong feelings; dislikes horror." />
            <small className="muted">
              The agent reads this when choosing moments to revisit, with {baseline ? <>the baseline survey (saved {baseline.imported_at?.slice(0, 10)})</> : 'the baseline survey once it is uploaded'}
              {' '}on the <a href="?view=profiles">profiles page</a>. The participant never sees it.
            </small>
          </label>
        </section>

        {films.map((f, i) => {
          const v = viewings[i];
          const up = viewingUp[i];
          const have = server[vkind(i)];
          const mode = viewMode[i] ?? 'zip';
          const zip = have.find((x) => isZip(x.name));
          return (
            <section className="upload-section" key={i}>
              <h2 className="section-label">Film {i + 1}</h2>
              <div className="upload-group">
                <div className="upload-group-head">
                  <div>
                    <strong>Viewing export</strong>
                    <div className="muted small-text">
                      {mode === 'zip'
                        ? 'The .zip the Film Clock extension saved after this film: watcher log, Film Clock, ratings and the Biosignal Live recording.'
                        : 'The files that matter, one by one (choose several at once). Uploading them replaces a .zip.'}
                    </div>
                  </div>
                  <label className={`btn small ${have.length ? '' : 'primary'}`}>
                    {mode === 'zip' ? (zip ? 'Replace' : 'Choose .zip') : 'Choose files'}
                    <input type="file" hidden multiple={mode === 'files'} disabled={!!up || running}
                      accept={mode === 'zip' ? '.zip,application/zip' : '.json,.jsonl,.csv'}
                      onChange={(e) => { void chooseViewing(i, [...(e.target.files ?? [])]); e.target.value = ''; }} />
                  </label>
                </div>
                <div className="seg-choice small" role="radiogroup" aria-label={`Film ${i + 1} export as`}>
                  {([['zip', 'One .zip'], ['files', 'Separate files']] as const).map(([val, label]) => (
                    <button type="button" key={val} role="radio" aria-checked={mode === val} className={mode === val ? 'on' : ''}
                      onClick={() => setViewMode((m) => ({ ...m, [i]: val }))}>{label}</button>
                  ))}
                </div>
                {mode === 'files' && (
                  <ul className="file-checklist">
                    {VIEW_FILES.map(([name, what, needed]) => {
                      const got = have.find((x) => x.name === name);
                      return (
                        <li key={name} className={got ? 'got' : needed ? 'needed' : ''}>
                          <span className="ok">{got ? '✓' : needed ? '•' : '○'}</span>
                          <code>{name}</code>
                          <span className="muted">{what}{!got && (needed ? ' (needed)' : ' (optional)')}</span>
                        </li>
                      );
                    })}
                  </ul>
                )}
                {up && (
                  <ul className="upload-files"><li>
                    <progress max={up.file.size} value={up.received} />
                    <span className="name">{up.file.name}</span>
                    <span className="muted">{up.received < up.file.size ? `uploading, ${mb(up.received)} of ${mb(up.file.size)}` : 'reading it…'}</span>
                  </li></ul>
                )}
                {!up && have.length > 0 && (zip || mode === 'files' || v) && (
                  <ViewingFacts v={v} file={zip ?? { name: 'separate files', size: have.reduce((n, x) => n + x.size, 0), complete: true }} pid={pid} date={date} />
                )}
              </div>
              <div className="upload-row">
                <label className="field grow"><span>Title</span><input value={f.title} placeholder={v?.title || 'from the export'} onChange={(e) => setFilm(i, { title: e.target.value })} /></label>
                <label className="field narrow"><span>Year</span><input value={f.year} onChange={(e) => setFilm(i, { year: e.target.value.replace(/\D/g, '').slice(0, 4) })} inputMode="numeric" /></label>
              </div>
              <div className="seg-choice" role="radiogroup" aria-label={`Film ${i + 1} kind`}>
                {([['movienet', 'Copyrighted'], ['public-domain', 'Public domain']] as const).map(([val, label]) => (
                  <button type="button" key={val} role="radio" aria-checked={f.source === val} className={f.source === val ? 'on' : ''} onClick={() => setFilm(i, { source: val })}>{label}</button>
                ))}
              </div>
              <small className="muted">
                {f.source === 'movienet'
                  ? "Nothing of the shared screen is kept: no frames of the film go to OpenAI or the app. MovieNet's synopsis and subtitles stand in for the picture and the dialogue."
                  : 'Frames of the film are described by OpenAI and shown to the participant as keyframes.'}
              </small>
              <FilmSource i={i} f={f} have={server[f.source === 'movienet' ? mkind(i) : fkind(i)]} up={filmUp[f.source === 'movienet' ? mkind(i) : fkind(i)]}
                m={movienets[i]} disabled={running || !!busy} setFilm={(patch) => setFilm(i, patch)}
                choose={(list) => void chooseFilmFiles(i, f.source === 'movienet' ? mkind(i) : fkind(i), list)}
                remove={(name) => removeServer(f.source === 'movienet' ? mkind(i) : fkind(i), name).then(() => { if (f.source === 'movienet') void checkMovienet(pid, date, i, f.movienet_id); })}
                lookUp={() => void checkMovienet(pid, date, i, f.movienet_id)} />
              <label className="field">
                <span>Notes (optional)</span>
                <textarea rows={2} value={f.notes} onChange={(e) => setFilm(i, { notes: e.target.value })}
                  placeholder={f.source === 'movienet' ? 'Anything that happened during the session. Without MovieNet data, a short synopsis helps.' : 'Anything that happened during the session.'} />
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
          {MEDIA.map((g) => {
            const up = mediaUp[g.kind];
            return (
              <div className="upload-group" key={g.kind}>
                <div className="upload-group-head">
                  <div>
                    <strong>{g.label}</strong>
                    <div className="muted small-text">{g.hint}</div>
                  </div>
                  <label className={`btn small ${g.kind === 'zoom' && !server.zoom.length ? 'primary' : ''}`}>
                    {g.multiple ? 'Choose files' : server[g.kind].length ? 'Add another' : 'Choose file'}
                    <input type="file" multiple={g.multiple} accept={g.accept} hidden disabled={!!up || running}
                      onChange={(e) => { void chooseMedia(g.kind, [...(e.target.files ?? [])]); e.target.value = ''; }} />
                  </label>
                </div>
                <ul className="upload-files">
                  {server[g.kind].filter((x) => x.name !== up?.file.name).map((x) => (
                    <li key={x.name}>
                      <span className={x.complete ? 'ok' : 'partial'}>{x.complete ? '✓' : '…'}</span>
                      <span className="name">{x.name}</span>
                      <span className="muted">{mb(x.size)}{x.complete ? '' : ' (incomplete: choose it again to resume)'}</span>
                      {g.kind !== 'transcript' && <RecOptions k={`${g.kind}/${x.name}`} opts={recOpts} setOpt={setOpt} dflt={g.sound} group={g.kind === 'zoom' && isVideo(x.name)} speakers={speakers} />}
                      <button type="button" className="btn ghost small" disabled={running || !!busy} onClick={() => removeServer(g.kind, x.name)}>Remove</button>
                    </li>
                  ))}
                  {shared.filter((s) => s.kind === g.kind).map((s) => (
                    <li key={`${s.from}/${s.name}`}>
                      <span className="ok">↗</span>
                      <span className="name">{s.name}</span>
                      <span className="muted">from {s.from.replace('/', "'s upload of ")}</span>
                      {g.kind === 'zoom' && <RecOptions k={`zoom/${s.name}`} opts={recOpts} setOpt={setOpt} dflt={g.sound} group={isVideo(s.name)} speakers={speakers} />}
                      <button type="button" className="btn ghost small" disabled={running || !!busy} title="Stop using it here (the file stays in the other upload)"
                        onClick={() => setShared((xs) => xs.filter((y) => y !== s))}>Remove</button>
                    </li>
                  ))}
                  {up && (
                    <li>
                      <progress max={up.file.size} value={up.received} />
                      <span className="name">{up.file.name}</span>
                      <span className="muted">uploading, {mb(up.received)} of {mb(up.file.size)}</span>
                    </li>
                  )}
                </ul>
                {(g.kind === 'zoom' || g.kind === 'transcript') && (() => {
                  const have = new Set([...server[g.kind].map((x) => x.name), ...shared.filter((s) => s.kind === g.kind).map((s) => s.name)]);
                  const options = sharable.filter((s) => s.kind === g.kind && !have.has(s.name));
                  if (!options.length) return null;
                  return (
                    <label className="start-input shared-pick">
                      <span className="muted">or use one already uploaded</span>
                      <select value="" disabled={running || !!busy} onChange={(e) => {
                        const s = options[Number(e.target.value)];
                        if (!s) return;
                        setShared((xs) => [...xs, s]);
                        if (s.kind === 'zoom' && isVideo(s.name)) void checkZoom(pid, date, s.name, tzNow(viewings, date), s.from);
                        if (s.kind === 'transcript') void checkTranscript(pid, date, s.name, s.from);
                      }}>
                        <option value="">choose…</option>
                        {options.map((s, k) => <option key={`${s.from}/${s.name}`} value={k}>{s.name} ({s.from.replace('/', ', ')}{s.size ? `, ${mb(s.size)}` : ''})</option>)}
                      </select>
                    </label>
                  );
                })()}
                {g.kind === 'zoom' && [...server.zoom.filter((x) => x.complete).map((x) => x.name), ...shared.filter((s) => s.kind === 'zoom').map((s) => s.name)]
                  .filter((n) => isVideo(n) && zooms[n]).map((n) => (
                    <ZoomFacts key={n} z={zooms[n]} name={n} pid={pid} date={date} viewings={viewings} group={(recOpts[`zoom/${n}`]?.group ?? 0) >= 2} />
                  ))}
                {g.kind === 'transcript' && Object.entries(transcripts).map(([n, t]) => <TranscriptFacts key={n} name={n} t={t} />)}
              </div>
            );
          })}
          <p className="note">Enter a recording's start only if processing reports that Zoom's timestamp was not found and the time it fell back on is wrong.</p>
        </section>

        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="step-actions">
          <button type="button" className="btn primary" disabled={!dayOk || !!busy || running || uploading} onClick={submit}>
            {busy === 'uploading' ? 'Saving…' : busy === 'starting' ? 'Starting…' : running ? 'Processing…'
              : uploading ? 'Uploading…' : status ? 'Save and process again' : 'Save and process'}
          </button>
          {processedHere && (
            <button type="button" className="btn" disabled={!!busy || running || uploading} onClick={() => void redoHeartRate(false)}
              title="Heart rate, movement and the emotion estimates again with the current rules (whole films, whatever the date). The moments, speech and frames stay as they are; nothing is sent to OpenAI.">
              Redo heart rate only
            </button>
          )}
        </div>
        {processedHere && !running && <p className="muted small">Redo heart rate only keeps this upload's moments, so reflections already saved on them still fit; Save and process again may find different moments.</p>}

        {status && <StatusPanel status={status} pid={pid} />}
      </main>
    </div>
  );
}

/** What processing knows about film i itself: a public-domain film's own video, or a copyrighted film's MovieNet data. */
function FilmSource({ i, f, have, up, m, disabled, setFilm, choose, remove, lookUp }: {
  i: number; f: Film; have: ServerFile[]; up?: Pending; m?: Movienet | 'checking'; disabled: boolean;
  setFilm: (patch: Partial<Film>) => void; choose: (list: File[]) => void; remove: (name: string) => void; lookUp: () => void;
}) {
  const pd = f.source === 'public-domain';
  const files = (
    <ul className="upload-files">
      {have.filter((x) => x.name !== up?.file.name).map((x) => (
        <li key={x.name}>
          <span className={x.complete ? 'ok' : 'partial'}>{x.complete ? '✓' : '…'}</span>
          <span className="name">{x.name}</span>
          <span className="muted">{mb(x.size)}{x.complete ? '' : ' (incomplete: choose it again to resume)'}</span>
          <button type="button" className="btn ghost small" disabled={disabled} onClick={() => remove(x.name)}>Remove</button>
        </li>
      ))}
      {up && (
        <li>
          <progress max={up.file.size} value={up.received} />
          <span className="name">{up.file.name}</span>
          <span className="muted">uploading, {mb(up.received)} of {mb(up.file.size)}</span>
        </li>
      )}
    </ul>
  );
  const offset = (
    <label className="field narrow" title="Film file / MovieNet time = position in the film watched + this">
      <span>Time offset (s)</span>
      <input value={f.offset_s} inputMode="decimal" placeholder="0" onChange={(e) => setFilm({ offset_s: e.target.value.replace(/[^\d.-]/g, '') })} />
    </label>
  );
  if (pd) {
    return (
      <div className="upload-group">
        <div className="upload-group-head">
          <div>
            <strong>Film video</strong>
            <div className="muted small-text">The film's own mp4. Its picture and sound are read at the positions the participant watched. Without it, frames come from the shared screen in the Zoom recording, at lower quality.</div>
          </div>
          <label className={`btn small ${have.length ? '' : 'primary'}`}>
            {have.length ? 'Replace' : 'Choose video'}
            <input type="file" hidden accept="video/*,.mkv" disabled={!!up || disabled} onChange={(e) => { choose([...(e.target.files ?? [])]); e.target.value = ''; }} />
          </label>
        </div>
        {files}
        {have.length > 0 && <div className="upload-row">{offset}<small className="muted">Only if this copy starts at a different point from the one watched (an intro, another cut).</small></div>}
      </div>
    );
  }
  const info = m && m !== 'checking' ? m : null;
  const notes = [...(info?.error ? [info.error] : []), ...(info?.problems ?? [])];
  return (
    <div className="upload-group">
      <div className="upload-group-head">
        <div>
          <strong>MovieNet data</strong>
          <div className="muted small-text">
            The film's files from MovieNet (choose several at once, or a .zip of them). They are named here by what they hold.
            If this computer has a MovieNet copy (MOVIENET_DIR), the ID alone is enough.
          </div>
        </div>
        <label className={`btn small ${have.length ? '' : 'primary'}`}>
          Choose files
          <input type="file" hidden multiple accept=".json,.srt,.zip,application/json,application/zip" disabled={!!up || disabled}
            onChange={(e) => { choose([...(e.target.files ?? [])]); e.target.value = ''; }} />
        </label>
      </div>
      <ul className="file-checklist">
        {MOVIENET_FILES.map(([name, what, needed]) => {
          const got = have.some((x) => x.name === name) || !!info?.files?.[name.split('.')[0]];
          return (
            <li key={name} className={got ? 'got' : needed ? 'needed' : ''}>
              <span className="ok">{got ? '✓' : needed ? '•' : '○'}</span>
              <code>{name}</code>
              <span className="muted">{what}{!got && (needed ? ' (needed)' : ' (optional)')}</span>
            </li>
          );
        })}
      </ul>
      {files}
      <div className="upload-row">
        <label className="field">
          <span>MovieNet ID</span>
          <input value={f.movienet_id} placeholder="tt0000000" spellCheck={false}
            onChange={(e) => setFilm({ movienet_id: e.target.value.trim() })} onBlur={() => { if (!have.length && IMDB.test(f.movienet_id)) lookUp(); }} />
        </label>
        {offset}
      </div>
      {m === 'checking' && <p className="muted small-text">Reading the MovieNet data…</p>}
      {info?.found && (
        <div className="viewing-facts">
          <div className="viewing-title">
            <span className="ok">✓</span> <strong>{info.title || 'Untitled'}</strong>{info.year ? ` (${info.year})` : ''}
            <span className="muted"> · {info.imdb_id}{info.runtime_min ? `, ${info.runtime_min} min` : ''} · {info.source}</span>
          </div>
          <dl>
            <dt>Synopsis</dt>
            <dd>{info.story ? `${info.story} paragraphs covering ${info.story_minutes} min` : <span className="muted">none: the annotation file is missing</span>}</dd>
            <dt>Characters</dt>
            <dd>{info.characters?.length ? `${info.characters.join(', ')}${(info.cast ?? 0) > info.characters.length ? ` and ${(info.cast ?? 0) - info.characters.length} more in the cast` : ''}` : <span className="muted">none: the meta file is missing</span>}</dd>
            <dt>Subtitles</dt>
            <dd>{info.subtitles ? `${info.subtitles} lines` : <span className="muted">none: the dialogue then comes from the Zoom sound only</span>}{info.scenes ? <span className="muted"> · {info.scenes} scene tags</span> : null}</dd>
          </dl>
          {notes.length > 0 && <ul className="status-warnings">{notes.map((n) => <li key={n}>{n}</li>)}</ul>}
        </div>
      )}
      {info && !info.found && notes.length > 0 && <ul className="status-warnings">{notes.map((n) => <li key={n}>{n}</li>)}</ul>}
      {!m && !have.length && <small className="muted">Film {i + 1} without MovieNet data: its events rely on the participant's reactions and your notes.</small>}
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
        if (watchedOn && watchedOn !== date) notes.push(`It was watched on ${watchedOn}, not on the date set above.`);
        if (v.recordings && hrMin < 30) notes.push(`Only ${hrMin} min of heart rate in this export: the participant needs 30 min on the day to reflect on it.`);
        return notes.length ? <ul className="status-warnings">{notes.map((n) => <li key={n}>{n}</li>)}</ul> : null;
      })()}
    </div>
  );
}

/** What pilot/zoom.py found in an uploaded Zoom recording, with the boxes drawn on one frame. */
function ZoomFacts({ z, name, pid, date, viewings, group }: { z: Zoom | 'checking'; name: string; pid: string; date: string; viewings: Array<Viewing | null>; group?: boolean }) {
  if (z === 'checking') return <p className="muted small-text">Checking {name}: finding Zoom's timestamp and the participant's video (about 10 s)…</p>;
  if (z.error) return <p className="form-error">{name}: {z.error}</p>;
  const tz = z.tz_offset_min ?? 0;
  const notes = [...(z.problems ?? [])];
  if (z.start != null && z.duration_s) {
    const end = z.start + z.duration_s;
    const films = viewings.filter((v): v is Viewing => !!v?.start && !!v.end);
    if (films.length && !films.some((v) => z.start! < v.end! && end > v.start!)) {
      notes.push(`It ran ${clockAt(z.start, tz)} to ${clockAt(end, tz)}, which does not overlap any film: check the recording computer's clock and time zone.`);
    }
  }
  const [w, h] = z.tile ? z.tile.slice(2) : [0, 0];
  return (
    <div className="viewing-facts zoom-facts">
      <dl>
        <dt>Started</dt>
        <dd>{z.start != null ? <>{clockAt(z.start, tz)}, {z.duration_s ? dur(z.duration_s) : ''} long <span className="muted">· from Zoom's timestamp ({z.start_note})</span></> : <span className="muted">not found: {z.start_note}</span>}</dd>
        <dt>Participant</dt>
        <dd>{z.tile ? <>{group ? "the active speaker's thumbnail (described only while the participant speaks, from the transcript)" : 'their thumbnail'}, {w}×{h} pixels, name blacked out</>
          : <span className="muted">no thumbnail beside the shared screen</span>}</dd>
        <dt>Sound</dt>
        <dd>{z.audio ? 'cut out as mono speech audio' : <span className="muted">none</span>}{z.layout_source && z.layout_source !== 'found' ? <span className="muted"> · boxes from the {z.layout_source}</span> : null}</dd>
      </dl>
      {notes.length > 0 && <ul className="status-warnings">{notes.map((n) => <li key={n}>{n}</li>)}</ul>}
      {z.size && (
        <figure className="zoom-preview">
          <a href={`/api/pilot/zoom/preview?${qs({ pid, date, name })}`} target="_blank" rel="noreferrer">
            <img src={`/api/pilot/zoom/preview?${qs({ pid, date, name, v: z.start ?? 0 })}`} alt={`One frame of ${name} with the parts that are cut out marked`} />
          </a>
          <figcaption className="muted">Yellow: Zoom's timestamp. Green: the participant's thumbnail. Red: their name, blacked out. Nothing else of the screen is kept.</figcaption>
        </figure>
      )}
    </div>
  );
}

function RecOptions({ k, opts, setOpt, dflt, group, speakers = [] }: {
  k: string; opts: Record<string, RecOpts>; setOpt: (k: string, p: RecOpts) => void; dflt: Sound; group?: boolean; speakers?: string[];
}) {
  const n = opts[k]?.group ?? 0;
  return (
    <>
      {group && (
        <span className="group-call">
          <label className="start-input" title="Several people watched the film together in this Zoom call">
            <input type="checkbox" checked={n >= 2} onChange={(e) => setOpt(k, { group: e.target.checked ? 3 : 0 })} />
            <span className="muted">group call</span>
          </label>
          {n >= 2 && (
            <>
              <label className="start-input" title="How many people were in the call, the participant included">
                <span className="muted">people</span>
                <input type="number" min={2} max={30} value={n} style={{ width: '4em' }}
                  onChange={(e) => setOpt(k, { group: Math.max(2, Math.min(30, Number(e.target.value) || 2)) })} />
              </label>
              <label className="start-input" title="The participant's name as Zoom shows it in the transcript (guessed from their ID when left empty)">
                <span className="muted">their name in Zoom</span>
                <input list={`speakers-${k}`} value={opts[k]?.self_name ?? ''} placeholder={speakers.length ? 'guess from the ID' : 'as in the transcript'}
                  onChange={(e) => setOpt(k, { self_name: e.target.value })} />
                <datalist id={`speakers-${k}`}>{speakers.map((s) => <option key={s} value={s} />)}</datalist>
              </label>
            </>
          )}
        </span>
      )}
      {n < 2 && <label className="start-input" title="What this file's sound holds">
        <span className="muted">sound</span>
        <select value={opts[k]?.sound ?? dflt} onChange={(e) => setOpt(k, { sound: e.target.value as Sound })}>
          {SOUNDS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
        </select>
      </label>}
      <label className="start-input" title="When this recording started, only if processing cannot find it">
        <span className="muted">started</span>
        <input type="time" step={1} value={opts[k]?.start ?? ''} onChange={(e) => setOpt(k, { start: e.target.value })} />
      </label>
    </>
  );
}

/** Who speaks in an uploaded call transcript, and who processing will take for the participant. */
function TranscriptFacts({ name, t }: { name: string; t: Transcript | 'checking' }) {
  if (t === 'checking') return <p className="muted small-text">Reading {name}…</p>;
  if (t.error) return <p className="form-error">{name}: {t.error}</p>;
  return (
    <div className="viewing-facts">
      <dl>
        <dt>{name}</dt>
        <dd>{t.lines ?? 0} lines{t.span ? `, ${t.span.from} to ${t.span.to}${t.span.clock ? '' : ' into the recording'}` : ''}</dd>
        <dt>Speakers</dt>
        <dd>{t.speakers?.length ? t.speakers.map((s) => `${s.name} (${s.lines})`).join(', ') : <span className="muted">none found</span>}</dd>
        <dt>Participant</dt>
        <dd>{t.self_guess ?? <span className="muted">not found from the ID: enter their name in Zoom on the recording</span>}</dd>
      </dl>
      {!t.lines && <ul className="status-warnings"><li>No lines found: Zoom's saved transcript (.txt) or a .vtt is expected.</li></ul>}
    </div>
  );
}

function StatusPanel({ status, pid }: { status: Status; pid: string }) {
  const icon = { pending: '○', running: '◌', done: '✓', skipped: '–', failed: '✕' } as const;
  return (
    <section className="upload-section status-panel" aria-live="polite">
      <h2 className="section-label">
        {status.mode === 'body' ? 'Heart rate only' : 'Processing'}{' '}
        <span className={`state-chip ${status.state}`}>{status.waiting ? 'waiting' : status.state}</span>
      </h2>
      {status.waiting && <p className="muted small">Waiting for this participant's earlier films to finish.</p>}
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
          {status.result.events} event{status.result.events === 1 ? '' : 's'}{status.result.only === 'body' ? ' kept, heart rate redone' : ''}, processed in {status.result.seconds < 90 ? `${status.result.seconds} s` : `${Math.round(status.result.seconds / 60)} min`}.{' '}
          {status.result.has_hr ? '' : 'No heart rate, so the participant cannot reflect on this day yet. '}
          <a href={`?${new URLSearchParams({ pid, ds: 'pilot' })}`} target="_blank" rel="noreferrer">Open as the participant →</a>
        </p>
      )}
    </section>
  );
}
