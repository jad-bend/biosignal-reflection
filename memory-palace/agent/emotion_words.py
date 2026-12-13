"""Emotional vocabulary granularity: how many different, and how specific, emotion words a person uses for a moment.

Kept apart from semantic granularity (the Autobiographical Interview's internal details about what happened: event,
time, place, perceptual), which the app's detail score measures. Here only the words for feelings count:

    distinct        different emotion words (level 2 and 3), each counted once per text (Vine et al. 2020)
    specific        different specific emotion words (level 3), and the emotion families they come from
    level           a Levels of Emotional Awareness style score per word, first use only (Lane 1991; Barchard et al.
                    2010): 1 a bodily state ("tense", "heart racing"), 2 an undifferentiated one ("bad", "upset",
                    only after "felt", "I was" and the like, since "a good scene" is not a feeling), 3 a specific
                    emotion ("dread", "relieved"); mean and max per text
    per_100_words   distinct words per 100 words of the text (texts differ in length)
    own / adopted   in the chat and the rewrite, a word is the person's own if they used it before the guide did in
                    that session, adopted if the guide used it first (Lindquist et al. 2006: offered words shape reports)

The word list is our own, grouped by the Geneva Emotion Wheel's 20 families (Scherer et al. 2013) plus families a film
calls up that the wheel leaves out (surprise, suspense and excitement, confusion, boredom, hope, nostalgia, loneliness,
envy). It does not handle negation ("not scared" counts as scared). It is a first, transparent version: the validated
LEAS glossary and Vocabulate's dictionary are not used (licences to check, see emotion-vocabulary-measures.md).
"""

from __future__ import annotations

import re

# family: (valence +1 / -1 / 0, words). Multi-word entries match as phrases. Inflections are listed, not stemmed. Words
# that are mostly about something else in talk about a film ("moved", "touched", "content", "frozen", "jumped") are left out.
FAMILIES: dict[str, tuple[int, list[str]]] = {
    "interest": (1, ["interested", "curious", "curiosity", "intrigued", "fascinated", "fascination", "captivated", "absorbed", "hooked", "engrossed"]),
    "amusement": (1, ["amused", "amusement", "entertained", "tickled"]),
    "pride": (1, ["proud", "pride"]),
    "joy": (1, ["happy", "happiness", "joy", "joyful", "glad", "delighted", "elated", "cheerful", "overjoyed"]),
    "pleasure": (1, ["pleased", "enjoyed", "enjoying", "enjoyment", "pleasure", "satisfying"]),
    "contentment": (1, ["contented", "satisfied", "calm", "calmer", "peaceful", "relaxed", "comfortable", "at ease", "serene"]),
    "love": (1, ["love", "loving", "affection", "affectionate", "fond", "tender", "tenderness", "adoration"]),
    "admiration": (1, ["admiration", "admired", "admiring", "impressed", "awe", "awed", "inspired", "respect"]),
    "relief": (1, ["relief", "relieved"]),
    "compassion": (1, ["compassion", "sympathy", "sympathetic", "pity", "sorry for", "empathy", "empathized", "empathised"]),
    "sadness": (-1, ["sad", "sadder", "sadness", "sorrow", "grief", "grieving", "heartbroken", "melancholy", "gloomy", "depressed", "unhappy", "devastated", "crushed", "heavy-hearted", "teary", "tearful"]),
    "guilt": (-1, ["guilty", "guilt"]),
    "regret": (-1, ["regret", "regretful", "remorse"]),
    "shame": (-1, ["ashamed", "shame", "embarrassed", "embarrassment", "humiliated", "awkward", "self-conscious"]),
    "disappointment": (-1, ["disappointed", "disappointment", "let down", "disillusioned"]),
    "fear": (-1, ["afraid", "scared", "scary", "fear", "fearful", "frightened", "terrified", "terror", "anxious", "anxiety", "nervous", "worried", "worry",
                  "uneasy", "unease", "dread", "dreading", "panic", "panicked", "apprehensive", "spooked", "creeped out", "creepy", "horrified", "horror", "alarmed", "threatened", "on edge"]),
    "disgust": (-1, ["disgusted", "disgust", "disgusting", "grossed out", "repulsed", "repelled", "sickened", "revolted", "nauseated"]),
    "contempt": (-1, ["contempt", "scorn", "disdain", "condescending"]),
    "hate": (-1, ["hate", "hated", "hatred", "loathing", "loathed"]),
    "anger": (-1, ["angry", "anger", "mad", "furious", "annoyed", "annoyance", "irritated", "irritation", "frustrated", "frustration", "outraged", "outrage",
                   "rage", "resentful", "resentment", "indignant", "fed up"]),
    # not on the wheel, but common for films
    "surprise": (0, ["surprised", "surprise", "shocked", "shock", "startled", "stunned", "amazed", "astonished", "caught off guard"]),
    "excitement": (1, ["excited", "excitement", "thrilled", "exhilarated", "eager", "anticipation", "suspense", "gripped", "riveted"]),
    "confusion": (0, ["confused", "confusion", "puzzled", "bewildered", "perplexed", "disoriented"]),
    "boredom": (-1, ["bored", "boredom", "uninterested", "indifferent", "detached"]),
    "hope": (1, ["hope", "hoped", "hopeful", "hoping", "optimistic"]),
    "nostalgia": (0, ["nostalgic", "nostalgia", "wistful", "bittersweet"]),
    "loneliness": (-1, ["lonely", "loneliness", "isolated"]),
    "envy": (-1, ["jealous", "jealousy", "envious", "envy"]),
    "stress": (-1, ["stressed", "stress", "overwhelmed", "helpless", "desperate", "distressed", "distress", "tension"]),
}
# level 2: undifferentiated (counted only in a feeling frame, see FRAME)
GLOBAL = ["good", "bad", "upset", "fine", "okay", "ok", "alright", "nice", "great", "awful", "terrible", "horrible", "weird", "off",
          "uncomfortable", "positive", "negative", "emotional", "not great", "better", "worse", "strange", "unsettled", "disturbed"]
