# Pilot: adding a study day (researcher reference)

After each study day, a researcher uploads the participant's viewing exports and the Zoom recording on the
site's researcher page, and the server processes them into the moments that participant reflects on. Everything is stored on the computer
running the site; speech-to-text, frame descriptions and the choice of events use the OpenAI API.

```
viewing export per film (.zip) ─────────┐
Zoom recording (mp4 + m4a/mp3) ─────────┤   site: ?view=researcher       memory-palace/tools/process_pilot_day.py
webcam recording (optional) ────────────┴─► upload ─► data/pilot/raw/ ─► (started by the page) ─► data/datasets/pilot/
                                                                                                  └─► site: participant ID
```

`data/` is gitignored: recordings, exports and profiles are never committed.

**A viewing export** is the .zip saved after each film (`pilot/viewing.py` reads it): `watcher_log.json` (the
film, the label scale, a clock of where the film was every second, play / pause / seek / stop, the ratings asked
and the moments the participant marked), `film_clock.jsonl` (the Film Clock extension: the page and site the film
played on), `aligned/` (heart rate, events and ratings with local times) and `biosignal-live/<session>/` (Biosignal
Live's recording from the Galaxy Watch: `hr.csv`, `accel.csv`, `wrist.csv`, `ppg.csv`, and `events.csv` with the
two **sync flashes**, when its window turned white at the recording's start and stop). All times are unix ms on
the participant's computer.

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

## Optional: the on-watch logger

Heart rate normally comes from Biosignal Live, inside each viewing export. As a backup, the watch (Galaxy Watch6
tested) can also run the study logger (`memory-palace/watch-app/`), which writes one CSV per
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
2. **Film 1: choose its viewing export (.zip).** The page reads the participant ID and the day from it (the
   participant's local date, so a late-night session stays on its day), uploads it right away, and shows what the
   server read: the film and site, when it played (first play to stop), its pauses and skips, the ratings and
   marks, the minutes of heart rate and the sync flashes, with anything that looks wrong. **+ Add another film**
   for each further film (up to 4), each with its own export.
3. Per film: the title (filled in from the page the film played on; correct it if needed), year, and kind.
   **Copyrighted (masked)**, the default, means the film is blacked out in a copy of the screen recording and no
   frame of it goes to OpenAI or the app, so a short synopsis in Notes helps the agent. **Public domain** films are
   described from the screen recording and shown as keyframes. Add a few lines about the participant
   (personality, likes and dislikes): the pick agent reads them, the participant never does.
4. **Recordings:** the Zoom recording of the shared screen (mp4) and Zoom's sound-only file (m4a or mp3), and a
   webcam recording if there is one. Then **Upload and process**.
   - **Zoom settings** (Settings, Recording, local recording), set once on the computer that records:
     *Add a timestamp to the recording* (the start time comes from it), and *Record video during screen sharing*
     with *Place video next to the shared screen in the recording* (the participant's video is then cut out of
     the recording). Leave *Share sound* off when sharing the screen, so the recording holds only the voices. The
     researcher stays muted while the film plays, since every voice in the call counts as the participant's, and the
     participant's Zoom name is best set to their ID, since Zoom writes it under their video.
   - **Start times.** The Zoom recording's start is found from Biosignal Live's sync flashes if its window is on the
     shared screen (to within 0.1 s), or else from Zoom's timestamp in the corner (to within 1 s, by the recording
     computer's clock). A sound-only file takes its video's start (same length). Otherwise the start comes from the
     file name (Zoom cloud: `GMT<date>-<time>`) or the file's creation time, which Zoom sets when it converts the
     recording, after it ends; enter the start next to the file if processing warns that it fell back on one of these.
   - **Sound.** For each file, what its sound holds: *participant's voice* (the default: Zoom with *Share sound*
     off, a webcam, or Zoom's separate audio file of the participant), *film and voice* (Zoom with *Share sound*
     on), or *film only*. Only lines from a *participant's voice* file are shown to the participant as their own
     words; mixed lines are used to find events.
   - Uploads come in 8 MB pieces and resume where they stopped: if the connection drops, press the button again.
5. Processing runs in the background; the page shows each step. When it is done, **Open as the participant**
   shows the day as they will see it. Check the warnings, fix what they point to, and **Save and process again**:
   finished steps are reused, so a re-run only redoes what changed.

## What processing does

| Step | What happens | Where |
|---|---|---|
| Read the viewings and recordings | Unpacks each viewing export; each film runs from its first play to its stop. Finds each recording's length and start time (Zoom: by matching the white flashes seen in the screen recording with the flash times Biosignal Live logged, or else by reading Zoom's timestamp, whose digits are learned from the stamp itself as its seconds count up and its year is known). Finds the participant's thumbnail if Zoom put it next to the shared screen | `pilot/viewing.py`, `pilot/process.py` `check`, `pilot/media.py` `find_flashes`, `read_stamp`, `zoom_tile` |
| Heart rate and movement | From the exports' Biosignal Live recordings (and the on-watch logger's files, if any), as 10 s means over the day; readings off the wrist are dropped | `pilot/watch.py` |
| Ratings while watching | Every rating and mark, on its own scale (1 to 7 in the watcher), mapped onto the app's 1–5 | `pilot/process.py` `ratings` |
| Find and mask the film | Finds where the film plays on the Zoom screen (the area that keeps changing). Public-domain films are cropped to it for descriptions and keyframes. For MovieNet films a masked copy of the recording is written (`interim/.../masked/`, with check images); the original upload stays in `raw/`. The participant's thumbnail is cut out as its own video with the sound (`interim/.../participant/`) | `pilot/media.py` |
| Speech to text | Each recording's sound (a Zoom video with a sound-only file is transcribed once), from 2 min before each film to 2 min after. Only the audible parts are sent, and lines over silence, repeated lines and stock phrases ("thanks for watching") are dropped, because speech-to-text invents them. Participant lines that match the film's sound at the same moment are the speakers, not the participant | `pilot/process.py` `speech` |
| Describe frames | One screen frame per 20 s for public-domain films (never for MovieNet films), one webcam frame per 30 s (visible expression only), or, without a webcam recording, one frame of the participant's thumbnail in the Zoom recording (with the name Zoom writes in its bottom left corner blacked out) | `pilot/process.py` `describe_frames` |
| Find emotional events | Per film, the model reads 30 s lines of the viewing (clock time since they pressed play, and where the film was, since pauses and skips separate the two) with the player's pauses and skips, screen, dialogue, speech, face, heart rate, ratings and marks, and picks 3–8 moments of 4–15 min that were emotional for this participant. Events are kept in clock time (what the heart rate needs), with the film position as `film_position`. Each gets a title, a factual summary (no body data, which the participant only sees at the reveal) and, for the researchers, the evidence (`processing_note`) | `pilot/process.py` `find_events` |
| Write the day | `data/datasets/pilot/days/<pid>/<date>.json`, keyframes, the manifest | `pilot/process.py` `export` |

