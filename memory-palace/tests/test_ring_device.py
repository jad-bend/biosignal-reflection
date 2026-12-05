"""Ring adapter against ring-re's simulated ring (test fixture only; the app uses the real ring)."""

from __future__ import annotations

import asyncio
import csv

import pytest

from palace.devices.ring import RingDevice
from palace.devices.ring_sy15b.fake import FakeRing
from palace.recordings import load_recording_day


@pytest.mark.asyncio
async def test_ring_streams_and_records_hr(tmp_path):
    events: list[dict] = []
    dev = RingDevice(events.append, tmp_path, ring_factory=lambda **kw: FakeRing(**{"workout_warmup": 2.0, **kw}))
    await dev.start()
    for _ in range(150):  # up to 15 s
        await asyncio.sleep(0.1)
        if sum(e["type"] == "sample" for e in events) >= 3:
            break
    await dev.close()

    samples = [e for e in events if e["type"] == "sample"]
    assert len(samples) >= 3, [e for e in events if e["type"] == "log"]
    assert all(s["signal"] == "hr" and 30 <= s["v"] <= 230 for s in samples)
    states = [e["state"] for e in events if e["type"] == "device"]
    assert "streaming" in states and states[-1] == "disconnected"

    files = list((tmp_path / "ring").glob("????-??-??.csv"))
    assert len(files) == 1
    rows = list(csv.DictReader(files[0].open(encoding="utf-8")))
    assert len(rows) >= 3 and rows[0]["signal"] == "hr"
    day = load_recording_day(tmp_path / "ring", files[0].stem)
    assert len(day["signals"]["hr"]["samples"]) == len(rows)
    assert day["episodes"] == []