# level 1: bodily states
BODILY = ["tense", "tensed", "tight", "chills", "goosebumps", "shaking", "shaky", "sweaty", "sweating", "jittery", "restless", "tired", "sleepy",
          "drowsy", "numb", "flinched", "flinch", "cringed", "cringe", "butterflies", "heart racing", "heart was racing", "heart pounding",
          "heart was pounding", "heart raced", "heart jumped", "held my breath", "holding my breath", "on the edge of my seat"]
FRAME = re.compile(r"\b(feel|feels|felt|feeling|made me|i was|i'm|im|i am|i got|got|was so|kind of|pretty|really|very)\s+(?:\w+\s+){0,1}$")

_entries: list[tuple[str, int, str | None, int]] = []  # (phrase, level, family, valence)
for fam, (val, words) in FAMILIES.items():
    _entries += [(w, 3, fam, val) for w in words]
_entries += [(w, 2, None, 0) for w in GLOBAL] + [(w, 1, None, 0) for w in BODILY]
_entries.sort(key=lambda e: -len(e[0]))  # longest phrase first
_PATTERN = re.compile(r"(?<![\w-])(" + "|".join(re.escape(e[0]) for e in _entries) + r")(?![\w-])")
_BY = {e[0]: e for e in _entries}


def find(text: str) -> list[dict]:
    """Every emotion word in the text, in order: [{word, level, family, valence, at}]."""
    t = (text or "").lower().replace("’", "'")
    out = []
    for m in _PATTERN.finditer(t):
        w, level, fam, val = _BY[m.group(1)]
        if level == 2 and not FRAME.search(t[max(0, m.start() - 40):m.start()]):
            continue  # "a good scene" describes the film, not a feeling
        out.append({"word": w, "level": level, "family": fam, "valence": val, "at": m.start()})
    return out


def _words(text: str) -> int:
    return len(re.findall(r"\S+", text or ""))


def vocabulary(text: str) -> dict:
    """Emotional vocabulary of one text (first use of each word only)."""
    seen: dict[str, dict] = {}
    for x in find(text):
        seen.setdefault(x["word"], x)
    xs = list(seen.values())
    emo = [x for x in xs if x["level"] >= 2]
    spec = [x for x in xs if x["level"] == 3]
    n = _words(text)
    return {"words": n, "distinct": len(emo), "specific": len(spec), "families": sorted({x["family"] for x in spec}),
            "positive": sum(x["valence"] > 0 for x in spec), "negative": sum(x["valence"] < 0 for x in spec),
            "bodily": sum(x["level"] == 1 for x in xs),
            "mean_level": round(sum(x["level"] for x in xs) / len(xs), 2) if xs else None, "max_level": max((x["level"] for x in xs), default=None),
            "per_100_words": round(100 * len(emo) / n, 2) if n else None, "list": [x["word"] for x in xs]}


def own_and_adopted(s: dict) -> dict:
    """Which emotion words in the person's chat replies and rewrite were theirs first, and which the guide used first.
    Their note under the sketch counts as theirs (it comes before the guide says anything)."""
    first: dict[str, str] = {}
    for x in find(s.get("sketch_note") or ""):
        first.setdefault(x["word"], "them")
    for t in s.get("turns", []):
        who = "guide" if t.get("role") == "agent" else "them" if t.get("role") == "user" and not t.get("ready_signal") else None
        if who:
            for x in find(t.get("text") or ""):
                first.setdefault(x["word"], who)
    later = [x["word"] for t in s.get("turns", []) if t.get("role") == "user" and not t.get("ready_signal") for x in find(t.get("text") or "")]
    later += [x["word"] for x in find(s.get("description_after") or "")]
    used = {w for w in later if _BY[w][1] >= 2}
    own = sorted(w for w in used if first.get(w, "them") == "them")
    adopted = sorted(w for w in used if first.get(w) == "guide")
    return {"own": len(own), "adopted": len(adopted), "adopted_words": adopted}
