"""EgoLife in batches: for each person-day, download -> build -> delete the raw clips -> next.

    python tools/batch_egolife.py --random 3                    # 3 new person-days: different people, different days
    python tools/batch_egolife.py --random 3 --seed 7           # reproducible picks
    python tools/batch_egolife.py --person A1_JAKE --random 3   # 3 more days of one person (all different, new days)
    python tools/batch_egolife.py --days A2_ALICE:DAY3,A5_KATRINA:DAY6
    python tools/batch_egolife.py --random 2 --dry-run          # show picks and sizes only

- Picks skip people and days already in data/datasets/egolife/ (so every person-day adds someone new on a
  new day; --allow-repeats turns that off), and person-days already exported are never rebuilt.
- Downloads from huggingface.co/datasets/lmms-lab/EgoLife: 6 parallel streams, resumable, every file
  size-checked, retried. The next day downloads while the current one is built (at most two days of raw
  clips on disk; free space is checked first).
- Build = tools/build_egolife.py's steps, keeping a 360p / 10 fps copy of every clip with mono audio
  (data/egolife/interim/lowres/, ~3% of raw, ~0.4 GB a day) for later analysis of voice and video
  (--no-lowres skips it).
- After a successful build, and only once every clip's 360p copy is checked, the day's raw .mp4 clips are
  deleted (--keep-raw keeps them). Captions, transcripts and the per-second video features stay too.
- The next day is fetched during a build only if there is room for it; otherwise it waits for the delete.
- One line per day is appended to data/egolife/batch.log; a JSON summary goes next to it.

Needs OPENAI_API_KEY (environment or the repo's .env.local) and ffmpeg (imageio-ffmpeg).
"""

from __future__ import annotations

import argparse
import json
import random
import shutil
import sys
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))  # memory-palace/

from egolife import config as C  # noqa: E402
from egolife import export, segment, video  # noqa: E402

HF = "https://huggingface.co"
REPO = "lmms-lab/EgoLife"
PEOPLE = ["A1_JAKE", "A2_ALICE", "A3_TASHA", "A4_LUCIA", "A5_KATRINA", "A6_SHURE"]
DAYS = [f"DAY{i}" for i in range(1, 8)]
LOG = C.DATA / "egolife" / "batch.log"


def log(msg: str) -> None:
    line = f"{datetime.now():%Y-%m-%d %H:%M:%S} {msg}"
    print(line, flush=True)
    LOG.parent.mkdir(parents=True, exist_ok=True)
    with LOG.open("a", encoding="utf-8") as f:
        f.write(line + "\n")


# ---------------- what's on Hugging Face ----------------
def tree() -> list[dict]:
    """The repo's file list with sizes (cached for a week in data/egolife/raw/tree.json)."""
    cache = C.EGOLIFE / "tree.json"
    if cache.exists() and time.time() - cache.stat().st_mtime < 7 * 86400:
        return json.loads(cache.read_text(encoding="utf-8"))
    with urllib.request.urlopen(f"{HF}/api/datasets/{REPO}?blobs=true", timeout=120) as r:
        files = json.loads(r.read())["siblings"]
    cache.parent.mkdir(parents=True, exist_ok=True)
    cache.write_text(json.dumps(files), encoding="utf-8")
    return files


def files_for(files: list[dict], person: str, day: str) -> list[tuple[str, int]]:
    want = []
    for f in files:
        rel, name = f["rfilename"], f["rfilename"].rsplit("/", 1)[-1]
        if name.startswith("."):
            continue
        if (rel.startswith(f"{person}/{day}/") and rel.endswith(".mp4")) \
                or rel.startswith((f"EgoLifeCap/DenseCaption/{person}/{day}/", f"EgoLifeCap/Transcript/{person}/{day}/")) \
                or rel == f"EgoLifeQA/EgoLifeQA_{person}.json":
            want.append((rel, f.get("size") or 0))
    return sorted(want, key=lambda x: (x[0].endswith(".mp4"), x[0]))  # annotations first


def video_bytes(files: list[dict], person: str, day: str) -> int:
    return sum(s for rel, s in files_for(files, person, day) if rel.endswith(".mp4"))


