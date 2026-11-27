# Wise(r) Mind: reflection layer for Memory Palace

Text-only reflection agents on top of Memory Palace, following HANDOFF v2. One episode per session:

**Pick → Solo recall → Chat with an agent → Re-recall → Compare**

The session runs full screen, one step per screen, in a single reading column. Each recall is two screens: write in your own words, then rate the four scales.

The app runs today as a standalone page on **synthetic, DAPPER-shaped demo data**. Memory Palace plugs in through a single adapter file (see [Plugging in Memory Palace](#plugging-in-memory-palace)).

## Run it

```bash
npm install
npm run dev            # http://localhost:5173/?pid=P2026&condition=routed
```

- **Without an API key** the agents are *scripted* (fixed question banks that use the same tools, evidence cards and logging). This is enough to test the whole flow.
- **With a live model:** `cp .env.example .env.local`, then set **one** key: `ANTHROPIC_API_KEY` (Claude, model in `src/core/config.ts`) or `OPENAI_API_KEY` (model from `OPENAI_MODEL`, default `gpt-5.5`). Restart `npm run dev` after editing it. If both keys are set, Claude is used unless `WISER_PROVIDER=openai`. Keys are read only by the local server (`server/`); the browser never sees them. `.env.local` is gitignored. The study bar at the top shows which model is running, and every session records it (`model`, plus `turns[].model` for the model that actually served each turn).
- **Pick one provider for the whole study.** The prompts and checks are the same for both, but the two models will behave differently, so mixing them would confound the condition comparison. The OpenAI path (`server/openaiProvider.ts`) translates the transcript to Chat Completions. Claude-only extras (prompt caching control, the refusal fallback, preserved thinking) don't apply there; effort maps to `reasoning_effort`.
- Force scripted mode with `?llm=scripted` in the URL, or `WISER_LLM=scripted` in `.env.local`.
- Production-style: `npm run build && npm start` serves the app and API on port 8787.

### URL parameters

| Param | Values | |
|---|---|---|
| `pid` | `P2026` (default), `P1013`, `P3051`, `P4120`, `P5207`, `P6118` | Demo participants, week of 2–6 Dec 2019. P2026's Friday is hand-written: it has one clear Emotion case (14:00), one clear Reasoning case (16:00) and one tie (09:00). |
| `condition` | `routed` (default) / `switching` | Between-subjects condition (§4). Assign per participant. |
| `date` | `2019-12-02` … `2019-12-06` | Day to open on. |
| `llm` | `scripted` | Use the scripted agent even if a key is configured. |

## Switching condition

`?condition=routed`: Condition A. The Emotion agent (coral, heart) **or** the Reasoning agent (slate blue, brain) runs for the whole session, chosen once after solo recall. The person sees the reason ("Why this agent?") and can switch to the other agent; each switch is logged in `agent_override`.

`?condition=switching`: Condition B. One neutral "Reflection guide". The policy picks the mode every turn, and each reply carries a small `emotion` / `reasoning` label. No manual switching.

**What is identical across conditions:** the model, effort level, tools, turn limit and system prompt. Both conditions use **the same system prompt**, which contains both mode instructions. Before every reply, the orchestrator appends a short system message naming the mode and the reply type for that turn (`prompts/v0.4/mode.md`). Only *which* mode is chosen, and *when*, differs between conditions, plus the UI identity. Every user message also runs the same language check in both conditions, so latency and logs stay comparable.

## Changing prompts

Prompts are versioned Markdown in `prompts/<version>/`:

| File | Used for |
|---|---|
| `system.md` | Shared rules (§5.4); `{{EMOTION_MODE}}` / `{{REASONING_MODE}}` are filled from the next two files |
| `emotion.md`, `reasoning.md` | Mode instructions |
| `mode.md` | Per-turn system message: mode, turn number, reply type |
| `turn-open.md`, `turn-reflect.md`, `turn-distress.md`, `last-turn.md` | The note for each reply type (open, reflection only, after distress, closing) |
| `turn-vary.md` | Asks for a different validation move from the previous reply's |
| `check.md` | Turn check: opens with validation, validation move, grading, telling feelings, data claims |
| `session-start.md` | First user message (session and episode ids) |
| `classify.md` | Language check: catastrophizing / all-or-nothing / minimizing / strong distress |
| `tiebreak.md` | Router tie-break when the rules don't decide |

To change prompts, copy the folder (`cp -r prompts/v0.4 prompts/v0.5`), edit it, and set `promptVersion` in `src/core/config.ts`. Every session record stores `prompt_version`. **Freeze the folder before the study.**

Other study settings (turn limit, evidence card limit, regenerations, router thresholds, selector weights, the optional `none` route, model, effort) are all in `src/core/config.ts`.

## Plugging in Memory Palace

Everything reads episodes through the `MemoryStore` interface (`src/core/types.ts`). To switch from demo data to Memory Palace:

1. Implement `MemoryStore` over Memory Palace's data, mapping their episode fields onto `Episode` and their signals onto `DaySignals`. **We need from the teammate:** the episode field names, and how signals are stored (sample rate, units, baseline).
2. Replace the placeholder chip logic in `src/core/discrepancy.ts` with theirs. Ours is reverse-engineered from their UI (±1 point on feeling and energy).
3. Return their store from `getMemoryStore()` in `src/core/memoryPalace.ts`.
4. UI: add the **Reflect** tab (`src/ui/reflect/ReflectFlow.tsx`) to their episode drawer and the **Reflect on today** button to their day view. Then delete our stand-in `DayView` / `EpisodeDrawer`. Swap `src/ui/parts.tsx` (cards, dots, charts) and the tokens in `styles.css` for their components and tokens. Coral and slate blue are used only for agent identity.

If it's easier to export data than share code, dump it to the JSON shape in `src/core/jsonStore.ts` and use `createJsonStore()`.

## Research outputs

### Session log (§7)

Each session is saved after every change, so incomplete sessions are kept:

- to the browser's `localStorage`, exported with **Export sessions (JSON)** in the study bar;
- and, when the local server is running, to `data/sessions/<session_id>.json` (gitignored).

The record has every field in §7, plus a few additive diagnostics:

- per turn: `mode_reason`, `mode_decided_by`, the serving `model`, `latency_ms`, `word_count`, `question_count`, and `ungrounded_numbers` (numbers in a reply that appear in no tool result or user message);
- per agent turn (v0.4): `validation_move` (`reflection` / `unspoken` / `make-sense` / `normalize` / `none`), `has_question`, `turn_plan` (`open` / `reflect_only` / `distress` / `closing`) with `plan_reason`, the full `check`, and `regenerated` (any draft that failed the check, with its problems; never shown to the person);
- on user turns: `ready_signal` when the person pressed "Ready to remember it again"; on the session: `chat_closed`;
- on user turns: `text_flags`;
- on the session: `route.signals` (which rules fired), `entry_point`, `safety`, `ended_reason`, and `api_transcript` (the raw API messages, for exact replay).

### Offline episode selector (§8A)

```bash
npm run select                               # demo data, ranked per participant-day
npm run select -- --unit week --pid P2026    # rank over a week
npm run select -- --input dump.json          # a real dataset in jsonStore.ts format
```

Writes three files to `data/exports/selector-<timestamp>/`:

- `episodes.csv`: one row per episode, with every feature, the raw values behind it, score, rank, and its rank under each baseline (random with a fixed seed, most recent, arousal only);
- `picks.json`: the top-k picks with reasons, and each baseline's top-k;
- `config.json`: weights and settings, for reproducibility.

### Scripted users (§9.7)

```bash
npm run simulate -- --scripted     # free, deterministic
npm run simulate                   # uses Claude if a key is configured (costs API credits)
```

Runs six personas in both conditions: the v0.3 pilot scenario (`pilot-exposed`: project meeting, "exposed", "I feel like death", "once I started speaking it got better"), calm-but-activated, dramatizer, terse, "just tell me how I felt" (with a correction), and crisis language. Writes `report.md` and `sessions.json` to `data/exports/simulate-<timestamp>/`.

- **Hard checks (the run fails):** the flow completes, crisis language stops the session, corrections are linked to the agent turn they correct, every §7 field is present, and mode, reason, turn plan, validation move and `has_question` are logged on every turn. From v0.4 also: at most one question per reply, no banned jargon or grading, the reply after strong distress has no question and no evidence, at least a third of replies are reflection only, at most two evidence cards, and the last reply is a closing summary with no question.
- **Warnings (review by hand):** replies over 50 words, ungrounded numbers, an unexpected route, regenerated replies, and replies still failing the check after regeneration.

`npm test` runs unit tests for chips, selector, router, switching policy, tool scoping, evidence locking, crisis stop, append-only transcript, and error rollback.

## How it works

```
src/core/            framework-free; runs in the browser and in Node
  types.ts           Episode / signals data model (the adapter target)
  memoryPalace.ts    ← plug-in point
  demoData.ts        synthetic DAPPER-shaped data (seeded)
  selector.ts        §5.1 weighted-sum selector + baselines
  policy.ts          §5.2 router (A) and per-turn mode policy (B), language check, tie-break
  tools.ts           §5.3 read-only tools, scoped to the session's one episode
  orchestrator.ts    §5.5 loop: policy → turn plan → agent call (tool rounds) → turn check → log
  turnCheck.ts       v0.4 reply types, evidence limit, banned words, turn check
  llm/               provider interface + scripted provider
  safety.ts          crisis-language check + resources
  session.ts         §7 record
server/              local API: LLM proxy for Claude or OpenAI (key stays here), session files
prompts/v0.4/        versioned prompts (v0.3 kept for reference)
scripts/             offline selector, scripted-user simulator
```

- **Routing is code first.** The rules in `policy.ts` decide whenever exactly one direction fires:
  - *under-acknowledged:* intensity gap ≤ −0.2, or solo feeling ≥ 1.5 points more pleasant than the check-in;
  - *over-dramatized:* gap ≥ +0.2, or catastrophizing language.

  The model is called only for the language check and for ties (neither or both directions). Its choice and justification are logged as `decided_by: "model"`.
- **Intensity** = mean of (energy − 1)/4 and (negative − 1)/4. **Evidence intensity** = mean of the check-in intensity and the body arousal (0..1), using whichever exist.
- **Condition B per turn:** the first turn uses the session route. After that, the latest user message decides: catastrophizing or all-or-nothing language switches to reasoning, minimizing switches to emotion. With no new signal, the mode carries over, so it doesn't flip on noise.
- **Evidence lock:** the reflection opens full screen, so the day view (with its check-ins, chips and signals) is out of sight for the whole session. Before solo recall is submitted, the session holds no evidence and the agent tools aren't reachable (the chat hasn't started). Suggestion reasons are neutral by default (see decision 2), and the day list shows no "remembered differently" chips.
- **Grounding:** tools are the only source of facts, and they refuse every episode id but the session's own. Replies are checked for numbers that appear in no tool result; these are logged, not blocked.
- **Corrections:** "That's not right" appears only on replies that make a claim about the person's data (an evidence card, or a statement about their body, check-in or record, as judged by the turn check). It sends a `[Correction]` message quoting the corrected reply, marks that turn `corrected_by_user`, and the prompt tells the agent to accept it and move on.
- **Reflection agents (v0.4): heard first, fewer questions.** The prompts carry the tone (validation moves from DBT's levels of validation, no grading, no jargon, plain-language evidence, closing summaries). Code enforces what can be counted:
  - *Before each reply* code picks its type. `closing` is the 8th reply, or the reply after the person presses "Ready to remember it again". `distress` follows strong distress in their last message (keyword list OR the language check) and gets validation only. `reflect_only` follows two replies in a row with a question. Anything else is `open`: validate, then at most one question. Every reply counts toward the 8.
  - *Evidence:* the card tool refuses after 2 cards per session, and on any reflection-only or closing reply.
  - *After each reply* a check counts the questions, the words and the banned terms, and a small model call judges whether the reply opens with validation and labels the move. A reply that fails is regenerated once with the reasons. The second draft is shown even if it still fails, and the failure is logged.
  - *Ending:* the chat ends only after a planned closing reply, so a reply that happens to sound like a summary never cuts the person off.
- **Crisis:** a deterministic check runs on all free text *before* any model call. The agent also has a `flag_safety_concern` tool. Either one stops the session and shows resources. Figures of speech about how bad a moment felt ("I feel like death") are treated as distress, not crisis. In a v0.4 pilot run the model flagged that phrase, so the prompt now spells out the difference. Review this with the IRB.

## Decisions for the team

1. **`none` route (§4 open decision).** Implemented but off (`enableNoneRoute` in config). When on, it's offered only through the tie-break and skips straight to Compare.
2. **Suggestion reasons are neutral by default.** The handoff's wording ("Your body was very activated here, and you remembered it as calmer") tells the person the direction of the gap *before* their solo recall, which would bias the pre measure. By default reasons name what stood out without a direction ("Your body signals stood out, and your notes from the time and from that evening differ."). Set `selector.reasonStyle: 'full'` for the handoff's wording.
3. **Temperature.** Claude Opus 5.5 doesn't accept a temperature setting, so "same temperature" holds by construction. Depth is fixed with `effort` instead: `medium` for agent turns, `low` for the classifier and tie-break.
4. **Refusal fallback.** The server enables Anthropic's server-side fallback, so a turn the model declines is re-run on a fallback model rather than failing mid-session. `turn.model` records which model actually answered, so those turns can be flagged or excluded. Turn it off with `useServerFallback: false`.
5. **Crisis resources are placeholders.** Replace `CRISIS_RESOURCES` in `src/core/safety.ts` and the note in `CrisisPanel` with the IRB-approved list and protocol. Nothing is sent to anyone automatically.
6. **Recall scales.** Participants answer positive and negative as whole numbers 1–5. Memory Palace's check-ins are decimals (2.8 / 5), presumably item means. If they come from several items, the recall forms should ask the same items.
7. **The copying caveat (§8B) stands.** Evidence is shown before re-recall in both conditions. Granularity and episodic detail are the measures that can't be copied from a scale.

## Status vs. definition of done (§11)

| | |
|---|---|
| Full session end to end in both conditions | ✅ in the browser and the simulator, with the **scripted** agent. The live Claude path compiles and is wired through the same loop, but hasn't been run against the API yet (no key on the build machine). Run `npm run simulate` with a key before piloting. |
| Evidence hidden until solo recall | ✅ |
| Router / mode decisions logged with reasons; overrides logged | ✅ |
| Agents only cite tool results; corrections handled and logged | ✅ tools-only by prompt and tool scoping, plus a logged ungrounded-number check; corrections ✅ |
| Selector runs offline and exports ranked picks + features | ✅ |
| Session JSON export with every §7 field, incomplete sessions included | ✅ |
| README | ✅ |

Out of scope, per §10: voice, real-time capture, weekly patterns, accounts, cross-episode retrieval in chat.
