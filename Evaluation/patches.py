"""Compose per-attempt settings and the optional retrieval-only child preset."""
from __future__ import annotations

import copy


def proof_search_enabled(config: dict, variant: str) -> bool:
    """Expose local retrieval only for an explicitly enabled enhanced attempt."""
    return variant == "tools" and config["enable_proof_search"]


def patch(config: dict, variant: str, tools_template: list, coq_args: list[str]) -> list:
    rows = [
        {"id": "agent-default-model", "config": {"provider": "deepseek-official", "model": config["model"]}},
        {"id": "llm-deepseek", "config": {"baseURL": "http://evaluation-relay:8080/api",
          "reasoningEffort": config["reasoning_effort"],
          "retryPolicy": {"mode": "normal", "maxRetries": config["request_max_retries"],
                          "retryableCodes": ["EMPTY_RESPONSE", "RATE_LIMIT", "SERVER", "TIMEOUT", "TRANSPORT", "STREAM_CLOSED"]}}},
    ]
    if config["max_output_tokens"] is not None:
        rows[1]["config"]["maxTokens"] = config["max_output_tokens"]
    rows += [{"id": name, "disabled": True} for name in (
        "tool-web", "tool-subagent", "tool-subagent-fork", "tool-subagent-control",
        "tool-subagent-list-agents", "session-title-llm")]
    compaction_trial = config.get("compaction_trial")
    if compaction_trial is not None:
        rows += [
            {"id": "compaction-basic", "config": {
                "auto": compaction_trial == "early", "thresholdRatio": 0.08,
                "retainTokens": 24_000, "maxTokens": 8_192,
            }},
            {"id": "tool-workflow", "disabled": True},
            {"id": "tool-goal", "disabled": True},
        ]
    if variant == "native":
        return rows
    search_enabled = proof_search_enabled(config, variant)
    alternatives_limit = config.get("alternatives_limit", 4)
    extra = copy.deepcopy(tools_template) if search_enabled else []
    for row in extra:
        if "insert" not in row:
            continue
        for entry in row["insert"]:
            if entry["id"] == "tool-proof-search":
                entry["config"]["model"] = config["local_model"]
                for field, key, factor in (("timeoutMs", "search_timeout_seconds", 1000),
                                           ("maxTokens", "search_max_output_tokens", 1),
                                           ("maxResults", "search_max_results", 1)):
                    value = config[key]
                    if value is None:
                        entry["config"].pop(field, None)
                    else:
                        entry["config"][field] = value * factor
            if entry["id"] == "preset-proof-search":
                for plugin in entry["config"]["plugins"]:
                    if plugin["id"] == "read-only":
                        plugin["config"] = {} if config["search_max_calls"] is None else {"maxCalls": config["search_max_calls"]}
    rows.extend(extra)
    rows.append({"insert": [
        {"id": "agent-preset-registry", "name": "/opt/project/packages/preset/agent-preset-registry/lib/index.js",
         "config": {"default": "evaluation-parent"}},
        {"id": "preset-evaluation-parent", "name": "/opt/project/packages/preset/agent-preset/lib/index.js",
         "config": {"id": "evaluation-parent", "plugins": []}},
        {"id": "tool-rocq", "name": "/opt/project/packages/experimental/tool-rocq/lib/index.js",
         "config": {"binary": "/opt/proof_state_diff.exe", "cwd": "/work", "projectRoot": "/work", "coqArgs": list(coq_args),
                    **({"maxAlternatives": alternatives_limit} if alternatives_limit > 1 and "alternatives_limit" in config else {}),
                    **({"proofProgress": config["proof_progress_enabled"]} if "proof_progress_enabled" in config else {}),
                    **({"compileFeedback": True} if config["rocq_compile_feedback"] else {})}},
    ]})
    if "lookup_trial_enabled" in config:
        rows.append({"insert": [{"id": "lookup-control", "name": "/opt/evaluation/lookup-control.mjs",
                                "config": {"enabled": config["lookup_trial_enabled"]}}]})
    if alternatives_limit == 1:
        rows.append({"insert": [{"id": "single-rocq-trial", "name": "/opt/evaluation/single-rocq-trial.mjs"}]})
    if search_enabled:
        rows.append({"id": "llm-pi-ai", "config": {"providers": {"strata": {
            "displayName": "Local proof search", "api": "openai-completions",
            "baseURL": "http://evaluation-relay:8080/local/v1", "apiKeyEnv": "STRATA_API_KEY",
            "compat": {"supportsDeveloperRole": False, "maxTokensField": "max_tokens"},
            "models": [{"id": config["local_model"], "contextWindow": config["local_context_window"], "input": ["text"],
                        **({} if config["search_max_output_tokens"] is None else {"maxTokens": config["search_max_output_tokens"]})}],
        }}}})
    return rows