# ---------------- download ----------------
def fetch(rel: str, size: int) -> None:
    dest = C.EGOLIFE / rel
    dest.parent.mkdir(parents=True, exist_ok=True)
    for attempt in range(6):
        have = dest.stat().st_size if dest.exists() else 0
        if size and have == size:
            return
        if size and have > size:
            dest.unlink()
            have = 0
        req = urllib.request.Request(f"{HF}/datasets/{REPO}/resolve/main/{rel}", headers={"Range": f"bytes={have}-"} if have else {})
        try:
            with urllib.request.urlopen(req, timeout=300) as r:
                mode = "ab" if have and r.status == 206 else "wb"  # 200 = the server sent the whole file
                with dest.open(mode) as out:
                    shutil.copyfileobj(r, out, 1 << 20)
        except (urllib.error.URLError, TimeoutError, ConnectionError, OSError):
            time.sleep(5 * (attempt + 1))
    if size and (not dest.exists() or dest.stat().st_size != size):
        raise RuntimeError(f"download failed: {rel}")


def still_needed(person: str, day: str, files: list[dict]) -> int:
    """Bytes left to download for a person-day (partly downloaded files count in full)."""
    return sum(s for rel, s in files_for(files, person, day) if not ((C.EGOLIFE / rel).exists() and (C.EGOLIFE / rel).stat().st_size == s))


def free_bytes() -> int:
    return shutil.disk_usage(C.EGOLIFE.parent if C.EGOLIFE.parent.exists() else C.DATA).free


def download(person: str, day: str, files: list[dict]) -> tuple[int, float]:
    want = files_for(files, person, day)
    need = still_needed(person, day, files)
    free = free_bytes()
    if need > free - 5e9:
        raise RuntimeError(f"not enough disk for {person} {day}: need {need / 1e9:.1f} GB + 5 GB margin, free {free / 1e9:.1f} GB")
    t = time.time()
    with ThreadPoolExecutor(max_workers=6) as ex:
        list(ex.map(lambda f: fetch(*f), want))
    return sum(s for _, s in want), time.time() - t


# ---------------- build + discard ----------------
def done_in_export() -> set[tuple[str, str]]:
    mf = C.EXPORT / "manifest.json"
    if not mf.exists():
        return set()
    m = json.loads(mf.read_text(encoding="utf-8"))
    return {(p["id"], f"DAY{(datetime.fromisoformat(d['date']) - datetime.fromisoformat(C.NOMINAL_DAY1)).days + 1}")
            for p in m["participants"] for d in p["days"]}


def build(person: str, day: str, lowres: bool = True) -> dict:
    name = person.split("_")[1].title()
    t = time.time()
    video.run(person, day, workers=4, lowres=lowres)
    t_video = time.time() - t
    eps = segment.run(person, day, name)
    t_llm = time.time() - t - t_video
    doc = export.run(person, day, name, eps)
    site = (C.EXPORT / "days" / person / f"{doc['date']}.json").stat().st_size \
        + sum(p.stat().st_size for p in (C.EXPORT / "media" / person / day).glob("*.jpg"))
    low = sum(p.stat().st_size for p in (C.INTERIM / "lowres" / person / day).glob("*.mp4"))
    return {"episodes": len(doc["episodes"]), "date": doc["date"], "site_bytes": site, "lowres_bytes": low,
            "seconds": {"video": round(t_video), "episodes": round(t_llm), "total": round(time.time() - t)}}


def missing_copies(person: str, day: str) -> list[str]:
    """Raw clips without a 360p copy (fragments too short to re-encode, noted by the video pass, are fine)."""
    feats = json.loads((C.INTERIM / "video" / f"{person}_{day}.json").read_text(encoding="utf-8"))
    low = C.INTERIM / "lowres" / person / day
    return [p.name for p in (C.EGOLIFE / person / day).glob("*.mp4")
            if not feats.get(p.name, {}).get("note") and not ((low / p.name).exists() and (low / p.name).stat().st_size > 0)]


def discard(person: str, day: str, require_lowres: bool = True) -> int:
    """Delete a day's raw clips, but only if every clip has its 360p copy (when copies are kept)."""
    if require_lowres:
        missing = missing_copies(person, day)
        if missing:
            raise RuntimeError(f"{len(missing)} clips have no 360p copy (e.g. {missing[0]}); raw clips kept")
    d = C.EGOLIFE / person / day
    freed = sum(p.stat().st_size for p in d.glob("*.mp4"))
    for p in d.glob("*.mp4"):
        p.unlink()
    return freed


