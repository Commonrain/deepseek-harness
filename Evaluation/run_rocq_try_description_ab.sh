#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
exec python3 Evaluation/test_pvbench_rocq_try_description.py "$@"
