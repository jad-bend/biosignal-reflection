"""Opcode table + the write guard that enforces CLAUDE.md §2.

Every write to the ring goes through `WriteGuard.check()`. It refuses:
  * any write while the session phase < 4 (rules 1, 4) -- CCCD subscribes are done by bleak
    and never pass through here;
  * any write to a DANGEROUS characteristic (FF01-FF03 = PixArt OTA, 0x0BC1) or any vendor
    characteristic other than the command channel B002, unless the caller holds the exact
    approval token for that write (rule 2);
  * malformed frames on the command channel (bad magic/length/CRC);
  * any frame whose opcode / command group / flag matches the blocklist (rule 3) -- including
    every DELETE-flag frame (the app uses DELETE to wipe synced history);
  * any vendor write while the blocklist has no opcode entries yet;
  * in replay mode, any payload not seen in an official-app capture (rule 4).
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Protocol

import yaml

from . import config as C
from .framing import ACTIVE, FrameError, Flag


class Framing(Protocol):
    name: str

    def peek(self, pkt: bytes) -> tuple[int | None, int | None]: ...
    def parse(self, pkt: bytes) -> Any: ...


class BlockedWriteError(PermissionError):
    pass


@dataclass(frozen=True)
class BlockEntry:
    name: str
    reason: str
    opcode: int | None = None  # (cmd << 8) | key
    group: int | None = None  # cmd byte only (blocks a whole command group)
    flag: int | None = None  # restrict to one flag (None = any flag)
    prefix: bytes | None = None  # raw-byte prefix (framing-independent)
    char: str | None = None  # restrict to one characteristic (full UUID)
    confidence: str = "guess"

    def matches(self, char: str, data: bytes, opcode: int | None, flag: int | None) -> bool:
        if self.char and self.char.lower() != char.lower():
            return False
        if self.flag is not None and flag is not None and self.flag != flag:
            return False
        if self.opcode is not None and opcode is not None and self.opcode == opcode:
            return True
        if self.group is not None and opcode is not None and self.group == opcode >> 8:
            return True
        if self.prefix is not None and data.startswith(self.prefix):
            return True
        return False


@dataclass
class Blocklist:
    entries: list[BlockEntry] = field(default_factory=list)
    blocked_chars: set[str] = field(default_factory=set)
    blocked_flags: set[int] = field(default_factory=set)

    @property
    def is_populated(self) -> bool:
        return any(e.opcode is not None or e.prefix is not None or e.group is not None for e in self.entries)

    def match(self, char: str, data: bytes, fmt: Framing | None = ACTIVE) -> BlockEntry | None:
        opcode, flag = fmt.peek(data) if fmt is not None else (None, None)
        if flag is not None and flag in self.blocked_flags:
            return BlockEntry(name=f"flag_{Flag.NAMES.get(flag, hex(flag))}", reason="erase", flag=flag, confidence="inferred")
        for e in self.entries:
            if e.matches(char, data, opcode, flag):
                return e
        return None


def _uuid(v: Any) -> str:
    if isinstance(v, int):
        return C.uuid16(v)
    s = str(v).lower()
    return C.uuid16(int(s, 16)) if len(s) <= 6 else s


def load_blocklist(path: Path | None = None) -> Blocklist:
    path = path or C.PROTOCOL_DIR / "blocklist.yaml"
    doc = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    bl = Blocklist(
        blocked_chars={_uuid(c) for c in doc.get("blocked_characteristics", []) or []},
        blocked_flags={int(f) for f in doc.get("blocked_flags", []) or []},
    )
    for e in doc.get("opcodes", []) or []:
        bl.entries.append(
            BlockEntry(
                name=e["name"],
                reason=e.get("reason", ""),
                opcode=e.get("opcode"),
                group=e.get("group"),
                flag=e.get("flag"),
                prefix=bytes.fromhex(e["prefix"]) if e.get("prefix") else None,
                char=_uuid(e["char"]) if e.get("char") else None,
                confidence=e.get("confidence", "guess"),
            )
        )
    return bl


@dataclass(frozen=True)
class Opcode:
    name: str
    opcode: int | None
    char: str
    confidence: str
    notes: str = ""
    request: bytes | None = None  # exact bytes, copied from a capture
    source: str = "guess"  # capture | apk | guess
    payload: bytes = b""  # used when building from opcode
    flag: int = Flag.UPDATE
    stop: str | None = None  # name of the command that ends a stream started by this one
    kind: str = "oneshot"  # oneshot | stream


@dataclass(frozen=True)
class OpcodeTable:
    commands: dict[str, Opcode]
    framing: str = "RWSDK"
    framing_confirmed: bool = False

    def __getitem__(self, name: str) -> Opcode:
        return self.commands[name]

    def __contains__(self, name: object) -> bool:
        return name in self.commands

    def __len__(self) -> int:
        return len(self.commands)

    def capture_corpus(self) -> set[bytes]:
        return {o.request for o in self.commands.values() if o.request is not None and o.source == "capture"}


_FLAG_NAMES = {v: k for k, v in Flag.NAMES.items()}


def _flag(v: Any) -> int:
    if v is None:
        return Flag.UPDATE
    if isinstance(v, str) and v.upper() in _FLAG_NAMES:
        return _FLAG_NAMES[v.upper()]
    return int(v)


def load_opcodes(path: Path | None = None) -> OpcodeTable:
    path = path or C.PROTOCOL_DIR / "opcodes.yaml"
    doc = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    cmds = {}
    for o in doc.get("opcodes", []) or []:
        cmds[o["name"]] = Opcode(
            name=o["name"],
            opcode=o.get("opcode"),
            char=_uuid(o.get("char", 0xB002)),
            confidence=o.get("confidence", "guess"),
            notes=o.get("notes", ""),
            request=bytes.fromhex(o["request"]) if o.get("request") else None,
            source=o.get("source", "guess"),
            payload=bytes.fromhex(str(o.get("payload", "") or "")),
            flag=_flag(o.get("flag")),
            stop=o.get("stop"),
            kind=o.get("kind", "oneshot"),
        )
    return OpcodeTable(cmds, doc.get("framing", "RWSDK"), bool(doc.get("framing_confirmed", False)))


class UnresolvedCommand(LookupError):
    pass


def resolve_request(cmd: Opcode, table: OpcodeTable, fmt: Any = ACTIVE) -> bytes:
    """Bytes to send for `cmd`, honouring rule 4 (replay before self-built packets).

    * exact `request` bytes from a capture are always preferred;
    * self-built frames only once `framing_confirmed: true` in opcodes.yaml (framing + CRC
      understood -- from the APK or captures);
    * `source: guess` commands are never sent.
    """
    if cmd.source == "guess":
        raise UnresolvedCommand(f"{cmd.name}: source is 'guess' -- never sent")
    if cmd.request is not None:
        if cmd.source != "capture" and not table.framing_confirmed:
            raise UnresolvedCommand(f"{cmd.name}: request bytes come from '{cmd.source}', not a capture")
        return cmd.request
    if cmd.opcode is None:
        raise UnresolvedCommand(f"{cmd.name}: no request bytes and no opcode")
    if not table.framing_confirmed:
        raise UnresolvedCommand(f"{cmd.name}: framing not confirmed yet -- need captured request bytes")
    return fmt.build(cmd.opcode, cmd.payload, cmd.flag)


def approval_token(char: str, data: bytes) -> str:
    """Token the user must approve in chat for one specific dangerous write (rule 2)."""
    return hashlib.sha256(char.lower().encode() + b"|" + data).hexdigest()[:12]


@dataclass
class WriteGuard:
    phase: int
    blocklist: Blocklist
    fmt: Any = ACTIVE
    replay_corpus: set[bytes] | None = None  # when set, only these exact payloads may be sent
    approvals: set[str] = field(default_factory=set)
    command_char: str = C.CHR_B002

    def check(self, char: str, data: bytes) -> None:
        char = char.lower()
        dangerous = char in C.DANGEROUS_CHARS or char in self.blocklist.blocked_chars
        off_channel = char in C.VENDOR_CHARS and char != self.command_char
        if dangerous or off_channel:
            tok = approval_token(char, data)
            if tok not in self.approvals:
                why = "a dangerous characteristic (OTA?)" if dangerous else "not the command channel (B002)"
                raise BlockedWriteError(
                    f"{C.name_of(char)} is {why}. Explicit approval required for this exact write (token {tok})."
                )
            return
        if self.phase < 4:
            raise BlockedWriteError(f"phase {self.phase}: ring is read-only until Phase 4")
        if char in C.VENDOR_CHARS and not self.blocklist.is_populated:
            raise BlockedWriteError("blocklist has no opcode entries yet -- populate it before writing")
        if char == self.command_char and self.fmt is not None:
            try:
                self.fmt.parse(data)
            except FrameError as e:
                raise BlockedWriteError(f"malformed frame refused: {e}") from e
        hit = self.blocklist.match(char, data, self.fmt)
        if hit:
            raise BlockedWriteError(f"blocklisted: {hit.name} ({hit.reason}, {hit.confidence})")
        if self.replay_corpus is not None and data not in self.replay_corpus:
            raise BlockedWriteError("replay mode: payload was never sent by the official app")
