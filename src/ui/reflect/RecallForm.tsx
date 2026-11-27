import { useState } from 'react';
import type { RecallEntry, Scales } from '../../core/session';
import { Dots, Icon, SCALE_LABELS } from '../parts';

/**
 * Same form for solo recall (step 2) and re-recall (step 4); always starts
 * empty. Two screens: write in your own words, then rate the four scales.
 */
export function RecallForm(props: {
  title: string;
  intro: string;
  note?: string;
  rateTitle: string;
  submitLabel: string;
  onSubmit: (e: Omit<RecallEntry, 'ts'>) => void | Promise<void>;
}) {
  const [phase, setPhase] = useState<'write' | 'rate'>('write');
  const [what, setWhat] = useState('');
  const [feeling, setFeeling] = useState('');
  const [scales, setScales] = useState<Record<keyof Scales, number | null>>({ feeling: null, energy: null, positive: null, negative: null });
  const [busy, setBusy] = useState(false);
  const written = what.trim().length > 0 && feeling.trim().length > 0;
  const rated = Object.values(scales).every((v) => v !== null);

  if (phase === 'write')
    return (
      <form
        className="step"
        onSubmit={(e) => {
          e.preventDefault();
          if (written) setPhase('rate');
        }}
      >
        <h1 className="step-title">{props.title}</h1>
        <p className="lede">{props.intro}</p>
        <label className="field">
          <span>What happened</span>
          <textarea autoFocus rows={4} value={what} onChange={(e) => setWhat(e.target.value)} placeholder="Who was there, what was said or done, what happened next…" />
        </label>
        <label className="field">
          <span>How it felt</span>
          <textarea rows={3} value={feeling} onChange={(e) => setFeeling(e.target.value)} placeholder="In your own words" />
        </label>
        {props.note && <p className="note">{Icon.lock(12)} {props.note}</p>}
        <div className="step-actions">
          <button className="btn primary" type="submit" disabled={!written}>Next</button>
        </div>
      </form>
    );

  return (
    <form
      className="step"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!rated || busy) return;
        setBusy(true);
        try {
          await props.onSubmit({ what: what.trim(), feeling: feeling.trim(), scales: scales as Scales });
        } finally {
          setBusy(false);
        }
      }}
    >
      <h1 className="step-title">{props.rateTitle}</h1>
      <div className="rate">
        {(Object.keys(SCALE_LABELS) as (keyof Scales)[]).map((k) => (
          <div className="rate-row" key={k}>
            <span className="rate-name">{SCALE_LABELS[k][0]}</span>
            <span className="rate-scale">
              <span className="rate-end">{SCALE_LABELS[k][1]}</span>
              <Dots name={SCALE_LABELS[k][0]} value={scales[k]} onChange={(v) => setScales({ ...scales, [k]: v })} />
              <span className="rate-end">{SCALE_LABELS[k][2]}</span>
            </span>
          </div>
        ))}
      </div>
      <div className="step-actions split">
        <button type="button" className="link quiet" onClick={() => setPhase('write')}>← Back</button>
        <button className="btn primary" type="submit" disabled={!rated || busy}>
          {busy ? 'One moment…' : props.submitLabel}
        </button>
      </div>
    </form>
  );
}
