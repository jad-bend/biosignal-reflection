# Memory Palace: the data add-on

This folder handles the data side of Biosignal Reflection. It turns raw recordings into **episodes**, each annotated with **biosignals**, in the format the reflection app reads ([docs/DATA_FORMAT.md](docs/DATA_FORMAT.md)). The reflection app at the repo root is the only UI.

| Part | What it does |
|---|---|
| `dapper/` | DAPPER pipeline: raw Synapse downloads → cleaned check-ins, end-of-day recall and wristband signals → episodes → the dataset in `data/datasets/dapper/` |
| `palace/` | Data service (`python -m palace`, port 8770): REST over the datasets, plus the SY15-B ring (live heart rate over WebSocket, recorded to `data/recordings/ring/`) |
| `tools/build_dapper.py` | Runs the whole DAPPER pipeline |
| `egolife/`, `tools/build_egolife.py` | EgoLife: one person-day of egocentric video → episodes (with keyframes and what was said) and simulated body signals → `data/datasets/egolife/` |
| `pilot/`, `tools/process_pilot_day.py`, `tools/pull_watch.py`, `watch-app/` | Pilot: a participant's study day (one viewing export per film, with Biosignal Live's heart rate and the ratings; the Zoom recording; optionally a webcam and the `watch-app/` Wear OS logger), uploaded on the site's researcher page → static scripts (`pilot/viewing.py`: data streams; `pilot/zoom.py`: Zoom's timestamp, the participant's thumbnail and the sound cut out) → film events (OpenAI: speech-to-text, face descriptions, events), keyframes, what the participant said and real watch signals → `data/datasets/pilot/`. Runbook: [docs/PILOT.md](docs/PILOT.md) |
| `tools/make_pilot_demo.py` | Synthetic pilot days (`data/datasets/pilot-demo/`) for developing the flow |
| `tests/` | pytest: pipeline units, dataset store and API, ring adapter (against ring-re's fake ring) |

The reflection app reads `data/datasets/<dataset>/` directly (`server/palace.ts`) and maps it with `src/core/palace.ts`. So `npm run dev` is all it needs, and the Python service only has to run for the ring.

## Setup

```powershell
cd memory-palace
python -m venv .venv
.venv\Scripts\python -m pip install -e ".[dev,dapper]"
.venv\Scripts\python -m pytest
```

## Data

Everything lives in the repo's `data/` folder, which is gitignored except for `data/samples/` (set `PALACE_DATA_DIR` to use another folder):

```
data/samples/dapper-sample/   committed: 3 participants copied verbatim from the export (tools/make_samples.py)
data/dapper/                  DAPPER: Synapse zips (never modified), extracted/, interim/, processed/, reports/
                              (DAPPER_DIR to keep these elsewhere)
data/datasets/dapper/         the episodes the app reads: manifest.json + days/<participant>/<date>.json
data/recordings/ring/         live ring recordings, one CSV per day, + logs/
data/user-memories/dapper/    "Save to Memory Palace": the person's own description and sketch, per participant
data/sessions/                reflection session logs (written by the reflection app)
```

Build DAPPER once, after placing the Synapse downloads in `data/dapper/`:

```powershell
.venv\Scripts\python tools\build_dapper.py        # ~4 min; --skip-physio reuses the cleaned physiology
```

The build replaces `data/datasets/dapper/` completely. That's why saved memories live in `data/user-memories/`.

To refresh the committed sample after a rebuild, or to pick other participants (each must have wristband data), run:

```powershell
.venv\Scripts\python tools\make_samples.py                          # 1001, 2026, 3002: one per cohort week
.venv\Scripts\python tools\make_samples.py --participants 1001,2026
```

The app uses `data/datasets/dapper/` when it's built and falls back to the sample otherwise.

### DAPPER

Shui et al. (2021), *A dataset of daily ambulatory psychological and physiological recording for emotion research*, Scientific Data 8:161 (doi:10.1038/s41597-021-00945-4). It covers 142 students over 5 weekdays:
- in-the-moment check-ins (ESM);
- end-of-day recall of the day's events (DRM);
- for 87 of them, a wristband recording heart rate, skin conductance and movement.

**Access:** the dataset is open access on Synapse (syn22418021; no access requirements) and was shared with the participants' consent. It carries no formal licence, so cite the paper and don't try to re-identify anyone. Only the 3-participant sample is committed; the full dataset stays local.

Each episode is one of three kinds:
- a recalled event matched to an overlapping check-in (`drm`), so it has both ratings and the recall gap;
- a recalled event with no check-in (`drm_unmatched`);
- a check-in that was not recalled (`esm_only`).

The one-line descriptions are generated from place, people, activity and time only (the original texts were withheld), and never encode the emotion. Read `data/dapper/reports/discrepancies.md` before relying on the numbers.

### EgoLife

[EgoLife](https://egolife-ai.github.io/) (Yang et al. 2025, [arXiv:2503.03803](https://arxiv.org/abs/2503.03803); MIT licence, open on Hugging Face as `lmms-lab/EgoLife`) is egocentric video of six people sharing a house for a week. That's 42 person-days and 512 GB of 30-second clips, with hourly first-person captions (Chinese) and speech transcripts (Chinese and English).

`tools/build_egolife.py` converts one person-day:

1. **Video pass** (`egolife/video.py`): one ffmpeg pass per clip gives camera motion (2 fps, 64×64 grey frame differences) and loudness per second. It also writes a 360p low-res copy, which is used only to measure how small the video can get.
2. **Episodes** (`egolife/segment.py`): each hour's captions and speech go to OpenAI in 30 s windows (`OPENAI_MODEL`, default gpt-5.5; `OPENAI_API_KEY` from the environment or the repo's `.env.local`). The model returns English episodes: a title "Activity · Place", a factual summary with no feelings guessed, the place, the people and a category. Results are cached per hour in `data/egolife/interim/segments/`, so a re-run costs nothing.
3. **Simulated body signals** (`egolife/signals.py`): EgoLife has no body sensors, so heart rate and skin conductance are **simulated** from camera motion and who is speaking. Movement is the camera-motion index. They are seeded per person-day and labelled "simulated from video" in the app.
4. **Export** (`egolife/export.py`): the app's format, with 5 keyframes per episode (480 px JPEG) and the English lines spoken during it. EgoLife gives day numbers only, so dates are nominal (DAY1 = 2025-03-03, a Monday) at UTC+8.

```powershell
# download one person-day into data/egolife/raw/ first (layout as on Hugging Face; see egolife/config.py)
.venv\Scripts\python -m pip install -e ".[egolife]"
.venv\Scripts\python tools\build_egolife.py --person A1_JAKE --day DAY1      # --skip-video reuses the video pass
```

**Many days at once:** `tools/batch_egolife.py` downloads, builds and deletes the raw clips day by day, fetching the next day while the current one builds. It is resumable, size-checks every file, checks free disk and skips days already exported. With `--random N` it picks new people on new days. One line per day goes to `data/egolife/batch.log`.  One person-day takes about 25 minutes, with at most two days of raw clips (13–17 GB each) on disk at once; Per day it keeps about 3 MB of site data plus a **360p / 10 fps copy of every clip with mono audio** (`data/egolife/interim/lowres/`, ~0.4 GB a day; `--no-lowres` skips it), for later work on voice and video (tone, laughter, scenes). Raw clips are deleted only once every clip's copy is checked. The captions, transcripts and per-second video features stay too, so a day's episodes, signals and keyframes can be rebuilt without downloading again (keyframes then come from the 360p copy). `--person A1_JAKE --random 6` picks days of one person.

```powershell
.venv\Scripts\python tools\batch_egolife.py --random 3            # or --days A2_ALICE:DAY3,A5_KATRINA:DAY6; --dry-run to preview
```

It prints a size report (raw vs site data vs low-res video) and writes it to `data/egolife/interim/report_<person>_<day>.json`. Raw files, interim files and the export are all gitignored. In the app, choose **EgoLife** in the top bar.

### Pilot (movie-watching days)

Researchers add each study day on the site (`?view=researcher`), which uploads the files and starts `tools/process_pilot_day.py`: see [docs/PILOT.md](docs/PILOT.md) (runbook) and [docs/WATCH_FORMAT.md](docs/WATCH_FORMAT.md) (what the watch app writes). Install with `pip install -e ".[pilot,dev]"`.

## Ring notes

Continuous heart rate uses ring-re's **workout mode**: `0x0604 [0x15, 0x01]` starts a free-training workout, then `0x0274` is polled about once a second. The realtime HR command stops after about 45 s; workout mode doesn't. Every write still goes through ring-re's `WriteGuard` and blocklist. Close RW Fit on the phone first, because the ring accepts only one BLE connection.

The ring's stored history is not synced, because on this ring it can only be read once.

WebSocket `/ws`: the server sends `{type: hello|device|sample|log}`, and the client sends `{op: "ring.connect" | "ring.disconnect"}`.
