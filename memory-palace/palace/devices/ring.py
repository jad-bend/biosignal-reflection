"""Ring adapter: continuous heart rate from the SY15-B, via ring-re's LiveSession in workout mode.

The vendored `ring_sy15b` package owns the BLE connection, reconnects and the write guard. This
adapter only (1) starts/stops a session, (2) turns its event stream into Memory Palace events
(`device` status, `sample`, `log`) and (3) records samples to data/recordings/<source>/<day>.csv.

    workout mode: 0x0604 [0x15, 0x01] starts a FREE_TRAINING workout, then 0x0274 READ is polled
    every ~1 s; each reply carries the current bpm. No ~45 s cutoff (confirmed 2026-11-19).
"""

from __future__ import annotations

import asyncio
import time
from pathlib import Path
from typing import Any, Callable

from ..recordings import Recorder
from .ring_sy15b.live import LiveConfig, LiveSession
from .ring_sy15b.logbook import session_dir

Broadcast = Callable[[dict[str, Any]], None]

# ring-re record kind -> (palace signal, value key)
RECORD_SIGNALS: dict[str, tuple[str, str]] = {
    "hr": ("hr", "bpm"),
    "workout": ("hr", "bpm"),
    "spo2": ("spo2", "spo2_pct"),
    "hrv": ("hrv", "hrv"),
    "stress": ("stress", "stress"),
    "temperature": ("temp", "temp_c"),
}
VALID_RANGE: dict[str, tuple[float, float]] = {
    "hr": (30, 230), "spo2": (70, 100), "hrv": (1, 300), "stress": (1, 100), "temp": (20, 45),
}


class RingDevice:
    id = "ring"

    def __init__(self, broadcast: Broadcast, recordings_dir: Path, ring_factory: Callable[..., Any] | None = None) -> None:
        """ring_factory: BLE client class (default: the real SY15-B). Tests pass a simulated ring."""
        self.broadcast = broadcast
        self.recordings_dir = recordings_dir
        self.ring_factory = ring_factory
        self.session: LiveSession | None = None
        self.task: asyncio.Task[None] | None = None
        self.recorder = Recorder(recordings_dir / "ring")
        self.state = "disconnected"
        self.battery: int | None = None
        self.phase: str | None = None  # warming_up | streaming
        self.last: dict[str, tuple[float, float]] = {}
        self.started_at: float | None = None

    # --- public ---------------------------------------------------------------------------
    @property
    def running(self) -> bool:
        return self.task is not None and not self.task.done()

    def snapshot(self) -> dict[str, Any]:
        return {
            "type": "device",
            "id": self.id,
            "state": self.state,
            "battery": self.battery,
            "phase": self.phase,
            "started_at": self.started_at,
            "last": {k: {"t": t, "v": v} for k, (t, v) in self.last.items()},
            "t": time.time(),
        }

    def recent_samples(self) -> list[dict[str, Any]]:
        return [{"type": "sample", "device": self.id, "signal": s, "t": t, "v": v} for t, s, v in self.recorder.tail]

    async def start(self) -> None:
        if self.running:
            self._log("ring session already running", "warn")
            return
        self.battery, self.phase, self.last = None, None, {}
        self.started_at = time.time()
        cfg = LiveConfig(
            kinds=["hr"],
            mode="workout",  # continuous HR (no ~45 s cutoff)
            handshake=True,  # sets the ring clock (time zone + time) and reads capabilities
            sync_on_connect=False,  # history is read-once on this ring: leave it for ring-re / RW Fit
            read_settings_on_connect=False,
        )
        raw_dir = session_dir(self.recordings_dir / "ring" / "logs")  # ring-re's own per-session CSV
        self.session = LiveSession(self._on_event, self._factory(), csv_dir=raw_dir)
        self._set_state("connecting")
        self.task = asyncio.create_task(self._run(cfg))

    async def stop(self) -> None:
        if self.session:
            self.session.stop()
        if self.task:
            try:
                await asyncio.wait_for(asyncio.shield(self.task), timeout=8.0)
            except asyncio.TimeoutError:
                self.task.cancel()
        self._set_state("disconnected")

    async def close(self) -> None:
        await self.stop()
        self.recorder.close()

    # --- internals ------------------------------------------------------------------------
    def _factory(self) -> Any:
        if self.ring_factory is not None:
            return self.ring_factory
        from .ring_sy15b.client import Ring

        return Ring

    async def _run(self, cfg: LiveConfig) -> None:
        assert self.session is not None
        try:
            await self.session.run(cfg)
        except Exception as e:  # noqa: BLE001
            self._log(f"ring session crashed: {type(e).__name__}: {e}", "error")
        finally:
            self.phase = None
            self._set_state("disconnected")

    def _set_state(self, state: str) -> None:
        if state == self.state and state == "disconnected":
            return
        self.state = state
        self.broadcast(self.snapshot())

    def _log(self, msg: str, level: str = "info") -> None:
        self.broadcast({"type": "log", "device": self.id, "level": level, "msg": msg, "t": time.time()})

    def _on_event(self, ev: dict[str, Any]) -> None:
        typ = ev.get("type")
        if typ == "status":
            st = ev.get("state", "")
            if st == "streaming":
                self.phase = "warming_up"
            self._set_state({"connecting": "connecting", "connected": "connecting", "streaming": "streaming",
                             "reconnecting": "reconnecting", "disconnected": "disconnected"}.get(st, st))
        elif typ == "log":
            self._log(ev.get("msg", ""), ev.get("level", "info"))
        elif typ == "measure":
            kind, st = ev.get("kind"), ev.get("state")
            if kind == "hr" and st == "started":
                self.phase = "warming_up"
                self.broadcast(self.snapshot())
        elif typ == "record":
            self._on_record(ev)

    def _on_record(self, ev: dict[str, Any]) -> None:
        kind, values = ev.get("kind", ""), ev.get("values") or {}
        if kind == "battery" and isinstance(values.get("percent"), int):
            self.battery = values["percent"]
            self.broadcast(self.snapshot())
            return
        if values.get("src") == "history" or kind not in RECORD_SIGNALS:
            return
        signal, key = RECORD_SIGNALS[kind]
        v = values.get(key)
        lo, hi = VALID_RANGE[signal]
        if not isinstance(v, (int, float)) or not lo <= v <= hi:
            return  # e.g. bpm 0 while the workout warms up
        t = float(ev.get("t") or time.time())
        self.recorder.add(t, signal, float(v))
        self.last[signal] = (t, float(v))
        if signal == "hr" and self.phase != "streaming":
            self.phase = "streaming"
            self.broadcast(self.snapshot())
        self.broadcast({"type": "sample", "device": self.id, "signal": signal, "t": t, "v": float(v)})
