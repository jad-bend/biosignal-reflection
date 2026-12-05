"""Wearable device registry.

Each device kind has a static description (shown in the device switcher) and, when enabled, a
live adapter. Only the ring has an adapter today; glasses and watch are listed but disabled.
"""

from __future__ import annotations

from typing import Any

DEVICE_KINDS: list[dict[str, Any]] = [
    {
        "id": "glasses",
        "name": "Glasses",
        "enabled": False,
        "note": "Coming soon",
        "streams": [
            {"id": "camera", "label": "First-person video"},
            {"id": "microphone", "label": "Audio & speech"},
            {"id": "imu", "label": "Head motion"},
        ],
    },
    {
        "id": "watch",
        "name": "Watch",
        "enabled": False,
        "note": "Coming soon",
        "streams": [
            {"id": "hr", "label": "Heart rate"},
            {"id": "hrv", "label": "HRV"},
            {"id": "spo2", "label": "SpO₂"},
            {"id": "temp", "label": "Skin temperature"},
            {"id": "imu", "label": "Motion"},
        ],
    },
    {
        "id": "ring",
        "name": "Ring",
        "enabled": True,
        "model": "SY15-B (RW Fit)",
        "note": "Continuous heart rate over BLE",
        "streams": [
            {"id": "hr", "label": "Heart rate (continuous, ~1 Hz)"},
        ],
    },
]
