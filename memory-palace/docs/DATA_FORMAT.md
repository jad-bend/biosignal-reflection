# Memory Palace data format

Everything the UI shows is one of two things: a **file dataset** (converted from some source:
DAPPER today via `memory-palace/dapper/export_palace.py`, glasses/watch datasets later) or a **live recording**
(written by a connected device). Both are served to the UI as the same *day* document.

Only a handful of fields are required. Every modality (video, audio, any biosignal) is optional,
and the UI hides whatever is missing.

## Layout

```
data/datasets/<dataset-id>/
  manifest.json
  days/<YYYY-MM-DD>.json          one file per local calendar day
  media/...                       anything a day file references (images, video, audio)
data/recordings/<source>/<YYYY-MM-DD>.csv    live device recordings: t_unix,signal,value
```

To add a dataset, write a converter that produces this layout. Nothing needs registering:
the server lists every `data/datasets/*/manifest.json` at request time.

## manifest.json

```jsonc
{
  "id": "my-dataset",                    // = folder name
  "name": "Ego4D sample (converted)",    // shown in the dataset picker
  "description": "...",
  "synthetic": false,
  "tz_offset_min": -300,                 // default UTC offset of the days
  "devices": [{"kind": "glasses", "streams": ["camera", "microphone"]}],
  "signals": ["hr"],                     // informational
  "days": [{"date": "2026-11-19", "label": "optional day title", "episodes": 13}]
}
```

`days` may be omitted; the server then lists `days/*.json`.

## Day document (`days/<date>.json`)

All times are **unix seconds** (UTC epoch). `tz_offset_min` says how to display them, so a day
recorded in Boston reads the same wherever the browser is.

```jsonc
{
  "date": "2026-11-19",                  // required
  "day_start": 1763528400,               // required: unix time of local midnight
  "tz_offset_min": -300,                 // required
  "label": "An ordinary lab day",        // optional
  "episodes": [ /* Episode, sorted by start; may overlap (the timeline stacks them into rows) */ ],
  "signals":  { /* id -> Signal; may be {} */ },
  "annotations": [ /* optional context bands */ ]
}
```

### Episode

| field | required | notes |
|---|---|---|
| `id` | yes | unique and stable, e.g. `2026-11-19-e03` |
| `start`, `end` | yes | unix seconds |
| `title` | yes | short, shown on the timeline block |
| `summary` | | one or two sentences |
| `category` | | `work learning social outdoors meal leisure rest exercise home commute errand`; anything else is drawn in neutral grey. `exercise` makes the emotion indicator read raised HR as exertion, not stress |
| `location` | | `{ "name": "...", "kind": "cafe" }` |
| `people` | | `[{ "name": "Jordan", "relation": "friend" }]` |
| `tags` | | `["coffee"]` (`"exercise"` in tags also marks physical activity) |
| `video` | | `{ "src": "media/clip.mp4" or null, "keyframes": [{ "t", "src", "caption", "objects": [] }] }` |
| `audio` | | `{ "src": "media/clip.m4a" or null, "transcript": [{ "t", "speaker", "text" }], "events": [{ "t", "label", "confidence" }], "loudness_db": { "t0", "dt", "values": [] } }` |
| `self_report` | | `{ "valence": -1..1, "note": "..." }`: the only source of pleasant/unpleasant |

`src` paths are relative to the dataset folder (served from `/api/datasets/<id>/media/...`);
absolute `http(s):` URLs also work. If `video.src` is set, the drawer shows a player instead of
the keyframe viewer, and playback drives the shared playhead. The speaker `"You"` is highlighted
as the wearer.

### Signal

```jsonc
"hr": { "label": "Heart rate", "unit": "bpm", "source": "PPG", "samples": [[1763540000, 72.5], ...] }
```

`samples` is `[[t_unix, value], ...]` sorted by time. Any cadence works. Gaps (more than ~3.5x
the typical spacing) are drawn as breaks. Known ids get fixed colors and emotion weights: `hr`,
`hrv` (RMSSD, ms), `spo2` (%), `temp` (skin, degC). Any other id (`eda`, `resp`, ...) still
gets its own lane, using its `label` and `unit`.

### Annotation

