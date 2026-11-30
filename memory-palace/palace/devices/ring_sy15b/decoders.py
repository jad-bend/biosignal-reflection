"""Payload -> typed records.

Only decoders backed by a standard or by observed data live here. Vendor payload
layouts are added as Phase 3/4 confirm them; each carries a confidence tag.
"""

from __future__ import annotations

import re
import struct
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Literal

Confidence = Literal["confirmed", "inferred", "guess"]

# --- Standard GATT values -----------------------------------------------------

APPEARANCES: dict[int, str] = {
    0x0000: "Unknown",
    0x0040: "Generic Phone",
    0x00C0: "Generic Watch",
    0x00C1: "Watch: Sports",
    0x0340: "Generic Heart Rate Sensor",
    0x0341: "Heart Rate Belt",
    0x03C0: "Generic HID",
    0x03C1: "HID Keyboard",
    0x03C2: "HID Mouse",
    0x03C3: "HID Joystick",
    0x03C4: "HID Gamepad",
    0x03C5: "HID Digitizer Tablet",
    0x03C6: "HID Card Reader",
    0x03C7: "HID Digital Pen",
    0x03C8: "HID Barcode Scanner",
    0x0C40: "Generic Pulse Oximeter",
    0x0C41: "Pulse Oximeter: Fingertip",
    0x0C42: "Pulse Oximeter: Wrist Worn",
}


def decode_appearance(raw: bytes) -> tuple[int, str]:
    if len(raw) < 2:
        raise ValueError("appearance needs 2 bytes")
    val = struct.unpack_from("<H", raw)[0]
    category = val >> 6
    name = APPEARANCES.get(val) or APPEARANCES.get(category << 6, f"category {category}")
    return val, name


def decode_utf8(raw: bytes) -> str | None:
    """Return text if `raw` is clean printable UTF-8 (ignoring trailing NULs), else None."""
    try:
        s = raw.rstrip(b"\x00").decode("utf-8")
    except UnicodeDecodeError:
        return None
    if s and all(c.isprintable() for c in s):
        return s
    return None


def decode_ppcp(raw: bytes) -> dict[str, float]:
    """Peripheral Preferred Connection Parameters (0x2A04)."""
    mn, mx, lat, to = struct.unpack_from("<HHHH", raw)
    return {
        "min_interval_ms": mn * 1.25,
        "max_interval_ms": mx * 1.25,
        "slave_latency": lat,
        "supervision_timeout_ms": to * 10,
    }


def decode_hid_info(raw: bytes) -> dict[str, int | bool]:
    bcd, country, flags = struct.unpack_from("<HBB", raw)
    return {
        "bcdHID": bcd,
        "country": country,
        "remote_wake": bool(flags & 1),
        "normally_connectable": bool(flags & 2),
    }


REPORT_TYPES = {1: "Input", 2: "Output", 3: "Feature"}


def decode_report_reference(raw: bytes) -> tuple[int, str]:
    """0x2908 Report Reference descriptor -> (report_id, type)."""
    rid, rtype = raw[0], raw[1]
    return rid, REPORT_TYPES.get(rtype, f"type{rtype}")


def decode_battery_level(raw: bytes) -> int:
    """Standard 0x2A19 (uint8 %). The ring does not expose BAS -- kept for completeness."""
    return raw[0]


# --- Advertisement ------------------------------------------------------------

@dataclass
class ManufacturerDecode:
    company_id: int
    raw: bytes
    fields: list[tuple[str, str, str]] = field(default_factory=list)  # (name, value, confidence)
    ascii_runs: list[tuple[int, str]] = field(default_factory=list)
    address_hits: list[str] = field(default_factory=list)


def _ascii_runs(raw: bytes, min_len: int = 4) -> list[tuple[int, str]]:
    return [(m.start(), m.group().decode()) for m in re.finditer(rb"[\x20-\x7e]{%d,}" % min_len, raw)]


