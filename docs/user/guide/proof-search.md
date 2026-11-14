# Search proof sources with a local model

English | [中文](proof-search.zh.md)

Use the experimental `proof_search` tool to delegate theorem, lemma, and proof-source retrieval to a local OpenAI-compatible model. The parent Agent keeps its current model. The child can search and read sources and returns references with file paths, line ranges, excerpts, and suggested relevance.

## Prepare the endpoint

Start Strata with a model that supports streaming Chat Completions and tool calls. The [example overlay](../../../apps/cli/config/examples/proof-search-strata.patch.yml) uses `http://127.0.0.1:8080/v1`, model `qwen3.8-flash-next-iq3_s`, and a 131,072-token context window. Edit `baseURL` in the overlay to change the endpoint; set `STRATA_MODEL` or `STRATA_CONTEXT_WINDOW` to override the model or context window.

Provide the endpoint's API key through the `STRATA_API_KEY` environment variable in the launch terminal or the matching Harness credential reference. Keep the value out of patches and version control. If the endpoint needs no authentication, use a non-secret placeholder because the OpenAI client still requires a credential.

The overlay replaces the complete `llm-pi-ai` configuration. If you already use other custom model providers, merge the `strata` entry into their existing `providers` dictionary instead of replacing that dictionary. The [Models guide](providers.md) also supports adding this route through the UI.

## Enable the tool

From a built source checkout, launch Web with both the tool and provider patches:

```sh
pnpm dsh web --patch packages/experimental/tool-proof-search/cordis.patch.yml --patch apps/cli/config/examples/proof-search-strata.patch.yml --no-open
```

The command prints the Web URL. Open it and select the project containing the proof sources. The provider patch configures `strata`; it does not select it as the parent model.

## Ask for source references

Ask the parent Agent to use `proof_search`, for example:

> Find an existing lemma stating that mapping a function over a list preserves its length. Search the local proof sources, read the declaration, and report the assumptions and exact source location.

The parent supplies a self-contained prompt. The child does not inherit the conversation, chooses searches and reads, then submits its report through `structured_output`. Retrieval can require multiple model requests; sharing one local server does not make those requests a single generation.

The returned report distinguishes `found`, `no-match`, and `incomplete`. References are retrieval suggestions rather than verified proofs. Inspect the declaration and hypotheses before using one.

## Cancellation and failures

Cancel the parent tool call to stop an active retrieval and await child cleanup. Missing credentials, an unavailable model, provider failures, or a missing structured report produce visible tool errors. A failed model request is not reported as an absent theorem.

The plugin adds no default search deadline or token, reference-count, byte, or retrieval-call cap. Read-only permissions and existing model, Host, and individual tool policies still apply. Optional deployment limits and the read-only scope are documented in the [package reference](../../../packages/experimental/tool-proof-search/README.md).
