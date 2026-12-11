/**
 * Dev viewer: every agent tool call, model call, cue nudge and measurement,
 * live, docked on the right. For demos and debugging, not for participants.
 * Open with ?dev=1, the study bar's "Agent activity" link, or Ctrl+. (toggle).
 * Also mirrors everything to the browser console (collapsed groups).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { activityHistory, clearActivity, onActivity, type ActivityEvent, type ActivityWho } from '../core/activity';

const WHO: Record<ActivityWho, { color: string; label: string }> = {
  'pattern agent': { color: '#a58bc4', label: 'patterns' },
  'pick agent': { color: '#d9a74a', label: 'pick' },
  'single agent': { color: '#c9a0b8', label: 'agent' },
  guide: { color: '#8fb573', label: 'guide' },
  orchestrator: { color: '#7fa7c4', label: 'orchestrator' },
  measure: { color: '#d08a6e', label: 'measure' },
  model: { color: '#8d9087', label: 'model' },
};

// ---------- console mirror ----------
let consoleOn = false;
export function startConsoleLog() {
  if (consoleOn) return;
  consoleOn = true;
  onActivity((e) => {
    if (e.title === 'cleared') return;
    const c = WHO[e.who].color;
    const head = `%c${WHO[e.who].label}%c ${e.title}${e.is_error ? ' ✗' : ''}${e.ms ? ` (${e.ms} ms)` : ''}`;
    const st = [`background:${c};color:#1d1f1a;border-radius:3px;padding:1px 5px;font-weight:600`, 'color:inherit;font-weight:600'];
    if (e.input === undefined && e.output === undefined) {
      console.log(head, ...st, e.detail ?? '');
      return;
    }
    console.groupCollapsed(head, ...st, e.detail ?? '');
    if (e.input !== undefined) console.log('input', e.input);
    if (e.output !== undefined) console.log('output', e.output);
    console.groupEnd();
  });
}

const OPEN_KEY = 'agentActivity.open';
export const activityOpenSaved = () => localStorage.getItem(OPEN_KEY) === '1';
export const saveActivityOpen = (v: boolean) => localStorage.setItem(OPEN_KEY, v ? '1' : '0');

const clock = (ts: number) => new Date(ts).toLocaleTimeString('en-GB', { hour12: false }) + '.' + String(ts % 1000).padStart(3, '0').slice(0, 1);
const json = (v: unknown) => {
  const t = JSON.stringify(v, null, 2) ?? '';
  return t.length > 6000 ? `${t.slice(0, 6000)}\n… (${t.length - 6000} more characters)` : t;
};
const brief = (v: unknown) => {
  if (v === undefined || v === null) return '';
  const t = JSON.stringify(v);
  return t.length > 90 ? `${t.slice(0, 90)}…` : t;
};

function Row({ e }: { e: ActivityEvent }) {
  const [open, setOpen] = useState(false);
  const w = WHO[e.who];
  const expandable = e.input !== undefined || e.output !== undefined || (e.detail?.length ?? 0) > 140;
  return (
    <li className={`aa-row kind-${e.kind}${e.is_error ? ' err' : ''}${open ? ' open' : ''}`}>
      <button className="aa-head" onClick={() => expandable && setOpen(!open)} disabled={!expandable}>
        <span className="aa-time">{clock(e.ts)}</span>
        <span className="aa-who" style={{ background: w.color }}>{w.label}</span>
        <span className="aa-title">{e.kind === 'tool' ? `${e.title}(${brief(e.input)})` : e.title}</span>
        {e.ms !== undefined && <span className="aa-ms">{e.ms < 1000 ? `${e.ms} ms` : `${(e.ms / 1000).toFixed(1)} s`}</span>}
        {e.is_error && <span className="aa-err">error</span>}
      </button>
      {e.detail && <p className={`aa-detail${e.kind === 'reply' ? ' reply' : ''}`}>{open || e.detail.length <= 140 ? e.detail : `${e.detail.slice(0, 140)}…`}</p>}
      {open && (
        <div className="aa-json">
          {e.input !== undefined && (<><span>input</span><pre>{json(e.input)}</pre></>)}
          {e.output !== undefined && (<><span>output</span><pre>{json(e.output)}</pre></>)}
        </div>
      )}
    </li>
  );
}

export function AgentActivity({ onClose }: { onClose: () => void }) {
  const [events, setEvents] = useState<ActivityEvent[]>(() => activityHistory());
  const [hidden, setHidden] = useState<Set<ActivityWho>>(() => new Set());
  const [follow, setFollow] = useState(true);
  const list = useRef<HTMLOListElement>(null);

  useEffect(() => onActivity((e) => setEvents(e.title === 'cleared' && e.who === 'orchestrator' && e.kind === 'step' && !e.detail ? [] : (prev) => [...prev, e])), []);
  useEffect(() => {
    if (follow && list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [events, follow]);

  const counts = useMemo(() => {
    const c: Partial<Record<ActivityWho, number>> = {};
    for (const e of events) c[e.who] = (c[e.who] ?? 0) + 1;
    return c;
  }, [events]);
  const tools = events.filter((e) => e.kind === 'tool').length;
  const shown = events.filter((e) => !hidden.has(e.who));
  const toggle = (w: ActivityWho) => setHidden((h) => {
    const n = new Set(h);
    if (n.has(w)) n.delete(w);
    else n.add(w);
    return n;
  });

  return (
    <aside className="aa" aria-label="Agent activity">
      <div className="aa-top">
        <div>
          <strong>Agent activity</strong>
          <span className="aa-sum">{tools} tool calls · {counts.model ?? 0} model calls</span>
        </div>
        <div className="aa-actions">
          <button onClick={() => clearActivity()} title="Clear">clear</button>
          <button onClick={onClose} title="Close (Ctrl+.)">✕</button>
        </div>
      </div>
      <div className="aa-filters">
        {(Object.keys(WHO) as ActivityWho[]).map((w) => (
          <button key={w} className={hidden.has(w) ? 'off' : ''} onClick={() => toggle(w)} style={{ ['--c' as string]: WHO[w].color }}>
            {WHO[w].label} <span>{counts[w] ?? 0}</span>
          </button>
        ))}
      </div>
      <ol
        className="aa-list"
        ref={list}
        onScroll={(ev) => {
          const el = ev.currentTarget;
          setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 40);
        }}
      >
        {!shown.length && <li className="aa-empty">Nothing yet. Start a reflection: every agent step shows up here as it happens.</li>}
        {shown.map((e) => <Row key={e.id} e={e} />)}
      </ol>
    </aside>
  );
}
