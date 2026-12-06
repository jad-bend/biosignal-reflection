"""Local models through Ollama (https://ollama.com): nothing is sent off the machine."""

from __future__ import annotations

import base64
import json
import os
import time
import urllib.error
import urllib.request
from pathlib import Path

from . import config as C

THINK = os.environ.get("STUDY_LLM_THINK", "0") == "1"


def chat(model: str, system: str, user: str, images: list[Path] | None = None, schema: dict | None = None,
         num_ctx: int = 16384, timeout: int = 900) -> tuple[str, dict]:
    """One chat turn. Returns (text, {"input_tokens", "output_tokens", "seconds"})."""
    msg = {"role": "user", "content": user}
    if images:
        msg["images"] = [base64.b64encode(Path(i).read_bytes()).decode() for i in images]
    body = {
        "model": model,
        "messages": [{"role": "system", "content": system}, msg],
        "stream": False,
        "think": THINK,
        "keep_alive": "10m",
        "options": {"temperature": 0, "num_ctx": num_ctx},
    }
    if schema:
        body["format"] = schema
    req = urllib.request.Request(f"{C.OLLAMA_URL}/api/chat", data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    t = time.time()
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                res = json.loads(r.read())
            break
        except urllib.error.URLError as e:
            if isinstance(e, urllib.error.HTTPError) and e.code == 404:
                raise SystemExit(f"Ollama has no model {model!r}: run  ollama pull {model}")
            if attempt == 2:
                raise SystemExit(f"Ollama is not reachable at {C.OLLAMA_URL} ({e}). Start Ollama, or set OLLAMA_URL.")
            time.sleep(5)
    usage = {"input_tokens": res.get("prompt_eval_count", 0), "output_tokens": res.get("eval_count", 0),
             "seconds": round(time.time() - t, 2)}
    return res["message"]["content"], usage


def chat_json(model: str, system: str, user: str, schema: dict, **kw) -> tuple[dict, dict]:
    """chat() constrained to a JSON schema; one retry if the reply does not parse."""
    for attempt in range(2):
        text, usage = chat(model, system, user, schema=schema, **kw)
        try:
            return json.loads(text), usage
        except json.JSONDecodeError:
            if attempt:
                raise
    raise AssertionError


def unload(model: str) -> None:
    """Free the GPU for the next step."""
    try:
        req = urllib.request.Request(f"{C.OLLAMA_URL}/api/generate", data=json.dumps({"model": model, "keep_alive": 0}).encode(),
                                     headers={"Content-Type": "application/json"})
        urllib.request.urlopen(req, timeout=60).read()
    except urllib.error.URLError:
        pass
