"""The participant survey (a Qualtrics export) -> one profile per participant, used across all their sessions.

Qualtrics' "Download data" gives a .zip with one .csv in it, once with the answers as choice text and once as numbers;
either, or both, or the .csv alone can be read. With both, the choice text is used (numbers do not say which answer a
yes/no question's code stands for) and the scores are checked against the numbers.

What is read from each response:
    personality         TIPI (Gosling et al. 2003, 1-7) or BFI-10 (Rammstedt & John 2007, 1-5), 10 items
    emotion regulation  ERQ (Gross & John 2003, 1-7), 10 items: cognitive reappraisal and expressive suppression
    immersion           IRI Fantasy subscale (Davis 1980, 0-4), 7 items
    life context        three open questions: what takes up their headspace, what they care about most, and topics
                        they would rather not reflect on (these become the pick agent's topics to avoid)
    state               how they felt when answering (SAM valence and arousal, 1-9), sleep, caffeine in the last 3 h,
                        exercise in the last hour, the watch's wrist, who they watch with, and an optional note

All of it is treated as holding across the participant's sessions: their newest response is the profile. The film
questions (which film, seen before, how well remembered, liking of the genre) and "Is this your first session?" are
ignored.

Columns are found by the wording of each item in Qualtrics' second header row (the question text), so the export's
own column IDs (Q12_3 ...) do not matter. If a survey words an item differently, a column map fixes it:
    {"pid": "Q1", "tipi_1": "Q5_1", ..., "erq_10": "Q7_10", "iri_fs_1": "Q9_1", "headspace": "Q11", ...}
Answers can be exported as numbers or as choice text. Numbers coded one step off the published scale (Qualtrics
codes the IRI's A to E as 1 to 5) are shifted back, with a note.

The profile goes to <data>/datasets/pilot/profiles/<pid>.json under "baseline" (and flat scores under "traits"),
next to the researcher's own notes ("summary"), which are kept. The agent reads the whole file.

    python -m pilot.survey <export.zip or .csv> [<the other export>] [--columns map.json] [--write]
"""
from __future__ import annotations

import argparse
import csv
import io
import json
import re
import sys
import zipfile
from datetime import datetime, timezone
from pathlib import Path

from . import config as C

profiles_dir = lambda: C.EXPORT / "profiles"  # noqa: E731

