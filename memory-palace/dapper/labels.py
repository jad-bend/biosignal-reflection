"""Fixed, hand-checked code -> label dictionaries (no LLM translation).

Code orders verified against Scripts/Figure3_demo.m, which labels the histogram bins 1..n:
    label1 = {'classroom','library','dormitory','playground','gym','canteen','department',
              'on-campus','home','internship','off-campus'}
    label2 = {'self','teacher','classmate','families','stranger'}
    label3 = {'Majors','Interests','Group','Personal'}
and they match the paper's Table 2 order. PANAS item order from Psychol_Rec/README.txt.
"""

from __future__ import annotations

PLACE: dict[int, str] = {
    1: "classroom",
    2: "library",
    3: "student dormitory",
    4: "playground",
    5: "gymnasium",
    6: "canteen",
    7: "department building",
    8: "other on-campus",
    9: "home",
    10: "internship (off-campus)",
    11: "other off-campus",
}

PEOPLE: dict[int, str] = {
    1: "self",
    2: "teacher",
    3: "classmate",
    4: "family member",
    5: "unknown stranger",
}

ACTIVITY: dict[int, str] = {
    1: "major-related academic",
    2: "personal-interest academic",
    3: "non-academic group",
    4: "non-academic personal",
}

PANAS_ITEMS: list[str] = [
    "upset", "hostile", "alert", "ashamed", "inspired", "nervous", "determined", "attentive", "afraid", "active",
]
PA_ITEMS = ["alert", "inspired", "determined", "attentive", "active"]
NA_ITEMS = ["upset", "hostile", "ashamed", "nervous", "afraid"]
PANAS_COLS = {f"PANAS_{i + 1}": name for i, name in enumerate(PANAS_ITEMS)}

TIPI_COLS = {
    "TIPI-C_1": "tipi_extraversion",
    "TIPI-C_2": "tipi_agreeableness",
    "TIPI-C_3": "tipi_conscientiousness",
    "TIPI-C_4": "tipi_openness",
    "TIPI-C_5": "tipi_emotional_stability",
}

# Chinese strings seen in the release. Only trait.xls has one ("Completion time cost" values end
# in the unit 秒 = seconds); that file is not used for episodes. Any other Chinese value is logged.
CHINESE: dict[str, str] = {"秒": "seconds"}

# --- Memory Palace presentation (episode category + short labels) ---------------------------
# Episode categories (mapped onto the reflection app's episode kinds in src/core/palace.ts).
def palace_category(place: str | None, activity: str | None) -> str:
    if activity is None:
        return "uncategorized"
    if activity == "major-related academic":
        return "work"
    if activity == "personal-interest academic":
        return "learning"
    if activity == "non-academic group":
        return "social"
    # non-academic personal: the place says more
    if place == "canteen":
        return "meal"
    if place in ("gymnasium", "playground"):
        return "exercise"
    if place in ("student dormitory", "home"):
        return "home"
    if place == "internship (off-campus)":
        return "work"
    return "leisure"


PLACE_SHORT = {
    "classroom": "Classroom", "library": "Library", "student dormitory": "Dorm", "playground": "Playground",
    "gymnasium": "Gym", "canteen": "Canteen", "department building": "Department", "other on-campus": "On campus",
    "home": "Home", "internship (off-campus)": "Internship", "other off-campus": "Off campus",
}
ACTIVITY_SHORT = {
    "major-related academic": "Coursework", "personal-interest academic": "Self-study",
    "non-academic group": "Time with others", "non-academic personal": "Personal time",
}
PEOPLE_DISPLAY = {
    "teacher": ("Teacher", "teacher"), "classmate": ("Classmates", "classmates"),
    "family member": ("Family", "family"), "unknown stranger": ("Strangers", "strangers"),
}
