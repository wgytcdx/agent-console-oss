#!/usr/bin/env python3
"""
Jarvis Local MLX Voice-Cloning Worker (Zero-Cloud, On-Demand, Apple Silicon MLX).

Protocol (NDJSON over stdin/stdout):
  Startup -> stdout: {"ready": true, "model_id": "...", "sample_rate": 24000, "load_ms": 4012, "styles": [...]}
  Request <- stdin : {"id": "req-1", "text": "...", "style": "briefing"}
  Reply   -> stdout: {"id": "req-1", "ok": true, "wav_b64": "...", "sample_rate": 24000, "duration_ms": 3420, "generation_ms": 4810, "style": "briefing"}
"""

import base64
import io
import json
import os
import re
import sys
import time
import traceback
import warnings

warnings.filterwarnings("ignore")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
os.environ.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")

import mlx.core as mx
import numpy as np
import soundfile as sf


STYLE_FILES = {
    "neutral": "ref-01-neutral.wav",
    "warm": "ref-02-warm.wav",
    "briefing": "ref-03-briefing.wav",
    "playful": "ref-04-playful.wav",
}

STYLE_DEFAULT_TEXTS = {
    "neutral": "自然，我是 Alice。灯还亮着，你慢慢说，我都在听。",
    "warm": "今天辛苦了。先喝口热水，休息一下，剩下的事情我们一件一件来。",
    "briefing": "先说结论，任务已经完成。证据和下一步我都整理好了，你看一眼就行。",
    "playful": "好啦，别皱眉了。你笑一下，我就把刚才那件小事原谅你。",
}

CJK_RE = re.compile(r"[\u4e00-\u9fff]")


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def load_reference_catalog(voice_dir):
    texts_by_stem = {}
    texts_file = os.path.join(voice_dir, "texts.txt")
    if os.path.isfile(texts_file):
        with open(texts_file, "r", encoding="utf-8") as fh:
            for line in fh:
                raw = line.strip()
                if not raw or "|" not in raw:
                    continue
                stem, transcript = raw.split("|", 1)
                stem = stem.strip()
                transcript = transcript.strip()
                if stem and transcript:
                    texts_by_stem[stem] = transcript

    catalog = {}
    for style, filename in STYLE_FILES.items():
        wav_path = os.path.join(voice_dir, filename)
        if not os.path.isfile(wav_path):
            continue
        stem = os.path.splitext(filename)[0]
        ref_text = texts_by_stem.get(stem, STYLE_DEFAULT_TEXTS.get(style, ""))
        arr, sr = sf.read(wav_path, dtype="float32")
        if arr.ndim > 1:
            arr = arr.mean(axis=1)
        catalog[style] = {
            "wav_path": wav_path,
            "ref_text": ref_text,
            "audio_mx": mx.array(arr.astype(np.float32)),
            "sample_rate": int(sr),
        }
    return catalog


def polish_audio(audio: np.ndarray, sr: int) -> np.ndarray:
    if audio.size == 0:
        return audio
    audio = np.nan_to_num(audio.astype(np.float32), nan=0.0, posinf=0.0, neginf=0.0)
    # Trim excess leading/trailing silence (< -46 dB) while preserving 40ms natural breath cushion
    thresh = 0.005
    non_silent = np.flatnonzero(np.abs(audio) > thresh)
    if non_silent.size > 0:
        pad = int(sr * 0.04)
        start = max(0, int(non_silent[0]) - pad)
        end = min(audio.size, int(non_silent[-1]) + pad)
        audio = audio[start:end]
    # Gentle RMS loudness normalization targeting ~-16 dBFS with -1 dBFS hard peak limiter
    rms = float(np.sqrt(np.mean(audio ** 2))) if audio.size > 0 else 0.0
    if rms > 1e-4:
        target_rms = 0.155
        gain = min(2.4, max(0.45, target_rms / rms))
        audio = audio * gain
    peak = float(np.max(np.abs(audio))) if audio.size > 0 else 0.0
    if peak > 0.89:
        audio = audio * (0.89 / peak)
    return audio


def main():
    voice_dir = os.path.expanduser(
        os.environ.get("JARVIS_TTS_VOICE_DIR", "~/.jarvis/voices/alice-lily")
    )
    model_id = os.environ.get(
        "JARVIS_TTS_MODEL_ID", "mlx-community/Qwen3-TTS-12Hz-0.6B-Base-8bit"
    )

    # Prefer offline cache if snapshot already exists locally so reloads take ~4s with zero network calls
    hf_cache_dir = os.path.expanduser(
        "~/.cache/huggingface/hub/models--" + model_id.replace("/", "--")
    )
    if os.path.isdir(os.path.join(hf_cache_dir, "snapshots")):
        os.environ["HF_HUB_OFFLINE"] = "1"

    try:
        catalog = load_reference_catalog(voice_dir)
        if not catalog:
            emit({"ready": False, "error": f"No reference wav found in {voice_dir}"})
            sys.exit(2)

        t0 = time.perf_counter()
        from mlx_audio.tts.utils import load_model

        model = load_model(model_id)
        sample_rate = int(getattr(model, "sample_rate", 24000))
        load_ms = int((time.perf_counter() - t0) * 1000)

        emit(
            {
                "ready": True,
                "model_id": model_id,
                "sample_rate": sample_rate,
                "load_ms": load_ms,
                "styles": sorted(catalog.keys()),
            }
        )
    except Exception as exc:
        emit({"ready": False, "error": str(exc), "trace": traceback.format_exc()[-800:]})
        sys.exit(1)

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            if req.get("cmd") == "ping":
                emit({"id": req_id, "ok": True, "pong": True})
                continue
            if req.get("cmd") == "shutdown":
                emit({"id": req_id, "ok": True, "bye": True})
                break

            text = str(req.get("text") or "").strip()
            if not text:
                emit({"id": req_id, "ok": False, "error": "empty text"})
                continue

            style = str(req.get("style") or "briefing").strip().lower()
            if style not in catalog:
                style = "briefing" if "briefing" in catalog else next(iter(catalog.keys()))
            ref = catalog[style]

            lang_code = "chinese" if CJK_RE.search(text) else "auto"
            t_gen = time.perf_counter()
            chunks = []
            out_sr = sample_rate
            for result in model.generate(
                text=text,
                ref_audio=ref["audio_mx"],
                ref_text=ref["ref_text"],
                lang_code=lang_code,
                stream=False,
                verbose=False,
            ):
                arr = np.asarray(result.audio, dtype=np.float32)
                if arr.ndim > 1:
                    arr = arr.reshape(-1)
                if arr.size > 0:
                    chunks.append(arr)
                out_sr = int(getattr(result, "sample_rate", out_sr))

            if not chunks:
                emit({"id": req_id, "ok": False, "error": "empty audio output"})
                continue

            audio = polish_audio(np.concatenate(chunks), out_sr)
            buf = io.BytesIO()
            sf.write(buf, audio, out_sr, format="WAV", subtype="PCM_16")
            wav_bytes = buf.getvalue()
            gen_ms = int((time.perf_counter() - t_gen) * 1000)
            dur_ms = int((len(audio) / float(out_sr)) * 1000) if out_sr > 0 else 0

            emit(
                {
                    "id": req_id,
                    "ok": True,
                    "style": style,
                    "sample_rate": out_sr,
                    "duration_ms": dur_ms,
                    "generation_ms": gen_ms,
                    "wav_b64": base64.b64encode(wav_bytes).decode("ascii"),
                }
            )
        except Exception as exc:
            emit({"id": req_id, "ok": False, "error": str(exc)})


if __name__ == "__main__":
    main()
