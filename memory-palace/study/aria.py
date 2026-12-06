"""Aria Gen 1 recording (.vrs) -> what the study keeps of it, in interim/<pid>/rec/<id>/:

    meta.json   start time (unix), duration, device, profile, streams
    video.mp4   RGB camera, upright, 360 px square at 5 fps, with the microphones mixed to mono (AAC 32 kbps)
    audio.wav   the same audio, 16 kHz mono, for speech-to-text
    motion.json head motion per second from the right IMU: rotation speed (rad/s) and acceleration spread (m/s²)

Clock: the .vrs metadata has the recording's wall-clock start (start_time_epoch_sec, whole seconds);
every stream is placed relative to the earliest sample in the file. Good to about a second, which is
far below the 30 s bins the app uses.

Needs projectaria-tools (pip install "projectaria-tools==1.7.1" on Windows; any recent version elsewhere).
"""

from __future__ import annotations

import json
import subprocess
import tempfile
from pathlib import Path

import numpy as np

from . import config as C


def _provider(vrs: Path):
    from projectaria_tools.core import data_provider

    p = data_provider.create_vrs_data_provider(str(vrs))
    if p is None:
        raise RuntimeError(f"{vrs.name}: not a readable Aria recording")
    return p


def _source(vrs: Path) -> dict:
    return {"file": vrs.name, "bytes": vrs.stat().st_size}


