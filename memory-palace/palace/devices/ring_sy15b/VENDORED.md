# Vendored: SY15-B ring BLE client

Copied from `MediaLab/smartrings/ring-re` (`ring/` package + `protocol/*.yaml`) at commit `bb4d813`
("HR & Stress tab: continuous HR + real-time stress box").

Only `config.py` was changed: paths (protocol tables load from `./protocol`, BLE session logs go
to `data/recordings/ring/logs`), and the ring's Bluetooth address is no longer hard-coded
(optional `RING_ADDRESS` env var; the ring is found by name). Everything else, including the
`WriteGuard` / blocklist safety layer, is unchanged. Fix protocol bugs upstream in ring-re first, then re-copy.

Files: `config framing protocol decoders client transport logbook live ops fake` (+ `__init__`).
`fake.py` (the simulated ring) is only used by the tests; the app always talks to the real ring.
Not copied: `hid.py` (Linux evdev only).

Continuous heart rate uses ring-re's **workout mode** (`live.LiveConfig(mode="workout")`):
`0x0604 [0x15, 0x01]` starts a FREE_TRAINING workout, then `0x0274 READ` is polled every ~1 s and
each reply carries the current bpm (byte 16). Confirmed on the ring 2026-11-19: no ~45 s cutoff,
unlike the realtime `0x0609` measurements. `0x0604 [0x15, 0x04]` finishes the workout.
