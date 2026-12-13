# Pilot: adding a study day (researcher reference)

After each study day, a researcher uploads the participant's viewing exports and the Zoom recording on the
site's researcher page, and the server processes them into the moments that participant reflects on. Everything is stored on the computer
running the site; speech-to-text, frame descriptions and the choice of events use the OpenAI API.

```
viewing export per film (.zip, or its files) ─┐
Zoom recording (mp4) ─────────────────────────┤   site: ?view=researcher       memory-palace/tools/process_pilot_day.py
webcam recording (optional) ──────────────────┴─► upload ─► data/pilot/raw/ ─► (started by the page) ─► data/datasets/pilot/
                                                                                                        └─► site: participant ID
```

Processing has two halves. **Static scripts** (ffmpeg and numpy, nothing sent anywhere) unpack each viewing export
into data streams and cut out of the Zoom recording only what the study uses: Zoom's timestamp (to sync it), the
participant's thumbnail with their name blacked out, and the sound. **AI models** (OpenAI) then get only those parts:
the voice for speech-to-text, a face frame every 30 s, and the viewing in 30 s lines to choose the events.

`data/` is gitignored: recordings, exports and profiles are never committed.

**A viewing export** is the .zip saved after each film (`pilot/viewing.py` reads it): `watcher_log.json` (the
film, the label scale, a clock of where the film was every second, play / pause / seek / stop, the ratings asked
and the moments the participant marked), `film_clock.jsonl` (the Film Clock extension: the page and site the film
played on), `aligned/` (heart rate, events and ratings with local times) and `biosignal-live/<session>/` (Biosignal
Live's recording from the Galaxy Watch: `hr.csv`, `accel.csv`, `wrist.csv`, `ppg.csv`, and `events.csv` with the
two **sync flashes**, when its window turned white at the recording's start and stop). All times are unix ms on
the participant's computer.

The Film Clock extension saves this .zip as it is, and that is usually all there is to upload. The page also takes
the files one by one: `watcher_log.json` and `hr.csv` are needed, and `film_clock.jsonl` (title and site),
`accel.csv`, `wrist.csv`, `events.csv`, `session.json` (the time zone) and `ratings.csv` are used if present.

## The static scripts

Both run from `memory-palace/` and also work on their own, outside the site.

```bash
python -m pilot.viewing data.zip --out streams/     # or a folder with the files; prints a summary as JSON
python -m pilot.zoom check video123.mp4 --out zoom/ --tz -300     # layout, timestamp, start; zoom.json, preview.jpg
python -m pilot.zoom cut video123.mp4 --out zoom/ --tz -300       # also stamp.mp4, face.mp4, voice.mp3 (one pass)
```

`pilot.viewing --out` writes `film.json`, `player.csv` (play, pause, seek, stop), `film_position.csv`,
`ratings.csv` (each rating on its own scale and on 1–5, and whether it was a mark), `heart_rate.csv` and
`movement.csv` (per second, off-wrist readings dropped) and `sync_flashes.csv`, all with unix time `t` and local
time. Processing writes the same to `interim/<pid>/<date>/viewings/<n>_streams/`, and the Zoom parts to
`interim/<pid>/<date>/zoom/<recording>/`. A 2-hour Zoom recording takes about 4 minutes to cut (one pass, about
30 times faster than real time); the check takes about 10 seconds.

**Fitting a researcher's setup.** The boxes are found automatically: the thumbnail is the 16:9 picture at the top
right of Zoom's black strip, and the timestamp is looked for in the bottom right corner. The thresholds are in
`pilot/config.py` (`ZOOM`). If a setup needs fixed boxes, save what was found and edit it:

```bash
python -m pilot.zoom check their_test.mp4 --out check/ --save-layout ../data/pilot/layouts/<pid>.json
```

A layout file is used for that participant's recordings of the same size, and the page says so.

## Participant profiles (the participant survey)

Each participant has one profile, used in all their sessions: `data/datasets/pilot/profiles/<pid>.json`. The pick
agent reads all of it when it chooses a moment; the participant never sees it. It holds the researcher's own notes
(`summary`) and the participant survey, uploaded on `?view=profiles` (linked from the study-day page) as Qualtrics
gives it: Data & Analysis → Export & Import → Export data → CSV, which downloads a .zip with one .csv in it. Choose
both .zip files at once (one with the answers as choice text, one as numbers), or either one. With both, the choice
text is read, since a number only says which option of a yes/no question was ticked, and every score is checked
against the numbers (a disagreement shows as a problem). Everything in the profile is treated as holding across the
participant's sessions; a participant's newest response is used.

```bash
python -m pilot.survey export--VALUES.zip export-LABELS.zip   # what it reads, as JSON (nothing written)
python -m pilot.survey export.zip --write    # write the profiles; --columns map.json for items worded differently
python tools/make_dummy_survey.py OUT_DIR --zips   # made-up exports shaped like the study's survey (or OUT.csv, --text, --bfi)
```

| Part | Survey | Stored as |
| --- | --- | --- |
| Personality | TIPI (1 to 7) or BFI-10 (1 to 5), 10 items | the five traits, each the mean of its two items (reverse-keyed items flipped) |
| Emotion regulation | ERQ (1 to 7), 10 items | `reappraisal` (6 items) and `suppression` (4 items), means |
| Immersion | IRI Fantasy subscale (0 to 4), 7 items | `fantasy`, the mean (items 7 and 12 reversed) |
| Life context | three open questions | `headspace`, `cares_about`, `rather_not_reflect_on`, and `avoid_topics` split from the last ("N/A", "none" and the like count as nothing) |
| How they were | SAM valence and arousal (1 to 9), sleep, caffeine in the last 3 h, exercise in the last hour, the watch's wrist, who they watch with, a note | `state` (`mood`, `sleep_hours`, `caffeine_3h`, `exercise_1h`, `watch_wrist`, `view_context`, `note`) |

Columns are found by each item's wording in the export's question-text row, so Qualtrics' own column IDs do not
matter, and everything else in the export (the film questions, "Is this your first session?", metadata) is ignored.
The participant ID is the column named `pid` (or "Participant ID"). Survey previews are skipped. The IRI's A to E
exported as numbers are Qualtrics' codes 1 to 5 and are read as 0 to 4, with a note (unless a 0 shows the survey
was recoded). An ID that matches an existing profile in another case is written to that profile. If items are worded
differently, put a column map in `data/pilot/survey_columns.json` (the page uses it too):
`{"pid": "Q1", "tipi_1": "Q5_1", ..., "erq_1": "Q7_1", ..., "iri_fs_1": "Q9_1", ..., "headspace": "Q11"}`.