# item patterns: every regex must match the column's normalized text (lowercase, letters and digits only)
INSTRUMENTS = {
    "tipi": {
        "name": "TIPI", "part": "personality", "scale": (1, 7),
        "items": [
            ("extraverted enthusiastic",), ("critical quarrelsome",), ("dependable self disciplined",),
            ("anxious easily upset",), ("open to new experiences complex",), ("reserved quiet",), ("sympathetic warm",),
            (r"disorgani[sz]ed careless",), ("calm emotionally stable",), ("conventional uncreative",),
        ],
        # trait: [(item number, reversed)]
        "scores": {
            "extraversion": [(1, False), (6, True)], "agreeableness": [(2, True), (7, False)],
            "conscientiousness": [(3, False), (8, True)], "emotional_stability": [(4, True), (9, False)],
            "openness": [(5, False), (10, True)],
        },
    },
    "bfi10": {
        "name": "BFI-10", "part": "personality", "scale": (1, 5),
        "items": [
            (r"\bis reserved\b",), ("is generally trusting",), ("tends to be lazy",), ("is relaxed handles stress well",),
            ("has few artistic interests",), ("is outgoing sociable",), ("tends to find fault with others",),
            ("does a thorough job",), ("gets nervous easily",), ("has an active imagination",),
        ],
        "scores": {
            "extraversion": [(1, True), (6, False)], "agreeableness": [(2, False), (7, True)],
            "conscientiousness": [(3, True), (8, False)], "neuroticism": [(4, True), (9, False)],
            "openness": [(5, True), (10, False)],
        },
    },
    "erq": {
        "name": "ERQ", "part": "emotion_regulation", "scale": (1, 7),
        "items": [
            ("more positive emotion", r"change what i a?m thinking about"), ("keep my emotions to myself",),
            ("less negative emotion", r"change what i a?m thinking about"), ("feeling positive emotions", "careful not to express"),
            ("stressful situation", "stay calm"), ("control my emotions by not expressing",),
            ("more positive emotion", r"change the way i a?m thinking"), ("changing the way i think about the situation",),
            ("feeling negative emotions", "make sure not to express"), ("less negative emotion", r"change the way i a?m thinking"),
        ],
        "scores": {
            "reappraisal": [(1, False), (3, False), (5, False), (7, False), (8, False), (10, False)],
            "suppression": [(2, False), (4, False), (6, False), (9, False)],
        },
    },
    "iri_fs": {
        "name": "IRI Fantasy subscale", "part": "immersion", "scale": (0, 4),
        "items": [  # IRI items 1, 5, 7, 12, 16, 23, 26
            (r"daydream and fantasi[sz]e",), ("involved with the feelings of the characters in a novel",),
            ("objective when i watch a movie or play",), ("extremely involved in a good book or movie is somewhat rare",),
            ("felt as though i were one of the characters",), ("put myself in the place of a leading character",),
            ("imagine how i would feel if the events in the story were happening to me",),
        ],
        "scores": {"fantasy": [(1, False), (2, False), (3, True), (4, True), (5, False), (6, False), (7, False)]},
    },
}
OPEN = {
    "headspace": (r"headspace|on your mind",),
    "cares_about": (r"care about most|care most about|matters most to you",),
    "rather_not_reflect_on": (r"rather not (be asked to )?(reflect|talk|think)|topics? (you d |you would |to )?avoid|off limits",),
}
# how they are (read with the questionnaires, as holding across sessions): key -> (patterns, kind); num = a number,
# choice = one of the options (read as text; a number is only its code), text = free text
STATE = {
    "sam_valence": ((r"how do you feel", r"unpleasant"), "num"),
    "sam_arousal": ((r"calm or excited",), "num"),
    "sleep_hours": ((r"hours did you sleep",), "num"),
    "caffeine_3h": ((r"caffeine",), "choice"),
    "exercise_1h": ((r"exercised",), "choice"),
    "watch_wrist": ((r"which wrist",), "choice"),
    "view_context": ((r"how are you watching",), "choice"),
    "mood_note": ((r"anything else about how you",), "text"),
}
YES_NO = ("caffeine_3h", "exercise_1h")
PID = (r"^(pid|participant ?id|participant_id|participantid|prolific_pid)$", r"\bparticipant id\b")
NONE_ANSWER = re.compile(r"^(no|none|nothing|n a|na|not really|no thanks|nope)"
                         r"( (that i can think of|i can think of|really|at the moment|right now|for now|comes? to mind))?$")
LABELS = {  # choice text -> value, by the number of points on the scale
    7: {"disagree strongly": 1, "strongly disagree": 1, "disagree moderately": 2, "moderately disagree": 2, "disagree": 2,
        "disagree a little": 3, "somewhat disagree": 3, "slightly disagree": 3, "neither agree nor disagree": 4, "neutral": 4,
        "agree a little": 5, "somewhat agree": 5, "slightly agree": 5, "agree moderately": 6, "moderately agree": 6, "agree": 6,
        "agree strongly": 7, "strongly agree": 7},
    5: {"disagree strongly": 1, "strongly disagree": 1, "disagree a little": 2, "somewhat disagree": 2, "disagree": 2,
        "neither agree nor disagree": 3, "neutral": 3, "agree a little": 4, "somewhat agree": 4, "agree": 4,
        "agree strongly": 5, "strongly agree": 5, "does not describe me well": 1, "describes me very well": 5},
}


def norm(s: str) -> str:
    s = s.lower().replace("’", "'").replace("‘", "'")
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9]+", " ", s)).strip()


def _csv_bytes(path: Path) -> bytes:
    """The export's CSV: the file itself, or the .csv inside Qualtrics' .zip."""
    if path.suffix.lower() != ".zip":
        return path.read_bytes()
    with zipfile.ZipFile(path) as z:
        names = [n for n in z.namelist() if n.lower().endswith(".csv") and not n.startswith("__MACOSX/")]
        if not names:
            raise ValueError(f"{path.name} holds no .csv")
        return z.read(max(names, key=lambda n: z.getinfo(n).file_size))


