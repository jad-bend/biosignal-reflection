"""The OpenAI calls the pilot processing makes: speech-to-text and JSON answers (text and images).

The key comes from OPENAI_API_KEY in the repo's .env.local (the same file the site's server reads), and only
then from the environment: an old key set system-wide must not win over the one the researchers share.
PILOT_FAKE_OPENAI=1 replaces every call with a canned answer (tests, dry runs); nothing is sent then.
"""

from __future__ import annotations

import base64
import json
import os
import re
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

from . import config as C

API = os.environ.get("OPENAI_BASE_URL", "https://api.openai.com/v1").rstrip("/")
FAKE = os.environ.get("PILOT_FAKE_OPENAI") == "1"
BLOCKED: str | None = None  # set by a heart-rate-only re-run (pilot/process.py): any call is an error, with this message


def api_key() -> str:
    for name in (".env.local", ".env"):
        f = C.ROOT / name
        if f.exists():
            for line in f.read_text(encoding="utf-8").splitlines():
                m = re.match(r"\s*OPENAI_API_KEY\s*=\s*(.*)\s*$", line)
                if m and not line.strip().startswith("#") and m.group(1).strip("'\" "):
                    return m.group(1).strip("'\" ")
    if os.environ.get("OPENAI_API_KEY"):
        return os.environ["OPENAI_API_KEY"]
    raise SystemExit("No OpenAI key: set OPENAI_API_KEY in .env.local at the repo root")


def _post(path: str, body: bytes, content_type: str, timeout: int = 600) -> dict:
    req = urllib.request.Request(f"{API}{path}", data=body, method="POST",
                                 headers={"Authorization": f"Bearer {api_key()}", "Content-Type": content_type})
    for attempt in range(4):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read())
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "replace")[:500]
            if e.code in (429, 500, 502, 503, 504) and attempt < 3:
                time.sleep(5 * 2 ** attempt)
                continue
            raise RuntimeError(f"OpenAI {path} failed ({e.code}): {detail}") from None
        except urllib.error.URLError as e:
            if attempt < 3:
                time.sleep(5 * 2 ** attempt)
                continue
            raise RuntimeError(f"OpenAI is not reachable ({e.reason})") from None
    raise AssertionError


def _reasoning(model: str) -> bool:
    return bool(re.match(r"^(gpt-5|gpt-6|o\d)", model))


def ask_json(model: str, system: str, user: str, schema: dict, name: str, images: list[Path] | None = None,
             effort: str = "low") -> tuple[dict, dict]:
    """One Responses API call constrained to a JSON schema. Returns (answer, {"input_tokens", "output_tokens"})."""
    if BLOCKED:
        raise RuntimeError(BLOCKED)
    if FAKE:
        return fake_answer(name, user), {"input_tokens": 0, "output_tokens": 0}
    content = [{"type": "input_text", "text": user}]
    for img in images or []:
        b64 = base64.b64encode(Path(img).read_bytes()).decode()
        content.append({"type": "input_image", "image_url": f"data:image/jpeg;base64,{b64}", "detail": "low"})
    body = {
        "model": model,
        "input": [{"role": "system", "content": [{"type": "input_text", "text": system}]}, {"role": "user", "content": content}],
        "text": {"format": {"type": "json_schema", "name": name, "schema": schema, "strict": True}},
        "store": False,
    }
    if _reasoning(model):
        body["reasoning"] = {"effort": effort}
    res = _post("/responses", json.dumps(body).encode(), "application/json")
    text = "".join(c.get("text", "") for item in res.get("output", []) if item.get("type") == "message"
                   for c in item.get("content", []) if c.get("type") == "output_text")
    if not text:
        raise RuntimeError(f"OpenAI returned no text (status {res.get('status')}, {res.get('incomplete_details')})")
    u = res.get("usage") or {}
    return json.loads(text), {"input_tokens": u.get("input_tokens", 0), "output_tokens": u.get("output_tokens", 0)}


def transcribe(audio: Path, prompt: str = "") -> list[dict]:
    """Speech-to-text of one audio file: [{"t0", "t1", "text"}] in seconds from the file's start."""
    if BLOCKED:
        raise RuntimeError(BLOCKED)
    if FAKE:
        return [{"t0": 3.0, "t1": 5.0, "text": "(fake transcript)"}]
    fields = {"model": C.ASR_MODEL, "response_format": "verbose_json", "timestamp_granularities[]": "segment"}
    if C.ASR_LANGUAGE:
        fields["language"] = C.ASR_LANGUAGE
    if prompt:
        fields["prompt"] = prompt
    if not C.ASR_MODEL.startswith("whisper"):
        fields["response_format"] = "json"  # newer transcription models give no timestamps
        fields.pop("timestamp_granularities[]")
    boundary = uuid.uuid4().hex
    parts = []
    for k, v in fields.items():
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode())
    parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{audio.name}"\r\n'
                 f"Content-Type: audio/mpeg\r\n\r\n".encode() + audio.read_bytes() + b"\r\n")
    parts.append(f"--{boundary}--\r\n".encode())
    res = _post("/audio/transcriptions", b"".join(parts), f"multipart/form-data; boundary={boundary}")
    segs = res.get("segments")
    if segs is None:  # no timestamps: the whole chunk at its start
        text = (res.get("text") or "").strip()
        return [{"t0": 0.0, "t1": 0.0, "text": text}] if text else []
    out = []
    for s in segs:
        text = (s.get("text") or "").strip()
        # whisper's own "probably not speech" flags: drop silence hallucinations
        if text and not (s.get("no_speech_prob", 0) > 0.6 and s.get("avg_logprob", 0) < -1.0):
            out.append({"t0": float(s["start"]), "t1": float(s["end"]), "text": text})
    return out


def fake_answer(name: str, user: str) -> dict:
    """Deterministic stand-ins with the right shape, so the pipeline runs end to end without the API."""
    if name == "frames":
        times = re.findall(r"Frame (\d+)", user)
        return {"frames": [{"frame": int(t), "text": "(fake description)"} for t in times]}
    if name == "events":
        n = len(re.findall(r"^\[\d+:\d\d", user, flags=re.M))
        length = max(1, n) * C.WINDOW_S
        k = max(1, min(4, length // 600))
        step = length // k
        return {"film_summary": "(fake film summary)", "events": [
            {"start": f"{i * step // 60}:{i * step % 60:02d}", "end": f"{(i * step + min(step, 480)) // 60}:{(i * step + min(step, 480)) % 60:02d}",
             "title": f"Fake event {i + 1}", "summary": "(fake summary)", "why": "(fake reason)"} for i in range(k)]}
    if name == "film_recall":
        return {"details": [{"text": "(fake detail)", "verdict": "correct", "why": "(fake)"}]}
    raise ValueError(name)