The pick agent is told how to use it (`prompts/v0.7/pick.md`): never a moment that touches an avoided topic; for a
high suppression score, prefer a moment where calm ratings and a body response disagree; for high immersion,
scenes about a character's feelings; and scenes that touch what is on their mind. If the agent is off or fails, the
rule fallback skips moments whose title or summary shares a word with an avoided topic.

## One-time setup (the computer that runs the site)

1. `npm install` in the repo, and the OpenAI key in `.env.local` at the repo root (`OPENAI_API_KEY=...`).
   Processing reads the key from that file first, so an older key set system-wide does not get in the way.
2. Python 3.11 or later for `memory-palace/`, with numpy and an ffmpeg:
   ```bash
   cd memory-palace
   python -m venv .venv            # or conda create -p .venv python=3.12
   .venv/Scripts/python -m pip install -e ".[pilot,agent,dev]"     # macOS/Linux: .venv/bin/python
   ```
   The server looks for `memory-palace/.venv` itself; set `PILOT_PYTHON` for another interpreter. ffmpeg comes
   from `imageio-ffmpeg` (or set `FFMPEG`).
2b. The emotion models, for arousal from the body: copy `arousal_7class.lr.json` and `valence_7class.lr.json` from
   `biosignal-live/model/models/` to `data/models/emotion/` (or set `EMOTION_MODELS_DIR`). They are not in git,
   since they were trained in part on EmoWatch (unpublished); without them that step is skipped. The participants' own
   7-class models in `data/models/emotion/personal/<PID>/` are committed (tools/personalize_emotion.py) and are used
   instead for those participants.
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

Before a participant's first study day, upload the baseline survey on `?view=profiles` (see above).

