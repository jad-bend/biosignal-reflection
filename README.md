# Biosignal Reflection: a reflection layer for Memory Palace

Text-only reflection on top of Memory Palace. One moment per session:

**Remember → Pick → Sketch → Reveal → Talk → Revise**

The study measures two things: recall **accuracy** (the person's drawing of a moment against their body's record, before and after) and recall **granularity** (how detailed their account gets through the conversation). One central agent, the **Reflection guide**, runs the conversation. Specialist agents prepare for it, and code does every measurement (see [The agents](#the-agents-v06)).

1. **Remember** (from *Reflect on today*): list the day's events from memory, before anything is shown. Opening a moment from the day view skips this step.
2. **Pick:** while the agents look over the day, its moments circle over the day's heart rate and skin signals. The pick agent then chooses one moment worth a second look, based on what was left off the list and the person's patterns, and says why. *Choose a different moment* opens the full list. Only moments that can be compared with the body's record are offered (see [Choosing the suggestions](#choosing-the-suggestions)).
3. **Sketch:** draw how intense the moment felt, from start to end, on a blank chart over the moment's time window. Then, if they want, write about what happened and how it felt, and rate one scale (Feeling, unpleasant ↔ pleasant). No body data is on screen or in the record yet.
4. **Reveal:** the body's record draws in over the sketch. Where the two differ is shaded, and one plain sentence names the biggest difference. Then: *"Which feels more right to you here, your memory or this record?"*
5. **Talk** with the **Reflection guide** (up to 6 replies). The chart stays above the chat. The first reply asks about the biggest difference. The guide digs with cues (what came just before, the body at a given minute), an earlier similar moment, and the person's patterns, and invites them to name a pattern in their own words.
6. **Revise:** redraw the line over the faded first one, answer the "which feels more right" question again, and update the description in your own words. A final chart shows the first sketch, the revised sketch and the body together. **Save to Memory Palace** stores the revised sketch and description on the episode.

The app runs on **Memory Palace data**: real DAPPER participants, prepared by the data add-on in [memory-palace/](memory-palace/) (see [Memory Palace data](#memory-palace-data)). A fresh clone runs on a committed **sample of 3 DAPPER participants** (`data/samples/dapper-sample/`). The full dataset (87 participants) is built locally. With `?data=demo` it uses the synthetic, DAPPER-shaped demo data instead.

## Pilot (movie-watching days)

The site is set up for the pilot. Participants watch films wearing a Galaxy Watch; each film's viewing export
(the watcher log, Film Clock, ratings and Biosignal Live's heart rate) and the Zoom recording are processed
into film → event moments ([memory-palace/docs/DATA_FORMAT.md](memory-palace/docs/DATA_FORMAT.md#pilot-movie-watching-days)).

1. **Participant ID.** The site opens on an ID screen (no `?pid`). The ID is looked up, case-insensitive, in
   the `pilot` dataset (or `pilot-demo` if there is no real one); an unknown ID is refused.
2. **Reflect or timeline.** Reflecting skips the timeline until the reflection is over.
3. **How many moments** (1–4). Then: Remember (once) → the pick agent chooses an event from the films not
   reflected on yet (every upload counts, whatever its date; a film drops out once one of its moments has been
   reflected on and saved, `src/core/pool.ts`),
   using the participant's profile (`profiles/<pid>.json`: the baseline survey and the researchers' notes, set on
   `?view=profiles`) → sketch → reveal → talk → revise. After the
   first moment it moves on; from the second on it asks **"Recall another one?"**, so people can stop early
   or go past their plan. Each moment is its own session, linked by `run` (`id`, `index`, `planned`, `exclude`).
4. The run ends on the timeline.

**Adding a study day** (researchers): open `?view=researcher` and choose each film's viewing export (the .zip, or
its files one by one); the page fills in the participant, the day and the film from it and shows what it holds.
Set each film's kind, add a few lines about the participant, and choose the Zoom recording (mp4): it is checked
right away, with a preview of the parts that are cut out of it. Uploads resume after a dropped connection.
**Save and process** runs `memory-palace/tools/process_pilot_day.py`. Static scripts (no AI) turn the exports into
data streams and cut out of the Zoom recording only Zoom's timestamp (to sync it), the participant's thumbnail
(name blacked out) and the sound; nothing else of the shared screen is kept. OpenAI, with the key in `.env.local`,
then gets the voice for speech-to-text, face frames and the viewing to find the film's emotional events. The page
shows each step and its warnings; the participant can reflect on the day once it is done. Runbook: [memory-palace/docs/PILOT.md](memory-palace/docs/PILOT.md)
(server side: `server/pilot.ts`, page: `src/ui/ResearcherUpload.tsx`).

Try it on synthetic data: `python memory-palace/tools/make_pilot_demo.py`, then `npm run dev` and enter
`P01`, `P02` or `P03` (add `?llm=scripted` to avoid model calls). Once a real `pilot` dataset exists the ID
screen looks there instead; open the demo with `?ds=pilot-demo&pid=P01`. Settings are under `pilot` in
`src/core/config.ts`; the pilot prompts are `prompts/v0.7` (v0.6 with a film-aware pick prompt).

## Run it

```bash
git clone https://github.com/jad-bend/biosignal-reflection.git
cd biosignal-reflection
npm install
npm run dev            # http://localhost:5173/  (DAPPER participant 2026 if the data is built, else demo P2026)
```

- **Without an API key** the guide is *scripted* (fixed replies that use the same tools, reply types, checks and logging). This is enough to test the whole flow.
- **With a live model:** `cp .env.example .env.local`, then set **one** key: `ANTHROPIC_API_KEY` (Claude, model in `src/core/config.ts`) or `OPENAI_API_KEY` (model from `OPENAI_MODEL`, default `gpt-5.5`). Restart `npm run dev` after editing it. If both keys are set, Claude is used unless `REFLECTION_PROVIDER=openai`. Keys are read only by the local server (`server/`); the browser never sees them. `.env.local` is gitignored. The study bar shows which model is running, and every session records it (`model`, plus `turns[].model` for the model that actually served each turn).
- **Pick one provider for the whole study.** The prompts and checks are the same for both, but the two models behave differently, so mixing them would confound the comparison across participants. The OpenAI path (`server/openaiProvider.ts`) uses the Responses API. Claude-only extras (prompt caching control, the refusal fallback, preserved thinking) don't apply there.
- Force scripted mode with `?llm=scripted` in the URL, or `REFLECTION_LLM=scripted` in `.env.local`.
- Production-style: `npm run build && npm start` serves the app and API on port 8787.

### URL parameters

| Param | Values | |
|---|---|---|
| `pid` | e.g. `2026` (default), `1001` … | DAPPER participant: only the 87 with wristband data (three cohorts: 25–29 Nov, 2–6 Dec, 9–13 Dec 2019). Demo data: `P2026` (default), `P1013`, `P3051`, `P4120`, `P5207`, `P6118`, each with one or more weeks between 11 Nov and 6 Dec 2019. The **participant · week** picker in the top bar (calendar + searchable list) sets `pid` and `date`. |
| `data` | `demo` | Use the demo data even if Memory Palace data is available. The **DAPPER · Demo** switch in the top bar sets this. |
| `date` | e.g. `2019-12-06` | Day to open on (default: the participant's last day). |
| `debug` | `1` | Show the researcher controls: the study bar (condition, model, prompt version, **Export sessions**), the **DAPPER · Demo** switch and the participant picker. Hidden by default so participants don't see them. |
| `llm` | `scripted` | Use the scripted guide even if a key is configured. |
| `ds` | e.g. `pilot`, `pilot-demo`, `dapper`, `egolife` | Which Memory Palace dataset (the top-bar switch sets it). |
| `view` | `researcher` | Researcher page: add a pilot study day (upload the viewing exports and the Zoom recording; processing starts from there). Not for participants. |
| `precedent` | `similar` / `contrasting` / `none` | Force the study condition (default: rotates across a person's sessions). |
| `dev` | `1` | Open the agent activity viewer and log agent steps to the console. |

## The agents (v0.6)

Fixed code does every measurement; the agents choose, word and dig. Each agent logs its tool calls, and each has a code fallback (used in scripted mode and if a call fails), recorded as `by`.

| Goal | Measured in code | What the agents do |
|---|---|---|
| **Recall accuracy** (drawing vs data) | The drawing vs the body record, part by part: shape, most intense point, ending, how long the intense part lasted, and stretches explained by moving (`accuracy.ts`). The written blurb's claims vs the records (`recallMeasures.ts`). Both before and after the conversation. | The guide reads the comparison (`get_solo_recall`) and chooses which part to explore with the person, as a question. |
| **Recall granularity** (through conversation) | Detail score on the blurb, the rewrite and every chat message (Autobiographical Interview categories). Which cue was given, and the detail before and after it. | The guide digs: the moments around this one, the body at a given minute, glasses footage (stub), an earlier moment, and patterns. When the person seems stuck, code gives it the next rung of the cue ladder (`cues.ts`). |
| **One central agent** | The orchestrator runs the steps and decides each reply's type. | The pattern agent and the pick agent work before the conversation. The guide is the central agent in the conversation and reads their results through its tools. |

Every rule above, and the research behind it, is in [docs/reflection-grounding.md](docs/reflection-grounding.md).

| Step | What happens | Agentic part | Measured (session field) |
|---|---|---|---|
| Remember | The person lists what they remember, before anything is shown. | The list is matched to the day's moments (`recallMatch.ts`). | `free_recall`, `recall_match` (remembered / missed / unrecorded) |
| Swirl | The day's moments circle over the day's heart rate and skin signals while the agents work; their steps show in plain words (`DaySwirl.tsx`). | **Pattern agent** (`patternAgent.ts`) looks through earlier days, chooses up to 4 patterns and suggests names; code re-tests each. **Pick agent** (`pickAgent.ts`) looks over the day and chooses one moment: left off the list, stood out, or connects to a pattern (fitting or breaking it). | `patterns`, `pick` (with the rule's pick as a baseline) |
| Sketch + write | Draw how intense it felt, then write about it if they want, before the reveal. | Claim check (`recallMeasures.ts`): each checkable claim vs the records. | `accuracy_before`, `claims_before`, `details_before` |
| Talk | The guide, with tools for what came just before and after, the body at a given minute, camera/audio (stub for Aria), the earlier moment, the patterns, and recording the person's name for a pattern. When the person seems stuck, code nudges the next cue (least suggestive first). Otherwise it nudges the earlier moment from reply 2 and a pattern near the end. | Which cue to offer, when, and how to word it. | `pattern_names`, tool calls, `cue` per reply, `details` per message |
| Revise | Redraw and rewrite. | | `accuracy_after`, `accuracy_change`, `divergence_after`, `claims_after`, `details_after` |

**Detail score** follows the Autobiographical Interview (Levine et al., 2002): internal details (event, time, place, perceptual, emotion/thought) vs external ones.

**The study manipulation** (`precedent_mode`): the earlier moment set beside the chosen one is `similar` (went the same way), `contrasting` (went the other way) or `none`, rotated within each person. It tests the question: do patterns pull a memory toward "how it usually goes", or help people see themselves more clearly? The key moments are the ones that **break** a pattern (`pattern_fit`).

**Memory search** (`memorySearch.ts`) is a stand-in for Hyung's memory tree: anything implementing `MemoryIndex` replaces it.

**Agent activity viewer (for demos and debugging):** open with `?dev=1`, the study bar's **Agent activity** link, or **Ctrl+.**. A dark panel docks on the right and the app shrinks beside it. It shows every step live, colour-coded by who did it:
- pattern agent, pick agent and guide tool calls;
- each model call (purpose, time, tokens);
- the orchestrator's reply type and nudges, including the cue-ladder rung and why;
- the measurements (recall match, drawing vs record, blurb and rewrite checks).

Click a row for its full input and output. Filters hide one agent at a time. The same events go to the browser console as collapsed groups (in dev builds, or with `?dev=1`). Everything comes from `src/core/activity.ts`, and nothing there is saved: the session record stays the source of truth. Once the viewer has been opened, a small **agent activity** button stays at the bottom left, including during a reflection. So use a separate browser profile for participants.

**Researcher view:** the **Patterns** link in the study bar opens every pattern the code finds for this person (with the moments behind it and its exceptions), the names they gave, and the last reflection: what the agents chose and why, their steps, the cues given with the detail before and after each, and how the redraw moved against the record, part by part. Participants don't see it.

### What the reflection tools are based on

[docs/reflection-grounding.md](docs/reflection-grounding.md) maps each tool and rule to the research behind it, with references. In short:

- **Their own account first** (free recall, then the drawing and blurb before any data), because what people see afterwards can become part of the memory.
- **Accuracy part by part** (`accuracy.ts`): people tend to remember the most intense point and the ending of an experience and lose track of how long it lasted (peak-end rule, duration neglect), so these are measured separately. Gaps where the person was moving (movement ≥ 1.5 SD above their usual) aren't treated as memory differences, and the guide doesn't open on them.
- **The cue ladder** (`cues.ts`): *invite* (more about something they said) → *context* (what they were doing just before, and where) → *body* (one minute from the record, as a question) → *senses* (what they saw or heard) → *stop*. Least suggestive first. Cues are named by what was happening, not the clock time. It stops because pushing people for details they don't remember makes them fill gaps with guesses.
- **How the guide asks:** "what" and "how" rather than "why"; feeling words offered with "or something else"; moving around the moment rather than going over one part; patterns only near the end, as hunches with their exceptions, named by the person.

### Do the patterns predict anything? (`npm run patterns:eval`)

On DAPPER (87 people, 5 days each, 1,346 moments with both an in-the-moment rating and an end-of-day recall), leaving one day out at a time:

- A person's **overall** tendency predicts the direction of their energy recall shift on a new day about 75% of the time.
- Patterns tied to a **context** (a person, place, activity or time of day) add little: about 60% vs 56% on feeling, and no better than the overall tendency on energy. Stricter rules didn't help, and in-sample stability didn't predict which ones hold.
- So the agents present every pattern as a hunch from a few days, always with its exceptions. Writes `data/exports/patterns-<ts>/`. Use `--pid <id>` to list one person's patterns, and `--prospective` to learn only from earlier days.

## The guide

Everyone talks with the same **Reflection guide**, using one system prompt (`prompts/v0.6/system.md`). Since v0.6 there are no conditions and no modes: the earlier split into a *how it felt* (emotion) guide and a *what happened* (reasoning) guide, the routed/switching conditions, the router and its model tie-break, and the end-of-session disclosure are gone. The study now measures recall **accuracy** (the sketch against the body's record, before and after) and **granularity** (how specific the recollection gets through the conversation), so the one prompt asks for both what happened and how it felt, and the biggest sketch-vs-body difference decides where it looks first.

Before every reply the orchestrator appends a short system message with the reply number and reply type (`turn.md`).

## Changing prompts

Prompts are versioned Markdown in `prompts/<version>/` (current: `v0.6`; earlier versions kept for reference, but the app only loads the current layout):

| File | Used for |
|---|---|
| `system.md` | The guide: rules, validation, evidence, and how to help the person remember (what happened and how it felt), including what the closing summary covers |
| `turn.md` | Per-turn system message: reply number, reply type |
| `turn-first.md`, `turn-open.md`, `turn-reflect.md`, `turn-distress.md`, `last-turn.md` | The note for each reply type |
| `turn-vary.md` | Asks for a different validation move from the previous reply's, in fresh words |
| `check.md` | Turn check: opens with validation, validation move, grading, advice, telling feelings, data claims |
| `session-start.md` | First user message: ids, the biggest difference in plain words, and the "which feels more right" answer |
| `classify.md` | Language check: strong distress (makes the next reply validation only), plus catastrophizing / all-or-nothing / minimizing (logged only) |
| `turn-cue.md` | The cue-ladder nudge when the person seems stuck (`{{RUNG}}` is filled from `cues.ts`) |
| `turn-precedent.md`, `turn-pattern.md` | Nudges to bring in the earlier moment, and a pattern near the end |
| `patterns.md`, `pick.md` | The pattern agent and the pick agent |
| `match.md`, `claims.md`, `granularity.md` | Matching the Remember list to the day, the claim check, and the detail score |

To change prompts, copy the folder (`cp -r prompts/v0.6 prompts/v0.7`), edit it, and set `promptVersion` in `src/core/config.ts`. Every session record stores `prompt_version`. **Freeze the folder before the study.**

Other study settings (turn limit, evidence card limit, regenerations, selector weights, model, effort) are in `src/core/config.ts`.

## Memory Palace data

Memory Palace is the data side and lives in [memory-palace/](memory-palace/), a Python add-on with its own README:
- the DAPPER pipeline, which turns raw downloads into episodes with in-the-moment and recalled ratings, recall flags and wristband signals;
- the ring service, which streams and records heart rate;
- the data format ([memory-palace/docs/DATA_FORMAT.md](memory-palace/docs/DATA_FORMAT.md)).

Data lives in `data/`. Everything there is gitignored except `data/samples/` and the participants' personal 7-class emotion models in `data/models/emotion/personal/<PID>/` (the population models stay local):

- **`data/samples/dapper-sample/`** (committed): 3 DAPPER participants copied verbatim, one per cohort week (1001, 2026, 3002), in the app's format plus the pipeline's processed files. DAPPER is open access on Synapse (syn22418021) and was shared with the participants' consent; cite Shui et al. (2021). Regenerate with `python memory-palace/tools/make_samples.py`.
- **`data/datasets/dapper/`** (local): the full build. When it's there, the app uses it instead of the sample.

How the app reads it:

1. `server/palace.ts` (part of `npm run dev` / `npm start`) reads `data/datasets/dapper/`, or `data/samples/dapper-sample/` if the full build isn't there, and serves one participant at a time. It also writes "Save to Memory Palace" to `data/user-memories/`, which the dataset rebuild never touches.
   - **Only participants with body signals are served:** for DAPPER, the 87 who wore the wristband. The reflection compares a sketch with the body's record, so people without one are left out entirely. `PALACE_ALL_PARTICIPANTS=1` serves everyone (e.g. for analysis).
2. `src/core/palace.ts` maps their format onto `Episode` / `DaySignals`. It's pure and unit-tested on a synthetic fixture (`tests/palace.test.ts`):
   - **Times:** unix seconds become local `HH:MM`.
   - **Sources:** `drm` → recalled + check-in, `drm_unmatched` → recalled only, `esm_only` → `checkin-only` (new: checked in, not recalled; dashed).
   - **Ratings:** valence/arousal/PA/NA become feeling/energy/positive/negative.
   - **Chips:** come from Memory Palace's recall flags (`recallFlags`), so both sides agree.
   - **Signals:** 30 s bins go onto a 1-minute grid. Gaps over 5 min stay gaps (NaN). `sliceSignals` skips them, the charts break there, and an episode with under 50% heart-rate coverage has no body curve.
   - **Baseline:** median and MAD-scaled spread over awake minutes outside measured exertion.
   - **Zero-length episodes** are dropped.
3. `initMemoryStore()` in `src/core/memoryPalace.ts` loads the participant before the app renders. It uses the demo store when there's no dataset or no server.

Rank real episodes offline with `npm run select -- --palace [--pid 2026]`.

**Several datasets.** The server serves every dataset it finds in `data/datasets/` and `data/samples/`, e.g. DAPPER and EgoLife. The top-bar switch moves between them and the demo data (`?ds=<key>`), and keyframes are served from each dataset's `media/` folder. EgoLife moments are **Recorded** moments: no ratings, but the panel shows **What was seen** (keyframes) and **What was said** (transcript). Their body signals are simulated from the video and labelled as such (see [memory-palace/README.md](memory-palace/README.md#egolife)).

**Pilot study days** (`?view=researcher`): a researcher uploads a participant's day and it is processed into the `pilot` dataset; see [Pilot](#pilot-movie-watching-days) and [memory-palace/docs/PILOT.md](memory-palace/docs/PILOT.md).

**A recorded person reflects** (`scripts/simulate-egolife.ts`): a model plays the wearer, e.g. EgoLife's Jake, with only their own day as memory. They go through the whole flow with the live guide: pick, sketch, reveal, talk, redraw, save. The script writes `data/exports/egolife-sim-<ts>/` (`report.md`, `session.json`, `curves.svg`) and saves the revised memory, so the app shows it under "In your words". It needs a live key.

```bash
npx tsx scripts/simulate-egolife.ts [--ds egolife] [--pid A1_JAKE]
```

**On iOS instead of web:** the flow and the session JSON stay the same. `src/core/sketch.ts` is the part to port (body curve, resampling, divergence, the plain sentence); it is pure and has unit tests to port with it.

## How the sketch and the body are compared

All in `src/core/sketch.ts`:

- **Sketch:** 60 points over the episode window, `[t_sec, intensity 0..1]`. Drawing over part of the line replaces that part. Gaps are filled linearly. **Next** needs 60% of the window drawn.
- **Body curve:** heart rate relative to the person's baseline, averaged with skin conductance when available, smoothed over 7 minutes, then scaled 0..1 using the person's own range across the waking day (2nd percentile to the day's highest point). The dashed **"your usual"** line is the baseline on the same scale. The scaling is logged in `body_curve_meta`.
- **Divergence** (logged before and after): `mean_signed_gap` (sketch − body; negative = minimized, positive = magnified), `mean_abs_gap`, `peak_time_error_sec`, `end_gap` (last 20% of the window, the peak-end check), and `largest_divergence` (the contiguous stretch, gap ≥ 0.1 with the same sign, with the largest area: start, end, sign).
- **Accuracy profile** (`src/core/accuracy.ts`, logged as `accuracy_before` / `accuracy_after` / `accuracy_change`): shape correlation, peak timing and height, end gap, the share of the moment each curve spends in its own upper half ("how long it was intense"), and stretches when the person was moving. When the largest stretch is mostly movement, the next-largest becomes the one the sentence and the guide's first reply talk about.
- **Shading:** every stretch with a gap ≥ 0.1. Warm (the sketch colour) = remembered as more intense; cool (the body colour) = remembered as calmer. The largest stretch is shaded darker.
- **The sentence** under the reveal names the largest stretch in plain words, for example: *"You drew it settling after 10 minutes; your heart stayed up until the end."* No technical terms. The same sentence goes to the guide.
- **Animation:** the body line draws in over 1.2 s (ease-in) and the shading and sentence fade in after it. Both are switched off under `prefers-reduced-motion`.

## Research outputs

### Session log

Each session is saved after every change, so incomplete sessions are kept:

- to the browser's `localStorage`, exported with **Export sessions (JSON)** in the study bar;
- and, when the local server is running, to `data/sessions/<session_id>.json` (gitignored).

Flow v3 fields (§6 of the spec): `sketch_before`, `sketch_after`, `body_curve`, `divergence_before`, `divergence_after`, `valence_before`, `trust_choice`, `trust_choice_after`, `description_before`, `description_after`, `description_diff` (`added` / `removed`, word level), `reveal_features` (sketch gaps, Feeling vs the check-in, the trust choice and the language check on the note), `turns`, and `interaction` (`sketch_redraws`, `time_on_sketch_ms`, `time_on_reveal_ms`, plus `revise_redraws` and `time_on_revise_ms`). Also `sketch_note` (the optional note), `divergence_plain` (the sentence shown) and `body_curve_meta`. Pilot: `recall_ratings`, the 7-point answers (1 not at all, 7 very much) to "Do you think the reflection helped you recall the event more accurately?", "... recall what happened in more detail?" (semantic granularity) and "... describe how you felt in more specific words?" (emotional vocabulary granularity), asked after the reveal (`reveal`), after the chat or look back (`chat`) and after the second recall (`revise`), each with `accurate`, `granular`, `emotional`, `time_ms` and `ts` (sessions from before the split have no `emotional`, and their `granular` asked "more granularly (i.e. more detailed)"). `tools/score_pilot_sessions.py` averages them per condition and phase. Pilot, two lines: when processing left an emotion estimate for the moment (`sketch_scale: "arousal"`), `sketch_before`/`sketch_after` are the calm to excited line and `sketch_valence_before`/`sketch_valence_after` the unpleasant to pleasant one; `emotion_curves` holds the estimates on the same 0..1 scale (`personal` when the participant's own models made them), `emotion_compare_before`/`emotion_compare_after` each line against its estimate (`divergence`, `accuracy`, `plain`), and `emotion_plain` the sentences shown under the two charts. `divergence_*` and `accuracy_*` stay the first line against the heart-rate record.

- `description_before` is the optional note if given, otherwise the episode's current description (the person's own words from an earlier reflection, or the generated text).
- `sketch_redraws` counts Clear presses plus strokes after the first.
- **Added in v0.6:** `free_recall`, `recall_match`, `patterns`, `pick`, `precedent_mode`, `precedent`, `pattern_fit`, `pattern_names`, `claims_before/after`, `details_before/after`, `accuracy_before/after`, `accuracy_change`; per turn, `cue` (agent replies given a cue nudge: rung and why) and `details` (detail count on each message).
- **Removed in v0.6:** `condition`, `route`, `routing`, `disclosure_shown`, and the per-turn `mode`, `mode_reason`, `mode_decided_by`. Sessions saved with v0.5 still have them; `prompt_version` tells the two apart.

Kept from earlier versions: the serving `model`, `latency_ms`, `word_count`, `question_count`, `ungrounded_numbers`, `validation_move`, `has_question`, `turn_plan` (`first` / `open` / `reflect_only` / `distress` / `closing`) with `plan_reason`, the full `check`, `regenerated` drafts, `text_flags`, `ready_signal`, `chat_closed`, `safety`, `ended_reason`, and `api_transcript` (the raw API messages, for exact replay).

### Choosing the suggestions

`src/core/selector.ts`, with settings in `CONFIG.selector`:

- **Which moments qualify** (`isSuggestible`): 15 minutes to 2 hours long, and the body's record covers at least half of the moment (the same rule the reveal uses). A day with no such moment has **Reflect on today** turned off, and the Reflect tab is off for a moment without enough body record.
- **Order:** moments with both an in-the-moment check-in and a night recall come first, so memory, the moment and the body can all be compared. Then by score.
- **Score:** a weighted sum, with recall gap 0.35, arousal 0.25, negativity 0.2, duration 0.1 and people 0.1. The recall gap leads because recall distortion is what the reflection targets.
  - Arousal uses a robust high level: the 90th percentile of heart rate and skin conductance against the person's usual, not the single highest minute. A single highest minute favoured long, spiky episodes.
  - Arousal counts 0 when the person was moving a lot (movement more than 2 sd above usual), because a raised heart rate is then likely exertion.
- **Pick cards** show the time range, duration and who was there, so moments with the same title can be told apart.

### Offline episode selector (§8A)

```bash
npm run select                               # demo data, ranked per participant-day
npm run select -- --unit week --pid P2026    # rank over a week
npm run select -- --input dump.json          # a real dataset in jsonStore.ts format
```

Writes `episodes.csv` (every feature, raw values, score, rank, baseline ranks), `picks.json` and `config.json` to `data/exports/selector-<timestamp>/`. It ranks the same pool as the app (suggestible moments only), so the baselines are compared on equal terms.

### Scripted users

```bash
npm run simulate -- --scripted     # free, deterministic
npm run simulate                   # uses the configured live model (costs API credits)
```

Runs six personas. Each draws a sketch shaped against its episode's body record (settled early, flat and calm, intense throughout, roughly the body), then talks and redraws: the pilot scenario (`pilot-exposed`: project meeting, "exposed", "I feel like death", "once I started speaking it got better"), calm-but-activated, dramatizer, terse, "just tell me how I felt" (with a correction), and crisis language. Writes `report.md` and `sessions.json` to `data/exports/simulate-<timestamp>/`.

- **Hard checks (the run fails):**
  - no body data in the record before the sketch; divergence computed at the reveal;
  - the flow completes, the revised description is saved to the episode, and `reveal_features` and `divergence_after` are logged;
  - the first reply asks one question about where the sketch and the record differ;
  - at most one question per reply, no banned jargon or grading, validation only after strong distress, at least a third of replies reflection only, at most two evidence cards, and a closing summary with no question last;
  - crisis language stops the session; corrections are linked; every field is present.
- **Warnings (review by hand):** replies over 50 words, two replies opening with the same four words, advice, ungrounded numbers, regenerated replies, and replies still failing the check.

`npm test` runs the unit tests: body curve, sketch filling, divergence fields, the plain sentence on 5 episodes, description diff, reveal features, the whole flow through to the saved memory, turn rules, pick reasons, tool scoping, crisis stop, append-only transcript, error rollback, and for v0.6: pattern tests and fit, memory search, precedents, recall matching, detail scores, the full Remember → pick → guide tools flow (`tests/agentic.test.ts`), the accuracy profile and the cue ladder (`tests/grounded.test.ts`).

## How it works

```
src/core/            framework-free; runs in the browser and in Node
  types.ts           Episode / signals / user memory data model (the adapter target)
  memoryPalace.ts    ← plug-in point: Memory Palace data, or the demo store
  palace.ts          Memory Palace format → Episode / DaySignals
  demoData.ts        synthetic DAPPER-shaped data (seeded)
  sketch.ts          body curve, sketch resampling, divergence, the plain sentence, description diff
  selector.ts        §5.1 weighted-sum selector, teaser reasons, baselines
  policy.ts          language check, reveal features
  memorySearch.ts    a person's moments across days (stand-in for the memory tree)
  patterns.ts        pattern tests, counterexamples, fit, earlier moments (precedents)
  patternAgent.ts    pattern agent (chooses and names; code tests)
  pickAgent.ts       pick agent (chooses tonight's moment) + the rule baseline
  recallMatch.ts     free recall → the day's moments
  recallMeasures.ts  claim check and detail score
  accuracy.ts        drawing vs body record, part by part (peak, end, how long, moving)
  cues.ts            when the person is stuck: the cue ladder
  activity.ts        live agent activity (viewer + console), not saved
  agentLoop.ts       shared tool-use loop for the background agents
  tools.ts           read-only tools, scoped to the session's one episode
  orchestrator.ts    sketch → reveal → agent loop (turn plan, tool rounds, turn check) → revise → save
  turnCheck.ts       reply types, evidence limit, banned words, turn check
  llm/               provider interface + scripted provider
  safety.ts          crisis-language check + resources
  session.ts         the session record
src/ui/reflect/      ReflectFlow (steps), DaySwirl (the day while the agents work), Curves (sketch pad + chart), Chat
src/ui/PatternsPanel.tsx  researcher view of patterns and the last reflection
src/ui/AgentActivity.tsx  dev viewer: agent tool calls, model calls, nudges and measures, live
docs/                what the reflection tools are based on
server/              local API: LLM proxy for Claude or OpenAI (key stays here), session files,
                     Memory Palace data (palace.ts)
memory-palace/       Python data add-on: DAPPER pipeline, ring service, data format
prompts/v0.6/        versioned prompts
scripts/             offline selector, scripted-user simulator
```

- **Body data lock:** the reflection opens full screen, so the day view is out of sight. Before the sketch is submitted, nothing about the body is computed into the record and no chart shows it. (Memory Palace's own day view shows the day's signals; see decision 2.)
- **Pick reasons** tease without explaining, and the top suggestions each get a different one: *"You remember this one differently than you rated it at the time."* (check-in vs night recall differ), *"Something in this hour didn't settle."* (heart slow to settle), *"Your body reacted strongly while you were with {people}."*, otherwise *"This one stood out in your day."* and two more fallbacks.
- **The guide (v0.6).** Prompts carry the tone: validation in fresh words (DBT levels of validation), no coaching or advice, no grading, no jargon, plain-language evidence. Code enforces what can be counted:
  - *Before each reply* code picks its type. `first`: validate, then name the biggest difference and ask one question about it. `closing`: the 6th reply, or after "Ready to remember it again"; it sums up and ends with what changed compared to the first line. `distress`: validation only after strong distress. `reflect_only`: after two replies in a row with a question. Otherwise `open`: validate, then at most one question.
  - *Evidence cards:* at most 2 per session, never on reflection-only or closing replies.
  - *After each reply* a check counts questions, words and banned terms, catches a reply that opens with the same four words as an earlier one, and a small model call judges validation, advice, telling feelings and data claims. A reply that fails is regenerated once; the second draft is shown even if it still fails, and the failure is logged.
- **Corrections:** "That's not right" appears only on replies that make a claim about the person's data. It sends a `[Correction]` message quoting the reply and marks it `corrected_by_user`.
- **Crisis:** a deterministic check runs on all free text (the note, chat messages, the revised description) *before* any model call. The guide also has a `flag_safety_concern` tool. Either one stops the session and shows resources. Figures of speech ("I feel like death") are treated as distress, not crisis. Review this with the IRB.

## Decisions for the team

0. **Free inputs.** No word or entry minimums anywhere: the Remember list, the blurb and the rewrite can all be empty. How much people write is itself something we measure (`free_recall`, `details_*`), and a minimum would distort it. The line must still cover 60% of the moment, because otherwise there's nothing to compare with the body record, and one Feeling rating is still required. An emptied rewrite keeps the person's own earlier words on the moment, never the generated text.

1. **One guide, no conditions (v0.6).** If a comparison condition comes back (for example, chat vs no chat, or the reveal vs no reveal), add it as a new session field rather than restoring the old modes.
2. **Body data on the day view.** Inside the reflection nothing shows the body before the sketch. But the day view shows the day's heart rate and arousal, and a person may have looked at it before reflecting. If the sketch must be a clean baseline, the day view could hide signals for un-reflected moments. Also, one teaser reason (*"Your body reacted strongly…"*) hints at intensity before the sketch; it's from the spec, so it's kept.
3. **Temperature.** Claude Opus 5.5 doesn't accept a temperature setting, so "same temperature" holds by construction. Depth is fixed with `effort` instead.
4. **Refusal fallback** (Claude only). A declined turn is re-run on a fallback model; `turn.model` records which model answered.
5. **Crisis resources are placeholders.** Replace `CRISIS_RESOURCES` in `src/core/safety.ts` and the note in `CrisisPanel` with the IRB-approved list and protocol. Nothing is sent to anyone automatically.
6. **"Your heart" in the sentence.** The body curve averages heart rate and skin conductance when both exist, but the sentence says "your heart" (plainer than "your body's arousal"). If the skin signal dominates for a person, the wording may need to change.
7. **Study population (Memory Palace data).** Only the 87 DAPPER participants with wristband data are included. The other 55 have no body record, so the sketch-vs-body comparison can't happen for them.
8. **Selector changes vs §5.1, tuned on real data.** Only moments the reveal can show (15 min to 2 h, body record for at least half) are suggested, and moments with both a check-in and a night recall rank first. The weights moved from 0.3/0.3 to arousal 0.25 and recall gap 0.35. Arousal uses the 90th percentile instead of the peak and counts 0 during exertion. See [Choosing the suggestions](#choosing-the-suggestions). Weights and length limits are in `CONFIG.selector`; eligibility and ranking order are in `src/core/selector.ts` (`isSuggestible`, `scoreEpisodes`).

Out of scope: voice, real-time capture, accounts, the iOS build. Glasses footage (`get_egocentric_context`) is a stub until the Aria data is in.
