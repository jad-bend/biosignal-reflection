"""Process one pilot participant's study day into data/datasets/pilot/ (steps: pilot/process.py).

    python tools/process_pilot_day.py --pid P01 --date 2026-12-11
    PILOT_FAKE_OPENAI=1 python tools/process_pilot_day.py ...     dry run: canned answers, nothing sent to OpenAI

The researcher page (?view=researcher) uploads the files and starts this; run it by hand to reprocess.
Progress: data/pilot/interim/<pid>/<date>/status.json.
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from pilot.process import run  # noqa: E402


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--pid", required=True)
    ap.add_argument("--date", required=True, help="YYYY-MM-DD, the study day")
    a = ap.parse_args()
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", a.pid) or not re.fullmatch(r"\d{4}-\d\d-\d\d", a.date):
        raise SystemExit("--pid: letters, digits, - and _; --date: YYYY-MM-DD")
    sys.exit(run(a.pid, a.date))


if __name__ == "__main__":
    main()