1. `npm run dev`, then open `http://localhost:5173/?view=researcher`.
2. **Film 1: choose its viewing export (.zip),** or switch to *Separate files* and choose its files together
   (a checklist shows which are there). The page reads the participant ID and the day from it (the
   participant's local date, so a late-night session stays on its day), uploads it right away, and shows what the
   server read: the film and site, when it played (first play to stop), its pauses and skips, the ratings and
   marks, the minutes of heart rate and the sync flashes, with anything that looks wrong. **+ Add another film**
   for each further film (up to 4), each with its own export.
3. Per film: the title (filled in from the page the film played on; correct it if needed), year, and kind, then
   what processing should know about the film itself. Add a few lines about the participant (personality, likes
   and dislikes): the pick agent reads them, the participant never does.
   - **Copyrighted** (the default; the study picks these from MovieNet): nothing of the shared screen is kept and
     no frame of the film goes to OpenAI or the app. Choose its **MovieNet data** (several files at once, or a
     .zip): the meta file (title, cast and characters), the annotation file (the synopsis, scene by scene, with
     who is in it), the subtitles (.srt) and, optionally, the video info (frame rate, for scene tags). MovieNet
     names the meta and annotation files the same (`tt0120338.json`), so the page names each by what it holds
     and ticks it off a checklist. It then shows what it read (title, synopsis, characters, subtitle lines) and
     fills in the MovieNet ID. If the computer has a copy of MovieNet (`data/movienet/`, or the folder in
     `MOVIENET_DIR`), the ID alone is enough. Without MovieNet data, a short synopsis in Notes helps the agent.
   - **Public domain**: choose the **film video** (the mp4). Its picture and sound are read at the positions the
     participant watched, for frame descriptions, dialogue and keyframes. Without it, frames come from the shared
     screen in the Zoom recording, at lower quality.
   - **Time offset**, only if the copy watched starts at a different point from the video or MovieNet's copy (an
     intro, another cut): video or MovieNet time = position watched + offset, in seconds. Processing warns when
     the lengths differ by more than a few minutes.
