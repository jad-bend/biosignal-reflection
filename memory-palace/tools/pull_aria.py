"""Copy a participant's recordings off Aria Gen 1 glasses over USB (adb), into data/study/raw/<pid>/aria/.

    python tools/pull_aria.py --list                                    what is on the glasses, and free space
    python tools/pull_aria.py --pid P01 --since "2026-12-08 08:00"      copy that participant's recordings, verify sizes
    python tools/pull_aria.py --pid P01 --since ... --delete-after      also delete them from the glasses once verified
    python tools/pull_aria.py --wipe                                    empty the glasses before the next participant

Gen 1 glasses keep each recording in /sdcard/recording as <uuid>.vrs plus <uuid>.vrs.json (start and end
time, recording profile, data quality), with preview images in recording/thumbnails/. The file names are
random, so recordings are chosen by start time: --since (and --until) in this computer's local time.
Glasses that were used for other studies keep those recordings too, so always give --since.

Other ways off the glasses: MTP (on Windows the glasses appear as "Aria" under This PC; copy Internal
shared storage > recording by hand into the same folder). Meta's Client SDK CLI cannot download.

adb: --adb PATH, the ADB environment variable, PATH, or the Android SDK's platform-tools. The glasses need
USB debugging allowed for this computer (the first time, accept the prompt in the Aria app). A copy is
written as <name>.part and renamed only when its size matches the glasses'. Nothing is deleted from the
glasses unless --delete-after or --wipe is given, and --delete-after only after every file has verified.
Tested with Aria Gen 1 firmware 3.32.1 over USB-C: about 27 MB/s, so 1 GB takes about 40 s.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from study import config as C  # noqa: E402

REMOTE = "/sdcard/recording"


def find_adb(given: str | None) -> str:
    for c in (given, os.environ.get("ADB"), shutil.which("adb"),
              os.path.join(os.environ.get("LOCALAPPDATA", ""), "Android", "Sdk", "platform-tools", "adb.exe"),
              os.path.expanduser("~/Library/Android/sdk/platform-tools/adb"), os.path.expanduser("~/Android/Sdk/platform-tools/adb")):
        if c and Path(c).exists():
            return c
    raise SystemExit("adb not found: install Android platform-tools (developer.android.com/tools/releases/platform-tools), "
                     "then pass --adb or set ADB")


def adb(exe: str, *args: str, check: bool = True) -> str:
    # stdin closed: `adb shell` otherwise reads this script's input (and eats the answer to the --wipe prompt)
    r = subprocess.run([exe, *args], capture_output=True, text=True, encoding="utf-8", errors="replace", stdin=subprocess.DEVNULL)
    if check and r.returncode != 0:
        raise SystemExit(f"adb {' '.join(args)} failed: {r.stderr.strip() or r.stdout.strip()}")
    return r.stdout


def device(exe: str) -> str:
    lines = [ln.split() for ln in adb(exe, "devices", "-l").splitlines()[1:] if ln.strip()]
    if any(len(ln) > 1 and ln[1] == "unauthorized" for ln in lines):
        raise SystemExit("The glasses are connected but adb is not authorised: allow USB debugging for this computer, then retry")
    aria = [ln[0] for ln in lines if len(ln) > 1 and ln[1] == "device" and "model:Aria" in ln]
    other = [ln[0] for ln in lines if len(ln) > 1 and ln[1] == "device" and "model:Aria" not in ln]
    if not aria:
        raise SystemExit("No Aria glasses found over USB: plug them in with a data cable, check `adb devices -l`"
                         + (f" (other devices connected: {', '.join(other)})" if other else ""))
    if len(aria) > 1:
        raise SystemExit(f"Several Aria glasses connected ({', '.join(aria)}): connect only the participant's")
    return aria[0]


def listing(exe: str, serial: str) -> list[dict]:
    """Each recording on the glasses: name, bytes, and what its .vrs.json says, oldest first."""
    out = adb(exe, "-s", serial, "shell", f"find {REMOTE} -maxdepth 1 -type f -exec stat -c '%s %n' {{}} \\;")
    sizes = {}
    for ln in out.splitlines():
        size, _, path = ln.strip().partition(" ")
        if size.isdigit() and path.startswith(REMOTE + "/"):
            sizes[path.rsplit("/", 1)[1]] = int(size)
    sides = {}
    if any(n.endswith(".vrs.json") for n in sizes):
        dump = adb(exe, "-s", serial, "shell", f"cd {REMOTE} && for f in *.vrs.json; do echo \"=== $f\"; cat \"$f\"; echo; done")
        for block in dump.split("=== ")[1:]:
            name, _, body = block.partition("\n")
            try:
                sides[name.strip()] = json.loads(body.strip())
            except ValueError:
                pass
    recs = []
    for n, s in sizes.items():
        if not n.endswith(".vrs"):
            continue
        side = sides.get(n + ".json", {})
        recs.append({"name": n, "bytes": s, "json": n + ".json" if n + ".json" in sizes else None,
                     "json_bytes": sizes.get(n + ".json", 0), "start": side.get("start_time"), "end": side.get("end_time"),
                     "profile": side.get("recording_profile"), "complete": side.get("file_size") == s if side else None})
    return sorted(recs, key=lambda r: r["start"] or 0)


def free_bytes(exe: str, serial: str) -> int | None:
    out = adb(exe, "-s", serial, "shell", "df -k /sdcard", check=False).splitlines()
    try:
        return int(out[-1].split()[3]) * 1024
    except (IndexError, ValueError):
        return None


def when(unix: float | None) -> str:
    return datetime.fromtimestamp(unix).strftime("%Y-%m-%d %H:%M") if unix else "unknown start"


def parse_time(s: str) -> float:
    for fmt in ("%Y-%m-%d %H:%M", "%Y-%m-%d"):
        try:
            return datetime.strptime(s, fmt).timestamp()
        except ValueError:
            pass
    raise SystemExit(f"Could not read the time {s!r}: use \"YYYY-MM-DD HH:MM\" or YYYY-MM-DD (this computer's local time)")


def show(recs: list[dict], free: int | None) -> None:
    total = sum(r["bytes"] + r["json_bytes"] for r in recs)
    print(f"{len(recs)} recording(s), {total / 1e9:.1f} GB" + (f"; {free / 1e9:.1f} GB free on the glasses" if free is not None else ""))
    for r in recs:
        mins = f"{(r['end'] - r['start']) / 60:5.0f} min" if r["start"] and r["end"] else "    ? min"
        flags = ([] if r["json"] else ["no .vrs.json"]) + (["size differs from .vrs.json"] if r["complete"] is False else []) \
            + (["empty"] if r["bytes"] < 1_000_000 else [])
        print(f"  {when(r['start'])}  {mins}  {r['bytes'] / 1e9:6.2f} GB  {r['profile'] or '?':10s} {r['name']}"
              + (f"  ({', '.join(flags)})" if flags else ""))


def delete(exe: str, serial: str, names: list[str]) -> None:
    for n in names:
        adb(exe, "-s", serial, "shell", "rm", "-f", f"{REMOTE}/{n}", f"{REMOTE}/{n}.json")
        stem = n.removesuffix(".vrs")
        adb(exe, "-s", serial, "shell", f"rm -f {REMOTE}/thumbnails/{stem}_*.jpeg", check=False)


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--pid")
    ap.add_argument("--since", help='only recordings started at or after this local time, "YYYY-MM-DD HH:MM"')
    ap.add_argument("--until", help="only recordings started before this local time")
    ap.add_argument("--adb")
    ap.add_argument("--list", action="store_true", help="only list what is on the glasses")
    ap.add_argument("--delete-after", action="store_true", help="delete the copied recordings from the glasses once all verified")
    ap.add_argument("--wipe", action="store_true", help="delete EVERY recording on the glasses (asks first)")
    a = ap.parse_args()
    exe = find_adb(a.adb)
    serial = device(exe)
    recs = listing(exe, serial)
    free = free_bytes(exe, serial)
    print(f"glasses {serial}")
    if a.wipe:
        show(recs, free)
        if recs and input(f"Delete all {len(recs)} recordings from the glasses? Type DELETE to confirm: ").strip() == "DELETE":
            delete(exe, serial, [r["name"] for r in recs])
            print(f"deleted; {(free_bytes(exe, serial) or 0) / 1e9:.1f} GB free")
        return
    lo = parse_time(a.since) if a.since else None
    hi = parse_time(a.until) if a.until else None
    chosen = [r for r in recs if (lo is None or (r["start"] or 0) >= lo) and (hi is None or (r["start"] or 0) < hi)]
    if a.list or not a.pid:
        show(chosen, free)
        if not a.pid and not a.list:
            print("\nGive --pid (and --since) to copy.")
        return
    if not a.since:
        raise SystemExit("Give --since (when the participant got the glasses), so recordings from other studies are left out. "
                         "--list shows what is there.")
    show(chosen, free)
    if not chosen:
        return
    dest = C.participant_dirs(a.pid)["aria"]
    dest.mkdir(parents=True, exist_ok=True)
    files = [(r["name"], r["bytes"]) for r in chosen] + [(r["json"], r["json_bytes"]) for r in chosen if r["json"]]
    need = sum(s for n, s in files if not ((dest / n).exists() and (dest / n).stat().st_size == s))
    disk = shutil.disk_usage(dest).free
    if need > disk - 5e9:
        raise SystemExit(f"Not enough disk space in {dest}: {need / 1e9:.1f} GB to copy, {disk / 1e9:.1f} GB free "
                         "(STUDY_RAW_DIR can point to another drive)")
    log = {"pid": a.pid, "serial": serial, "since": a.since, "until": a.until,
           "started": time.strftime("%Y-%m-%d %H:%M:%S"), "files": {}}
    ok = True
    print(f"copying {need / 1e9:.1f} GB to {dest} (about {need / 27e6 / 60:.0f} min)", flush=True)
    for n, s in files:
        local = dest / n
        if local.exists() and local.stat().st_size == s:
            log["files"][n] = {"bytes": s, "status": "already here"}
            continue
        part = dest / (n + ".part")
        t = time.time()
        if s > 10_000_000:
            print(f"  {n} ({s / 1e9:.2f} GB)…", flush=True)
        adb(exe, "-s", serial, "pull", "-a", f"{REMOTE}/{n}", str(part))  # -a keeps the file's time
        got = part.stat().st_size if part.exists() else -1
        if got != s:
            ok = False
            log["files"][n] = {"bytes": s, "copied": got, "status": "SIZE MISMATCH"}
            print(f"  size mismatch on {n}: {got} of {s} bytes; kept as {part.name}", flush=True)
            continue
        part.replace(local)
        log["files"][n] = {"bytes": s, "status": "copied", "seconds": round(time.time() - t, 1)}
    if a.delete_after:
        if not ok:
            print("Not deleting anything from the glasses: some copies did not verify.")
        else:
            delete(exe, serial, [r["name"] for r in chosen])
            log["deleted_from_glasses"] = [r["name"] for r in chosen]
            print(f"deleted {len(chosen)} recording(s) from the glasses; {(free_bytes(exe, serial) or 0) / 1e9:.1f} GB free")
    log["finished"] = time.strftime("%Y-%m-%d %H:%M:%S")
    lf = dest / "pull_log.json"
    history = json.loads(lf.read_text(encoding="utf-8")) if lf.exists() else []
    lf.write_text(json.dumps(history + [log], indent=1), encoding="utf-8")
    print("done" if ok else "done, with errors (see above)")


if __name__ == "__main__":
    main()
