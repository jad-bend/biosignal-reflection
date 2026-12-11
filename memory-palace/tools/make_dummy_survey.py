"""A dummy baseline-survey export shaped like Qualtrics' "Download data" CSV (three header rows: column IDs, question
texts, ImportIds), to try pilot/survey.py and the profiles page before the real export exists. Made-up answers for
three participants, plus what a real export also holds: metadata columns, film questions (ignored), a survey preview
and an older duplicate response. IRI answers are coded 1 to 5, as Qualtrics codes A to E by default.

    python tools/make_dummy_survey.py OUT.csv [--text] [--bfi] [--pids JAD,P02,P03]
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
OPEN = ["What’s taking up most of your headspace lately?", "What do you care about most right now?",
        "Any topics you’d rather not reflect on?"]
FILM = ["How much did you enjoy the film? (1 = not at all, 7 = very much)", "Had you seen this film before?",
        "Which scene stayed with you the most?"]
SEVEN = ["Disagree strongly", "Disagree moderately", "Disagree a little", "Neither agree nor disagree", "Agree a little",
         "Agree moderately", "Agree strongly"]
ERQ7 = ["Strongly disagree", "Disagree", "Somewhat disagree", "Neutral", "Somewhat agree", "Agree", "Strongly agree"]
FIVE = ["Disagree strongly", "Disagree a little", "Neither agree nor disagree", "Agree a little", "Agree strongly"]
IRI5 = ["A - Does not describe me well", "B", "C", "D", "E - Describes me very well"]
LIFE = {
    "JAD": ["Finishing the course project and the pilot study.", "My family and staying healthy.", "My grandfather's illness"],
    "P02": ["Job applications.", "Friends.", "None"],
    "P03": ["Moving to a new flat, and money.", "Getting my thesis done.", "work stress; my last relationship"],
}


def build(pids: list[str], text: bool = False, bfi: bool = False, seed: int = 7) -> list[list[str]]:
    rnd = random.Random(seed)
    meta = [("StartDate", "Start Date"), ("EndDate", "End Date"), ("Status", "Response Type"), ("Progress", "Progress"),
            ("Duration (in seconds)", "Duration (in seconds)"), ("Finished", "Finished"), ("RecordedDate", "Recorded Date"),
            ("ResponseId", "Response ID"), ("DistributionChannel", "Distribution Channel"), ("UserLanguage", "User Language")]
    cols = list(meta) + [("pid", "pid")]
    pers = BFI if bfi else TIPI
    lead = ("I see myself as someone who..." if bfi else
            "Here are a number of personality traits that may or may not apply to you. Please indicate the extent to which "
            "you agree or disagree with each statement. I see myself as:")
    cols += [(f"Q2_{i}", f"{lead} - {t}") for i, t in enumerate(pers, 1)]
    cols += [(f"Q3_{i}", "We would like to ask you some questions about your emotional life, in particular, how you control "
              f"(that is, regulate and manage) your emotions. - {t}") for i, t in enumerate(ERQ, 1)]
    cols += [(f"Q4_{i}", "The following statements inquire about your thoughts and feelings in a variety of situations. "
              f"For each item, indicate how well it describes you. - {t}") for i, t in enumerate(IRI, 1)]
    cols += [(f"Q{5 + i}", t) for i, t in enumerate(OPEN)]
    cols += [(f"Q{8 + i}", t) for i, t in enumerate(FILM)]
    rows = [[c for c, _ in cols], [t for _, t in cols], [json.dumps({"ImportId": c}) for c, _ in cols]]

    def answer(n: int, labels: list[str], lo_code: int = 1) -> str:
        v = rnd.randint(0, n - 1)
        return labels[v] if text else str(v + lo_code)

    def response(pid: str, day: int, status: str = "0", finished: str = "1", progress: str = "100") -> list[str]:
        when = f"2026-12-0{day} 1{rnd.randint(0, 9)}:{rnd.randint(10, 59)}:{rnd.randint(10, 59)}"
        r = [when, when, status, progress, str(rnd.randint(400, 900)), finished, when,
             f"R_{rnd.getrandbits(40):010x}", "anonymous", "EN", pid]
        r += [answer(5 if bfi else 7, FIVE if bfi else SEVEN) for _ in pers]
        r += [answer(7, ERQ7) for _ in ERQ]
        r += [answer(5, IRI5) for _ in IRI]  # coded 1 to 5
        r += LIFE.get(pid, ["Work.", "Family.", ""])
        enjoy = rnd.randint(1, 7)
        r += [str(enjoy) if not text else SEVEN[enjoy - 1], "No", "The ending"]
        return r

    rows.append(response("TEST", 1, status="1"))  # the researcher's survey preview
    for i, pid in enumerate(pids):
        if i == 0:
            rows.append(response(pid, 2))  # an older response of the same participant
        rows.append(response(pid, 3 + i))
    return rows


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("out", type=Path)
    ap.add_argument("--text", action="store_true", help="answers as choice text (Qualtrics' other export option)")
    ap.add_argument("--bfi", action="store_true", help="BFI-10 for personality, instead of TIPI")
    ap.add_argument("--pids", default="JAD,P02,P03")
    a = ap.parse_args()
    a.out.parent.mkdir(parents=True, exist_ok=True)
    with a.out.open("w", newline="", encoding="utf-8-sig") as f:
        csv.writer(f).writerows(build(a.pids.split(","), a.text, a.bfi))
    print(a.out)


if __name__ == "__main__":
    main()
