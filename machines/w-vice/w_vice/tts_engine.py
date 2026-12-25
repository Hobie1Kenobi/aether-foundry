"""Pluggable TTS synthesis engine for W-VICE 560 AM (edge-tts default + SHA-256 disk cache)."""

from __future__ import annotations

import asyncio
import hashlib
import re
from abc import ABC, abstractmethod
from dataclasses import dataclass
from pathlib import Path

import edge_tts

from .config import CACHE_DIR, VOICE_PROFILES, VoiceProfile


@dataclass(frozen=True)
class Utterance:
    speaker: str
    text: str
    pause_after_ms: int = 240


def sanitize_speech_text(text: str) -> str:
    """Remove stray markdown or stage-direction brackets so TTS reads clean prose."""
    cleaned = re.sub(r"\[[^\]]+\]", " ", text)
    cleaned = re.sub(r"[*_\x60#]+", "", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned


class TTSBackend(ABC):
    """Abstract interface so ElevenLabs, Piper, or Kokoro can be swapped in cleanly."""

    name: str = "abstract"

    @abstractmethod
    async def synthesize_to_file(self, text: str, profile: VoiceProfile, out_path: Path) -> Path:
        """Synthesize text using the given voice profile to out_path (MP3)."""


class EdgeTTSBackend(TTSBackend):
    """Zero-cost Microsoft Neural TTS backend via edge-tts."""

    name: str = "edge-tts"

    def __init__(self, max_retries: int = 5) -> None:
        self.max_retries = max_retries

    async def synthesize_to_file(self, text: str, profile: VoiceProfile, out_path: Path) -> Path:
        out_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = out_path.with_suffix(".tmp.mp3")
        last_err: Exception | None = None

        for attempt in range(1, self.max_retries + 1):
            try:
                communicate = edge_tts.Communicate(
                    text=text,
                    voice=profile.edge_voice,
                    rate=profile.rate,
                    pitch=profile.pitch,
                    volume=profile.volume,
                )
                await communicate.save(str(tmp_path))
                if tmp_path.exists() and tmp_path.stat().st_size > 256:
                    tmp_path.replace(out_path)
                    return out_path
                raise RuntimeError("Empty audio returned by edge-tts")
            except Exception as exc:
                last_err = exc
                if tmp_path.exists():
                    tmp_path.unlink(missing_ok=True)
                await asyncio.sleep(min(1.5 * attempt, 8.0))

        raise RuntimeError(
            f"TTS synthesis failed after {self.max_retries} attempts for voice={profile.edge_voice}: {last_err}"
        )


class CachedTTSEngine:
    """Content-addressed caching + bounded-concurrency batch TTS synthesizer."""

    def __init__(
        self,
        backend: TTSBackend | None = None,
        cache_dir: Path = CACHE_DIR,
        concurrency: int = 6,
    ) -> None:
        self.backend = backend or EdgeTTSBackend()
        self.cache_dir = Path(cache_dir)
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        self.concurrency = concurrency

    def cache_key(self, text: str, profile: VoiceProfile) -> str:
        payload = f"{self.backend.name}|{profile.edge_voice}|{profile.rate}|{profile.pitch}|{profile.volume}|{text}"
        return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:24]

    def cache_path(self, text: str, profile: VoiceProfile) -> Path:
        return self.cache_dir / f"{profile.role}_{self.cache_key(text, profile)}.mp3"

    async def synthesize_utterance(self, utterance: Utterance, sem: asyncio.Semaphore) -> Path:
        profile = VOICE_PROFILES[utterance.speaker]
        clean_text = sanitize_speech_text(utterance.text)
        if not clean_text:
            raise ValueError(f"Empty text after sanitization for speaker={utterance.speaker}")
        target = self.cache_path(clean_text, profile)
        if target.exists() and target.stat().st_size > 256:
            return target
        async with sem:
            if target.exists() and target.stat().st_size > 256:
                return target
            return await self.backend.synthesize_to_file(clean_text, profile, target)

    async def synthesize_batch(self, utterances: list[Utterance]) -> list[Path]:
        sem = asyncio.Semaphore(self.concurrency)
        tasks = [self.synthesize_utterance(u, sem) for u in utterances]
        return await asyncio.gather(*tasks)

    def synthesize_sync(self, utterances: list[Utterance]) -> list[Path]:
        return asyncio.run(self.synthesize_batch(utterances))