def read_export(path: Path) -> tuple[list[str], list[str], list[list[str]], str | None]:
    """(column IDs, question texts, response rows, the time zone of its dates). Handles Qualtrics' 3 header rows
    (IDs, texts, ImportId JSON), the older 2-row form, and a plain one-row CSV."""
    text = _csv_bytes(path).decode("utf-8-sig", errors="replace")
    rows = [r for r in csv.reader(io.StringIO(text)) if any(c.strip() for c in r)]
    if not rows:
        raise ValueError("the file is empty")
    ids = [c.strip() for c in rows[0]]
    body = rows[1:]
    texts = ids
    tz = None
    if body and any(norm(c) in ("start date", "response id", "recorded date") for c in body[0]):
        texts, body = [c.strip() for c in body[0]], body[1:]
    if body and any('"importid"' in c.lower().replace(" ", "") for c in body[0]):
        for c in body[0]:
            try:
                tz = tz or json.loads(c).get("timeZone")
            except (ValueError, AttributeError):
                pass
        body = body[1:]
    width = len(ids)
    return ids, texts, [(r + [""] * width)[:width] for r in body], tz


def find_columns(ids: list[str], texts: list[str], given: dict[str, str] | None = None) -> tuple[dict[str, int], list[str]]:
    """{key: column index} for pid, every item (tipi_1 ... iri_fs_7) and the open questions, and the problems."""
    given = given or {}
    problems: list[str] = []
    label = [norm(f"{i} {t}" if t != i else i) for i, t in zip(ids, texts)]
    found: dict[str, int] = {}
    for key, col in given.items():
        if col in ids:
            found[key] = ids.index(col)
        else:
            problems.append(f"The column map names {col} for {key}, but the export has no such column")

    def match(key: str, pats: tuple[str, ...], on: list[str] | None = None) -> None:
        if key in found:
            return
        hits = [j for j, s in enumerate(on or label) if all(re.search(p, s) for p in pats)]
        if len(hits) > 1:
            problems.append(f"{key}: several columns match ({', '.join(ids[j] for j in hits)}); name one in a column map")
        elif hits:
            found[key] = hits[0]

    match("pid", (PID[0],), [norm(i) for i in ids])
    match("pid", (PID[1],))
    for inst, spec in INSTRUMENTS.items():
        for n, pats in enumerate(spec["items"], 1):
            match(f"{inst}_{n}", pats)
    for key, pats in OPEN.items():
        match(key, pats)
    for key, (pats, _) in STATE.items():
        match(key, pats)
    seen: dict[int, str] = {}
    for key, j in found.items():
        if j in seen:
            problems.append(f"Column {ids[j]} matches both {seen[j]} and {key}; name the right one in a column map")
        seen[j] = key
    return found, problems


def _value(cell: str, lo: int, hi: int) -> float | str | None:
    """A number as coded in the export, or the choice text mapped onto the published scale, or the text (unread)."""
    s = cell.strip()
    if not s:
        return None
    try:
        return float(s)
    except ValueError:
        pass
    t = norm(s)
    m = re.match(r"^(\d+)\b", t)
    if m:
        return float(m.group(1))
    m = re.match(r"^([a-e])\b", t)
    if m and hi - lo == 4:
        return float(lo + "abcde".index(m.group(1)))
    v = LABELS.get(hi - lo + 1, {}).get(t)
    return float(v - 1 + lo) if v is not None else s


def _coding_shift(values: list[float], lo: int, hi: int) -> int:
    """0 if the numbers sit on the published scale; -1 or +1 if they are coded one step off (1-5 for 0-4). A scale
    from 0 exported as numbers with no 0 among them is taken as Qualtrics' default codes, which start at 1."""
    if lo == 0 and values and min(values) >= 1 and max(values) <= hi + 1:
        return -1
    if not values or all(lo <= v <= hi for v in values):
        return 0
    for d in (1, -1):
        if all(lo + d <= v <= hi + d for v in values):
            return -d
    return 0


def _mean(xs: list[float]) -> float:
    return round(sum(xs) / len(xs), 2)


