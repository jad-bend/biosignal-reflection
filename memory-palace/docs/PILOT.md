# Pilot: adding a study day (researcher reference)

After each study day, a researcher adds the participant's recordings on the site's researcher page, and the
server processes them into the moments that participant reflects on. Everything is stored on the computer
running the site; speech-to-text, frame descriptions and the choice of events use the OpenAI API.

```
Zoom recording (screen + device audio) ─┐
webcam recording (face + speech) ───────┤   site: ?view=researcher       memory-palace/tools/process_pilot_day.py
Galaxy Watch CSVs ──────────────────────┼─► upload ─► data/pilot/raw/ ─► (started by the page) ─► data/datasets/pilot/
emotion labels (CSV / JSON) ────────────┘                                                         └─► site: participant ID
```

`data/` is gitignored: recordings, labels and profiles are never committed.

## One-time setup (the computer that runs the site)

1. `npm install` in the repo, and the OpenAI key in `.env.local` at the repo root (`OPENAI_API_KEY=...`).
   Processing reads the key from that file first, so an older key set system-wide does not get in the way.
2. Python 3.11 or later for `memory-palace/`, with numpy and an ffmpeg:
   ```bash
   cd memory-palace
   python -m venv .venv            # or conda create -p .venv python=3.12
   .venv/Scripts/python -m pip install -e ".[pilot,dev]"     # macOS/Linux: .venv/bin/python
   ```
   The server looks for `memory-palace/.venv` itself; set `PILOT_PYTHON` for another interpreter. ffmpeg comes
   from `imageio-ffmpeg` (or set `FFMPEG`).
3. Optional, in `.env.local`: `PILOT_LLM_MODEL` (events), `PILOT_VLM_MODEL` (frame descriptions), both
   defaulting to `OPENAI_MODEL` or `gpt-5.5`; `PILOT_ASR_MODEL` (default `whisper-1`, which gives the timestamps
   the pipeline needs); `PILOT_ASR_LANGUAGE` (default `en`).

## The Galaxy Watch (once, and before each session)

The watch (Galaxy Watch6 tested) runs the study logger (`memory-palace/watch-app/`), which writes one CSV per
sensor per hour ([WATCH_FORMAT.md](WATCH_FORMAT.md)). It has no USB data connection, so adb runs over Wi-Fi.

- Watch and computer must reach each other. Campus Wi-Fi usually blocks that; the computer's own hotspot
  works (Windows: Settings → Network & Internet → Mobile hotspot). Older watches (Watch4/5) only see 2.4 GHz.
- On the watch: Settings → About watch → Software information → tap Software version 7 times (developer
  mode). Then Developer options → ADB debugging and **Wireless debugging** on.
- Pair once per computer: Wireless debugging → Pair new device shows an address and a 6-digit code.
  ```bash
  .venv/python tools/pull_watch.py --pair 192.168.137.134:46367 351593 --connect 192.168.137.134:37315 --list
  ```
  `--connect` takes the address on the main Wireless debugging screen (its port changes when wireless
  debugging is turned off and on).
- Install the logger once (needs Android Studio, or its JDK, for the build):
  ```bash
  cd watch-app && ./gradlew assembleDebug        # JAVA_HOME = Android Studio's jbr
  adb install -r app/build/outputs/apk/debug/app-debug.apk
  ```
- **Before each session, start the logger** under the participant's ID (or open "Palace Watch" on the watch
  and tap Start):
  ```bash
  adb shell am start -n edu.mit.media.palacewatch/.MainActivity --es pid P01 --ez start true
  .venv/python tools/pull_watch.py --list        # should say RECORDING
  ```
  It logs heart rate, raw PPG, accelerometer, on-wrist and steps, about 10 MB per hour, and keeps recording with
  the screen off. While the watch charges it is off the wrist, and those hours are dropped.

## After each study day

1. `npm run dev`, then open `http://localhost:5173/?view=researcher`.
2. Enter the participant ID (e.g. `P01`, the ID they type on the site), the day, and a few lines about the
   participant (personality, likes and dislikes). The pick agent reads these lines when it chooses moments; the
   participant never sees them. They are kept per participant, so later days show them again.
