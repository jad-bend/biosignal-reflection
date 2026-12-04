"""Device constants: address, UUIDs, and which characteristics are dangerous."""

from __future__ import annotations

import os
from pathlib import Path

DEVICE_NAME = "SY15-B"
# A specific ring's address is not committed; the transport finds the ring by DEVICE_NAME.
DEVICE_ADDRESS = os.environ.get("RING_ADDRESS")  # optional, informational only
COMPANY_ID = 0x06D6  # JCT Healthcare Pty Ltd

SIG_BASE = "0000{:04x}-0000-1000-8000-00805f9b34fb"

# Memory Palace: vendored from ring-re -- protocol tables ship inside this package, and BLE
# session logs go to <project>/data/recordings/ring/logs (override: MEMORY_PALACE_RING_LOGS).
PACKAGE_DIR = Path(__file__).resolve().parent
REPO_ROOT = PACKAGE_DIR.parents[2]  # final-proj/
PROTOCOL_DIR = PACKAGE_DIR / "protocol"
CAPTURES_DIR = Path(os.environ.get("MEMORY_PALACE_RING_LOGS", REPO_ROOT / "data" / "recordings" / "ring" / "logs"))


def uuid16(short: int) -> str:
    """Expand a 16-bit UUID onto the Bluetooth SIG base (lower-case, bleak style)."""
    return SIG_BASE.format(short)


def short_uuid(full: str) -> int | None:
    """Return the 16-bit alias if `full` is on the SIG base, else None."""
    full = full.lower()
    if len(full) == 36 and full.startswith("0000") and full[8:] == SIG_BASE[8:]:
        return int(full[4:8], 16)
    return None


# --- Services ---------------------------------------------------------------
SVC_GENERIC_ACCESS = uuid16(0x1800)
SVC_GENERIC_ATTRIBUTE = uuid16(0x1801)
SVC_HID = uuid16(0x1812)
SVC_VENDOR_FF00 = uuid16(0xFF00)
SVC_VENDOR_A00A = uuid16(0xA00A)
SVC_VENDOR_0BC0 = uuid16(0x0BC0)

# --- Characteristics ----------------------------------------------------------
CHR_DEVICE_NAME = uuid16(0x2A00)
CHR_APPEARANCE = uuid16(0x2A01)
CHR_PPCP = uuid16(0x2A04)
CHR_SERVICE_CHANGED = uuid16(0x2A05)

CHR_HID_INFO = uuid16(0x2A4A)
CHR_HID_REPORT_MAP = uuid16(0x2A4B)
CHR_HID_CONTROL_POINT = uuid16(0x2A4C)
CHR_HID_REPORT = uuid16(0x2A4D)
CHR_HID_PROTOCOL_MODE = uuid16(0x2A4E)
CHR_BOOT_KB_INPUT = uuid16(0x2A22)
CHR_BOOT_KB_OUTPUT = uuid16(0x2A32)
CHR_BOOT_MOUSE_INPUT = uuid16(0x2A33)
DSC_REPORT_REFERENCE = uuid16(0x2908)
DSC_CCCD = uuid16(0x2902)

CHR_FF01 = uuid16(0xFF01)
CHR_FF02 = uuid16(0xFF02)
CHR_FF03 = uuid16(0xFF03)
CHR_B002 = uuid16(0xB002)  # guess: command channel
CHR_B003 = uuid16(0xB003)  # guess: data/response channel
CHR_0BC1 = uuid16(0x0BC1)  # guess: OTA -- DANGEROUS
CHR_0BC2 = uuid16(0x0BC2)

# Characteristics that must never be written without explicit, per-write approval
# (CLAUDE.md safety rule 2). Matched case-insensitively against full UUIDs.
#   FF00/FF01: RW Fit treats this service as the PixArt ("PXI") OTA channel when no Telink/ZK/
#              Nordic OTA service exists -- true for SY15-B (b7/f0.java). inferred
#   0BC1:      not referenced by the app at all; unknown, treated as dangerous.
DANGEROUS_CHARS: frozenset[str] = frozenset({CHR_0BC1, CHR_FF01, CHR_FF02, CHR_FF03})
DANGEROUS_SERVICES: frozenset[str] = frozenset({SVC_VENDOR_0BC0, SVC_VENDOR_FF00})
COMMAND_CHAR = CHR_B002  # RW_WRITE (inferred, b7/f0.java)
RESPONSE_CHAR = CHR_B003  # RW notify (inferred)

# Vendor characteristics: writes are gated by phase + blocklist (rule 1, 3, 4).
VENDOR_CHARS: frozenset[str] = frozenset(
    {CHR_FF01, CHR_FF02, CHR_FF03, CHR_B002, CHR_B003, CHR_0BC1, CHR_0BC2}
)

# Human-readable names for logs.
NAMES: dict[str, str] = {
    SVC_GENERIC_ACCESS: "GenericAccess",
    SVC_GENERIC_ATTRIBUTE: "GenericAttribute",
    SVC_HID: "HID",
    uuid16(0x180D): "HeartRate(adv only)",
    SVC_VENDOR_FF00: "Vendor-FF00",
    SVC_VENDOR_A00A: "Vendor-A00A",
    SVC_VENDOR_0BC0: "Vendor-0BC0",
    CHR_DEVICE_NAME: "DeviceName",
    CHR_APPEARANCE: "Appearance",
    CHR_PPCP: "PPCP",
    CHR_SERVICE_CHANGED: "ServiceChanged",
    CHR_HID_INFO: "HIDInfo",
    CHR_HID_REPORT_MAP: "ReportMap",
    CHR_HID_CONTROL_POINT: "HIDControlPoint",
    CHR_HID_REPORT: "Report",
    CHR_HID_PROTOCOL_MODE: "ProtocolMode",
    CHR_BOOT_KB_INPUT: "BootKbIn",
    CHR_BOOT_KB_OUTPUT: "BootKbOut",
    CHR_BOOT_MOUSE_INPUT: "BootMouseIn",
    CHR_FF01: "FF01",
    CHR_FF02: "FF02",
    CHR_FF03: "FF03",
    CHR_B002: "B002",
    CHR_B003: "B003",
    CHR_0BC1: "0BC1",
    CHR_0BC2: "0BC2",
    DSC_REPORT_REFERENCE: "ReportReference",
    DSC_CCCD: "CCCD",
}


def name_of(uuid: str) -> str:
    uuid = uuid.lower()
    if uuid in NAMES:
        return NAMES[uuid]
    s = short_uuid(uuid)
    return f"0x{s:04X}" if s is not None else uuid