def state(row: list[str], cols: dict[str, int]) -> tuple[dict, list[str]]:
    """How the participant said they were (mood, sleep, caffeine, exercise, wrist, company), and the problems."""
    got: dict = {}
    coded = []
    for key, (_, kind) in STATE.items():
        if key not in cols:
            continue
        cell = row[cols[key]].strip()
        if not cell or cell == ".":
            continue
        if kind == "num":
            m = re.match(r"^\s*(\d+(?:\.\d+)?)", cell)
            if m:
                got[key] = float(m.group(1))
        elif kind == "choice" and re.fullmatch(r"\d+", cell):
            coded.append(key)  # a code: which option it stands for is in the choice-text export
        elif key in YES_NO:
            got[key] = {"yes": True, "no": False}.get(norm(cell), cell)
        else:
            got[key] = cell
    out = {k: got[k] for k in ("sleep_hours", "caffeine_3h", "exercise_1h", "watch_wrist", "view_context") if k in got}
    if "sam_valence" in got or "sam_arousal" in got:
        out["mood"] = {"valence": got.get("sam_valence"), "arousal": got.get("sam_arousal"), "scale": "1 to 9 (SAM)"}
    if "mood_note" in got:
        out["note"] = got["mood_note"]
    probs = [f"Answers coded as numbers ({', '.join(k.replace('_', ' ') for k in coded)}): upload the choice-text export too to read them"] if coded else []
    return out, probs


def _text_share(rows: list[list[str]], cols: dict[str, int]) -> float:
    """How many of the answers to the choice questions are choice text, not numbers."""
    cells = [r[j].strip() for k, j in cols.items() if k in STATE and STATE[k][1] == "choice" or any(k.startswith(f"{i}_") for i in INSTRUMENTS)
             for r in rows if r[j].strip()]
    return sum(not re.fullmatch(r"\d+(\.\d+)?", c) for c in cells) / len(cells) if cells else 0.0


def score(row: list[str], cols: dict[str, int], shifts: dict[str, int]) -> tuple[dict, dict, list[str]]:
    """(baseline, flat traits, problems) for one response."""
    base: dict = {}
    traits: dict = {}
    problems: list[str] = []
    items: dict = {}
    for inst, spec in INSTRUMENTS.items():
        keys = [f"{inst}_{n}" for n in range(1, len(spec["items"]) + 1)]
        if not any(k in cols for k in keys):
            continue
        lo, hi = spec["scale"]
        vals: list[float | None] = []
        for k in keys:
            v = _value(row[cols[k]], lo, hi) if k in cols else None
            if isinstance(v, float) and row[cols[k]].strip().replace(".", "", 1).isdigit():
                v += shifts.get(inst, 0)
            if isinstance(v, str):
                problems.append(f"{spec['name']} item {keys.index(k) + 1}: could not read the answer {v!r}")
                v = None
            elif v is not None and not lo <= v <= hi:
                problems.append(f"{spec['name']} item {keys.index(k) + 1}: {v:g} is outside the scale {lo} to {hi}")
                v = None
            vals.append(v)
        items[spec["name"]] = vals
        part = {"instrument": spec["name"], "scale": f"{lo} to {hi}"}
        for trait, keyed in spec["scores"].items():
            got = [(hi + lo - vals[n - 1]) if rev else vals[n - 1] for n, rev in keyed if vals[n - 1] is not None]
            missing = len(keyed) - len(got)
            if missing and missing * 2 >= len(keyed):
                problems.append(f"{spec['name']} {trait.replace('_', ' ')}: {missing} of {len(keyed)} items unanswered, not scored")
                part[trait] = None
                continue
            if missing:
                problems.append(f"{spec['name']} {trait.replace('_', ' ')}: scored from {len(got)} of {len(keyed)} items")
            part[trait] = traits[trait] = _mean(got)
        if spec["part"] in base:
            problems.append(f"Both {base[spec['part']]['instrument']} and {spec['name']} were answered; {spec['name']} is used")
        base[spec["part"]] = part
    for part, inst in (("personality", "TIPI or BFI-10"), ("emotion_regulation", "ERQ"), ("immersion", "IRI Fantasy subscale")):
        if part not in base:
            problems.append(f"No {inst} answers found")
    life = {k: row[cols[k]].strip() for k in OPEN if k in cols}
    if life:
        base["life_context"] = life
    avoid = life.get("rather_not_reflect_on", "")
    base["avoid_topics"] = [] if not avoid or NONE_ANSWER.match(norm(avoid)) else [
        t.strip(" .") for t in re.split(r"[;\n,]", avoid) if t.strip(" .")]
    for k in OPEN:
        if k not in cols:
            problems.append(f"No answer column found for the open question {k.replace('_', ' ')}")
    base["items"] = items
    return base, traits, problems


