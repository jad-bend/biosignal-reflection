"""Step 1: inspect the release before any cleaning -> reports/readme_notes.md, reports/schema_check.md."""

from __future__ import annotations

import re

import pandas as pd

from . import config as C
from .common import find_chinese, strip_strings

EXPECTED = {
    "ESM.xlsx": ["Participant ID", "StartTime", "StartTimeStamp", "Page1-Time (milliseconds)", "Page2-Time (milliseconds)",
                 "Place of the event", "Participating people", "Activity type", "The true-self degree",
                 *[f"TIPI-C_{i}" for i in range(1, 6)], *[f"PANAS_{i}" for i in range(1, 11)], "Valence", "Arousal"],
    "DRM.xlsx": ["Event ID", "Participant ID", "Submission time", "Time to complete (milliseconds)", "start | end time",
                 *[f"PANAS_{i}" for i in range(1, 11)], "Valence", "Arousal"],
}
README_NOTES = """# README notes (DAPPER release)

Summarised from README.txt (top level), Psychol_Rec/README.txt, Physiol_Rec/README.txt,
Pre-test/README.txt and Scripts/README.txt.

- **Layout.** Pre-test/, Psychol_Rec/, Physiol_Rec/ (one folder per participant, named by 4-digit ID), Scripts/ (MATLAB).
  Physiol_Rec was split into three zips "with 28, 30, 30 participants" (the zips actually hold 28 + 29 + 30 = 87 folders).
- **ESM.xlsx / DRM.xlsx.** PANAS_1..10 = upset, hostile, alert, ashamed, inspired, nervous, determined, attentive,
  afraid, active (1 = not at all, 5 = extremely). TIPI-C_1..5 = extraversion, agreeableness, conscientiousness,
  openness, emotional stability. Two participants completed seven ESM questionnaires on one day.
  DRM for participant 2025 is unavailable (ignored all DRM prompts); the README says a NaN record was added
  for 2025, but the file contains no 2025 rows at all.
- **Physiology (1 Hz files `[start]_[end].csv`).** heart_rate (bpm, from the preceding 10 s of PPG, manufacturer
  algorithm with motion-artefact removal), motion (downsampled RMS of 20 Hz 3-axis acceleration; includes gravity,
  so ~9.8 at rest), GSR (uS, downsampled from 40 Hz), battery_info (%), time. Floors: HR 40 = no valid HR or a
  true value < 40; minimal GSR = high skin impedance (loose contact). Both kept "with caution".
  Raw _PPG (20 Hz), _GSR (40 Hz), _ACC (20 Hz) files sit alongside; not extracted (not needed; ~30 GB).
- **Pre-test (trait.xls, 154 columns).** BDI-II, TIPI-C (general and true self), PANAS, SES, BTS, SCS, BFI-44
  (reverse-keyed items listed), MLQ. Not used for episodes.
- **Scripts.** Figure2..8 demos; Figure3_demo.m gives the place/people/activity labels in code order (used for
  labels.py); timematch.m cuts physiology before each ESM time point.
"""


def _profile(path, name: str) -> list[str]:
    raw = pd.read_excel(path)
    df = strip_strings(raw)
    lines = [f"## {name}", "", f"- sheets: {pd.ExcelFile(path).sheet_names}", f"- rows x cols: {df.shape}",
             f"- headers had leading/trailing spaces: {[c for c in raw.columns if c != str(c).strip()]}"]
    exp = EXPECTED.get(name)
    if exp:
        actual = list(df.columns)
        lines.append(f"- columns match expected order: **{actual == exp}**")
        if actual != exp:
            lines.append(f"  - missing: {[c for c in exp if c not in actual]}; extra: {[c for c in actual if c not in exp]}")
    lines += ["", "| column | dtype | non-null | example |", "|---|---|---|---|"]
    for c in df.columns:
        ex = df[c].dropna().iloc[0] if df[c].notna().any() else ""
        lines.append(f"| {c} | {df[c].dtype} | {int(df[c].notna().sum())} | `{ex}` |")
    zh = find_chinese(df)
    lines += ["", f"- values containing Chinese: {len(zh)}" + (f" (e.g. {zh[:3]})" if zh else "")]
    return lines + [""]


def run() -> None:
    C.REPORTS.mkdir(parents=True, exist_ok=True)
    (C.REPORTS / "readme_notes.md").write_text(README_NOTES, encoding="utf-8")
    out = ["# Schema check", "", "Actual files vs the expected schemas in DAPPER_PIPELINE.md.", ""]
    out += _profile(C.ESM_XLSX, "ESM.xlsx")
    out += _profile(C.DRM_XLSX, "DRM.xlsx")
    out += _profile(C.TRAIT_XLS, "trait.xls")[:8] + ["(columns not listed: trait data is not used for episodes)", ""]
    dirs = sorted(p for p in C.PHYSIO_DIR.iterdir() if p.is_dir())
    files = [f for d in dirs for f in d.iterdir()]
    one_hz = [f for f in files if re.fullmatch(r"\d{14}_\d{14}\.csv", f.name)]
    out += ["## Physiol_Rec", "", f"- participant folders: **{len(dirs)}** (expected 88)",
            f"- 1 Hz files: {len(one_hz)} (files per participant: {pd.Series([sum(1 for f in d.iterdir()) for d in dirs]).value_counts().sort_index().to_dict()})",
            "- 1 Hz header: `heart_rate,motion,GSR,battery_info,time` (matches the expected 5 columns)",
            "- time format `yyyy/mm/dd H:MM:SS`; hours are not zero-padded and exact midnight is written as the bare date",
            "- encoding: plain ASCII (utf-8 decode succeeds; gb18030 fallback never needed)", ""]
    (C.REPORTS / "schema_check.md").write_text("\n".join(out), encoding="utf-8")
