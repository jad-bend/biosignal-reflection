import { useEffect, useRef, useState } from 'react';
import { CONFIG, type Mode } from '../../core/config';
import type { Orchestrator } from '../../core/orchestrator';
import { agentTurns, type TurnLog } from '../../core/session';
import type { DaySignals, Episode } from '../../core/types';
import { EvidenceCard, Icon } from '../parts';
import { EvidenceDetails } from './Evidence';

const AGENT = {
  emotion: { name: 'Emotion agent', icon: Icon.heart, cls: 'agent-emotion' },
  reasoning: { name: 'Reasoning agent', icon: Icon.brain, cls: 'agent-reasoning' },
} as const;

function AgentLine({ orch, onSwitch }: { orch: Orchestrator; onSwitch: (m: Mode) => void }) {
  const s = orch.session;
  const [why, setWhy] = useState(false);
  if (s.condition === 'switching') {
    return (
      <div className="agent-line agent-neutral">
        <span className="agent-avatar">{Icon.guide(15)}</span>
        <strong>Reflection guide</strong>
        <span className="muted">· each reply notes whether it's about feelings or about what happened</span>
      </div>
    );
  }
  const mode: Mode = orch.currentMode ?? (s.route?.agent === 'reasoning' ? 'reasoning' : 'emotion');
  const other: Mode = mode === 'emotion' ? 'reasoning' : 'emotion';
  const a = AGENT[mode];
  return (
    <div className={`agent-line ${a.cls}`}>
      <span className="agent-avatar">{a.icon(15)}</span>
      <strong>{a.name}</strong>
      <span className="agent-links">
        <button className="link quiet" onClick={() => setWhy(!why)}>Why this one?</button>
        <button className="link quiet" disabled={orch.isBusy} onClick={() => onSwitch(other)}>
          Switch to {AGENT[other].name.toLowerCase()}
        </button>
      </span>
      {why && s.route && (
        <p className="why">
          {s.agent_override?.length ? <>You switched to this agent. </> : null}
          {s.route.reason}
        </p>
      )}
    </div>
  );
}

function AgentMessage({ turn, ep, signals, switching, canCorrect, onCorrect }: {
  turn: TurnLog; ep: Episode; signals?: DaySignals; switching: boolean; canCorrect: boolean; onCorrect: (note: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState('');
  const mode = turn.mode ?? 'emotion';
  return (
    <div className={`msg agent ${AGENT[mode].cls}`}>
      {switching && <span className="mode-label">{mode === 'emotion' ? 'Feelings' : 'What happened'}</span>}
      {turn.evidence_cards.map((c, i) => (
        <EvidenceCard key={i} type={c.type} ep={ep} signals={signals} compact />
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
        <AgentLine orch={orch} onSwitch={(m) => { orch.switchAgent(m); onChange(); }} />
        <EvidenceDetails ep={ep} signals={signals} />
      </div>

      <div className="messages">
        {s.turns.map((t) =>
          t.role === 'agent' ? (
            <AgentMessage
              key={t.index}
              turn={t}
              ep={ep}
              signals={signals}
              switching={s.condition === 'switching'}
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
