"""The app's way in: `python -m agent.run <plan|reply|insight>`, one task per process, JSON lines both ways.

    stdin   first line: the request (agent/single.py); later lines: answers to the agent's calls to the app's tools
            {"id": n, "output": ..., "is_error": bool, "stop": "safety" | null}
    stdout  {"type": "step", "step": {...}}                     a tool call, as the app's AgentStep (for the swirl and the log)
            {"type": "call", "id": n, "name": ..., "input": {}}  the agent asks the app to run one of its own tools
            {"type": "result", "result": {...}}                  the end (result.error set if the agent failed)

Nothing else is written to stdout (smolagents' own log is off); errors go to stderr.
"""

from __future__ import annotations

import json
import sys
import threading

from . import single as S

_out = threading.Lock()


def send(msg: dict) -> None:
    with _out:
        sys.stdout.write(json.dumps(msg, ensure_ascii=False, default=str) + "\n")
        sys.stdout.flush()


def main(argv: list[str] | None = None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    if not argv or argv[0] not in S.TASKS:
        print(f"usage: python -m agent.run <{'|'.join(S.TASKS)}>  (request on stdin)", file=sys.stderr)
        return 2
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    req = json.loads(sys.stdin.readline())
    n = [0]

    def bridge(name: str, inp: dict) -> dict:
        n[0] += 1
        send({"type": "call", "id": n[0], "name": name, "input": inp})
        line = sys.stdin.readline()
        if not line:
            return {"output": "The app did not answer.", "is_error": True}
        return json.loads(line)

    kw = {"bridge": bridge} if argv[0] == "reply" else {}
    try:
        result = S.TASKS[argv[0]](req, emit=send, **kw)
    except Exception as e:  # noqa: BLE001  (reported to the app, which falls back)
        result = {"error": f"{type(e).__name__}: {e}"}
    send({"type": "result", "result": result})
    return 0


if __name__ == "__main__":
    sys.exit(main())
