"""Score the saved reflection sessions of pilot days, outside the agent (agent/score.py), into data/pilot/scores/.

    python tools/score_pilot_sessions.py                       every session in data/sessions/
    python tools/score_pilot_sessions.py --no-llm              without the film recall check (no OpenAI call)
    PILOT_FAKE_OPENAI=1 python tools/score_pilot_sessions.py   dry run: canned answers, nothing sent
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from agent.score import SCORES, score_all  # noqa: E402
from pilot import config as C  # noqa: E402


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--sessions", type=Path, default=C.ROOT / "data" / "sessions")
    ap.add_argument("--out", type=Path, default=SCORES)
    ap.add_argument("--no-llm", action="store_true", help="skip the film recall check (the only model call)")
    a = ap.parse_args()
    print(json.dumps(score_all(a.sessions, a.out, not a.no_llm), indent=1))


if __name__ == "__main__":
    main()
