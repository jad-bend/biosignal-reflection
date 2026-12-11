"""A dummy participant-survey export shaped like the study's Qualtrics survey ("Download data": a .zip with one .csv,
three header rows: column IDs, question texts, ImportIds), to try pilot/survey.py and the profiles page. Made-up
answers for three participants, plus what a real export also holds: metadata columns, the film questions and
"Is this your first session?" (ignored), a survey preview and an older response. Answers come as choice text or as
numbers (Qualtrics' two exports; numbers code the IRI's A to E as 1 to 5, and yes/no answers as option numbers).

    python tools/make_dummy_survey.py OUT.csv [--text] [--bfi] [--pids JAD,P02,P03]
    python tools/make_dummy_survey.py OUT_DIR --zips      # both exports, as the two .zip files Qualtrics gives
"""
from __future__ import annotations

import argparse
import csv
import json
import random
from pathlib import Path

TIPI = ["Extraverted, enthusiastic.", "Critical, quarrelsome.", "Dependable, self-disciplined.", "Anxious, easily upset.",
        "Open to new experiences, complex.", "Reserved, quiet.", "Sympathetic, warm.", "Disorganized, careless.",
        "Calm, emotionally stable.", "Conventional, uncreative."]
BFI = ["is reserved", "is generally trusting", "tends to be lazy", "is relaxed, handles stress well", "has few artistic interests",
       "is outgoing, sociable", "tends to find fault with others", "does a thorough job", "gets nervous easily",
       "has an active imagination"]
ERQ = ["When I want to feel more positive emotion (such as joy or amusement), I change what I’m thinking about.",
       "I keep my emotions to myself.",
       "When I want to feel less negative emotion (such as sadness or anger), I change what I’m thinking about.",
       "When I am feeling positive emotions, I am careful not to express them.",
       "When I’m faced with a stressful situation, I make myself think about it in a way that helps me stay calm.",
       "I control my emotions by not expressing them.",
       "When I want to feel more positive emotion, I change the way I’m thinking about the situation.",
       "I control my emotions by changing the way I think about the situation I’m in.",
       "When I am feeling negative emotions, I make sure not to express them.",
       "When I want to feel less negative emotion, I change the way I’m thinking about the situation."]
IRI = ["I daydream and fantasize, with some regularity, about things that might happen to me.",
       "I really get involved with the feelings of the characters in a novel.",
       "I am usually objective when I watch a movie or play, and I don't often get completely caught up in it.",
       "Becoming extremely involved in a good book or movie is somewhat rare for me.",
       "After seeing a play or movie, I have felt as though I were one of the characters.",
       "When I watch a good movie, I can very easily put myself in the place of a leading character.",
       "When I am reading an interesting story or novel, I imagine how I would feel if the events in the story were happening to me."]
OPEN = [("life_concerns", "What's taking up most of your headspace lately?"), ("life_values", "What do you care about most right now?"),
        ("life_avoid", "Are there any topics you would rather not be asked to reflect on? The agent will avoid moments related to them.")]
# (id, question, options or None for a number/text); options are listed in Qualtrics' order, so their codes are 1, 2, ...
FILM = [("film_title", "Which film are you about to watch?", None), ("film_seen", "Have you seen this film before?", ["No", "Yes"]),
        ("film_recall", "If you have seen it, how well do you remember it?", ["I haven't seen it", "A little", "Well"]),
        ("genre_liking", "How much do you usually enjoy films in this genre?", None)]
STATE = [("view_context", "How are you watching today?", ["Alone", "With others"]),
         ("watch_wrist", "Which wrist is the watch on?", ["Left", "Right"]),
         ("sam_valence", "Right now, how do you feel? (1 = very unpleasant, 9 = very pleasant)", None),
         ("sam_arousal", "Right now, how calm or excited do you feel? (1 = very calm, 9 = very excited)", None),
         ("caffeine_3h", "Have you had caffeine in the last 3 hours?", ["No", "Yes"]),
         ("exercise_1h", "Have you exercised in the last hour?", ["No", "Yes"]),
         ("sleep_hours", "About how many hours did you sleep last night?", None),
         ("mood_note", "Anything else about how you're feeling right now? (optional)", None)]
SEVEN = ["Disagree strongly", "Disagree moderately", "Disagree a little", "Neither agree nor disagree", "Agree a little",
         "Agree moderately", "Agree strongly"]
ERQ7 = ["1 Strongly disagree", "2", "3", "4 Neutral", "5", "6", "7 Strongly agree"]  # only some points are labelled
FIVE = ["Disagree strongly", "Disagree a little", "Neither agree nor disagree", "Agree a little", "Agree strongly"]
IRI5 = ["A", "B", "C", "D", "E"]
LIFE = {
    "JAD": ["Finishing the course project and the pilot study.", "My family and staying healthy.", "My grandfather's illness"],
    "P02": ["Job applications.", "Friends.", "N/A"],
    "P03": ["Moving to a new flat, and money.", "Getting my thesis done.", "work stress; my last relationship"],
}


