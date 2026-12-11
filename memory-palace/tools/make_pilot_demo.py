"""Synthetic pilot data: movie-watching days in the Memory Palace format, so the pilot flow runs end to end
before real recordings exist. Everything here is made up (films, scenes, ratings, heart rate, profiles).

    python tools/make_pilot_demo.py            # -> data/datasets/pilot-demo/

Shape (what the real pilot processing should produce, see docs/DATA_FORMAT.md "Pilot"):
- each day: two films; a film is a `level: "container"` episode, and its emotional events are `level: "event"`
  episodes with `parent` = the film's id and `film` = {title, year, source, masked};
- in-the-moment emotion labels (valence and arousal, 1-5) on each event as `emotion_momentary`;
- Galaxy Watch heart rate (`hr`, every 10 s) and movement (`motion`) while watching;
- the participant's own speech (webcam microphone) as a transcript with speaker "You", when they said something;
- the manifest's `reflect` settings: film events are short, so they may be 4-30 min and the body curve is
  smoothed over 3 min;
- `profiles/<pid>.json`: what the researchers entered about each participant (here: invented examples).
"""

from __future__ import annotations

import json
import math
import random
import shutil
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "data" / "datasets" / "pilot-demo"
TZ_MIN = -300  # US Eastern (winter)
TZ = timezone(timedelta(minutes=TZ_MIN))
DAYS = ["2026-12-07", "2026-12-08", "2026-12-09"]

# (title, year, source); public-domain 1930s films show the screen, MovieNet films are masked.
# Events: (start min into the film, length min, title, what happens on screen, valence 1-5, arousal 1-5)
FILMS = [
    [  # day 1
        (("The Harbour Light", 1934, "public-domain"), 92, [
            (6, 8, "The keeper's last night", "The old keeper writes a letter to his estranged daughter and burns it.", 2, 2),
            (24, 10, "Storm over the rocks", "A storm hits; the keeper climbs the tower as the lamp fails.", 2, 5),
            (41, 7, "A stranger at the door", "A soaked sailor knocks; the keeper hesitates before letting him in.", 3, 4),
            (63, 12, "The daughter arrives", "The daughter steps off the ferry; they stand apart, then embrace.", 5, 3),
            (80, 9, "Lamp relit", "Together they relight the lamp at dawn; the ship turns away from the rocks.", 5, 4),
        ]),
        (("Night Train North", 2008, "movienet"), 104, [
            (9, 9, "The swapped briefcase", "Two passengers' identical cases are switched at the platform.", 3, 3),
            (30, 11, "Search in the sleeper car", "The guard searches cabins; she hides the case under the bunk.", 2, 5),
            (52, 8, "The bridge stop", "The train halts on a bridge at night; someone climbs onto the roof.", 2, 5),
            (74, 10, "A friend's betrayal", "Her travelling companion turns out to work for the people chasing her.", 1, 4),
            (93, 9, "Arrival", "Dawn at the northern station; she walks out alone with the case.", 4, 2),
        ]),
    ],
    [  # day 2
        (("Ma's Kitchen", 1937, "public-domain"), 81, [
            (5, 7, "Burnt pie", "The family's prize pie burns the morning of the county fair.", 4, 3),
            (19, 9, "The rival bakers", "A rival family mocks them at the fair; the youngest son starts a fight.", 2, 4),
            (37, 8, "Grandpa's recipe", "Grandpa recites the old recipe from memory while everyone scrambles.", 5, 2),
            (56, 10, "The judging", "The judge tastes both pies in silence; a long, tense pause.", 3, 4),
            (70, 7, "Second place", "They lose, but laugh about it together on the wagon home.", 5, 2),
        ]),
        (("Glass River", 2014, "movienet"), 112, [
            (12, 10, "The phone call", "A woman learns her brother has gone missing upriver.", 1, 4),
            (35, 12, "Old house", "She returns to the empty family house and finds his notebooks.", 2, 2),
            (58, 9, "The rapids", "She crosses the river by canoe and capsizes in the rapids.", 2, 5),
            (80, 11, "Found", "She finds him alive at a fishing camp, unwilling to come back.", 3, 3),
            (99, 10, "Letting go", "She leaves him there and drives home in the rain.", 2, 2),
        ]),
    ],
    [  # day 3
        (("The Long Climb", 1932, "public-domain"), 88, [
            (8, 9, "Base camp", "The team argues over whether to wait out the weather.", 3, 3),
            (26, 10, "The crevasse", "A climber falls into a crevasse and hangs on the rope.", 1, 5),
            (45, 8, "Night on the ledge", "Two climbers share a single blanket and tell stories.", 4, 2),
            (64, 11, "The summit push", "The last climb in thin air; one turns back to save the other.", 3, 5),
            (79, 7, "The descent", "They return without the summit; the camp cheers anyway.", 4, 3),
        ]),
        (("Second Signal", 2011, "movienet"), 101, [
            (7, 9, "The first signal", "An observatory picks up a repeating signal from deep space.", 4, 3),
            (28, 10, "The leak", "The discovery leaks; crowds gather outside the gates.", 2, 4),
            (49, 12, "Decoding", "The team stays up all night and decodes a simple greeting.", 5, 4),
            (72, 9, "Power cut", "The station loses power just as a second signal arrives.", 2, 5),
            (90, 9, "The reply", "They send a reply and wait in silence for an answer.", 4, 3),
        ]),
    ],
]
FILM_STARTS = ["14:00", "16:10"]  # first and second film each day

