"""Audio assembler, loudness normalizer, verifier, and manifest writer for W-VICE 560 AM."""

from __future__ import annotations

import hashlib
import json
import re
import subprocess
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from pydub import AudioSegment

from .config import AUDIO_SPEC, OUTPUT_DIR, STATION, VOICE_PROFILES
from .script_agent import HourScript, build_highlight_reel_utterances, build_hour_script
from .sound_design import (
    SAMPLE_RATE,
    make_looping_bed,
    make_news_stinger,
    make_station_id_jingle,
    make_sweeper,
)
from .tts_engine import CachedTTSEngine, Utterance


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def probe_audio(path: Path) -> dict[str, Any]:
    """Inspect duration, bitrate, sample rate, and channels via ffprobe."""
    cmd = [
        "ffprobe",
        "-v",
        "error",
        "-show_entries",
        "format=duration,bit_rate,size:stream=sample_rate,channels,codec_name",
        "-of",
        "json",
        str(path),
    ]
    res = subprocess.run(cmd, check=True, capture_output=True, text=True)
    data = json.loads(res.stdout)
    fmt = data.get("format", {})
    stream = (data.get("streams") or [{}])[0]
    return {
        "duration_s": round(float(fmt.get("duration", 0.0)), 3),
        "bit_rate": int(fmt.get("bit_rate", 0)),
        "size_bytes": int(fmt.get("size", path.stat().st_size)),
        "sample_rate": int(stream.get("sample_rate", 0)),
        "channels": int(stream.get("channels", 0)),
        "codec": stream.get("codec_name", ""),
    }


def detect_silence(path: Path, noise_db: float = -45.0, min_duration_s: float = 2.5) -> list[dict[str, float]]:
    """Detect any unwanted dead-air gaps longer than min_duration_s."""
    cmd = [
        "ffmpeg",
        "-hide_banner",
        "-i",
        str(path),
        "-af",
        f"silencedetect=noise={noise_db}dB:d={min_duration_s}",
        "-f",
        "null",
        "-",
    ]
    res = subprocess.run(cmd, check=False, capture_output=True, text=True)
    gaps: list[dict[str, float]] = []
    cur_start: float | None = None
    for line in res.stderr.splitlines():
        m_start = re.search(r"silence_start:\s*([0-9.]+)", line)
        if m_start:
            cur_start = float(m_start.group(1))
        m_end = re.search(r"silence_end:\s*([0-9.]+)\s*\|\s*silence_duration:\s*([0-9.]+)", line)
        if m_end:
            gaps.append(
                {
                    "start_s": cur_start if cur_start is not None else 0.0,
                    "end_s": float(m_end.group(1)),
                    "duration_s": float(m_end.group(2)),
                }
            )
            cur_start = None
    return gaps


def measure_loudness(path: Path) -> dict[str, float]:
    """Measure integrated LUFS, true peak (dBTP), and LRA via ffmpeg loudnorm analysis."""
    cmd = [
        "ffmpeg",
        "-hide_banner",
        "-i",
        str(path),
        "-af",
        "loudnorm=I=-16:TP=-1.5:LRA=7:print_format=json",
        "-f",
        "null",
        "-",
    ]
    res = subprocess.run(cmd, check=False, capture_output=True, text=True)
    match = re.search(r'\{[^{}]*"input_i"[^{}]*\}', res.stderr, re.DOTALL)
    if not match:
        return {}
    raw = json.loads(match.group(0))
    return {
        "input_i": float(raw["input_i"]),
        "input_tp": float(raw["input_tp"]),
        "input_lra": float(raw["input_lra"]),
        "input_thresh": float(raw["input_thresh"]),
        "target_offset": float(raw["target_offset"]),
    }