def build(pids: list[str], text: bool = False, bfi: bool = False, seed: int = 7) -> list[list[str]]:
    rnd = random.Random(seed)
    meta = [("StartDate", "Start Date", "startDate"), ("EndDate", "End Date", "endDate"), ("Status", "Response Type", "status"),
            ("IPAddress", "IP Address", "ipAddress"), ("Progress", "Progress", "progress"),
            ("Duration (in seconds)", "Duration (in seconds)", "duration"), ("Finished", "Finished", "finished"),
            ("RecordedDate", "Recorded Date", "recordedDate"), ("ResponseId", "Response ID", "_recordId"),
            ("DistributionChannel", "Distribution Channel", "distributionChannel"), ("UserLanguage", "User Language", "userLanguage"),
            ("Last Seen Flow Element ID", "Last Seen Flow Element ID", "LastSeenFlowID")]
    cols = list(meta) + [("pid", "Participant ID", "QID2_TEXT"), ("first_session", "Is this your first session?", "QID3")]
    pers = BFI if bfi else TIPI
    lead = ("I see myself as someone who..." if bfi else
            "Here are a number of personality traits that may or may not apply to you. Rate how much you agree that each pair "
            "of traits applies to you, even if one characteristic applies more strongly than the other. I see myself as:")
    cols += [(f"{'bfi' if bfi else 'tipi'}_{i}", f"{lead} - {t}", f"QID4_{i}") for i, t in enumerate(pers, 1)]
    cols += [(f"erq_{i}", "The next questions ask about your emotional life, in particular how you control (regulate and manage) "
              f"your emotions. - {t}", f"QID5_{i}") for i, t in enumerate(ERQ, 1)]
    cols += [(f"iri_fs_{i}", f"How well does each statement describe you? - {t}", f"QID6_{i}") for i, t in enumerate(IRI, 1)]
    cols += [(c, t, f"QID{8 + i}_TEXT") for i, (c, t) in enumerate(OPEN)]
    cols += [(c, t, f"QID{11 + i}") for i, (c, t, _) in enumerate(FILM + STATE)]
    tz = lambda k: {"ImportId": k, "timeZone": "America/Denver"} if k in ("startDate", "endDate", "recordedDate") else {"ImportId": k}  # noqa: E731
    rows = [[c for c, _, _ in cols], [t for _, t, _ in cols], [json.dumps(tz(k)) for _, _, k in cols]]

    def answer(n: int, labels: list[str]) -> str:
        v = rnd.randint(0, n - 1)
        return labels[v] if text else str(v + 1)

    def choice(options: list[str], k: int) -> str:
        return options[k] if text else str(k + 1)

    def response(pid: str, day: int, preview: bool = False) -> list[str]:
        when = f"2026-12-0{day} 1{rnd.randint(0, 9)}:{rnd.randint(10, 59)}:{rnd.randint(10, 59)}"
        status = ("Survey Preview" if text else "1") if preview else ("IP Address" if text else "0")
        r = [when, when, status, "*******", "100", str(rnd.randint(400, 900)), "True" if text else "1", when,
             f"R_{rnd.getrandbits(40):010x}", "anonymous", "EN", "FL_EOS_ID", pid, choice(["Yes", "No"], 0)]
        r += [answer(5 if bfi else 7, FIVE if bfi else SEVEN) for _ in pers]
        r += [answer(7, ERQ7) for _ in ERQ]
        r += [answer(5, IRI5) for _ in IRI]  # coded 1 to 5
        r += LIFE.get(pid, ["Work.", "Family.", ""])
        r += [".", choice(["No", "Yes"], 0), choice(["I haven't seen it", "A little", "Well"], 0), str(rnd.randint(1, 7))]
        r += [choice(["Alone", "With others"], 0), choice(["Left", "Right"], rnd.randint(0, 1)), str(rnd.randint(1, 9)),
              str(rnd.randint(1, 9)), choice(["No", "Yes"], rnd.randint(0, 1)), choice(["No", "Yes"], 0), str(rnd.randint(4, 9)), ""]
        return r

    rows.append(response("TEST", 1, preview=True))  # the researcher's survey preview
    for i, pid in enumerate(pids):
        if i == 0:
            rows.append(response(pid, 2))  # an older response of the same participant
        rows.append(response(pid, 3 + i))
    return rows


def write_zips(out_dir: Path, pids: list[str], bfi: bool = False, seed: int = 7) -> list[Path]:
    """Both exports as Qualtrics gives them: two .zip files, each with one .csv of the same name."""
    import io
    import zipfile
    out_dir.mkdir(parents=True, exist_ok=True)
    name = "user model for cog agents_December 11, 2026_05.39.csv"
    done = []
    for text, tag in ((True, "--VALUES"), (False, "-LABELS")):  # as Qualtrics names them
        buf = io.StringIO()
        csv.writer(buf).writerows(build(pids, text, bfi, seed))
        z = out_dir / f"HYUNG-user+model+for+cog+agents_December+11,+2026_05.39{tag}.zip"
        with zipfile.ZipFile(z, "w") as zf:
            zf.writestr(name, "\ufeff" + buf.getvalue())
        done.append(z)
    return done


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("out", type=Path)
    ap.add_argument("--text", action="store_true", help="answers as choice text (Qualtrics' other export option)")
    ap.add_argument("--bfi", action="store_true", help="BFI-10 for personality, instead of TIPI")
    ap.add_argument("--pids", default="JAD,P02,P03")
    ap.add_argument("--zips", action="store_true", help="write both exports as Qualtrics' two .zip files into OUT (a folder)")
    a = ap.parse_args()
    if a.zips:
        for z in write_zips(a.out, a.pids.split(","), a.bfi):
            print(z)
        return
    a.out.parent.mkdir(parents=True, exist_ok=True)
    with a.out.open("w", newline="", encoding="utf-8-sig") as f:
        csv.writer(f).writerows(build(a.pids.split(","), a.text, a.bfi))
    print(a.out)


if __name__ == "__main__":
    main()