def pick(n: int, seed: int, allow_repeats: bool, files: list[dict], person: str | None = None) -> list[tuple[str, str]]:
    done = done_in_export()
    rng = random.Random(seed)
    if person:  # one person: different days they haven't been built for
        days = [d for d in DAYS if (person, d) not in done and video_bytes(files, person, d) > 0]
        if n > len(days):
            raise SystemExit(f"only {len(days)} days left for {person}")
        return [(person, d) for d in sorted(rng.sample(days, n), key=DAYS.index)]
    people = [p for p in PEOPLE if allow_repeats or p not in {x[0] for x in done}]
    days = [d for d in DAYS if allow_repeats or d not in {x[1] for x in done}]
    if n > min(len(people), len(days)):
        raise SystemExit(f"only {min(len(people), len(days))} new person-days possible with different people and days")
    picks = list(zip(rng.sample(people, n), rng.sample(days, n)))
    return [(p, d) for p, d in picks if video_bytes(files, p, d) > 0]


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--random", type=int, help="pick this many new person-days at random")
    ap.add_argument("--seed", type=int, default=None)
    ap.add_argument("--days", help="explicit list: PERSON:DAY,PERSON:DAY")
    ap.add_argument("--person", choices=PEOPLE, help="with --random: days of this one person")
    ap.add_argument("--allow-repeats", action="store_true", help="allow people or days already exported")
    ap.add_argument("--keep-raw", action="store_true", help="don't delete raw clips after building")
    ap.add_argument("--no-lowres", action="store_true", help="don't keep the 360p copy (raw is still deleted)")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()
    C.load_env()
    files = tree()
    seed = a.seed if a.seed is not None else random.randrange(1_000_000)
    jobs = [tuple(x.split(":")) for x in a.days.split(",")] if a.days else pick(a.random or 1, seed, a.allow_repeats, files, a.person)
    done = done_in_export()
    jobs = [j for j in jobs if j not in done]
    log(f"batch start: {', '.join(f'{p} {d} ({video_bytes(files, p, d) / 1e9:.1f} GB)' for p, d in jobs)}" + ("" if a.days else f" [seed {seed}]"))
    if a.dry_run or not jobs:
        return

    results = []
    pre: dict[tuple[str, str], threading.Thread] = {}
    errors: dict[tuple[str, str], str] = {}

    def start_download(job: tuple[str, str]) -> None:
        def run():
            try:
                total, secs = download(*job, files)
                log(f"{job[0]} {job[1]}: downloaded {total / 1e9:.1f} GB in {secs / 60:.1f} min")
            except Exception as e:  # noqa: BLE001
                errors[job] = str(e)
        th = threading.Thread(target=run, daemon=True)
        th.start()
        pre[job] = th

    for i, job in enumerate(jobs):
        if job not in pre:
            start_download(job)  # first day, or a prefetch deferred for lack of space
        pre[job].join()
        if job in errors:
            log(f"{job[0]} {job[1]}: SKIPPED, {errors[job]}")
            continue
        nxt = jobs[i + 1] if i + 1 < len(jobs) else None
        if nxt and still_needed(*nxt, files) + 8e9 < free_bytes():
            start_download(nxt)  # prefetch the next day while this one builds
        elif nxt:
            log(f"{nxt[0]} {nxt[1]}: not enough free space to prefetch; it downloads after this day's raw clips are deleted")
        try:
            r = build(*job, lowres=not a.no_lowres)
        except BaseException as e:  # noqa: BLE001 (SystemExit from the API helper too)
            log(f"{job[0]} {job[1]}: BUILD FAILED, {e}; raw clips kept")
            continue
        try:
            freed = 0 if a.keep_raw else discard(*job, require_lowres=not a.no_lowres)
        except RuntimeError as e:
            freed = 0
            log(f"{job[0]} {job[1]}: {e}")
        r |= {"person": job[0], "day": job[1], "raw_bytes_deleted": freed}
        results.append(r)
        log(f"{job[0]} {job[1]}: {r['episodes']} episodes, site data {r['site_bytes'] / 1e6:.1f} MB, 360p copy {r['lowres_bytes'] / 1e6:.0f} MB "
            f"(video {r['seconds']['video']} s, episodes {r['seconds']['episodes']} s); deleted {freed / 1e9:.1f} GB raw")

    usage = segment.usage_total()
    summary = {"finished": datetime.now().isoformat(timespec="seconds"), "jobs": results, "llm_usage_all_days": usage}
    (LOG.parent / f"batch_{datetime.now():%Y%m%d_%H%M%S}.json").write_text(json.dumps(summary, indent=1), encoding="utf-8")
    log(f"batch done: {len(results)}/{len(jobs)} person-days; LLM usage so far {usage['input_tokens']} in / {usage['output_tokens']} out tokens")


if __name__ == "__main__":
    main()