PARTICIPANTS = {
    "P01": dict(base=66, react=1.0, profile={
        "summary": "Calm and reserved; tends to describe strong feelings as 'fine'. Likes dramas, dislikes horror.",
        "traits": {"extraversion": 2.5, "agreeableness": 4.0, "conscientiousness": 4.5, "neuroticism": 2.0, "openness": 3.5},
        "note": "SYNTHETIC EXAMPLE for development, not a real person.",
    }),
    "P02": dict(base=72, react=1.4, profile={
        "summary": "Expressive and talkative while watching; reacts strongly to suspense; often says films 'didn't affect' them afterwards.",
        "traits": {"extraversion": 4.5, "agreeableness": 3.5, "conscientiousness": 3.0, "neuroticism": 3.5, "openness": 4.0},
        "note": "SYNTHETIC EXAMPLE for development, not a real person.",
    }),
    "P03": dict(base=63, react=0.7, profile={
        "summary": "Analytical; pays attention to plot over feelings; recently interested in noticing body signals.",
        "traits": {"extraversion": 3.0, "agreeableness": 3.0, "conscientiousness": 4.0, "neuroticism": 2.5, "openness": 4.5},
        "note": "SYNTHETIC EXAMPLE for development, not a real person.",
    }),
}

SAID = {5: ["Oh no, no no.", "Whoa.", "Come on, come on."], 4: ["Oh!", "Wait, what?"], 1: ["That's sad."], 2: ["Hm."]}


def unix(date: str, hhmm: str) -> int:
    h, m = map(int, hhmm.split(":"))
    return int(datetime.fromisoformat(date).replace(hour=h, minute=m, tzinfo=TZ).timestamp())


def slug(title: str) -> str:
    return "".join(c.lower() if c.isalnum() else "-" for c in title).strip("-")


