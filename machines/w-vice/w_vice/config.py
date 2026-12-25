"""Station identity, voice profiles, fixed-clock layout, and audio specs for W-VICE 560 AM."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
OUTPUT_DIR = BASE_DIR / "output"
CACHE_DIR = BASE_DIR / "cache" / "tts"

STATION = {
    "call_letters": "W-VICE 560 AM",
    "frequency": "560 AM",
    "tagline": "The Voice of Vice — never sleeps, never apologizes.",
    "city": "Palmetto Bay",
    "region": "Vice Coast",
    "primary_host": 'Dale "The Hammer" Whitaker',
    "secondary_host": 'Marisol "Razor" Vega',
}


@dataclass(frozen=True)
class VoiceProfile:
    role: str
    display_name: str
    edge_voice: str
    rate: str = "+0%"
    pitch: str = "+0Hz"
    volume: str = "+0%"


VOICE_PROFILES: dict[str, VoiceProfile] = {
    "dale": VoiceProfile(
        role="dale",
        display_name='Dale "The Hammer" Whitaker',
        edge_voice="en-US-GuyNeural",
        rate="+5%",
        pitch="-5Hz",
    ),
    "marisol": VoiceProfile(
        role="marisol",
        display_name='Marisol "Razor" Vega',
        edge_voice="en-US-AriaNeural",
        rate="+8%",
        pitch="+2Hz",
    ),
    "imaging": VoiceProfile(
        role="imaging",
        display_name="W-VICE Imaging Announcer",
        edge_voice="en-US-ChristopherNeural",
        rate="+2%",
        pitch="-10Hz",
    ),
    "ad_hardsell": VoiceProfile(
        role="ad_hardsell",
        display_name="Commercial Announcer (Hard Sell)",
        edge_voice="en-US-RogerNeural",
        rate="+7%",
        pitch="-2Hz",
    ),
    "ad_corporate": VoiceProfile(
        role="ad_corporate",
        display_name="Commercial Announcer (Corporate)",
        edge_voice="en-US-AndrewNeural",
        rate="+4%",
        pitch="-4Hz",
    ),
    "ad_local": VoiceProfile(
        role="ad_local",
        display_name="Commercial Announcer (Local Flavor)",
        edge_voice="en-US-EmmaNeural",
        rate="+9%",
        pitch="+0Hz",
    ),
    "ad_fineprint": VoiceProfile(
        role="ad_fineprint",
        display_name="Fast Legal Disclaimer / Reader",
        edge_voice="en-US-EricNeural",
        rate="+18%",
        pitch="-3Hz",
    ),
}


@dataclass(frozen=True)
class ClockSlot:
    slot_id: str
    minute_mark: str
    title: str
    min_seconds: int
    max_seconds: int
    bed_type: str  # "none", "talk_intro", "news", "commercial", "closing"


# Fixed 55-60 minute broadcast clock
CLOCK_SLOTS: tuple[ClockSlot, ...] = (
    ClockSlot("station_open", ":00", "Station ID + Host Open", 85, 130, "talk_intro"),
    ClockSlot("main_talk", ":02", "Main Talk / Rant", 620, 820, "none"),
    ClockSlot("commercial_break_1", ":15", "Commercial Break 1", 150, 225, "commercial"),
    ClockSlot("news_traffic_weather", ":18", "Satirical News / Traffic / Weather", 240, 330, "news"),
    ClockSlot("second_talk", ":23", "Second Talk / Feature Bit", 600, 760, "none"),
    ClockSlot("commercial_break_2", ":35", "Commercial Break 2", 150, 225, "commercial"),
    ClockSlot("community_psa", ":38", "Community / Absurd Local Story & PSA", 390, 510, "none"),
    ClockSlot("closing_mailbag", ":46", "Closing Monologue, Mailbag & Next-Hour Tease", 600, 800, "closing"),
)

# Audio master specifications
AUDIO_SPEC = {
    "sample_rate": 44100,
    "channels": 2,
    "mp3_bitrate": "128k",
    "target_lufs": -16.0,
    "target_tp": -1.5,
    "target_lra": 7.0,
    "min_hour_seconds": 55 * 60,        # 3300s (55:00)
    "max_hour_seconds": 59 * 60 + 45,   # 3585s (59:45)
}
