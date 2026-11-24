/** Opt-in projection of completed Bash compilation results and their proof context. */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-spill'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { z } from 'zod'
import { registerCompilerCapture } from './compiler-capture.ts'
import { summarizeCompile } from './compile-output.ts'
import type { RocqProcessSpec } from './process.ts'
import { compiledProofProgress, observeCompileSource } from './compile-progress.ts'
import type { CompileProgressSource } from './compile-progress.ts'

const stream = z.object({ text: z.string(), truncated: z.literal(false) })
const bashResult = z.object({ kind: z.literal('foreground'), cwd: z.string(), exitCode: z.number().int(),
  timedOut: z.literal(false), aborted: z.literal(false), signal: z.null(), stopped: z.undefined().optional(),
  sandbox: z.object({ denied: z.literal(false), runnerFailed: z.boolean().optional() }).optional(), stdout: stream, stderr: stream })

/**
 * Register compilation summaries without changing the original command or canonical tool value.
 * @param ctx - Scoped filesystem, subprocess, tool policy and prompt services.
 * @param spec - Proof progress deadline and compiler output budgets.
 * @param lifetime - Plugin cancellation.
 * @param active - Optional inspections joined during plugin disposal.
 * @param options - Enable compiler summaries, host diagnostics, and saved proof confirmations.
 */
export async function registerCompileFeedback(ctx: Context, spec: Pick<RocqProcessSpec, 'timeoutMs' | 'maxStdoutBytes' | 'maxReportChars'>,
  lifetime: AbortSignal, active: Set<Promise<unknown>>,
  options: { summarize: boolean; proofProgress: boolean; logFailures: boolean }): Promise<void> {
  const prompt = ctx.get('systemPrompt')
  if (!prompt) throw new Error('tool-rocq: compileFeedback requires systemPrompt')
  const capture = options.summarize ? await registerCompilerCapture(ctx, spec, lifetime, active, options.logFailures) : undefined
  const observations = new WeakMap<ToolExecution, CompileProgressSource>()
  if (options.summarize) prompt.section({
    name: 'tool:rocq-compile-feedback', order: prompt.getSectionOrder('TOOL_BASH'),
    text: ({ scope, toolSet }) => ctx.tools.get('bash', scope, toolSet) === undefined ? ''
      : 'Recognized Coq/Rocq builds may return a short status and compiler errors. Read the original log when the result provides a reference. '
        + 'A failure may include proof context from before the failing sentence. OK reports exit code 0. The command defines what was verified.',
  })
  if (options.proofProgress) ctx.on('tools/execute', async (exec, next) => {
    if (exec.name !== 'bash' || lifetime.aborted) return next()
    const signal = AbortSignal.any([exec.signal, lifetime, AbortSignal.timeout(spec.timeoutMs)])
    const pending = observeCompileSource(ctx, exec, signal)
    active.add(pending)
    try {
      const source = await pending
      if (source && !signal.aborted) observations.set(exec, source)
    } catch (error: unknown) {
      if (!signal.aborted) ctx.logger.debug('Could not observe source for Rocq proof progress.', error)
    } finally {
      active.delete(pending)
    }
    return next()
  })
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    const before = observations.get(exec)
    observations.delete(exec)
    if (exec.name !== 'bash' || !exec.agent || result.isError || decision.kind !== 'accept'
      || Object.hasOwn(decision, 'value') || decision.content !== undefined || (!before && !options.summarize)) return decision
    const run = bashResult.safeParse(result.value)
    if (!run.success || run.data.sandbox?.runnerFailed) return decision
    const { cwd, exitCode, stdout, stderr } = run.data
    const summary = summarizeCompile(exitCode, stdout.text, stderr.text)
    const agent = exec.agent
    const signal = AbortSignal.any([lifetime, exec.signal])
    if (signal.aborted || (!before && (!options.summarize || !summary))) return decision
    const output = (async () => {
      let progress: string | undefined
      if (before && exitCode === 0 && !summary?.error) {
        const inspectionSignal = AbortSignal.any([signal, AbortSignal.timeout(spec.timeoutMs)])
        try {
          progress = await compiledProofProgress(ctx, before, cwd, stdout.text, spec.maxStdoutBytes, spec.maxReportChars, inspectionSignal)
        } catch (error: unknown) {
          if (!inspectionSignal.aborted) ctx.logger.debug('Could not confirm Rocq compiler progress.', error)
        }
      }
      if (signal.aborted) return undefined
      const projected = progress ? summarizeCompile(exitCode, stdout.text, stderr.text, true) : options.summarize ? summary : undefined
      const context = projected?.error ? capture?.context(exec, projected.error) : undefined
      const additional = [context, progress].filter(text => text !== undefined).join('\n\n')
      const original = additional ? [...result.content, { type: 'text' as const, text: additional }] : undefined
      if (!projected) return original
      let log: string | undefined
      if (projected.omitted) {
        const spillStore = ctx.get('spillStore')
        if (!spillStore || !result.content.every(block => block.type === 'text')) return original
        try {
          const saved = await spillStore.saveText({ owner: { sessionId: agent.session.id },
            source: { kind: 'tool', toolName: exec.name, callId: exec.callId, label: 'original compiler output' },
            suggestedName: 'rocq-build.txt', content: result.content.map(block => block.text).join('\n') })
          log = `Compiler output summarized. Original log: ${saved.locator}. ${saved.retrievalHint}`
        } catch (error: unknown) {
          ctx.logger.warn('Could not save the original compiler output. Keeping the Bash result.', error)
          return original
        }
      }
      return [{ type: 'text' as const,
        text: [projected.text, context, progress, log, exitCode ? `[exit code: ${exitCode}]` : ''].filter(Boolean).join('\n\n') }]
    })()
    active.add(output)
    try {
      const content = await output
      return lifetime.aborted || exec.signal.aborted || content === undefined ? decision : { kind: 'accept', content,
        ...decision.additionalContexts === undefined ? {} : { additionalContexts: decision.additionalContexts } }
    } finally {
      active.delete(output)
    }
  })
}
