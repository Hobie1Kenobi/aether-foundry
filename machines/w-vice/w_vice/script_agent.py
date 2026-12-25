"""Script orchestration agent for W-VICE 560 AM.

Assembles full fixed-clock hour scripts from handcrafted Palmetto Bay satirical hours
plus non-repeating commercial breaks from ad_agent.py.
"""

from __future__ import annotations

from dataclasses import dataclass

from .ad_agent import render_commercial_break_utterances
from .config import CLOCK_SLOTS, ClockSlot
from .scripts import hour1, hour2, hour3
from .tts_engine import Utterance

HOUR_MODULES = {
    1: hour1,
    2: hour2,
    3: hour3,
}


@dataclass(frozen=True)
class HourSegmentScript:
    slot: ClockSlot
    utterances: tuple[Utterance, ...]
    ad_brands: tuple[str, ...] = ()

    @property
    def word_count(self) -> int:
        return sum(len(u.text.split()) for u in self.utterances)


@dataclass(frozen=True)
class HourScript:
    hour_num: int
    title: str
    summary: str
    segments: tuple[HourSegmentScript, ...]

    @property
    def total_words(self) -> int:
        return sum(seg.word_count for seg in self.segments)

    @property
    def all_utterances(self) -> list[Utterance]:
        out: list[Utterance] = []
        for seg in self.segments:
            out.extend(seg.utterances)
        return out

    @property
    def all_ad_brands(self) -> list[str]:
        brands: list[str] = []
        for seg in self.segments:
            brands.extend(seg.ad_brands)
        return brands


def build_hour_script(hour_num: int) -> HourScript:
    """Build a full fixed-clock HourScript for hour_num (1, 2, 3, or cycling for Phase 3)."""
    mod_idx = ((hour_num - 1) % len(HOUR_MODULES)) + 1
    mod = HOUR_MODULES[mod_idx]
    meta = mod.HOUR_META

    segments: list[HourSegmentScript] = []
    for slot in CLOCK_SLOTS:
        if slot.slot_id == "commercial_break_1":
            lines, brands = render_commercial_break_utterances(hour_num, 1)
            segments.append(HourSegmentScript(slot=slot, utterances=tuple(lines), ad_brands=tuple(brands)))
        elif slot.slot_id == "commercial_break_2":
            lines, brands = render_commercial_break_utterances(hour_num, 2)
            segments.append(HourSegmentScript(slot=slot, utterances=tuple(lines), ad_brands=tuple(brands)))
        else:
            lines = mod.SEGMENTS[slot.slot_id]
            segments.append(HourSegmentScript(slot=slot, utterances=tuple(lines)))

    return HourScript(
        hour_num=hour_num,
        title=meta["title"],
        summary=meta["summary"],
        segments=tuple(segments),
    )


def build_highlight_reel_utterances() -> list[tuple[str, list[Utterance]]]:
    """Curated ~2.5-minute showcase reel sampling W-VICE 560 AM's hosts, news, and product ads."""
    from .ad_agent import AD_CATALOG

    return [
        (
            "station_open",
            [
                hour1.STATION_OPEN[0],
                hour1.STATION_OPEN[1],
                hour1.STATION_OPEN[2],
            ],
        ),
        (
            "ad_trustsettle",
            [
                AD_CATALOG["trustsettle_wire"].lines[1],
                AD_CATALOG["trustsettle_wire"].lines[2],
            ],
        ),
        (
            "news_sample",
            [
                hour1.NEWS_TRAFFIC_WEATHER[0],
                hour1.NEWS_TRAFFIC_WEATHER[6],
            ],
        ),
        (
            "ad_foundry_lcg",
            [
                AD_CATALOG["aether_meetings"].lines[1],
                AD_CATALOG["lcg_stickynote"].lines[1],
            ],
        ),
        (
            "outro",
            [
                hour1.MAIN_TALK[4],
                Utterance("imaging", "W-VICE 560 AM, Palmetto Bay. The Voice of Vice — never sleeps, never apologizes.", 250),
            ],
        ),
    ]