def read(paths: Path | list[Path], columns: dict[str, str] | None = None) -> dict:
    """Everything the export holds, by participant, with the problems found. Given both of Qualtrics' exports (choice
    text and numbers), the choice text is read and its scores are checked against the numbers."""
    paths = [paths] if isinstance(paths, Path) else list(paths)
    reads = [_read_one(p, columns) for p in paths]
    if len(reads) == 1:
        return reads[0]
    reads.sort(key=lambda r: -r["text_share"])
    out, others = reads[0], reads[1:]
    out["files"] = [r["file"] for r in reads]
    out["file"] = " + ".join(out["files"])
    for o in others:
        theirs = {p["pid"].lower(): p for p in o["participants"]}
        for p in out["participants"]:
            q = theirs.get(p["pid"].lower())
            if not q:
                p["problems"].append(f"Not in {o['file']}")
                continue
            for k, v in p["traits"].items():
                w = q["traits"].get(k)
                if v is not None and w is not None and abs(v - w) > 0.01:
                    p["problems"].append(f"{k.replace('_', ' ').capitalize()}: {v:g} from the choice text but {w:g} from {o['file']}; the choice text is used")
            mine, theirs_state = p["baseline"].get("state", {}), q["baseline"].get("state", {})
            for k in ("sleep_hours", "mood"):  # numbers the choice text left out
                if k not in mine and k in theirs_state:
                    mine[k] = theirs_state[k]
            if mine:
                p["baseline"]["state"] = mine
            p["problems"] = [x for x in p["problems"] if not x.startswith("Answers coded as numbers")]
        out["problems"] += [f"{o['file']}: {x}" for x in o["problems"] if "were coded" not in x]
    return out


def _read_one(path: Path, columns: dict[str, str] | None = None) -> dict:
    ids, texts, rows, tz = read_export(path)
    cols, problems = find_columns(ids, texts, columns)
    meta = {norm(i).replace(" ", ""): j for j, i in enumerate(ids)}
    used = set(cols.values())
    out = {"file": path.name, "responses": len(rows), "participants": [], "skipped": [], "problems": problems, "time_zone": tz,
           "text_share": round(_text_share(rows, cols), 2),
           "columns": {k: ids[j] for k, j in sorted(cols.items())},
           "ignored_columns": [ids[j] for j in range(len(ids)) if j not in used and norm(ids[j]).replace(" ", "") not in
                               {"startdate", "enddate", "status", "ipaddress", "progress", "durationinseconds", "finished",
                                "recordeddate", "responseid", "recipientlastname", "recipientfirstname", "recipientemail",
                                "externalreference", "locationlatitude", "locationlongitude", "distributionchannel", "userlanguage",
                                "lastseenflowelementid", "lastseenquestionids"}]}
    if "pid" not in cols:
        problems.append("No participant ID column found (name it pid, or give a column map)")
        return out
    shifts = {}
    for inst, spec in INSTRUMENTS.items():
        lo, hi = spec["scale"]
        nums = [float(r[j]) for k, j in cols.items() if k.startswith(f"{inst}_") for r in rows
                if re.fullmatch(r"\d+(\.\d+)?", r[j].strip())]
        shifts[inst] = _coding_shift(nums, lo, hi)
        if shifts[inst]:
            problems.append(f"{spec['name']} answers were coded {lo - shifts[inst]} to {hi - shifts[inst]}; read as {lo} to {hi}")
    get = lambda r, k: r[meta[k]].strip() if k in meta else ""  # noqa: E731
    by_pid: dict[str, list[tuple[str, str, list[str]]]] = {}
    for r in rows:
        pid = r[cols["pid"]].strip()
        rid = get(r, "responseid") or "?"
        if get(r, "status").lower() in ("1", "survey preview"):
            out["skipped"].append(f"{rid}: a survey preview")
            continue
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", pid):
            out["skipped"].append(f"{rid}: no usable participant ID ({pid!r})")
            continue
        by_pid.setdefault(pid, []).append((get(r, "recordeddate") or get(r, "enddate"), rid, r))
    latest = {}
    for pid, rs in by_pid.items():
        rs.sort(key=lambda x: x[0])  # Qualtrics dates sort as text (YYYY-MM-DD HH:MM:SS)
        out["skipped"] += [f"{rid}: an older response of {pid}" for _, rid, _ in rs[:-1]]
        latest[pid] = rs[-1]
    known = {p.stem.lower(): p.stem for p in profiles_dir().glob("*.json")}
    for pid, (when, rid, r) in sorted(latest.items()):
        base, traits, probs = score(r, cols, shifts)
        st, sp = state(r, cols)
        if st:
            base["state"] = st
        probs += sp
        if get(r, "finished").lower() in ("0", "false"):
            probs.insert(0, f"The response is unfinished ({get(r, 'progress') or '?'}% done)")
        name = known.get(pid.lower(), pid)
        if name != pid:
            probs.insert(0, f"Written to the existing profile {name} (the survey says {pid})")
        base["source"] = {"file": path.name, "response_id": rid if rid != "?" else None, "recorded": when or None, "time_zone": tz}
        out["participants"].append({"pid": name, "existing": pid.lower() in known, "baseline": base, "traits": traits, "problems": probs})
    return out


