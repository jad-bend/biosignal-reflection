"""Continuous live-streaming session used by the web UI (tools/webapp.py) and tests.

Ring behaviour (2026-11-18): a realtime measurement streams for ~30-45 s (HR/SpO2) and then
the ring ends it itself with CMD 0x0609 [type, 05, 00]. HRV/stress can take up to ~70 s
before producing anything (the app waits 70 s, b7/p.java).

LiveSession errs towards collecting as much data as possible:
  * follows the ring: each measurement runs until the ring ends it (safety cap per kind) and
    is restarted ~0.3 s later;
  * no-data watchdog: a measurement that produces nothing within its first-data window is
    stopped; the kind is retried on later cycles with growing skip-backoff (never dropped);
  * all-at-once mode restarts each kind when the ring ends it or it goes quiet;
  * stall watchdog: no frames at all for `stall_s` -> force a reconnect;
  * repeated command failures -> force a reconnect;
  * BLE drop -> reconnect forever (backoff capped at 10 s) until the user presses Disconnect.

Every frame/record is emitted as a JSON-able event; records also go to captures/<date>/live-*.csv.
All writes go through Ring -> WriteGuard.
"""

from __future__ import annotations

import asyncio
import csv
import json
import time
from dataclasses import dataclass, field
from typing import Any, Callable

from .client import Notification, Ring
from .framing import RW, Flag, MsgType
from .logbook import session_dir
from . import ops

KIND_TYPES: dict[str, int] = {"hr": 0x03, "spo2": 0x09, "temp": 0x08, "hrv": 0x0A, "stress": 0x0D, "bp": 0x04}
TYPE_KINDS = {v: k for k, v in KIND_TYPES.items()}
RECORD_TO_KIND = {"hr": "hr", "spo2": "spo2", "hrv": "hrv", "stress": "stress", "temperature": "temp", "bp": "bp"}
WORKOUT_CONTROL, WORKOUT_DATA = 0x0604, 0x0274  # confirmed 2026-11-19: continuous HR while a workout runs
DATA_CONTROL = 0x0609

# seconds: (max wait for the first record, safety cap for the whole measurement)
DEFAULT_TIMING: dict[str, tuple[float, float]] = {
    "hr": (35, 75), "spo2": (45, 75), "hrv": (90, 100), "stress": (90, 100), "temp": (60, 75), "bp": (60, 75),
}

Emit = Callable[[dict[str, Any]], None]


class ForceReconnect(Exception):
    pass


@dataclass
class LiveConfig:
    kinds: list[str] = field(default_factory=lambda: ["hr", "spo2", "hrv", "stress"])
    mode: str = "cycle"  # cycle | all | workout (continuous HR via ring workout mode)
    handshake: bool = True  # sets the ring clock + reads capabilities
    timing: dict[str, tuple[float, float]] = field(default_factory=lambda: dict(DEFAULT_TIMING))
    gap_s: float = 0.3  # pause between one measurement ending and the next starting
    battery_every_s: float = 120.0
    stall_s: float = 120.0  # no frames at all for this long while streaming -> reconnect
    max_skip_cycles: int = 4  # backoff cap for kinds that keep producing no data
    max_cmd_errors: int = 3
    reconnect: bool = True
    max_reconnects: int = 0  # 0 = forever
    # keep-alive: re-send <kind>_start every `keepalive_s` while data flows, before the ring's own
    # ~45 s cutoff. Verified per kind at runtime; disabled automatically if it restarts the warm-up.
    keepalive: bool = True
    keepalive_s: float = 30.0
    keepalive_grace_s: float = 9.0  # HR: a record must follow a keep-alive within this, else it hurt
    natural_end_s: float = 60.0  # the ring ends realtime measurements by ~45 s on its own
    slice_s: float = 90.0  # with working keep-alive: time on one kind before rotating (single kind: forever)
    priority: str | None = "hr"  # interleave this kind between all others in cycle mode
    workout_sport: int = 0x15  # BleActivityMode FREE_TRAINING
    workout_poll_s: float = 1.0
    workout_stale_s: float = 10.0  # workout clock not advancing for this long -> restart the workout
    spot_kinds: list[str] = field(default_factory=list)  # workout mode: spot checks to interleave (e.g. ["hrv"])
    spot_every_s: float = 600.0  # ... every this many seconds (HR pauses while they run)
    sync_on_connect: bool = True  # read the ring's stored history after connecting
    read_settings_on_connect: bool = True  # monitoring + gesture mode, for the UI


