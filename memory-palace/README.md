# Memory Palace: the data add-on

This folder handles the data side of Biosignal Reflection. It turns raw recordings into **episodes**, each annotated with **biosignals**, in the format the reflection app reads ([docs/DATA_FORMAT.md](docs/DATA_FORMAT.md)). The reflection app at the repo root is the only UI.

| Part | What it does |
|---|---|
| `dapper/` | DAPPER pipeline: raw Synapse downloads → cleaned check-ins, end-of-day recall and wristband signals → episodes → the dataset in `data/datasets/dapper/` |
| `palace/` | Data service (`python -m palace`, port 8770): REST over the datasets, plus the SY15-B ring (live heart rate over WebSocket, recorded to `data/recordings/ring/`) |
| `tools/build_dapper.py` | Runs the whole DAPPER pipeline |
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

## Ring notes

Continuous heart rate uses ring-re's **workout mode**: `0x0604 [0x15, 0x01]` starts a free-training workout, then `0x0274` is polled about once a second. The realtime HR command stops after about 45 s; workout mode doesn't. Every write still goes through ring-re's `WriteGuard` and blocklist. Close RW Fit on the phone first, because the ring accepts only one BLE connection.

The ring's stored history is not synced, because on this ring it can only be read once.

WebSocket `/ws`: the server sends `{type: hello|device|sample|log}`, and the client sends `{op: "ring.connect" | "ring.disconnect"}`.
