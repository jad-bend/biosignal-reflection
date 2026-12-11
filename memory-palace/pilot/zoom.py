"""Cut out of a Zoom recording only what the study uses, with ffmpeg and numpy (no AI, nothing sent anywhere):

    zoom.json     where each part was found (the layout), Zoom's timestamp as read, and when the recording started
    preview.jpg   one frame with the boxes drawn on it, to check the layout (yellow: timestamp, green: thumbnail,
                  red: the name blacked out)
    stamp.mp4     Zoom's timestamp ("Add a timestamp to the recording"), grey: when the recording started, to sync it
    face.mp4      the participant's thumbnail ("Place video next to the shared screen"), with their name blacked out
    voice.mp3     the sound: the voices in the call (with "Share sound" off), mono 16 kHz for speech-to-text

    python -m pilot.zoom check <recording.mp4> --out DIR [--year 2026] [--tz -300] [--layout F] [--save-layout F]
        finds the layout and reads the timestamp near the start and the end (about 10 s): zoom.json, preview.jpg
    python -m pilot.zoom cut <recording.mp4> --out DIR [same options]
        check, then cuts out stamp.mp4, face.mp4 and voice.mp3 in one pass over the recording

--tz is the recording computer's UTC offset in minutes (default: this computer's). A layout file (see config.ZOOM and
LAYOUTS) fixes the boxes for one participant's setup instead of finding them; --save-layout writes what was found, to
adjust by hand. The shared screen itself (the film) is not kept: processing (pilot/process.py) sends only the voice
(speech to text) and frames of the thumbnail (face descriptions) to OpenAI.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np

from . import config as C
from . import media as M


def name_box(tile: list[int]) -> list[int]:
    """Where Zoom writes the person's name in their thumbnail, in the thumbnail's pixels."""
    fx, fy, fw, fh = C.ZOOM["name_box"]
    w, h = tile[2], tile[3]
    return [int(w * fx), int(h * fy), max(2, int(w * fw)), max(2, h - int(h * fy))]


def read_layout(path: Path | None, size: list[int]) -> dict | None:
    """A participant's layout file, if it is for recordings of this size."""
    if not path or not Path(path).exists():
        return None
    lay = json.loads(Path(path).read_text(encoding="utf-8"))
    return lay if list(lay.get("size") or []) == list(size) else None


