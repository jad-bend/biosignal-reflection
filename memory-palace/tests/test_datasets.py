"""Dataset store + HTTP API. Uses a tiny fixture dataset; the real DAPPER export (private, gitignored)
is schema-checked only when it exists locally."""

from __future__ import annotations

import json
import random

import pytest
from aiohttp.test_utils import TestClient, TestServer

from palace import DATA_DIR
from palace import app as app_mod
from palace.datasets import DatasetError, DatasetStore

REQUIRED_EPISODE = {"id", "start", "end", "title"}
DAY0 = 1574611200  # 2019-11-25 00:00 at UTC+8


@pytest.fixture()
def store(tmp_path):
    root = tmp_path / "datasets" / "toy"
    (root / "days" / "1001").mkdir(parents=True)
    (root / "manifest.json").write_text(json.dumps({
        "id": "toy", "name": "Toy", "participants": [{"id": "1001", "days": [{"date": "2019-11-25"}]}], "days": []}))
    (root / "days" / "1001" / "2019-11-25.json").write_text(json.dumps({
        "date": "2019-11-25", "day_start": DAY0, "tz_offset_min": 480,
        "episodes": [{"id": "e1", "start": DAY0 + 3600 * 9, "end": DAY0 + 3600 * 10, "title": "A"},
                     {"id": "e2", "start": DAY0 + 3600 * 9.5, "end": DAY0 + 3600 * 11, "title": "B"}],  # overlaps allowed
        "signals": {}, "annotations": []}))
    return DatasetStore(tmp_path)


def test_participant_days(store):
    ds = {d["id"]: d for d in store.list()}
    assert ds["toy"]["participants"][0]["id"] == "1001"
    assert "rec-ring" in ds and "rec-ring-demo" not in ds
    path = store.day("toy", "2019-11-25", "1001")
    assert json.loads(path.read_text())["episodes"][1]["title"] == "B"
    with pytest.raises(DatasetError):
        store.day("toy", "2019-11-25", "../1001")
    with pytest.raises(DatasetError):
        store.day("toy", "2019-11-25")  # participant required for this layout
    with pytest.raises(DatasetError):
        store.day("toy", "not-a-date", "1001")


@pytest.mark.asyncio
async def test_api_roundtrip(store, monkeypatch):
    monkeypatch.setattr(app_mod, "DatasetStore", lambda _d: store)
    async with TestClient(TestServer(app_mod.make_app())) as c:
        ds = {d["id"]: d for d in (await (await c.get("/api/datasets")).json())["datasets"]}
        assert "toy" in ds
        doc = await (await c.get("/api/datasets/toy/days/2019-11-25?participant=1001")).json()
        assert len(doc["episodes"]) == 2
        assert (await c.get("/api/datasets/toy/days/2019-11-25?participant=..%2F..")).status == 404
        assert (await c.get("/api/datasets/toy/media/../../../palace/app.py")).status == 404
        devs = await (await c.get("/api/devices")).json()
        assert [d["id"] for d in devs["devices"] if d["enabled"]] == ["ring"]
        assert (await c.get("/")).status == 404  # API only: the reflection app is the UI


DAPPER = DATA_DIR / "datasets" / "dapper"  # full export: built locally, gitignored
SAMPLE = DATA_DIR / "samples" / "dapper-sample"  # committed subset (tools/make_samples.py)


@pytest.mark.parametrize("root,n_participants", [
    pytest.param(DAPPER, 142, marks=pytest.mark.skipif(not (DAPPER / "manifest.json").exists(), reason="DAPPER export not built locally")),
    pytest.param(SAMPLE, 3),
], ids=["export", "sample"])
def test_dapper_export_schema(root, n_participants):
    m = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    assert len(m["participants"]) == n_participants
    days = [(p["id"], d["date"]) for p in m["participants"] for d in p["days"]]
    sample = random.Random(0).sample(days, min(25, len(days)))
    for pid, date in sample:
        doc = json.loads((root / "days" / pid / f"{date}.json").read_text(encoding="utf-8"))
        assert doc["tz_offset_min"] == 480
        for ep in doc["episodes"]:
            assert REQUIRED_EPISODE <= ep.keys()
            assert ep["source"] in ("drm", "drm_unmatched", "esm_only")
            assert doc["day_start"] - 6 * 3600 <= ep["start"] <= ep["end"] <= doc["day_start"] + 2 * 86400
            assert ep["summary_synthetic"] is True
            assert (ep["emotion_momentary"] is None) == (ep["source"] == "drm_unmatched")
            assert (ep["emotion_recalled"] is None) == (ep["source"] == "esm_only")
        for sig in doc["signals"].values():
            ts = [p[0] for p in sig["samples"]]
            assert ts == sorted(ts)
