# Somatic Reflection

**Augmenting emotional event recall through biosignal-informed agentic dialogues.**
MIT MAS.S60 final project · Jad Bendarkawi, Lee Hyung Woon, Manasi Vaidya

People watch a full-length film wearing a smartwatch. Days later, they pick a moment from the film, draw how it felt and describe it. Then they see their drawing against their heart's record. Next they either talk it through with an AI agent, or look back at the same material alone. Finally they draw and describe it again. We compare how their recollection changed between the two conditions.

| | |
|---|---|
| Final report | *to be added* |
| Presentation | *to be added* |
| 30-second demo video | *to be added* |
| Study data | [data/pilot-study/](data/pilot-study/) |

## Study design

A within-subject pilot with 3 participants (the three of us) and 3 films. Films 1 and 2 were watched alone, each on a different day. Film 3 was watched together.

| | Day 1 · alone | Day 2 · alone | Day 3 · together |
|---|---|---|---|
| | *The Deadly Companion* (1961) | *Charade* (1963) | *The Bird with the Crystal Plumage* (1970) |

**While watching**, each person's recordings were:
- heart rate from a Galaxy Watch;
- face and speech from a Zoom recording on the laptop;
- 1–7 check-ins every 5 minutes, asked over the film by the [Film Clock](extension/film-clock/) extension.

**0–2 days later**, each person reflected alone on about 4 moments per film. Each moment was randomly assigned to one of two conditions, half each, so every participant did both:

| Same in both | Condition (randomized per reflection) | Same in both |
|---|---|---|
| **First recall:** sketch calm → excited, and describe it<br>**Reveal:** the sketch against the heart data | **A · Agent-guided reflection (13 moments):** a conversation with the agent, which shows evidence one piece at a time (heart rate, stills, clips, an earlier moment) and draws on its notes about the person from earlier films<br>**B · Look back alone (12 moments):** no agent and no chat; the clip, heart rate and check-ins are all on screen at once | **Second recall:** redraw and describe it again<br>**Trust:** memory, the body record, somewhere between, or not sure |

**What we measured:**
- the gap between each sketch and the body record, first vs second sketch;
- how many specific details people gave in their own descriptions;
- two 7-point ratings after each phase ("helped me recall more accurately / in more detail");
- the trust question;
- the full conversation traces, tool calls and versions of the agent's user model.

## How the system works

```
Capture (watch + laptop) ─► processing ─► film moments + body record ─┐
                                                                     ▼
Participant ◄─► reflection app ◄─► orchestrator ◄─► LLM (plan · reply · insight · update_model)
                                        │
                                        ├─► tools: film index · viewing record · earlier reflections
                                        └─► after each film: save the insight, rewrite the user model
```

- **Capture:**
  - The Galaxy Watch heart rate is recorded with Biosignal Live, plus the logger in [memory-palace/watch-app/](memory-palace/watch-app/).
  - The check-ins come from [extension/film-clock/](extension/film-clock/), which [server/stream.ts](server/stream.ts) and [server/export.ts](server/export.ts) record and export.
  - The Zoom recording holds the face and speech.