3. For each film: title, year, kind, and when it started and ended (clock time). **1930s, public domain**
   films are described from the screen recording. **MovieNet** films are masked: the pipeline never looks at their
   frames, so a short synopsis in Notes helps the agent.
4. Choose the files: the Zoom recording, the webcam recording, the watch CSVs and the label file, and set the
   label scale (e.g. 1 to 9). Then **Upload and process**.
   - **Recording start times** are read from the file name (Zoom cloud recordings start with `GMT<date>-<time>`;
     OBS writes `2026-12-11 14-03-12`) or from the file's own creation time. When neither has it, enter the time
     next to the file; otherwise processing assumes the recording started with film 1 and says so in a warning.
   - **Watch files**: upload the logger's CSVs for that day, or copy them straight off the watch with
     `python tools/pull_watch.py --pid P01 --date 2026-12-11 --stop` (Wi-Fi adb, see the script's notes).
   - **Labels**: one row per rating, with a time column (`time` as `14:32` or `14:32:05`, a unix `timestamp`,
     or `t_film` seconds into the film with a `film` column of 1 or 2) and `valence` / `arousal` columns. The
     page reports rows it could not read.
   - Uploads come in 8 MB pieces and resume where they stopped: if the connection drops, press the button again.
5. Processing runs in the background; the page shows each step. When it is done, **Open as the participant**
   shows the day as they will see it. Check the warnings, fix what they point to, and **Save and process again**:
   finished steps are reused, so a re-run only redoes what changed.

## What processing does

| Step | What happens | Where |
|---|---|---|
| Check | Reads the form, finds each recording's length and start time | `pilot/process.py` `check` |
| Watch signals | Heart rate and movement, as 10 s means over the day; readings off the wrist are dropped | `pilot/watch.py` |
| Emotion labels | Reads the label files and maps ratings onto the app's 1–5 | `pilot/labels.py` |
| Find and mask the film | Finds where the film plays on the Zoom screen (the area that keeps changing). Public-domain films are cropped to it for descriptions and keyframes. For MovieNet films a masked copy of the recording is written (`interim/.../masked/`, with check images); the original upload stays in `raw/` | `pilot/media.py` |
| Speech to text | Webcam audio (the participant) and Zoom audio (the film), from 2 min before each film to 2 min after. Only the audible parts are sent, and lines over silence, repeated lines and stock phrases ("thanks for watching") are dropped, because speech-to-text invents them. Webcam lines that match the film's sound at the same moment are the speakers, not the participant | `pilot/process.py` `speech` |
| Describe frames | One screen frame per 20 s for public-domain films (never for MovieNet films), one webcam frame per 30 s (visible expression only) | `pilot/process.py` `describe_frames` |
| Find emotional events | Per film, the model reads 30 s lines of screen, dialogue, speech, face, heart rate and ratings, and picks 3–8 moments of 4–15 min that were emotional for this participant. Each gets a title, a factual summary (no body data, which the participant only sees at the reveal) and, for the researchers, the evidence (`processing_note`) | `pilot/process.py` `find_events` |
| Write the day | `data/datasets/pilot/days/<pid>/<date>.json`, keyframes, the manifest | `pilot/process.py` `export` |

Status, warnings and token use: `data/pilot/interim/<pid>/<date>/status.json`; the full log is `log.txt` next to it.
To process by hand: `python tools/process_pilot_day.py --pid P01 --date 2026-12-11` (add `PILOT_FAKE_OPENAI=1`
for a dry run that sends nothing).

**The participant needs at least 30 min of heart rate on the day:** the app compares their sketch with their
body relative to their usual level that day. Processing warns when a day has less.

## Known limits

- The film area is found automatically. Check the masked copy's check images the first time a new screen layout is used.
- The webcam microphone hears the film too. Lines that match the Zoom audio are removed; if there is no Zoom
  audio for a stretch, film dialogue may be kept as the participant's speech (a warning says so).
- MovieNet films' dialogue is transcribed (to separate it from the participant) and given to the event model,
  but it is never written to the day file.
