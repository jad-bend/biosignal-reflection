"""Speech-to-text for a recording's audio.wav with faster-whisper, on the GPU when there is one.

Writes asr.json next to the audio: [{t0, t1, text}] in seconds from the recording start, plus the
detected language. Speech in another language is translated to English afterwards by the local LLM
(translate(): en field), because the app shows English. Speakers are not identified (the glasses hear the wearer and others).
"""

from __future__ import annotations

import gc
import glob
import json
import os
import sys
from pathlib import Path

from . import config as C
from .llm import chat_json

_model = None
_device = None
VERSION = "1"


def _cuda_dlls() -> None:
    """pip's nvidia-cublas-cu12 / nvidia-cudnn-cu12 put their DLLs here; Windows needs to be told."""
    if sys.platform != "win32":
        return
    for d in glob.glob(os.path.join(sys.prefix, "Lib", "site-packages", "nvidia", "*", "bin")):
        os.add_dll_directory(d)
        os.environ["PATH"] = d + os.pathsep + os.environ["PATH"]


def model():
    global _model, _device
    if _model is None:
        _cuda_dlls()
        from faster_whisper import WhisperModel

        try:
            _model, _device = WhisperModel(C.ASR_MODEL, device="cuda", compute_type="float16"), "cuda"
        except Exception as e:  # no GPU, or no CUDA libraries: CPU works, about 5-10x slower
            print(f"  speech-to-text on CPU ({str(e)[:80]})", flush=True)
            _model, _device = WhisperModel(C.ASR_MODEL, device="cpu", compute_type="int8"), "cpu"
    return _model


def release() -> None:
    global _model
    _model = None
    gc.collect()


TRANSLATE = {
    "type": "object", "additionalProperties": False, "required": ["lines"],
    "properties": {"lines": {"type": "array", "items": {"type": "string"}}},
}


def _translate(lines: list[str], language: str) -> list[str]:
    out: list[str] = []
    for i in range(0, len(lines), 40):
        batch = lines[i:i + 40]
        data, _ = chat_json(C.LLM_MODEL, f"Translate each line from {language} to plain English. Keep the order and the number of lines.",
                            json.dumps(batch, ensure_ascii=False), TRANSLATE)
        got = data.get("lines", [])
        out += got if len(got) == len(batch) else batch  # if the model loses lines, keep the original
    return out


def audio(rec: Path):
    """The recording's sound as 16 kHz mono float32: audio.wav if it is still there, else decoded from
    video.mp4 (which carries the same audio). Avoids faster-whisper's PyAV decoder. None if silent/absent."""
    import subprocess
    import wave

    import numpy as np

    f = rec / "audio.wav"
    if f.exists():
        with wave.open(str(f), "rb") as w:
            if w.getframerate() != 16000 or w.getnchannels() != 1 or w.getsampwidth() != 2:
                raise ValueError(f"{f}: expected 16 kHz mono 16-bit audio")
            return np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768
    if not (rec / "video.mp4").exists():
        return None
    r = subprocess.run([C.ffmpeg(), "-v", "error", "-i", str(rec / "video.mp4"), "-vn", "-f", "s16le", "-ar", "16000", "-ac", "1", "-"],
                       capture_output=True)
    x = np.frombuffer(r.stdout, dtype=np.int16).astype(np.float32) / 32768
    return x if x.size else None


def run(rec: Path) -> dict:
    f = rec / "asr.json"
    if f.exists():
        hit = json.loads(f.read_text(encoding="utf-8"))
        if hit.get("model") == C.ASR_MODEL and hit.get("version") == VERSION:
            return hit
    sound = audio(rec)
    if sound is None:
        hit = {"model": C.ASR_MODEL, "version": VERSION, "language": None, "segments": []}
    else:
        segs, info = model().transcribe(sound, language=C.ASR_LANGUAGE, vad_filter=True,
                                        beam_size=5, condition_on_previous_text=False)
        segments = [{"t0": round(s.start, 2), "t1": round(s.end, 2), "text": s.text.strip()}
                    for s in segs if s.text.strip() and not (s.no_speech_prob > 0.6 and s.avg_logprob < -1.0)]
        hit = {"model": C.ASR_MODEL, "version": VERSION, "device": _device, "language": info.language,
               "language_probability": round(info.language_probability, 3), "segments": segments,
               "translated": info.language == "en" or not segments}
    f.write_text(json.dumps(hit, indent=1, ensure_ascii=False), encoding="utf-8")
    return hit


def translate(rec: Path) -> dict:
    """English for speech in another language (field `en` per segment), by the local LLM. Run after
    release(), so Whisper and the LLM don't share the GPU."""
    f = rec / "asr.json"
    hit = json.loads(f.read_text(encoding="utf-8"))
    if hit.get("translated", True):
        return hit
    for s, en in zip(hit["segments"], _translate([s["text"] for s in hit["segments"]], hit["language"])):
        s["en"] = en
    hit["translated"] = True
    f.write_text(json.dumps(hit, indent=1, ensure_ascii=False), encoding="utf-8")
    return hit
