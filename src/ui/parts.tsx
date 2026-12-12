/**
 * Small shared pieces: icons, signal charts, check-in cards with dot scales,
 * discrepancy chips, evidence cards. This is the app's visual language;
 * Memory Palace features ported into the app should reuse these.
 */
import type { ReactNode } from 'react';
import { computeDiscrepancy } from '../core/discrepancy';
import type { Precedent } from '../core/patterns';
import { describeShared } from '../core/patterns';
import type { CardType, Scales } from '../core/session';
import { sliceSignals, summarizeSignals } from '../core/signals';
import { clockOf, cutUrl } from '../core/tools';
import type { AffectReport, DaySignals, Episode } from '../core/types';
import { fromMinutes, toMinutes } from '../core/types';

// ---------------- icons ----------------
const svg = (d: ReactNode, size = 16) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    {d}
  </svg>
);
export const Icon = {
  work: (s?: number) => svg(<><rect x="3" y="5" width="18" height="11" rx="1.5" /><path d="M1 19h22" /></>, s),
  recalled: (s?: number) => svg(<circle cx="12" cy="12" r="7" />, s),
  home: (s?: number) => svg(<><path d="M3 11l9-7 9 7" /><path d="M5 10v10h14V10" /></>, s),
  social: (s?: number) => svg(<><circle cx="9" cy="8" r="3" /><circle cx="17" cy="9" r="2.5" /><path d="M3 20c0-3.5 2.7-6 6-6s6 2.5 6 6M15 14.5c3 0 5 2 5 5" /></>, s),
  leisure: (s?: number) => svg(<path d="M6 12h12M4 9v6M20 9v6M8 7v10M16 7v10" />, s),
  commute: (s?: number) => svg(<><rect x="4" y="4" width="16" height="13" rx="2" /><path d="M4 11h16M8 20l-1-3M16 20l1-3" /></>, s),
  heart: (s?: number) => svg(<path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z" />, s),
  brain: (s?: number) => svg(<><path d="M9 4a3 3 0 0 0-3 3 3 3 0 0 0-2 5 3 3 0 0 0 2 5 3 3 0 0 0 3 3h0V4z" /><path d="M15 4a3 3 0 0 1 3 3 3 3 0 0 1 2 5 3 3 0 0 1-2 5 3 3 0 0 1-3 3h0V4z" /></>, s),
  guide: (s?: number) => svg(<><circle cx="12" cy="12" r="8" /><path d="M12 8v4l3 2" /></>, s),
  lock: (s?: number) => svg(<><rect x="5" y="11" width="14" height="9" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></>, s),
  clock: (s?: number) => svg(<><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>, s),
  pin: (s?: number) => svg(<><path d="M12 21s-6-5.5-6-11a6 6 0 0 1 12 0c0 5.5-6 11-6 11z" /><circle cx="12" cy="10" r="2" /></>, s),
  people: (s?: number) => svg(<><circle cx="9" cy="8" r="3" /><path d="M3 20c0-3.5 2.7-6 6-6s6 2.5 6 6" /></>, s),
  close: (s?: number) => svg(<path d="M6 6l12 12M18 6L6 18" />, s),
  spark: (s?: number) => svg(<path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5L18 18M6 18l2.5-2.5M15.5 8.5L18 6" />, s),
};
export const kindIcon = (ep: Episode, s?: number) =>
  ep.source === 'recalled-only' ? Icon.recalled(s) : (Icon[ep.kind as keyof typeof Icon] ?? Icon.work)(s);

// ---------------- chips & tags ----------------
export function Chip({ tone, children }: { tone: 'blue' | 'red' | 'grey' | 'green'; children: ReactNode }) {
  return <span className={`chip chip-${tone}`}>{children}</span>;
}
export function SourceTag({ children }: { children: ReactNode }) {
  return <span className="source-tag">{children}</span>;
}
export function GeneratedTag() {
  return <span className="generated-tag">GENERATED</span>;
}
export function DiscrepancyChips({ ep }: { ep: Episode }) {
  const d = computeDiscrepancy(ep.checkin, ep.nightRecall, ep.recallFlags);
  if (!d) return null;
  return (
    <>
      {d.chips.map((c) => (
        <Chip key={c.kind} tone={c.tone}>
          {c.text}
        </Chip>
      ))}
    </>
  );
}

// ---------------- scales ----------------
export function Dots({ value, onChange, name }: { value: number | null; onChange?: (v: number) => void; name?: string }) {
  return (
    <span className="dots" role={onChange ? 'radiogroup' : undefined}>
      {[1, 2, 3, 4, 5].map((v) =>
        onChange ? (
          <button
            key={v}
            type="button"
            role="radio"
            aria-checked={value === v}
            aria-label={`${name ?? ''} ${v} of 5`}
            className={`dot ${value === v ? 'on' : ''}`}
            onClick={() => onChange(v)}
          />
        ) : (
          <span key={v} className={`dot ${value !== null && Math.round(value) === v ? 'on' : ''}`} />
        ),
      )}
    </span>
  );
}

export const SCALE_LABELS: Record<keyof Scales, [string, string, string]> = {
  feeling: ['Feeling', 'unpleasant', 'pleasant'],
  energy: ['Energy', 'calm', 'excited'],
  positive: ['Positive', 'not at all', 'very'],
  negative: ['Negative', 'not at all', 'very'],
};

export function ScaleRows({ s }: { s: Scales | AffectReport }) {
  return (
    <div className="scale-rows">
      {(['feeling', 'energy'] as const).map((k) => (
        <div className="scale-row" key={k}>
          <span className="scale-name">{SCALE_LABELS[k][0]}</span>
          <span className="scale-end">{SCALE_LABELS[k][1]}</span>
          <Dots value={s[k]} />
          <span className="scale-end">{SCALE_LABELS[k][2]}</span>
        </div>
      ))}
      {(['positive', 'negative'] as const).map((k) => {
        const v = s[k];
        if (v === undefined) return null; // only valence and arousal were rated
        return (
          <div className="scale-row" key={k}>
            <span className="scale-name">{SCALE_LABELS[k][0]}</span>
            <strong>{Number.isInteger(v) ? v : v.toFixed(1)} / 5</strong>
          </div>
        );
      })}
    </div>
  );
}

const labelTone = (r: AffectReport) => (r.feeling <= 2 ? (r.energy >= 4 ? 'dot-red' : 'dot-blue') : r.feeling >= 4 ? 'dot-green' : 'dot-grey');

export function AffectCard({ title, sub, report, empty }: { title: string; sub: string; report?: AffectReport | null; empty?: string }) {
  return (
    <div className="affect-card">
      <div className="affect-head">
        <strong>{title}</strong> <span className="muted">{sub}</span>
      </div>
      {report ? (
        <>
          <div className="affect-label">
            <span className={`label-dot ${labelTone(report)}`} /> {report.label}
          </div>
          <ScaleRows s={report} />
        </>
      ) : (
        <div className="muted small">{empty ?? 'Not reported.'}</div>
      )}
    </div>
  );
}

// ---------------- charts ----------------
/** A jump of more than this many minutes between samples is drawn as a gap. */
const GAP_MIN = 5;
export function LineChart({
  minutes, values, from, to, color, height = 64, baseline, highlight, min, max, fill = true,
}: {
  minutes: number[]; values: number[]; from: number; to: number; color: string; height?: number;
  baseline?: number; highlight?: [number, number]; min?: number; max?: number; fill?: boolean;
}) {
  const W = 1000;
  // Real recordings have gaps: missing values and jumps of more than GAP_MIN minutes break the line.
  const segs: Array<Array<[number, number]>> = [];
  values.forEach((v, i) => {
    if (!Number.isFinite(v)) return;
    const cur = segs.at(-1);
    const prev = cur?.at(-1);
    if (!cur || !prev || minutes[i] - prev[0] > GAP_MIN || !Number.isFinite(values[i - 1])) segs.push([[minutes[i], v]]);
    else cur.push([minutes[i], v]);
  });
  const finite = segs.flat().map(([, v]) => v);
  if (!finite.length) return <svg className="chart" viewBox={`0 0 ${W} ${height}`} />;
  const lo = min ?? Math.min(...finite, baseline ?? Infinity);
  const hi = max ?? Math.max(...finite, baseline ?? -Infinity);
  const x = (m: number) => ((m - from) / (to - from)) * W;
  const y = (v: number) => height - 4 - ((v - lo) / (hi - lo || 1)) * (height - 8);
  const ptsOf = (seg: Array<[number, number]>) => seg.map(([m, v]) => `${x(m).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  return (
    <svg className="chart" viewBox={`0 0 ${W} ${height}`} preserveAspectRatio="none" style={{ height }}>
      {highlight && <rect x={x(highlight[0])} width={x(highlight[1]) - x(highlight[0])} y={0} height={height} className="chart-hl" />}
      {fill && segs.map((seg, k) => <polygon key={k} points={`${x(seg[0][0])},${height} ${ptsOf(seg)} ${x(seg[seg.length - 1][0])},${height}`} fill={color} opacity={0.1} />)}
      {baseline !== undefined && <line x1={0} x2={W} y1={y(baseline)} y2={y(baseline)} className="chart-base" />}
      {segs.map((seg, k) => <polyline key={k} points={ptsOf(seg)} fill="none" stroke={color} strokeWidth={1.6} vectorEffect="non-scaling-stroke" />)}
    </svg>
  );
}

export function ArousalBand({ minutes, values, from, to, height = 14 }: { minutes: number[]; values: number[]; from: number; to: number; height?: number }) {
  const W = 1000;
  const step = 5;
  const cells: ReactNode[] = [];
  for (let i = 0; i < values.length; i += step) {
    const chunk = values.slice(i, i + step).filter(Number.isFinite);
    if (!chunk.length) continue;
    const v = chunk.reduce((a, b) => a + b, 0) / chunk.length;
    const x0 = ((minutes[i] - from) / (to - from)) * W;
    const w = (step / (to - from)) * W + 0.5;
    const c = v >= 0 ? `rgba(194, 65, 12, ${Math.min(0.9, v * 1.15)})` : `rgba(29, 78, 216, ${Math.min(0.75, -v * 1.2)})`;
    cells.push(<rect key={i} x={x0} y={0} width={w} height={height} fill={c} />);
  }
  return (
    <svg className="chart" viewBox={`0 0 ${W} ${height}`} preserveAspectRatio="none" style={{ height }}>
      {cells}
    </svg>
  );
}

// ---------------- evidence card (chat + evidence panel) ----------------
const SIG_META = {
  heart_rate: { title: 'Heart rate', key: 'hr', color: 'var(--hr)', unit: 'bpm', base: 'hr' },
  skin_conductance: { title: 'Skin conductance', key: 'sc', color: 'var(--sc)', unit: 'µS', base: 'sc' },
  movement: { title: 'Movement', key: 'movement', color: 'var(--mv)', unit: 'm/s²', base: 'movement' },
} as const;

export function EvidenceCard({ type, ep, signals, compact, precedent, frameIndex, atS, onPlay }: { type: CardType; ep: Episode; signals?: DaySignals; compact?: boolean; precedent?: Precedent | null; frameIndex?: number; atS?: number; onPlay?: () => void }) {
  const intoFilm = (sec: number) => `${clockOf(sec)} into the film`;
  if (type === 'clip') {
    const src = atS != null ? cutUrl(ep, 'clip', atS) : ep.clip;
    if (!src) return null;
    const label = atS != null ? `· ${intoFilm(atS)}` : ep.filmPosition ? `· the whole moment, ${clockOf(ep.filmPosition.start_s)}–${clockOf(ep.filmPosition.end_s)}` : '· the whole moment';
    return (
      <div className={`evidence-card frame clip ${compact ? 'compact' : ''}`}>
        <div className="evidence-title">From the film <span className="muted small">{label}</span></div>
        <video className="keyframe-big" src={src} controls preload="metadata" playsInline onPlay={onPlay} />
        <div className="evidence-foot"><SourceTag>Source: the film</SourceTag></div>
      </div>
    );
  }
  if (type === 'frame' && atS != null) {
    return (
      <div className={`evidence-card frame ${compact ? 'compact' : ''}`}>
        <div className="evidence-title">From the film <span className="muted small">· {intoFilm(atS)}</span></div>
        <img className="keyframe-big" src={cutUrl(ep, 'frame', atS)} alt="A still from the film at this point" />
        <div className="evidence-foot"><SourceTag>Source: the film</SourceTag></div>
      </div>
    );
  }
  if (type === 'frame') {
    const frames = ep.keyframes ?? [];
    const k = Math.max(0, Math.min(frames.length - 1, frameIndex ?? 0));
    const f = frames[k];
    if (!f) return null;
    const where = frames.length < 2 ? '' : k === 0 ? 'near the start of this moment' : k === frames.length - 1 ? 'near the end of this moment' : 'in the middle of this moment';
    return (
      <div className={`evidence-card frame ${compact ? 'compact' : ''}`}>
        <div className="evidence-title">From the film {where && <span className="muted small">· {where}</span>}</div>
        <img className="keyframe-big" src={f.src} alt={f.caption ?? 'A still from the film at this moment'} />
        <div className="evidence-foot"><SourceTag>Source: the film</SourceTag></div>
      </div>
    );
  }
  if (type === 'precedent') {
    if (!precedent) return null;
    const m = precedent.moment;
    const day = new Date(`${m.date}T12:00:00`).toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' });
    return (
      <div className={`evidence-card precedent ${compact ? 'compact' : ''}`}>
        <div className="evidence-title">An earlier moment <span className="muted small">· {day}, {m.start}–{m.end}</span></div>
        <p className="precedent-title">{m.title}</p>
        <p className="small muted">Also {describeShared(precedent.shared)}. Then, {precedent.relation}.</p>
        {m.own_words && <blockquote className="small">{m.own_words}</blockquote>}
        <div className="evidence-foot"><SourceTag>Source: your earlier days</SourceTag></div>
      </div>
    );
  }
  if (type === 'checkin' || type === 'night_recall') {
    const r = type === 'checkin' ? ep.checkin : ep.nightRecall;
    return (
      <div className={`evidence-card ${compact ? 'compact' : ''}`}>
        <AffectCard
          title={type === 'checkin' ? 'In the moment' : 'Remembered that night'}
          sub={type === 'checkin' ? 'check-in during this time' : 'end-of-day recall'}
          report={r}
        />
        <div className="evidence-foot">
          <SourceTag>Source: {type === 'checkin' ? 'in-the-moment check-in' : 'end-of-day recall'}</SourceTag>
        </div>
      </div>
    );
  }
  if (!signals) return null;
  const meta = SIG_META[type];
  const a = toMinutes(ep.start);
  const b = toMinutes(ep.end);
  const pad = Math.max(20, Math.round((b - a) * 0.3));
  const s = sliceSignals(signals, a - pad, b + pad);
  const sum = summarizeSignals(ep, signals);
  const stat = type === 'heart_rate' ? sum.heart_rate : type === 'skin_conductance' ? sum.skin_conductance : undefined;
  if (!s[meta.key].some(Number.isFinite)) return null;
  return (
    <div className={`evidence-card ${compact ? 'compact' : ''}`}>
      <div className="evidence-title">
        <span className="swatch" style={{ background: meta.color }} /> {meta.title}
        <span className="muted small"> · {ep.start}–{ep.end}</span>
      </div>
      <LineChart
        minutes={s.minutes}
        values={s[meta.key]}
        from={a - pad}
        to={b + pad}
        color={meta.color}
        baseline={signals.baseline[meta.base].mean}
        highlight={[a, b]}
        height={compact ? 48 : 64}
      />
      <div className="evidence-axis muted small">
        <span>{fromMinutes(a - pad)}</span>
        <span>dashed line = your usual</span>
        <span>{fromMinutes(b + pad)}</span>
      </div>
      {stat && (
        <div className="small">
          Peak {stat.peak} {meta.unit} at {stat.peak_time} · usual {stat.baseline_mean} {meta.unit}
          {type === 'heart_rate' && sum.time_to_settle_minutes != null && <> · settled after ~{sum.time_to_settle_minutes} min</>}
        </div>
      )}
      {type === 'movement' && sum.movement && (
        <div className="small">
          Mostly {sum.movement.level} (mean {sum.movement.mean} {meta.unit})
        </div>
      )}
      <div className="evidence-foot">
        <SourceTag>Source: {signals.simulated ? `${signals.device}, not a body sensor` : `body sensor (${signals.device})`}</SourceTag>
      </div>
    </div>
  );
}
