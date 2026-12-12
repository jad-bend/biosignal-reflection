import { useRef } from 'react';
import type { Orchestrator } from '../../core/orchestrator';
import type { DaySignals, Episode } from '../../core/types';
import { EvidenceCard } from '../parts';
import { SyncedClip, useClipSync } from './ClipSync';
import { CurveChart, Legend, revealSeries } from './Curves';

/**
 * Pilot condition B ('self'): no guide. In place of the conversation, the person re-watches the
 * moment and looks at the same evidence the guide can bring up (the clip, stills, heart rate,
 * their check-in), on their own and in any order. Time here and clip plays are logged.
 */
export function SelfReview({ orch, ep, signals, onChange }: { orch: Orchestrator; ep: Episode; signals?: DaySignals; onChange: () => void }) {
  const s = orch.session;
  const t0 = useRef(Date.now());
  const plays = useRef<Array<{ what: string; ts: string }>>([]);
  const played = (what: string) => {
    plays.current.push({ what, ts: new Date().toISOString() });
    if (what === 'clip') orch.logClipPlay();
  };
  const frames = ep.keyframes ?? [];
  const sync = useClipSync(ep);
  const seek = (f: number) => {
    plays.current.push({ what: `chart_seek:${f.toFixed(3)}`, ts: new Date().toISOString() });
    sync.seek(f);
  };

  const done = () => {
    orch.finishSelfReview({
      time_ms: Date.now() - t0.current,
      clip_plays: plays.current.filter((p) => p.what === 'clip').length,
      plays: plays.current,
    });
    onChange();
  };

  return (
    <div className="chat self-review">
      <div className="chat-head">
        {s.sketch_before && s.body_curve && (
          <>
            <CurveChart
              ep={ep}
              series={revealSeries(orch)}
              usual={s.body_curve_meta?.usual}
              shade={{ sketch: s.sketch_before, body: s.body_curve, largest: s.divergence_before?.largest_divergence }}
              height={132}
              hover={!!ep.clip}
              playhead={ep.clip ? sync.at : null}
              onSeek={ep.clip ? seek : undefined}
              label="Your sketch and your body's record"
            />
            <Legend series={revealSeries(orch)} />
          </>
        )}
        {/* Re-watching is the condition: the clip of the whole moment, right under the chart and on its timeline.
            Stills only stand in when there is no clip (a day processed before clips existed: process it again). */}
        {ep.clip && (
          <div className="pinned-clip">
            <SyncedClip src={ep.clip} sync={sync} onPlay={() => played('clip')} />
          </div>
        )}
      </div>

      <div className="messages">
        <section className="step">
          <h2 className="step-title">Look back at this moment</h2>
          <p className="lede">
            Watch it again and look at what was recorded while you watched. Take as long as you like, in any order.
            When you are done, you will describe the moment again.
          </p>
        </section>
        {!ep.clip && frames.map((_, i) => <EvidenceCard key={i} type="frame" ep={ep} signals={signals} frameIndex={i} />)}
        {signals && <EvidenceCard type="heart_rate" ep={ep} signals={signals} />}
        {ep.checkin && <EvidenceCard type="checkin" ep={ep} signals={signals} />}
      </div>

      <div className="chat-foot">
        <div className="step-actions center">
          <button className="btn primary" onClick={done}>Ready to remember it again →</button>
        </div>
      </div>
    </div>
  );
}
