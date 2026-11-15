#!/usr/bin/env bash
# Run independent native/tools attempts using the prebuilt PV-bench image.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
exec python3 Evaluation/run.py run --config "${PVBENCH_CONFIG:-Evaluation/config.pvbench.example.json}" "$@"
