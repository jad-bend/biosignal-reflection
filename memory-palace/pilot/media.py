"""ffmpeg work on the uploaded recordings: what a file holds, when it started, audio for speech-to-text,
frames for descriptions and keyframes, and where on the screen the film plays (to crop or mask it)."""

from __future__ import annotations

import re
import subprocess
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np

from . import config as C

VIDEO_EXT = {".mp4", ".mov", ".m4v", ".mkv", ".webm", ".avi"}
AUDIO_EXT = {".m4a", ".mp3", ".wav", ".aac", ".ogg", ".opus", ".flac"}


def _run(args: list[str], **kw) -> subprocess.CompletedProcess:
    return subprocess.run([C.ffmpeg(), "-hide_banner", *args], capture_output=True, **kw)


def probe(path: Path) -> dict:
    """{duration_s, created_unix (container metadata, UTC) or None, video: (w, h) or None, audio: bool}"""
    err = _run(["-i", str(path)]).stderr.decode("utf-8", "replace")
    d = re.search(r"Duration: (\d+):(\d\d):(\d\d(?:\.\d+)?)", err)
    if not d:
        raise RuntimeError(f"{path.name}: ffmpeg cannot read it as audio or video")
    dur = int(d.group(1)) * 3600 + int(d.group(2)) * 60 + float(d.group(3))
    created = None
    c = re.search(r"creation_time\s*:\s*(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.\d+)?(Z|[+-]\d\d:?\d\d)?", err)
    if c and not c.group(1).startswith("1970"):
        tz = c.group(2) or "Z"
        created = datetime.fromisoformat(c.group(1) + ("+00:00" if tz == "Z" else tz)).timestamp()
    v = re.search(r"Stream #.*Video:.*?, (\d{2,5})x(\d{2,5})", err)
    return {"duration_s": round(dur, 3), "created_unix": created, "video": [int(v.group(1)), int(v.group(2))] if v else None,
            "audio": bool(re.search(r"Stream #.*Audio:", err))}


def start_from_name(name: str, tz_offset_min: int) -> float | None:
    """A recording's start from its file name, when the recorder put it there:
    Zoom cloud "GMT20261210-190312_Recording..." (UTC); OBS and others "2026-12-10 14-03-12", "20261210_140312" (local)."""
    m = re.search(r"GMT(\d{8})-(\d{6})", name)
    if m:
        return datetime.strptime(m.group(1) + m.group(2), "%Y%m%d%H%M%S").replace(tzinfo=timezone.utc).timestamp()
    m = re.search(r"(20\d\d)-?(\d\d)-?(\d\d)[ _T-](\d\d)[.\-:]?(\d\d)[.\-:]?(\d\d)", name)
    if m:
        local = datetime(*(int(x) for x in m.groups()), tzinfo=timezone(timedelta(minutes=tz_offset_min)))
        return local.timestamp()
    return None


def extract_audio(src: Path, t0: float, dur: float, out: Path) -> bool:
    """Mono 16 kHz 32 kb/s mp3 of [t0, t0 + dur) seconds of the file (small enough for the API). False if silent/absent."""
    out.parent.mkdir(parents=True, exist_ok=True)
    r = _run(["-y", "-v", "error", "-ss", f"{t0:.3f}", "-t", f"{dur:.3f}", "-i", str(src), "-vn", "-ac", "1", "-ar", "16000",
              "-b:a", "32k", str(out)])
    return r.returncode == 0 and out.exists() and out.stat().st_size > 2000


RATE = 16000


def pcm(audio: Path) -> np.ndarray:
    """An audio file as 16 kHz mono float samples."""
    r = _run(["-v", "error", "-i", str(audio), "-ac", "1", "-ar", str(RATE), "-f", "s16le", "-"])
    return np.frombuffer(r.stdout, dtype=np.int16).astype(np.float32) / 32768


