# W-VICE 560 AM — Automated Satirical AM Talk Radio

> **Call Letters:** W-VICE 560 AM  
> **Tagline:** *"The Voice of Vice — never sleeps, never apologizes."*  
> **Setting:** Palmetto Bay, Vice Coast (100% original satire; zero third-party trademarks)  
> **Hosts:** Dale "The Hammer" Whitaker & Marisol "Razor" Vega  

## Architecture

- `w_vice/config.py`: Station identity, neural voice profiles, fixed 55–60 minute broadcast clock, and EBU R128 mastering specs (`-16 LUFS`, `-1.5 dBTP`, `128k` stereo MP3).
- `w_vice/script_agent.py` + `w_vice/scripts/hour{1,2,3}.py`: Full-length, non-repeating satirical AM talk scripts (station opens, main rants, satirical news/traffic/weather, feature bits, community stories/PSAs, mailbag, and closing monologues).
- `w_vice/ad_agent.py`: 30–60s satirical spots prioritizing **TrustSettle**, **Aether Foundry**, and **Liberty ChainGuard Consulting** alongside original fictional Palmetto Bay local ads.
- `w_vice/tts_engine.py`: Pluggable TTS backend (`edge-tts` default, zero paid API credits) with SHA-256 disk caching and retry backoff.
- `w_vice/sound_design.py`: Original procedural AM broadcast jingles, sweepers, newsroom stingers, and ducked music beds generated via `numpy`/`scipy`.
- `w_vice/assembler.py`: Clock assembler, subtle AM broadcast EQ/compression chain, two-pass `ffmpeg loudnorm`, silence-gap check, and JSON manifest + SHA-256 hashing.
- `docker/`: Ready-to-launch Phase 3 Icecast2 + rolling-buffer playout worker + minimal HTML5 listener page + healthcheck monitor.

## Quickstart (Phase 1 — Sample Rendering)

```bash
cd machines/w-vice
uv venv .venv --python 3.13
uv pip install --python .venv/bin/python -r requirements.txt

# Render Hours 1, 2, 3 + founder highlight reel
.venv/bin/python -m w_vice.cli generate --hours 1 2 3 --with-highlight

# Inspect rendered manifests
.venv/bin/python -m w_vice.cli inspect

# Run unit tests
.venv/bin/pytest -v
```

## Phase 3 — Streaming Launch (After Founder Review)

1. Set `ICECAST_SOURCE_PASSWORD` and `ICECAST_ADMIN_PASSWORD` in a local, gitignored `.env`.
2. Start the Icecast2 + rolling-buffer playout stack:
   ```bash
   docker compose -f docker/docker-compose.yml up -d
   ```
3. Verify stream health & buffer depth:
   ```bash
   .venv/bin/python docker/healthcheck.py
   ```

## Phase 1 Status — Sample Hours Rendered (2026-12-24)

| File | Duration | LUFS | Gaps > 2.5s |
| --- | --- | --- | --- |
| `output/hour_01.mp3` | 56:12 | -16.45 | 0 |
| `output/hour_02.mp3` | 55:33 | -16.44 | 0 |
| `output/hour_03.mp3` | 56:01 | -16.45 | 0 |
| `output/w-vice-highlight-reel.mp3` | 03:14 | -16.40 | 0 |

Rendered audio and the TTS cache are gitignored. **Phase 2 is paused for founder review** of the audio, voices, and satire tone before any streaming work begins.

## Phase 3 Scaffold Notes

- `docker/icecast-entrypoint.sh` writes `ICECAST_SOURCE_PASSWORD` / `ICECAST_ADMIN_PASSWORD` from the local `.env` into a runtime Icecast config (the checked-in `icecast.xml` only holds `REPLACE_VIA_LOCAL_ENV` placeholders).
- `docker/web/nginx.conf` serves the listener page on `:8080` and proxies `/stream/` to Icecast, so the embedded player at `/stream/w-vice-560.mp3` plays same-origin.
- The scaffold has not been launched; it is held until the founder approves the sample hours.
