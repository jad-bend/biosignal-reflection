"""One short description per 30 s of a recording, from a frame of video.mp4, by a local vision model.

Cached in captions.json ({t: text}, t in seconds from the recording start), filled incrementally so an
interrupted run continues where it stopped.
"""

from __future__ import annotations

import json
import subprocess
import tempfile
from pathlib import Path

from . import config as C
from .llm import chat

VERSION = "1"
PROMPT = ("This frame is from camera glasses worn by a study participant, so it shows what they see. "
          "In one sentence of at most 25 words, say where they are, what they are doing or looking at, and who else is in view. "
          "Describe only what is visible: no names, no guesses about feelings or intentions.")


def times(duration: float) -> list[float]:
    """The middle of each 30 s window."""
    n = max(1, int(duration // C.CAPTION_EVERY_S) + (1 if duration % C.CAPTION_EVERY_S >= 10 else 0))
    return [min(k * C.CAPTION_EVERY_S + C.CAPTION_EVERY_S / 2, max(duration - 1, 0)) for k in range(n)]


def run(rec: Path, meta: dict) -> dict:
    f = rec / "captions.json"
    hit = json.loads(f.read_text(encoding="utf-8")) if f.exists() else {}
    if hit.get("model") != C.VLM_MODEL or hit.get("version") != VERSION:
        hit = {"model": C.VLM_MODEL, "version": VERSION, "items": {}, "seconds": 0.0}
    todo = [t for t in times(meta["duration_s"]) if f"{t:.1f}" not in hit["items"]]
    with tempfile.TemporaryDirectory() as tmp:
        for i, t in enumerate(todo):
            jpg = Path(tmp) / "f.jpg"
            subprocess.run([C.ffmpeg(), "-v", "error", "-y", "-ss", f"{t:.2f}", "-i", str(rec / "video.mp4"), "-frames:v", "1",
                            "-vf", f"scale={C.CAPTION_WIDTH}:-2", "-q:v", "4", str(jpg)], check=False)
            if not jpg.exists():
                continue
            text, usage = chat(C.VLM_MODEL, "You describe photos briefly and factually.", PROMPT, images=[jpg], num_ctx=4096)
            hit["items"][f"{t:.1f}"] = " ".join(text.split())[:300]
            hit["seconds"] = round(hit["seconds"] + usage["seconds"], 1)
            jpg.unlink()
            if i % 10 == 9:
                f.write_text(json.dumps(hit, indent=1, ensure_ascii=False), encoding="utf-8")
    f.write_text(json.dumps(hit, indent=1, ensure_ascii=False), encoding="utf-8")
    return hit
