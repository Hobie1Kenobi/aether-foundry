"""Unit tests for W-VICE 560 AM pipeline."""

from __future__ import annotations

from pathlib import Path

from w_vice.ad_agent import AD_CATALOG, get_commercial_break
from w_vice.assembler import sha256_file
from w_vice.config import AUDIO_SPEC, CLOCK_SLOTS, STATION, VOICE_PROFILES
from w_vice.script_agent import build_highlight_reel_utterances, build_hour_script
from w_vice.sound_design import (
    make_looping_bed,
    make_news_stinger,
    make_station_id_jingle,
    make_sweeper,
)
from w_vice.tts_engine import sanitize_speech_text

FORBIDDEN_TRADEMARKS = (
    "grand theft auto",
    "rockstar",
    "vice city",
    "vcpr",
    "chatterbox",
    "lazlow",
    "tommy vercetti",
    "los santos",
    "liberty city",
)


def test_station_identity_and_voices():
    assert STATION["call_letters"] == "W-VICE 560 AM"
    assert "dale" in VOICE_PROFILES
    assert "marisol" in VOICE_PROFILES
    assert VOICE_PROFILES["dale"].edge_voice != VOICE_PROFILES["marisol"].edge_voice
    assert AUDIO_SPEC["min_hour_seconds"] == 55 * 60
    assert AUDIO_SPEC["max_hour_seconds"] == 59 * 60 + 45


def test_clock_slots_complete():
    slot_ids = [s.slot_id for s in CLOCK_SLOTS]
    assert slot_ids == [
        "station_open",
        "main_talk",
        "commercial_break_1",
        "news_traffic_weather",
        "second_talk",
        "commercial_break_2",
        "community_psa",
        "closing_mailbag",
    ]


def test_three_hours_unique_and_trademark_free():
    hours = [build_hour_script(h) for h in (1, 2, 3)]
    titles = [h.title for h in hours]
    assert len(set(titles)) == 3

    seen_lines: set[str] = set()
    for h in hours:
        # Target 55-60 min speech budget (~9,000+ words)
        assert h.total_words >= 8800, f"Hour {h.hour_num} too short: {h.total_words} words"
        for seg in h.segments:
            if seg.slot.slot_id.startswith("commercial_break"):
                continue
            for utt in seg.utterances:
                low = utt.text.lower()
                for forbidden in FORBIDDEN_TRADEMARKS:
                    assert forbidden not in low, f"Forbidden trademark '{forbidden}' found in Hour {h.hour_num}"
                if utt.speaker in ("dale", "marisol"):
                    assert utt.text not in seen_lines, f"Duplicate host line across hours: {utt.text[:60]}"
                    seen_lines.add(utt.text)


def test_ad_inventory_prioritizes_real_products_and_no_repeats():
    seen_spots: set[str] = set()
    for hour_num in (1, 2, 3):
        hour_brands: set[str] = set()
        for break_num in (1, 2):
            spots = get_commercial_break(hour_num, break_num)
            assert len(spots) == 3
            for s in spots:
                assert s.spot_id not in seen_spots, f"Repeated ad spot across 3 hours: {s.spot_id}"
                seen_spots.add(s.spot_id)
                hour_brands.add(s.brand)
        # Every hour must feature all 3 real products
        assert "TrustSettle" in hour_brands
        assert "Aether Foundry" in hour_brands
        assert "Liberty ChainGuard Consulting" in hour_brands

    assert len(AD_CATALOG) >= 18


def test_highlight_reel_sections():
    sections = build_highlight_reel_utterances()
    assert len(sections) >= 4
    total_words = sum(len(u.text.split()) for _, lines in sections for u in lines)
    assert 300 <= total_words <= 650


def test_sound_design_generators():
    jingle = make_station_id_jingle()
    sweeper = make_sweeper()
    stinger = make_news_stinger()
    bed = make_looping_bed("news", 5000)

    assert 4000 <= len(jingle) <= 5500
    assert 1000 <= len(sweeper) <= 2200
    assert 1800 <= len(stinger) <= 2800
    assert len(bed) == 5000


def test_sanitize_and_sha256(tmp_path: Path):
    assert sanitize_speech_text("[SFX: boom] **Hello** _Palmetto Bay_!") == "Hello Palmetto Bay!"
    sample = tmp_path / "sample.bin"
    sample.write_bytes(b"w-vice-560-am")
    digest = sha256_file(sample)
    assert len(digest) == 64
    assert digest == sha256_file(sample)
