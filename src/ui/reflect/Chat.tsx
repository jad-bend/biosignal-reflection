import type { Precedent } from '../../core/patterns';
import { useEffect, useRef, useState } from 'react';
import { CONFIG } from '../../core/config';
import type { Orchestrator } from '../../core/orchestrator';
import { agentTurns, type TurnLog } from '../../core/session';
import type { DaySignals, Episode } from '../../core/types';
import { EvidenceCard, Icon } from '../parts';
import { useClipSync, SyncedClip, type ClipSync } from './ClipSync';
import { CurveChart, Legend, revealSeries } from './Curves';

/**
 * One identity for everyone (flow v3): "Reflection guide". The approach the
 * policy picked (how it felt / what happened) is logged per turn but never
 * shown during the chat; it is disclosed once, after the last reply.
 */
function GuideLine({ orch }: { orch: Orchestrator }) {
  const s = orch.session;
  const [why, setWhy] = useState(false);
  const picked = s.suggested_episodes.find((e) => e.id === s.episode_id);
  return (
    <div className="agent-line">
      <span className="agent-avatar">{Icon.guide(15)}</span>
      <strong>Reflection guide</strong>
      <span className="agent-links">
        <button className="link quiet" aria-expanded={why} onClick={() => setWhy(!why)}>Why this moment?</button>
      </span>
      {why && (
        <p className="why">
          {picked ? picked.reason : 'You chose this moment yourself.'} {s.divergence_plain}
        </p>
      )}
    </div>
  );
}

/** The whole moment, to watch again any time during the conversation (the same clip condition B gets). */
function PinnedClip({ orch, ep, sync }: { orch: Orchestrator; ep: Episode; sync: ClipSync }) {
  const { open, setOpen } = sync;
  const fp = ep.filmPosition;
  const span = fp ? ` (${Math.floor(fp.start_s / 60)}:${String(Math.round(fp.start_s % 60)).padStart(2, '0')}–${Math.floor(fp.end_s / 60)}:${String(Math.round(fp.end_s % 60)).padStart(2, '0')} into the film)` : '';
  return (
    <div className="pinned-clip">
      <button type="button" className="link" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? 'Hide the scene' : `▶ Watch this moment again${span}`}
      </button>
      {open && <SyncedClip src={ep.clip!} sync={sync} autoPlay onPlay={() => orch.logClipPlay()} />}
    </div>
  );
}

function AgentMessage({ turn, ep, signals, canCorrect, onCorrect, precedent }: {
  turn: TurnLog; ep: Episode; signals?: DaySignals; canCorrect: boolean; onCorrect: (note: string) => void; precedent?: Precedent | null;
}) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState('');
  return (
    <div className="msg agent">
      {turn.evidence_cards.map((c, i) => (
        <EvidenceCard key={i} type={c.type} ep={ep} signals={signals} compact precedent={precedent} frameIndex={c.frame_index} atS={c.at_s} />
      ))}
      {turn.text && <p className="agent-text">{turn.text}</p>}
      {turn.corrected_by_user ? (
        <span className="msg-note">You marked this as not right</span>
      ) : (
        canCorrect && !open && (
          <button className="link quiet msg-correct" onClick={() => setOpen(true)}>That's not right</button>
        )
      )}
      {open && (
        <form
          className="correct-form"
          onSubmit={(e) => {
            e.preventDefault();
            onCorrect(note);
            setOpen(false);
          }}
        >
          <input autoFocus value={note} onChange={(e) => setNote(e.target.value)} placeholder="What's not right? (optional)" />
          <button className="btn small" type="submit">Send</button>
          <button className="link quiet" type="button" onClick={() => setOpen(false)}>Cancel</button>
        </form>
      )}
    </div>
  );
}

