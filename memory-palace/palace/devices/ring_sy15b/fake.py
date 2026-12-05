"""Simulated ring for the web UI's --demo mode and for tests.

Produces real RWSDK frames (built with ring.framing, parsed and decoded through the same
code path as the hardware) with the timing seen on 2026-11-18: ACK, a short warm-up, one
record every ~1-3 s, and the ring ending each measurement itself after `duration` seconds.
"""

from __future__ import annotations

import asyncio
import math
import random
import time
from dataclasses import dataclass, field
from datetime import datetime
from typing import Callable

from .client import Notification
from .decoders import RW_EPOCH, decode_payload
from .framing import RW, Flag, MsgType
from .live import KIND_TYPES

# real FUNCTION_LIST_V2 reply from the SY15-B (2026-11-18)
REAL_CAPS = bytes.fromhex(
    "ab11006750a7026310000101000000010101010101010100000166c8000000010000000100000300010000000000"
    "00000000000000000000000000000000000000000000000000000000000000000000000000000000000000010101"
    "0001010101010000000000000000000000"
)
DATA_OPCODES = {"hr": 0x0224, "spo2": 0x024E, "temp": 0x0230, "hrv": 0x0269, "stress": 0x024F, "bp": 0x0231}


def _ring_now() -> int:
    """Local wall-clock seconds since 2000-01-01 (what the ring puts in records)."""
    local = datetime.now()
    return int((local - datetime(2000, 1, 1)).total_seconds())


