"""Step 9: validation against the paper -> reports/validation.md, plus reports/discrepancies.md."""

from __future__ import annotations

import json

import numpy as np
import pandas as pd

from . import config as C
from .labels import ACTIVITY, PLACE

PAPER = {
    "participants": 142, "physio_participants": 88, "esm_total": 3789, "esm_mean": 26.7, "esm_range": (12, 30),
    "drm_total": 3901, "drm_mean": 27.7, "drm_range": (0, 41), "physio_h_mean": 32.8, "physio_h_total": 2883.4,
    "nonacademic_personal_share": 0.519, "prior_pairs": 1561, "prior_pair_participants": 140,
}


def hist(values: pd.Series, levels: list, width: int = 30) -> list[str]:
    counts = values.value_counts().reindex(levels, fill_value=0)
    top = max(1, counts.max())
    return [f"    {lv!s:>4} | {'#' * int(round(width * n / top)):<{width}} {n}" for lv, n in counts.items()]


def ok(cond: bool) -> str:
    return "OK" if cond else "**MISMATCH**"


def physio_hours() -> dict[str, float]:
    esm = pd.read_parquet(C.INTERIM / "esm.parquet", columns=["participant_id", "date"])
    study_days = set(zip(esm.participant_id, esm.date))
    tot = {"all": 0, "study_days_9_23": 0, "study_days_9_23_hr_and_gsr_valid": 0}
    n = 0
    for f in sorted((C.INTERIM / "physio").glob("*.parquet")):
        n += 1
        df = pd.read_parquet(f, columns=["time", "date", "hr_valid", "gsr_valid"])
        sd = np.array([(f.stem, d) in study_days for d in df.date])
        h = df.time.dt.hour
        day = ((h >= 9) & (h < 23)).to_numpy()
        tot["all"] += len(df)
        tot["study_days_9_23"] += int((sd & day).sum())
        tot["study_days_9_23_hr_and_gsr_valid"] += int((sd & day & df.hr_valid.to_numpy() & df.gsr_valid.to_numpy()).sum())
    return {"participants": n, **{k: v / 3600 for k, v in tot.items()}}


def timeline(day: dict, eps: dict[str, dict]) -> list[str]:
    lines = [f"### Participant {day['participant_id']}, {day['weekday']} {day['date']} "
             f"({day['counts']}; wristband {day['physio_hours']} h)", "", "```"]
    for eid in day["episode_ids"]:
        e = eps[eid]
        s, t = e["start"][11:16], e["end"][11:16]
        mom, rec, gap = e["emotion_momentary"], e["emotion_recalled"], e["recall_gap"]
        emo = []
        if mom:
            emo.append(f"now V{mom['valence']} A{mom['arousal']}")
        if rec:
            emo.append(f"recalled V{rec['valence']} A{rec['arousal']}")
        fl = [k for k in ("amplified_negative", "amplified_arousal", "softened") if gap and gap.get(k)]
        ph = e["physio"] or {}
        hr = f"HR {ph['hr_mean']:.0f}" if ph.get("hr_mean") is not None else "HR -"
        lines.append(f"{s}-{t}  {e['source']:<13} {e['title']:<34} {' / '.join(emo):<30} {hr:<7} {' '.join(fl)}")
    return lines + ["```", ""]