class LiveSession:
    def __init__(self, emit: Emit, ring_factory: Callable[..., Any] = Ring, csv_dir: Any = None,
                 history_root: Any = None) -> None:
        from .config import CAPTURES_DIR

        self.emit = emit
        self.history_root = history_root or csv_dir or CAPTURES_DIR
        self.ring_factory = ring_factory
        self.csv_dir = csv_dir
        self._stop = asyncio.Event()
        self._ended: dict[str, asyncio.Event] = {}
        self._data: dict[str, asyncio.Event] = {}
        self._fails: dict[str, int] = {}
        self._skip_until: dict[str, int] = {}
        self._last_rec: dict[str, float] = {}
        self._workout_time: tuple[float, int] | None = None
        self._requests: asyncio.Queue = asyncio.Queue()  # (host time it last advanced, ring workout seconds)
        self._ka_state: dict[str, str] = {}  # kind -> "unknown" | "works" | "off"
        self._last_frame = time.time()
        self._cmd_errors = 0
        self.running = False
        self.csv_path: str | None = None
        self._csv: Any = None
        self._fh: Any = None
        self.counts: dict[str, int] = {}

    # --- events -----------------------------------------------------------------------
    def _status(self, state: str, **kw: Any) -> None:
        self.emit({"type": "status", "state": state, "t": time.time(), **kw})

    def _log(self, msg: str, level: str = "info") -> None:
        self.emit({"type": "log", "t": time.time(), "level": level, "msg": msg})

    def _measure(self, kind: str, state: str, **kw: Any) -> None:
        self.emit({"type": "measure", "kind": kind, "state": state, "t": time.time(), **kw})

    def _on_notify(self, n: Notification) -> None:  # noqa: C901
        self._last_frame = time.time()
        fr = n.frame
        self.emit({"type": "frame", "t": n.t_host, "hex": fr.raw.hex(), "desc": fr.describe(),
                   "opcode": fr.opcode, "msg_type": fr.msg_type})
        for r in n.records:
            self.emit({"type": "record", "kind": r.kind, "t": r.t_host, "values": r.values, "confidence": r.confidence})
            self.counts[r.kind] = self.counts.get(r.kind, 0) + 1
            k = RECORD_TO_KIND.get(r.kind)
            if r.kind == "workout":
                wt = int(r.values.get("time_s", 0))
                if self._workout_time is None or wt != self._workout_time[1]:
                    self._workout_time = (r.t_host, wt)
                if r.values.get("bpm"):
                    k = "hr"
            if k and r.values.get("src") != "history":
                self._last_rec[k] = r.t_host
            if k and k in self._data and not self._data[k].is_set():
                self._data[k].set()
                self._measure(k, "data")
            if self._csv:
                self._csv.writerow([f"{r.t_host:.3f}", r.kind, json.dumps(r.values)])
                self._fh.flush()
        # the ring ended a realtime measurement: CMD 0x0609 [type, 05, 00] (also its echo of our stop)
        if (fr.opcode == DATA_CONTROL and fr.msg_type == MsgType.COMMAND and len(fr.payload) >= 3
                and fr.payload[1] == 0x05 and fr.payload[2] == 0x00):
            kind = TYPE_KINDS.get(fr.payload[0])
            if kind and kind in self._ended and not self._ended[kind].is_set():
                self._ended[kind].set()
                self._measure(kind, "ended")

    # --- control ----------------------------------------------------------------------
    def stop(self) -> None:
        self._stop.set()

    async def request(self, name: str, **kw: Any) -> Any:
        """Run a storage/monitoring op on the live connection (executed between streaming steps)."""
        fut: asyncio.Future[Any] = asyncio.get_running_loop().create_future()
        self._requests.put_nowait((name, kw, fut))
        return await fut

    async def _do_op(self, ring: Any, name: str, kw: dict[str, Any]) -> Any:
        if name == "sync_history":
            res = await ops.sync_history(ring, root=self.history_root, **kw)
            self.emit({"type": "history_sync", "t": time.time(), **res})
            self._log(f"history sync: {res['total_new']} new record(s) {res['new']} -> {res['master']}")
            return res
        if name in ("hid_get", "hid_set"):
            res = await (ops.read_hid(ring) if name == "hid_get"
                         else ops.set_hid(ring, int(kw.get("mode", 0)), bool(kw.get("default_on", False))))
            self.emit({"type": "hid", "t": time.time(), **res})
            if name == "hid_set":
                self._log(f"gesture mode set to {res.get('mode_name')}")
            return res
        if name == "monitor_get":
            res = await ops.read_monitoring(ring)
        elif name == "monitor_set":
            res = await ops.set_monitoring(ring, bool(kw.get("enable")), kw.get("intervals"))
            self._log(f"auto-monitoring {'enabled' if kw.get('enable') else 'disabled'}: "
                      + ", ".join(f"{k} {'on' if v.get('on') else 'off'}/{v.get('interval_min')}min" for k, v in res.items()))
        else:
            raise ValueError(f"unknown op {name}")
        self.emit({"type": "monitoring", "t": time.time(), "settings": res})
        return res

    async def _service_requests(self, ring: Any) -> None:
        while not self._requests.empty() and not ring.disconnected.is_set():
            name, kw, fut = self._requests.get_nowait()
            try:
                res = await self._do_op(ring, name, kw)
                if not fut.done():
                    fut.set_result(res)
            except Exception as e:  # noqa: BLE001
                self._log(f"{name} failed: {type(e).__name__}: {e}", "warn")
                if not fut.done():
                    fut.set_exception(e)

    async def run_once(self, name: str, **kw: Any) -> Any:
        """No live session: connect, run one op, disconnect."""
        async with self.ring_factory(tool=f"ops-{name}", on_notify=self._on_notify) as ring:
            return await self._do_op(ring, name, kw)

    async def _sleep(self, s: float) -> bool:
        """Sleep unless stopped; True if stop was requested."""
        try:
            await asyncio.wait_for(self._stop.wait(), timeout=max(0.0, s))
            return True
        except asyncio.TimeoutError:
            return False

    async def _cmd(self, ring: Any, name: str, listen: float = 0.2) -> bool:
        """Send a command; tolerate isolated failures, force a reconnect on repeated ones."""
        if ring.disconnected.is_set():
            return False
        try:
            await ring.command(name, listen=listen)
            self._cmd_errors = 0
            return True
        except PermissionError:
            raise  # guard refusal is a bug, not a transient error
        except Exception as e:  # noqa: BLE001
            self._cmd_errors += 1
            self._log(f"{name} failed ({self._cmd_errors}/{self.cfg.max_cmd_errors}): {type(e).__name__}: {e}", "warn")
            if self._cmd_errors >= self.cfg.max_cmd_errors:
                raise ForceReconnect(f"{self._cmd_errors} command failures in a row") from e
            return False

    async def _frame(self, ring: Any, label: str, pkt: bytes, listen: float = 0.1) -> bool:
        if ring.disconnected.is_set():
            return False
        try:
            await ring.send_frame(pkt, listen=listen)
            self._cmd_errors = 0
            return True
        except PermissionError:
            raise
        except Exception as e:  # noqa: BLE001
            self._cmd_errors += 1
            self._log(f"{label} failed ({self._cmd_errors}/{self.cfg.max_cmd_errors}): {type(e).__name__}: {e}", "warn")
            if self._cmd_errors >= self.cfg.max_cmd_errors:
                raise ForceReconnect(f"{self._cmd_errors} command failures in a row") from e
            return False

    async def _workout(self, ring: Any) -> None:
        """Continuous HR: run a ring workout and poll its live data (HR every ~1-2 s, no 45 s cutoff)."""
        cfg = self.cfg
        begin = RW.build(WORKOUT_CONTROL, bytes([cfg.workout_sport, 1]))
        poll = RW.build(WORKOUT_DATA, b"", Flag.READ)
        self._workout_running = False
        self._last_spot = time.time()
        while not self._stop.is_set() and not ring.disconnected.is_set():
            if not self._workout_running:
                self._data["hr"] = asyncio.Event()
                if not await self._frame(ring, "workout begin", begin, listen=0.3):
                    await self._sleep(1.0)
                    continue
                self._workout_running = True
                self._workout_time = (time.time(), -1)
                self._measure("hr", "started", via="workout")
            await self._frame(ring, "workout poll", poll, listen=0.05)
            if await self._sleep(cfg.workout_poll_s):
                return
            await self._service_requests(ring)
            self._check_stall(ring)
            if cfg.spot_kinds and time.time() - self._last_spot >= cfg.spot_every_s:
                await self._frame(ring, "workout finish", RW.build(WORKOUT_CONTROL, bytes([cfg.workout_sport, 4])), 0.3)
                self._workout_running = False
                self._measure("hr", "paused", via="spot checks")
                for sk in cfg.spot_kinds:
                    if self._stop.is_set() or ring.disconnected.is_set():
                        return
                    await self._spot(ring, sk)
                self._last_spot = time.time()
                continue
            if self._workout_time and time.time() - self._workout_time[0] > cfg.workout_stale_s:
                self._log("workout clock stopped advancing -- restarting the workout", "warn")
                self._measure("hr", "ended")
                await self._frame(ring, "workout finish", RW.build(WORKOUT_CONTROL, bytes([cfg.workout_sport, 4])), 0.3)
                self._workout_running = False
            await self._maybe_battery(ring)

    async def _spot(self, ring: Any, k: str) -> None:
        """One spot-check measurement of kind k (used between workout periods)."""
        first_s, max_s = self.cfg.timing.get(k, (60, 75))
        t0 = time.time()
        if not await self._start(ring, k):
            return
        await self._wait_any(ring, [self._data[k], self._ended[k]], first_s)
        got = self._data[k].is_set()
        if got:
            await self._wait_any(ring, [self._ended[k]], max(0.0, max_s - (time.time() - t0)))
        if not self._ended[k].is_set():
            await self._stop_kind(ring, k, "stopped" if got else "no_data_stop")
        if not got:
            self._measure(k, "no_data", retry_in_cycles=0)

    async def _start(self, ring: Any, kind: str) -> bool:
        self._ended[kind] = asyncio.Event()
        self._data[kind] = asyncio.Event()
        ok = await self._cmd(ring, f"{kind}_start")
        if ok:
            self._measure(kind, "started")
        return ok

    async def _stop_kind(self, ring: Any, kind: str, why: str = "stopped") -> None:
        if not ring.disconnected.is_set() and not self._ended.get(kind, asyncio.Event()).is_set():
            await self._cmd(ring, f"{kind}_stop")
        self._measure(kind, why)

    def _check_stall(self, ring: Any) -> None:
        if ring.disconnected.is_set():
            return
        quiet = time.time() - self._last_frame
        if quiet > self.cfg.stall_s:
            raise ForceReconnect(f"no frames from the ring for {quiet:.0f} s")

    async def _wait_any(self, ring: Any, events: list[asyncio.Event], timeout: float) -> None:
        """Wait until any event / stop / disconnect fires, or timeout; checks the stall watchdog."""
        end = time.time() + timeout
        while time.time() < end:
            if self._stop.is_set() or ring.disconnected.is_set() or any(e.is_set() for e in events):
                return
            await self._service_requests(ring)
            self._check_stall(ring)
            await asyncio.sleep(min(0.1, max(0.0, end - time.time())))

    def _note_result(self, kind: str, got_data: bool, cycle: int) -> None:
        if got_data:
            self._fails[kind] = 0
            self._skip_until.pop(kind, None)
            return
        f = self._fails.get(kind, 0) + 1
        self._fails[kind] = f
        skip = min(f - 1, self.cfg.max_skip_cycles)
        if skip:
            self._skip_until[kind] = cycle + skip + 1
        self._measure(kind, "no_data", retry_in_cycles=skip)
        self._log(f"{kind}: no data this time" + (f" -- skipping it for {skip} cycle(s)" if skip else " -- will retry next cycle"),
                  "warn")

    async def _maybe_battery(self, ring: Any) -> None:
        if time.time() - self._last_batt > self.cfg.battery_every_s:
            await self._cmd(ring, "battery", listen=1.5)
            self._last_batt = time.time()

    async def _cycle(self, ring: Any) -> None:
        cfg, cycle = self.cfg, 0
        while not self._stop.is_set() and not ring.disconnected.is_set():
            cycle += 1
            due = [k for k in cfg.kinds if self._skip_until.get(k, 0) <= cycle]
            if not due:  # everything is backing off: retry the least-failed kind anyway
                due = [min(cfg.kinds, key=lambda k: self._fails.get(k, 0))]
            due = self._interleave(due)
            for k in due:
                if self._stop.is_set() or ring.disconnected.is_set():
                    return
                first_s, max_s = cfg.timing.get(k, (60, 75))
                t0 = time.time()
                if not await self._start(ring, k):
                    continue
                self._active = [k]
                await self._wait_any(ring, [self._data[k], self._ended[k]], first_s)
                got = self._data[k].is_set()
                if got:
                    await self._run_with_keepalive(ring, k, t0, max_s, single=len(cfg.kinds) == 1)
                if not self._ended[k].is_set():
                    await self._stop_kind(ring, k, "stopped" if got else "no_data_stop")
                self._active = []
                if ring.disconnected.is_set():
                    return
                self._note_result(k, got, cycle)
                await self._maybe_battery(ring)
                if await self._sleep(cfg.gap_s):
                    return

    def _interleave(self, due: list[str]) -> list[str]:
        """[hr, spo2, hrv, stress] -> [hr, spo2, hr, hrv, hr, stress] when hr is the priority kind."""
        pk = self.cfg.priority
        if not pk or pk not in due or len(due) < 3:
            return due
        others = [k for k in due if k != pk]
        return [x for o in others for x in (pk, o)]

    async def _run_with_keepalive(self, ring: Any, k: str, t0: float, max_s: float, single: bool) -> None:
        """Data is flowing for kind k; keep it going as long as useful.

        Without keep-alive: wait for the ring to end it (cap max_s).
        With keep-alive: re-send start every keepalive_s, and judge it per kind:
          works -- the measurement runs past `natural_end_s` without the ring ending it;
          off   -- the ring still ends it on schedule, or (HR) the records pause after a
                   keep-alive (it restarted the sensor warm-up).
        """
        cfg = self.cfg
        if not cfg.keepalive or self._ka_state.get(k) == "off":
            await self._wait_any(ring, [self._ended[k]], max(0.0, max_s - (time.time() - t0)))
            return
        slice_end = float("inf") if single else t0 + cfg.slice_s
        ka_sent = False
        while True:
            next_ka = time.time() + cfg.keepalive_s
            await self._wait_any(ring, [self._ended[k]], max(0.0, min(next_ka, slice_end) - time.time()))
            if self._stop.is_set() or ring.disconnected.is_set():
                return
            elapsed = time.time() - t0
            if self._ended[k].is_set():
                if ka_sent and self._ka_state.get(k) != "works" and elapsed < cfg.natural_end_s:
                    self._set_ka(k, "off", f"the ring still ends the measurement after ~{elapsed:.0f} s")
                return
            if time.time() >= slice_end:
                return  # rotate to the next kind; the caller sends stop
            if ka_sent and elapsed >= cfg.natural_end_s and self._ka_state.get(k) != "works":
                self._set_ka(k, "works", f"measurement still running after {elapsed:.0f} s")
            if time.time() - self._last_rec.get(k, 0) > cfg.keepalive_grace_s * 2:
                # stream already went quiet: fall back to waiting for the ring's own end
                await self._wait_any(ring, [self._ended[k]], max(0.0, max_s - elapsed))
                return
            if not await self._cmd(ring, f"{k}_start"):
                return
            t_ka = time.time()  # after the command completes: readings already in flight don't count as "still streaming"
            ka_sent = True
            self._measure(k, "keepalive")
            if k == "hr":  # dense stream: a pause right after the keep-alive means it restarted warm-up
                await self._wait_any(ring, [self._ended[k]], cfg.keepalive_grace_s)
                if (not self._ended[k].is_set() and not self._stop.is_set() and not ring.disconnected.is_set()
                        and self._last_rec.get(k, 0) < t_ka):
                    self._set_ka(k, "off", "it restarted the sensor warm-up (readings paused)")
                    await self._wait_any(ring, [self._ended[k]], max(0.0, max_s - (time.time() - t0)))
                    return

    def _set_ka(self, k: str, state: str, why: str) -> None:
        self._ka_state[k] = state
        self.emit({"type": "keepalive", "kind": k, "state": state, "t": time.time(), "why": why})
        self._log(f"keep-alive for {k}: {'ON' if state == 'works' else 'OFF'} -- {why}", "info" if state == "works" else "warn")

    async def _all(self, ring: Any) -> None:
        cfg = self.cfg
        started: dict[str, float] = {}
        for k in cfg.kinds:
            if await self._start(ring, k):
                started[k] = time.time()
            await asyncio.sleep(0.3)
        self._active = list(cfg.kinds)
        while not self._stop.is_set() and not ring.disconnected.is_set():
            if await self._sleep(0.5):
                return
            await self._service_requests(ring)
            self._check_stall(ring)
            for k in cfg.kinds:
                first_s, max_s = cfg.timing.get(k, (60, 75))
                age = time.time() - started.get(k, 0)
                ended = self._ended.get(k) is not None and self._ended[k].is_set()
                quiet = k in self._data and not self._data[k].is_set() and age > first_s
                if ended or quiet or age > max_s + 5 or k not in started:
                    if quiet or (age > max_s + 5 and not ended):
                        await self._stop_kind(ring, k, "no_data_stop" if quiet else "stopped")
                    if self._stop.is_set() or ring.disconnected.is_set():
                        return
                    await asyncio.sleep(cfg.gap_s)
                    if await self._start(ring, k):
                        started[k] = time.time()
            await self._maybe_battery(ring)

    async def _run_connected(self, ring: Any) -> None:
        cfg = self.cfg
        self._status("connected", baseline=getattr(ring, "baseline", {}), log=getattr(ring, "log_path", ""))
        self._last_frame = time.time()
        self._cmd_errors = 0
        if cfg.handshake:
            self._log("handshake: session, time zone, time (sets ring clock), capabilities")
            try:
                await ring.handshake()
            except Exception as e:  # noqa: BLE001
                self._log(f"handshake failed ({e}); continuing without it", "warn")
        await self._cmd(ring, "battery", listen=1.5)
        self._last_batt = time.time()
        if cfg.sync_on_connect:
            try:
                await self._do_op(ring, "sync_history", {})
            except Exception as e:  # noqa: BLE001
                self._log(f"history sync failed: {type(e).__name__}: {e}", "warn")
        for op in ("monitor_get", "hid_get") if cfg.read_settings_on_connect else ():
            try:
                await self._do_op(ring, op, {})
            except Exception as e:  # noqa: BLE001
                self._log(f"{op} failed: {e}", "warn")
        await self._service_requests(ring)
        self._status("streaming", kinds=cfg.kinds, mode=cfg.mode)
        self._active: list[str] = []
        try:
            if cfg.mode == "workout":
                await self._workout(ring)
            else:
                await (self._all(ring) if cfg.mode == "all" else self._cycle(ring))
        finally:
            if cfg.mode == "workout" and getattr(self, "_workout_running", False) and not ring.disconnected.is_set():
                try:
                    await ring.send_frame(RW.build(WORKOUT_CONTROL, bytes([cfg.workout_sport, 4])), listen=0.5)
                    self._measure("hr", "stopped", via="workout")
                except Exception as e:  # noqa: BLE001
                    self._log(f"workout finish failed: {e}", "warn")
                self._workout_running = False
            for k in list(self._active):
                try:
                    await self._stop_kind(ring, k)
                except Exception as e:  # noqa: BLE001
                    self._log(f"stop {k} failed: {e}", "warn")

    async def run(self, cfg: LiveConfig) -> None:
        unknown = [k for k in cfg.kinds + cfg.spot_kinds if k not in KIND_TYPES]
        if unknown or not cfg.kinds:
            raise ValueError(f"bad kinds {cfg.kinds}")
        self.cfg = cfg
        self.running = True
        self._stop.clear()
        d = self.csv_dir or session_dir()
        self.csv_path = str(d / f"live-{time.strftime('%H%M%S')}.csv")
        self._fh = open(self.csv_path, "w", newline="", encoding="utf-8")  # noqa: SIM115
        self._csv = csv.writer(self._fh)
        self._csv.writerow(["t_host", "kind", "values"])
        self._status("connecting", csv=self.csv_path)
        attempts = 0
        try:
            while not self._stop.is_set():
                connected = False
                try:
                    async with self.ring_factory(tool="live", on_notify=self._on_notify) as ring:
                        connected = True
                        attempts = 0
                        await self._run_connected(ring)
                        if ring.disconnected.is_set() and not self._stop.is_set():
                            self._log("ring disconnected -- reconnecting", "warn")
                except ForceReconnect as e:
                    self._log(f"forcing reconnect: {e}", "warn")
                except PermissionError as e:
                    self._log(f"write refused by guard: {e}", "error")
                    break
                except Exception as e:  # noqa: BLE001
                    self._log(f"connection error: {type(e).__name__}: {e}", "error")
                if self._stop.is_set() or not cfg.reconnect:
                    break
                attempts = 0 if connected else attempts + 1
                if cfg.max_reconnects and attempts > cfg.max_reconnects:
                    self._log("giving up after repeated reconnect failures", "error")
                    break
                self._status("reconnecting", attempt=attempts + 1)
                if await self._sleep(min(10.0, 1.0 + 2.0 * attempts)):
                    break
        finally:
            self._fh.close()
            self._csv = None
            self.running = False
            self._status("disconnected", csv=self.csv_path, counts=self.counts)
