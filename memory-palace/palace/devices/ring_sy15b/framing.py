"""Packet framing + checksum tools.

ACTIVE = RWSDK framing, read out of RW Fit 6.2.4 (com.example.blesdk, b7/g0.java) --
**inferred** until the ring answers a frame we built:

    AB | type | len(BE16) | crc16/ARC(BE16) | cmd key flag payload...

The YCBT hypothesis (trasbd/SmartHealthRing) turned out NOT to apply; it is kept,
with COLMI16, as a negative control. `identify_checksum()` brute-forces CRC
candidates against captured packets for future validation.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Callable, Iterable, Literal

Endian = Literal["little", "big"]


# --- Checksum catalogue --------------------------------------------------------

def _reflect(v: int, width: int) -> int:
    r = 0
    for _ in range(width):
        r = (r << 1) | (v & 1)
        v >>= 1
    return r


@dataclass(frozen=True)
class CrcSpec:
    """Rocksoft/reveng model parameters."""

    name: str
    width: int
    poly: int
    init: int
    refin: bool
    refout: bool
    xorout: int
    check: int  # CRC of b"123456789" (reveng catalogue)

    def compute(self, data: bytes) -> int:
        mask = (1 << self.width) - 1
        top = 1 << (self.width - 1)
        crc = self.init
        for byte in data:
            if self.refin:
                byte = _reflect(byte, 8)
            crc ^= byte << (self.width - 8)
            for _ in range(8):
                crc = ((crc << 1) ^ self.poly) if crc & top else (crc << 1)
                crc &= mask
        if self.refout:
            crc = _reflect(crc, self.width)
        return crc ^ self.xorout


CRC16: dict[str, CrcSpec] = {
    s.name: s
    for s in [
        CrcSpec("CCITT-FALSE", 16, 0x1021, 0xFFFF, False, False, 0x0000, 0x29B1),
        CrcSpec("XMODEM", 16, 0x1021, 0x0000, False, False, 0x0000, 0x31C3),
        CrcSpec("KERMIT", 16, 0x1021, 0x0000, True, True, 0x0000, 0x2189),
        CrcSpec("X-25", 16, 0x1021, 0xFFFF, True, True, 0xFFFF, 0x906E),
        CrcSpec("MCRF4XX", 16, 0x1021, 0xFFFF, True, True, 0x0000, 0x6F91),
        CrcSpec("AUG-CCITT", 16, 0x1021, 0x1D0F, False, False, 0x0000, 0xE5CC),
        CrcSpec("GENIBUS", 16, 0x1021, 0xFFFF, False, False, 0xFFFF, 0xD64E),
        CrcSpec("MODBUS", 16, 0x8005, 0xFFFF, True, True, 0x0000, 0x4B37),
        CrcSpec("ARC", 16, 0x8005, 0x0000, True, True, 0x0000, 0xBB3D),
        CrcSpec("USB", 16, 0x8005, 0xFFFF, True, True, 0xFFFF, 0xB4C8),
        CrcSpec("MAXIM", 16, 0x8005, 0x0000, True, True, 0xFFFF, 0x44C2),
    ]
}


def crc16_nordic(data: bytes, crc: int = 0xFFFF) -> int:
    """Literal port of Nordic SDK `crc16_compute` (what YCBT-style SDKs ship).

    Mathematically CRC-16/CCITT-FALSE; kept separate so a test proves that.
    """
    for b in data:
        crc = ((crc >> 8) | (crc << 8)) & 0xFFFF
        crc ^= b
        crc ^= (crc & 0xFF) >> 4
        crc ^= (crc << 12) & 0xFFFF
        crc ^= ((crc & 0xFF) << 5) & 0xFFFF
    return crc


def sum8(data: bytes) -> int:
    return sum(data) & 0xFF


def xor8(data: bytes) -> int:
    x = 0
    for b in data:
        x ^= b
    return x


def sum16(data: bytes) -> int:
    return sum(data) & 0xFFFF


# name -> (function, width in bytes)
CHECKSUMS: dict[str, tuple[Callable[[bytes], int], int]] = {
    **{f"CRC16/{n}": (s.compute, 2) for n, s in CRC16.items()},
    "SUM8": (sum8, 1),
    "XOR8": (xor8, 1),
    "SUM16": (sum16, 2),
}


# --- Frame format ----------------------------------------------------------------

class FrameError(ValueError):
    pass


@dataclass(frozen=True)
class FrameFormat:
    """Generic [header][opcode][len][payload][checksum] description."""

    name: str
    header: bytes = b""
    opcode_size: int = 2  # bytes after header that form the opcode
    opcode_endian: Endian = "big"  # YCBT: (group << 8) | subtype -> big
    len_size: int = 2  # 0 = no length field
    len_endian: Endian = "little"
    len_includes_all: bool = True  # True: total packet length; False: payload length only
    checksum: str = "CRC16/CCITT-FALSE"
    checksum_endian: Endian = "little"
    checksum_from: int = 0  # coverage start offset (to end of payload)
    fixed_len: int = 0  # pad payload with zeros to this total length (e.g. 16-byte rings)

    @property
    def _cs(self) -> tuple[Callable[[bytes], int], int]:
        return CHECKSUMS[self.checksum]

    @property
    def overhead(self) -> int:
        return len(self.header) + self.opcode_size + self.len_size + self._cs[1]

    def build(self, opcode: int, payload: bytes = b"") -> bytes:
        fn, cw = self._cs
        total = self.overhead + len(payload)
        if self.fixed_len:
            if total > self.fixed_len:
                raise FrameError(f"payload too long for fixed {self.fixed_len}-byte frame")
            payload = payload + bytes(self.fixed_len - total)
            total = self.fixed_len
        body = self.header + opcode.to_bytes(self.opcode_size, self.opcode_endian)
        if self.len_size:
            n = total if self.len_includes_all else len(payload)
            body += n.to_bytes(self.len_size, self.len_endian)
        body += payload
        return body + fn(body[self.checksum_from :]).to_bytes(cw, self.checksum_endian)

    def peek(self, pkt: bytes) -> tuple[int | None, int | None]:
        """Best-effort (opcode, flag) without validation -- used by the blocklist."""
        h = len(self.header)
        if len(pkt) < h + self.opcode_size:
            return None, None
        return int.from_bytes(pkt[h : h + self.opcode_size], self.opcode_endian), None

    def parse(self, pkt: bytes) -> "Frame":
        fn, cw = self._cs
        if len(pkt) < self.overhead:
            raise FrameError(f"short packet ({len(pkt)} < {self.overhead})")
        if self.header and not pkt.startswith(self.header):
            raise FrameError(f"bad header {pkt[: len(self.header)].hex()}")
        p = len(self.header)
        opcode = int.from_bytes(pkt[p : p + self.opcode_size], self.opcode_endian)
        p += self.opcode_size
        if self.len_size:
            n = int.from_bytes(pkt[p : p + self.len_size], self.len_endian)
            expect = n if self.len_includes_all else n + self.overhead
            if expect != len(pkt) and not self.fixed_len:
                raise FrameError(f"length field {n} disagrees with packet length {len(pkt)}")
            p += self.len_size
        payload = pkt[p : len(pkt) - cw]
        got = int.from_bytes(pkt[-cw:], self.checksum_endian)
        want = fn(pkt[self.checksum_from : -cw])
        if got != want:
            raise FrameError(f"checksum mismatch: got {got:#x}, computed {want:#x} ({self.checksum})")
        return Frame(opcode=opcode, payload=payload, raw=pkt)


@dataclass(frozen=True)
class Frame:
    opcode: int
    payload: bytes
    raw: bytes

    @property
    def group(self) -> int:
        return self.opcode >> 8

    @property
    def subtype(self) -> int:
        return self.opcode & 0xFF


# Superseded hypotheses, kept as negative controls for identify_checksum().
YCBT = FrameFormat(name="YCBT")
COLMI16 = FrameFormat(  # already ruled out per CLAUDE.md
    name="COLMI16", opcode_size=1, len_size=0, checksum="SUM8", fixed_len=16
)


# --- RWSDK framing (RW Fit 6.2.4, com.example.blesdk; inferred from APK) ------------
#
#   AB | type | len_hi len_lo | crc_hi crc_lo | cmd key flag payload...
#   len = len(body), crc = CRC-16/ARC(body), both big-endian       (b7/g0.java)
#   opcode = (cmd << 8) | key  ("BleKey" code)                       (BleKey.java)

RW_MAGIC = 0xAB
RW_HEADER_LEN = 6


class MsgType:
    COMMAND = 0x01  # needs an ACK from the receiver
    ACK = 0x11
    PUSH = 0x21  # device push (battery, touch events); no ACK


class Flag:
    UPDATE = 0x00
    READ = 0x10
    READ_CONTINUE = 0x11
    CREATE = 0x20
    DELETE = 0x30
    NONE = 0xFF

    NAMES = {0x00: "UPDATE", 0x10: "READ", 0x11: "READ_CONTINUE", 0x20: "CREATE", 0x30: "DELETE", 0xFF: "NONE"}


def crc16_arc(data: bytes) -> int:
    return CRC16["ARC"].compute(data)


@dataclass(frozen=True)
class RwFrame:
    msg_type: int
    opcode: int
    flag: int
    payload: bytes
    raw: bytes

    @property
    def group(self) -> int:
        return self.opcode >> 8

    @property
    def subtype(self) -> int:
        return self.opcode & 0xFF

    @property
    def is_ack(self) -> bool:
        return self.msg_type == MsgType.ACK

    def describe(self) -> str:
        kind = {MsgType.COMMAND: "CMD", MsgType.ACK: "ACK", MsgType.PUSH: "PUSH"}.get(self.msg_type, f"T{self.msg_type:02x}")
        return f"{kind} {self.opcode:#06x} {Flag.NAMES.get(self.flag, hex(self.flag))} {self.payload.hex(' ')}"


@dataclass(frozen=True)
class RwFormat:
    name: str = "RWSDK"
    header: bytes = bytes([RW_MAGIC])  # for code that inspects .header

    def build(self, opcode: int, payload: bytes = b"", flag: int = Flag.UPDATE, msg_type: int = MsgType.COMMAND) -> bytes:
        body = bytes([(opcode >> 8) & 0xFF, opcode & 0xFF, flag & 0xFF]) + payload
        crc = crc16_arc(body)
        return bytes([RW_MAGIC, msg_type, len(body) >> 8, len(body) & 0xFF, crc >> 8, crc & 0xFF]) + body

    def ack_for(self, fr: RwFrame) -> bytes:
        """ACK the app sends for every device CMD frame (empty payload, type 0x11)."""
        return self.build(fr.opcode, b"", fr.flag, MsgType.ACK)

    @staticmethod
    def expected_len(buf: bytes) -> int | None:
        if len(buf) < RW_HEADER_LEN:
            return None
        return RW_HEADER_LEN + ((buf[2] << 8) | buf[3])

    def peek(self, pkt: bytes) -> tuple[int | None, int | None]:
        if len(pkt) < RW_HEADER_LEN + 3:
            return None, None
        return (pkt[6] << 8) | pkt[7], pkt[8]

    def parse(self, pkt: bytes) -> RwFrame:
        if len(pkt) < RW_HEADER_LEN + 3:
            raise FrameError(f"short packet ({len(pkt)} bytes)")
        if pkt[0] != RW_MAGIC:
            raise FrameError(f"bad magic {pkt[0]:#04x}")
        n = (pkt[2] << 8) | pkt[3]
        body = pkt[RW_HEADER_LEN:]
        if n != len(body):
            raise FrameError(f"length field {n} disagrees with body length {len(body)}")
        got, want = (pkt[4] << 8) | pkt[5], crc16_arc(body)
        if got != want:
            raise FrameError(f"checksum mismatch: got {got:#06x}, computed {want:#06x} (CRC16/ARC)")
        return RwFrame(pkt[1], (body[0] << 8) | body[1], body[2], body[3:], pkt)


class Reassembler:
    """Joins B003 notifications into whole RW frames (mirrors the app's notifyBuffer)."""

    def __init__(self, fmt: RwFormat | None = None) -> None:
        self.fmt = fmt or RW
        self.buf = bytearray()
        self.errors: list[str] = []

    def feed(self, chunk: bytes) -> list[RwFrame]:
        self.buf += chunk
        out: list[RwFrame] = []
        while self.buf:
            if self.buf[0] != RW_MAGIC:  # app discards the whole buffer on bad magic
                self.errors.append(f"bad magic, dropped {bytes(self.buf).hex()}")
                self.buf.clear()
                break
            need = self.fmt.expected_len(bytes(self.buf))
            if need is None or len(self.buf) < need:
                break
            pkt, self.buf = bytes(self.buf[:need]), self.buf[need:]
            try:
                out.append(self.fmt.parse(pkt))
            except FrameError as e:
                self.errors.append(f"{e}: {pkt.hex()}")
        return out


RW = RwFormat()
ACTIVE: RwFormat = RW  # inferred from APK (b7/g0.java); confirm on first ring reply


# --- Brute-force checksum identification -----------------------------------------

@dataclass(frozen=True)
class ChecksumHit:
    checksum: str
    endian: Endian
    start: int
    matched: int
    total: int

    @property
    def ratio(self) -> float:
        return self.matched / self.total if self.total else 0.0


def identify_checksum(packets: Iterable[bytes], max_start: int = 4) -> list[ChecksumHit]:
    """Try every catalogued checksum (trailing position) x endianness x coverage start.

    Returns hits sorted best-first. A real framing should score 100%.
    """
    pkts = [bytes(p) for p in packets]
    hits: list[ChecksumHit] = []
    for name, (fn, cw) in CHECKSUMS.items():
        endians: tuple[Endian, ...] = ("little", "big") if cw > 1 else ("little",)
        for endian in endians:
            for start in range(max_start + 1):
                usable = [p for p in pkts if len(p) >= start + cw + 1]
                if not usable:
                    continue
                ok = sum(
                    1 for p in usable if fn(p[start:-cw]) == int.from_bytes(p[-cw:], endian)
                )
                if ok:
                    hits.append(ChecksumHit(name, endian, start, ok, len(usable)))
    hits.sort(key=lambda h: (-h.ratio, -h.total, h.start))
    return hits


def guess_length_field(packets: Iterable[bytes], max_off: int = 4) -> list[tuple[int, int, Endian, str]]:
    """Find (offset, size, endian, meaning) where a field equals total length for every packet."""
    pkts = [bytes(p) for p in packets]
    out: list[tuple[int, int, Endian, str]] = []
    for off in range(max_off + 1):
        for size in (1, 2):
            for endian in ("little", "big") if size == 2 else ("little",):
                vals = [int.from_bytes(p[off : off + size], endian) for p in pkts if len(p) >= off + size]
                if len(vals) != len(pkts) or not pkts:
                    continue
                if all(v == len(p) for v, p in zip(vals, pkts)):
                    out.append((off, size, endian, "total length"))  # type: ignore[arg-type]
                elif len({len(p) - v for v, p in zip(vals, pkts)}) == 1:
                    out.append((off, size, endian, f"length - {len(pkts[0]) - vals[0]}"))  # type: ignore[arg-type]
    return out