def levels(x: np.ndarray, step_s: float = 0.1) -> np.ndarray:
    """Loudness in dBFS, one value per step_s seconds of 16 kHz samples."""
    n = int(RATE * step_s)
    if len(x) < n:
        return np.array([])
    rms = np.sqrt((x[: len(x) // n * n].reshape(-1, n) ** 2).mean(axis=1))
    return 20 * np.log10(np.maximum(rms, 1e-6))


def voiced(db: np.ndarray, above_db: float, step_s: float = 0.1, pad_s: float = 0.4, gap_s: float = 1.0, min_s: float = 0.3) -> list[tuple[float, float]]:
    """[(start, end)] seconds where the audio is above_db louder than its background (20th percentile), padded and merged."""
    if not len(db):
        return []
    loud = db >= float(np.percentile(db, 20)) + above_db
    runs, start = [], None
    for i, on in enumerate(np.append(loud, False)):
        if on and start is None:
            start = i
        elif not on and start is not None:
            runs.append((max(0.0, start * step_s - pad_s), min(len(db) * step_s, i * step_s + pad_s)))
            start = None
    merged: list[list[float]] = []
    for a, b in runs:
        if merged and a - merged[-1][1] < gap_s:
            merged[-1][1] = b
        else:
            merged.append([a, b])
    return [(a, b) for a, b in merged if b - a >= min_s]


def keep_parts(x: np.ndarray, parts: list[tuple[float, float]], out: Path, gap_s: float = 1.5) -> list[float]:
    """Only those parts of the samples, with gap_s of silence between them, as a 16-bit WAV (speech-to-text invents
    text over long silences, and needs the short gaps to tell the parts apart). Returns where each part starts in it."""
    import wave

    gap = np.zeros(int(RATE * gap_s), dtype=np.float32)
    pieces, starts, t = [], [], 0.0
    for a, b in parts:
        seg = x[int(a * RATE): int(b * RATE)]
        starts.append(t)
        pieces += [seg, gap]
        t += len(seg) / RATE + gap_s
    y = (np.clip(np.concatenate(pieces), -1, 1) * 32767).astype(np.int16)
    with wave.open(str(out), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(y.tobytes())
    return starts


def frames(src: Path, t0: float, dur: float, every: float, out_dir: Path, width: int, crop: list[int] | None = None) -> list[tuple[float, Path]]:
    """One jpg per `every` seconds of [t0, t0 + dur): [(seconds from the file start, path)]."""
    out_dir.mkdir(parents=True, exist_ok=True)
    for f in out_dir.glob("*.jpg"):
        f.unlink()
    vf = [f"fps=1/{every}"]
    if crop:
        x, y, w, h = crop
        vf.append(f"crop={w}:{h}:{x}:{y}")
    vf.append(f"scale='min({width},iw)':-2")
    _run(["-y", "-v", "error", "-ss", f"{t0:.3f}", "-t", f"{dur:.3f}", "-i", str(src), "-vf", ",".join(vf), "-q:v", "5",
          str(out_dir / "%05d.jpg")])
    return [(t0 + (int(f.stem) - 1) * every, f) for f in sorted(out_dir.glob("*.jpg"))]


def frame_at(src: Path, t: float, out: Path, width: int, crop: list[int] | None = None) -> bool:
    out.parent.mkdir(parents=True, exist_ok=True)
    vf = ([f"crop={crop[2]}:{crop[3]}:{crop[0]}:{crop[1]}"] if crop else []) + [f"scale='min({width},iw)':-2"]
    _run(["-y", "-v", "error", "-ss", f"{t:.3f}", "-i", str(src), "-frames:v", "1", "-vf", ",".join(vf), "-q:v", "5", str(out)])
    return out.exists() and out.stat().st_size > 0


def film_region(src: Path, size: list[int], t0: float, dur: float) -> list[int] | None:
    """Where the film plays in a screen recording: the box of pixels that keep changing over [t0, t0 + dur),
    as [x, y, w, h] in the recording's pixels. None if nothing moves (paused, black, no video)."""
    gw, gh = 192, 108
    r = _run(["-v", "error", "-ss", f"{t0:.3f}", "-t", f"{dur:.3f}", "-i", str(src), "-vf", f"fps=1/4,scale={gw}:{gh},format=gray",
              "-f", "rawvideo", "-"])
    x = np.frombuffer(r.stdout, dtype=np.uint8)
    n = x.size // (gw * gh)
    if n < 5:
        return None
    sd = x[: n * gw * gh].reshape(n, gh, gw).astype(np.float32).std(axis=0)
    active = sd > 10
    if active.mean() < 0.02:
        return None
    rows = np.where(active.mean(axis=1) > 0.25)[0]
    cols = np.where(active.mean(axis=0) > 0.25)[0]
    if not len(rows) or not len(cols):
        return None
    y0, y1, x0, x1 = rows[0], rows[-1] + 1, cols[0], cols[-1] + 1
    W, H = size
    pad = 0.01
    bx0, by0 = max(0, int((x0 / gw - pad) * W)), max(0, int((y0 / gh - pad) * H))
    bx1, by1 = min(W, int((x1 / gw + pad) * W)), min(H, int((y1 / gh + pad) * H))
    w, h = (bx1 - bx0) // 2 * 2, (by1 - by0) // 2 * 2  # even sizes for the encoders
    return [bx0, by0, w, h] if w > 16 and h > 16 else None


def mask(src: Path, out: Path, boxes: list[tuple[float, float, list[int]]]) -> None:
    """A copy of a screen recording with each [x, y, w, h] blacked out between its two times (seconds in the file)."""
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_suffix(".part.mp4")
    vf = ",".join(f"drawbox=x={b[0]}:y={b[1]}:w={b[2]}:h={b[3]}:color=black:t=fill:enable='between(t,{a:.2f},{z:.2f})'"
                  for a, z, b in boxes)
    r = _run(["-y", "-v", "error", "-i", str(src), "-vf", vf, "-c:v", "libx264", "-preset", "veryfast", "-crf", "28",
              "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", str(tmp)])
    if r.returncode != 0:
        tmp.unlink(missing_ok=True)
        raise RuntimeError(f"masking {src.name} failed: {r.stderr.decode('utf-8', 'replace')[-300:]}")
    tmp.replace(out)


def find_flashes(src: Path, t0: float, dur: float, fps: int = 10) -> list[float]:
    """Moments (seconds into the file) where part of the screen turns white for under ~1.5 s and goes back: Biosignal
    Live's sync flash (its window turns white for 0.4 s when a recording starts and stops), and anything else like it."""
    gw, gh = 192, 108
    r = _run(["-v", "error", "-ss", f"{t0:.3f}", "-t", f"{dur:.3f}", "-i", str(src), "-an", "-vf", f"fps={fps},scale={gw}:{gh},format=gray",
              "-f", "rawvideo", "-"])
    x = np.frombuffer(r.stdout, dtype=np.uint8)
    n = x.size // (gw * gh)
    if n < 4:
        return []
    f = x[: n * gw * gh].reshape(n, gh, gw).astype(np.int16)
    out, skip_to = [], 0
    for i in range(3, n):
        if i < skip_to:
            continue
        ref = np.median(f[i - 3:i], axis=0)
        lit = (f[i] >= 225) & (f[i] - ref >= 60)
        # a window turning white is a solid block: at least 3 fully lit 4x4 tiles (not scattered bright pixels)
        if lit.mean() < 0.002 or (lit.reshape(gh // 4, 4, gw // 4, 4).mean(axis=(1, 3)) >= 0.9).sum() < 3:
            continue
        after = f[i + 1:i + 1 + int(1.5 * fps)]
        back = [j for j, g in enumerate(after) if g[lit].mean() <= ref[lit].mean() + 25]
        if back:  # it went back: a flash, not a cut to a bright scene
            out.append(round(t0 + i / fps, 2))
            skip_to = i + 1 + back[0]
    return out


def match_flashes(seen: list[float], known: list[float], guess: float | None = None, tol: float = 0.6) -> tuple[float, int] | None:
    """The recording's start (unix s) that lines up the most flashes seen in it (seconds into the file) with the
    flashes Biosignal Live logged (unix s), and how many line up. With only one match, it must be the only flash
    seen or lie within 30 min of the guess (the file's name or creation time)."""
    best = None
    for s in seen:
        for k in known:
            start = k - s
            hits = sum(any(abs((kk - start) - ss) <= tol for ss in seen) for kk in known)
            near = abs(start - guess) if guess is not None else 0
            if best is None or (hits, -near) > (best[1], -best[2]):
                best = (start, hits, near)
    if not best:
        return None
    start, hits, near = best
    if hits >= 2 or (hits == 1 and (len(seen) == 1 or (guess is not None and near < 1800))):
        return round(start, 3), hits
    return None
