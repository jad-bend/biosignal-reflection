"""MovieNet data for a copyrighted film (MovieNet, Huang et al. 2020): what the film is and what happens when, so that
processing knows the story at each moment the participant watched, without any of the film's picture.

MovieNet names its files by IMDb ID in separate downloads (meta/tt0120338.json, annotation/tt0120338.json, subtitle
files), so files are recognised by what they hold, not by name:
    meta        {"imdb_id", "title", "genres", "director", "cast": [{"id", "name", "character"}], "overview", "version", ...}
    annotation  {"imdb_id", "cast": [{"shot_idx", "pid", ...}], "scene": [{"frame", "place_tag", "action_tag"}],
                 "story": [{"shot", "duration": [s, e], "description", "subtitle": [{"duration", "sentences"}]}], ...}
    subtitle    .srt
    video info  JSON with "fps" (for the scene tags, which are in frames), optional
A .zip of these is read too. Times are seconds in MovieNet's copy of the film; offset_s (set on the upload page)
shifts them when the copy the participant watched starts earlier or later: MovieNet time = film position + offset_s.

    python -m pilot.movienet inspect <files or folders ...> [--id tt0120338] [--local DIR]
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import zipfile
from pathlib import Path

ROLES = ("meta", "annotation", "subtitle", "video_info")
IMDB = re.compile(r"^tt\d{6,9}$")


def classify(path: Path) -> str | None:
    """meta, annotation, subtitle or video_info, from what the file holds; None if it is none of them."""
    suffix = path.suffix.lower()
    if suffix == ".srt":
        return "subtitle"
    if suffix != ".json":
        return None
    try:
        d = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return None
    if not isinstance(d, dict):
        return None
    if any(k in d for k in ("story", "scene", "cinematic_style")):
        return "annotation"
    if "title" in d and any(k in d for k in ("cast", "genres", "overview", "director")):
        return "meta"
    if "fps" in d or any(isinstance(v, dict) and "fps" in v for v in list(d.values())[:50]):
        return "video_info"
    return None


def gather(paths: list[Path], unzip_to: Path | None = None) -> dict[str, Path]:
    """{role: file} from files, folders and .zip files (extracted to unzip_to). The newest file wins per role."""
    found: dict[str, Path] = {}
    todo = list(paths)
    while todo:
        p = todo.pop(0)
        if p.is_dir():
            todo += sorted(x for x in p.rglob("*") if x.is_file())
        elif p.suffix.lower() == ".zip" and unzip_to is not None:
            dest = unzip_to / p.stem
            if not dest.exists():
                with zipfile.ZipFile(p) as z:
                    for m in z.infolist():
                        name = Path(m.filename)
                        if m.is_dir() or name.is_absolute() or ".." in name.parts or name.parts[0] == "__MACOSX":
                            continue
                        z.extract(m, dest)
            todo.append(dest)
        elif (role := classify(p)) and (role not in found or p.stat().st_mtime > found[role].stat().st_mtime):
            found[role] = p
    return found


def find_local(root: Path, imdb_id: str) -> dict[str, Path]:
    """A film's files in a local copy of MovieNet: anything named after its IMDb ID (tt0120338.json, tt0120338.srt, a
    tt0120338/ folder), plus a video-info file for all films if there is one."""
    if not root.exists() or not IMDB.match(imdb_id):
        return {}
    hits = [p for p in root.rglob(f"*{imdb_id}*") if p.is_file() or p.is_dir()]
    found = gather(hits)
    if "video_info" not in found:
        for p in root.rglob("*.json"):
            if "info" in p.stem.lower() and imdb_id not in p.stem and classify(p) == "video_info":
                found["video_info"] = p
                break
    return found


def _srt_time(s: str) -> float:
    h, m, rest = s.strip().replace(".", ",").split(":")
    sec, ms = (rest.split(",") + ["0"])[:2]
    return int(h) * 3600 + int(m) * 60 + int(sec) + int(ms[:3].ljust(3, "0")) / 1000


def read_srt(path: Path) -> list[dict]:
    text = path.read_bytes().decode("utf-8-sig", errors="replace").replace("\r\n", "\n")
    out = []
    for block in re.split(r"\n\s*\n", text):
        lines = [x for x in block.strip().split("\n") if x.strip()]
        k = next((i for i, x in enumerate(lines) if "-->" in x), None)
        if k is None:
            continue
        try:
            a, b = (_srt_time(x) for x in lines[k].split("-->"))
        except ValueError:
            continue
        words = re.sub(r"<[^>]+>|\{[^}]+\}", "", " ".join(lines[k + 1:])).strip()
        if words:
            out.append({"start_s": round(a, 2), "end_s": round(b, 2), "text": words})
    return out


def _fps(info: dict, imdb_id: str | None) -> float | None:
    for d in (info, info.get(imdb_id or "", {}) if isinstance(info.get(imdb_id or ""), dict) else {}):
        try:
            if float(d.get("fps", 0)) > 0:
                return float(d["fps"])
        except (TypeError, ValueError):
            pass
    return None


def card(files: dict[str, Path]) -> dict:
    """The film card: what the film is (title, year, cast with characters, overview) and its story, dialogue and
    scene tags in seconds of MovieNet's copy. problems lists what is missing."""
    meta = json.loads(files["meta"].read_text(encoding="utf-8-sig")) if "meta" in files else {}
    ann = json.loads(files["annotation"].read_text(encoding="utf-8-sig")) if "annotation" in files else {}
    info = json.loads(files["video_info"].read_text(encoding="utf-8-sig")) if "video_info" in files else {}
    imdb_id = meta.get("imdb_id") or ann.get("imdb_id")
    title, year = meta.get("title") or "", None
    if m := re.match(r"^(.*?)\s*\((\d{4})\)\s*$", title):
        title, year = m.group(1), int(m.group(2))
    runtime = None
    for v in meta.get("version") or []:
        if m := re.match(r"(\d+)\s*min", str(v.get("runtime", ""))):
            runtime = int(m.group(1))
            break
    cast = [{"id": c.get("id"), "name": c.get("name"), "character": c.get("character")} for c in meta.get("cast") or [] if c.get("name")]
    who = {c["id"]: c["character"] or c["name"] for c in cast if c.get("id")}
    on_shot: dict[int, set[str]] = {}
    for c in ann.get("cast") or []:
        if c.get("pid") in who and isinstance(c.get("shot_idx"), int):
            on_shot.setdefault(c["shot_idx"], set()).add(who[c["pid"]])
    story, said = [], []
    for s in ann.get("story") or []:
        d = s.get("duration") or []
        if len(d) != 2 or not s.get("description"):
            continue
        shots = s.get("shot") or [0, -1]
        chars = sorted({n for k in range(int(shots[0]), int(shots[-1]) + 1) for n in on_shot.get(k, ())})
        story.append({"start_s": round(float(d[0]), 2), "end_s": round(float(d[1]), 2), "text": s["description"].strip(), "characters": chars})
        for x in s.get("subtitle") or []:
            dd = x.get("duration") or []
            if len(dd) == 2 and x.get("sentences"):
                said.append({"start_s": round(float(dd[0]), 2), "end_s": round(float(dd[1]), 2), "text": " ".join(x["sentences"]).strip()})
    subtitles = read_srt(files["subtitle"]) if "subtitle" in files else sorted(said, key=lambda x: x["start_s"])
    scenes, fps = [], _fps(info, imdb_id)
    for s in ann.get("scene") or []:
        fr = s.get("frame") or []
        if fps and len(fr) == 2 and (s.get("place_tag") or s.get("action_tag")):
            scenes.append({"start_s": round(fr[0] / fps, 2), "end_s": round(fr[1] / fps, 2), "place": s.get("place_tag"), "action": s.get("action_tag")})
    problems = []
    if not meta:
        problems.append("No MovieNet meta file: the title, cast and overview are unknown")
    if not story:
        problems.append("No story in the MovieNet annotation file: what happens when in the film is unknown"
                        + (" (MovieNet aligns its synopsis for only some films)" if ann else ""))
    if not subtitles:
        problems.append("No subtitles: the film's dialogue is unknown")
    if meta and ann and meta.get("imdb_id") and ann.get("imdb_id") and meta["imdb_id"] != ann["imdb_id"]:
        problems.append(f"The meta file is for {meta['imdb_id']} but the annotation file for {ann['imdb_id']}")
    return {"imdb_id": imdb_id, "title": title or None, "year": year, "genres": meta.get("genres") or [],
            "director": [d.get("name") for d in meta.get("director") or [] if d.get("name")], "cast": cast[:25],
            "overview": meta.get("overview") or meta.get("storyline") or "", "runtime_min": runtime,
            "story": sorted(story, key=lambda x: x["start_s"]), "subtitles": subtitles, "scenes": scenes,
            "files": {k: p.name for k, p in files.items()}, "problems": problems}


