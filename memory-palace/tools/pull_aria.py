"""Copy a participant's recordings off Aria Gen 1 glasses over USB (adb), into data/study/raw/<pid>/aria/.

    python tools/pull_aria.py --pid P01                 copy new recordings, verify sizes
    python tools/pull_aria.py --pid P01 --list          only list what is on the glasses
    python tools/pull_aria.py --pid P01 --delete-after  also delete them from the glasses once every copy is verified

Gen 1 glasses keep recordings in /sdcard/recording (a .vrs per recording, plus a .json). Meta's docs
give two ways off the glasses: adb (this script) and MTP (the glasses show up as a drive called "Aria"
on Windows/Linux; copy Internal Storage > recording by hand into the same folder). Meta's Client SDK
CLI cannot download recordings, so it is not used.

adb: --adb PATH, the ADB environment variable, PATH, or the Android SDK's platform-tools. A copy is
written as <name>.part and renamed only when its size matches the glasses'. Nothing is deleted from
the glasses unless --delete-after is given, and then only after every file has been verified.
NOT YET TESTED WITH GLASSES (written before the cable arrived): check the first run by hand.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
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
    r = subprocess.run([exe, *args], capture_output=True, text=True)
    if check and r.returncode != 0:
        raise SystemExit(f"adb {' '.join(args)} failed: {r.stderr.strip() or r.stdout.strip()}")
    return r.stdout


def device(exe: str) -> str:
    lines = [ln.split() for ln in adb(exe, "devices").splitlines()[1:] if ln.strip()]
    ready = [ln[0] for ln in lines if len(ln) > 1 and ln[1] == "device"]
    if any(len(ln) > 1 and ln[1] == "unauthorized" for ln in lines):
        raise SystemExit("The glasses are connected but adb is not authorised: approve this computer in the Aria app, then retry")
    if not ready:
        raise SystemExit("No glasses found over USB: plug them in (data cable), and check `adb devices`")
    if len(ready) > 1:
        raise SystemExit(f"Several devices connected ({', '.join(ready)}): connect only the participant's glasses")
    return ready[0]


def remote_files(exe: str, serial: str) -> dict[str, int]:
    """name -> size in bytes, for the files in /sdcard/recording."""
    out = adb(exe, "-s", serial, "shell", f"find {REMOTE} -maxdepth 1 -type f -exec stat -c '%s %n' {{}} \\;")
    files = {}
    for ln in out.splitlines():
        size, _, path = ln.strip().partition(" ")
        if size.isdigit() and path.startswith(REMOTE + "/"):
            files[path.rsplit("/", 1)[1]] = int(size)
    return files


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--pid", required=True)
    ap.add_argument("--adb")
    ap.add_argument("--list", action="store_true")
    ap.add_argument("--delete-after", action="store_true")
    a = ap.parse_args()
    exe = find_adb(a.adb)
    serial = device(exe)
    files = remote_files(exe, serial)
    rec = {n: s for n, s in files.items() if n.endswith((".vrs", ".json"))}
    print(f"glasses {serial}: {len(rec)} file(s), {sum(rec.values()) / 1e9:.2f} GB in {REMOTE}")
    for n, s in sorted(rec.items()):
        print(f"  {n}  {s / 1e9:.2f} GB")
    if a.list or not rec:
        return
    dest = C.participant_dirs(a.pid)["aria"]
    dest.mkdir(parents=True, exist_ok=True)
    free = shutil.disk_usage(dest).free
    need = sum(s for n, s in rec.items() if not ((dest / n).exists() and (dest / n).stat().st_size == s))
    if need > free - 5e9:
        raise SystemExit(f"Not enough disk space: {need / 1e9:.1f} GB to copy, {free / 1e9:.1f} GB free")
    log = {"pid": a.pid, "serial": serial, "started": time.strftime("%Y-%m-%d %H:%M:%S"), "files": {}}
    ok = True
    for n, s in sorted(rec.items()):
        local = dest / n
        if local.exists() and local.stat().st_size == s:
            log["files"][n] = {"bytes": s, "status": "already here"}
            continue
        part = dest / (n + ".part")
        t = time.time()
        print(f"copying {n} ({s / 1e9:.2f} GB)…", flush=True)
        adb(exe, "-s", serial, "pull", f"{REMOTE}/{n}", str(part))
        got = part.stat().st_size if part.exists() else -1
        if got != s:
            ok = False
            log["files"][n] = {"bytes": s, "copied": got, "status": "SIZE MISMATCH"}
            print(f"  size mismatch: {got} of {s} bytes; kept as {part.name}", flush=True)
            continue
        part.replace(local)
        log["files"][n] = {"bytes": s, "status": "copied", "seconds": round(time.time() - t, 1)}
    if a.delete_after:
        if not ok:
            print("Not deleting anything from the glasses: some copies did not verify.")
        else:
            for n in rec:
                adb(exe, "-s", serial, "shell", "rm", f"{REMOTE}/{n}")
            log["deleted_from_glasses"] = sorted(rec)
            print(f"deleted {len(rec)} file(s) from the glasses")
    log["finished"] = time.strftime("%Y-%m-%d %H:%M:%S")
    lf = dest / "pull_log.json"
    history = json.loads(lf.read_text(encoding="utf-8")) if lf.exists() else []
    lf.write_text(json.dumps(history + [log], indent=1), encoding="utf-8")
    print("done" if ok else "done, with errors (see above)")


if __name__ == "__main__":
    main()
