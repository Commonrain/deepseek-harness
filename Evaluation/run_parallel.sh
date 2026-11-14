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
pids=()
for case_id in 8825 3127; do
  for variant in native tools; do
    python3 Evaluation/run.py run --config "$batch_dir/config.json" --ids "$case_id" --variants "$variant" > "$batch_dir/$case_id-$variant.log" 2>&1 &
    pids+=("$!")
  done
done
echo "日志目录：$PWD/$batch_dir"
failed=0
for pid in "${pids[@]}"; do
  wait "$pid" || failed=1
done
python3 - "$batch_dir" <<'PYREPORT'
import json, sys
from pathlib import Path
sys.path.insert(0, 'Evaluation')
from runner import report
batch = Path(sys.argv[1])
results = [json.loads(p.read_text()) for p in sorted((batch / 'runs').glob('*/*/*/*/result.json'))]
report(batch, results)
print(f"汇总：{batch / 'summary.csv'}；已记录 {len(results)}/4 次运行")
if len(results) != 4:
    raise SystemExit('缺少运行结果，请检查各组日志')
PYREPORT
echo "全部结束，运行错误标记：$failed（0 表示没有运行错误）"
exit "$failed"
