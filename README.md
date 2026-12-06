# Biosignal Reflection: a reflection layer for Memory Palace

Text-only reflection on top of Memory Palace. One episode per session (flow v3):

**Pick → Sketch → Reveal → Talk → Revise**

1. **Pick** a moment. Suggestions come with a short teaser reason, different for each. Only moments that can be compared with the body's record are offered (see [Choosing the suggestions](#choosing-the-suggestions)).
2. **Sketch:** draw how intense the moment felt, from start to end, on a blank chart over the episode's time window. Add an optional note and rate one scale (Feeling, unpleasant ↔ pleasant). No body data is on screen or in the record yet.
3. **Reveal:** the body's record draws in over the sketch. Where the two differ is shaded, and one plain sentence names the biggest difference. Then: *"Which feels more right to you here, your memory or this record?"*
4. **Talk** with one neutral **Reflection guide** (up to 6 replies). The chart stays above the chat. The first reply asks about the biggest difference.
5. **Revise:** redraw the line over the faded first one, answer the "which feels more right" question again, and update the description in your own words. A final chart shows the first sketch, the revised sketch and the body together. **Save to Memory Palace** stores the revised sketch and description on the episode.

The app runs on **Memory Palace data**: real DAPPER participants, prepared by the data add-on in [memory-palace/](memory-palace/) (see [Memory Palace data](#memory-palace-data)). A fresh clone runs on a committed **sample of 3 DAPPER participants** (`data/samples/dapper-sample/`). The full dataset (87 participants) is built locally. With `?data=demo` it uses the synthetic, DAPPER-shaped demo data instead.

## Run it

```bash
git clone https://github.com/jad-bend/biosignal-reflection.git
cd biosignal-reflection
npm install
npm run dev            # http://localhost:5173/?condition=routed  (DAPPER participant 2026 if the data is built, else demo P2026)
```

- **Without an API key** the guide is *scripted* (fixed replies that use the same tools, reply types, checks and logging). This is enough to test the whole flow.
- **With a live model:** `cp .env.example .env.local`, then set **one** key: `ANTHROPIC_API_KEY` (Claude, model in `src/core/config.ts`) or `OPENAI_API_KEY` (model from `OPENAI_MODEL`, default `gpt-5.5`). Restart `npm run dev` after editing it. If both keys are set, Claude is used unless `REFLECTION_PROVIDER=openai`. Keys are read only by the local server (`server/`); the browser never sees them. `.env.local` is gitignored. The study bar shows which model is running, and every session records it (`model`, plus `turns[].model` for the model that actually served each turn).
- **Pick one provider for the whole study.** The prompts and checks are the same for both, but the two models behave differently, so mixing them would confound the condition comparison. The OpenAI path (`server/openaiProvider.ts`) uses the Responses API. Claude-only extras (prompt caching control, the refusal fallback, preserved thinking) don't apply there.
- Force scripted mode with `?llm=scripted` in the URL, or `REFLECTION_LLM=scripted` in `.env.local`.
- Production-style: `npm run build && npm start` serves the app and API on port 8787.

### URL parameters

| Param | Values | |
|---|---|---|
| `pid` | e.g. `2026` (default), `1001` … | DAPPER participant: only the 87 with wristband data (three cohorts: 25–29 Nov, 2–6 Dec, 9–13 Dec 2019). Demo data: `P2026` (default), `P1013`, `P3051`, `P4120`, `P5207`, `P6118`, each with one or more weeks between 11 Nov and 6 Dec 2019. The **participant · week** picker in the top bar (calendar + searchable list) sets `pid` and `date`. |
| `data` | `demo` | Use the demo data even if Memory Palace data is available. The **DAPPER · Demo** switch in the top bar sets this. |
| `condition` | `routed` (default) / `switching` | Between-subjects condition (§4). Assign per participant. |
| `date` | e.g. `2019-12-06` | Day to open on (default: the participant's last day). |
| `llm` | `scripted` | Use the scripted guide even if a key is configured. |
| `ds` | e.g. `dapper`, `egolife`, `study` | Which Memory Palace dataset (the top-bar switch sets it). |
| `view` | `researcher` | Field-study researcher view: processed moments and session plans (defaults to `ds=study`). Not for participants. |

## Conditions

Both conditions show the same **Reflection guide**: one name, one icon, one colour. The approach (*how it felt* = `emotion` mode, *what happened* = `reasoning` mode) is logged per reply but never shown during the chat.

- `?condition=routed`: Condition A. The policy picks one approach for the whole session, from the sketch: drawn calmer than the body (minimized) → how it felt; drawn more intense (magnified) → what happened.
- `?condition=switching`: Condition B. The policy picks the approach every reply. The first reply uses the session route; after that the person's latest message decides.

After the last reply, both conditions show the same disclosure pattern: *"Tonight's guide focused on how it felt / what happened, because your sketch and your body's record differed."* In switching it says *"moved between how it felt and what happened"*. `disclosure_shown` is set when it's actually on screen.

**Identical across conditions:** the model, effort level, tools, turn limit, system prompt and UI. Before every reply the orchestrator appends a short system message naming the mode and the reply type (`prompts/v0.5/mode.md`). Only *which* mode is chosen, and *when*, differs.

## Changing prompts

Prompts are versioned Markdown in `prompts/<version>/` (current: `v0.5`; earlier versions kept for reference):

| File | Used for |
|---|---|
| `system.md` | Shared rules; `{{EMOTION_MODE}}` / `{{REASONING_MODE}}` are filled from the next two files |
| `emotion.md`, `reasoning.md` | Mode instructions (how it felt / what happened), including what the closing summary covers |
| `mode.md` | Per-turn system message: mode, reply number, reply type |
| `turn-first.md`, `turn-open.md`, `turn-reflect.md`, `turn-distress.md`, `last-turn.md` | The note for each reply type |
| `turn-vary.md` | Asks for a different validation move from the previous reply's, in fresh words |
| `check.md` | Turn check: opens with validation, validation move, grading, advice, telling feelings, data claims |
| `session-start.md` | First user message: ids, the biggest difference in plain words, and the "which feels more right" answer |
| `classify.md` | Language check: catastrophizing / all-or-nothing / minimizing / strong distress |
| `tiebreak.md` | Router tie-break when the rules don't decide |

To change prompts, copy the folder (`cp -r prompts/v0.5 prompts/v0.6`), edit it, and set `promptVersion` in `src/core/config.ts`. Every session record stores `prompt_version`. **Freeze the folder before the study.**

Other study settings (turn limit, evidence card limit, regenerations, router thresholds, selector weights, the optional `none` route, model, effort) are in `src/core/config.ts`.

## Memory Palace data

Memory Palace is the data side and lives in [memory-palace/](memory-palace/), a Python add-on with its own README:
- the DAPPER pipeline, which turns raw downloads into episodes with in-the-moment and recalled ratings, recall flags and wristband signals;
- the ring service, which streams and records heart rate;
- the data format ([memory-palace/docs/DATA_FORMAT.md](memory-palace/docs/DATA_FORMAT.md)).

Data lives in `data/`. Everything there is gitignored except `data/samples/`:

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

**Field study** (`?view=researcher`, defaults to the `study` dataset): for each participant, check the moments processing produced (from their own Aria glasses and Samsung watch, see [memory-palace/docs/STUDY.md](memory-palace/docs/STUDY.md)), then build the session plan: 4 moments, 2 per recording day, one **system** and one **control** per day, conditions alternating in order, the first one counterbalanced across participants. Swap moments that won't work, then lock it. Plans are saved to `data/study/plans/<dataset>/<pid>.json` (gitignored) with every change logged; `src/core/studyPlan.ts` builds them and the session flow reads them.

**A recorded person reflects** (`scripts/simulate-egolife.ts`): a model plays the wearer, e.g. EgoLife's Jake, with only their own day as memory. They go through the whole flow with the live guide: pick, sketch, reveal, talk, redraw, save. The script writes `data/exports/egolife-sim-<ts>/` (`report.md`, `session.json`, `curves.svg`) and saves the revised memory, so the app shows it under "In your words". It needs a live key.

```bash
npx tsx scripts/simulate-egolife.ts [--ds egolife] [--pid A1_JAKE] [--condition routed|switching]
```

**On iOS instead of web:** the flow and the session JSON stay the same. `src/core/sketch.ts` is the part to port (body curve, resampling, divergence, the plain sentence); it is pure and has unit tests to port with it.

## How the sketch and the body are compared

All in `src/core/sketch.ts`:

- **Sketch:** 60 points over the episode window, `[t_sec, intensity 0..1]`. Drawing over part of the line replaces that part. Gaps are filled linearly. **Next** needs 60% of the window drawn.
- **Body curve:** heart rate relative to the person's baseline, averaged with skin conductance when available, smoothed over 7 minutes, then scaled 0..1 using the person's own range across the waking day (2nd percentile to the day's highest point). The dashed **"your usual"** line is the baseline on the same scale. The scaling is logged in `body_curve_meta`.
- **Divergence** (logged before and after): `mean_signed_gap` (sketch − body; negative = minimized, positive = magnified), `mean_abs_gap`, `peak_time_error_sec`, `end_gap` (last 20% of the window, the peak-end check), and `largest_divergence` (the contiguous stretch, gap ≥ 0.1 with the same sign, with the largest area: start, end, sign).
- **Shading:** every stretch with a gap ≥ 0.1. Warm (the sketch colour) = remembered as more intense; cool (the body colour) = remembered as calmer. The largest stretch is shaded darker.
- **The sentence** under the reveal names the largest stretch in plain words, for example: *"You drew it settling after 10 minutes; your heart stayed up until the end."* No technical terms. The same sentence goes to the guide.
- **Animation:** the body line draws in over 1.2 s (ease-in) and the shading and sentence fade in after it. Both are switched off under `prefers-reduced-motion`.

## Research outputs

### Session log

Each session is saved after every change, so incomplete sessions are kept:

- to the browser's `localStorage`, exported with **Export sessions (JSON)** in the study bar;
- and, when the local server is running, to `data/sessions/<session_id>.json` (gitignored).

Flow v3 fields (§6 of the spec): `sketch_before`, `sketch_after`, `body_curve`, `divergence_before`, `divergence_after`, `valence_before`, `trust_choice`, `trust_choice_after`, `description_before`, `description_after`, `description_diff` (`added` / `removed`, word level), `routing` (`mode`: `feelings` / `what_happened`, `reason`, `inputs`), `turns`, `disclosure_shown`, and `interaction` (`sketch_redraws`, `time_on_sketch_ms`, `time_on_reveal_ms`, plus `revise_redraws` and `time_on_revise_ms`). Also `sketch_note` (the optional note), `divergence_plain` (the sentence shown) and `body_curve_meta`.

- `description_before` is the optional note if given, otherwise the episode's current description (the person's own words from an earlier reflection, or the generated text).
- `sketch_redraws` counts Clear presses plus strokes after the first. `routing.mode` uses the spec's names; turns keep the internal `emotion` / `reasoning`.

Kept from earlier versions: `route` (with the rule `signals` that fired), per-turn `mode`, `mode_reason`, `mode_decided_by`, the serving `model`, `latency_ms`, `word_count`, `question_count`, `ungrounded_numbers`, `validation_move`, `has_question`, `turn_plan` (`first` / `open` / `reflect_only` / `distress` / `closing`) with `plan_reason`, the full `check`, `regenerated` drafts, `text_flags`, `ready_signal`, `chat_closed`, `safety`, `ended_reason`, and `api_transcript` (the raw API messages, for exact replay).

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

Runs six personas in both conditions. Each draws a sketch shaped against its episode's body record (settled early, flat and calm, intense throughout, roughly the body), then talks and redraws: the pilot scenario (`pilot-exposed`: project meeting, "exposed", "I feel like death", "once I started speaking it got better"), calm-but-activated, dramatizer, terse, "just tell me how I felt" (with a correction), and crisis language. Writes `report.md` and `sessions.json` to `data/exports/simulate-<timestamp>/`.

- **Hard checks (the run fails):**
  - no body data in the record before the sketch; divergence computed at the reveal;
  - the flow completes, the revised description is saved to the episode, the disclosure is shown, and `divergence_after` and `routing` are logged;
  - the first reply asks one question about where the sketch and the record differ;
  - at most one question per reply, no banned jargon or grading, validation only after strong distress, at least a third of replies reflection only, at most two evidence cards, and a closing summary with no question last;
  - crisis language stops the session; corrections are linked; every field is present.
- **Warnings (review by hand):** replies over 50 words, two replies opening with the same four words, advice, ungrounded numbers, an unexpected route, regenerated replies, and replies still failing the check.

`npm test` runs the unit tests: body curve, sketch filling, divergence fields, the plain sentence on 5 episodes, description diff, routing from the sketch gap, the whole flow through to the saved memory, turn rules, pick reasons, tool scoping, crisis stop, append-only transcript, and error rollback.

## How it works

```
src/core/            framework-free; runs in the browser and in Node
  types.ts           Episode / signals / user memory data model (the adapter target)
  memoryPalace.ts    ← plug-in point: Memory Palace data, or the demo store
  palace.ts          Memory Palace format → Episode / DaySignals
  demoData.ts        synthetic DAPPER-shaped data (seeded)
  sketch.ts          body curve, sketch resampling, divergence, the plain sentence, description diff
  selector.ts        §5.1 weighted-sum selector, teaser reasons, baselines
  policy.ts          router (A) and per-turn mode policy (B), language check, tie-break
  tools.ts           read-only tools, scoped to the session's one episode
  orchestrator.ts    sketch → reveal → route → agent loop (turn plan, tool rounds, turn check) → revise → save
  turnCheck.ts       reply types, evidence limit, banned words, turn check
  llm/               provider interface + scripted provider
  safety.ts          crisis-language check + resources
  session.ts         the session record
src/ui/reflect/      ReflectFlow (steps), Curves (sketch pad + chart), Chat
server/              local API: LLM proxy for Claude or OpenAI (key stays here), session files,
                     Memory Palace data (palace.ts)
memory-palace/       Python data add-on: DAPPER pipeline, ring service, data format
prompts/v0.5/        versioned prompts
scripts/             offline selector, scripted-user simulator
```

- **Routing is code first.** Rules decide whenever exactly one direction fires:
  - *minimized → how it felt:* `mean_signed_gap` ≤ −0.1, or the Feeling rating ≥ 1.5 points more pleasant than the check-in;
  - *magnified → what happened:* `mean_signed_gap` ≥ +0.1, or catastrophizing language in the note.

  The route is decided after the "which feels more right" answer, so it's logged among the inputs. The model is called only for the language check and for ties (neither or both directions); its choice is logged as `decided_by: "model"`.
- **Body data lock:** the reflection opens full screen, so the day view is out of sight. Before the sketch is submitted, nothing about the body is computed into the record and no chart shows it. (Memory Palace's own day view shows the day's signals; see decision 2.)
- **Pick reasons** tease without explaining, and the top suggestions each get a different one: *"You remember this one differently than you rated it at the time."* (check-in vs night recall differ), *"Something in this hour didn't settle."* (heart slow to settle), *"Your body reacted strongly while you were with {people}."*, otherwise *"This one stood out in your day."* and two more fallbacks.
- **The guide (v0.5).** Prompts carry the tone: validation in fresh words (DBT levels of validation), no coaching or advice, no grading, no jargon, plain-language evidence. Code enforces what can be counted:
  - *Before each reply* code picks its type. `first`: validate, then name the biggest difference and ask one question about it. `closing`: the 6th reply, or after "Ready to remember it again"; it sums up and ends with what changed compared to the first line. `distress`: validation only after strong distress. `reflect_only`: after two replies in a row with a question. Otherwise `open`: validate, then at most one question.
  - *Evidence cards:* at most 2 per session, never on reflection-only or closing replies.
  - *After each reply* a check counts questions, words and banned terms, catches a reply that opens with the same four words as an earlier one, and a small model call judges validation, advice, telling feelings and data claims. A reply that fails is regenerated once; the second draft is shown even if it still fails, and the failure is logged.
- **Corrections:** "That's not right" appears only on replies that make a claim about the person's data. It sends a `[Correction]` message quoting the reply and marks it `corrected_by_user`.
- **Crisis:** a deterministic check runs on all free text (the note, chat messages, the revised description) *before* any model call. The guide also has a `flag_safety_concern` tool. Either one stops the session and shows resources. Figures of speech ("I feel like death") are treated as distress, not crisis. Review this with the IRB.

## Decisions for the team

1. **`none` route.** Implemented but off (`enableNoneRoute`). When on, it's offered only through the tie-break and skips the chat, straight to Revise.
2. **Body data on the day view.** Inside the reflection nothing shows the body before the sketch. But the day view shows the day's heart rate and arousal, and a person may have looked at it before reflecting. If the sketch must be a clean baseline, the day view could hide signals for un-reflected moments. Also, one teaser reason (*"Your body reacted strongly…"*) hints at intensity before the sketch; it's from the spec, so it's kept.
3. **Temperature.** Claude Opus 5.5 doesn't accept a temperature setting, so "same temperature" holds by construction. Depth is fixed with `effort` instead.
4. **Refusal fallback** (Claude only). A declined turn is re-run on a fallback model; `turn.model` records which model answered.
5. **Crisis resources are placeholders.** Replace `CRISIS_RESOURCES` in `src/core/safety.ts` and the note in `CrisisPanel` with the IRB-approved list and protocol. Nothing is sent to anyone automatically.
6. **"Your heart" in the sentence.** The body curve averages heart rate and skin conductance when both exist, but the sentence says "your heart" (plainer than "your body's arousal"). If the skin signal dominates for a person, the wording may need to change.
7. **Study population (Memory Palace data).** Only the 87 DAPPER participants with wristband data are included. The other 55 have no body record, so the sketch-vs-body comparison can't happen for them.
8. **Selector changes vs §5.1, tuned on real data.** Only moments the reveal can show (15 min to 2 h, body record for at least half) are suggested, and moments with both a check-in and a night recall rank first. The weights moved from 0.3/0.3 to arousal 0.25 and recall gap 0.35. Arousal uses the 90th percentile instead of the peak and counts 0 during exertion. See [Choosing the suggestions](#choosing-the-suggestions). Weights and length limits are in `CONFIG.selector`; eligibility and ranking order are in `src/core/selector.ts` (`isSuggestible`, `scoreEpisodes`).

Out of scope: voice, real-time capture, weekly patterns, accounts, cross-episode retrieval in chat, the iOS build.