def _audio(p, streams: dict, t0: int, t1: int) -> tuple[np.ndarray, int] | tuple[None, int]:
    """All microphones mixed to mono float32, placed on a grid that starts at t0 (gaps stay silent)."""
    from projectaria_tools.core.sensor_data import TimeDomain  # noqa: F401

    sid = streams.get("mic")
    if sid is None:
        return None, 48000
    cfg = p.get_audio_configuration(sid)
    rate, nch = int(cfg.sample_rate), int(cfg.num_channels)
    out = np.zeros(int((t1 - t0) / 1e9 * rate) + rate, dtype=np.float32)
    for i in range(p.get_num_data(sid)):
        a, rec = p.get_audio_data_by_index(sid, i)
        x = np.asarray(a.data, dtype=np.int32)
        if x.size < nch:
            continue
        mono = x[: x.size // nch * nch].reshape(-1, nch).astype(np.float32).mean(1) / 2**31
        k = int(round((rec.capture_timestamps_ns[0] - t0) / 1e9 * rate))
        if k < 0:
            mono, k = mono[-k:], 0
        n = min(len(mono), len(out) - k)
        if n > 0:
            out[k:k + n] = mono[:n]
    return out[: int((t1 - t0) / 1e9 * rate)], rate


def _motion(p, streams: dict, t0: int, seconds: int) -> dict:
    sid = streams.get("imu-right") or streams.get("imu-left")
    rot = [[] for _ in range(seconds)]
    acc = [[] for _ in range(seconds)]
    if sid is not None:
        for i in range(0, p.get_num_data(sid), C.MOTION_IMU_STEP):
            d = p.get_imu_data_by_index(sid, i)
            s = int((d.capture_timestamp_ns - t0) // 1_000_000_000)
            if 0 <= s < seconds:
                rot[s].append(float(np.linalg.norm(d.gyro_radsec)))
                acc[s].append(float(np.linalg.norm(d.accel_msec2)))
    return {
        "head_rotation_rad_s": [round(float(np.mean(r)), 4) if r else None for r in rot],
        "head_accel_sd_m_s2": [round(float(np.std(a)), 4) if len(a) > 5 else None for a in acc],
    }


def convert(vrs: Path, out: Path, force: bool = False) -> dict:
    """Convert one recording; skipped when out/meta.json already describes this file."""
    from projectaria_tools.core.sensor_data import TimeDomain, TimeQueryOptions

    meta_f = out / "meta.json"
    if meta_f.exists() and not force:
        meta = json.loads(meta_f.read_text(encoding="utf-8"))
        if meta.get("source") == _source(vrs) and (out / "video.mp4").exists():
            return meta
    out.mkdir(parents=True, exist_ok=True)
    p = _provider(vrs)
    md = p.get_metadata()
    streams = {p.get_label_from_stream_id(s): s for s in p.get_all_streams()}
    rgb = streams.get("camera-rgb")
    if rgb is None or p.get_num_data(rgb) == 0:
        raise RuntimeError(f"{vrs.name}: no RGB camera stream (recording profile without the RGB camera?)")
    first = min(p.get_first_time_ns(s, TimeDomain.DEVICE_TIME) for s in streams.values() if p.get_num_data(s))
    t0, t1 = p.get_first_time_ns(rgb, TimeDomain.DEVICE_TIME), p.get_last_time_ns(rgb, TimeDomain.DEVICE_TIME)
    seconds = int((t1 - t0) // 1_000_000_000) + 1
    if md.start_time_epoch_sec:
        start_unix, clock = md.start_time_epoch_sec + (t0 - first) / 1e9, "vrs start_time_epoch_sec"
    else:  # no wall clock in the file: fall back to the file's modification time, marked as approximate
        start_unix, clock = vrs.stat().st_mtime - (t1 - first) / 1e9, "file modification time (approximate)"

    # Audio first: the video is muxed with it.
    audio, rate = _audio(p, streams, t0, t1)
    ff = C.ffmpeg()
    with tempfile.TemporaryDirectory() as tmp:
        if audio is not None:
            raw = Path(tmp) / "audio.f32"
            audio.tofile(raw)
            subprocess.run([ff, "-v", "error", "-y", "-f", "f32le", "-ar", str(rate), "-ac", "1", "-i", str(raw),
                            "-ar", str(C.AUDIO_RATE), "-c:a", "pcm_s16le", str(out / "audio.wav")], check=True)
        # Video: frames on a fixed grid (closest camera frame to each tick), halved before the pipe.
        native = (p.get_num_data(rgb) - 1) / max((t1 - t0) / 1e9, 1e-9)
        fps = min(C.VIDEO["fps"], max(1, round(native)))
        img0 = p.get_image_data_by_index(rgb, 0)[0].to_numpy_array()[::2, ::2]
        h, w = img0.shape[:2]
        pix = "rgb24" if img0.ndim == 3 else "gray"
        size = C.VIDEO["size"]
        cmd = [ff, "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", pix, "-s", f"{w}x{h}", "-r", str(fps), "-i", "pipe:0"]
        if audio is not None:
            cmd += ["-i", str(out / "audio.wav"), "-c:a", "aac", "-b:a", f"{C.VIDEO['audio_kbps']}k", "-ac", "1"]
        cmd += ["-vf", f"transpose=1,scale={size}:{size}:flags=area", "-c:v", "libx264", "-preset", "veryfast",
                "-crf", str(C.VIDEO["crf"]), "-pix_fmt", "yuv420p", "-movflags", "+faststart",
                "-t", f"{(t1 - t0) / 1e9:.2f}", str(out / "video.mp4")]
        proc = subprocess.Popen(cmd, stdin=subprocess.PIPE)
        last, frame = -1, None
        for k in range(int((t1 - t0) / 1e9 * fps) + 1):
            idx = p.get_index_by_time_ns(rgb, t0 + int(k * 1e9 / fps), TimeDomain.DEVICE_TIME, TimeQueryOptions.CLOSEST)
            if idx != last:
                frame = np.ascontiguousarray(p.get_image_data_by_index(rgb, idx)[0].to_numpy_array()[::2, ::2])
                last = idx
            proc.stdin.write(frame.tobytes())
        proc.stdin.close()
        if proc.wait() != 0:
            raise RuntimeError(f"{vrs.name}: video encoding failed")

    motion = _motion(p, streams, t0, seconds)
    (out / "motion.json").write_text(json.dumps(motion, separators=(",", ":")), encoding="utf-8")
    meta = {
        "id": out.name,
        "source": _source(vrs),
        "start_unix": round(start_unix, 3),
        "duration_s": round((t1 - t0) / 1e9, 2),
        "clock": clock,
        "device": {"kind": "aria-gen1", "serial": md.device_serial, "profile": md.recording_profile},
        "streams": {label: p.get_num_data(s) for label, s in streams.items()},
        "video": {"fps": fps, "size": size, "native_fps": round(native, 2)},
        "has_audio": audio is not None,
    }
    meta_f.write_text(json.dumps(meta, indent=1), encoding="utf-8")
    return meta


def recordings(pid: str) -> list[Path]:
    """The participant's .vrs files, oldest first."""
    d = C.participant_dirs(pid)["aria"]
    return sorted(d.glob("*.vrs"), key=lambda f: f.stat().st_mtime) if d.exists() else []
