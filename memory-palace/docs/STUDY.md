# Field study: device data and processing (researcher reference)

How to get a participant's data off the Aria Gen 1 glasses and the Samsung watch, process it **locally**
(nothing is sent to an online service), and review the result in the app. This covers the tools only;
the study procedure is documented separately.

```
glasses ──adb/MTP──► data/study/raw/<pid>/aria/*.vrs ─┐
watch   ──Wi-Fi adb─► data/study/raw/<pid>/watch/*.csv ┤
                                                      ▼
            memory-palace/tools/build_study.py --pid <pid>          (about 1–1.5 h, local models)
                                                      ▼
            data/datasets/study/  ──►  site: ?view=researcher  (review; session plans)
                                  ──►  site: ?ds=study&pid=<pid>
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
   - Windows: the Android SDK's copy (`%LOCALAPPDATA%\Android\Sdk\platform-tools\adb.exe`) is found automatically.
   - Plug the glasses in with a USB-C **data** cable and check `adb devices -l` lists `model:Aria`.
     The first time, USB debugging has to be allowed for this computer.
5. **The watch** (Galaxy Watch6 tested) has no USB data connection, so adb runs over Wi-Fi:
   - Watch and computer must be able to reach each other. Campus Wi-Fi (e.g. MIT SECURE) blocks that; the
     computer's own hotspot works (Windows: Settings → Network & Internet → Mobile hotspot). Older watches
     (Watch4/5) only see 2.4 GHz networks.
   - On the watch: Settings → About watch → Software information → tap Software version 7 times
     (developer mode). Then Developer options → ADB debugging and **Wireless debugging** on.
   - Pair once per computer: Wireless debugging → Pair new device shows an address and a 6-digit code.
     ```bash
     .venv/python tools/pull_watch.py --pair 192.168.137.134:46367 351593 --connect 192.168.137.134:37315 --list
     ```
     `--connect` takes the address on the main Wireless debugging screen (its port changes when wireless
     debugging is turned off and on).
   - Install the logger (`watch-app/`; needs Android Studio, or its JDK, for the build):
     ```bash
     cd watch-app && ./gradlew assembleDebug        # JAVA_HOME = Android Studio's jbr
     adb install -r app/build/outputs/apk/debug/app-debug.apk
     ```

## Before recording

**Glasses**
- **Empty the glasses.** They hold about 105 GB. Recordings from earlier studies stay on them until deleted,
  and a full glasses cannot record. Copy anything still needed elsewhere first, then:
  ```bash
  .venv/python tools/pull_aria.py --list     # what is there, and free space
  .venv/python tools/pull_aria.py --wipe     # deletes every recording (asks first)
  ```
- **Set the recording profile.** It decides what is recorded and how long the storage lasts. Measured:

  | Profile | What it records | Size | 105 GB lasts |
  |---|---|---|---|
  | profile29 | RGB photo (2880 px) every 10 s, 2 microphones, GPS. No IMU, eye or SLAM cameras | ~2.4 GB/h | ~44 h |
  | profile8 | RGB video at 5–10 fps, 7 microphones, IMU, eye and SLAM cameras | ~20 GB/h | ~5 h |

  The pipeline works with both. profile29 gives one frame per 10 s (plenty for one description per 30 s
  and the keyframes) but no head motion, so without the watch the movement lane is empty.
- **Note when a participant's recording period starts** (date and time): copying selects recordings by start time.

**Watch**
- **Start the logger** under the participant's id (or open "Palace Watch" on the watch and tap Start; the
  first time it asks for the body-sensor permissions):
  ```bash
  adb shell am start -n edu.mit.media.palacewatch/.MainActivity --es pid P01 --ez start true
  .venv/python tools/pull_watch.py --list        # should say RECORDING
  ```
  It logs heart rate, raw PPG, accelerometer, on-wrist and steps, one file per sensor per hour, about
  10 MB per hour. It keeps recording with the screen off and resumes after a restart. It holds the CPU
  awake (the PPG would be lost otherwise), so battery life is shorter than usual; it has not been
  measured yet. While the watch charges it is off the wrist, and those hours are dropped.

## Copying, processing and review

1. **Copy the glasses' recordings**, with the glasses plugged in by USB:
   ```bash
   .venv/python tools/pull_aria.py --list --since "2026-12-08 08:00"                 # what's there from that time on
   .venv/python tools/pull_aria.py --pid P01 --since "2026-12-08 08:00"              # copy, verified by size
   .venv/python tools/pull_aria.py --pid P01 --since "2026-12-08 08:00" --delete-after   # …and clear them once verified
   ```
   - `--since` (and `--until`) is in this computer's local time. It is required, so recordings from other studies are left out.
   - Each recording is `<uuid>.vrs` plus `<uuid>.vrs.json` (start, end, profile, data quality); both are copied.
   - The listing flags **empty** recordings (stopped at once, about 46 KB) and ones whose size differs from their `.vrs.json`.
     Empty ones are skipped in processing.
   - Copying runs at about **27 MB/s**: 1 GB in ~40 s, a full 105 GB in ~65 min. To copy to another drive, set
     `STUDY_RAW_DIR` (e.g. `STUDY_RAW_DIR=D:/study-raw`).
   - Rerunning only copies what is missing. Copies are checked by size, and each run is logged in `pull_log.json`.

   Or copy by MTP: Windows shows the glasses under This PC. Copy `Internal shared storage/recording/*.vrs`
   and `*.vrs.json` into `data/study/raw/P01/aria/`.
2. **Copy the watch's recordings** over Wi-Fi adb (setup step 5):
   ```bash
   .venv/python tools/pull_watch.py --connect <watch address> --pid P01 --stop                  # stop, copy, verify sizes
   .venv/python tools/pull_watch.py --pid P01 --delete-after                                   # …then clear them from the watch
   ```
   Files go to `data/study/raw/P01/watch/` ([WATCH_FORMAT.md](WATCH_FORMAT.md) has the format and what
   the Galaxy Watch6 can and cannot record: no EDA, no skin temperature without Samsung's SDK).
3. **Process:**
   ```bash
   .venv/python tools/build_study.py --pid P01
   ```
   - Each step is cached in `data/study/interim/P01/`, so an interrupted run continues where it stopped.
   - `--redo episodes` (etc.) discards that step's cache.
   - `--until speech` stops early.
   - Times come from the recording's clock in this machine's time zone, unless `--tz-offset-min` is given (e.g. `-300` for US Eastern in winter).
   - A report with step times and sizes is written to `data/study/interim/P01/report.json`.
4. **Review.** Open `http://localhost:5173/?view=researcher&pid=P01`.
   - Check that the moments make sense: titles, times, frames. Moments the model couldn't split are titled "Recording · unknown place".
   - **Session plan** (optional): "Build plan" picks moments and assigns conditions using the settings shown in
     the view (defaults in `DEFAULT_DESIGN`, `src/core/studyPlan.ts`). Moments can be swapped, then the plan saved
     and locked. It is stored in `data/study/plans/study/P01.json`, with every change logged.
5. **Archiving:** once step 3 has converted the recordings, the raw `.vrs` files can be archived and deleted; processing needs only `interim/` from then on.

## What is kept

Per recording, `data/study/interim/<pid>/rec/<id>/`:

| File | What it holds |
|---|---|
| `video.mp4` | Upright 360p at up to 5 fps (1 fps for profile29's photos), with mono audio. About 1% of the .vrs: 342 MB → 2.8 MB for the 1-minute profile8 sample, 175 MB → 2 MB for 4.5 min of profile29. |
| `motion.json` | Head motion per second, from the IMU (empty for profiles without it) |
| `asr.json` | Speech, with an English translation when the speech isn't English |
| `captions.json` | One frame description per 30 s |
| `episodes.json` | The episodes |
| `meta.json` | Clock, device, profile and firmware, and the gain applied to the audio |
| `audio.wav` | The audio for speech-to-text, 16 kHz mono (~115 MB/h). `--drop-wav` deletes it after speech-to-text, but a later `--redo speech` then works from the video's compressed audio and finds much less (37 words instead of 316 on a 24-min test recording). |

The video's audio track is evened out in loudness (quiet speech next to handling noise) for listening.

The glasses' microphone samples sit far below full scale (RMS about -55 to -65 dBFS) with a large constant
offset per microphone. The conversion removes the offsets and raises the level so the loudest moments are near
-10 dBFS, so quiet speech is not lost when the audio is rounded to 16 bits. The gain is in `meta.json`: +6.5 to
+37 dB on the recordings tried, lower when a recording has loud handling noise.

The site's dataset is in `data/datasets/study/`:
- days, keyframes and transcripts;
- watch signals: heart rate and movement (plus skin conductance and skin temperature on watches that provide them), with the glasses' head motion as `head_motion`.

## Testing without devices

- **`data/study/raw/TEST/aria/sample.vrs`**: Meta's public Gen 1 sample, 1 minute.
  - Download: `https://www.projectaria.com/async/sample/download/?bucket=mps&filename=sample.vrs`
  - Exercises the .vrs conversion.
- **`tools/make_study_demo.py`** builds `DEMO01`:
  - four ~50 min stretches of EgoLife video standing in for glasses recordings;
  - a made-up watch export, derived from EgoLife's simulated signals.
  - Needs the EgoLife conversion with its 360p copies. Then run `tools/build_study.py --pid DEMO01`.

## Reading a session plan (for the session code)

The session code (built separately) can read a participant's plan:

- **Endpoint:** `GET /api/study/plan?ds=study&pid=<pid>`, or the file `data/study/plans/study/<pid>.json`.
- **Type:** `StudyPlan`, in `src/core/studyPlan.ts`.

```json
{
  "version": 1, "dataset": "study", "participant": "P01", "status": "locked", "seed": "P01-123456",
  "design": { "…": "the settings the plan was built with" },
  "events": [
    { "order": 1, "episode_id": "P01_…_e02", "date": "2026-12-08", "start": "12:40", "end": "13:15",
      "title": "Lunch · Cafe", "duration_min": 35, "condition": "…" }
  ],
  "changes": [{ "at": "…", "action": "generate", "detail": "seed P01-123456" }, { "at": "…", "action": "lock" }],
  "warnings": []
}
```

Fields:
- `events`: the chosen moments with their `order` and the `condition` assigned to each.
- Get each moment with `store.getEpisode(episode_id)`. It has keyframes, the transcript and the body record.
- `status` is `draft` or `locked`; `changes` logs every edit.
