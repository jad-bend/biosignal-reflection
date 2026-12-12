"""The running user model: what the agent has learnt about one participant, updated between films.

Two parts, kept apart on purpose:
  measured  computed in code from every finished reflection's FIRST recall (before any data or conversation, so both
            conditions count the same): how their sketch tends to differ from the body record, and how much detail
            they give. Deterministic, recomputed from all sessions at each update.
  written   the agent's own notes (single.update_model): how they remember, what helps, what to avoid, how they talk,
            what to check next, each with its evidence. Revised at each update from the reflections it hasn't seen.

Read by the plan task (get_profile) and by every reply (the task text), as hunches that may not hold for this moment.
"""

from __future__ import annotations

import fcntl
import json
import tempfile
from contextlib import contextmanager
from pathlib import Path
from statistics import mean

from pilot import config as C

from .data import Day, load_profile, profile_path

HISTORY = 20  # earlier versions kept on the profile, for the research log


def sessions_dir() -> Path:
    return C.DATA / "sessions"


def finished_sessions(pid: str) -> list[dict]:
    """Their reflections that reached the second recall (both conditions), oldest first."""
    out = []
    for f in sessions_dir().glob("*.json"):
        try:
            s = json.loads(f.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if str(s.get("pid", "")).lower() == pid.lower() and s.get("session_id") and s.get("step") in ("final", "done"):
            out.append(s)
    return sorted(out, key=lambda s: s.get("started_at") or "")


@contextmanager
def profile_lock(pid: str):
    """One update at a time per person (the end of a run and the next run's catch-up can overlap)."""
    # a local file, not next to the profile: the hosted data folder is a bucket mount, where locks are not dependable
    # (the hosted app runs as one instance, so a local lock is enough)
    p = Path(tempfile.gettempdir()) / f"film-study-user-model-{pid.lower()}.lock"
    with open(p, "w") as fh:
        fcntl.flock(fh, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(fh, fcntl.LOCK_UN)


def save_user_model(pid: str, model: dict) -> None:
    p = profile_path(pid)
    prof = load_profile(pid)
    if prof.get("user_model"):
        prof["user_model_history"] = [*prof.get("user_model_history", []), prof["user_model"]][-HISTORY:]
    prof["user_model"] = model
    p.write_text(json.dumps(prof, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")


def _avg(xs: list) -> float | None:
    xs = [x for x in xs if isinstance(x, (int, float))]
    return round(mean(xs), 2) if xs else None


def measured(sessions: list[dict]) -> dict:
    """Their first recalls across all finished reflections, in numbers and plain words."""
    acc = [s["accuracy_before"] for s in sessions if s.get("accuracy_before")]
    gap = _avg([a.get("mean_gap") for a in acc])
    dur = _avg([(a.get("intense_share") or {}).get("gap") for a in acc])
    peak = _avg([abs((a.get("peak") or {}).get("timing_error_min") or 0) for a in acc])
    end = _avg([a.get("end_gap") for a in acc])
    shape = _avg([a.get("shape_r") for a in acc])
    det = _avg([(s.get("details_before") or {}).get("total_internal") for s in sessions])
    plain = []
    if gap is not None and abs(gap) >= 0.05:
        plain.append(f"draws moments {'more intense' if gap > 0 else 'calmer'} than the body record on average ({gap:+})")
    if dur is not None and abs(dur) >= 0.05:
        plain.append(f"remembers the intense part as {'longer' if dur > 0 else 'shorter'} than the body record ({dur:+} of the moment)")
    if peak is not None:
        plain.append(f"places the peak {peak} min from the body's peak on average")
    if end is not None and abs(end) >= 0.05:
        plain.append(f"remembers the end as {'more intense' if end > 0 else 'calmer'} than recorded ({end:+})")
    if shape is not None:
        plain.append(f"sketch and body rise and fall together {'well' if shape >= 0.5 else 'somewhat' if shape >= 0.2 else 'little'} (r = {shape})")
    if det is not None:
        plain.append(f"gives about {det} specific details of their own in a first description")
    return {"moments": len(sessions), "with_body_record": len(acc), "films": sorted({s.get("date") for s in sessions if s.get("date")}),
            "first_recall": {"mean_gap": gap, "intense_share_gap": dur, "peak_timing_error_min": peak, "end_gap": end,
                             "shape_r": shape, "internal_details": det},
            "plain": plain,
            "note": "From their first recalls only (before any data or conversation), in both conditions. Small numbers: hunches."}


def _title(s: dict) -> str:
    try:
        e = Day.load(s["pid"], s["date"]).event(s.get("episode_id") or "") or {}
        return f"{(e.get('film') or {}).get('title') or s['date']}: {e.get('title', s.get('episode_id'))}".split(" · ")[0]
    except (OSError, ValueError, KeyError):
        return s.get("episode_id") or "?"


def digest(s: dict) -> dict:
    """One finished reflection, compact, for the update."""
    mode = s.get("review_mode") or "agent"
    turns = s.get("turns") or []
    out = {
        "session_id": s["session_id"], "film_date": s.get("date"), "moment": _title(s),
        "condition": "talked with the guide" if mode == "agent" else "looked back alone (no conversation)",
        "first_description": s.get("description_before") or s.get("sketch_note") or "",
        "second_description": s.get("description_after") or "",
        "sketch_vs_body_first": s.get("divergence_plain"),
        "redraw_moved_toward_record": s.get("accuracy_change"),
        "internal_details": [(s.get(k) or {}).get("total_internal") for k in ("details_before", "details_after")],
        "claims_contradicted_by_record": [((s.get(k) or {}).get("counts") or {}).get("contradicted") for k in ("claims_before", "claims_after")],
        "which_felt_more_right": s.get("trust_choice"),
        "feeling_rating_before_after": [s.get("valence_before"), s.get("valence_after")],
        "clip_plays": len(s.get("clip_plays") or []),
    }
    if mode == "agent":
        out["conversation"] = [f"{'Person' if t['role'] == 'user' else 'Guide'}: {(t.get('text') or '')[:500]}"
                               for t in turns if t.get("role") in ("user", "agent") and t.get("text")]
        out["evidence_shown"] = [c.get("type") for t in turns for c in t.get("evidence_cards") or []]
        out["said_the_guide_was_wrong"] = sum(1 for t in turns if t.get("correction"))
        out["could_not_place_the_scene"] = sum(1 for t in turns if t.get("scene_help"))
        ins = s.get("insight") or {}
        if ins.get("insight"):
            out["guide_insight_after"] = ins["insight"]
    else:
        out["look_back"] = s.get("self_review")
    return out


def view(model: dict | None) -> dict | None:
    """What the agent reads (without bookkeeping)."""
    if not model:
        return None
    keep = ("summary", "how_they_remember", "what_helps", "what_to_avoid", "how_they_talk", "check_next", "measured", "version", "updated_at")
    out = {k: model[k] for k in keep if model.get(k) not in (None, [], "")}
    if "measured" in out:
        out["measured"] = {k: out["measured"][k] for k in ("moments", "plain", "note") if k in out["measured"]}
    return out
