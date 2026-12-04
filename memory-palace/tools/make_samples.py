"""Copy a few DAPPER participants into the committed sample dataset (data/samples/dapper-sample/).

    python tools/make_samples.py                        # default: 1001, 2026, 3002 (one per cohort week)
    python tools/make_samples.py --participants 1001,2026

Needs the local DAPPER build (tools/build_dapper.py): the app-format export in data/datasets/dapper/
and the processed files in <DAPPER_DIR>/processed/. The sample is a verbatim subset of both, plus
a manifest that says where it comes from. DAPPER is open access on Synapse (syn22418021, no access
requirements) and was shared with the participants' consent; cite Shui et al. (2021) when using it.
"""

from __future__ import annotations

import argparse
import json
import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))  # memory-palace/

from dapper import config as C  # noqa: E402

DEFAULT = ["1001", "2026", "3002"]
OUT = C.DATA / "samples" / "dapper-sample"

README = """# DAPPER sample

A few participants from DAPPER, copied verbatim from this repo's DAPPER pipeline
(`memory-palace/`), so the app and its tests run on real data without the full dataset.
Regenerate with `python memory-palace/tools/make_samples.py`.

**Participants:** {participants}. Each has one full week (Monday to Friday) with wristband data.

- `manifest.json`, `days/<participant>/<date>.json`: the app's format (`memory-palace/docs/DATA_FORMAT.md`).
  These include episodes, in-the-moment and recalled ratings, recall flags, and 30 s heart rate, skin
  conductance and movement.
- `processed/`: the pipeline's agent-facing files (`episodes.jsonl`, `days.jsonl`,
  `description_meta.json`), filtered to these participants. The 1 Hz physiology files they refer
  to are not included, so `physio.series_path` is dropped.

Labels are English translations of the dataset's codes. Event descriptions are template sentences
built from place, people, activity and time; the original texts were withheld by the authors.

**Source:** Shui X. et al. *A dataset of daily ambulatory psychological and physiological recording
for emotion research.* Scientific Data 8, 161 (2021). doi:10.1038/s41597-021-00945-4. Data:
Synapse syn22418021 (doi:10.7303/syn22418021), open access. Participants consented to data
sharing, and the data are de-identified. Please cite the paper, and don't attempt to re-identify
anyone.
"""


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--participants", default=",".join(DEFAULT), help="comma-separated participant ids")
    pids = [p.strip() for p in ap.parse_args().participants.split(",") if p.strip()]

    src = C.PALACE_EXPORT
    manifest = json.loads((src / "manifest.json").read_text(encoding="utf-8"))
    by_id = {p["id"]: p for p in manifest["participants"]}
    missing = [p for p in pids if p not in by_id]
    if missing:
        sys.exit(f"not in {src}: {', '.join(missing)}")
    no_body = [p for p in pids if not by_id[p].get("has_physio")]
    if no_body:
        sys.exit(f"no wristband data (the app only includes participants with body signals): {', '.join(no_body)}")

    if OUT.exists():
        shutil.rmtree(OUT)
    (OUT / "days").mkdir(parents=True)
    for pid in pids:
        shutil.copytree(src / "days" / pid, OUT / "days" / pid)

    sample = {k: v for k, v in manifest.items() if k not in ("participants", "generator")}
    sample.update({
        "id": "dapper-sample",
        "name": f"DAPPER sample ({len(pids)} participants)",
        "description": (f"{len(pids)} participants copied verbatim from the DAPPER export, for running the app without "
                        "the full dataset. " + manifest.get("description", "")),
        "sample": True,
        "source": {"repository": "Synapse", "id": "syn22418021", "doi": "10.7303/syn22418021", "access": "open",
                   "consent": "participants consented to data sharing (Shui et al. 2021, Methods)"},
        "participants": [by_id[p] for p in pids],
        "generator": "memory-palace/tools/make_samples.py",
    })
    (OUT / "manifest.json").write_text(json.dumps(sample, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")

    proc = OUT / "processed"
    proc.mkdir()
    keep = set(pids)
    for name in ("episodes.jsonl", "days.jsonl"):
        rows = [json.loads(ln) for ln in (C.PROCESSED / name).open(encoding="utf-8")]
        rows = [r for r in rows if r["participant_id"] in keep]
        for r in rows:  # points at a local 1 Hz parquet file that isn't part of the sample
            if isinstance(r.get("physio"), dict):
                r["physio"].pop("series_path", None)
        text = "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows)
        (proc / name).write_text(text, encoding="utf-8", newline="\n")
    shutil.copyfile(C.PROCESSED / "description_meta.json", proc / "description_meta.json")

    (OUT / "README.md").write_text(README.format(participants=", ".join(pids)), encoding="utf-8", newline="\n")
    n_days = sum(len(by_id[p]["days"]) for p in pids)
    size = sum(f.stat().st_size for f in OUT.rglob("*") if f.is_file())
    print(f"wrote {OUT}: {len(pids)} participants, {n_days} days, {size / 1024:.0f} KB")


if __name__ == "__main__":
    main()
