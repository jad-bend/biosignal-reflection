/**
 * Researcher view of a person's patterns (study bar → Patterns). Not shown to
 * participants: seeing their patterns outside the reflection would get ahead of
 * the earlier-moment condition (similar / contrasting / none).
 *
 * Shows every pattern the code finds (with the moments behind it and its
 * exceptions), names people gave them, and what the agents did in the last
 * reflection: which patterns they chose, the pick and why, and their steps.
 */
import { useMemo, useState } from 'react';
import { buildMemoryIndex, type MomentFacts } from '../core/memorySearch';
import { findPatterns, valueOf, type Pattern } from '../core/patterns';
import type { SessionRecord } from '../core/session';
import type { MemoryStore } from '../core/types';
import { Icon } from './parts';

const shortDay = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
const signed = (v: number | null) => (v === null ? '–' : v > 0 ? `+${v}` : `${v}`);

function MomentChip({ m, p, kind, onOpen }: { m: MomentFacts; p: Pattern; kind: 'for' | 'against'; onOpen: (m: MomentFacts) => void }) {
  const v = valueOf(m, p.spec.measure);
  return (
    <button className={`pm-chip ${kind}`} onClick={() => onOpen(m)} title={m.title}>
      <span>{shortDay(m.date)} {m.start}</span> {m.title.split(' · ')[0]} <strong>{p.spec.measure === 'body' ? m.body?.level : signed(v)}</strong>
    </button>
  );
}

