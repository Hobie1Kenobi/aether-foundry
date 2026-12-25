"""Phase 3 continuous gapless Icecast2 playout worker with rolling 4-6 hour buffer."""

from __future__ import annotations

import os
import subprocess
import sys
import time
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BASE_DIR))

from w_vice.assembler import render_hour  # noqa: E402
from w_vice.config import OUTPUT_DIR  # noqa: E402


def ensure_rolling_buffer(target_hours: int = 5) -> list[Path]:
    """Ensure at least target_hours pre-rendered MP3s exist in OUTPUT_DIR."""
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    existing = sorted(OUTPUT_DIR.glob("hour_*.mp3"))
    next_num = len(existing) + 1
    while len(existing) < target_hours:
        print(f"[PLAYOUT] Buffer below {target_hours}h — rendering hour_{next_num:02d}.mp3", flush=True)
        render_hour(next_num, output_dir=OUTPUT_DIR)
        existing = sorted(OUTPUT_DIR.glob("hour_*.mp3"))
        next_num += 1
    return existing


def stream_loop() -> None:
    host = os.environ.get("ICECAST_HOST", "icecast")
    port = os.environ.get("ICECAST_PORT", "8000")
    mount = os.environ.get("ICECAST_MOUNT", "/w-vice-560.mp3")
    password = os.environ.get("ICECAST_SOURCE_PASSWORD", "change-me-local")
    buffer_target = int(os.environ.get("BUFFER_TARGET_HOURS", "5"))

    icecast_url = f"icecast://source:{password}@{host}:{port}{mount}"

    while True:
        hours = ensure_rolling_buffer(buffer_target)
        for mp3 in hours:
            print(f"[PLAYOUT] Streaming {mp3.name} -> {host}:{port}{mount}", flush=True)
            cmd = [
                "ffmpeg",
                "-re",
                "-i",
                str(mp3),
                "-c:a",
                "copy",
                "-content_type",
                "audio/mpeg",
                "-ice_name",
                "W-VICE 560 AM — The Voice of Vice",
                "-ice_description",
                "Palmetto Bay satirical AM talk radio — never sleeps, never apologizes.",
                "-f",
                "mp3",
                icecast_url,
            ]
            res = subprocess.run(cmd, check=False)
            if res.returncode != 0:
                print(f"[PLAYOUT] ffmpeg exited with {res.returncode}; retrying in 3s", flush=True)
                time.sleep(3)


if __name__ == "__main__":
    stream_loop()