def run() -> None:
    esm = pd.read_parquet(C.INTERIM / "esm.parquet")
    drm = pd.read_parquet(C.INTERIM / "drm.parquet")
    pairs = pd.read_parquet(C.INTERIM / "pairs.parquet")
    eps = [json.loads(line) for line in (C.PROCESSED / "episodes.jsonl").open(encoding="utf-8")]
    days = [json.loads(line) for line in (C.PROCESSED / "days.jsonl").open(encoding="utf-8")]
    ph = physio_hours()
    all_pids = set(esm.participant_id) | set(drm.participant_id)
    esm_pp = esm.groupby("participant_id").size()
    drm_pp = drm.groupby("participant_id").size().reindex(sorted(all_pids), fill_value=0)
    best = pairs[pairs.is_best]
    strict = pairs[pairs.answer_inside_event]
    act_share = (esm.activity_type == ACTIVITY[4]).mean()
    top_places = esm.place.value_counts()

    L = ["# Validation report", "", "All numbers recomputed from dapper/interim and dapper/processed by `memory-palace/dapper/validate.py`.", "",
         "## Counts vs the paper", "", "| check | paper | data | |", "|---|---|---|---|",
         f"| participants (psychological) | {PAPER['participants']} | {len(all_pids)} | {ok(len(all_pids) == PAPER['participants'])} |",
         f"| participants with physiology | {PAPER['physio_participants']} | {ph['participants']} | {ok(ph['participants'] == PAPER['physio_participants'])} |",
         f"| ESM events | {PAPER['esm_total']} | {len(esm)} | {ok(len(esm) == PAPER['esm_total'])} |",
         f"| ESM per participant (mean, range) | {PAPER['esm_mean']}, {PAPER['esm_range']} | {esm_pp.mean():.1f}, ({esm_pp.min()}, {esm_pp.max()}) | {ok(abs(esm_pp.mean() - PAPER['esm_mean']) < 0.1)} |",
         f"| DRM events | {PAPER['drm_total']} | {len(drm)} | {ok(len(drm) == PAPER['drm_total'])} |",
         f"| DRM per participant (mean, range) | {PAPER['drm_mean']}, {PAPER['drm_range']} | {drm_pp.mean():.1f}, ({drm_pp.min()}, {drm_pp.max()}) | {ok(abs(drm_pp.mean() - PAPER['drm_mean']) < 0.1)} |",
         f"| physiology hours, total | {PAPER['physio_h_total']} | {ph['all']:.1f} (all 1 Hz rows) | {ok(abs(ph['all'] - PAPER['physio_h_total']) < 50)} |",
         f"| physiology hours, per participant | {PAPER['physio_h_mean']} | {ph['all'] / max(1, ph['participants']):.1f} | {ok(abs(ph['all'] / max(1, ph['participants']) - PAPER['physio_h_mean']) < 2)} |",
         f"| non-academic personal share (ESM) | {PAPER['nonacademic_personal_share']:.1%} | {act_share:.1%} | {ok(abs(act_share - PAPER['nonacademic_personal_share']) < 0.01)} |",
         f"| matched ESM-DRM pairs (spec rule: window overlap) | ~{PAPER['prior_pairs']} / {PAPER['prior_pair_participants']} | {len(pairs)} / {pairs.participant_id.nunique()} | see below |",
         f"| matched pairs (strict: ESM answer time inside event) | ~{PAPER['prior_pairs']} / {PAPER['prior_pair_participants']} | {len(strict)} / {strict.participant_id.nunique()} | {ok(abs(len(strict) - PAPER['prior_pairs']) < 50)} |",
         "", "### Physiology hours under other definitions", "",
         f"- every 1 Hz row: {ph['all']:.1f} h",
         f"- study days only, 09:00-23:00: {ph['study_days_9_23']:.1f} h",
         f"- study days, 09:00-23:00, HR and GSR both valid: {ph['study_days_9_23_hr_and_gsr_valid']:.1f} h",
         "None reproduces 2,883.4 h; see discrepancies.md.", "",
         "## Matching", "",
         "Rule (spec): an ESM window [answer time - 30 min, answer time] matches a DRM event when they overlap by > 0 s "
         "(a zero-length DRM event matches a window containing it). Every pair is kept (interim/pairs.parquet); "
         "each DRM event's best pair (largest overlap) supplies emotion_momentary, context and recall_gap.",
         f"- pairs: {len(pairs)} from {pairs.participant_id.nunique()} participants; DRM events with a match: "
         f"{pairs.event_id.nunique()} of {len(drm)}; ESM reports used: {pairs.esm_id.nunique()} of {len(esm)}",
         f"- strict subset (`answer_inside_event`): {len(strict)} pairs from {strict.participant_id.nunique()} participants "
         "(close to prior work's ~1,561 / 140, which suggests that work used this stricter rule)", "",
         "## Distributions", "", "Valence, ESM (in the moment):", *hist(esm.valence, [1, 2, 3, 4, 5]),
         "", "Valence, DRM (recalled):", *hist(drm.valence, [1, 2, 3, 4, 5]),
         "", "Arousal, ESM:", *hist(esm.arousal, [1, 2, 3, 4, 5]), "", "Arousal, DRM:", *hist(drm.arousal, [1, 2, 3, 4, 5]), "",
         "Most common places (ESM; paper: dormitory, classroom, department building):", "",
         *[f"- {p}: {n} ({n / len(esm):.1%})" for p, n in top_places.head(5).items()], "",
         "Activity type (ESM):", "", *[f"- {a}: {n} ({n / len(esm):.1%})" for a, n in esm.activity_type.value_counts().items()], "",
         "## Recall gap (DRM - ESM, best pair per DRM event)", "",
         f"- n = {len(best)}",
         *[f"- {f} delta: mean {best[f + '_delta'].mean():+.2f}, sd {best[f + '_delta'].std():.2f}, "
           f"share > 0 {(best[f + '_delta'] > 0).mean():.1%}, share < 0 {(best[f + '_delta'] < 0).mean():.1%}"
           for f in ("valence", "arousal", "pa", "na")],
         f"- amplified_negative: {best.amplified_negative.mean():.1%}; amplified_arousal: {best.amplified_arousal.mean():.1%}; "
         f"softened: {best.softened.mean():.1%}; dampened_arousal: {best.dampened_arousal.mean():.1%}",
         "", "Valence delta histogram:", *hist(best.valence_delta.astype(int), [-4, -3, -2, -1, 0, 1, 2, 3, 4]), "",
         "## Episodes", "",
         f"- {len(eps)} episodes over {len(days)} participant-days: "
         + ", ".join(f"{k} {v}" for k, v in pd.Series([e['source'] for e in eps]).value_counts().items()),
         f"- episodes with physiology features (HR coverage >= {C.COVERAGE_MIN:.0%}): "
         f"{sum(1 for e in eps if e['physio'] and e['physio'].get('hr_mean') is not None)}",
         f"- early-morning DRM events (start < 06:00): {int(drm.early_morning.sum())}; zero-length: {int(drm.zero_length.sum())}; "
         f"crossed midnight: {int(drm.crossed_midnight.sum())}",
         f"- DRM records outside 6-9 events: {int((~drm.groupby('drm_record_id').record_size_ok.first()).sum())}", "",
         "## Example days", ""]
    by_id = {e["episode_id"]: e for e in eps}
    full = [d for d in days if d["has_physio"] and all(d["counts"].values())]
    rng = np.random.default_rng(7)
    for i in sorted(rng.choice(len(full), size=min(3, len(full)), replace=False)):
        L += timeline(full[i], by_id)
    L.append("Columns: time span, source, title (synthetic), momentary / recalled valence (V) and arousal (A), "
             "mean HR in the window, recall-gap flags.")
    (C.REPORTS / "validation.md").write_text("\n".join(L), encoding="utf-8")
    write_discrepancies(esm, drm, ph)


