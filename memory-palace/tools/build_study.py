"""Process one field-study participant: device files -> the app's "study" dataset. Everything runs locally.

    python tools/build_study.py --pid P01

Reads data/study/raw/<pid>/aria/*.vrs and data/study/raw/<pid>/watch/*.csv (docs/WATCH_FORMAT.md).
Steps, each cached in data/study/interim/<pid>/ so a re-run only does what is missing:
  1 convert   .vrs -> 360p video + audio + head motion   (projectaria-tools, ffmpeg)
  2 speech    speech-to-text                             (faster-whisper; GPU if available)
  3 frames    one description per 30 s                   (Ollama, STUDY_VLM_MODEL)
  4 episodes  split recordings into episodes             (Ollama, STUDY_LLM_MODEL)
  5 export    days, keyframes, watch signals             -> data/datasets/study/
A report with timings and sizes goes to data/study/interim/<pid>/report.json.

Recordings that are already converted (interim/<pid>/rec/<id>/meta.json) are processed even when their
.vrs is gone, so the raw files can be archived once step 1 is done. Recordings with nothing in them (no
RGB frames) are skipped, and one that fails to convert is listed in the report without stopping the rest.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from study import aria, asr, caption, export, llm, segment  # noqa: E402
from study import config as C  # noqa: E402
from study import watch as W  # noqa: E402


def size(p: Path) -> int:
    return sum(f.stat().st_size for f in p.rglob("*") if f.is_file()) if p.exists() else 0


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--pid", required=True)
    ap.add_argument("--tz-offset-min", type=int, help="time zone of the recordings, minutes east of UTC (default: this machine's)")
    ap.add_argument("--until", choices=["convert", "speech", "frames", "episodes", "export"], default="export")
    ap.add_argument("--redo", choices=["convert", "speech", "frames", "episodes"], action="append", default=[],
                    help="discard that step's cache first (repeatable)")
    ap.add_argument("--drop-wav", action="store_true",
                    help="delete each recording's audio.wav after speech-to-text (~115 MB/h); a later --redo speech then "
                         "uses the video's compressed audio and finds much less speech")
    a = ap.parse_args()
    dirs = C.participant_dirs(a.pid)
    recs_dir = dirs["interim"] / "rec"
    report = {"pid": a.pid, "steps": {}, "recordings": {}}
    order = ["convert", "speech", "frames", "episodes", "export"]

    def step(name):
        return order.index(name) <= order.index(a.until)

    t = time.time()
    vrs = aria.recordings(a.pid)
    print(f"{a.pid}: {len(vrs)} .vrs file(s) in {dirs['aria']}", flush=True)
    for f in vrs:
        out = recs_dir / f.stem
        print(f"1 convert {f.name} ({f.stat().st_size / 1e9:.2f} GB)", flush=True)
        try:
            aria.convert(f, out, force="convert" in a.redo)
            report["recordings"][f.stem] = {"vrs_bytes": f.stat().st_size}
        except aria.EmptyRecording as e:  # e.g. a recording stopped right after it started
            print(f"          skipped: {e}", flush=True)
            report["recordings"][f.stem] = {"vrs_bytes": f.stat().st_size, "skipped": str(e)}
        except Exception as e:  # a damaged file must not stop the others; listed in the report for a look
            print(f"          FAILED: {type(e).__name__}: {e}", flush=True)
            report["recordings"][f.stem] = {"vrs_bytes": f.stat().st_size, "failed": f"{type(e).__name__}: {e}"}
    report["steps"]["convert"] = round(time.time() - t, 1)
    recs = sorted((d for d in recs_dir.glob("*") if (d / "meta.json").exists()),
                  key=lambda d: json.loads((d / "meta.json").read_text(encoding="utf-8"))["start_unix"]) if recs_dir.exists() else []
    if not recs:
        print("no recordings converted; only watch data will be exported", flush=True)
    metas = {d: json.loads((d / "meta.json").read_text(encoding="utf-8")) for d in recs}
    for d in recs:
        for name, fname in (("speech", "asr.json"), ("frames", "captions.json"), ("episodes", "episodes.json")):
            if name in a.redo:
                (d / fname).unlink(missing_ok=True)

    if step("speech"):
        t = time.time()
        for d in recs:
            print(f"2 speech   {d.name} ({metas[d]['duration_s'] / 60:.0f} min)", flush=True)
            r = asr.run(d)
            print(f"           {len(r['segments'])} segments, language {r['language']}", flush=True)
            if a.drop_wav:
                (d / "audio.wav").unlink(missing_ok=True)
        asr.release()
        for d in recs:
            r = asr.translate(d)
            if r.get("language") not in (None, "en"):
                print(f"2 speech   {d.name}: translated {len(r['segments'])} segments from {r['language']}", flush=True)
        report["steps"]["speech"] = round(time.time() - t, 1)
    if step("frames"):
        t = time.time()
        for d in recs:
            print(f"3 frames   {d.name}", flush=True)
            r = caption.run(d, metas[d])
            print(f"           {len(r['items'])} descriptions, {r['seconds']:.0f} s of model time", flush=True)
        report["steps"]["frames"] = round(time.time() - t, 1)
    items = []
    if step("episodes"):
        t = time.time()
        if C.VLM_MODEL != C.LLM_MODEL:
            llm.unload(C.VLM_MODEL)
        for d in recs:
            tz = metas[d].get("tz_offset_min", C.tz_offset_min(metas[d]["start_unix"], a.tz_offset_min))
            a_ = json.loads((d / "asr.json").read_text(encoding="utf-8"))
            c_ = json.loads((d / "captions.json").read_text(encoding="utf-8"))
            eps = segment.run(d, metas[d], a_, c_, tz)
            print(f"4 episodes {d.name}: " + "; ".join(e["title"] for e in eps), flush=True)
            items.append({"dir": d, "meta": metas[d], "asr": a_, "episodes": eps})
        llm.unload(C.LLM_MODEL)
        report["steps"]["episodes"] = round(time.time() - t, 1)
    if step("export"):
        t = time.time()
        w = W.load(dirs["watch"])
        print(f"5 export   watch sensors: {', '.join(w) or 'none'}", flush=True)
        docs = export.run(a.pid, items, w, a.tz_offset_min)
        for doc in docs:
            print(f"           {doc['date']}: {len(doc['episodes'])} episodes, signals {', '.join(doc['signals']) or 'none'}", flush=True)
        report["steps"]["export"] = round(time.time() - t, 1)
        report["days"] = [{"date": x["date"], "episodes": len(x["episodes"])} for x in docs]
    report["bytes"] = {"raw_aria": size(dirs["aria"]), "raw_watch": size(dirs["watch"]), "interim": size(dirs["interim"]),
                       "site": size(C.EXPORT / "days" / a.pid) + size(C.EXPORT / "media" / a.pid)}
    report["models"] = {"asr": C.ASR_MODEL, "vlm": C.VLM_MODEL, "llm": C.LLM_MODEL}
    dirs["interim"].mkdir(parents=True, exist_ok=True)
    prev = dirs["interim"] / "report.json"
    if prev.exists():  # a step that was all cache this time keeps the time it took when it really ran
        old = json.loads(prev.read_text(encoding="utf-8")).get("steps", {})
        for k, v in report["steps"].items():
            if v < 1 and old.get(k, 0) >= 1:
                report["steps"][k] = old[k]
    (dirs["interim"] / "report.json").write_text(json.dumps(report, indent=1), encoding="utf-8")
    print(json.dumps({k: report[k] for k in ("steps", "bytes")}, indent=1))


if __name__ == "__main__":
    main()