Status, warnings and token use: `data/pilot/interim/<pid>/<date>/status.json`; the full log is `log.txt` next to it.
To process by hand: `python tools/process_pilot_day.py --pid P01 --date 2026-12-11` (add `PILOT_FAKE_OPENAI=1`
for a dry run that sends nothing).

**The participant needs at least 30 min of heart rate on the day:** the app compares their sketch with their
body relative to their usual level that day. Processing warns when a day has less. For the pilot, every hour of
the day counts towards that level (manifest `reflect.awake_hours` `[0, 24]`), since films are often watched late.

## Known limits

- The film area is found automatically. Check the masked copy's check images the first time a new screen layout is used.
- Without a recording of the participant alone, their words and the film's dialogue cannot be told apart, so none
  of it is shown to them as their own words.
- A participant microphone hears the film too. Its lines that match a *film only* recording are removed; without
  one, film dialogue may be kept as the participant's speech (a warning says so).
- If the Biosignal Live window was covered or off the shared screen, the flashes are not found and the Zoom start
  comes from Zoom's timestamp, or, without one, from the file name or creation time (a warning says so). A white
  scene in the film can look like a flash; matching two or more flash times rules it out.
- Zoom's timestamp is in the recording computer's time zone and by its clock. When that computer is not the
  participant's, check that both clocks are set automatically; processing warns if the recording does not
  overlap any film, or if the timestamp and the flashes disagree by more than 2 s.
- Zoom's thumbnail is small (224x126 in a 2784x1440 recording) and shows whoever is speaking, so the researcher's
  camera is best left off. A webcam recording of the participant gives better face descriptions.
- A film watched past midnight loses the heart rate after midnight on its day.
- The resting baseline (`watcher_log.json` `baseline`) is not used yet.
- MovieNet films' dialogue is transcribed (to separate it from the participant) and given to the event model,
  but it is never written to the day file.