ANSWER_KEYS = ([f"{inst}_{n}" for inst, spec in INSTRUMENTS.items() for n in range(1, len(spec["items"]) + 1)]
               + list(OPEN) + list(STATE))


def from_answers(pid: str, answers: dict) -> dict:
    """The same read as from a Qualtrics export, for one participant's answers given in the app (the questionnaire
    page): answers by key (tipi_1 ... iri_fs_7 on the published scales, the open questions, the state questions with
    their options as text, e.g. caffeine_3h "Yes"). Scored by the same code as an export."""
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", pid or ""):
        raise ValueError("no usable participant ID")
    unknown = sorted(set(answers) - set(ANSWER_KEYS))
    keys = [k for k in ANSWER_KEYS if k in answers or k in OPEN]
    row = ["" if answers.get(k) is None else str(answers[k]) for k in keys]
    cols = {k: i for i, k in enumerate(keys)}
    base, traits, probs = score(row, cols, {})
    st, sp = state(row, cols)
    if st:
        base["state"] = st
    probs += sp + ([f"Unknown answers ignored: {', '.join(unknown)}"] if unknown else [])
    known = {f.stem.lower(): f.stem for f in profiles_dir().glob("*.json")}
    name = known.get(pid.lower(), pid)
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    base["source"] = {"file": "in-app questionnaire", "response_id": None, "recorded": now, "time_zone": None}
    return {"file": "in-app questionnaire", "responses": 1, "skipped": [], "problems": [],
            "participants": [{"pid": name, "existing": pid.lower() in known, "baseline": base, "traits": traits, "problems": probs}]}


def write(result: dict) -> list[str]:
    """Each participant's baseline into their profile, keeping what else is there (the researcher's summary)."""
    profiles = profiles_dir()
    profiles.mkdir(parents=True, exist_ok=True)
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    done = []
    for p in result["participants"]:
        f = profiles / f"{p['pid']}.json"
        old = json.loads(f.read_text(encoding="utf-8")) if f.exists() else {}
        f.write_text(json.dumps({**old, "baseline": {**p["baseline"], "imported_at": now}, "traits": p["traits"], "updated_at": now},
                                indent=2, ensure_ascii=False), encoding="utf-8")
        done.append(p["pid"])
    return done


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("exports", type=Path, nargs="*", help="the .zip or .csv from Qualtrics; both exports (choice text and numbers) if you have them")
    ap.add_argument("--answers", type=Path, help="instead of an export: a JSON of one participant's answers from the app (with --pid)")
    ap.add_argument("--pid", help="the participant the --answers are from")
    ap.add_argument("--columns", type=Path, help="JSON column map, for items worded differently")
    ap.add_argument("--write", action="store_true", help="write the profiles (otherwise only show what was read)")
    a = ap.parse_args(argv)
    try:
        cols = json.loads(a.columns.read_text(encoding="utf-8")) if a.columns else None
        if a.answers:
            res = from_answers(a.pid or "", json.loads(a.answers.read_text(encoding="utf-8")))
        elif a.exports:
            res = read(a.exports, cols)
        else:
            raise ValueError("give a Qualtrics export, or --answers with --pid")
        if a.write:
            res["written"] = write(res)
    except (OSError, ValueError, csv.Error, zipfile.BadZipFile) as e:
        res = {"error": str(e)}
    sys.stdout.reconfigure(encoding="utf-8")
    print(json.dumps(res, indent=1, ensure_ascii=False))
    return 1 if "error" in res else 0


if __name__ == "__main__":
    sys.exit(main())
