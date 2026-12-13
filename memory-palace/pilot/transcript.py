"""A Zoom call's transcript: who said what, and when.

Two formats:
    Zoom's saved transcript (.txt)   blocks of "[Name] HH:MM:SS" then the words, in the call computer's clock time
    WebVTT (.vtt)                    Zoom's cloud transcript: "HH:MM:SS.mmm --> HH:MM:SS.mmm" then "Name: words" (or
                                     "<v Name>words"), in seconds from the recording's start

In a group call this is how processing tells the participant's own words from the others', and who Zoom's active
speaker thumbnail shows at a moment.

    python -m pilot.transcript inspect <file> [--pid JAD]    → its format, speakers, span and the guessed participant
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

TXT_HEAD = re.compile(r"^\s*\[(?P<who>[^\]]{1,120})\]\s+(?P<h>\d{1,2}):(?P<m>\d\d):(?P<s>\d\d)\s*$")
VTT_CUE = re.compile(r"^\s*(?:(\d+):)?(\d\d):(\d\d)[.,](\d{3})\s*-->\s*(?:(\d+):)?(\d\d):(\d\d)[.,](\d{3})")
VTT_VOICE = re.compile(r"^<v\s+([^>]{1,120})>(.*?)(?:</v>)?$")
VTT_NAMED = re.compile(r"^([^:]{1,60}):\s+(.+)$")
WORDS_PER_S = 2.5  # for a .txt line's end: it only gives when each line started


def _secs(h, m, s, ms="0") -> float:
    return int(h or 0) * 3600 + int(m) * 60 + int(s) + int(ms) / 1000


def parse(path: Path) -> dict:
    """{"format": "zoom-txt" | "vtt", "lines": [{who, a, b, text}]}: a and b are seconds of the clock day for a .txt
    (b None: the next line's start or the words' length decides it), seconds from the recording start for a .vtt."""
    text = Path(path).read_text(encoding="utf-8-sig", errors="replace").replace("\r\n", "\n")
    rows = text.split("\n")
    lines: list[dict] = []
    if text.lstrip().upper().startswith("WEBVTT") or any(VTT_CUE.match(r) for r in rows[:40]):
        cue = None
        for r in rows + [""]:
            if m := VTT_CUE.match(r):
                cue = {"who": None, "a": _secs(*m.groups()[:4]), "b": _secs(*m.groups()[4:]), "text": ""}
            elif cue is not None and r.strip():
                body = r.strip()
                if not cue["text"] and (v := VTT_VOICE.match(body) or VTT_NAMED.match(body)):
                    cue["who"], body = v[1].strip(), v[2].strip()
                cue["text"] = (cue["text"] + " " + re.sub(r"<[^>]+>", "", body)).strip()
            elif cue is not None:
                if cue["text"]:
                    lines.append(cue)
                cue = None
        # a cue without a name continues the speaker before it
        for i, x in enumerate(lines):
            x["who"] = x["who"] or (lines[i - 1]["who"] if i else None) or "Unknown"
        return {"format": "vtt", "lines": lines}
    cur = None
    for r in rows + [""]:
        if m := TXT_HEAD.match(r):
            if cur and cur["text"]:
                lines.append(cur)
            cur = {"who": m["who"].strip(), "a": _secs(m["h"], m["m"], m["s"]), "b": None, "text": ""}
        elif cur is not None and r.strip():
            cur["text"] = (cur["text"] + " " + r.strip()).strip()
    if cur and cur["text"]:
        lines.append(cur)
    # past midnight the clock starts again: keep the times rising
    day = 0.0
    for i, x in enumerate(lines):
        if i and x["a"] + day < lines[i - 1]["a"] - 12 * 3600:
            day += 86400
        x["a"] += day
    return {"format": "zoom-txt", "lines": lines}


def speakers(lines: list[dict]) -> list[dict]:
    """[{name, lines}], most lines first."""
    n: dict[str, int] = {}
    for x in lines:
        n[x["who"]] = n.get(x["who"], 0) + 1
    return [{"name": k, "lines": v} for k, v in sorted(n.items(), key=lambda kv: -kv[1])]


def guess_self(names: list[str], pid: str) -> str | None:
    """The speaker who is the participant, from their id: a name whose first word is the id (PAT → "Pat Nine"),
    else the only name with the id in it."""
    p = re.sub(r"[^a-z]", "", (pid or "").lower())
    if len(p) < 2:
        return None
    first = [n for n in names if re.sub(r"[^a-z]", "", n.lower().split()[0] if n.split() else "") == p]
    if len(first) == 1:
        return first[0]
    inside = [n for n in names if len(p) >= 3 and p in re.sub(r"[^a-z]", "", n.lower())]
    return inside[0] if len(inside) == 1 else None


def first_name(name: str) -> str:
    return name.split()[0] if name.split() else name


def to_unix(parsed: dict, day0: float, near: tuple[float, float] | None = None, rec_start: float | None = None) -> list[dict]:
    """The lines in unix seconds, [{who, t0, t1, text}] in order. A .txt's clock times are read on the local day that
    starts at day0 (unix), moved a day either way to fall nearest `near` (the films' span); a .vtt needs rec_start."""
    lines = parsed["lines"]
    if not lines:
        return []
    if parsed["format"] == "vtt":
        if rec_start is None:
            return []
        return [{"who": x["who"], "t0": rec_start + x["a"], "t1": rec_start + x["b"], "text": x["text"]} for x in lines]
    shift = day0
    if near:
        mid, lo, hi = (near[0] + near[1]) / 2, lines[0]["a"], lines[-1]["a"]
        shift = min((day0 + k * 86400 for k in (-1, 0, 1)), key=lambda s: abs(s + (lo + hi) / 2 - mid))
    out = []
    for i, x in enumerate(lines):
        t0 = shift + x["a"]
        nxt = shift + lines[i + 1]["a"] if i + 1 < len(lines) else None
        t1 = t0 + max(2.0, len(x["text"].split()) / WORDS_PER_S)
        out.append({"who": x["who"], "t0": t0, "t1": min(t1, nxt) if nxt and nxt > t0 else t1, "text": x["text"]})
    return out


def shown(lines: list[dict], name: str, t: float, hold_s: float = 60.0) -> bool:
    """Whether Zoom's active speaker thumbnail shows `name` at t: they spoke last before t (or are speaking), at most
    hold_s ago. Zoom keeps the last speaker on screen until someone else talks."""
    last = None
    for x in lines:
        if x["t0"] > t:
            break
        last = x
    return last is not None and last["who"] == name and t - last["t1"] <= hold_s


def inspect(path: Path, pid: str = "") -> dict:
    p = parse(path)
    sp = speakers(p["lines"])
    out = {"format": p["format"], "lines": len(p["lines"]), "speakers": sp,
           "self_guess": guess_self([s["name"] for s in sp], pid)}
    if p["lines"]:
        a, b = p["lines"][0]["a"], p["lines"][-1]["a"]
        fmt = lambda s: f"{int(s // 3600) % 24:02d}:{int(s % 3600 // 60):02d}:{int(s % 60):02d}"  # noqa: E731
        out["span"] = {"from": fmt(a), "to": fmt(b), "clock": p["format"] == "zoom-txt"}
    return out


if __name__ == "__main__":
    args = sys.argv[1:]
    if len(args) >= 2 and args[0] == "inspect":
        pid = args[args.index("--pid") + 1] if "--pid" in args else ""
        try:
            print(json.dumps(inspect(Path(args[1]), pid)))
        except OSError as e:
            print(json.dumps({"error": str(e)}))
    else:
        print(__doc__)
        sys.exit(2)
