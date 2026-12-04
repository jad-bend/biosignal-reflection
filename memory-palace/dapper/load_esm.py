"""Step 2: ESM.xlsx -> interim/esm.parquet (one row per in-the-moment report)."""

from __future__ import annotations

import pandas as pd

from . import config as C
from .common import add_affect, batch_of, strip_strings
from .labels import ACTIVITY, PEOPLE, PLACE, TIPI_COLS


def parse_people(cell: object) -> list[str]:
    """'1|3' -> ['self', 'classmate'] (multiple choice, pipe-delimited, ascending codes)."""
    if cell is None or str(cell).strip().lower() in ("", "nan", "<na>"):
        return []
    codes = [int(x) for x in str(cell).replace(" ", "").split("|") if x]
    unknown = [c for c in codes if c not in PEOPLE]
    if unknown:
        raise ValueError(f"unknown people code(s) {unknown} in {cell!r}")
    return [PEOPLE[c] for c in codes]


def load(path=C.ESM_XLSX) -> pd.DataFrame:
    raw = strip_strings(pd.read_excel(path))
    df = pd.DataFrame({
        "participant_id": raw["Participant ID"].astype(int).astype(str),
        "start_time": pd.to_datetime(raw["StartTime"], format="%Y/%m/%d %H:%M:%S"),
        "start_timestamp_ms": raw["StartTimeStamp"].astype("int64"),
        "page1_ms": raw["Page1-Time (milliseconds)"],
        "page2_ms": raw["Page2-Time (milliseconds)"],
        "place_code": raw["Place of the event"].astype(int),
        "people_codes": raw["Participating people"].astype(str),
        "activity_code": raw["Activity type"].astype(int),
        "true_self": raw["The true-self degree"],
    })
    for src, dst in TIPI_COLS.items():
        df[dst] = raw[src]
    affect = add_affect(raw[[c for c in raw.columns if c.startswith("PANAS_")] + ["Valence", "Arousal"]].copy())
    df = pd.concat([df, affect], axis=1)

    bad_place = set(df.place_code) - set(PLACE)
    bad_act = set(df.activity_code) - set(ACTIVITY)
    if bad_place or bad_act:
        raise ValueError(f"unknown codes: place {bad_place}, activity {bad_act}")
    df["place"] = df.place_code.map(PLACE)
    df["activity_type"] = df.activity_code.map(ACTIVITY)
    df["people"] = df.people_codes.map(parse_people)

    df["batch"] = df.participant_id.map(batch_of)
    df["date"] = df.start_time.dt.date.astype(str)
    df["window_start"] = df.start_time - pd.Timedelta(minutes=C.ESM_WINDOW_MIN)
    df["window_end"] = df.start_time
    df = df.sort_values(["participant_id", "start_time"]).reset_index(drop=True)
    df["esm_n"] = df.groupby(["participant_id", "date"]).cumcount() + 1
    df["esm_id"] = df.participant_id + "_" + df.date + "_esm_" + df.esm_n.map("{:02d}".format)
    return df


def run() -> pd.DataFrame:
    df = load()
    C.INTERIM.mkdir(parents=True, exist_ok=True)
    df.to_parquet(C.INTERIM / "esm.parquet", index=False)
    return df
