"""ffmpeg work on the uploaded recordings: what a file holds, when it started, audio for speech-to-text, frames for
descriptions and keyframes, where on the screen a public-domain film plays, Biosignal Live's sync flashes, and the
parts of a Zoom recording (its timestamp and the participant's thumbnail; pilot/zoom.py cuts them out)."""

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


def frames(src: Path, t0: float, dur: float, every: float, out_dir: Path, width: int, crop: list[int] | None = None,
           hide: list[int] | None = None) -> list[tuple[float, Path]]:
    """One jpg per `every` seconds of [t0, t0 + dur): [(seconds from the file start, path)], cropped to [x, y, w, h]
    and with the [x, y, w, h] box `hide` (in the cropped picture) blacked out."""
    out_dir.mkdir(parents=True, exist_ok=True)
    for f in out_dir.glob("*.jpg"):
        f.unlink()
    vf = [f"fps=1/{every}"]
    if crop:
        x, y, w, h = crop
        vf.append(f"crop={w}:{h}:{x}:{y}")
    if hide:
        vf.append("drawbox=x={}:y={}:w={}:h={}:color=black:t=fill".format(*hide))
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


def _grey(src: Path, t0: float, dur: float, crop: list[int], fps: float | None = None) -> np.ndarray:
    """Grey frames (n, h, w) of the [x, y, w, h] part of a video from t0 for dur seconds, at fps (or one frame if None)."""
    x, y, w, h = crop
    vf = f"crop={w}:{h}:{x}:{y}" + (f",fps={fps}" if fps else "") + ",format=gray"
    args = ["-v", "error", "-ss", f"{t0:.3f}", "-i", str(src), "-an", "-vf", vf, "-f", "rawvideo"]
    args += ["-t", f"{dur:.3f}", "-"] if fps else ["-frames:v", "1", "-"]
    b = np.frombuffer(_run(args).stdout, dtype=np.uint8)
    n = b.size // (w * h)
    return b[: n * w * h].reshape(n, h, w)


