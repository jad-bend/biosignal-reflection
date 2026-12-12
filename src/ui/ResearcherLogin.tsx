/** Researcher sign-in for the hosted app (server/auth.ts): the study password, then the page reloads. */
import { useState } from 'react';

export function ResearcherLogin() {
  const [pw, setPw] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    const r = await fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: pw }) }).catch(() => null);
    setBusy(false);
    if (r?.ok) location.reload();
    else setMsg('That password is not right.');
  };
  return (
    <div className="app">
      <div className="topbar"><div className="brand">Film&nbsp;Study</div></div>
      <main className="landing">
        <form className="landing-card" onSubmit={submit}>
          <h1 className="step-title">Researchers</h1>
          <label className="field">
            <span>Study password</span>
            <input type="password" autoFocus value={pw} onChange={(e) => setPw(e.target.value)} />
          </label>
          {msg && <p className="form-error" role="alert">{msg}</p>}
          <div className="step-actions"><button className="btn primary" type="submit" disabled={!pw || busy}>Sign in</button></div>
        </form>
      </main>
    </div>
  );
}
