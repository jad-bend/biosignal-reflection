"""JSON Lines session logging: captures/<date>/<tool>-<time>.jsonl.

Record schema (CLAUDE.md §4): {t_host, direction, service, char, handle, hex, note}
"""

from __future__ import annotations

import json
import time
from datetime import datetime
from pathlib import Path
from typing import Any, TextIO

from .config import CAPTURES_DIR


def session_dir(root: Path = CAPTURES_DIR, when: datetime | None = None) -> Path:
    when = when or datetime.now()
    d = root / when.strftime("%Y-%m-%d")
    d.mkdir(parents=True, exist_ok=True)
    return d


class SessionLog:
    """Append-only JSONL logger. Use as a context manager."""

    def __init__(self, tool: str, root: Path = CAPTURES_DIR, when: datetime | None = None):
        when = when or datetime.now()
        self.path = session_dir(root, when) / f"{tool}-{when.strftime('%H%M%S')}.jsonl"
        self._fh: TextIO | None = None

    def __enter__(self) -> "SessionLog":
        self._fh = self.path.open("a", encoding="utf-8")
        return self

    def __exit__(self, *exc: object) -> None:
        if self._fh:
            self._fh.close()
            self._fh = None

    def write(
        self,
        direction: str,
        *,
        service: str | None = None,
        char: str | None = None,
        handle: int | None = None,
        data: bytes | None = None,
        note: str | None = None,
        **extra: Any,
    ) -> dict[str, Any]:
        rec: dict[str, Any] = {
            "t_host": time.time(),
            "direction": direction,
            "service": service,
            "char": char,
            "handle": handle,
            "hex": data.hex() if data is not None else None,
            "note": note,
        }
        rec.update(extra)
        if self._fh is None:
            raise RuntimeError("SessionLog used outside of `with` block")
        self._fh.write(json.dumps(rec) + "\n")
        self._fh.flush()
        return rec


def read_jsonl(path: Path) -> list[dict[str, Any]]:
    with path.open(encoding="utf-8") as fh:
        return [json.loads(line) for line in fh if line.strip()]
