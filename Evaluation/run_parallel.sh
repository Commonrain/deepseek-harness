#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
: "${DEEPSEEK_API_KEY:?请先设置 DEEPSEEK_API_KEY}"
batch_dir="Evaluation/runs/parallel-$(date +%Y%m%d-%H%M%S)-$$"
mkdir -p "$batch_dir"
python3 - "$batch_dir" <<'PY'
import json, sys
from pathlib import Path
batch = Path(sys.argv[1])
config = json.loads(Path('Evaluation/config.example.json').read_text())
config.update(ids=[8825, 3127], repeats=1, cpus=16, memory='32g', max_seconds=1800, output=str(batch / 'runs'))
(batch / 'config.json').write_text(json.dumps(config, ensure_ascii=False, indent=2) + '\n')
PY
exec python3 Evaluation/run.py run --config "$batch_dir/config.json" --jobs 4 "$@"
