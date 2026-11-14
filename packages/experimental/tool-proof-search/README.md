---
description: "Configure read-only theorem retrieval through a local OpenAI-compatible model, with optional limits and independent child Sessions."
kind: "package-bundle"
---

# @deepseek-ai/dsh-tool-proof-search

English | [中文](README.zh.md)

## Summary

Find existing theorem, lemma, and proof references with a local model that can search and read project sources. Each search uses a fresh read-only child Session and can make several streamed model requests. Enable this optional layer explicitly; shipped profiles do not include it.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Configure the endpoint and credential as described in the [local proof-search guide](../../../docs/user/guide/proof-search.md), then start Web from a built source checkout:

```sh
pnpm dsh web --patch packages/experimental/tool-proof-search/cordis.patch.yml --patch apps/cli/config/examples/proof-search-strata.patch.yml --no-open
```

Ask the main Agent to call `proof_search` with a self-contained retrieval task, such as `{"prompt":"Find lemmas stating that mapping a function preserves list length."}`. The parent still uses its own configured model; the child uses the configured `strata` route. The foreground call returns a JSON report with the model route, outcome, searched terms, and references. A reference contains a name, path, line range, excerpt, and suggested relevance. `no-match` describes the searched scope only; `incomplete` records interrupted retrieval rather than absence of a theorem.

The tool accepts only `prompt`. Provider, model, preset, and limits are deployment configuration. The local model chooses search terms and source reads, then returns a structured report through `structured_output`.

`hits` contains matching source references. A `no-match` report must have `hits: []`; near misses and search-scope evidence belong in `summary` or `searched`. The read-only preset checks reports before accepting `structured_output`, so the child can correct invalid fields or inconsistent references within the same retrieval. The caller validates the completed report again and reports the specific inconsistency; it never converts an invalid report into an empty search result.

### Select a model route

The [Strata overlay](../../../apps/cli/config/examples/proof-search-strata.patch.yml) configures OpenAI Chat Completions through the shared pi-ai adapter. For another configured model, apply a later tool patch with its exact provider and model ids:

```yaml
- id: tool-proof-search
  config:
    provider: local
    model: your-model-id
```

This replaces the complete tool configuration; omitted optional limits remain unset. The child retains the same read-only preset and structured reporting. The Strata overlay replaces the whole `llm-pi-ai` configuration, so merge its `strata` route into any existing provider map when retaining other custom providers.

### Limits and failures

The tool adds no deadline, reference-count limit, prompt or response byte cap, output-token cap, or retrieval-call cap by default. Set `timeoutMs`, `maxResults`, `maxPromptBytes`, `maxResultBytes`, or `maxTokens` only when a deployment needs that limit; the read-only preset accepts an optional `maxCalls`. Omitted limits leave existing model, Host, and individual read/search tool policies in effect. Invalid reports and child failures produce tool errors rather than empty search results; explicitly configured limits are also enforced. Cancellation and plugin unload stop the child and await disposal.

The independent preset exposes only `read`, `grep`, `glob`, and the structured report tool. Execution guards also reject mutation, shell, plugin management, and recursive delegation calls. This limits model-accessible tools, not Host plugin code or filesystem read roots; the existing filesystem and sandbox policies still own path access. Session logs and runtime bookkeeping can still be written.

The [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-tool-proof-search) lists accepted configuration fields.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The [patch](cordis.patch.yml) adds the tool and independent preset. The [tool](src/index.ts) delegates through `spawn` with caller delivery, so a completed report returns through the original tool call without an additional parent notification. The [read-only policy](src/read-only.ts) applies to the exact preset generation and leaves sibling Agents unchanged. The shared [pi-ai adapter](../../llm/llm-pi-ai/README.md) owns the streaming OpenAI transport and credentials. Set `STRATA_BASE_URL`, `STRATA_MODEL`, and `STRATA_API_KEY`, then run `pnpm run test:e2e packages/experimental/tool-proof-search/tests/strata.e2e.ts` to exercise the real model through the CLI; ordinary tests use a private HTTP fixture.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Subagents](../../../docs/subsystems/subagent.md) — activation ownership and child composition.
- [Presets](../../preset/agent-preset-registry/README.md) — independent tool compositions.
- [Model providers](../../llm/llm-pi-ai/README.md) — local OpenAI-compatible model routes.

-----

<a id="model-experience"></a>
## Model Experience

### Retrieval tool and results

#### What the model sees

The parent sees the [`proof_search` schema](../../../docs/tool-catalog.md#deepseek-aidsh-tool-proof-search) and the complete JSON report. The fresh child sees only the supplied task, read-only retrieval tools, and the preset instructions in [the patch](cordis.patch.yml). The child uses native tool calls to search, read, and submit its report.

#### Token effect

Each parent request includes one tool schema. Each search opens an independent model context; only the final report enters parent history. Each child model request includes its retained retrieval history.

#### KV Cache effect

Enabling or removing the tool changes the parent tool prefix once. Results append to parent history. Fresh child Sessions do not copy the parent prefix; provider caching remains model-dependent.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The endpoint must support streaming OpenAI tool calls. A model that finishes without submitting the structured report returns a tool error.
- Real-model citations are model-authored suggestions; the wrapper validates report fields and limits but does not certify quoted source text or logical applicability.
- The layer requires an existing preset registry and fresh spawn backend. Web supplies them; other profiles must compose those dependencies explicitly.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer context — click to expand</summary>

None.

</details>
