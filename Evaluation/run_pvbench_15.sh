#!/usr/bin/env bash
# Compare the pinned native DSH release with the current Rocq-enabled build.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

config=$(mktemp)
trap 'rm -f "$config"' EXIT
python3 - "$config" "${PVBENCH_CONFIG:-Evaluation/config.pvbench.example.json}" <<'PY'
import json
from pathlib import Path
import sys

config = json.loads(Path(sys.argv[2]).read_text())
config.update(
    image="dsh-pvbench:compile-feedback-audit",
    enable_proof_search=False,
    proof_tool_guidance=False,
    rocq_compile_feedback=True,
)
Path(sys.argv[1]).write_text(json.dumps(config))
PY

python3 Evaluation/run.py run --config "$config" \
  --variants native tools --repeats 5 --jobs 15 --cases \
  Algorithms/insertion_sort \
  Algorithms/merging_stones \
  Algorithms/Floyd_adjacency_matrix_ptr \
  Algorithms/counting_sort \
  Codeforces/examples_shard00/P042_1551C_interesting_story \
  Algorithms/kruskal_union_find \
  Algorithms/Dijkstra_linked_forward_star_index_queue \
  Algorithms/bubble_sort \
  Algorithms/modular_mul \
  Codeforces/examples_shard00/P001_1102A_integer_sequence_dividing \
  Algorithms/matrix_chain_multiplication \
  Algorithms/sliding_window_maximum \
  Data_structures/binary_indexed_tree \
  Engineering/string/strlen \
  Codeforces/examples_shard00/P008_1537B_bad_boy \
  "$@"
