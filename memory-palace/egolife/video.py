"""Per-clip video features, in one ffmpeg pass per clip:

- camera motion: mean absolute difference between consecutive 64x64 grey frames sampled at 2 fps,
  averaged per second (a proxy for how much the wearer is moving their head and body);
- loudness: RMS of 8 kHz mono audio per second, in dBFS;
- a low-resolution copy (360p, 10 fps, CRF 32, 32 kbps mono) to measure how small the video can get.

Output: interim/video/<person>_<day>.json  {clip: {start_s, seconds, motion: [...], loudness_db: [...]}}
        interim/lowres/<person>/<day>/<clip>.mp4
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
import tempfile
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np

from . import config as C

CLIP = re.compile(r"DAY(\d+)_(A\d_[A-Z]+)_(\d{2})(\d{2})(\d{2})(\d{2})\.mp4$")


def clip_start(name: str) -> float:
    """Seconds after local midnight, from DAYn_<person>_<HHMMSSff>.mp4 (ff = hundredths)."""
    m = CLIP.search(name)
    if not m:
        raise ValueError(f"unexpected clip name {name}")
    h, mi, s, ff = (int(x) for x in m.groups()[2:])
    return h * 3600 + mi * 60 + s + ff / 100


def clips(person: str, day: str) -> list[Path]:
    return sorted((C.EGOLIFE / person / day).glob(f"{day}_{person}_*.mp4"))


def features(clip: Path, lowres_out: Path | None) -> dict:
    n = C.MOTION_SIZE
    with tempfile.TemporaryDirectory() as tmp:
        frames, audio = Path(tmp) / "f.gray", Path(tmp) / "a.pcm"
        cmd = [C.ffmpeg(), "-v", "error", "-y", "-i", str(clip),
               "-filter_complex", f"[0:v]split=2[a][b];[a]fps={C.MOTION_FPS},scale={n}:{n},format=gray[m]"
                                  + (f";[b]scale={C.LOWRES['size']}:-2,fps={C.LOWRES['fps']}[v]" if lowres_out else ";[b]nullsink"),
               "-map", "[m]", "-f", "rawvideo", str(frames),
               "-map", "0:a?", "-ac", "1", "-ar", str(C.AUDIO_RATE), "-f", "s16le", str(audio)]
        if lowres_out:
            lowres_out.parent.mkdir(parents=True, exist_ok=True)
            cmd += ["-map", "[v]", "-map", "0:a?", "-c:v", "libx264", "-preset", "veryfast", "-crf", str(C.LOWRES["crf"]),
                    "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", f"{C.LOWRES['audio_kbps']}k", "-ac", "1",
                    "-movflags", "+faststart", str(lowres_out)]
        subprocess.run(cmd, check=True)
        f = np.fromfile(frames, dtype=np.uint8)
        f = f[: len(f) // (n * n) * n * n].reshape(-1, n, n).astype(np.float32)
        a = np.fromfile(audio, dtype=np.int16).astype(np.float32) / 32768 if audio.exists() else np.zeros(0, np.float32)

    diff = np.abs(np.diff(f, axis=0)).mean(axis=(1, 2)) if len(f) > 1 else np.zeros(0)
    seconds = max(int(np.ceil(len(f) / C.MOTION_FPS)), int(np.ceil(len(a) / C.AUDIO_RATE)))
    motion = [round(float(diff[i * C.MOTION_FPS:(i + 1) * C.MOTION_FPS].mean()), 3) if len(diff[i * C.MOTION_FPS:(i + 1) * C.MOTION_FPS]) else None
              for i in range(seconds)]
    loud = []
    for i in range(seconds):
        seg = a[i * C.AUDIO_RATE:(i + 1) * C.AUDIO_RATE]
        loud.append(round(float(20 * np.log10(np.sqrt((seg ** 2).mean()) + 1e-6)), 1) if len(seg) else None)
    return {"start_s": round(clip_start(clip.name), 2), "seconds": seconds, "motion": motion, "loudness_db": loud}


def _one(args: tuple[str, str | None]) -> tuple[str, dict]:
    clip, low = args
    try:
        return Path(clip).name, features(Path(clip), Path(low) if low else None)
    except subprocess.CalledProcessError:
        # e.g. a 0.2 s fragment: too short to re-encode. Features only; if even that fails, an empty clip.
        try:
            return Path(clip).name, features(Path(clip), None) | {"note": "no low-res copy"}
        except subprocess.CalledProcessError:
            return Path(clip).name, {"start_s": round(clip_start(Path(clip).name), 2), "seconds": 0, "motion": [], "loudness_db": [], "note": "unreadable"}


def run(person: str, day: str, workers: int = 4, lowres: bool = True) -> Path:
    out = C.INTERIM / "video" / f"{person}_{day}.json"
    done: dict = json.loads(out.read_text(encoding="utf-8")) if out.exists() else {}
    todo = [c for c in clips(person, day) if c.name not in done]
    print(f"video features: {len(done)} done, {len(todo)} to go", flush=True)
    jobs = [(str(c), str(C.INTERIM / "lowres" / person / day / c.name) if lowres else None) for c in todo]
    out.parent.mkdir(parents=True, exist_ok=True)
    with ProcessPoolExecutor(max_workers=workers) as ex:
        for i, (name, feat) in enumerate(ex.map(_one, jobs), 1):
            done[name] = feat
            if i % 25 == 0 or i == len(jobs):
                out.write_text(json.dumps(done, separators=(",", ":")), encoding="utf-8")  # checkpoint
                print(f"  {len(done)}/{len(done) + len(jobs) - i} clips", flush=True)
    out.write_text(json.dumps(done, separators=(",", ":")), encoding="utf-8")
    return out


if __name__ == "__main__":
    run(sys.argv[1] if len(sys.argv) > 1 else "A1_JAKE", sys.argv[2] if len(sys.argv) > 2 else "DAY1")
