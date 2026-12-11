"""Film time vs clock time, from a viewing export's film clock: which stretches of the film played when. Used to read a
public-domain film's own file (frames and dialogue at the positions the participant watched) and to place MovieNet's
story and subtitles (in film time) on the clock.

A play segment (w0, w1, p0) means the film played continuously from clock time w0 to w1 (unix seconds), starting at
film position p0, so position = p0 + (t - w0) inside it. Pauses end a segment; a skip starts a new one.
"""
from __future__ import annotations


def play_segments(clock: list[tuple[float, float, bool]], t0: float, t1: float, tol_s: float = 2.0) -> list[tuple[float, float, float]]:
    """Continuous playing stretches within [t0, t1), from the clock rows [(unix t, film position, playing)]."""
    rows = sorted(clock)
    segs: list[list[float]] = []
    for k, (w, p, playing) in enumerate(rows):
        nxt = rows[k + 1][0] if k + 1 < len(rows) else t1
        if not playing or nxt <= w:
            continue
        if segs and abs(segs[-1][1] - w) < 1e-6 and abs(segs[-1][2] + (w - segs[-1][0]) - p) <= tol_s:
            segs[-1][1] = nxt  # the same stretch, carried on
        else:
            segs.append([w, nxt, p])
    out = []
    for w0, w1, p0 in segs:
        a, b = max(w0, t0), min(w1, t1)
        if b - a >= 0.5:
            out.append((a, b, p0 + (a - w0)))
    return out


def position_ranges(segs: list[tuple[float, float, float]], w0: float, w1: float) -> list[tuple[float, float]]:
    """The film positions played during clock window [w0, w1)."""
    out = []
    for a, b, p in segs:
        lo, hi = max(a, w0), min(b, w1)
        if hi > lo:
            out.append((p + (lo - a), p + (hi - a)))
    return out


def to_clock(segs: list[tuple[float, float, float]], lines: list[dict], offset_s: float = 0.0) -> list[dict]:
    """Lines timed in film time ({start_s, end_s, text}; film time = position + offset_s) placed on the clock as
    {t0, t1, text}, once for each time that part of the film played."""
    out = []
    for a, b, p in segs:
        q0, q1 = p + offset_s, p + offset_s + (b - a)
        for x in lines:
            if q0 <= x["start_s"] < q1:
                t0 = a + (x["start_s"] - q0)
                out.append({"t0": t0, "t1": min(b, t0 + max(0.5, x["end_s"] - x["start_s"])), "text": x["text"]})
    return sorted(out, key=lambda x: x["t0"])
