"""Run the DAPPER pipeline end to end.

    python -m dapper.run                 # all steps (needs PYTHONPATH=src, or tools/build_dapper.py)
    python -m dapper.run --skip-physio   # reuse interim/physio/*.parquet (the slow step)
"""

from __future__ import annotations

import argparse
import time

from . import config as C
from . import episodes, inspect_data, load_drm, load_esm, load_physio, match, validate, windows


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--skip-physio", action="store_true", help="reuse interim physiology parquet files")
    ap.add_argument("--no-export", action="store_true", help="do not write the Memory Palace dataset")
    a = ap.parse_args()
    t0 = time.time()

    def step(name: str) -> None:
        print(f"[{time.time() - t0:6.1f}s] {name}", flush=True)

    step("1 inspect"); inspect_data.run()
    step("2 ESM"); esm = load_esm.run()
    step("3 DRM"); drm = load_drm.run()
    if not a.skip_physio or not (C.INTERIM / "physio").exists():
        step("4 physiology"); load_physio.run()
    step("5 windows"); ef, df = windows.run(esm, drm)
    step("6 match"); pairs = match.run(esm, drm)
    step("7-8 episodes + descriptions"); eps, days = episodes.run(esm, drm, pairs, ef, df)
    step("9 validation"); validate.run()
    if not a.no_export:
        from . import export_palace
        step("export to Memory Palace"); export_palace.run()
    step(f"done: {len(eps)} episodes, {len(days)} days")


if __name__ == "__main__":
    main()