```jsonc
{ "start": 1763528400, "end": 1763553000, "label": "Asleep", "kind": "sleep" }   // shaded band
{ "start": ..., "end": ..., "label": "Ring charging", "kind": "gap" }            // hatched, "no data"
```

## Emotion indicator (computed in the browser)

There is no emotion field to provide: it is derived from the day.

- **Baseline:** per signal, the median and MAD-scaled spread of the samples taken while awake
  (outside `sleep` annotations and exercise episodes). It needs at least 30 minutes of data.
- **Arousal (-1 calm .. +1 activated):** `tanh` of a weighted z-score: HR up (0.5), HRV down
  (0.35), skin temperature down (0.15). Only the signals that are present count.
- **Valence:** only from `self_report.valence`. Physiology alone doesn't tell pleasant from
  unpleasant.
- **Label:** a circumplex quadrant (Excited, Stressed, Calm, Low, ...), or arousal-only
  (Engaged, Relaxed, ...) without a self-report, or "Physical exertion" for exercise.
- **Confidence:** drops with partial coverage or a single signal.

## Datasets with many participants

If the manifest has a `participants` list, each day file lives at
`days/<participant>/<YYYY-MM-DD>.json` and the API takes `?participant=<id>`; the UI shows a
participant picker. Manifest entry: `{"id": "1001", "batch": 1, "has_physio": true, "days": [{"date": ..., "label": ...}]}`.

## Optional episode fields used by DAPPER

| field | notes |
|---|---|
| `source` | `drm` (recalled + in-the-moment check-in), `drm_unmatched` (recalled only), `esm_only` (check-in, not recalled). Drawn solid / grey / dashed on the timeline |
| `source_label` | human-readable form of `source` |
| `emotion_momentary`, `emotion_recalled` | `{valence, arousal (1-5), pa, na (1-5 means), panas: {item: 1-5}}`; either may be null |
| `recall_gap` | recalled minus momentary: `{valence, arousal, pa, na, panas, amplified_negative, amplified_arousal, softened, dampened_arousal}` |
| `physio` | window features: coverage, HR mean/sd/max and delta vs day median, skin conductance mean/slope/response count, movement, `exertion` |
| `summary_synthetic` | true when `summary` was generated rather than written by the person |
| `alone`, `activity` | context from the check-in |

Signals may also include `eda` (skin conductance, uS) and `motion` (movement, m/s^2). Skin
conductance adds to the arousal estimate; measured exertion (`physio.exertion`) marks an episode as
physical activity.

## Building DAPPER

```
python tools/build_dapper.py
```

Runs the pipeline in `memory-palace/dapper/` (inspect, clean, window features, ESM-DRM matching, episodes,
validation) and rewrites `data/datasets/dapper/`.

## Pilot: movie-watching days

The pilot dataset (`data/datasets/pilot/`, written by `memory-palace/tools/process_pilot_day.py` from what
researchers upload, see [PILOT.md](PILOT.md); synthetic stand-in `pilot-demo` from
`memory-palace/tools/make_pilot_demo.py`) uses the same layout with a two-level memory hierarchy:

| field | on | notes |
|---|---|---|
| `level` | episode | `"container"` for a whole film, `"event"` for an emotional event inside it. Containers show on the timeline but are never reflected on; only events are. |
| `parent` | event | the film's episode id |
| `film` | both | `{ "title", "year", "source": "public-domain" \| "movienet", "masked": bool }`; `masked` = a copyrighted film: no frame of it is kept or sent (nothing of the shared screen is) |
| `emotion_momentary` | event | the labels taken while watching: `{ "valence": 1..5, "arousal": 1..5 }` (`pa`/`na` may be left out) |
| `audio.transcript` | event | what the participant said, from a recording of the participant alone (a webcam), speaker `"You"` |
| `film_position` | event | where the film was at the event's start and end, in seconds: `{ "start_s", "end_s" }` (the event's `start`/`end` are clock time; pauses and skips separate the two) |
| `video.keyframes` | event | frames of the film, from its own video if it was uploaded, or else from the screen recording, cropped to the film; public-domain films only |
| `processing_note` | event | for researchers: the evidence the event was emotional for this participant (ratings, heart rate, face, words). Not shown in the app |
| `film.movienet_id` | both | the MovieNet (IMDb) id, entered by the researcher or read from the MovieNet files |
| `film.genres`, `film.director`, `film.characters` | both | copyrighted films with MovieNet data: from MovieNet's meta file; `characters` is `[{ "name", "actor" }]` |
| `film.video_file`, `film.offset_s` | both | the public-domain film's own video, if uploaded; the time offset set on the upload page (video or MovieNet time = film position + offset) |
| `film_scene` | event | the film card for the event, film data only: `{ "story": [paragraphs], "characters": [names], "source": "movienet" }` (MovieNet's synopsis of the scenes that played), or for public-domain films `{ "screen": [frame descriptions], "dialogue": [lines], "source": "screen" }` |
| `film.overview` | both | MovieNet's overview of the film |
| `reaction` | event | the participant's own reaction during the event: `said` and `face` (`[{t, text}]`), `heard` (the room's mixed sound), `ratings` (`[{t, valence, arousal, source}]`), `heart_rate` (`{mean, peak, peak_t, day_median, z}`), `arousal_estimate` (`{arousal_mean, arousal_peak, peak_t, minutes}`), `mismatches` (as below). For the reflection agent; not shown in the app |
| `film.host`, `film.duration_s`, `film.viewing_id` | both | from the viewing export: the site the film played on, its full length, the export's id |