def _master_broadcast_mp3(raw_wav: Path, out_mp3: Path) -> dict[str, float]:
    """Apply subtle AM broadcast voice chain + two-pass EBU R128 loudness normalization to MP3."""
    out_mp3.parent.mkdir(parents=True, exist_ok=True)

    # Pass 1: apply subtle AM warmth/compression into intermediate WAV, then measure loudnorm
    am_chain = (
        "highpass=f=85,"
        "lowpass=f=11200,"
        "equalizer=f=2800:width_type=o:width=1.4:g=1.8,"
        "acompressor=threshold=-18dB:ratio=2.8:attack=10:release=120:makeup=2"
    )
    with tempfile.TemporaryDirectory() as td:
        processed_wav = Path(td) / "processed.wav"
        subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                str(raw_wav),
                "-af",
                am_chain,
                "-ar",
                str(AUDIO_SPEC["sample_rate"]),
                "-ac",
                str(AUDIO_SPEC["channels"]),
                str(processed_wav),
            ],
            check=True,
        )

        stats = measure_loudness(processed_wav)
        ln_filter = (
            f"loudnorm=I={AUDIO_SPEC['target_lufs']}:TP={AUDIO_SPEC['target_tp']}:LRA={AUDIO_SPEC['target_lra']}"
            f":measured_I={stats['input_i']}:measured_TP={stats['input_tp']}"
            f":measured_LRA={stats['input_lra']}:measured_thresh={stats['input_thresh']}"
            f":offset={stats['target_offset']}:linear=true:print_format=summary"
        )
        subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                str(processed_wav),
                "-af",
                ln_filter,
                "-ar",
                str(AUDIO_SPEC["sample_rate"]),
                "-ac",
                str(AUDIO_SPEC["channels"]),
                "-b:a",
                AUDIO_SPEC["mp3_bitrate"],
                "-codec:a",
                "libmp3lame",
                str(out_mp3),
            ],
            check=True,
        )

    return measure_loudness(out_mp3)


def _load_clip(path: Path) -> AudioSegment:
    seg = AudioSegment.from_file(path)
    if seg.frame_rate != SAMPLE_RATE:
        seg = seg.set_frame_rate(SAMPLE_RATE)
    if seg.channels != 2:
        seg = seg.set_channels(2)
    return seg


def _join_utterances(utterances: list[Utterance], clip_paths: list[Path]) -> AudioSegment:
    combined = AudioSegment.empty()
    for utt, path in zip(utterances, clip_paths):
        clip = _load_clip(path)
        combined += clip
        if utt.pause_after_ms > 0:
            combined += AudioSegment.silent(duration=utt.pause_after_ms, frame_rate=SAMPLE_RATE)
    return combined


def _mix_under_bed(voice: AudioSegment, bed_type: str, duck_db: float = -22.0) -> AudioSegment:
    if bed_type == "none" or len(voice) == 0:
        return voice
    bed = make_looping_bed(bed_type, len(voice))
    # Match bed gently under voice RMS
    target_dbfs = voice.dBFS + duck_db if voice.dBFS > -60 else -36.0
    gain = target_dbfs - bed.dBFS if bed.dBFS > -80 else -18.0
    bed = bed.apply_gain(gain)
    return voice.overlay(bed)