- **Processing:** [memory-palace/pilot/](memory-palace/pilot/), started by [tools/process_pilot_day.py](memory-palace/tools/process_pilot_day.py). It aligns the recordings on film time and transcribes the speech. It finds each film's emotional events, which become the moments people reflect on. It also estimates arousal per minute from the heart signal with a 7-class model, using either the person's own model or a general one adjusted to them ([pilot/emotion.py](memory-palace/pilot/emotion.py), [pilot/personal.py](memory-palace/pilot/personal.py)).
- **Agent:** [memory-palace/agent/single.py](memory-palace/agent/single.py), a [smolagents](https://github.com/huggingface/smolagents) agent on `gpt-5.5`.
  - It plans which moments to suggest, writes each reply, and saves an insight after each conversation.
  - Between films it rewrites a versioned user model ([agent/usermodel.py](memory-palace/agent/usermodel.py)).
  - Its tools read the film index (scenes as text only: it never sees frames), the viewing record and earlier reflections. They also show evidence cards to the participant.
- **Code controls:** [src/core/orchestrator.ts](src/core/orchestrator.ts) handles the turn types, the cue ladder, the limits (10 turns, 4 evidence cards), a check on each reply with one regeneration, and safety.
- **App:** React + Vite ([src/](src/)), with a Node API ([server/](server/)). It also has a researcher console for uploads, processing and session review.
- **Hosting:** Google Cloud Run, with data in a Cloud Storage bucket ([deploy/](deploy/), [Dockerfile](Dockerfile)). Every push to `pilot` deploys ([.github/workflows/deploy.yml](.github/workflows/deploy.yml)).

## Reproduce

Requirements: Node 22, and Python 3.11 or later.

```bash
git clone https://github.com/jad-bend/biosignal-reflection.git
cd biosignal-reflection
npm install
python -m venv .venv && . .venv/bin/activate
pip install -e "memory-palace[dev,pilot,agent]"
```

**1. Score the study sessions.** This recomputes the per-session measures and the condition summaries from [data/pilot-study/](data/pilot-study/). It makes no model calls.

```bash
cd memory-palace
PILOT_EXPORT_DIR=../data/pilot-study python tools/score_pilot_sessions.py \
  --sessions ../data/pilot-study/sessions --out ../data/pilot-study-scores --no-llm
```

The output has one score file per session plus `summary.json`. That file includes the recall ratings by condition (agent n = 13, look back n = 12). The film recall check is the only model call, and `--no-llm` skips it.

**2. Run the app on synthetic data.** It walks through the full reflection with a scripted agent, so no API key is needed.

```bash
python memory-palace/tools/make_pilot_demo.py
npm run dev        # open http://localhost:5173/?llm=scripted and enter P01, P02 or P03
```

To run the live agent, copy `.env.example` to `.env.local` and set `OPENAI_API_KEY`.

**3. Tests:** `npm test` (99 tests) and `cd memory-palace && pytest` (64 tests).

**Not in the repo:**
- The raw recordings: Zoom video of faces, and the film files.
- The stills and clips cut from the films. *The Bird with the Crystal Plumage* is under copyright.
- The emotion model weights. The general model is trained partly on unpublished data, and the personal models are fitted on our heart data.

Without the weights, processing a new viewing works, but it doesn't estimate arousal. To run it, put the weights in `data/models/emotion/`.

## Repository map

| Path | What it is |
|---|---|
| [src/](src/) | Reflection app: the reflection flow, charts, chat, researcher console |
| [server/](server/) | API: sessions, data, agent calls, uploads, Film Clock recording |
| [memory-palace/agent/](memory-palace/agent/) | The reflection agent, its tools, the user model and scoring |
| [memory-palace/pilot/](memory-palace/pilot/) | Processing a viewing: alignment, speech, film events, emotion estimates |
| [memory-palace/tools/](memory-palace/tools/) | Command-line entry points (process a day, score sessions, make demo data) |
| [extension/film-clock/](extension/film-clock/) | Chrome extension for the check-ins during the film |
| [memory-palace/watch-app/](memory-palace/watch-app/) | Galaxy Watch logger (Android) |
| [prompts/](prompts/) | Agent prompts, versioned (the study used `v0.9`) |
| [data/pilot-study/](data/pilot-study/) | The study's sessions, processed film days and profiles |
| [tests/](tests/), [memory-palace/tests/](memory-palace/tests/) | Test suites |
| [deploy/](deploy/) | Cloud Run deployment scripts |

**More detail:**
- [memory-palace/docs/PILOT.md](memory-palace/docs/PILOT.md): runbook for adding a study day.
- [memory-palace/docs/DATA_FORMAT.md](memory-palace/docs/DATA_FORMAT.md): data format.
- [docs/reflection-grounding.md](docs/reflection-grounding.md): the research the reflection cues are based on.
