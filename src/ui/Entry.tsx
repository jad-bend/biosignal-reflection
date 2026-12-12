/**
 * Pilot entry: the first screen. The participant types the ID they were given; it is looked up
 * (case-insensitive) in the pilot dataset and the app reloads into their data. Nothing about
 * other participants is shown or sent: an unknown ID just says so.
 */
import { useEffect, useState } from 'react';
import { findParticipant, palaceDatasets, pilotDataset } from '../core/memoryPalace';

export function Entry({ error }: { error?: string }) {
  const [id, setId] = useState('');
  const [msg, setMsg] = useState(error ?? '');
  const [busy, setBusy] = useState(false);
  // Hosted app: an access code with the ID (it is also in their link, which signs them in without typing it).
  const [needCode, setNeedCode] = useState(false);
  const [code, setCode] = useState('');
  useEffect(() => {
    fetch('/api/auth/me').then((r) => r.json()).then((m) => setNeedCode(!!m.required && !m.researcher && !m.participant)).catch(() => {});
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!id.trim() || busy) return;
    setBusy(true);
    setMsg('');
    if (needCode) {
      const r = await fetch('/api/auth/participant', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pid: id.trim(), k: code.trim() }) }).catch(() => null);
      if (!r?.ok) {
        setBusy(false);
        return setMsg('That ID and code do not match. Use the link you were given, or ask the researcher.');
      }
    }
    const q = new URLSearchParams(location.search);
    const ds = q.get('ds') ?? pilotDataset(await palaceDatasets());
    const found = ds ? await findParticipant(ds, id) : null;
    setBusy(false);
    if (!ds) return setMsg("The study data isn't available on this computer yet. Please let the researcher know.");
    if (!found) {
      // Registered but no film processed yet: the questionnaire first, or a note that the film isn't ready.
      const reg = await fetch(`/api/pilot/questionnaire?pid=${encodeURIComponent(id.trim())}`).then((r) => (r.ok ? r.json() : null)).catch(() => null) as
        { pid: string; exists: boolean; has_baseline: boolean } | null;
      if (reg?.exists && !reg.has_baseline) {
        location.search = new URLSearchParams({ view: 'questionnaire', pid: reg.pid }).toString();
        return;
      }
      if (reg?.exists) return setMsg("You're all set. Your film isn't ready to look back on yet: the researcher will let you know when it is.");
      return setMsg(`We couldn't find “${id.trim()}”. Check the ID you were given, or ask the researcher.`);
    }
    q.set('pid', found);
    q.set('ds', ds);
    location.search = q.toString();
  };

  return (
    <div className="app">
      <div className="topbar">
        <div className="brand">Film&nbsp;Study</div>
      </div>
      <main className="landing">
        <form className="landing-card" onSubmit={submit}>
          <h1 className="step-title">Welcome</h1>
          <p className="lede">Enter the participant ID you were given to start.</p>
          <label className="field">
            <span>Participant ID</span>
            <input autoFocus value={id} onChange={(e) => setId(e.target.value)} autoComplete="off" spellCheck={false} aria-invalid={!!msg} />
          </label>
          {needCode && (
            <label className="field">
              <span>Access code</span>
              <input value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" spellCheck={false} />
            </label>
          )}
          {msg && <p className="form-error" role="alert">{msg}</p>}
          <div className="step-actions">
            <button className="btn primary" type="submit" disabled={!id.trim() || busy}>{busy ? 'Checking…' : 'Continue'}</button>
          </div>
        </form>
      </main>
    </div>
  );
}
