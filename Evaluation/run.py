#!/usr/bin/env python3
"""Build, prepare, probe, and run reproducible CoqStoq and PV-bench proof comparisons."""
from __future__ import annotations

import argparse
from pathlib import Path
import sys
import subprocess

from common import HERE, load_config


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["build", "prepare", "probe", "run"])
    parser.add_argument("--config", type=Path, default=HERE / "config.example.json")
    parser.add_argument("--ids", type=int, nargs="+")
    parser.add_argument("--cases", nargs="+", help="PV-bench relative case paths or unique problem names")
    parser.add_argument("--repeats", type=int)
    parser.add_argument("--jobs", type=int, help="Maximum concurrent attempts, including setup and grading (configuration default: 1)")
    parser.add_argument("--max-seconds", type=int)
    parser.add_argument("--variants", choices=["native", "tools"], nargs="+")
    parser.add_argument("--dependencies-from", type=Path, help="Reuse node_modules from a checkout with an identical lockfile")
    args = parser.parse_args()
    config = load_config(args.config, {k: getattr(args, k) for k in ("ids", "cases", "repeats", "jobs", "max_seconds", "variants")})
    if args.action == "build":
        from build import build
        build(config, args.dependencies_from)
    elif args.action == "prepare":
        from datasets import DATASETS
        import tempfile
        for theorem_id in (config["cases"] if config["dataset"] == "pvbench" else config["ids"]):
            destination = Path(tempfile.mkdtemp(prefix=f"{config['dataset']}-{str(theorem_id).split('/')[-1]}-", dir="/tmp")) / "inputs"
            metadata = DATASETS[config["dataset"]].prepare(config, theorem_id, destination)
            print(f"id={theorem_id} target={metadata['target']} compile_args={metadata['compile_args']}")
            print(f"Prepared task: {destination}")
    else:
        from runner import run
        run(config, probe=args.action == "probe")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("Evaluation interrupted; active attempts were stopped and completed results were retained.", file=sys.stderr)
        raise SystemExit(130)
    except (ValueError, RuntimeError, OSError, subprocess.SubprocessError) as error:
        print(f"Evaluation error: {error}", file=sys.stderr)
        raise SystemExit(1)
