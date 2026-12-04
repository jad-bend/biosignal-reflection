"""Step 8: synthetic one-line descriptions + short titles, from structured fields only.

Deterministic templates (no language model), so the text is reproducible and cannot leak the
emotion ratings: it uses only time of day, duration, place, activity type and who was present.
Never names people, topics or dialogue.
"""

from __future__ import annotations

import pandas as pd

from .labels import ACTIVITY_SHORT, PEOPLE_DISPLAY, PLACE_SHORT

METHOD = "template"
VERSION = "1"

ACTIVITY_PHRASE = {
    "major-related academic": "coursework",
    "personal-interest academic": "self-directed study",
    "non-academic group": "time with others",
    "non-academic personal": "personal time",
}
PLACE_PHRASE = {
    "classroom": "in a classroom", "library": "in the library", "student dormitory": "in the dorm",
    "playground": "on the sports field", "gymnasium": "at the gym", "canteen": "at the canteen",
    "department building": "in the department building", "other on-campus": "elsewhere on campus",
    "home": "at home", "internship (off-campus)": "at an internship", "other off-campus": "off campus",
}


def time_of_day(t: pd.Timestamp) -> str:
    h = t.hour
    if h < 6:
        return "Early-morning"
    if h < 12:
        return "Morning"
    if h < 14:
        return "Midday"
    if h < 18:
        return "Afternoon"
    if h < 21:
        return "Evening"
    return "Late-evening"


def company(people: list[str] | None) -> str:
    others = [PEOPLE_DISPLAY[p][1] for p in (people or []) if p != "self" and p in PEOPLE_DISPLAY]
    if not people:
        return ""
    if not others:
        return "alone"
    if len(others) == 1:
        return f"with {others[0]}"
    return "with " + ", ".join(others[:-1]) + f" and {others[-1]}"


def describe(start: pd.Timestamp, end: pd.Timestamp, place: str | None, people: list[str] | None,
             activity: str | None) -> str:
    tod = time_of_day(start)
    if activity is None and place is None:
        mins = int(round((end - start).total_seconds() / 60))
        length = f"{mins}-minute " if mins > 0 else ""
        return f"{tod} {length}event recalled that night; its setting was not recorded."
    parts = [tod, ACTIVITY_PHRASE.get(activity or "", "activity"), PLACE_PHRASE.get(place or "", "")]
    who = company(people)
    if who:
        parts.append(who)
    return " ".join(p for p in parts if p).strip() + "."


def title(place: str | None, activity: str | None, source: str) -> str:
    if activity is None and place is None:
        return "Recalled event"
    return f"{ACTIVITY_SHORT.get(activity or '', 'Activity')} · {PLACE_SHORT.get(place or '', 'Unknown place')}"


META = {
    "method": METHOD,
    "version": VERSION,
    "model": None,
    "prompt": None,
    "inputs": ["start time (time of day)", "duration (unmatched recalled events only)", "place", "people", "activity_type"],
    "excluded": ["valence", "arousal", "PANAS items", "PA/NA", "physiology"],
    "templates": {
        "with_context": "<Time-of-day> <activity phrase> <place phrase> [alone | with <people>].",
        "without_context": "<Time-of-day> [<N>-minute ]event recalled that night; its setting was not recorded.",
    },
    "activity_phrases": ACTIVITY_PHRASE,
    "place_phrases": PLACE_PHRASE,
    "note": "DAPPER's real DRM event descriptions were withheld by the authors; these stubs are synthetic.",
}