def render_hour(
    hour_num: int,
    output_dir: Path = OUTPUT_DIR,
    tts_engine: CachedTTSEngine | None = None,
) -> dict[str, Any]:
    """Synthesize, mix, master, verify, and manifest one full W-VICE 560 AM hour."""
    output_dir = Path(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)
    engine = tts_engine or CachedTTSEngine()

    script: HourScript = build_hour_script(hour_num)
    all_utts = script.all_utterances
    clip_paths = engine.synthesize_sync(all_utts)

    # Pre-generate original sound design elements
    jingle = make_station_id_jingle()
    sweeper = make_sweeper()
    news_stinger = make_news_stinger()

    master = AudioSegment.empty()
    segment_manifest: list[dict[str, Any]] = []
    cursor = 0

    for seg_script in script.segments:
        n_lines = len(seg_script.utterances)
        seg_clips = clip_paths[cursor : cursor + n_lines]
        cursor += n_lines

        start_ms = len(master)
        voice_audio = _join_utterances(list(seg_script.utterances), seg_clips)
        slot = seg_script.slot

        if slot.slot_id == "station_open":
            mixed = jingle + _mix_under_bed(voice_audio, "talk_intro", duck_db=-23.0)
        elif slot.slot_id == "news_traffic_weather":
            mixed = news_stinger + _mix_under_bed(voice_audio, "news", duck_db=-23.0)
        elif slot.slot_id in ("commercial_break_1", "commercial_break_2"):
            mixed = sweeper + _mix_under_bed(voice_audio, "commercial", duck_db=-21.0) + sweeper
        elif slot.slot_id == "closing_mailbag":
            # Add subtle closing music bed under the final 75 seconds of the hour
            bed_tail_ms = min(75_000, len(voice_audio))
            head = voice_audio[:-bed_tail_ms] if len(voice_audio) > bed_tail_ms else AudioSegment.empty()
            tail = voice_audio[-bed_tail_ms:]
            mixed = sweeper + head + _mix_under_bed(tail, "closing", duck_db=-22.0) + sweeper
        else:
            mixed = sweeper + voice_audio

        master += mixed
        end_ms = len(master)
        segment_manifest.append(
            {
                "slot_id": slot.slot_id,
                "minute_mark": slot.minute_mark,
                "title": slot.title,
                "start_s": round(start_ms / 1000.0, 2),
                "end_s": round(end_ms / 1000.0, 2),
                "duration_s": round((end_ms - start_ms) / 1000.0, 2),
                "word_count": seg_script.word_count,
                "ad_brands": list(seg_script.ad_brands),
            }
        )

    out_mp3 = output_dir / f"hour_{hour_num:02d}.mp3"
    with tempfile.TemporaryDirectory() as td:
        raw_wav = Path(td) / f"hour_{hour_num:02d}_raw.wav"
        master.export(raw_wav, format="wav")
        loudness = _master_broadcast_mp3(raw_wav, out_mp3)

    probe = probe_audio(out_mp3)
    silences = detect_silence(out_mp3, noise_db=-45.0, min_duration_s=2.5)
    file_hash = sha256_file(out_mp3)

    manifest = {
        "station": STATION,
        "hour_num": hour_num,
        "title": script.title,
        "summary": script.summary,
        "rendered_at_utc": datetime.now(timezone.utc).isoformat(),
        "audio_file": out_mp3.name,
        "sha256": file_hash,
        "tts_backend": engine.backend.name,
        "voices": {k: v.edge_voice for k, v in VOICE_PROFILES.items()},
        "probe": probe,
        "loudness": loudness,
        "silence_gaps_over_2_5s": silences,
        "total_words": script.total_words,
        "ad_brands": script.all_ad_brands,
        "segments": segment_manifest,
    }

    manifest_path = output_dir / f"hour_{hour_num:02d}.manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    return manifest


def render_highlight_reel(
    output_dir: Path = OUTPUT_DIR,
    tts_engine: CachedTTSEngine | None = None,
) -> dict[str, Any]:
    """Render a crisp ~2-3 minute highlight reel for quick founder review."""
    output_dir = Path(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)
    engine = tts_engine or CachedTTSEngine()

    sections = build_highlight_reel_utterances()
    flat_utts = [u for _, lines in sections for u in lines]
    clip_paths = engine.synthesize_sync(flat_utts)

    jingle = make_station_id_jingle()
    sweeper = make_sweeper()
    news_stinger = make_news_stinger()

    master = AudioSegment.empty()
    cursor = 0
    for sec_id, lines in sections:
        clips = clip_paths[cursor : cursor + len(lines)]
        cursor += len(lines)
        voice = _join_utterances(lines, clips)
        if sec_id == "station_open":
            master += jingle + _mix_under_bed(voice, "talk_intro", duck_db=-23.0)
        elif sec_id == "news_sample":
            master += news_stinger + _mix_under_bed(voice, "news", duck_db=-23.0)
        elif sec_id.startswith("ad_"):
            master += sweeper + _mix_under_bed(voice, "commercial", duck_db=-21.0)
        elif sec_id == "outro":
            master += sweeper + _mix_under_bed(voice, "closing", duck_db=-22.0) + jingle
        else:
            master += sweeper + voice

    out_mp3 = output_dir / "w-vice-highlight-reel.mp3"
    with tempfile.TemporaryDirectory() as td:
        raw_wav = Path(td) / "highlight_raw.wav"
        master.export(raw_wav, format="wav")
        loudness = _master_broadcast_mp3(raw_wav, out_mp3)

    probe = probe_audio(out_mp3)
    silences = detect_silence(out_mp3, noise_db=-45.0, min_duration_s=2.5)
    manifest = {
        "station": STATION,
        "type": "highlight_reel",
        "rendered_at_utc": datetime.now(timezone.utc).isoformat(),
        "audio_file": out_mp3.name,
        "sha256": sha256_file(out_mp3),
        "probe": probe,
        "loudness": loudness,
        "silence_gaps_over_2_5s": silences,
    }
    (output_dir / "w-vice-highlight-reel.manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    return manifest
