"""High-level ring client: `async with Ring() as r: await r.battery()`.

Protocol (RWSDK, inferred from RW Fit 6.2.4): commands are written to B002, replies arrive
as B003 notifications that may be split across packets. Every device CMD frame (type 0x01)
is ACKed like the app does (type 0x11, same cmd/key/flag, empty payload); PUSH frames (0x21)
and ACKs are not. All writes -- including ACKs -- pass through WriteGuard.
"""

from __future__ import annotations

import asyncio
import time
from dataclasses import dataclass, field
from datetime import datetime
from typing import Callable

from . import config as C
from .decoders import Record, decode_payload
from .framing import ACTIVE, Flag, MsgType, Reassembler, RwFrame
from .logbook import SessionLog
from .protocol import (
    Blocklist,
    OpcodeTable,
    WriteGuard,
    load_blocklist,
    load_opcodes,
    resolve_request,
)
from .transport import RingTransport

IDENTITY = 0x0301


@dataclass
class Notification:
    t_host: float
    frame: RwFrame
    records: list[Record] = field(default_factory=list)

    def describe(self) -> str:
        s = self.frame.describe()
        for r in self.records:
            s += f"\n           -> {r.kind} {r.values} ({r.confidence})"
        return s


@dataclass
class Ring:
    address: str | None = None
    tool: str = "client"
    table: OpcodeTable = field(default_factory=load_opcodes)
    blocklist: Blocklist = field(default_factory=load_blocklist)
    on_notify: Callable[[Notification], None] | None = None
    auto_ack: bool = True
    baseline: dict[str, str] = field(default_factory=dict)

    async def __aenter__(self) -> "Ring":
        self._log = SessionLog(self.tool).__enter__()
        corpus = None if self.table.framing_confirmed else self.table.capture_corpus()
        self._guard = WriteGuard(phase=4, blocklist=self.blocklist, replay_corpus=corpus)
        self._tr = RingTransport(guard=self._guard, log=self._log, address=self.address)
        self._inbox: asyncio.Queue[Notification] = asyncio.Queue()
        self._rx = Reassembler()
        self._acks: asyncio.Queue[bytes] = asyncio.Queue()
        await self._tr.connect()
        await self._snapshot()
        assert self._tr.client is not None
        b003 = self._tr.client.services.get_characteristic(C.RESPONSE_CHAR)
        if b003 is None:
            raise RuntimeError("B003 not found")
        await self._tr.subscribe(b003, self._handle)
        self._acker = asyncio.create_task(self._ack_loop())
        return self

    async def __aexit__(self, *exc: object) -> None:
        try:
            self._acker.cancel()
            await self._tr.disconnect()
        finally:
            self._log.__exit__(*exc)

    @property
    def log_path(self) -> str:
        return str(self._log.path)

    @property
    def disconnected(self) -> asyncio.Event:
        return self._tr.disconnected

    async def _snapshot(self) -> None:
        """Rule 6: record a known-good state before any write session."""
        assert self._tr.client is not None
        for s in self._tr.client.services:
            for ch in s.characteristics:
                if "read" in ch.properties:
                    try:
                        self.baseline[C.name_of(ch.uuid)] = (await self._tr.read(ch.uuid)).hex()
                    except Exception as e:  # noqa: BLE001
                        self.baseline[C.name_of(ch.uuid)] = f"error {e!r}"
        self._log.write("baseline", note="pre-write snapshot", baseline=self.baseline)

    def _handle(self, _uuid: str, _h: int, chunk: bytes) -> None:
        for fr in self._rx.feed(chunk):
            t = time.time()
            # The ring returns READ results inside the ACK frame (seen 2026-11-18), and the app
            # parses ACK payloads too (androidx/.../compat/b.java -> v.e()), so decode every frame.
            n = Notification(t, fr, decode_payload(fr.opcode, fr.payload, t) if fr.payload else [])
            self._log.write("frame", char=C.RESPONSE_CHAR, data=fr.raw, note=fr.describe(),
                            records=[{"kind": r.kind, **r.values} for r in n.records])
            if (self.auto_ack and fr.msg_type == MsgType.COMMAND
                    and not (fr.opcode == IDENTITY and fr.flag == Flag.UPDATE)):  # app ignores this one
                self._acks.put_nowait(ACTIVE.ack_for(fr))
            if self._inbox.qsize() >= 500:  # long streams: keep only recent frames for command()
                self._inbox.get_nowait()
            self._inbox.put_nowait(n)
            if self.on_notify:
                self.on_notify(n)
        for err in self._rx.errors:
            self._log.write("rx_error", note=err)
        self._rx.errors.clear()

    async def _ack_loop(self) -> None:
        while True:
            pkt = await self._acks.get()
            try:
                await self._tr.write(C.COMMAND_CHAR, pkt)
            except PermissionError as e:
                self._log.write("ack_refused", data=pkt, note=str(e))

    async def _collect(self, listen: float) -> list[Notification]:
        out: list[Notification] = []
        end = time.time() + listen
        while (left := end - time.time()) > 0 and not self.disconnected.is_set():
            try:
                out.append(await asyncio.wait_for(self._inbox.get(), timeout=left))
            except asyncio.TimeoutError:
                break
        return out

    def _drain(self) -> None:
        while not self._inbox.empty():
            self._inbox.get_nowait()

    async def send_frame(self, pkt: bytes, listen: float = 3.0) -> list[Notification]:
        self._drain()
        await self._tr.write(C.COMMAND_CHAR, pkt)
        return await self._collect(listen)

    async def command(self, name: str, listen: float = 3.0) -> list[Notification]:
        """Send one named command from opcodes.yaml and collect frames for `listen` seconds."""
        cmd = self.table[name]
        return await self.send_frame(resolve_request(cmd, self.table), listen)

    async def handshake(self, password: bool = False) -> list[Notification]:
        """The app's 'SDK init set' (m.java A()): session, time zone, time, function list[, password]."""
        now = datetime.now().astimezone()
        off = now.utcoffset()
        quarter_hours = int(round((off.total_seconds() if off else 0) / 900)) & 0xFF
        frames = [
            resolve_request(self.table["session_create"], self.table),
            ACTIVE.build(0x0202, bytes([quarter_hours, 2]), Flag.UPDATE),
            ACTIVE.build(0x0201, bytes([now.year - 2000, now.month, now.day, now.hour, now.minute, now.second]), Flag.UPDATE),
            resolve_request(self.table["function_list"], self.table),
        ]
        if password:
            frames.append(resolve_request(self.table["password_auth"], self.table))
        got: list[Notification] = []
        for pkt in frames:
            got += await self.send_frame(pkt, listen=1.5)
        return got

    async def _records(self, name: str, listen: float) -> list[Record]:
        return [r for n in await self.command(name, listen) for r in n.records]

    async def battery(self) -> list[Record]:
        return await self._records("battery", 3.0)

    async def firmware(self) -> list[Record]:
        return await self._records("firmware_version", 3.0)

    async def realtime(self, kind: str, listen: float = 60.0) -> list[Record]:
        """kind in {hr, spo2, temp, hrv, stress, bp}; always sends the matching stop command."""
        try:
            return await self._records(f"{kind}_start", listen)
        finally:
            if not self.disconnected.is_set():
                await self.command(f"{kind}_stop", listen=1.0)

    async def hr(self, listen: float = 60.0) -> list[Record]:
        return await self.realtime("hr", listen)

    async def spo2(self, listen: float = 60.0) -> list[Record]:
        return await self.realtime("spo2", listen)
