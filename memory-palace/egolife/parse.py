"""Parse EgoLife's hourly .srt files (times are relative to the hour in the file name)."""

from __future__ import annotations

import re
from pathlib import Path

from . import config as C

TIME = re.compile(r"(\d+):(\d+):(\d+)[,.](\d+)\s*-->\s*(\d+):(\d+):(\d+)[,.](\d+)")
HOUR = re.compile(r"_(\d{2})000000\.srt$")
CJK = re.compile(r"[一-鿿]")


def _secs(h: str, m: str, s: str, ms: str) -> float:
    return int(h) * 3600 + int(m) * 60 + int(s) + int(ms) / 1000


def _blocks(path: Path) -> list[tuple[float, float, list[str]]]:
    base = int(HOUR.search(path.name).group(1)) * 3600
    out = []
    for block in path.read_text(encoding="utf-8-sig").replace("\r\n", "\n").strip().split("\n\n"):
        lines = [ln.strip() for ln in block.split("\n") if ln.strip()]
        for i, ln in enumerate(lines):
            m = TIME.search(ln)
            if m:
                t0, t1 = _secs(*m.groups()[:4]), _secs(*m.groups()[4:])
                text = lines[i + 1:]
                if text:
                    out.append((base + t0, base + t1, text))
                break
    return out


def captions(person: str, day: str) -> list[dict]:
    """[{t0, t1, text}] first-person dense captions (Chinese), seconds after local midnight."""
    files = sorted((C.EGOLIFE / "EgoLifeCap" / "DenseCaption" / person / day).glob("*.srt"))
    return [{"t0": t0, "t1": t1, "text": " ".join(text)} for f in files for t0, t1, text in _blocks(f)]


def transcript(person: str, day: str) -> list[dict]:
    """[{t0, t1, speaker, zh, en}]: each line is 'Speaker: Chinese' then 'Speaker: English'."""
    files = sorted((C.EGOLIFE / "EgoLifeCap" / "Transcript" / person / day).glob("*.srt"))
    out = []
    for f in files:
        for t0, t1, text in _blocks(f):
            speaker, zh, en = None, "", ""
            for ln in text:
                sp, _, body = ln.partition(":")
                if not body:
                    sp, body = None, ln
                speaker = speaker or (sp.strip() if sp else None)
                if CJK.search(body):
                    zh = zh or body.strip()
                else:
                    en = en or body.strip()
            if en or zh:
                out.append({"t0": t0, "t1": t1, "speaker": speaker or "?", "zh": zh, "en": en})
    return out


def hhmmss(t: float) -> str:
    t = int(round(t))
    return f"{t // 3600:02d}:{t % 3600 // 60:02d}:{t % 60:02d}"


def parse_hhmmss(s: str) -> int:
    h, m, sec = (int(x) for x in s.split(":"))
    return h * 3600 + m * 60 + sec
