"""Convert one EgoLife person-day into a Memory Palace dataset, and report the sizes.

    python tools/build_egolife.py                         # A1_JAKE DAY1
    python tools/build_egolife.py --person A2_ALICE --day DAY3 --name Alice
    python tools/build_egolife.py --skip-video            # reuse interim/video/ (the slow step)

Steps: video features (+ a low-res copy, for the size comparison) -> episodes (LLM, cached) ->
simulated signals -> export to data/datasets/egolife/. Needs the raw files in data/egolife/raw/
(see egolife/config.py) and OPENAI_API_KEY (environment or the repo's .env.local).
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))  # memory-palace/

from egolife import config as C  # noqa: E402
from egolife import export, segment, video  # noqa: E402

# Whole dataset on Hugging Face (lmms-lab/EgoLife), for extrapolation: 6 people x 7 days of video.
EGOLIFE_TOTAL_BYTES = 512.2e9
EGOLIFE_PERSON_DAYS = 42


def size(paths) -> int:
    return sum(p.stat().st_size for p in paths if p.is_file())


def report(person: str, day: str, doc: dict) -> dict:
    raw_video = size((C.EGOLIFE / person / day).glob("*.mp4"))
    raw_ann = size((C.EGOLIFE / "EgoLifeCap").rglob(f"{person}_{day}_*.srt"))
    lowres = size((C.INTERIM / "lowres" / person / day).glob("*.mp4"))
    day_json = size([C.EXPORT / "days" / person / f"{doc['date']}.json"])
    media = size((C.EXPORT / "media" / person / day).glob("*.jpg"))
    site = day_json + media
    r = {
        "person": person, "day": day, "episodes": len(doc["episodes"]),
        "bytes": {"raw_video": raw_video, "raw_annotations": raw_ann, "site_day_json": day_json, "site_keyframes": media,
                  "site_total": site, "lowres_video": lowres},
        "ratios": {"site_vs_raw": site / raw_video, "lowres_vs_raw": lowres / raw_video},
        "extrapolated_all_42_person_days_bytes": {
            "raw": EGOLIFE_TOTAL_BYTES,
            "site": site / raw_video * EGOLIFE_TOTAL_BYTES,
            "site_plus_lowres": (site + lowres) / raw_video * EGOLIFE_TOTAL_BYTES,
        },
        "llm_usage": segment.usage_total(),
    }
    (C.INTERIM / f"report_{person}_{day}.json").write_text(json.dumps(r, indent=1), encoding="utf-8")
    mb = lambda b: f"{b / 1e6:,.1f} MB"  # noqa: E731
    gb = lambda b: f"{b / 1e9:,.2f} GB"  # noqa: E731
    print(f"\n{person} {day}: {r['episodes']} episodes")
    print(f"  raw video          {gb(raw_video)}   (+ annotations {mb(raw_ann)})")
    print(f"  site data          {mb(site)}   (day file {mb(day_json)}, keyframes {mb(media)})  = {r['ratios']['site_vs_raw']:.3%} of raw")
    print(f"  low-res video      {mb(lowres)}   = {r['ratios']['lowres_vs_raw']:.1%} of raw (360p, 10 fps; optional)")
    e = r["extrapolated_all_42_person_days_bytes"]
    print(f"  all of EgoLife:    raw {gb(e['raw'])} -> site {gb(e['site'])}, with low-res video {gb(e['site_plus_lowres'])}")
    return r


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--person", default="A1_JAKE")
    ap.add_argument("--day", default="DAY1")
    ap.add_argument("--name", default=None, help="the wearer's first name (default: from --person)")
    ap.add_argument("--skip-video", action="store_true", help="reuse interim/video/<person>_<day>.json")
    ap.add_argument("--workers", type=int, default=4)
    a = ap.parse_args()
    name = a.name or a.person.split("_")[1].title()
    t0 = time.time()
    if not a.skip_video or not (C.INTERIM / "video" / f"{a.person}_{a.day}.json").exists():
        print("1 video features"); video.run(a.person, a.day, workers=a.workers)
    print("2 episodes (LLM)"); eps = segment.run(a.person, a.day, name)
    print("3-4 simulated signals + export"); doc = export.run(a.person, a.day, name, eps)
    report(a.person, a.day, doc)
    print(f"done in {time.time() - t0:.0f} s -> {C.EXPORT}")


if __name__ == "__main__":
    main()
