import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { initMemoryStore } from './core/memoryPalace';
import './ui/styles.css';

// Load the participant's Memory Palace data (or the demo data) before the app reads the store.
const q = new URLSearchParams(location.search);
initMemoryStore({ pid: q.get('pid'), forceDemo: q.get('data') === 'demo', ds: q.get('ds') })
  .then(() => import('./ui/App'))
  .then(({ App }) =>
    createRoot(document.getElementById('root')!).render(
      <StrictMode>
        <App />
      </StrictMode>,
    ),
  );
