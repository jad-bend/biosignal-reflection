# Watch export format

The study watch app (`memory-palace/watch-app/`) writes one CSV per sensor per hour on the watch.
`tools/pull_watch.py` copies a day's files into `data/pilot/raw/<pid>/<date>/watch/` (or they are uploaded on
the researcher page), and `tools/process_pilot_day.py` reads them (`pilot/watch.py`).

- Files are UTF-8 CSV with a header row, optionally gzipped (`.csv.gz`).
- A sensor can be split over several files sharing its prefix, e.g. `hr_2026-12-08_09.csv` and `hr_2026-12-08_10.csv`.
- Column `t` is **unix time in milliseconds**, the watch's wall clock. Rows need not be sorted.

| File prefix | Columns | Rate | Used for |
|---|---|---|---|
| `hr` | `t,bpm[,status]` | ~1/s | Heart rate lane. Rows with bpm ≤ 25 or ≥ 230, or status < 0 (-1 = no skin contact), are dropped. `status` is Android's accuracy, 0–3. |
| `accel` | `t,x,y,z` | 25/s | Movement lane: the spread of acceleration magnitude within each second, m/s². |
| `offbody` | `t,on_wrist` | on change | 1 worn, 0 not worn. Everything recorded while not worn is dropped. |
| `ppg` | `t,ppg,ppg_b,ppg_c,aux_a,aux_b,flag` | 25/s | Kept for later analysis; not used by the app (see below). |
| `steps` | `t,steps_since_boot` | on change | Kept; not used by the app. |
| `eda` | `t,us[,status]` | | Skin conductance lane. **Not available on the Galaxy Watch6** (below). |
| `skin_temp` | `t,celsius` | | Skin temperature. Not readable by an ordinary app on the Galaxy Watch6 (below). |

Example `hr_2026-12-08_09.csv`:

```
t,bpm,status
1796698976262,105.0,3
1796698977267,0.0,-1
```

Each second keeps one value: the median for heart rate, the mean otherwise. The app then bins
these into 30 s bins, as for DAPPER.

## What the Galaxy Watch6 provides (tested 2026-12-07)

Tested on a Galaxy Watch6 40 mm (SM-R935U), Wear OS 5 / Android 16. An ordinary app (no Samsung
partnership) can read:

| Stream | Android sensor | Notes |
|---|---|---|
| Heart rate | `android.sensor.heart_rate` | 1/s, from Samsung's own algorithm. Needs `health.READ_HEART_RATE` on Android 16. |
| Raw PPG | `com.samsung.sensor.hr_raw` | 25/s, 16 values per event (below). Same permission as heart rate. |
| Accelerometer, gyroscope, magnetometer, pressure, light | standard | Up to 100/s for motion sensors. The logger keeps the accelerometer only. |
| On wrist, steps | standard | |

Not readable this way: skin temperature, ECG, BIA and Samsung's own PPG channels. These are behind
Samsung's permission. Samsung's **Health Sensor SDK** gives them (and beat-to-beat intervals, for heart
rate variability), but needs Samsung's approval or the watch's Health Platform developer mode. The
Watch6 has **no EDA sensor**: it does not appear in the watch's sensor list. Samsung offers EDA in
that SDK on newer models only; we have not tested one.

### The raw PPG (`hr_raw`)

The 16 values are integers stored in the float slots: read each float's bits as a 32-bit integer
(`Float.floatToRawIntBits`; in numpy `values.astype(np.float32).view(np.int32)`). They are 22-bit
optical readings centred on 2,097,152 (2^21). The logger writes the integers. Which slot is what was
worked out from recordings on the wrist:

| Column | Slot | What it looks like |
|---|---|---|
| `ppg` | 5 (7 is identical) | The clearest pulse: about 0.3 % of the level. At rest its rhythm matched the watch's heart rate (101 vs 104 bpm). |
| `ppg_b`, `ppg_c` | 1, 4 | A weaker pulse, about 0.03 % of the level, with more slow drift |
| `aux_a`, `aux_b` | 6, 8 | Nearly flat; probably ambient light or a dark reading |
| `flag` | 0 | 1 or 2 |

Slots 2, 3 and 9–15 were constant. Samsung does not document this sensor, so check the mapping
again on another model or after a firmware update.

**Heart rate variability: plausible while still, not yet validated.**
- **First test (moving about, simple peak picking):** RMSSD came out at 50–65 ms at 105–110 bpm, too high for
  that heart rate.
- **Second test (2.3 minutes sitting still, 2026-12-08):**
  - Method: band-pass 0.6–4 Hz, then time each beat at its steepest upstroke, refined with a spline.
  - Result: 87.6 bpm (watch: 88) and RMSSD 29 ms, which is plausible.
  - Noise check: the same beats timed separately in `ppg`, `ppg_b` and `ppg_c` gave interval series that
    correlate 0.97–0.98. They differ by about 8 ms (sd), so each channel adds about 6 ms of timing noise per interval.
  - Caveat: all channels share the same skin site and sampling instants, so this check cannot see errors common to
    all of them.
- **What it measures:** pulse-rate variability, which tracks HRV at rest. Use windows of a minute or more, while
  the arm is still.
- **Before relying on it:** validate against a chest strap or ECG. Samsung's Health Sensor SDK also offers
  beat-to-beat intervals.

While the arm moves, the PPG mostly shows the movement.