def _address_hits(raw: bytes, address: str | None) -> list[str]:
    if not address:
        return []
    addr = bytes.fromhex(address.replace(":", ""))
    for label, needle in (("addr-BE", addr), ("addr-LE", addr[::-1])):
        if (idx := raw.find(needle)) >= 0:  # exact match: partial/nibble hits would be noise
            return [f"{label} {needle.hex()} @ byte {idx}"]
    hits: list[str] = []
    for label, needle in (("addr-BE", addr), ("addr-LE", addr[::-1])):
        for n in range(len(needle), 2, -1):  # longest partial match first
            for i in range(len(needle) - n + 1):
                idx = raw.find(needle[i : i + n])
                if idx >= 0:
                    hits.append(f"{label}[{i}:{i + n}] {needle[i:i + n].hex()} @ byte {idx}")
                    break
            if hits and hits[-1].startswith(label):
                break
    # nibble-level match (catches nibble-shifted encodings)
    hexstr = raw.hex()
    a = addr.hex()
    for n in range(len(a), 5, -1):
        found = False
        for i in range(len(a) - n + 1):
            j = hexstr.find(a[i : i + n])
            if j >= 0 and j % 2 == 1:  # only report odd (non-byte-aligned) offsets
                hits.append(f"addr-nibble[{i}:{i + n}] {a[i:i + n]} @ nibble {j}")
                found = True
                break
        if found:
            break
    return hits


def decode_manufacturer(company_id: int, raw: bytes, address: str | None = None) -> ManufacturerDecode:
    """Heuristic split of the JCT (0x06D6) manufacturer payload.

    Every field here is a **guess** until the payload is compared across power
    cycles / battery levels (Phase 0) or matched to app code (Phase 3b).
    """
    d = ManufacturerDecode(company_id=company_id, raw=raw)
    d.ascii_runs = _ascii_runs(raw)
    d.address_hits = _address_hits(raw, address)
    if company_id != 0x06D6:
        return d
    mac = bytes.fromhex(address.replace(":", "")) if address else b""
    at = raw.find(mac) if mac else -1
    if at < 0:  # fall back to the layout seen on 2026-11-18 (MAC at byte 5)
        at, mac = 5, raw[5:11]
    end = at + len(mac)
    d.fields = [
        (f"b0..b{at - 1}", raw[:at].hex(" "), "guess: header/flags (02 00 81 00 52 on 2026-11-18)"),
        (f"b{at}..b{end - 1}", raw[at:end].hex(":").upper(), "confirmed: BD address, big-endian"),
    ]
    rest = raw[end:]
    runs = _ascii_runs(rest)
    split = runs[0][0] if runs else len(rest)
    if split:
        d.fields.append((f"b{end}..b{end + split - 1}", rest[:split].hex(" "), "guess: flags/status byte(s)"))
    if runs:
        d.fields.append((f"b{end + split}..", repr(runs[0][1]), "guess: ASCII serial/model"))
    return d


# --- Vendor payload registry ---------------------------------------------------

@dataclass
class Record:
    kind: str
    t_host: float
    values: dict[str, Any]
    confidence: Confidence = "guess"


Decoder = Callable[[bytes, float], list[Record]]
_REGISTRY: dict[int, Decoder] = {}


def register(*opcodes: int) -> Callable[[Decoder], Decoder]:
    def deco(fn: Decoder) -> Decoder:
        for op in opcodes:
            _REGISTRY[op] = fn
        return fn

    return deco


def decode_payload(opcode: int, payload: bytes, t_host: float) -> list[Record]:
    """`payload` = bytes after cmd/key/flag (app index 3 == payload[0])."""
    fn = _REGISTRY.get(opcode)
    return fn(payload, t_host) if fn else []


# --- RWSDK payload decoders (all inferred from RW Fit 6.2.4 b7/f.java) ---------------

RW_EPOCH = 946684800  # 2000-01-01T00:00:00Z; ring counts seconds since then in *local* time


def ring_time_to_unix(secs_since_2000_local: int, utc_offset_s: float | None = None) -> float:
    """Ring timestamps are local wall-clock seconds since 2000-01-01; convert to Unix UTC."""
    if utc_offset_s is None:
        utc_offset_s = -time.timezone if not time.localtime().tm_isdst else -time.altzone
    return secs_since_2000_local + RW_EPOCH - utc_offset_s


@register(0x0203)
def _battery(p: bytes, t: float) -> list[Record]:
    if not p:
        return []
    v: dict[str, Any] = {"percent": p[0]}
    if len(p) >= 3:
        v["voltage_raw"] = (p[1] << 8) | p[2]
    if len(p) >= 4:
        v["status"] = p[3]
    return [Record("battery", t, v, "inferred")]


