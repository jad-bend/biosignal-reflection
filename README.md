# EmoRef

**Augmenting emotional event recall through biosignal-informed agentic reflection.**
MIT MAS.S60 final project · Jad Bendarkawi, Hyung Woon Lee, Manasi Vaidya

People watch a film wearing a smartwatch. Later, they pick a moment from it, sketch how it felt and describe it. Then they see their sketch next to what their heart did. Next they either talk it through with an AI agent or look back at the same material alone. Finally they sketch and describe it again.

| | |
|---|---|
| Final report | [PROJECT_DOCUMENTS/EmoRef.pdf](PROJECT_DOCUMENTS/EmoRef.pdf) |
| Presentation | [PROJECT_DOCUMENTS/EmoRef_presentation.pdf](PROJECT_DOCUMENTS/EmoRef_presentation.pdf) |
| 30-second demo video | [PROJECT_DOCUMENTS/EmoRef_video.mp4](PROJECT_DOCUMENTS/EmoRef_video.mp4) |

## The study in brief

A small within-subject pilot with the three of us as participants. The films were *Charade* (1963), *The Deadly Companions* (1961) and *The Bird with the Crystal Plumage* (1970). Within three days of each viewing, each participant reflected on a few moments from it. Each moment was randomly assigned to one of two conditions:
- **talking it through with the agent**: the agent shows heart rate, stills, clips or an earlier moment, and draws on what it learned about the person from earlier films;
- **looking back alone**: the clip, heart rate and check-ins are on screen, with no agent.

The report has the full design and results.

## Run it

You need Node 22 and Python 3.11 or later.

```bash
git clone https://github.com/jad-bend/biosignal-reflection.git
cd biosignal-reflection
npm install

# the agent and film processing run in Python
cd memory-palace
python3 -m venv .venv
.venv/bin/pip install -e ".[pilot,agent]"
cd ..

# three made-up participants with three films each, so there is something to reflect on
memory-palace/.venv/bin/python memory-palace/tools/make_pilot_demo.py

npm run dev
```

Open http://localhost:5173/, enter `P01`, `P02` or `P03`, and start a reflection.

- **Without an API key:** add `?llm=scripted` to the URL. The agent then gives fixed replies, using the same steps, tools and checks. It's enough to click through the whole flow.
- **With the real agent:** copy `.env.example` to `.env.local`, set `OPENAI_API_KEY`, and restart `npm run dev`. The agent runs on `gpt-5.5`.
- **Researcher view:** add `?debug=1` to show the researcher controls, or open `?view=researcher` to upload and process a new viewing ([runbook](memory-palace/docs/PILOT.md)).

Tests: `npm test`, and `cd memory-palace && .venv/bin/python -m pytest`.

## How it works

```
watch + laptop ─► processing ─► film moments + heart record ─┐
                                                              ▼
participant ◄─► reflection app ◄─► orchestrator ◄─► LLM (plan · reply · insight · update_model)
                                        │
                                        ├─► tools: film scenes · viewing record · earlier reflections
                                        └─► after each film: save an insight, rewrite the user model
```

- **Recording:**
  - The watch's heart rate is recorded with Biosignal Live, plus the logger in [memory-palace/watch-app/](memory-palace/watch-app/).
  - The 1–7 check-ins during the film are asked by the [Film Clock](extension/film-clock/) browser extension.
  - Face and speech come from a Zoom recording.
- **Processing:** [memory-palace/pilot/](memory-palace/pilot/) aligns everything to film time, transcribes speech, finds the film's emotional moments, and estimates arousal from heart rate.
- **The agent:** [memory-palace/agent/single.py](memory-palace/agent/single.py), built with [smolagents](https://github.com/huggingface/smolagents).
  - It picks which moments to suggest and writes each reply.
  - After each conversation it saves an insight. Between films it rewrites its notes on the person ([usermodel.py](memory-palace/agent/usermodel.py)).
  - Its tools read the film's scenes as text (it never sees the film itself), the viewing record and earlier reflections. They also show evidence cards to the participant.
- **Guardrails in code:** [src/core/orchestrator.ts](src/core/orchestrator.ts) sets the type of each turn, caps the conversation at 10 replies and 4 evidence cards, checks each reply before it's shown, and handles safety.
- **App:** React + Vite ([src/](src/)), with a Node server ([server/](server/)) that holds the API keys.

**Not included:** the study recordings, the film files, and the emotion model weights. Without the weights, processing a viewing still works but skips the arousal estimate.

## Repository map

| Path | What it is |
|---|---|
| [src/](src/) | Reflection app (the flow, charts, chat, researcher console) |
| [server/](server/) | Node server (sessions, data, agent calls, uploads, Film Clock recording) |
| [memory-palace/agent/](memory-palace/agent/) | The agent, its tools and the user model |
| [memory-palace/pilot/](memory-palace/pilot/) | Processing a viewing |
| [memory-palace/tools/](memory-palace/tools/) | Command-line tools (process a viewing, make demo data) |
| [extension/film-clock/](extension/film-clock/) | Browser extension for check-ins during the film |
| [memory-palace/watch-app/](memory-palace/watch-app/) | Galaxy Watch logger (Android) |
| [prompts/](prompts/) | Agent prompts by version (the study used `v0.9`) |
| [deploy/](deploy/) | Hosting on Google Cloud Run |
