# Field study: processing a participant (researcher runbook)

Design: participants wear the Aria Gen 1 glasses and a Samsung watch on days 1–2. They record a few
everyday moments a day with the glasses, and the watch logs all day. On day 3 (or at the end of day
2) they return the devices. We copy and process the data **locally**: nothing is sent to an online
service. Then they do one reflection session on 4 of their moments.

```
glasses ──adb/MTP──► data/study/raw/<pid>/aria/*.vrs ─┐
watch   ──export───► data/study/raw/<pid>/watch/*.csv ┤
                                                      ▼
            memory-palace/tools/build_study.py --pid <pid>          (about 1–1.5 h, local models)
                                                      ▼
            data/datasets/study/  ──►  site: ?view=researcher  (review, build and lock the plan)
                                  ──►  site: ?ds=study&pid=<pid> (the session)
```

All of `data/study/` and `data/datasets/` is gitignored: participant data is never committed.

## One-time setup (the processing machine)

1. **Python 3.12** environment. On Windows, projectaria-tools has wheels up to Python 3.12 (version 1.7.1).
   ```bash
   cd memory-palace
   conda create -p .venv python=3.12        # or python3.12 -m venv .venv
   .venv/python -m pip install -e ".[study,dev]"
   # Windows, NVIDIA GPU: libraries faster-whisper needs for the GPU (~2 GB)
   .venv/python -m pip install nvidia-cublas-cu12 "nvidia-cudnn-cu12==9.*"
   ```
2. **Ollama** (ollama.com) running, with the models:
   ```bash
   ollama pull qwen3.5:4b      # frame descriptions (vision) and episodes; ~3.3 GB
   ```
   Bigger models are better at episodes. If one fits the GPU, use it via
   `STUDY_LLM_MODEL=qwen3.5:9b` (and/or `STUDY_VLM_MODEL`).
3. **Speech-to-text model**: faster-whisper downloads `large-v3-turbo` (~1.6 GB) on the first run.
4. **adb** (Android platform-tools) to copy recordings off the glasses. MTP works too (below).

## Per participant

**Day 0 (onboarding):**
- Set the glasses' recording profile; a lighter profile records longer and smaller.
- Meta's sample recording (profile8: RGB at 5 fps, plus eye, SLAM and 7 microphones) is about **20 GB per hour**.

**Day 3 (devices back):**

1. **Copy the glasses' recordings**, with the glasses plugged in by USB:
   ```bash
   .venv/python tools/pull_aria.py --pid P01 --list            # what's on the glasses
   .venv/python tools/pull_aria.py --pid P01                   # copy, verified by size
   .venv/python tools/pull_aria.py --pid P01 --delete-after    # …and clear the glasses once all copies verify
   ```
   Or copy by MTP:
   - Windows shows the glasses as a drive called "Aria": copy `Internal Storage/recording/*` into `data/study/raw/P01/aria/`.
   - `pull_aria.py` is untested with real glasses, so check its first run by hand.
2. **Copy the watch export** into `data/study/raw/P01/watch/` ([WATCH_FORMAT.md](WATCH_FORMAT.md)).
3. **Process:**
   ```bash
   .venv/python tools/build_study.py --pid P01
   ```
   - Each step is cached in `data/study/interim/P01/`, so an interrupted run continues where it stopped.
   - `--redo episodes` (etc.) discards that step's cache.
   - `--until speech` stops early.
   - Times come from the recording's clock in this machine's time zone, unless `--tz-offset-min` is given (e.g. `-300` for US Eastern in winter).
   - A report with step times and sizes is written to `data/study/interim/P01/report.json`.
4. **Review and plan.** Open `http://localhost:5173/?view=researcher&pid=P01`.
   - Check that the moments make sense: titles, times, frames. Moments the model couldn't split are titled "Recording · unknown place".
   - **Build plan**: 4 events, 2 per recording day, one system and one control on each day, conditions alternating in order.
   - Set "Starts with" to counterbalance across participants: alternate system-first and control-first.
   - Swap any moment that won't work (e.g. mostly a black screen).
   - Save, then **Lock for the session**.
   - The plan is `data/study/plans/study/P01.json`; every change is logged in it.
5. **After the study,** the raw `.vrs` files can be archived and deleted. Processing needs only `interim/` from then on.

## What is kept

Per recording, `data/study/interim/<pid>/rec/<id>/`:

| File | What it holds |
|---|---|
| `video.mp4` | Upright 360p at 5 fps, with mono audio. About 1% of the .vrs: 342 MB → 2.8 MB for the 1-minute sample. |
| `motion.json` | Head motion per second, from the IMU |
| `asr.json` | Speech, with an English translation when the speech isn't English |
| `captions.json` | One frame description per 30 s |
| `episodes.json` | The episodes |
| `meta.json` | Clock and device |

`audio.wav` is deleted after speech-to-text unless `--keep-wav` is given, since `video.mp4` has the same audio.

The site's dataset is in `data/datasets/study/`:
- days, keyframes and transcripts;
- watch signals: heart rate, skin conductance, movement and skin temperature, with the glasses' head motion as `head_motion`.

## Testing without devices

- **`data/study/raw/TEST/aria/sample.vrs`**: Meta's public Gen 1 sample, 1 minute.
  - Download: `https://www.projectaria.com/async/sample/download/?bucket=mps&filename=sample.vrs`
  - Exercises the .vrs conversion.
- **`tools/make_study_demo.py`** builds `DEMO01`:
  - four ~50 min stretches of EgoLife video standing in for glasses recordings;
  - a made-up watch export, derived from EgoLife's simulated signals.
  - Needs the EgoLife conversion with its 360p copies. Then run `tools/build_study.py --pid DEMO01`.

## For the session flow: reading the plan

The session code (built separately) reads the locked plan:

- **Endpoint:** `GET /api/study/plan?ds=study&pid=<pid>`, or the file `data/study/plans/study/<pid>.json`.
- **Type:** `StudyPlan`, in `src/core/studyPlan.ts`.

```json
{
  "version": 1, "dataset": "study", "participant": "P01", "status": "locked", "seed": "P01-123456",
  "design": { "events": 4, "minMinutes": 10, "maxMinutes": 60, "minGapMinutes": 15, "firstCondition": "system" },
  "events": [
    { "order": 1, "episode_id": "P01_…_e02", "date": "2026-12-08", "start": "12:40", "end": "13:15",
      "title": "Lunch · Cafe", "duration_min": 35, "condition": "system" }
  ],
  "changes": [{ "at": "…", "action": "generate", "detail": "seed P01-123456" }, { "at": "…", "action": "lock" }],
  "warnings": []
}
```

How to use it:
- Present the events in `order`.
- Get each moment with `store.getEpisode(episode_id)`. It has keyframes, the transcript and the body record for the reveal.
- `condition` says which version of step 2 to run:
  - `system`: memory help from the recording, plus the guided chat;
  - `control`: the unguided prompt.
- Only run a session from a `locked` plan.
