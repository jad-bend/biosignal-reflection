/**
 * Episode drawer with Memory Palace's tabs (Overview · Body signals · Details)
 * plus the Reflect tab and the "Your reflections" block.
 */
import { type ReactNode, useState } from 'react';
import { computeDiscrepancy } from '../core/discrepancy';
import type { SessionRecord } from '../core/session';
import type { DaySignals, Episode } from '../core/types';
import { durationMinutes } from '../core/types';
import { AffectCard, Chip, DiscrepancyChips, EvidenceCard, GeneratedTag, Icon, kindIcon } from './parts';

export type DrawerTab = 'overview' | 'signals' | 'details' | 'reflect';

const SOURCE_LABEL: Record<Episode['source'], string> = {
  'recalled+checkin': 'Recalled + check-in',
  'recalled-only': 'Recalled only',
  'checkin-only': 'Check-in, not recalled',
  recorded: 'Recorded',
  detected: 'Detected',
};

export function EpisodeHeader({ ep, index, total }: { ep: Episode; index?: number; total?: number }) {
  const dur = durationMinutes(ep);
  return (
    <div className="ep-header">
      <div className="ep-badges">
        <Chip tone="blue">
          {kindIcon(ep, 12)} {ep.kind === 'recalled' ? 'Recalled' : ep.kind[0].toUpperCase() + ep.kind.slice(1)}
        </Chip>
        <Chip tone="grey">{SOURCE_LABEL[ep.source]}</Chip>
        {index !== undefined && <span className="muted small">{index + 1} of {total}</span>}
      </div>
      <h2>{ep.title}</h2>
      <div className="ep-meta muted">
        <span>{Icon.clock(13)} {ep.start}–{ep.end} · {dur >= 60 ? `${Math.round((dur / 60) * 10) / 10}h` : `${dur}m`}</span>
        {ep.place && <span>{Icon.pin(13)} {ep.place}</span>}
        {ep.people.length > 0 && <span>{Icon.people(13)} {ep.people.join(', ')}</span>}
      </div>
    </div>
  );
}

const TRUST_WORDS = { memory: 'your memory', record: 'the record', between: 'in between', unsure: 'not sure' } as const;

/** What a camera/microphone recording kept of the moment: keyframes and what was said. */
function SeenAndHeard({ ep }: { ep: Episode }) {
  const [all, setAll] = useState(false);
  const [big, setBig] = useState<number | null>(null);
  const lines = ep.transcript ?? [];
  const shown = all ? lines : lines.slice(0, 8);
  return (
    <>
      {ep.keyframes && (
        <>
          <div className="section-label">WHAT WAS SEEN</div>
          <div className="keyframes">
            {ep.keyframes.map((k, i) => (
              <button key={k.src} className={`keyframe ${big === i ? 'on' : ''}`} onClick={() => setBig(big === i ? null : i)} aria-label={`Frame at ${k.time}`}>
                <img src={k.src} alt={k.caption ?? `Frame at ${k.time}`} loading="lazy" />
                <span>{k.time.slice(0, 5)}</span>
              </button>
            ))}
          </div>
          {big !== null && ep.keyframes[big] && <img className="keyframe-big" src={ep.keyframes[big].src} alt={`Frame at ${ep.keyframes[big].time}`} />}
        </>
      )}
      {lines.length > 0 && (
        <>
          <div className="section-label">WHAT WAS SAID</div>
          <ul className="transcript">
            {shown.map((l, i) => (
              <li key={i}>
                <span className="muted small">{l.time.slice(0, 5)}</span> <strong>{l.speaker}</strong> {l.text}
              </li>
            ))}
          </ul>
          {lines.length > shown.length || all ? (
            <button className="link quiet" onClick={() => setAll(!all)}>
              {all ? 'Show fewer' : `Show all ${lines.length} lines`}
            </button>
          ) : null}
        </>
      )}
    </>
  );
}

