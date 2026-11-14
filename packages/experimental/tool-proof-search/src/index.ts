/** Foreground theorem retrieval through a fixed-model, independently composed subagent. @module */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-subagent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { deadline, MAX_TIMER_DELAY_MS, timeoutOf } from '@deepseek-ai/dsh-timeout'
import { reportJsonSchema, reportProblem, reportSchema } from './report.ts'

export const name = 'tool-proof-search'
export const inject = ['tools', 'subagents', 'agentPresets', 'llm']

/** Deployment-owned model route, child composition, and optional call limits. */
export interface Config {
  /** Registered LLM provider; the parent cannot override it. */
  provider: string
  /** Exact model id served by the provider. */
  model: string
  /** Independent, read-only child preset. */
  agentPreset: string
  /** Optional complete-call deadline; omission adds no timer. */
  timeoutMs?: number
  /** Optional per-request output-token cap; omission leaves existing model and Host settings in effect. */
  maxTokens?: number
  /** Optional maximum reference count; omission adds no count limit. */
  maxResults?: number
  /** Optional UTF-8 byte cap for the complete successful response. */
  maxResultBytes?: number
  /** Optional UTF-8 byte cap for the search prompt. */
  maxPromptBytes?: number
}

export const Config: z<Config> = z.object({
  provider: z.string().min(1).required(),
  model: z.string().min(1).required(),
  agentPreset: z.string().min(1).default('proof-search'),
  timeoutMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS),
  maxTokens: z.number().step(1).min(1),
  maxResults: z.number().step(1).min(1),
  maxResultBytes: z.number().step(1).min(1),
  maxPromptBytes: z.number().step(1).min(1),
})

/** Retrieval failures never imply that the requested theorem does not exist. */
class ProofSearchError extends HarnessError {
  constructor(code: 'CALLER_REQUIRED' | 'INVALID_PROMPT' | 'SPAWN_UNAVAILABLE' | 'PROOF_SEARCH_TIMEOUT'
    | 'ABORTED' | 'CHILD_FAILED' | 'INVALID_REPORT' | 'RESULT_TOO_LARGE', message: string) {
    super(message, code)
  }
}

/** Register one fixed-route tool; the subagent manager owns child Sessions and disposal. */
export function apply(ctx: Context, config: Config): void {
  // deadline() uses zero to retain cancellation without arming a timer.
  const timeoutMs = config.timeoutMs ?? 0
  const agentOptions = {
    provider: config.provider, model: config.model,
    ...config.maxTokens === undefined ? {} : { maxTokens: config.maxTokens },
  }
  ctx.tools.register(defineTool({
    name: 'proof_search',
    description: 'Search existing theorem, lemma, and proof sources with a read-only retrieval assistant. '
      + 'Provide a self-contained search prompt, including symbols, hypotheses, and useful keywords. '
      + 'Returns source references and suggested relevance, not a verified proof. The assistant does not see this conversation.',
    parameters: {
      prompt: { type: 'string', required: true, description: 'Self-contained retrieval task, including the mathematical goal, hypotheses, and useful symbols or keywords.' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    isConcurrencySafe: () => true,
    presentCall: args => ({ card: 'generic', title: 'proof_search', kind: 'search', rawInput: args.prompt }),
    presentResult: () => ({ card: 'generic' }),
    async execute(args, exec) {
      const parent = exec.agent
      if (parent === undefined) throw new ProofSearchError('CALLER_REQUIRED', 'Proof search requires a calling Agent.')
      const prompt = args.prompt.trim()
      if (prompt.length === 0) throw new ProofSearchError('INVALID_PROMPT', 'Supply a non-empty search prompt.')
      if (config.maxPromptBytes !== undefined && Buffer.byteLength(prompt) > config.maxPromptBytes) {
        throw new ProofSearchError('INVALID_PROMPT', `Supply a non-empty search prompt within ${config.maxPromptBytes} UTF-8 bytes.`)
      }
      const provider = ctx.subagents.getProvider('spawn')
      if (provider?.prepareContinuable === undefined || provider.inheritsParentContext
        || !provider.capabilities.agentPreset || !provider.capabilities.agentOptions || !provider.capabilities.outputSchema) {
        throw new ProofSearchError('SPAWN_UNAVAILABLE', 'Proof search requires the fresh spawn backend with preset, model, and structured-output support.')
      }
      const lifetime = new AbortController()
      const finished = Promise.withResolvers<void>()
      const release = ctx.effect(() => async () => {
        lifetime.abort()
        await finished.promise
      })
      try {
        using budget = deadline(AbortSignal.any([exec.signal, lifetime.signal]), timeoutMs, 'PROOF_SEARCH_TIMEOUT')
        await ctx.llm.resolveCallConfig(agentOptions, budget.signal)
        const maxDepth = ctx.subagents.resolveMaxDepth(undefined)
        const activation = await ctx.subagents.startActivation({
          provider: 'spawn', label: 'Proof search', parent, delivery: 'caller', signal: budget.signal,
          agentPreset: config.agentPreset,
          agentOptions,
          ...maxDepth === undefined ? {} : { maxDepth },
          outputSchema: reportJsonSchema,
          prompt: [{ type: 'text', text: JSON.stringify({ prompt, maxResults: config.maxResults }) }],
        })
        // Published activations require explicit disposal; their startup signal no longer owns them.
        const stopping = Promise.withResolvers<void>()
        const onAbort = (): void => { stopping.resolve() }
        budget.signal.addEventListener('abort', onAbort, { once: true })
        if (budget.signal.aborted) onAbort()
        try {
          const settled = await Promise.race([
            activation.result.then(result => ({ kind: 'result' as const, result })),
            stopping.promise.then(() => ({ kind: 'aborted' as const })),
          ])
          if (settled.kind === 'aborted' || budget.signal.aborted) {
            const timedOut = timeoutOf(budget.signal, 'PROOF_SEARCH_TIMEOUT') !== undefined
            throw new ProofSearchError(timedOut ? 'PROOF_SEARCH_TIMEOUT' : 'ABORTED',
              timedOut ? 'Proof search timed out; narrow the task or increase timeoutMs.' : 'Proof search was cancelled.')
          }
          if (settled.result.stopReason !== 'completed') {
            throw new ProofSearchError('CHILD_FAILED', `Proof search ended with ${settled.result.stopReason}; retry with a narrower task or check the model service.`)
          }
          const parsed = reportSchema.safeParse(settled.result.structured)
          if (!parsed.success) throw new ProofSearchError('INVALID_REPORT', 'The retrieval assistant did not return a valid report.')
          const report = parsed.data
          const problem = reportProblem(report, config.maxResults)
          if (problem !== undefined) throw new ProofSearchError('INVALID_REPORT', problem)
          const text = JSON.stringify({ provider: config.provider, model: config.model, ...report })
          if (config.maxResultBytes !== undefined && Buffer.byteLength(text) > config.maxResultBytes) {
            throw new ProofSearchError('RESULT_TOO_LARGE', 'The retrieval report exceeds maxResultBytes; narrow the task or increase the limit.')
          }
          return text
        } finally {
          budget.signal.removeEventListener('abort', onAbort)
          await activation.dispose()
        }
      } finally {
        finished.resolve()
        await release()
      }
    },
  }))
}
