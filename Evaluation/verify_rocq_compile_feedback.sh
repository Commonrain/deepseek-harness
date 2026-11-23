#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
exec python3 Evaluation/demo_rocq_compile_feedback.py "$@"