export function PastReflections({ sessions }: { sessions: SessionRecord[] }) {
  const done = sessions.filter((s) => s.completed).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  if (!done.length) return null;
  return (
    <div className="past-reflections">
      <div className="section-label">YOUR REFLECTIONS</div>
      {done.map((s) => (
        <div key={s.session_id} className="past">
          <div className="muted small">{new Date(s.updated_at).toLocaleString('en-US', { weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</div>
          {s.description_after ? <blockquote>{s.description_after}</blockquote> : <div className="muted small">No description written.</div>}
          {s.trust_choice && s.trust_choice_after && (
            <div className="small">
              <span className="muted">What felt more right:</span> {TRUST_WORDS[s.trust_choice]} before talking, {TRUST_WORDS[s.trust_choice_after]} after
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

export function EpisodeDrawer(props: {
  ep: Episode;
  index: number;
  total: number;
  signals?: DaySignals;
  tab: DrawerTab;
  setTab: (t: DrawerTab) => void;
  pastSessions: SessionRecord[];
  reflect: ReactNode;
  onClose: () => void;
  onPrev?: () => void;
  onNext?: () => void;
}) {
  const { ep } = props;
  const d = computeDiscrepancy(ep.checkin, ep.nightRecall, ep.recallFlags);
  return (
    <aside className="drawer" aria-label="Episode">
      <div className="drawer-top">
        <EpisodeHeader ep={ep} index={props.index} total={props.total} />
        <div className="drawer-nav">
          {props.onPrev && <button className="btn ghost icon" onClick={props.onPrev} aria-label="Previous">‹</button>}
          {props.onNext && <button className="btn ghost icon" onClick={props.onNext} aria-label="Next">›</button>}
          <button className="btn ghost icon" onClick={props.onClose} aria-label="Close">{Icon.close(16)}</button>
        </div>
      </div>
      <nav className="tabs">
        {(['overview', 'signals', 'details', 'reflect'] as const).map((t) => (
          <button key={t} className={props.tab === t ? 'on' : ''} onClick={() => props.setTab(t)}>
            {t === 'overview' ? 'Overview' : t === 'signals' ? 'Body signals' : t === 'details' ? 'Details' : 'Reflect'}
          </button>
        ))}
      </nav>

      <div className="drawer-body">
        {props.tab === 'overview' && (
          <>
            {ep.userMemory && (
              <>
                <div className="section-label">IN YOUR WORDS</div>
                <p className="user-words">{ep.userMemory.description}</p>
              </>
            )}
            <p className={ep.userMemory ? 'muted small' : ''}>
              {ep.description} {ep.descriptionGenerated && <GeneratedTag />}
            </p>
            {(ep.keyframes || ep.transcript) && <SeenAndHeard ep={ep} />}
            {(ep.checkin || ep.nightRecall) && (
              <>
                <div className="section-label">HOW IT FELT</div>
                <div className="two-col">
                  <AffectCard title="In the moment" sub="check-in during this time" report={ep.checkin} empty="No check-in during this moment." />
                  <AffectCard title="Remembered that night" sub="end-of-day recall" report={ep.nightRecall} empty="Not recalled that night." />
                </div>
                {d && (
                  <>
                    <div className="chips-row">
                      <DiscrepancyChips ep={ep} />
                    </div>
                    <div className="muted small">Remembered minus in the moment: {d.summary}.</div>
                  </>
                )}
              </>
            )}
            <PastReflections sessions={props.pastSessions} />
          </>
        )}

        {props.tab === 'signals' &&
          (props.signals ? (
            <div className="stack">
              <EvidenceCard type="heart_rate" ep={ep} signals={props.signals} />
              <EvidenceCard type="skin_conductance" ep={ep} signals={props.signals} />
              <EvidenceCard type="movement" ep={ep} signals={props.signals} />
            </div>
          ) : (
            <div className="muted">No body signals for this day.</div>
          ))}

        {props.tab === 'details' && (
          <dl className="details">
            <dt>Activity</dt>
            <dd>{ep.activity ? ep.activity[0].toUpperCase() + ep.activity.slice(1) : '—'}</dd>
            <dt>Place</dt>
            <dd>{ep.place || '—'}</dd>
            <dt>People</dt>
            <dd>{ep.people.join(', ') || '—'}</dd>
            <dt>Date</dt>
            <dd>{ep.date}</dd>
            <dt>Episode id</dt>
            <dd><code>{ep.id}</code></dd>
          </dl>
        )}

        {props.tab === 'reflect' && props.reflect}
      </div>
    </aside>
  );
}
