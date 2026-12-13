"""Process one pilot participant's study day into data/datasets/pilot/ (steps: pilot/process.py).

    python tools/process_pilot_day.py --pid P01 --date 2026-12-11
    python tools/process_pilot_day.py --pid P01 --date 2026-12-11 --date 2026-12-12 --only body
                                                                  heart rate only, several uploads in turn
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
    ap.add_argument("--date", required=True, action="append", help="YYYY-MM-DD, the upload's date (repeat for several, run in turn)")
    ap.add_argument("--only", choices=["body"], help="body: heart rate, movement and estimates only; keeps the moments, speech and frames")
    a = ap.parse_args()
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", a.pid) or not all(re.fullmatch(r"\d{4}-\d\d-\d\d", d) for d in a.date):
        raise SystemExit("--pid: letters, digits, - and _; --date: YYYY-MM-DD")
    sys.exit(max(run(a.pid, d, a.only) for d in a.date))


if __name__ == "__main__":
    main()
