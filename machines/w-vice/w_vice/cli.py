"""Command-line interface for W-VICE 560 AM production & inspection."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from .assembler import render_highlight_reel, render_hour
from .config import AUDIO_SPEC, OUTPUT_DIR


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="W-VICE 560 AM — Automated Satirical AM Talk Radio Pipeline")
    sub = parser.add_subparsers(dest="command", required=True)

    p_gen = sub.add_parser("generate", help="Generate and render full broadcast hour(s)")
    p_gen.add_argument("--hours", nargs="+", type=int, default=[1, 2, 3], help="Hour numbers to render (default: 1 2 3)")
    p_gen.add_argument("--output-dir", type=Path, default=OUTPUT_DIR, help="Output directory for MP3s and manifests")
    p_gen.add_argument("--with-highlight", action="store_true", help="Also render w-vice-highlight-reel.mp3")

    p_hi = sub.add_parser("highlight", help="Render the ~2-3 minute founder highlight reel")
    p_hi.add_argument("--output-dir", type=Path, default=OUTPUT_DIR)

    p_ins = sub.add_parser("inspect", help="Inspect rendered hour manifests in output directory")
    p_ins.add_argument("--output-dir", type=Path, default=OUTPUT_DIR)

    args = parser.parse_args(argv)

    if args.command == "generate":
        for h in args.hours:
            print(f"[W-VICE] Rendering Hour {h:02d}...", flush=True)
            m = render_hour(h, output_dir=args.output_dir)
            dur = m["probe"]["duration_s"]
            mins, secs = divmod(int(dur), 60)
            lufs = m["loudness"].get("input_i", 0.0)
            in_bounds = AUDIO_SPEC["min_hour_seconds"] <= dur <= AUDIO_SPEC["max_hour_seconds"]
            print(
                f"[W-VICE] Hour {h:02d} DONE: {mins:02d}:{secs:02d} ({dur:.1f}s) | "
                f"LUFS={lufs:.2f} | gaps={len(m['silence_gaps_over_2_5s'])} | "
                f"clock_ok={in_bounds} | sha256={m['sha256'][:12]}",
                flush=True,
            )
        if args.with_highlight:
            print("[W-VICE] Rendering highlight reel...", flush=True)
            hm = render_highlight_reel(output_dir=args.output_dir)
            dur = hm["probe"]["duration_s"]
            mins, secs = divmod(int(dur), 60)
            lufs = hm["loudness"].get("input_i", 0.0)
            print(
                f"[W-VICE] Highlight DONE: {mins:02d}:{secs:02d} ({dur:.1f}s) | "
                f"LUFS={lufs:.2f} | sha256={hm['sha256'][:12]}",
                flush=True,
            )
        return 0

    if args.command == "highlight":
        hm = render_highlight_reel(output_dir=args.output_dir)
        print(json.dumps(hm, indent=2))
        return 0

    if args.command == "inspect":
        manifests = sorted(args.output_dir.glob("*.manifest.json"))
        for mp in manifests:
            data = json.loads(mp.read_text(encoding="utf-8"))
            dur = data["probe"]["duration_s"]
            mins, secs = divmod(int(dur), 60)
            print(
                f"{data['audio_file']:30s} | {mins:02d}:{secs:02d} | "
                f"{data['probe']['size_bytes']/1e6:5.2f} MB | "
                f"LUFS={data['loudness'].get('input_i', 0):.2f} | "
                f"gaps={len(data['silence_gaps_over_2_5s'])}"
            )
        return 0

    return 1


if __name__ == "__main__":
    sys.exit(main())