@register(0x0204)
def _firmware(p: bytes, t: float) -> list[Record]:
    if len(p) < 3:
        return []
    v: dict[str, Any] = {"version": ".".join(str(b) for b in p[:3])}
    if len(p) >= 16:
        v.update(
            screen_type=p[3],
            screen_w=p[4] | (p[5] << 8),
            screen_h=p[6] | (p[7] << 8),
            model=p[8:16].rstrip(b"\x00").decode("ascii", "replace"),
        )
    if len(p) >= 20:
        v["ui_version"] = ".".join(str(b) for b in p[17:20])
    return [Record("firmware", t, v, "inferred")]


# realtime key -> (record kind, value field names for byte 4 and 5 of each 6-byte record)
_REALTIME: dict[int, tuple[str, tuple[str, ...]]] = {
    0x0224: ("hr", ("bpm",)),
    0x024E: ("spo2", ("spo2_pct",)),
    0x0269: ("hrv", ("hrv",)),
    0x024F: ("stress", ("stress",)),
    0x0231: ("bp", ("systolic", "diastolic")),
    0x0230: ("temperature", ("temp_int", "temp_frac")),
}


def _realtime_records(kind: str, fields: tuple[str, ...], p: bytes, t: float) -> list[Record]:
    out = []
    for i in range(0, len(p) - 5, 6):
        ts = int.from_bytes(p[i : i + 4], "big")
        v: dict[str, Any] = {"t_ring": ring_time_to_unix(ts), "ts_raw": ts}
        for k, name in enumerate(fields):
            v[name] = p[i + 4 + k]
        if kind == "temperature":
            v["temp_c"] = v["temp_int"] + v["temp_frac"] / 100.0  # app: (int*10 + frac/10)/10
        out.append(Record(kind, t, v, "inferred"))
    return out


def _make_realtime(op: int) -> Decoder:
    kind, fields = _REALTIME[op]
    return lambda p, t: _realtime_records(kind, fields, p, t)


for _op in _REALTIME:
    _REGISTRY[_op] = _make_realtime(_op)

# Stored history (READ on 0x05xx keys; confirmed 2026-11-18 for HR 0x0503 and SpO2 0x0509):
# same 6-byte [ts u32 BE][v1][v2] records as the realtime keys. Reading does NOT delete -- the app
# deletes with a separate DELETE frame, which our guard always refuses.
_HISTORY: dict[int, tuple[str, tuple[str, ...]]] = {
    0x0503: ("hr", ("bpm",)), 0x0509: ("spo2", ("spo2_pct",)), 0x050A: ("hrv", ("hrv",)),
    0x050D: ("stress", ("stress",)), 0x0504: ("bp", ("systolic", "diastolic")),
}


def _make_history(op: int) -> Decoder:
    kind, fields = _HISTORY[op]

    def dec(p: bytes, t: float) -> list[Record]:
        recs = _realtime_records(kind, fields, p, t)
        for r in recs:
            r.values["src"] = "history"
        return recs

    return dec


for _op in _HISTORY:
    _REGISTRY[_op] = _make_history(_op)


# FUNCTION_LIST_V2 (0x0263) -> SupportMenuBean (b7/f.java c()). Offsets are app indices
# (bArr incl. cmd/key/flag), so payload index = app index - 3. (index, bit)
_CAPS: dict[str, tuple[int, int]] = {
    "health_monitor": (10, 0), "video_hid": (9, 0), "find_device": (12, 0), "power_off": (14, 0),
    "hr_reminder": (32, 0), "spo2_reminder": (32, 1),
    "raw_acc": (35, 0), "raw_ppg": (35, 1), "raw_ppg_red": (35, 2), "raw_ir": (35, 3), "raw_sleep": (35, 4),
    "ppg_monitoring": (37, 0), "temperature_monitoring": (37, 1), "recording": (38, 0),
    "health_all": (83, 0), "step": (84, 0), "hr": (85, 0), "bp": (86, 0), "sleep": (87, 0),
    "spo2": (89, 0), "hrv": (90, 0), "stress": (91, 0), "blood_sugar": (92, 0), "temperature": (94, 0),
}