4. **Recordings:** the Zoom recording (mp4), and a webcam recording if there is one. Each uploads as soon as it
   is chosen. The Zoom recording is then checked (about 10 s): when it started by Zoom's timestamp, whether the
   participant's thumbnail was found, and a preview frame with the boxes that are cut out (yellow: timestamp,
   green: thumbnail, red: name, blacked out). Check the preview the first time a researcher's setup is used. Then
   **Save and process**.
   - **Zoom settings** (Settings, Recording, local recording), set once on the computer that records:
     *Add a timestamp to the recording* (the start time comes from it), and *Record video during screen sharing*
     with *Place video next to the shared screen in the recording* (the participant's video is then cut out of
     the recording). Leave *Share sound* off when sharing the screen, so the recording holds only the voices. The
     researcher stays muted while the film plays, since every voice in the call counts as the participant's, and the
     participant's Zoom name is best set to their ID, since Zoom writes it under their video.
   - **Start times.** The Zoom recording's start comes from Zoom's timestamp (to within 1 s, by the recording
     computer's clock), or, without one, from Biosignal Live's sync flashes if its window was on the shared screen.
     Otherwise it comes from the file name (Zoom cloud: `GMT<date>-<time>`) or the file's creation time, which Zoom
     sets when it converts the recording, after it ends; enter the start next to the file if processing warns that
     it fell back on one of these.
   - **Sound.** For each file, what its sound holds: *participant's voice* (the default: Zoom with *Share sound*
     off, a webcam, or Zoom's separate audio file of the participant), *film and voice* (Zoom with *Share sound*
     on), or *film only*. Only lines from a *participant's voice* file are shown to the participant as their own
     words; mixed lines are used to find events.
   - **Group calls.** When several participants watched together in one Zoom call, tick *group call* next to the
     recording, give the number of people (the participant included) and, if it cannot be guessed from their ID,
     their name as Zoom shows it (the field offers the transcript's speakers). Upload the call's transcript under
     **Call transcript**: Zoom's saved transcript (.txt, blocks of "[Name] 12:05:02") or the cloud recording's .vtt.
     The page lists its speakers and who it takes for the participant. With it, the participant's lines are their
     words, everyone else's are kept as what the others said (by first name), the call's sound is not sent to
     speech-to-text, and their face is described only right after they start speaking, since Zoom's thumbnail
     shows whoever speaks (on the 2026-12-13 call the thumbnail told the speaker apart at 153 of 167 transcript
     lines). Without a transcript the call's voices are kept as heard and no face is described. The call's sync
     flashes are not used, since the shared screen shows the sharer's.
   - **One call, several participants.** Upload the recording and transcript once, under one participant. For the
     others, pick them under *or use one already uploaded*: processing reads them where they are (the upload's
     `day.json` `shared`), and the recording is checked and cut again for each participant.
   - Uploads come in 8 MB pieces and resume where they stopped: if the connection drops, choose the file again.
5. Processing runs in the background; the page shows each step. When it is done, **Open as the participant**
   shows the day as they will see it. Check the warnings, fix what they point to, and **Save and process again**:
   finished steps are reused, so a re-run only redoes what changed. Heart rate is part of what the event model
   reads, so a full re-run after a change to it may find different moments.
6. **Redo heart rate only** (per upload) and **Redo heart rate for all films** (per participant, one upload after
   another in date order) read the heart rate, movement and emotion estimates again with the current rules, and
   recompute what follows from them: each moment's heart-rate summary and the ratings that disagree with the body.
   The moments, the recordings' starts, the speech and the frames are kept from the last run, so reflections already
   saved on those moments still fit, and nothing is sent to OpenAI (if part of the last run is missing, it says so:
   use Save and process again). Use it on uploads processed before films could span midnight or another date. A
   recording start typed on the upload page that would now fall on another night is kept, with a warning: only
   **Save and process again** moves its speech and frames. Same from the command line:
   `python tools/process_pilot_day.py --pid P01 --date 2026-12-11 --date 2026-12-12 --only body`.

## What processing does

| Step | What happens | Where |
|---|---|---|
| Read the viewings and recordings | Unpacks each viewing export (or reads its separate files) and writes it out as data streams; each film runs from its first play to its stop. Checks each Zoom recording: where its timestamp and the participant's thumbnail are, and when it started by the timestamp, whose digits are learned from the stamp itself as its seconds count up and its year is known (without a timestamp: Biosignal Live's sync flashes on the shared screen) | `pilot/viewing.py`, `pilot/zoom.py` `check`, `pilot/media.py` `stamp`, `zoom_tile`, `find_flashes` |
| Heart rate and movement | From the exports' Biosignal Live recordings (and the on-watch logger's files, if any), as 10 s means over the day; readings off the wrist are dropped | `pilot/watch.py` |
| Ratings while watching | Every rating and mark, on its own scale (1 to 7 in the watcher), mapped onto the app's 1–5 | `pilot/process.py` `ratings` |
| Arousal from the body | Beats from Biosignal Live's PPG (the cleanest of its three channels that agrees with the watch's heart rate), then once a minute HR and HRV over the last 5 min, normalised to the participant's own day (median and IQR, no ratings used), into biosignal-live's best 7-class arousal model (expected rating, mapped onto 1–5). It is weak for one person (across 157 people: AUROC 0.56 over 7 classes, 0.61 high vs low; WESAD stress vs baseline 0.89); valence is at chance and is not used. Needs 10 usable minutes. Then the ratings that disagree with the body: a rating at one end of the scale while heart rate (z against the day) or the estimate sat at the other | `pilot/emotion.py`, `pilot/hrv.py`, `pilot/reactions.py` `mismatches` |
| Cut out Zoom's timestamp, face and voice | One pass over each Zoom recording writes `stamp.mp4` (the timestamp, grey), `face.mp4` (the participant's thumbnail, name blacked out) and `voice.mp3` (mono 16 kHz). Nothing else of the shared screen is kept | `pilot/zoom.py` `cut` |
| The film itself | Which stretches of the film played when (pauses end a stretch, skips start a new one). A public-domain film's uploaded video is probed; a copyrighted film's MovieNet data (uploaded, or found by its ID in the local copy) becomes a film card: title, cast with characters, synopsis paragraphs with who is in them, subtitles and scene tags, in seconds of MovieNet's copy | `pilot/film.py`, `pilot/movienet.py`, `pilot/process.py` `film_sources` |
| Film on the shared screen (public-domain films without their video only) | Finds where the film plays on the shared screen (the area that keeps changing), for its descriptions and keyframes. Skipped for copyrighted films and for films whose video was uploaded | `pilot/media.py` `film_region` |
| A group call | The call's transcript (pilot/transcript.py): clock times read on the films' night, a .vtt counted from the recording's start; the participant's lines (their Zoom name, or guessed from their ID) and the others' (`others`), lines that match the film's dialogue dropped. Zoom recordings the transcript covers skip speech-to-text | `pilot/process.py` `group_call`, `pilot/transcript.py` |
| Speech to text | Each recording's sound (Zoom's from its cut-out `voice.mp3`), from 2 min before each film to 2 min after. Only the audible parts are sent, and lines over silence, repeated lines and stock phrases ("thanks for watching") are dropped, because speech-to-text invents them. Participant lines that match the film's sound at the same moment are the speakers, not the participant. A public-domain film's own sound is transcribed at the positions that played; a copyrighted film's dialogue is MovieNet's subtitles, placed on the clock the same way | `pilot/process.py` `speech` |
| Describe frames | One film frame per 20 s for public-domain films, from their own video at the positions that played, or else from the shared screen (never for MovieNet films), one webcam frame per 30 s (visible expression only), or, without a webcam recording, one frame per 30 s of the cut-out `face.mp4` (in a group call, one frame as each of the participant's lines starts) | `pilot/process.py` `describe_frames` |
| Find emotional events | Per film, the model reads 30 s lines of the viewing (clock time since they pressed play, and where the film was, since pauses and skips separate the two) with the player's pauses and skips, screen, dialogue, MovieNet's synopsis (STORY lines, with the characters; and the film's genres, director, cast and overview), speech, face, heart rate, ratings and marks, and picks 3–8 moments of 4–15 min that were emotional for this participant. Events are kept in clock time (what the heart rate needs), with the film position as `film_position`. Each gets a title, a factual summary (no body data, which the participant only sees at the reveal) and, for the researchers, the evidence (`processing_note`) | `pilot/process.py` `find_events` |
| Write the day | `data/datasets/pilot/days/<pid>/<date>.json`, keyframes (public-domain films: from their video, or else the shared screen), the manifest. Each event gets its `reaction` (what the participant said and showed, what the others in a group call said (`others_said`; the film gets `watched_with`), their ratings, heart rate peak, the arousal estimate and the mismatches inside it) and its `film_scene` (film data only: MovieNet's synopsis of the scenes that played, or the frame descriptions and the film's own dialogue) | `pilot/process.py` `export`, `pilot/reactions.py` |

Status, warnings and token use: `data/pilot/interim/<pid>/<date>/status.json`; the full log is `log.txt` next to it.
To process by hand: `python tools/process_pilot_day.py --pid P01 --date 2026-12-11` (add `PILOT_FAKE_OPENAI=1`
for a dry run that sends nothing).

**The participant needs at least 30 min of heart rate on the day:** the app compares their sketch with their
body relative to their usual level that day. Processing warns when a day has less. For the pilot, every hour of
the day counts towards that level (manifest `reflect.awake_hours` `[0, 24]`), since films are often watched late.

## The reflection agent (pilot days)

On pilot days the app uses one agent for the whole reflection (`memory-palace/agent`, smolagents, OpenAI's
Responses API with the key in `.env.local`) in place of its pattern, pick and guide agents. The app's code still
sets each reply's type, the cue ladder, the turn check and regeneration, the crisis check and the study's
conditions; the agent chooses, words and looks things up.

| When | What the agent does | Tools |
|---|---|---|
| After the participant lists what they remember | Chooses and orders the moments to reflect on (the plan); later moments of the run take the plan's next one without asking again. Code checks every item: reflectable, not chosen yet, no numbers or body talk in the reason shown before the sketch, no avoided topic | `get_candidates` (the app's rule rank and code scores), `get_profile`, `check_avoid`, `get_patterns` (code only), `get_their_reaction`, `get_scene`, `body_arousal`, `find_mismatches` |
| Each reply in the conversation | Writes the reply. What processing found for the moment is in what it reads by default; the film's scene only after the participant's own account | the app's own tools (cards, check-ins, precedent, patterns, safety), which run in the browser, and the four above |
| After the rewrite | Saves one insight about the participant to `profiles/<pid>.json` `insights` (a survey re-import keeps them) | none |

If the agent fails or is slow, the classic agents take over for that step (the session logs `agent` and
`single_error`). `?agent=classic` in the URL turns it off. Endpoint: `server/agent.ts` (`/api/agent/*`), one
Python process per task.

Scoring outside the agent: `python tools/score_pilot_sessions.py` scores every saved session of a pilot day into
`data/pilot/scores/` (drawing vs body before and after, details gained, feeling recall against the ratings while
watching, film recall against the film card by one fixed model call, semantic granularity (the detail score's
details about what happened) apart from emotional vocabulary granularity (its emotion and thought details, and the
emotion words in their own words: different and specific words, their level, and which they took from the guide;
`agent/emotion_words.py`), and the agent: its order against the rule's
and the film's, avoided-topic violations, tools used, fallbacks, turn checks and reply time), with
`summary.json` comparing sessions by which agent picked. `--no-llm` skips the film recall check.

## Known limits

- The arousal estimate from the body is weak for one person (see above) and lags by up to 5 minutes; valence from
  the body is at chance and is not used. PPG beats from the watch are noisier than the ECG or chest-strap beats
  most of the training data came from.
- MovieNet aligns its synopsis to the film for only some of its films, and its copy may be a different cut from
  the one watched. Check the synopsis count on the upload page, and set the time offset if processing warns that
  the lengths differ.

- The timestamp and thumbnail are found automatically. Check the preview on the upload page the first time a
  researcher's setup is used, and fix the boxes with a layout file if needed (see "The static scripts").
- Zoom's timestamp needs at least 11 s of recording near its start and near its end, as every digit must pass
  through the seconds before the digits can be read. The original upload, which holds the film, stays in `raw/`.
- Without a recording of the participant alone, their words and the film's dialogue cannot be told apart, so none
  of it is shown to them as their own words.
- Zoom's local recording leaves out the computer's sound, so its voice track is taken as the participant's. A
  separate webcam microphone hears the film too: its lines that match a *film only* recording are removed, and
  without one, film dialogue may be kept as the participant's speech (a warning says so).
- If the Biosignal Live window was covered or off the shared screen, the flashes are not found and the Zoom start
  comes from Zoom's timestamp, or, without one, from the file name or creation time (a warning says so). A white
  scene in the film can look like a flash; matching two or more flash times rules it out.
- Zoom's timestamp is in the recording computer's time zone and by its clock. When that computer is not the
  participant's, check that both clocks are set automatically; processing warns if the recording does not
  overlap any film.
- Zoom's thumbnail is small (224x126 in a 2784x1440 recording) and shows whoever is speaking, so the researcher's
  camera is best left off. A webcam recording of the participant gives better face descriptions.
- An upload's date is only its name. Its clock starts at the local midnight before its first film, so films from
  another day and the part of a film after midnight keep their times and heart rate (a moment after midnight
  reads "24:30"). A start typed for a recording goes on whichever night puts it nearest the films. One upload can
  cover at most two days.
- A reflection run offers every film not reflected on yet, from any upload. A film is used up once one of its
  moments has been reflected on and saved (the participant's `data/user-memories/pilot/<pid>.json`, and a copy
  in that browser's storage), so a test run under a participant's ID uses up films too. To run one film of your
  choice (again, or out of order), use *reflect on one film* on the console: it opens the participant's link with
  `&film=<film id>`, which offers only that film's moments.
- A transcript's speakers are Zoom's display names: a participant renamed mid-call shows up as two speakers. Lines
  Zoom transcribed from the shared film's sound are dropped only when they match the film's known dialogue.
- The resting baseline (`watcher_log.json` `baseline`) is not used yet.
- With *Share sound* off nothing of the film is heard, so the event model knows a copyrighted film only from its
  title, the researcher's notes and the participant's reactions: a short synopsis in Notes helps it.
