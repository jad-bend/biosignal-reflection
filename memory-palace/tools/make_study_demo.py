"""Make a demo field-study participant (DEMO01) from EgoLife, to test the study pipeline without devices.

Four stretches of A1_JAKE's kept 360p video stand in for four glasses recordings, two per day, and a
watch export is made up from EgoLife's simulated signals (docs/WATCH_FORMAT.md). The recordings are
written straight into data/study/interim/DEMO01/rec/ in the converted layout (study/aria.py), so
tools/build_study.py --pid DEMO01 picks them up from step 2 on. Everything is marked as a demo.

Needs the EgoLife conversion of A1_JAKE DAY1-DAY2 (tools/build_egolife.py) with its 360p copies.
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from egolife import config as E  # noqa: E402
from egolife.export import day_date, day_start_unix  # noqa: E402
from egolife.signals import simulate  # noqa: E402
from egolife.video import clip_start  # noqa: E402
from study import config as C  # noqa: E402

PID = "DEMO01"
PERSON = "A1_JAKE"
SPANS = [  # (EgoLife day, start, end): about 45-55 min each, several activities inside
    ("DAY1", "12:26:00", "13:17:00"),
    ("DAY1", "17:11:00", "17:56:00"),
    ("DAY2", "11:14:00", "12:09:00"),
    ("DAY2", "20:55:00", "21:41:00"),
]


def hms(s: str) -> int:
    h, m, x = (int(v) for v in s.split(":"))
    return h * 3600 + m * 60 + x


def recording(day: str, a: int, b: int) -> None:
    ff = C.ffmpeg()
    rid = f"{day}_{a // 3600:02d}{a % 3600 // 60:02d}"
    out = C.INTERIM / PID / "rec" / rid
    out.mkdir(parents=True, exist_ok=True)
    src = E.INTERIM / "lowres" / PERSON / day
    clips = sorted((clip_start(f.name), f) for f in src.glob("*.mp4") if a <= clip_start(f.name) < b)
    with tempfile.TemporaryDirectory() as tmp:
        lst, t = [], float(a)
        for k, (s, f) in enumerate(clips):
            if s - t > 0.5:  # a gap in the recording: black and silent, so times stay true
                gap = Path(tmp) / f"gap{k}.mp4"
                subprocess.run([ff, "-v", "error", "-y", "-f", "lavfi", "-i", f"color=black:s=360x360:r=10:d={s - t:.2f}",
                                "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono", "-t", f"{s - t:.2f}",
                                "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "32k", "-shortest", str(gap)], check=True)
                lst.append(gap)
            lst.append(f)
            t = s + 30.0  # EgoLife clips are 30 s
        listing = Path(tmp) / "list.txt"
        listing.write_text("".join(f"file '{p.as_posix()}'\n" for p in lst), encoding="utf-8")
        subprocess.run([ff, "-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", str(listing), "-t", str(b - a),
                        "-vf", f"fps={C.VIDEO['fps']},scale={C.VIDEO['size']}:{C.VIDEO['size']}", "-c:v", "libx264", "-preset", "veryfast",
                        "-crf", str(C.VIDEO["crf"]), "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "32k", "-ac", "1",
                        "-movflags", "+faststart", str(out / "video.mp4")], check=True)
    subprocess.run([ff, "-v", "error", "-y", "-i", str(out / "video.mp4"), "-vn", "-ar", str(C.AUDIO_RATE), "-ac", "1",
                    "-c:a", "pcm_s16le", str(out / "audio.wav")], check=True)
    feats = json.loads((E.INTERIM / "video" / f"{PERSON}_{day}.json").read_text(encoding="utf-8"))
    motion = [None] * (b - a)
    for f in feats.values():
        for i, m in enumerate(f["motion"]):
            k = int(round(f["start_s"])) + i - a
            if 0 <= k < len(motion) and m is not None:
                motion[k] = round(m, 4)
    (out / "motion.json").write_text(json.dumps({"head_rotation_rad_s": motion, "units_note": "demo: EgoLife camera motion (a.u.)"}), encoding="utf-8")
    meta = {
        "id": rid, "source": {"demo": f"EgoLife {PERSON} {day} {a // 3600:02d}:{a % 3600 // 60:02d}-{b // 3600:02d}:{b % 3600 // 60:02d}"},
        "start_unix": day_start_unix(day_date(day)) + a, "duration_s": float(b - a), "clock": "demo (EgoLife nominal date)",
        "tz_offset_min": E.TZ_OFFSET_MIN, "device": {"kind": "demo", "serial": None, "profile": None},
        "video": {"fps": C.VIDEO["fps"], "size": C.VIDEO["size"]}, "has_audio": True, "demo": True,
    }
    (out / "meta.json").write_text(json.dumps(meta, indent=1), encoding="utf-8")
    print(f"{rid}: {len(clips)} clips -> {(out / 'video.mp4').stat().st_size / 1e6:.1f} MB", flush=True)


def watch() -> None:
    """A made-up watch export: EgoLife's simulated heart rate and skin conductance, and accelerometer
    samples whose spread follows the camera motion. Only for testing; it is not anyone's body data."""
    d = C.RAW / PID / "watch"
    d.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(7)
    hr, eda, acc = ["t,bpm"], ["t,us"], ["t,x,y,z"]
    for day in sorted({s[0] for s in SPANS}):
        sim = simulate(PERSON, day)
        base = day_start_unix(day_date(day))
        for i in np.flatnonzero(np.isfinite(sim["hr"])):
            t = (base + int(i)) * 1000
            hr.append(f"{t},{sim['hr'][i]:.0f}")
            if np.isfinite(sim["eda"][i]):
                eda.append(f"{t},{sim['eda'][i]:.3f}")
            m = sim["motion"][i]
            sd = 0.05 + 0.4 * (np.clip(m, 0, 5) if np.isfinite(m) else 0)
            for k in range(5):
                x, y, z = rng.normal(0, sd, 3) + [0, 0, 9.81]
                acc.append(f"{t + 200 * k},{x:.3f},{y:.3f},{z:.3f}")
    for name, rows in (("hr.csv", hr), ("eda.csv", eda), ("accel.csv", acc)):
        (d / name).write_text("\n".join(rows) + "\n", encoding="utf-8")
    print(f"watch: {len(hr) - 1} s of heart rate, {len(acc) - 1} accelerometer samples", flush=True)


if __name__ == "__main__":
    for day, a, b in SPANS:
        recording(day, hms(a), hms(b))
    watch()
