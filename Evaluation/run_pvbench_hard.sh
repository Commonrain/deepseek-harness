#!/usr/bin/env bash
# Compare six historically expensive, successful cases; appended CLI options override defaults.
set -euo pipefail
exec "$(dirname -- "${BASH_SOURCE[0]}")/run_pvbench.sh" \
  --cases \
    Algorithms/merging_stones \
    Algorithms/counting_sort \
    Algorithms/kruskal_union_find \
    Algorithms/Dijkstra_linked_forward_star_index_queue \
    Algorithms/Floyd_adjacency_matrix_ptr \
    Codeforces/examples_shard00/P042_1551C_interesting_story \
  --variants native tools \
  --repeats 1 \
  --jobs 6 \
  --max-seconds 3600 \
  "$@"
