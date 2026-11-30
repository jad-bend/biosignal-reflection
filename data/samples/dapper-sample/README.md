# DAPPER sample

A few participants from DAPPER, copied verbatim from this repo's DAPPER pipeline
(`memory-palace/`), so the app and its tests run on real data without the full dataset.
Regenerate with `python memory-palace/tools/make_samples.py`.

**Participants:** 1001, 2026, 3002. Each has one full week (Monday to Friday) with wristband data.

- `manifest.json`, `days/<participant>/<date>.json`: the app's format (`memory-palace/docs/DATA_FORMAT.md`).
  These include episodes, in-the-moment and recalled ratings, recall flags, and 30 s heart rate, skin
  conductance and movement.
- `processed/`: the pipeline's agent-facing files (`episodes.jsonl`, `days.jsonl`,
  `description_meta.json`), filtered to these participants. The 1 Hz physiology files they refer
  to are not included, so `physio.series_path` is dropped.

Labels are English translations of the dataset's codes. Event descriptions are template sentences
built from place, people, activity and time; the original texts were withheld by the authors.

**Source:** Shui X. et al. *A dataset of daily ambulatory psychological and physiological recording
for emotion research.* Scientific Data 8, 161 (2021). doi:10.1038/s41597-021-00945-4. Data:
Synapse syn22418021 (doi:10.7303/syn22418021), open access. Participants consented to data
sharing, and the data are de-identified. Please cite the paper, and don't attempt to re-identify
anyone.
