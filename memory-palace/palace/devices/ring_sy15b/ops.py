"""Ring storage + auto-monitoring operations (history sync, monitoring settings).

History (0x05xx keys, READ only -- never DELETE): each spot-check / workout leaves one value
per measurement. Observed 2026-11-19: records already read are not returned again, so every
sync is appended immediately to the master file captures/history.csv (deduplicated).

Auto-monitoring (HealthMonitorType keys, app encoder n1.a): payload [on, sh, sm, eh, em, interval];
the read-back adds [n, allowed intervals...]. HR allows 30/60 min, SpO2/HRV/stress 60 min.
"""

from __future__ import annotations

import csv
import json
import time
from pathlib import Path
from typing import Any

from .config import CAPTURES_DIR
from .framing import RW, Flag
from .logbook import session_dir

HISTORY_KEYS: dict[int, str] = {0x0503: "hr", 0x0509: "spo2", 0x050A: "hrv", 0x050D: "stress"}
RAW_HISTORY_KEYS: dict[int, str] = {0x0502: "activity", 0x0505: "sleep", 0x051A: "activity_day"}
MONITOR_KEYS: dict[str, int] = {"hr": 0x0216, "spo2": 0x0225, "hrv": 0x026A, "stress": 0x026B}
DEFAULT_INTERVALS: dict[str, int] = {"hr": 30, "spo2": 60, "hrv": 60, "stress": 60}
MASTER = "history.csv"

# RING_HID 0x0264: [mode, default_on] (app d9/b0.java "getVideoHidWCmdJL"; parser b7/f.java)
RING_HID = 0x0264
HID_MODES: dict[int, str] = {0: "off", 1: "video", 2: "book", 3: "music"}


def decode_monitor(p: bytes) -> dict[str, Any]:
    if len(p) < 6:
        return {"raw": p.hex()}
    n = p[6] if len(p) > 6 else 0
    return {
        "on": p[0] > 0,
        "start": f"{p[1]:02d}:{p[2]:02d}",
        "end": f"{p[3]:02d}:{p[4]:02d}",
        "interval_min": p[5],
        "allowed_min": list(p[7 : 7 + n]),
        "raw": p.hex(),
    }


def encode_monitor(on: bool, interval_min: int, start: tuple[int, int] = (0, 0), end: tuple[int, int] = (23, 59)) -> bytes:
    return bytes([1 if on else 0, start[0], start[1], end[0], end[1], interval_min & 0xFF])


async def _read(ring: Any, op: int, listen: float = 1.5) -> bytes | None:
    got = await ring.send_frame(RW.build(op, b"", Flag.READ), listen=listen)
    frames = [n.frame for n in got if n.frame.opcode == op]
    return frames[-1].payload if frames else None


async def read_monitoring(ring: Any) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for kind, op in MONITOR_KEYS.items():
        p = await _read(ring, op)
        out[kind] = decode_monitor(p) if p is not None else {"error": "no reply"}
    return out


async def set_monitoring(ring: Any, enable: bool, intervals: dict[str, int] | None = None) -> dict[str, Any]:
    """Write all four monitoring settings (all day), then read them back."""
    intervals = {**DEFAULT_INTERVALS, **(intervals or {})}
    for kind, op in MONITOR_KEYS.items():
        await ring.send_frame(RW.build(op, encode_monitor(enable, intervals[kind] if enable else 0), Flag.UPDATE), listen=1.0)
    return await read_monitoring(ring)


async def read_hid(ring: Any) -> dict[str, Any]:
    p = await _read(ring, RING_HID)
    if not p:
        return {"error": "no reply"}
    return {"mode": p[0], "mode_name": HID_MODES.get(p[0], f"mode{p[0]}"), "default_on": len(p) > 1 and p[1] == 1,
            "raw": p.hex()}


async def set_hid(ring: Any, mode: int, default_on: bool = False) -> dict[str, Any]:
    if mode not in HID_MODES:
        raise ValueError(f"gesture mode must be one of {sorted(HID_MODES)}")
    await ring.send_frame(RW.build(RING_HID, bytes([mode, 1 if default_on else 0]), Flag.UPDATE), listen=1.0)
    return await read_hid(ring)


def _master_keys(path: Path) -> set[tuple[str, str, str]]:
    if not path.exists():
        return set()
    with path.open(encoding="utf-8") as fh:
        return {(r["kind"], r["ts_raw"], r["values"]) for r in csv.DictReader(fh)}


async def sync_history(ring: Any, root: Path = CAPTURES_DIR, max_reads: int = 10) -> dict[str, Any]:
    """READ every history key until it returns nothing new; append new records to history.csv."""
    root.mkdir(parents=True, exist_ok=True)
    master = root / MASTER
    seen = _master_keys(master)
    new_rows: list[list[str]] = []
    counts: dict[str, int] = {}
    t_sync = time.time()
    for op, kind in HISTORY_KEYS.items():
        prev: bytes | None = None
        for _ in range(max_reads):
            got = await ring.send_frame(RW.build(op, b"", Flag.READ), listen=1.5)
            frames = [n for n in got if n.frame.opcode == op]
            if not frames:
                break
            payload = b"".join(n.frame.payload for n in frames)
            if not payload or payload == prev:
                break
            prev = payload
            for n in frames:
                for r in n.records:
                    vals = {k: v for k, v in r.values.items() if k not in ("src",)}
                    key = (kind, str(r.values.get("ts_raw")), json.dumps(vals, sort_keys=True))
                    if key in seen:
                        continue
                    seen.add(key)
                    new_rows.append([f"{r.values.get('t_ring', 0):.0f}", kind, key[1], key[2], f"{t_sync:.0f}"])
                    counts[kind] = counts.get(kind, 0) + 1
    raw: dict[str, str] = {}
    for op, name in RAW_HISTORY_KEYS.items():
        p = await _read(ring, op)
        if p:
            raw[name] = p.hex()
    if raw:
        with (session_dir(root) / "history_raw.jsonl").open("a", encoding="utf-8") as fh:
            fh.write(json.dumps({"t_sync": t_sync, **raw}) + "\n")
    new_file = not master.exists()
    with master.open("a", newline="", encoding="utf-8") as fh:
        w = csv.writer(fh)
        if new_file:
            w.writerow(["t_ring", "kind", "ts_raw", "values", "t_synced"])
        w.writerows(sorted(new_rows))
    return {"new": counts, "total_new": sum(counts.values()), "master": str(master), "raw_keys": sorted(raw)}