export function PatternsPanel(props: {
  store: MemoryStore;
  pid: string;
  date: string;
  sessions: SessionRecord[];
  onOpenMoment: (date: string, id: string) => void;
  onClose: () => void;
}) {
  const [scope, setScope] = useState<'all' | 'before'>('all');
  const index = useMemo(() => buildMemoryIndex(props.store, props.pid), [props.store, props.pid]);
  const patterns = useMemo(() => findPatterns(index, scope === 'before' ? { before: props.date } : {}), [index, scope, props.date]);
  const mine = props.sessions.filter((s) => s.pid === props.pid);
  const names = mine.flatMap((s) => s.pattern_names ?? []);
  const last = [...mine].reverse().find((s) => s.patterns || s.pick);
  const open = (m: MomentFacts) => props.onOpenMoment(m.date, m.id);
  const withShift = index.moments(scope === 'before' ? { before: props.date } : {}).filter((m) => m.shift).length;

  return (
    <aside className="drawer wide patterns-panel" aria-label="Patterns">
      <div className="drawer-top">
        <div>
          <h2>Patterns · {props.pid}</h2>
          <p className="muted small">Researcher view. Found and tested in code; the pattern agent chooses up to 4 of these per reflection and the guide offers them as hunches.</p>
        </div>
        <button className="btn ghost icon" onClick={props.onClose} aria-label="Close">{Icon.close(16)}</button>
      </div>
      <div className="drawer-body">
        <div className="pm-scope">
          <button className={scope === 'all' ? 'on' : ''} onClick={() => setScope('all')}>All {index.days.length} days</button>
          <button className={scope === 'before' ? 'on' : ''} onClick={() => setScope('before')}>Days before {shortDay(props.date)} (what a reflection tonight would use)</button>
          <span className="muted small">{withShift} moments with both an in-the-moment and an end-of-day rating</span>
        </div>

        {!patterns.length && <p className="muted">No pattern holds yet ({scope === 'before' ? 'too few earlier days' : 'not enough moments that go the same way'}).</p>}
        {patterns.map((p) => {
          const named = names.filter((n) => n.pattern_id === p.id);
          return (
            <section key={p.id} className="pm-card">
              <p className="pm-statement">{p.statement}</p>
              <p className="muted small">
                {p.stats.n} moments · average {signed(p.stats.mean)}
                {p.stats.mean_elsewhere !== null && <> (elsewhere {signed(p.stats.mean_elsewhere)})</>} · stability {p.stability ?? '–'} · <code>{p.id}</code>
              </p>
              {named.length > 0 && <p className="small">Named by them: {named.map((n) => <q key={n.ts}>{n.name}</q>)}</p>}
              <div className="pm-moments">
                {p.stats.supporting.map((id) => index.get(id)).filter(Boolean).map((m) => <MomentChip key={m!.id} m={m!} p={p} kind="for" onOpen={open} />)}
              </div>
              {p.stats.counter.length > 0 && (
                <>
                  <p className="small pm-label">Exceptions</p>
                  <div className="pm-moments">
                    {p.stats.counter.map((id) => index.get(id)).filter(Boolean).map((m) => <MomentChip key={m!.id} m={m!} p={p} kind="against" onOpen={open} />)}
                  </div>
                </>
              )}
            </section>
          );
        })}

        {last && (
          <section className="pm-last">
            <h3>Last reflection ({last.date}, earlier moment: {last.precedent_mode})</h3>
            {last.patterns && (
              <p className="small">
                Patterns chosen by the <strong>{last.patterns.by}</strong>{last.patterns.error ? ` (fallback: ${last.patterns.error})` : ''}: {last.patterns.chosen.map((p) => p.suggested_name || p.id).join(' · ') || 'none'}
                {last.patterns.rejected.length > 0 && <> · rejected by the code's test: {last.patterns.rejected.map((r) => r.why_not).join('; ')}</>}
              </p>
            )}
            {last.pick && (
              <>
                <p className="small">
                  Pick by the <strong>{last.pick.by}</strong>: <code>{last.pick.episode_id}</code>
                  {last.pick.rule_pick !== last.pick.episode_id && <> (the rule would have picked <code>{last.pick.rule_pick}</code>)</>}
                  {last.pick.fit && <> · {last.pick.fit} pattern <code>{last.pick.pattern_id}</code></>}
                  {last.user_override && <> · they chose a different moment: <code>{last.episode_id}</code></>}
                </p>
                <p className="small">Shown: “{last.pick.reason}” · Why: {last.pick.why}</p>
              </>
            )}
            {last.precedent && <p className="small">Earlier moment: {last.precedent.moment.date} {last.precedent.moment.title}: {last.precedent.relation}</p>}
            {last.accuracy_change && (
              <p className="small">
                Redraw vs record (+ = moved toward it): shape {signed(last.accuracy_change.shape)} · peak timing {signed(last.accuracy_change.peak_timing_min)} min · peak {signed(last.accuracy_change.peak_height)} · end {signed(last.accuracy_change.end)} · how long intense {signed(last.accuracy_change.intense_share)}
              </p>
            )}
            {last.turns.some((t) => t.cue) && (
              <p className="small">
                Cues: {last.turns.map((t, i) => {
                  if (!t.cue) return null;
                  const before = [...last.turns.slice(0, i)].reverse().find((u) => u.role === 'user')?.details?.total_internal;
                  const after = last.turns.slice(i + 1).find((u) => u.role === 'user')?.details?.total_internal;
                  return <span key={i}>{t.cue.rung} (details {before ?? '–'} → {after ?? '–'}) · </span>;
                })}
              </p>
            )}
            {last.pattern_fit && <p className="small">This moment vs each pattern: {last.pattern_fit.map((f) => `${f.pattern_id} ${f.fit}`).join(' · ')}</p>}
            {[...(last.patterns?.steps ?? []).map((s) => ({ who: 'patterns', s })), ...(last.pick?.steps ?? []).map((s) => ({ who: 'pick', s }))].length > 0 && (
              <details>
                <summary className="small">Agent steps</summary>
                <ol className="pm-steps small">
                  {[...(last.patterns?.steps ?? []).map((s) => ({ who: 'patterns', s })), ...(last.pick?.steps ?? []).map((s) => ({ who: 'pick', s }))].map(({ who, s }, i) => (
                    <li key={i}><strong>{who}</strong> · {s.tool}({JSON.stringify(s.input)}){s.is_error ? ' · error' : ''}{s.note ? ` · “${s.note}”` : ''}</li>
                  ))}
                </ol>
              </details>
            )}
          </section>
        )}

        <p className="muted small pm-foot">
          On DAPPER, only a person's overall tendency predicted a held-out day (about 75% of directions for energy); patterns tied to a person, place or time barely added to it. Treat these as hunches. See <code>npm run patterns:eval</code>.
        </p>
      </div>
    </aside>
  );
}
