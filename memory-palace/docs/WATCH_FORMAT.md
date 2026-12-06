# Watch export format (field study)

The study watch app writes one CSV per sensor. Researchers copy the files into
`data/study/raw/<pid>/watch/`, and `tools/build_study.py` reads them (`study/watch.py`).

- Files are UTF-8 CSV with a header row, optionally gzipped (`.csv.gz`).
- A sensor can be split over several files sharing its prefix, e.g. `hr_2026-12-08.csv` and `hr_2026-12-09.csv`.
- Column `t` is **unix time in milliseconds**, the watch's wall clock. Rows need not be sorted.

| File prefix | Columns | Notes |
|---|---|---|
| `hr` | `t,bpm[,status]` | Heart rate. Rows with bpm ≤ 25 or ≥ 230, or with status < 0, are dropped. |
| `eda` | `t,us[,status]` | Skin conductance in microsiemens (Samsung Health Sensor SDK, on models that have it). |
| `skin_temp` | `t,celsius` | Skin temperature (Galaxy Watch 5 and later). |
| `accel` | `t,x,y,z` | Accelerometer in m/s², any rate. Becomes "movement": the spread of acceleration magnitude within each second. |
| `offbody` | `t,on_wrist` | 1 worn, 0 not worn. Readings while the watch was off the wrist are dropped. |
| `ppg` | `t,green[,ir,red]` | Raw PPG. Kept for later heart-rate-variability analysis; not used by the app yet. |

Example `hr.csv`:

```
t,bpm,status
1765180800000,72,1
1765180801000,73,1
```

Each second keeps one value: the median for heart rate, the mean otherwise. The app then bins
these into 30 s bins, as for DAPPER.