@register(0x0263)
def _capabilities(p: bytes, t: float) -> list[Record]:
    b = bytes(3) + p
    caps = {k: bool((b[i] >> bit) & 1) for k, (i, bit) in _CAPS.items() if i < len(b)}
    return [Record("capabilities", t, caps, "inferred")]


@register(0x0223, 0x0274)
def _workout(p: bytes, t: float) -> list[Record]:
    """Workout push (b7/f.java J()): [time u32 BE][steps u32][distance u32][kcal*10 u32][hr]."""
    if len(p) < 17:
        return [Record("workout_raw", t, {"raw": p.hex()}, "guess")] if p else []
    u = lambda i: int.from_bytes(p[i:i + 4], "big")  # noqa: E731
    # energy field: the app divides by 10 for kcal, but it grows ~18/s at rest -- unit unclear, kept raw
    return [Record("workout", t, {"time_s": u(0), "steps": u(4), "distance": u(8), "energy_raw": u(12),
                                  "bpm": p[16]}, "confirmed")]


@register(0x0406)
def _touch(p: bytes, t: float) -> list[Record]:
    """HID_COMMAND push (type 0x21): TouchEventBean(keyType, touchType)."""
    if len(p) < 2:
        return []
    return [Record("touch", t, {"key_type": p[0], "touch_type": p[1]}, "inferred")]


@register(0x0609)
def _data_control(p: bytes, t: float) -> list[Record]:
    v: dict[str, Any] = {"raw": p.hex()}
    if len(p) >= 2:
        v["word_le"] = p[0] | (p[1] << 8)
    if len(p) >= 3:
        v["status_plus10"] = p[2] + 10
    return [Record("data_control", t, v, "inferred")]


@register(0x051E)
def _sensor_history_raw(p: bytes, t: float) -> list[Record]:
    """SENSOR_HISTORY_RAW (b7/f.java x()): blocks of [type][seq u16 LE][count u16 LE][samples].
    type 1 PPG / 3 PPG red / 4 IR: count x i32 LE; type 2 ACC: count x (x,y,z) i16 LE."""
    out: list[Record] = []
    i = 0
    while i + 5 <= len(p):
        typ, seq, cnt = p[i], p[i + 1] | (p[i + 2] << 8), p[i + 3] | (p[i + 4] << 8)
        i += 5
        if typ == 2:
            n = min(cnt, (len(p) - i) // 6)
            for k in range(n):
                x, y, z = struct.unpack_from("<hhh", p, i + 6 * k)
                out.append(Record("acc", t, {"x": x, "y": y, "z": z, "seq": seq, "src": "history"}, "inferred"))
            i += 6 * n
        elif typ in (1, 3, 4):
            n = min(cnt, (len(p) - i) // 4)
            vals = list(struct.unpack_from(f"<{n}i", p, i)) if n else []
            kind = {1: "ppg", 3: "ppg_red", 4: "ppg_ir"}[typ]
            out.append(Record(kind, t, {"samples": vals, "seq": seq, "src": "history"}, "inferred"))
            i += 4 * n
        else:
            break
    return out


@register(0x02FB)
def _sensor_raw(p: bytes, t: float) -> list[Record]:
    """GSENSOR_RAW: p[0]=type; 0 ts(u32 LE), 1 PPG i32 LE, 2 ACC xyz i16 LE, 3 PPG red, 4 IR."""
    if not p:
        return []
    typ, body = p[0], p[1:]
    if typ == 0 and len(body) >= 4:
        ts = int.from_bytes(body[:4], "little")
        return [Record("sensor_ts", t, {"t_ring": ring_time_to_unix(ts), "ts_raw": ts}, "inferred")]
    if typ == 2:
        out = []
        for i in range(0, len(body) - 5, 6):
            x, y, z = struct.unpack_from("<hhh", body, i)
            out.append(Record("acc", t, {"x": x, "y": y, "z": z}, "inferred"))
        return out
    if typ in (1, 3, 4):
        kind = {1: "ppg", 3: "ppg_red", 4: "ppg_ir"}[typ]
        n = len(body) // 4
        vals = list(struct.unpack_from(f"<{n}i", body)) if n else []
        return [Record(kind, t, {"samples": vals}, "inferred")]
    return [Record("sensor_raw", t, {"type": typ, "raw": body.hex()}, "inferred")]
