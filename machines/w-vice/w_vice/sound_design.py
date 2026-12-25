"""Original procedural AM broadcast sound design (jingles, sweepers, beds) via numpy/scipy."""

from __future__ import annotations

import numpy as np
from pydub import AudioSegment
from scipy.signal import butter, sosfilt

SAMPLE_RATE = 44100


def _to_segment(stereo: np.ndarray, sample_rate: int = SAMPLE_RATE) -> AudioSegment:
    """Convert float32 stereo array (-1.0..1.0) to a pydub AudioSegment."""
    clipped = np.clip(stereo, -0.98, 0.98)
    pcm = (clipped * 32767.0).astype(np.int16)
    interleaved = pcm.reshape(-1)
    return AudioSegment(
        data=interleaved.tobytes(),
        sample_width=2,
        frame_rate=sample_rate,
        channels=2,
    )


def _lowpass(signal: np.ndarray, cutoff_hz: float, order: int = 4) -> np.ndarray:
    sos = butter(order, cutoff_hz / (SAMPLE_RATE / 2.0), btype="low", output="sos")
    return sosfilt(sos, signal)


def _bandpass(signal: np.ndarray, low_hz: float, high_hz: float, order: int = 3) -> np.ndarray:
    sos = butter(order, [low_hz / (SAMPLE_RATE / 2.0), high_hz / (SAMPLE_RATE / 2.0)], btype="band", output="sos")
    return sosfilt(sos, signal)


def _adsr(length: int, attack_s: float, decay_s: float, sustain: float, release_s: float) -> np.ndarray:
    a = min(int(attack_s * SAMPLE_RATE), length)
    d = min(int(decay_s * SAMPLE_RATE), max(0, length - a))
    r = min(int(release_s * SAMPLE_RATE), max(0, length - a - d))
    s = max(0, length - a - d - r)
    parts = [
        np.linspace(0.0, 1.0, a, endpoint=False),
        np.linspace(1.0, sustain, d, endpoint=False),
        np.full(s, sustain),
        np.linspace(sustain, 0.0, r, endpoint=True),
    ]
    return np.concatenate(parts)


def make_station_id_jingle() -> AudioSegment:
    """Punchy 4.8-second original AM broadcast station ID fanfare."""
    dur = 4.8
    n = int(dur * SAMPLE_RATE)
    left = np.zeros(n, dtype=np.float64)
    right = np.zeros(n, dtype=np.float64)

    # Classic AM radio dial sweep burst (0.0 - 0.8s)
    rng = np.random.default_rng(560)
    noise = rng.normal(0.0, 0.35, int(0.85 * SAMPLE_RATE))
    sweep = _bandpass(noise, 600.0, 3200.0) * _adsr(len(noise), 0.05, 0.2, 0.5, 0.4)
    left[: len(sweep)] += sweep * 0.35
    right[: len(sweep)] += sweep * 0.35

    # 4-note brassy synth fanfare: D4 -> F4 -> A4 -> D5
    notes = [
        (0.45, 0.45, 293.66),
        (0.95, 0.45, 349.23),
        (1.45, 0.55, 440.00),
        (2.05, 2.35, 587.33),
    ]
    for start, length, freq in notes:
        i0 = int(start * SAMPLE_RATE)
        ln = min(int(length * SAMPLE_RATE), n - i0)
        tt = np.linspace(0.0, ln / SAMPLE_RATE, ln, endpoint=False)
        env = _adsr(ln, 0.015, 0.12, 0.72, min(0.45, length * 0.4))
        tone = (
            0.55 * np.sin(2 * np.pi * freq * tt)
            + 0.25 * np.sin(2 * np.pi * freq * 2.0 * tt)
            + 0.12 * np.sin(2 * np.pi * freq * 3.0 * tt)
            + 0.20 * np.sin(2 * np.pi * (freq * 0.5) * tt)
        )
        tone = _lowpass(tone, 2800.0) * env * 0.32
        left[i0 : i0 + ln] += tone
        right[i0 : i0 + ln] += tone * 0.95

    # Final warm major-9th sustain chord (D3 + A3 + E4 + F#4)
    i0 = int(2.05 * SAMPLE_RATE)
    ln = n - i0
    tt = np.linspace(0.0, ln / SAMPLE_RATE, ln, endpoint=False)
    env = _adsr(ln, 0.04, 0.3, 0.65, 1.1)
    chord = sum(np.sin(2 * np.pi * f * tt) for f in (146.83, 220.0, 329.63, 369.99)) / 4.0
    chord = _lowpass(chord, 2200.0) * env * 0.28
    left[i0:] += chord
    right[i0:] += chord

    stereo = np.stack([left, right], axis=1)
    return _to_segment(stereo)


def make_sweeper() -> AudioSegment:
    """Fast 1.5-second segment transition sweeper with radio whoosh + two-tone chime."""
    dur = 1.5
    n = int(dur * SAMPLE_RATE)
    left = np.zeros(n, dtype=np.float64)
    right = np.zeros(n, dtype=np.float64)

    rng = np.random.default_rng(5601)
    noise = rng.normal(0.0, 0.35, n)
    whoosh = _bandpass(noise, 500.0, 2600.0) * _adsr(n, 0.12, 0.35, 0.3, 0.7)
    left += whoosh * 0.28
    right += whoosh * 0.28

    for start, freq in ((0.22, 523.25), (0.48, 783.99)):
        i0 = int(start * SAMPLE_RATE)
        ln = min(int(0.65 * SAMPLE_RATE), n - i0)
        tt = np.linspace(0.0, ln / SAMPLE_RATE, ln, endpoint=False)
        env = _adsr(ln, 0.01, 0.15, 0.4, 0.35)
        chime = (0.7 * np.sin(2 * np.pi * freq * tt) + 0.3 * np.sin(2 * np.pi * freq * 2 * tt)) * env * 0.28
        left[i0 : i0 + ln] += chime
        right[i0 : i0 + ln] += chime

    return _to_segment(np.stack([left, right], axis=1))