def build_day(pid: str, cfg: dict, date: str, films: list, rnd: random.Random) -> dict:
    day_start = unix(date, "00:00")
    episodes, bumps = [], []  # bumps: (t0, t1, amplitude bpm, peak position 0..1)
    for k, ((title, year, source), length, events) in enumerate(films):
        f0 = unix(date, FILM_STARTS[k])
        fid = f"{pid}-{date}-film{k + 1}"
        film = {"title": title, "year": year, "source": source, "masked": source != "public-domain"}
        episodes.append({
            "id": fid, "start": f0, "end": f0 + length * 60, "title": title, "summary": f"Watched {title} ({year}).",
            "category": "leisure", "source": "recorded", "level": "container", "film": film,
            "location": {"name": "Study room", "kind": "lab"},
        })
        for j, (off, dur, etitle, summary, val, aro) in enumerate(events):
            t0, t1 = f0 + off * 60, f0 + (off + dur) * 60
            v = min(5, max(1, val + rnd.choice([-1, 0, 0, 0, 1])))
            a = min(5, max(1, aro + rnd.choice([-1, 0, 0, 0, 1])))
            # the body mostly follows arousal, with person-level reactivity and some events that don't match
            amp = cfg["react"] * (a - 2) * 4 + rnd.gauss(0, 2)
            if rnd.random() < 0.2:
                amp *= rnd.choice([0.2, 1.8])
            bumps.append((t0, t1, max(0.0, amp), rnd.uniform(0.3, 0.8)))
            ep = {
                "id": f"{fid}-e{j + 1:02d}", "start": t0, "end": t1, "title": f"{etitle} · {title}", "summary": summary,
                "category": "leisure", "source": "recorded", "level": "event", "parent": fid, "film": film,
                "location": {"name": "Study room", "kind": "lab"},
                "emotion_momentary": {"valence": v, "arousal": a},
            }
            if a >= 4 or v <= 1:
                lines = SAID.get(a if a >= 4 else v, [])
                if lines and rnd.random() < 0.6:
                    ep["audio"] = {"src": None, "transcript": [{"t": t0 + int(dur * 60 * rnd.uniform(0.3, 0.8)), "speaker": "You", "text": rnd.choice(lines)}]}
            episodes.append(ep)
    # watch: from 30 min before the first film to 30 min after the second, every 10 s
    first, last = episodes[0]["start"] - 1800, max(e["end"] for e in episodes) + 1800
    hr, motion = [], []
    drift = 0.0
    for t in range(first, last, 10):
        drift = 0.98 * drift + rnd.gauss(0, 0.4)
        bump = 0.0
        for t0, t1, amp, pk in bumps:
            if t0 - 60 <= t <= t1 + 240:
                x = (t - t0) / max(1, t1 - t0)
                # rise to the peak inside the event, then decay over a few minutes after it
                bump += amp * (math.exp(-((x - pk) ** 2) / 0.06) if x <= 1 else math.exp(-((x - 1) * (t1 - t0)) / 150) * math.exp(-((1 - pk) ** 2) / 0.06))
        watching = any(e["start"] <= t <= e["end"] for e in episodes if e["level"] == "container")
        hr.append([t, round(cfg["base"] + drift + bump + rnd.gauss(0, 1.2) + (0 if watching else 4), 1)])
        motion.append([t, round(abs(rnd.gauss(0.05 if watching else 0.4, 0.03)), 3)])
    return {
        "date": date, "day_start": day_start, "tz_offset_min": TZ_MIN, "participant_id": pid,
        "label": " and ".join(f[0][0] for f in films),
        "episodes": sorted(episodes, key=lambda e: (e["start"], e["level"] != "container")),
        "signals": {
            "hr": {"label": "Heart rate", "unit": "bpm", "source": "Galaxy Watch PPG", "samples": hr},
            "motion": {"label": "Movement", "unit": "m/s²", "source": "Galaxy Watch accelerometer", "samples": motion},
        },
    }


def main() -> None:
    if OUT.exists():
        shutil.rmtree(OUT)
    (OUT / "profiles").mkdir(parents=True)
    participants = []
    for pid, cfg in PARTICIPANTS.items():
        rnd = random.Random(pid)
        (OUT / "days" / pid).mkdir(parents=True)
        for date, films in zip(DAYS, FILMS):
            day = build_day(pid, cfg, date, films, rnd)
            (OUT / "days" / pid / f"{date}.json").write_text(json.dumps(day), encoding="utf-8")
        (OUT / "profiles" / f"{pid}.json").write_text(json.dumps(cfg["profile"], indent=2), encoding="utf-8")
        participants.append({"id": pid, "has_physio": True, "days": [{"date": d, "label": " and ".join(f[0][0] for f in fs)} for d, fs in zip(DAYS, FILMS)]})
    manifest = {
        "id": "pilot-demo", "name": "Pilot (synthetic movie days)", "short_name": "Pilot demo",
        "description": "Made-up movie-watching days for building the pilot flow: invented films, scenes, ratings, heart rate and profiles.",
        "synthetic": True, "tz_offset_min": TZ_MIN,
        "devices": [{"kind": "watch", "streams": ["hr", "accel"]}], "device_label": "Galaxy Watch", "signals": ["hr", "motion"],
        "reflect": {"min_minutes": 4, "max_minutes": 30, "smoothing_min": 3},
        "participants": participants,
    }
    (OUT / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    n = sum(len(f[2]) for day in FILMS for f in day)
    print(f"wrote {OUT}: {len(participants)} participants x {len(DAYS)} days, {n} film events per participant")


if __name__ == "__main__":
    main()