def zoom_tile(src: Path, size: list[int], dur: float, samples: int = 6) -> list[int] | None:
    """Where Zoom put the video of the person speaking when it records it next to the shared screen: a 16:9 thumbnail
    at the top right, above a black strip (or, when the shared screen reaches under it, a black gap). [x, y, w, h] in the
    recording's pixels, or None for any other layout."""
    W, H = size
    black, aspect = C.ZOOM["strip_black"], C.ZOOM["tile_aspect"]
    fr = np.stack([g[0] for t in np.linspace(dur * 0.1, dur * 0.9, samples)
                   if len(g := _grey(src, float(t), 0, [0, 0, W, H]))]) if dur > 1 else np.zeros((0, H, W))
    if len(fr) < 2:
        return None
    mx = fr.max(axis=0)
    edge = mx[: int(H * 0.9), W - 3:].max(axis=1) > black  # the right edge, above Zoom's timestamp
    if not edge[0:max(2, H // 50)].any():
        return None
    y0 = int(np.argmax(edge))
    y1 = y0 + int(np.argmin(edge[y0:])) if not edge[y0:].all() else len(edge)
    h = y1 - y0
    w = int(round(h * aspect))
    if h < H * 0.04 or w > W * 0.35:
        return None
    # below the thumbnail, Zoom's strip stays black in every frame; when the shared screen reaches under the thumbnail's
    # left part (a wide screen in a call), at least a gap of black right under it (a thin divider line may cross it)
    if mx[y1 + max(4, H // 100): int(H * 0.9), W - w + 2:].max(initial=0) > black:
        gap = mx[y1 + max(4, H // 100): y1 + max(8, H // 30), W - w + 2:]
        if not gap.size or (gap > black).mean() > 0.02:
            return None
    return [W - w, y0, w, h]


def _runs(mask: np.ndarray) -> list[tuple[int, int]]:
    d = np.diff(np.concatenate([[0], mask.astype(np.int8), [0]]))
    return list(zip(np.where(d == 1)[0], np.where(d == -1)[0]))


def read_stamp(src: Path, size: list[int], t0: float, dur: float, year: int, fps: int = 25,
               box: list[int] | None = None) -> list[tuple[float, str]]:
    """Zoom's timestamp ("Add a timestamp to the recording"), read without OCR: the shapes of the digits are learned
    from the stamp itself, as its seconds count up through 0 to 9 and its year is known. [(seconds into the file when
    the stamp turned to it, "YYYY-MM-DD HH:MM:SS")] for each change seen in [t0, t0 + dur), which must be at least
    11 s; [] if there is no such stamp. It is looked for in box ([x, y, w, h]; default: config ZOOM stamp_search)."""
    return stamp(src, size, t0, dur, year, fps, box)["reads"]


def stamp(src: Path, size: list[int], t0: float, dur: float, year: int, fps: int = 25,
          box: list[int] | None = None) -> dict:
    """read_stamp(), and where the stamp is: {"reads": [...], "area": [x, y, w, h] around it (with a margin), or None}."""
    W, H = size
    if box is None:
        fx, fy, fw, fh = C.ZOOM["stamp_search"]
        box = [int(W * fx), int(H * fy), W - int(W * fx), H - int(H * fy)]
        box[2], box[3] = min(box[2], int(W * fw) + 1), min(box[3], int(H * fh) + 1)
    none = {"reads": [], "area": None}
    bright = C.ZOOM["stamp_bright"]
    f = _grey(src, t0, dur, box, fps).astype(np.float32)
    if len(f) < fps * 11:
        return none
    lit = f >= bright
    union = lit.any(axis=0)
    runs = _runs(union.any(axis=0))
    if not runs:
        return none
    a, b = runs[-1]  # the seconds (both digits, as all ten digits pass through the last one)
    rows = np.where(union[:, a:b].any(axis=1))[0]
    y0, y1 = int(rows[0]), int(rows[-1]) + 1
    hh, cw = y1 - y0, y1 - y0 + 2
    band = f[:, y0:y1]
    # when the stamp ticks: the seconds change
    d = np.abs(np.diff(band[:, :, a:b], axis=0)).mean(axis=(1, 2))
    if d.max(initial=0) < 5:
        return none
    strong = np.where(d > d.max() * 0.3)[0] + 1
    if len(strong) < 5:
        return none
    # it ticks once a second: put the ticks on that grid (some digit changes move few pixels), each at the nearest change
    ang = 2 * np.pi * (strong % fps) / fps
    phase = int(round(np.angle(np.exp(1j * ang).mean()) / (2 * np.pi) * fps)) % fps
    ticks = []
    for g in range(phase or fps, len(band) - 1, fps):
        lo, hi = max(1, g - 2), min(len(d), g + 3)
        ticks.append(lo + int(np.argmax(d[lo - 1:hi - 1])))
    if len(ticks) < 10:
        return none

    def glyph(img: np.ndarray, a: int, b: int) -> np.ndarray:
        """A character centred in a cell of fixed width, so the same digit matches in any position."""
        g = img[:, a:b]
        out = np.zeros((hh, cw), dtype=np.float32)
        x = max(0, (cw - g.shape[1]) // 2)
        out[:, x:x + min(cw, g.shape[1])] = g[:, :cw]
        return out

    digits = [i for i in range(18) if i not in (4, 7, 12, 15)]
    # each second's picture (averaged over the frames between ticks), cut into its 18 characters:
    # "YYYY-MM-DD HH:MM:SS" without the space
    secs, pics, span = [], [], []
    for k, i in enumerate(ticks):
        j = ticks[k + 1] if k + 1 < len(ticks) else i + fps
        if abs(j - i - fps) > 3 or j > len(band):
            continue
        mean = band[i + 1: j - 1].mean(axis=0)
        on = mean >= bright
        cut = []
        for a, b in _runs(on.any(axis=0)):
            if b - a > hh * 1.2:  # two digits that touch: split at the faintest column between them
                m = a + (b - a) // 3 + int(np.argmin(mean[:, a + (b - a) // 3: b - (b - a) // 3].sum(axis=0)))
                cut += [(a, m), (m + 1, b)] if m + 1 < b else [(a, b)]
            else:
                cut.append((a, b))
        cut = cut[-18:]
        if len(cut) < 18:
            continue
        ext = [np.where(on[:, a:b].any(axis=1))[0] for a, b in cut]
        gaps = [cut[n + 1][0] - cut[n][1] for n in range(17)]
        if not (all(ext[n][-1] - ext[n][0] < hh * 0.4 for n in (4, 7))           # the dashes
                and all((np.diff(ext[n]) > 1).any() for n in (12, 15))             # the colons
                and all(ext[n][-1] - ext[n][0] >= hh * 0.7 for n in digits)        # digits are full height
                and gaps.index(max(gaps)) == 9):                                   # the space
            continue
        secs.append(i)
        span.append((cut[0][0], cut[-1][1]))
        pics.append([glyph(mean, *cut[n]) for n in digits])
    if len(secs) < 10:
        return none

    def same(x: np.ndarray, y: np.ndarray) -> float:
        best = -1.0
        for s in (-1, 0, 1):
            ys = np.roll(y, s, axis=1)
            xa, ya = x - x.mean(), ys - ys.mean()
            n = float(np.sqrt((xa * xa).sum() * (ya * ya).sum()))
            best = max(best, float((xa * ya).sum() / n) if n else 0.0)
        return best

    # the seconds digit of each second is a template, and they count up by one per tick: template k shows digit
    # (d0 + n[k]) % 10 for one unknown d0, which the year settles. Every character is read as its nearest template.
    n = [round((x - secs[0]) / fps) for x in secs]
    if len({k % 10 for k in n}) < 10:
        return none
    nearest = [[max(range(len(pics)), key=lambda k: same(g, pics[k][13])) for g in row] for row in pics]
    yd = [int(ch) for ch in str(year)]
    score = [sum((d0 + n[row[i]]) % 10 == yd[i] for row in nearest for i in range(4)) for d0 in range(10)]
    d0 = int(np.argmax(score))
    if score[d0] < 0.75 * 4 * len(pics) or sorted(score)[-2] > 0.5 * score[d0]:
        return none
    out = []
    for x, row in zip(secs, nearest):
        v = "".join(str((d0 + n[k]) % 10) for k in row)
        if v[:4] == str(year):  # else this second was cut wrongly (a mouse pointer over the stamp, say)
            out.append((round(t0 + x / fps, 3), f"{v[0:4]}-{v[4:6]}-{v[6:8]} {v[8:10]}:{v[10:12]}:{v[12:14]}"))
    if not out:
        return none
    # the stamp's place in the frame, with a margin of half its height
    m = hh // 2 + 2
    x0, x1 = box[0] + min(x for x, _ in span) - m, box[0] + max(x for _, x in span) + m
    y0f, y1f = box[1] + y0 - m, box[1] + y1 + m
    x0, y0f, x1, y1f = max(0, x0), max(0, y0f), min(W, x1), min(H, y1f)
    return {"reads": out, "area": [int(x0), int(y0f), int(x1 - x0) // 2 * 2, int(y1f - y0f) // 2 * 2]}


def clip(src: Path, t0: float, dur: float, out: Path, height: int = 720) -> bool:
    """A short playable clip of a film (H.264 + AAC, at most `height` px tall, 30 fps, fast start), for re-watching a
    moment in the app. Cut from t0 seconds for dur seconds."""
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_suffix(".part.mp4")
    _run(["-y", "-v", "error", "-ss", f"{max(0.0, t0):.3f}", "-t", f"{dur:.3f}", "-i", str(src),
          "-vf", f"scale=-2:'min({height},ih)',fps=30", "-c:v", "libx264", "-preset", "veryfast", "-crf", "26",
          "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", str(tmp)])
    if tmp.exists() and tmp.stat().st_size > 0:
        tmp.replace(out)
        return True
    tmp.unlink(missing_ok=True)
    return False