def make_news_stinger() -> AudioSegment:
    """Urgent 2.2-second AM newsroom teletype + brass pulse stinger."""
    dur = 2.2
    n = int(dur * SAMPLE_RATE)
    left = np.zeros(n, dtype=np.float64)
    right = np.zeros(n, dtype=np.float64)

    # Rapid teletype clicks (12 Hz)
    for k in range(20):
        i0 = int((0.05 + k * 0.085) * SAMPLE_RATE)
        ln = min(int(0.025 * SAMPLE_RATE), n - i0)
        if ln <= 0:
            break
        tt = np.linspace(0.0, ln / SAMPLE_RATE, ln, endpoint=False)
        click = np.sin(2 * np.pi * 1650.0 * tt) * np.exp(-tt * 140.0) * 0.22
        left[i0 : i0 + ln] += click
        right[i0 : i0 + ln] += click

    # Newsroom 3-pulse accent (A3 -> A3 -> E4)
    for start, length, freq in ((0.15, 0.22, 220.0), (0.45, 0.22, 220.0), (0.78, 1.2, 329.63)):
        i0 = int(start * SAMPLE_RATE)
        ln = min(int(length * SAMPLE_RATE), n - i0)
        tt = np.linspace(0.0, ln / SAMPLE_RATE, ln, endpoint=False)
        env = _adsr(ln, 0.01, 0.08, 0.6, min(0.35, length * 0.45))
        tone = _lowpass(np.sin(2 * np.pi * freq * tt) + 0.4 * np.sin(2 * np.pi * freq * 2 * tt), 2400.0)
        tone = tone * env * 0.28
        left[i0 : i0 + ln] += tone
        right[i0 : i0 + ln] += tone

    return _to_segment(np.stack([left, right], axis=1))


def make_looping_bed(bed_type: str, duration_ms: int) -> AudioSegment:
    """Create a subtle, loopable music/rhythm bed sized exactly to duration_ms."""
    if duration_ms <= 0 or bed_type == "none":
        return AudioSegment.silent(duration=max(0, duration_ms), frame_rate=SAMPLE_RATE)

    tile_s = 8.0
    n = int(tile_s * SAMPLE_RATE)
    t = np.linspace(0.0, tile_s, n, endpoint=False)

    if bed_type == "news":
        beat_env = 0.5 + 0.5 * np.sin(2 * np.pi * 2.0 * t)
        pulse = np.sin(2 * np.pi * 110.0 * t) * (beat_env ** 4) * 0.22
        tick = np.sin(2 * np.pi * 880.0 * t) * ((0.5 + 0.5 * np.sin(2 * np.pi * 4.0 * t)) ** 16) * 0.06
        pad = (np.sin(2 * np.pi * 220.0 * t) + 0.5 * np.sin(2 * np.pi * 329.63 * t)) * 0.07
        mono = _lowpass(pulse + tick + pad, 1600.0)
    elif bed_type == "commercial":
        chord_freqs = [
            (0.0, 2.0, (130.81, 261.63, 329.63, 392.0)),   # C
            (2.0, 4.0, (110.00, 220.00, 261.63, 329.63)),  # Am
            (4.0, 6.0, (87.31, 174.61, 220.00, 261.63)),   # F
            (6.0, 8.0, (98.00, 196.00, 246.94, 293.66)),   # G
        ]
        mono = np.zeros(n, dtype=np.float64)
        for s0, s1, freqs in chord_freqs:
            mask = (t >= s0) & (t < s1)
            tt = t[mask] - s0
            pulse = 0.65 + 0.35 * np.sin(2 * np.pi * 2.0 * tt)
            chord = sum(np.sin(2 * np.pi * f * tt) for f in freqs) / len(freqs)
            mono[mask] = chord * pulse * 0.20
        mono = _lowpass(mono, 1800.0)
    else:
        chord_freqs = [
            (0.0, 4.0, (73.42, 146.83, 220.00, 261.63, 329.63)),  # Dm9
            (4.0, 8.0, (65.41, 130.81, 196.00, 246.94, 293.66)),  # Cmaj9
        ]
        mono = np.zeros(n, dtype=np.float64)
        for s0, s1, freqs in chord_freqs:
            mask = (t >= s0) & (t < s1)
            tt = t[mask] - s0
            swell = 0.75 + 0.25 * np.sin(2 * np.pi * 0.25 * tt)
            chord = sum(np.sin(2 * np.pi * f * tt) for f in freqs) / len(freqs)
            mono[mask] = chord * swell * 0.18
        mono = _lowpass(mono, 1400.0)

    stereo = np.stack([mono, np.roll(mono, 180)], axis=1)
    tile = _to_segment(stereo)

    reps = (duration_ms // len(tile)) + 2
    bed = (tile * reps)[:duration_ms]
    fade = min(600, duration_ms // 4)
    if fade > 10:
        bed = bed.fade_in(fade).fade_out(fade)
    return bed