def write_discrepancies(esm: pd.DataFrame, drm: pd.DataFrame, ph: dict) -> None:
    drm_pids = set(drm.participant_id)
    missing_drm = sorted(set(esm.participant_id) - drm_pids)
    seven = esm.groupby(["participant_id", "date"]).size()
    D = ["# Discrepancies: data vs DAPPER_PIPELINE.md / paper / READMEs", "",
         "Each item: what was expected, what the data shows, and what the pipeline does about it.", "",
         "1. **DRM row count.** Paper: 3,901 DRM events. File: "
         f"{len(drm)} rows from {len(drm_pids)} participants. Kept as is.",
         f"2. **Participant 2025 has no DRM rows.** Psychol_Rec/README says a NaN record was added for 2025; the file has none. "
         f"Participants with ESM but no DRM: {missing_drm}. Their ESM reports become `esm_only` episodes.",
         "3. **Physiology participants: 87, not 88.** The three zips contain 88 folders (28 + 30 + 30), but participant 3029 "
         "has only raw _ACC/_GSR/_PPG files and no preprocessed 1 Hz file. Rebuilding 1 Hz data from raw was tried on "
         "participant 3001 (who has both): no simple rule (per-second mean, first, last or median GSR; RMS or mean "
         "acceleration magnitude) reproduces the release's 1 Hz values exactly (best: median |diff| 0.016 uS for GSR, "
         "0.06 m/s^2 for motion), and HR needs the manufacturer's PPG algorithm. 3029 is therefore treated as having no physiology.",
         f"4. **Physiology hours.** Paper: ~32.8 h per participant, 2,883.4 h total. The 1 Hz files hold {ph['all']:.1f} h "
         f"({ph['all'] / max(1, ph['participants']):.1f} h per participant): recordings run overnight and start the day before "
         f"the study week. Restricting to study days 09:00-23:00 gives {ph['study_days_9_23']:.1f} h, and additionally to valid "
         f"HR and GSR gives {ph['study_days_9_23_hr_and_gsr_valid']:.1f} h. The paper's definition could not be reproduced; "
         "all rows are kept, with validity flags.",
         "5. **GSR floor value.** Spec: 0.00624 uS. Files: 0.0061038881767686 uS (the next-smallest value is ~0.00627). "
         f"config.GSR_FLOOR uses the value in the files. Around a quarter of 1 Hz GSR samples sit at the floor.",
         "6. **Motion column includes gravity.** The motion intensity is RMS acceleration including gravity (~9.8 m/s^2 at rest), "
         "not dynamic acceleration. Exertion uses |motion - 9.81| (motion_dyn) with threshold "
         f"{C.EXERTION_MOTION_DYN} m/s^2.",
         "7. **Matched pairs.** Spec rule (window overlap > 0) gives more pairs than prior work's ~1,561; the stricter rule "
         "\"ESM answer time inside the DRM event\" reproduces it (see validation.md). The spec rule is used; the strict "
         "subset is marked `answer_inside_event` in pairs.parquet.",
         "8. **Early-morning events.** Paper: 83 events (~2%) in 00:00-06:00. Data: "
         f"{int(drm.early_morning.sum())} DRM events start before 06:00 (more may merely overlap that window). All submissions "
         "were made 23:00-23:59, so no event needed reassigning to the previous night; early-morning events refer to the "
         "small hours of the same date and are flagged `early_morning`.",
         "9. **No midnight crossings; '24:00' and zero-length events.** No DRM event has end < start. One event ends at "
         f"'24:00' (parsed as next midnight). {int(drm.zero_length.sum())} events have start == end (kept, flagged `zero_length`).",
         f"10. **Seven ESM reports in a day.** README: two participants did this. Data: {int((seven == 7).sum())} participant-days.",
         "11. **Formatting.** XLSX headers and string cells carry leading/trailing spaces; people are pipe-delimited codes "
         "('1|3'); DRM times are 'H:MM|HH:MM' in one cell; 1 Hz times omit zero padding and write midnight as the bare date; "
         "raw files mix '2019-12-08 08:56:24' and '08-Dec-2019 08:56:25' formats. All handled in the loaders.",
         "12. **Chinese text.** Only trait.xls (not used) has a Chinese value: the unit 秒 (seconds) in "
         "'Completion time cost'. No translation was needed for ESM/DRM/physiology.",
         ]
    (C.REPORTS / "discrepancies.md").write_text("\n".join(D) + "\n", encoding="utf-8")