The processed day (`memory-palace/tools/process_pilot_day.py`) also carries `labels` (every rating, on 1–5,
with its unix time `t` and `source`: `mark` for a moment the participant marked, `asked` when the watcher asked)
and `processing` (models used, the viewings, and each recording's start time, where it came from and what its
sound holds, with `participant_tile` `[x, y, w, h]` where Zoom put the participant's video, if it did).

Signals: `hr` (and `motion`) from the Galaxy Watch, as for any dataset.

`emotion_est` (when the emotion model weights are present): `{ "samples": [[t, arousal 1-5, valence 1-5]], "minutes",
"window_s": 300, "step_s": 60, "calibration", "ppg_channels", "model", "accuracy", "note" }`, one estimate per minute
from the PPG (each covers the 5 minutes before `t`). With the general models valence is kept for completeness; it is at
chance and unused. A participant with their own models (`data/models/emotion/personal/<PID>/{arousal,valence}_7class.lr.json`,
made by `tools/personalize_emotion.py`; the ID is matched uppercased) gets estimates from those instead, run one film at a
time and normalised as each model was trained (`meta.norm_mode`: `baseline` centres on the film's resting baseline, `day`
on the recording), and then `personal_model: {pid, models: {arousal|valence: {variant, method, test, labels, films}}, plain}`,
`per_film: [{film, minutes, baseline, normalised, calibration}]`, `model.<k>.file: personal/<PID>/<file>` and
`accuracy.<k>` from the held-out test on their own ratings; the app then shows valence too. The general-model ridge
adjustment (`personal`, `general_arousal`) is skipped for them.
`mismatches`: `[{ t, episode_id, kind: "rated aroused, body calm" | "rated calm, body aroused", source, rated: {arousal, valence},
body: {hr_z, arousal_est, arousal_est_vs_day}, agree }]`, ratings at one end of the scale while the body sat at the
other (`agree` 2: heart rate and the estimate both).

Manifest `reflect` sets which moments can be reflected on and how the body curve is smoothed, since film
events are much shorter than everyday moments: `{ "min_minutes": 4, "max_minutes": 30, "smoothing_min": 3, "awake_hours": [0, 24] }`
(defaults otherwise: 15–120 min, 7 min, 07:00 to 23:00). `awake_hours` are the hours whose heart rate sets the
participant's usual level; the pilot counts the whole day, since films are often watched late.

`profiles/<participant>.json`: what the researchers know about the participant, used in all their sessions (and
`insights`: `[{insight, their_words, about, date, episode_id, session_id, saved_at}]`, one per reflection, written by
the reflection agent):
`summary` (their own notes) and, from the baseline survey (`pilot/survey.py`, docs/PILOT.md), `baseline`
(`personality`, `emotion_regulation`, `immersion`, each with its instrument and scale; `life_context`;
`avoid_topics`; the item answers; the source response) with the scores flat in `traits`, e.g.
`{ "summary": "...", "baseline": {...}, "traits": { "extraversion": 3.5, "suppression": 4.25, "fantasy": 2.1 } }`.
The pick agent reads it when choosing moments; the participant never sees it.