def at(c: dict, p0: float, p1: float, offset_s: float = 0.0) -> dict:
    """What MovieNet says about the stretch of the film from position p0 to p1 (seconds): story paragraphs and their
    characters, subtitle lines, scene tags."""
    a, b = p0 + offset_s, p1 + offset_s
    hit = lambda xs: [x for x in xs if x["start_s"] < b and x["end_s"] > a]  # noqa: E731
    story = hit(c.get("story", []))
    return {"story": [x["text"] for x in story], "characters": sorted({n for x in story for n in x.get("characters", [])}),
            "subtitles": hit(c.get("subtitles", [])), "scenes": hit(c.get("scenes", []))}


def summary(c: dict) -> dict:
    """What the upload page shows."""
    return {"imdb_id": c["imdb_id"], "title": c["title"], "year": c["year"], "runtime_min": c["runtime_min"],
            "genres": c["genres"], "cast": len(c["cast"]), "characters": [x["character"] for x in c["cast"][:6] if x.get("character")],
            "story": len(c["story"]), "story_minutes": round(sum(x["end_s"] - x["start_s"] for x in c["story"]) / 60),
            "subtitles": len(c["subtitles"]), "scenes": len(c["scenes"]), "files": c["files"], "problems": c["problems"]}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("cmd", choices=["inspect"])
    ap.add_argument("paths", nargs="*", type=Path)
    ap.add_argument("--id", default="", help="IMDb ID, to look the film up in --local")
    ap.add_argument("--local", type=Path, help="a local copy of MovieNet (default: config.MOVIENET_DIR, as processing uses)")
    ap.add_argument("--unzip-to", type=Path)
    a = ap.parse_args(argv)
    if a.local is None:
        from . import config as C
        a.local = C.MOVIENET_DIR
    sys.stdout.reconfigure(encoding="utf-8")
    files = gather([p for p in a.paths if p.exists()], a.unzip_to)
    source = "uploaded"
    if not files and a.local and a.id:
        files, source = find_local(a.local, a.id), "local MovieNet copy"
    if not files:
        print(json.dumps({"found": False, "problems": ["No MovieNet files" + (f" for {a.id} in {a.local}" if a.local and a.id else "")]}))
        return 0
    s = summary(card(files))
    if a.id and s["imdb_id"] and s["imdb_id"] != a.id:
        s["problems"].insert(0, f"These files are for {s['imdb_id']}, not {a.id}")
    print(json.dumps({"found": True, "source": source, **s}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