def local_unix(stamp: str, tz_min: int) -> float:
    """ "YYYY-MM-DD HH:MM:SS" on a clock at UTC + tz_min minutes -> unix seconds."""
    return datetime.strptime(stamp, "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone(timedelta(minutes=tz_min))).timestamp()


def start_from(reads: list[tuple[float, str]], tz_min: int) -> tuple[float | None, str]:
    """When the recording started, from the timestamp readings, and a note on how sure that is. The stamp turns on whole
    seconds of the file, so it gives the start rounded down to the second: half a second is added."""
    if not reads:
        return None, "no timestamp found"
    starts = [local_unix(v, tz_min) - t for t, v in reads]
    mid = float(np.median(starts))
    if sum(abs(x - mid) < 1.5 for x in starts) < len(starts) * 0.8:
        return None, "the timestamp did not read the same through the recording"
    whole = all(abs(t - round(t)) < 0.05 for t, _ in reads)
    return round(mid + (0.5 if whole else 0.0), 3), f"{len(reads)} seconds read, to within {'1 s' if whole else '0.1 s'}"


def check(src: Path, out: Path, year: int | None = None, tz_min: int | None = None, layout_file: Path | None = None,
          save_layout: Path | None = None) -> dict:
    """Find the layout and read the timestamp; writes out/zoom.json and out/preview.jpg and returns the former."""
    src, out = Path(src), Path(out)
    out.mkdir(parents=True, exist_ok=True)
    info = M.probe(src)
    size, dur = info["video"], info["duration_s"]
    year = year or datetime.fromtimestamp(info["created_unix"] or time.time()).year
    if tz_min is None:
        tz_min = int(round(datetime.now().astimezone().utcoffset().total_seconds() / 60))
    doc = {"file": src.name, "size": size, "duration_s": dur, "audio": info["audio"], "tz_offset_min": tz_min,
           "tile": None, "name_box": None, "stamp": None, "layout_source": "found", "reads": [], "start": None,
           "start_note": "", "problems": []}
    if not size:
        doc["problems"].append("no video in it: only its sound is used")
        doc["start_note"] = "no video"
    else:
        lay = read_layout(layout_file, size)
        if lay:
            doc.update(tile=lay.get("tile"), name_box=lay.get("name_box"), stamp=lay.get("stamp"), layout_source=f"layout file {Path(layout_file).name}")
        else:
            doc["tile"] = M.zoom_tile(src, size, dur)
            doc["name_box"] = name_box(doc["tile"]) if doc["tile"] else None
        win = C.ZOOM["stamp_window_s"]
        found = None
        for t0 in sorted({1.0, max(1.0, dur - win - 2)}):
            w = min(float(win), dur - t0 - 0.5)
            if w < 11:
                continue
            r = M.stamp(src, size, t0, w, year, box=doc["stamp"] or found)
            found = found or r["area"]
            doc["reads"] += [[t, v] for t, v in r["reads"]]
        if not doc["stamp"]:
            doc["stamp"] = found
        doc["start"], doc["start_note"] = start_from([(t, v) for t, v in doc["reads"]], tz_min)
        if not doc["stamp"]:
            doc["problems"].append("Zoom's timestamp was not found (turn on \"Add a timestamp to the recording\")")
        if not doc["tile"]:
            doc["problems"].append("no participant thumbnail beside the shared screen (turn on \"Place video next to the shared screen\")")
        _preview(src, size, dur, doc, out / "preview.jpg")
    if not info["audio"]:
        doc["problems"].append("no sound in it")
    if save_layout and size:
        Path(save_layout).parent.mkdir(parents=True, exist_ok=True)
        Path(save_layout).write_text(json.dumps({k: doc[k] for k in ("size", "tile", "name_box", "stamp")}, indent=1), encoding="utf-8")
    (out / "zoom.json").write_text(json.dumps(doc, indent=1), encoding="utf-8")
    return doc


def _preview(src: Path, size: list[int], dur: float, doc: dict, out: Path) -> None:
    boxes = []
    if doc["stamp"]:
        boxes.append("drawbox=x={}:y={}:w={}:h={}:color=yellow:t=4".format(*doc["stamp"]))
    if doc["tile"]:
        x, y, w, h = doc["tile"]
        nx, ny, nw, nh = doc["name_box"] or [0, 0, 0, 0]
        boxes.append(f"drawbox=x={x + nx}:y={y + ny}:w={nw}:h={nh}:color=red@0.8:t=fill")
        boxes.append(f"drawbox=x={x}:y={y}:w={w}:h={h}:color=lime:t=4")
    vf = ",".join(boxes + ["scale='min(1600,iw)':-2"])
    M._run(["-y", "-v", "error", "-ss", f"{dur / 2:.2f}", "-i", str(src), "-frames:v", "1", "-vf", vf, "-q:v", "4", str(out)])


def cut(src: Path, out: Path, doc: dict) -> dict:
    """Cut stamp.mp4, face.mp4 and voice.mp3 out of the recording in one pass, by the layout in doc (from check()).
    Returns {"stamp": path or None, "face": ..., "voice": ...} and adds it to out/zoom.json."""
    src, out = Path(src), Path(out)
    out.mkdir(parents=True, exist_ok=True)
    parts, args, graph = {"stamp": None, "face": None, "voice": None}, ["-y", "-v", "error", "-i", str(src)], []
    video = []
    if doc.get("stamp"):
        x, y, w, h = doc["stamp"]
        video.append(("stamp", f"crop={w}:{h}:{x}:{y},format=gray", ["-c:v", "libx264", "-preset", "veryfast", "-crf", "12"]))
    if doc.get("tile"):
        x, y, w, h = doc["tile"]
        nx, ny, nw, nh = doc["name_box"] or [0, 0, 0, 0]
        video.append(("face", f"crop={w // 2 * 2}:{h // 2 * 2}:{x}:{y},drawbox=x={nx}:y={ny}:w={nw}:h={nh}:color=black:t=fill",
                      ["-c:v", "libx264", "-preset", "veryfast", "-crf", str(C.ZOOM["face_crf"])]))
    if video:
        graph.append(f"[0:v]split={len(video)}" + "".join(f"[v{i}]" for i in range(len(video))) if len(video) > 1 else "[0:v]null[v0]")
        for i, (name, vf, enc) in enumerate(video):
            graph.append(f"[v{i}]{vf}[o{i}]")
    tmp = {}
    for i, (name, _, enc) in enumerate(video):
        tmp[name] = out / f"{name}.part.mp4"
        args += ["-map", f"[o{i}]", "-an", *enc, "-movflags", "+faststart", str(tmp[name])]
    if doc.get("audio", True):
        tmp["voice"] = out / "voice.part.mp3"
        args += ["-map", "0:a:0", "-vn", "-ac", "1", "-ar", "16000", "-b:a", f"{C.ZOOM['voice_kbps']}k", "-f", "mp3", str(tmp["voice"])]
    if not tmp:
        return parts
    if graph:
        args[5:5] = ["-filter_complex", ";".join(graph)]
    r = M._run(args)
    if r.returncode != 0:
        for p in tmp.values():
            p.unlink(missing_ok=True)
        raise RuntimeError(f"cutting {src.name} failed: {r.stderr.decode('utf-8', 'replace')[-400:]}")
    for name, p in tmp.items():
        final = out / ("voice.mp3" if name == "voice" else f"{name}.mp4")
        p.replace(final)
        parts[name] = str(final)
    doc["parts"] = {k: (Path(v).name if v else None) for k, v in parts.items()}
    (out / "zoom.json").write_text(json.dumps(doc, indent=1), encoding="utf-8")
    return parts


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("action", choices=["check", "cut"])
    ap.add_argument("recording", type=Path)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--year", type=int)
    ap.add_argument("--tz", type=int, help="the recording computer's UTC offset in minutes")
    ap.add_argument("--layout", type=Path)
    ap.add_argument("--save-layout", type=Path)
    a = ap.parse_args()
    try:
        doc = check(a.recording, a.out, a.year, a.tz, a.layout, a.save_layout)
        if a.action == "cut":
            cut(a.recording, a.out, doc)
    except (OSError, RuntimeError) as e:
        doc = {"error": str(e)}
    sys.stdout.write(json.dumps(doc))


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
