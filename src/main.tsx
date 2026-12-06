import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { initMemoryStore } from './core/memoryPalace';
import './ui/styles.css';

// Load the participant's Memory Palace data (or the demo data) before the app reads the store.
// ?view=researcher opens the field-study researcher view instead of the participant's day view.
const q = new URLSearchParams(location.search);
const researcher = q.get('view') === 'researcher';
initMemoryStore({ pid: q.get('pid'), forceDemo: q.get('data') === 'demo', ds: q.get('ds') ?? (researcher ? 'study' : null) })
  .then(() => (researcher ? import('./ui/ResearcherView').then((m) => m.ResearcherView) : import('./ui/App').then((m) => m.App)))
  .then((Root) =>
    createRoot(document.getElementById('root')!).render(
      <StrictMode>
        <Root />
      </StrictMode>,
    ),
  );
