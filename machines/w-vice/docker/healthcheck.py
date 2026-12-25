"""Phase 3 health & gap monitor for W-VICE 560 AM Icecast2 stream and rolling buffer."""

from __future__ import annotations

import json
import os
import sys
import urllib.request
from pathlib import Path

OUTPUT_DIR = Path(__file__).resolve().parent.parent / "output"


def check_health() -> dict:
    icecast_status_url = os.environ.get("ICECAST_STATUS_URL", "http://127.0.0.1:8000/status-json.xsl")
    min_buffer_hours = int(os.environ.get("MIN_BUFFER_HOURS", "4"))

    mp3s = sorted(OUTPUT_DIR.glob("hour_*.mp3"))
    report = {
        "buffer_hours_ready": len(mp3s),
        "buffer_ok": len(mp3s) >= min_buffer_hours,
        "stream_online": False,
        "listeners": 0,
        "mount": "/w-vice-560.mp3",
    }

    try:
        with urllib.request.urlopen(icecast_status_url, timeout=5) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        sources = data.get("icestats", {}).get("source", [])
        if isinstance(sources, dict):
            sources = [sources]
        for src in sources:
            if str(src.get("listenurl", "")).endswith("/w-vice-560.mp3"):
                report["stream_online"] = True
                report["listeners"] = int(src.get("listeners", 0))
                break
    except Exception as exc:
        report["error"] = str(exc)

    return report


if __name__ == "__main__":
    result = check_health()
    print(json.dumps(result, indent=2))
    ok = result["buffer_ok"] and result["stream_online"]
    sys.exit(0 if ok else 1)
