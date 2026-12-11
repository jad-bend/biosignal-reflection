/**
 * Pilot entry: the first screen. The participant types the ID they were given; it is looked up
 * (case-insensitive) in the pilot dataset and the app reloads into their data. Nothing about
 * other participants is shown or sent: an unknown ID just says so.
 */
import { useState } from 'react';
import { findParticipant, palaceDatasets, pilotDataset } from '../core/memoryPalace';

export function Entry({ error }: { error?: string }) {
  const [id, setId] = useState('');
  const [msg, setMsg] = useState(error ?? '');
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!id.trim() || busy) return;
    setBusy(true);
    setMsg('');
    const q = new URLSearchParams(location.search);
    const ds = q.get('ds') ?? pilotDataset(await palaceDatasets());
    const found = ds ? await findParticipant(ds, id) : null;
    setBusy(false);
    if (!ds) return setMsg("The study data isn't available on this computer yet. Please let the researcher know.");
    if (!found) return setMsg(`We couldn't find “${id.trim()}”. Check the ID you were given, or ask the researcher.`);
    q.set('pid', found);
    q.set('ds', ds);
    location.search = q.toString();
  };

  return (
    <div className="app">
      <div className="topbar">
        <div className="brand">Memory&nbsp;Palace</div>
      </div>
      <main className="landing">
        <form className="landing-card" onSubmit={submit}>
          <h1 className="step-title">Welcome</h1>
          <p className="lede">Enter the participant ID you were given to start.</p>
          <label className="field">
            <span>Participant ID</span>
            <input autoFocus value={id} onChange={(e) => setId(e.target.value)} autoComplete="off" spellCheck={false} aria-invalid={!!msg} />
          </label>
          {msg && <p className="form-error" role="alert">{msg}</p>}
          <div className="step-actions">
            <button className="btn primary" type="submit" disabled={!id.trim() || busy}>{busy ? 'Checking…' : 'Continue'}</button>
          </div>
        </form>
      </main>
    </div>
  );
}
