import type { DaySignals, Episode } from '../../core/types';
import { EvidenceCard, GeneratedTag } from '../parts';

/**
 * Everything the app recorded about the moment, folded away by default.
 * Only rendered after the solo recall (the chat step), so it can't bias it.
 * The agent also shows single cards inline when it refers to them.
 */
export function EvidenceDetails({ ep, signals }: { ep: Episode; signals?: DaySignals }) {
  return (
    <details className="evidence-details">
      <summary>What the app recorded about this moment</summary>
      <div className="evidence-grid">
        <p className="evidence-desc">
          {ep.description} {ep.descriptionGenerated && <GeneratedTag />}
        </p>
        <EvidenceCard type="checkin" ep={ep} compact />
        {ep.nightRecall && <EvidenceCard type="night_recall" ep={ep} compact />}
        {signals && <EvidenceCard type="heart_rate" ep={ep} signals={signals} compact />}
        {signals && <EvidenceCard type="skin_conductance" ep={ep} signals={signals} compact />}
      </div>
    </details>
  );
}
