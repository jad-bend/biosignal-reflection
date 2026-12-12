import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { initMemoryStore } from './core/memoryPalace';
import './ui/styles.css';

// Pilot: with no ?pid the site opens on the participant-ID screen (ui/Entry). With ?pid it loads
// that participant's Memory Palace data strictly: an unknown id goes back to the ID screen instead
// of showing anyone else's day. ?view=researcher opens the researcher page (upload and process a
// study day), ?view=profiles the participant profiles (the baseline survey),
// ?view=console the live console of incoming reflections and the export; ?data=demo the demo data.
const q = new URLSearchParams(location.search);
const researcher = q.get('view') === 'researcher';
const profiles = q.get('view') === 'profiles';
const researcherConsole = q.get('view') === 'console';
const questionnaire = q.get('view') === 'questionnaire';
const forceDemo = q.get('data') === 'demo';
const root = createRoot(document.getElementById('root')!);
const render = (el: React.ReactNode) => root.render(<StrictMode>{el}</StrictMode>);

// Hosted app (server/auth.ts): a participant's link carries an access code (?k=), exchanged once for a cookie and
// then dropped from the address bar; researcher pages ask for the study password.
async function signIn(): Promise<boolean> {
  const k = q.get('k');
  if (k && q.get('pid')) {
    await fetch('/api/auth/participant', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pid: q.get('pid'), k }) }).catch(() => {});
    q.delete('k');
    history.replaceState(null, '', `${location.pathname}?${q}`);
  }
  if (!(researcher || profiles || researcherConsole)) return true;
  const me = await fetch('/api/auth/me').then((r) => r.json()).catch(() => ({ researcher: true }));
  if (me.researcher) return true;
  const { ResearcherLogin } = await import('./ui/ResearcherLogin');
  render(<ResearcherLogin />);
  return false;
}

void signIn().then((ok) => ok && start());

function start() {
if (questionnaire && q.get('pid')) {
  // A participant before their first film: the questionnaire alone (no film data needed yet).
  const pid = q.get('pid')!;
  import('./ui/Questionnaire').then(({ Questionnaire, QuestionnaireDone }) =>
    fetch(`/api/pilot/questionnaire?pid=${encodeURIComponent(pid)}`)
      .then((r) => r.json())
      .then((x: { pid: string; exists: boolean; has_baseline: boolean }) => {
        if (!x.exists) return import('./ui/Entry').then(({ Entry }) => render(<Entry error={`We couldn't find “${pid}”. Check the ID you were given, or ask the researcher.`} />));
        if (x.has_baseline) return render(<QuestionnaireDone />);
        render(<Questionnaire pid={x.pid} onDone={() => render(<QuestionnaireDone />)} />);
      }),
  );
} else if (researcherConsole) {
  import('./ui/ResearcherConsole').then(({ ResearcherConsole }) => render(<ResearcherConsole />));
} else if (profiles) {
  import('./ui/ResearcherProfiles').then(({ ResearcherProfiles }) => render(<ResearcherProfiles />));
} else if (researcher) {
  import('./ui/ResearcherUpload').then(({ ResearcherUpload }) => render(<ResearcherUpload />));
} else if (!forceDemo && !q.get('pid')) {
  import('./ui/Entry').then(({ Entry }) => render(<Entry />));
} else {
  initMemoryStore({ pid: q.get('pid'), forceDemo, ds: q.get('ds'), strict: true })
    .then(async (src) => {
      if (src.missingParticipant) {
        // Registered, but no film processed yet: the questionnaire if it's still to do, else a note to come back later.
        const reg = await fetch(`/api/pilot/questionnaire?pid=${encodeURIComponent(src.missingParticipant)}`)
          .then((r) => (r.ok ? r.json() : null)).catch(() => null) as { pid: string; exists: boolean; has_baseline: boolean } | null;
        if (reg?.exists && !reg.has_baseline) {
          const { Questionnaire, QuestionnaireDone } = await import('./ui/Questionnaire');
          return render(<Questionnaire pid={reg.pid} onDone={() => render(<QuestionnaireDone />)} />);
        }
        if (reg?.exists) {
          const { QuestionnaireDone } = await import('./ui/Questionnaire');
          return render(<QuestionnaireDone />);
        }
        const { Entry } = await import('./ui/Entry');
        return render(<Entry error={`We couldn't find “${src.missingParticipant}”. Check the ID you were given, or ask the researcher.`} />);
      }
      const { App } = await import('./ui/App');
      // Pilot: someone with no questionnaire on file (in-app or imported from Qualtrics) answers it first, once.
      // ?questionnaire=0 skips the check (researchers trying things out).
      const pid = q.get('pid');
      if (src.datasetKey === 'pilot' && pid && q.get('questionnaire') !== '0') {
        const need = await fetch(`/api/pilot/questionnaire?pid=${encodeURIComponent(pid)}`)
          .then((r) => (r.ok ? r.json() : null))
          .then((x: { has_baseline?: boolean } | null) => x != null && !x.has_baseline)
          .catch(() => false);
        if (need) {
          const { Questionnaire } = await import('./ui/Questionnaire');
          return render(<Questionnaire pid={pid} onDone={() => render(<App />)} />);
        }
      }
      render(<App />);
    });
}
}
