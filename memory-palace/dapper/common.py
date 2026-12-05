"""Shared helpers: affect scores, string cleaning, Chinese-value logging."""

from __future__ import annotations

import re

import pandas as pd

from .labels import NA_ITEMS, PA_ITEMS, PANAS_COLS

CJK = re.compile(r"[㐀-鿿]")


def strip_strings(df: pd.DataFrame) -> pd.DataFrame:
    """The XLSX headers and string cells carry stray spaces (' StartTime ', ' 1|3 ')."""
    df = df.rename(columns=lambda c: str(c).strip())
    for c in df.columns:
        if df[c].dtype == object or str(df[c].dtype).startswith("str"):
            df[c] = df[c].astype("string").str.strip()
    return df


def find_chinese(df: pd.DataFrame) -> list[tuple[str, str]]:
    """(column, value) pairs containing CJK characters, for the translation log."""
    hits = []
    for c in df.columns:
        if CJK.search(str(c)):
            hits.append((str(c), "<header>"))
        if df[c].dtype == object or str(df[c].dtype).startswith("str"):
            for v in df[c].dropna().astype(str).unique():
                if CJK.search(v):
                    hits.append((str(c), v))
    return hits


def add_affect(df: pd.DataFrame) -> pd.DataFrame:
    """Rename PANAS_1..10 to item names; PA/NA are item means (Watson et al. short form)."""
    df = df.rename(columns={**PANAS_COLS, "Valence": "valence", "Arousal": "arousal"})
    df["pa"] = df[PA_ITEMS].mean(axis=1)
    df["na"] = df[NA_ITEMS].mean(axis=1)
    return df


def batch_of(pid: int | str) -> int:
    return int(str(pid)[0])