@dataclass
class FakeRing:
    address: str | None = None
    tool: str = "fake"
    on_notify: Callable[[Notification], None] | None = None
    warmup: float = 2.0
    interval: float = 1.5
    duration: float = 40.0
    seed: int | None = None
    silent_kinds: tuple[str, ...] = ()  # start is ACKed but nothing ever arrives (like HRV/stress did)
    # what a repeated <kind>_start does while that kind is running:
    #   "reset"  -> restarts the measurement incl. warm-up;  "extend" -> pushes the end out, no warm-up;
    #   "ignore" -> ACK only, the ring still ends on schedule
    restart: str = "reset"
    baseline: dict[str, str] = field(default_factory=lambda: {"DeviceName": "535931352d42 (demo)"})
    log_path: str = "(demo -- no log)"
    commands: list[str] = field(default_factory=list)

    async def __aenter__(self) -> "FakeRing":
        self.disconnected = asyncio.Event()
        self._tasks: dict[str, asyncio.Task[None]] = {}
        self._end: dict[str, float] = {}
        self._rng = random.Random(self.seed)
        self._t0 = time.time()
        await asyncio.sleep(0.05)
        return self

    async def __aexit__(self, *exc: object) -> None:
        for t in self._tasks.values():
            t.cancel()
        self.disconnected.set()

    def _deliver(self, pkt: bytes) -> None:
        fr = RW.parse(pkt)
        t = time.time()
        n = Notification(t, fr, decode_payload(fr.opcode, fr.payload, t) if fr.payload else [])
        if getattr(self, "_collect", None) is not None:
            self._collect.append(n)  # send_frame returns what arrived during the call, like Ring
        if self.on_notify:
            self.on_notify(n)

    def _value(self, kind: str) -> bytes:
        ph = time.time() - self._t0
        r = self._rng
        if kind == "hr":
            return bytes([int(72 + 8 * math.sin(ph / 9) + r.uniform(-2, 2)), 0])
        if kind == "spo2":
            return bytes([int(97 + r.choice([-1, 0, 0, 1])), 0])
        if kind == "hrv":
            return bytes([int(55 + 12 * math.sin(ph / 15) + r.uniform(-4, 4)), 0])
        if kind == "stress":
            return bytes([int(35 + 10 * math.sin(ph / 20) + r.uniform(-3, 3)), 0])
        if kind == "temp":
            return bytes([36, int(40 + r.uniform(-10, 10))])
        if kind == "bp":
            return bytes([int(118 + r.uniform(-4, 4)), int(77 + r.uniform(-3, 3))])
        return bytes(2)

    async def _measure(self, kind: str) -> None:
        typ = KIND_TYPES[kind]
        if kind in self.silent_kinds:
            await asyncio.sleep(3600)
        await asyncio.sleep(self.warmup)
        self._end[kind] = time.time() + self.duration
        while time.time() < self._end[kind]:
            rec = _ring_now().to_bytes(4, "big") + self._value(kind)
            self._deliver(RW.build(DATA_OPCODES[kind], rec, Flag.UPDATE, MsgType.ACK))
            await asyncio.sleep(self.interval * self._rng.uniform(0.6, 1.4))
        self._tasks.pop(kind, None)
        self._deliver(RW.build(0x0609, bytes([typ, 0x05, 0x00]), Flag.UPDATE, MsgType.COMMAND))

    async def command(self, name: str, listen: float = 3.0) -> list[Notification]:
        self.commands.append(name)
        if self.disconnected.is_set():
            raise ConnectionError("fake ring disconnected")
        await asyncio.sleep(0.02)
        if name == "battery":
            self._deliver(RW.build(0x0203, bytes([89, 0x10, 0x65]), Flag.READ, MsgType.ACK))
        elif name.endswith("_start"):
            kind = name[: -len("_start")]
            self._deliver(RW.build(0x0609, b"", Flag.UPDATE, MsgType.ACK))
            running = kind in self._tasks and not self._tasks[kind].done()
            if running and self.restart == "ignore":
                return []
            if running and self.restart == "extend" and kind in self._end:
                self._end[kind] = time.time() + self.duration
                return []
            old = self._tasks.pop(kind, None)
            if old:
                old.cancel()
            self._tasks[kind] = asyncio.create_task(self._measure(kind))
        elif name.endswith("_stop"):
            kind = name[: -len("_stop")]
            t = self._tasks.pop(kind, None)
            if t:
                t.cancel()
                # the real ring echoes the end-of-measurement CMD before ACKing our stop
                self._deliver(RW.build(0x0609, bytes([KIND_TYPES[kind], 0x05, 0x00]), Flag.UPDATE, MsgType.COMMAND))
            self._deliver(RW.build(0x0609, b"", Flag.UPDATE, MsgType.ACK))
        return []

    workout_warmup: float = 2.0
    workout_max: float = 1e9  # ring-side workout length (tests: simulate it ending)
    frames_sent: list[bytes] = field(default_factory=list)
    # history key -> payload chunks returned by successive READs (consumed, like the real ring)
    history: dict[int, list[bytes]] = field(default_factory=dict)
    hid: bytes = bytes([0, 0])  # RING_HID as read from the real ring 2026-11-18 (off)
    touch_every: float = 0.0  # demo: push a touch event this often while a gesture mode is on
    # monitoring settings as read back from the real ring 2026-11-19 (all off)
    monitor: dict[int, bytes] = field(default_factory=lambda: {
        0x0216: bytes.fromhex("000000000000021e3c"), 0x0225: bytes.fromhex("000000000000013c"),
        0x026A: bytes.fromhex("000000000000013c"), 0x026B: bytes.fromhex("000000000000013c")})

    async def send_frame(self, pkt: bytes, listen: float = 3.0) -> list[Notification]:
        """Raw-frame path (workout mode). Behaviour as seen on the real ring 2026-11-19."""
        self.frames_sent.append(pkt)
        if self.disconnected.is_set():
            raise ConnectionError("fake ring disconnected")
        self._collect: list[Notification] | None = []
        try:
            self._handle_frame(pkt)
            await asyncio.sleep(min(listen, 0.02))
            return list(self._collect or [])
        finally:
            self._collect = None

    def _handle_frame(self, pkt: bytes) -> None:
        fr = RW.parse(pkt)
        if fr.opcode == 0x0604:  # workout control [sport, ctl]
            sport, ctl = fr.payload[0], fr.payload[1]
            if ctl == 1:
                self._workout_t0 = time.time()
                self.commands.append("workout_begin")
            elif ctl == 4:
                self._workout_t0 = None
                self.commands.append("workout_finish")
            self._deliver(RW.build(0x0604, bytes([sport, ctl]), Flag.UPDATE, MsgType.ACK))
        elif fr.opcode == 0x0274 and fr.flag == Flag.READ:
            t0 = getattr(self, "_workout_t0", None)
            el = 0.0 if t0 is None else min(time.time() - t0, self.workout_max)
            bpm = 0 if t0 is None or el < self.workout_warmup else self._value("hr")[0]
            body = int(el).to_bytes(4, "big") + bytes(8) + int(el * 180).to_bytes(4, "big") + bytes([bpm])
            self._deliver(RW.build(0x0274, body, Flag.READ, MsgType.ACK))
        elif fr.opcode == 0x0264:
            if fr.flag == Flag.UPDATE:
                self.hid = fr.payload[:2]
                self._deliver(RW.build(0x0264, b"", fr.flag, MsgType.ACK))
                self._start_touch_task()
            else:
                self._deliver(RW.build(0x0264, self.hid, fr.flag, MsgType.ACK))
        elif fr.opcode in self.monitor:
            if fr.flag == Flag.UPDATE:
                self.monitor[fr.opcode] = fr.payload[:6] + self.monitor[fr.opcode][6:]
                self._deliver(RW.build(fr.opcode, b"", fr.flag, MsgType.ACK))
            else:
                self._deliver(RW.build(fr.opcode, self.monitor[fr.opcode], fr.flag, MsgType.ACK))
        elif fr.flag == Flag.READ and fr.opcode in self.history:
            chunks = self.history[fr.opcode]
            self._deliver(RW.build(fr.opcode, chunks.pop(0) if chunks else b"", fr.flag, MsgType.ACK))
        else:
            self._deliver(RW.build(fr.opcode, b"", fr.flag, MsgType.ACK))

    def _start_touch_task(self) -> None:
        if self.touch_every > 0 and self.hid[0] and not getattr(self, "_touch_task", None):
            self._touch_task = asyncio.get_running_loop().create_task(self._touch_loop())

    async def _touch_loop(self) -> None:
        n = 0
        while not self.disconnected.is_set() and self.hid[0]:
            await asyncio.sleep(self.touch_every)
            n += 1
            # HID_COMMAND push (type 0x21): [keyType, touchType] -- values are illustrative only
            self._deliver(RW.build(0x0406, bytes([self.hid[0], 1 + n % 3]), Flag.UPDATE, MsgType.PUSH))
        self._touch_task = None

    async def handshake(self, password: bool = False) -> list[Notification]:
        self.commands.append("handshake")
        for op, flag, pl in [(0x0302, Flag.CREATE, b"\x00"), (0x0202, Flag.UPDATE, b""), (0x0201, Flag.UPDATE, b"")]:
            self._deliver(RW.build(op, pl, flag, MsgType.ACK))
            await asyncio.sleep(0.02)
        self._deliver(REAL_CAPS)
        return []

    def drop(self) -> None:
        """Simulate a BLE disconnect (tests)."""
        self.disconnected.set()
