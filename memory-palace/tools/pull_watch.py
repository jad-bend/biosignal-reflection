"""Copy a participant's recordings off the Galaxy Watch (watch-app/ logger) over Wi-Fi adb, into
data/pilot/raw/<pid>/<date>/watch/, where the researcher page and tools/process_pilot_day.py find them
(the same files can also be uploaded on the researcher page instead).

    python tools/pull_watch.py --connect 192.168.137.134:37315 --list            what is on the watch, and whether it is recording
    python tools/pull_watch.py --pid P01 --date 2026-12-11 --stop                stop recording, then copy that day's files, verified by size
    python tools/pull_watch.py --pid P01 --date 2026-12-11 --stop --delete-after ...and delete them from the watch once verified

The watch has no USB data connection: adb runs over Wi-Fi. The watch and this computer must be on a network
where they can reach each other. Campus Wi-Fi usually blocks that; the computer's own hotspot works
(Windows: Settings > Network & Internet > Mobile hotspot). On the watch, Developer options > Wireless
debugging shows the address to --connect; the first time, pair with --pair HOST:PORT CODE from
"Pair new device" (docs/PILOT.md).

The logger (memory-palace/watch-app) writes <sensor>_<yyyy-MM-dd_HH>.csv per hour into its folder on the
watch, one folder per participant id. Files of the hour being written are skipped while it still records,
so give --stop at the end of the study. Nothing is deleted from the watch unless --delete-after is given,
and then only after every copy has verified.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from pilot import config as C  # noqa: E402

PACKAGE = "edu.mit.media.palacewatch"
REMOTE = f"/sdcard/Android/data/{PACKAGE}/files"


def find_adb(given: str | None) -> str:
    for c in (given, os.environ.get("ADB"), shutil.which("adb"),
              os.path.join(os.environ.get("LOCALAPPDATA", ""), "Android", "Sdk", "platform-tools", "adb.exe"),
              os.path.expanduser("~/Library/Android/sdk/platform-tools/adb"), os.path.expanduser("~/Android/Sdk/platform-tools/adb")):
        if c and Path(c).exists():
            return c
    raise SystemExit("adb not found: install Android platform-tools (developer.android.com/tools/releases/platform-tools), "
                     "then pass --adb or set ADB")


def adb(exe: str, *args: str, check: bool = True) -> str:
    # stdin closed: `adb shell` otherwise reads this script's input
    r = subprocess.run([exe, *args], capture_output=True, text=True, encoding="utf-8", errors="replace", stdin=subprocess.DEVNULL)
    if check and r.returncode != 0:
        raise SystemExit(f"adb {' '.join(args)} failed: {r.stderr.strip() or r.stdout.strip()}")
    return r.stdout


def watch(exe: str) -> str:
    lines = [ln.split() for ln in adb(exe, "devices", "-l").splitlines()[1:] if ln.strip()]
    if any(len(ln) > 1 and ln[1] == "unauthorized" for ln in lines):
        raise SystemExit("A device is connected but adb is not authorised: allow debugging on the watch, then retry")
    found = []
    for ln in lines:
        if len(ln) > 1 and ln[1] == "device":
            if "watch" in adb(exe, "-s", ln[0], "shell", "getprop", "ro.build.characteristics", check=False):
                found.append(ln[0])
    if not found:
        raise SystemExit("No watch connected over adb. Turn on Wireless debugging on the watch and give --connect HOST:PORT "
                         "(and --pair HOST:PORT CODE the first time)")
    if len(found) > 1:
        raise SystemExit(f"Several watches connected ({', '.join(found)}): disconnect the others (adb disconnect)")
    return found[0]


def recording(exe: str, serial: str) -> bool:
    out = adb(exe, "-s", serial, "shell", "dumpsys", "activity", "services", PACKAGE, check=False)
    return "LoggerService" in out


def listing(exe: str, serial: str) -> dict[str, dict[str, int]]:
    """pid -> {file name: bytes}."""
    out = adb(exe, "-s", serial, "shell", f"find {REMOTE} -mindepth 2 -maxdepth 2 -type f -exec stat -c '%s %n' {{}} \\; 2>/dev/null",
              check=False)
    files: dict[str, dict[str, int]] = {}
    for ln in out.splitlines():
        size, _, path = ln.strip().partition(" ")
        if size.isdigit() and path.startswith(REMOTE + "/"):
            pid, _, name = path[len(REMOTE) + 1:].partition("/")
            files.setdefault(pid, {})[name] = int(size)
    return files


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--pid")
    ap.add_argument("--date", help="the study day, YYYY-MM-DD: only that day's files are copied")
    ap.add_argument("--adb")
    ap.add_argument("--connect", metavar="HOST:PORT", help="the address on the watch's Wireless debugging screen")
    ap.add_argument("--pair", nargs=2, metavar=("HOST:PORT", "CODE"), help="first time only: the watch's 'Pair new device' address and code")
    ap.add_argument("--list", action="store_true")
    ap.add_argument("--stop", action="store_true", help="stop recording before copying")
    ap.add_argument("--delete-after", action="store_true")
    a = ap.parse_args()
    exe = find_adb(a.adb)
    if a.pair:
        print(adb(exe, "pair", *a.pair).strip())
    if a.connect:
        out = adb(exe, "connect", a.connect).strip()
        print(out)
        if "connected" not in out:
            raise SystemExit("Could not connect: check the watch's Wireless debugging screen for the current address")
    serial = watch(exe)
    model = adb(exe, "-s", serial, "shell", "getprop", "ro.product.model").strip()
    if a.stop and recording(exe, serial):
        adb(exe, "-s", serial, "shell", "am", "broadcast", "-n", f"{PACKAGE}/.ControlReceiver", "-a", f"{PACKAGE}.STOP")
        time.sleep(2)
    rec = recording(exe, serial)
    files = listing(exe, serial)
    print(f"watch {model} ({serial}): {'RECORDING' if rec else 'not recording'}")
    for pid, fs in sorted(files.items()):
        hours = sorted(n[-17:-4] for n in fs)
        print(f"  {pid}: {len(fs)} file(s), {sum(fs.values()) / 1e6:.1f} MB, hours {hours[0]} to {hours[-1]}")
    if a.list or not a.pid:
        if not a.pid and not a.list:
            print("\nGive --pid to copy.")
        return
    if not a.date or not re.fullmatch(r"\d{4}-\d\d-\d\d", a.date):
        raise SystemExit("Give --date YYYY-MM-DD: the study day to copy")
    fs = {n: s for n, s in files.get(a.pid, {}).items() if f"_{a.date}_" in n}
    if not fs:
        raise SystemExit(f"No files for {a.pid} on {a.date} on the watch")
    current = time.strftime("%Y-%m-%d_%H")
    skip = {n for n in fs if rec and n.endswith(f"_{current}.csv")}
    if skip:
        print(f"still recording: skipping this hour's {len(skip)} file(s); give --stop to include them")
    dest = C.day_dirs(a.pid, a.date)["raw"] / "watch"
    dest.mkdir(parents=True, exist_ok=True)
    need = sum(s for n, s in fs.items() if n not in skip)
    if need > shutil.disk_usage(dest).free - 1e9:
        raise SystemExit(f"Not enough disk space in {dest}")
    log = {"pid": a.pid, "watch": model, "serial": serial, "started": time.strftime("%Y-%m-%d %H:%M:%S"), "files": {}}
    ok = True
    for n, s in sorted(fs.items()):
        if n in skip:
            continue
        local = dest / n
        if local.exists() and local.stat().st_size == s:
            log["files"][n] = {"bytes": s, "status": "already here"}
            continue
        part = dest / (n + ".part")
        adb(exe, "-s", serial, "pull", "-a", f"{REMOTE}/{a.pid}/{n}", str(part))
        got = part.stat().st_size if part.exists() else -1
        if got != s:
            ok = False
            log["files"][n] = {"bytes": s, "copied": got, "status": "SIZE MISMATCH"}
            print(f"  size mismatch on {n}: {got} of {s} bytes; kept as {part.name}")
            continue
        part.replace(local)
        log["files"][n] = {"bytes": s, "status": "copied"}
    copied = [n for n in fs if n not in skip]
    print(f"copied {len(copied)} file(s), {need / 1e6:.1f} MB to {dest}")
    if a.delete_after:
        if not ok or skip:
            print("Not deleting anything from the watch: " + ("some copies did not verify" if not ok else "it is still recording"))
        else:
            adb(exe, "-s", serial, "shell", "rm", "-r", f"{REMOTE}/{a.pid}")
            log["deleted_from_watch"] = sorted(copied)
            print(f"deleted {a.pid}'s files from the watch")
    log["finished"] = time.strftime("%Y-%m-%d %H:%M:%S")
    lf = dest / "pull_log.json"
    history = json.loads(lf.read_text(encoding="utf-8")) if lf.exists() else []
    lf.write_text(json.dumps(history + [log], indent=1), encoding="utf-8")
    print("done" if ok else "done, with errors (see above)")


if __name__ == "__main__":
    main()