export function Chat({ orch, ep, signals, onChange }: { orch: Orchestrator; ep: Episode; signals?: DaySignals; onChange: () => void }) {
  const s = orch.session;
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);
  const endRef = useRef<HTMLDivElement>(null);
  const agentCount = agentTurns(s).length;
  const left = CONFIG.maxAgentTurns - agentCount;
  const sync = useClipSync(ep);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      onChange();
    }
  };

  useEffect(() => {
    if (!started.current && agentCount === 0 && !orch.isBusy) {
      started.current = true;
      run(() => orch.agentTurn());
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [s.turns.length, busy]);

  const lastUser = [...s.turns].reverse().find((t) => t.role === 'user');
  const needsRetry = !busy && s.turns.length > 0 && s.turns[s.turns.length - 1].error;

  return (
    <div className="chat">
      <div className="chat-head">
        <GuideLine orch={orch} />
        {s.sketch_before && s.body_curve && (
          <CurveChart
            ep={ep}
            series={revealSeries(orch)}
            usual={s.body_curve_meta?.usual}
            shade={{ sketch: s.sketch_before, body: s.body_curve, largest: s.divergence_before?.largest_divergence }}
            height={132}
            hover={!!ep.clip}
            playhead={ep.clip && sync.open ? sync.at : null}
            onSeek={ep.clip ? sync.seek : undefined}
            label="Your sketch and your body's record"
          />
        )}
        {s.sketch_before && s.body_curve && <Legend series={revealSeries(orch)} />}
        {ep.clip && <PinnedClip orch={orch} ep={ep} sync={sync} />}
      </div>

      <div className="messages">
        {s.turns.map((t) =>
          t.role === 'agent' ? (
            <AgentMessage
              key={t.index}
              turn={t}
              precedent={s.precedent}
              ep={ep}
              signals={signals}
              // Only replies that make a claim about the person's data can be marked as not right.
              canCorrect={!busy && !!t.text && (t.evidence_cards.length > 0 || !!t.check?.refers_to_data)}
              onCorrect={(note) => run(() => orch.userMessage(note, { correctsTurn: t.index }))}
            />
          ) : t.role === 'user' && t.ready_signal ? (
            <div key={t.index} className="msg system">Ready to remember it again</div>
          ) : t.role === 'user' ? (
            <div key={t.index} className={`msg user ${t.correction ? 'correction' : ''}`}>
              <div className="user-text">{t.correction ? <><strong>Not right.</strong> {t.text}</> : t.text}</div>
            </div>
          ) : (
            <div key={t.index} className="msg system">{t.text}</div>
          ),
        )}
        {busy && (
          <div className="msg agent">
            <span className="typing-dots" aria-label="Thinking"><i /><i /><i /></span>
          </div>
        )}
        {(error || needsRetry) && (
          <div className="msg system">
            <span className="form-error">{error ?? s.turns[s.turns.length - 1].error}</span>{' '}
            <button className="link" onClick={() => run(() => orch.agentTurn(lastUser?.text_flags ?? null))}>Try again</button>
          </div>
        )}
        <div ref={endRef} />
      </div>

      <div className="chat-foot">
        {s.chat_closed || left <= 0 ? (
          <div className="step-actions center">
            <button className="btn primary" disabled={busy} onClick={() => { orch.finishChat(); onChange(); }}>
              Ready to remember it again →
            </button>
          </div>
        ) : (
          <>
            <form
              className="composer"
              onSubmit={(e) => {
                e.preventDefault();
                const t = text.trim();
                if (!t || busy) return;
                setText('');
                run(() => orch.userMessage(t));
              }}
            >
              <textarea
                rows={1}
                value={text}
                disabled={busy || agentCount === 0}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    (e.currentTarget.form as HTMLFormElement).requestSubmit();
                  }
                }}
                placeholder="Write your answer…"
              />
              <button className="send" disabled={busy || !text.trim()} aria-label="Send">↑</button>
            </form>
            <div className="chat-meta">
              <button className="link quiet" disabled={busy || agentCount === 0} onClick={() => run(() => orch.requestClose())}>
                Ready to remember it again →
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
