# Film Clock

A Chrome extension for recording a film session in any browser tab (Netflix, YouTube, any streaming site). Biosignal Live records the body signals; Film Clock records where the film is and the viewer's 1–7 answers. Both use this computer's clock (unix ms), so the export lines them up on film time.

## Files

| File | What it does |
|---|---|
| `extension/film-clock/manifest.json` | Manifest V3. Runs `content.js` in every page and frame, except the app's own pages on localhost:5173 |
| `extension/film-clock/content.js` | Finds the film (the largest visible video at least 5 min long) and reports its time every second and on play, pause, seek and buffering. Shows the questions over the film, full screen included (a top-layer popover), and handles the Q / X / T keys |
| `extension/film-clock/background.js` | Forwards those reports to the local server. The badge shows ● following, ‖ paused, ! server down |
| `extension/film-clock/popup.html`, `popup.js` | The panel: participant ID, film title, how often to ask. Start, 5-minute rest, status (film time, answers, Biosignal Live heart rate), end, export |
| `server/stream.ts` | The recorder. `POST /api/stream/clock` takes the reports. `GET`/`POST /api/stream/session` start, check and end a session. Writes `data/viewings/<id>.json` while the session runs, and every report to `data/stream-clock/<date>.jsonl` |
| `server/export.ts` | `POST /api/export {pid, viewing_id?}` writes `data/exports/<pid>_<film>_<time>/` plus a zip: the session log, a copy of the overlapping Biosignal Live recording, and `aligned/heart_rate.csv`, `self_report.csv`, `film_events.csv` with `film_s` on every row. The window starts at the 5-minute rest when one was taken (`phase` = `rest` in `heart_rate.csv`) |
| `server/biosignal.ts` | Reads Biosignal Live's recordings in `~/BiosignalLive/recordings/<pid>/` (set `BIOSIGNAL_LIVE_DIR` to read another folder) and its live status |
| `src/core/viewing.ts` | The session log format (`ViewingLog`) and film-time ↔ clock helpers |

## Running it

1. Run `npm install`, then `npm run dev`. The server must run on port 5173, because the extension talks to `http://localhost:5173`.
2. In Chrome, go to `chrome://extensions`, turn on Developer mode, click **Load unpacked** and choose `extension/film-clock`.
3. Start Biosignal Live with ratings off: `python -m biosignal_live --rating-every 0`. All the 1–7 questions come from Film Clock.

Keys on the film's page: **Q** marks a moment and asks the two 1–7 questions about it. **1–7** answers (twice: pleasantness, then excitement). **X** skips. **T** shows or hides the status box. A question left open for 45 s is logged as missed. An answered mark in the last minute stands in for the next scheduled question.

Participant data (`data/viewings/`, `data/stream-clock/`, `data/exports/`) is in `.gitignore` and must not be committed.
