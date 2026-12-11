import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { initMemoryStore } from './core/memoryPalace';
import './ui/styles.css';

// Pilot: with no ?pid the site opens on the participant-ID screen (ui/Entry). With ?pid it loads
// that participant's Memory Palace data strictly: an unknown id goes back to the ID screen instead
// of showing anyone else's day. ?view=researcher opens the researcher page (upload and process a
// study day), ?view=profiles the participant profiles (the baseline survey); ?data=demo the demo data.
const q = new URLSearchParams(location.search);
const researcher = q.get('view') === 'researcher';
const profiles = q.get('view') === 'profiles';
const forceDemo = q.get('data') === 'demo';
const root = createRoot(document.getElementById('root')!);
const render = (el: React.ReactNode) => root.render(<StrictMode>{el}</StrictMode>);

if (profiles) {
  import('./ui/ResearcherProfiles').then(({ ResearcherProfiles }) => render(<ResearcherProfiles />));
} else if (researcher) {
  import('./ui/ResearcherUpload').then(({ ResearcherUpload }) => render(<ResearcherUpload />));
} else if (!forceDemo && !q.get('pid')) {
  import('./ui/Entry').then(({ Entry }) => render(<Entry />));
} else {
  initMemoryStore({ pid: q.get('pid'), forceDemo, ds: q.get('ds'), strict: true })
    .then(async (src) => {
      if (src.missingParticipant) {
        const { Entry } = await import('./ui/Entry');
        return render(<Entry error={`We couldn't find “${src.missingParticipant}”. Check the ID you were given, or ask the researcher.`} />);
      }
      const { App } = await import('./ui/App');
      render(<App />);
    });
}
