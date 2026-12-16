# Pilot study data

The data from our pilot, December 11–13, 2026: 3 participants (the three authors, who agreed to share it), 3 films, and 25 reflections. The study design is in the [top-level README](../../README.md#study-design).

| Path | What it holds |
|---|---|
| `sessions/` | One JSON file per reflection (25: JAD 8, HYUNG 8, MANASI 9) |
| `days/<PID>/<date>.json` | One processed upload of films per participant: the film moments, per-second signals, check-ins and the per-minute emotion estimates |
| `profiles/<PID>.json` | The baseline survey, the agent's user model and its earlier versions |
| `manifest.json` | Dataset description, read by the app |

## Sessions

Each session is one moment, reflected on in one condition. `review_mode` says which: `agent` (agent-guided, 13 sessions) or `self` (look back alone, 12 sessions).

**Recall, before and after:**
- `sketch_before`, `sketch_after`: the calm → excited sketch, as points over the moment.
- `description_before`, `description_after`: what the person wrote.
- `details_before`, `details_after`: counts of specific details in the description.
- `accuracy_before`, `accuracy_after`: each sketch's gap to the body record.
- `accuracy_change.overall`: how much closer the second sketch came. Positive means closer.

**Body record:**
- `body_curve`: heart rate over the moment.
- `emotion_curves`: the arousal and valence estimates.

**Ratings:**
- `recall_ratings`: the 7-point ratings after the reveal, after the condition step, and after the redraw.
- `trust_choice`, `trust_choice_after`: the trust question at the reveal and at the end.

**Agent condition:**
- `turns`: the conversation. Each turn records the agent's `tool_calls`, `evidence_cards`, `turn_plan` and `check`.
- `insight`: the hunch the agent saved afterwards.
- `user_model_seen`: the user model version the agent read.
- `api_transcript`: the raw model calls.

**Moment choice:**
- `pick`: the moment the agent suggested and why.
- `precedent`: the earlier moment offered for comparison.

All sessions used prompts `v0.9` and `gpt-5.5`.

## Known issues

- **MANASI's first descriptions are not her own.** A bug prefilled `description_before` with the system's scene summary, so her before/after recall comparison is invalid. Her sketches, ratings and conversations are unaffected. We left her out of the detail and recall-change analyses.
- **Two viewings were watched but never processed:** MANASI's *The Deadly Companion* and HYUNG's *The Bird with the Crystal Plumage*. No reflections exist for them.
- **JAD's and HYUNG's *Charade* is stored under 2026-12-11.** It was watched on December 12 but uploaded with the first film.
- **Removed before publishing:** the survey answers on life context and topics to avoid. They are gone from the profiles and from the sessions where the agent read or quoted them. Quoted text is marked `[removed: …]`. The agent saw these answers when it picked moments, so a few pick reasons are redacted.

## Not included

- The Zoom recordings (faces) and the film files.
- The stills and clips the agent showed.
- The emotion model weights (see the [top-level README](../../README.md#reproduce)).
