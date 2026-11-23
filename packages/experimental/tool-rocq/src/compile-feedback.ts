/** Opt-in projection of completed Bash compilation results and their proof context. */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-spill'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { summarizeCompile } from './compile-output.ts'
import type { CompileError } from './compile-output.ts'
import { RocqProcessError, runQuery } from './process.ts'
import type { RocqProcessSpec } from './process.ts'
import type { RocqBackendResponse } from './protocol.ts'
import { diagnosticText, renderCompileContext } from './render.ts'
import { compiledProofProgress, observeCompileSource } from './compile-progress.ts'
import type { CompileProgressSource } from './compile-progress.ts'

const stream = z.object({ text: z.string(), truncated: z.literal(false) })
const bashResult = z.object({ kind: z.literal('foreground'), cwd: z.string(), exitCode: z.number().int(),
  timedOut: z.literal(false), aborted: z.literal(false), signal: z.null(), stopped: z.undefined().optional(),
  sandbox: z.object({ denied: z.literal(false), runnerFailed: z.boolean().optional() }).optional(), stdout: stream, stderr: stream })
type Inspection = { key: string; context: string }

function lineColumn(data: Uint8Array, line: number, byteColumn: number): number | undefined {
  const source = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  let start = 0
  for (let row = 1; row < line; row++) {
    const newline = source.indexOf(10, start)
    if (newline < 0) return undefined
    start = newline + 1
  }
  const end = source.indexOf(10, start)
  if (start + byteColumn > (end < 0 ? source.length : end)) return undefined
  const prefix = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(source.subarray(start, start + byteColumn))
  return Array.from(prefix).length + 1
}

async function inspectError(ctx: Context, spec: RocqProcessSpec, cwd: string, error: CompileError,
  previous: string | undefined, signal: AbortSignal): Promise<Inspection | undefined> {
  const { file, line, byteColumn } = error
  if (!Number.isSafeInteger(line) || line < 1 || byteColumn === undefined
    || !Number.isSafeInteger(byteColumn) || byteColumn < 0) return undefined
  const target = await ctx.fs.resolve(file, { cwd, signal })
  const info = await ctx.fs.stat(target, signal)
  if (info?.type !== 'file') return undefined
  const key = createHash('sha256').update(JSON.stringify([target.targetKey, info.version, error.text])).digest('hex')
  if (previous === key) return { key, context: 'Proof context for this source version was already reported.' }
  const data = await ctx.fs.readBytes(target, signal, spec.maxStdoutBytes)
  const column = lineColumn(data, line, byteColumn)
  if (column === undefined) return undefined
  let response: RocqBackendResponse | undefined
  try {
    await runQuery(ctx.subprocess, spec, { file: ctx.fs.processPath(target), line, column, changes: 'none' },
      signal, undefined, (value) => { response = value })
  } catch (error: unknown) {
    if (!(error instanceof RocqProcessError) || error.code !== 'ROCQ_EXECUTION_FAILED') throw error
  }
  if (response?.status !== 'error' || !response.lastSuccessfulState?.proof) return undefined
  const failure = response.error.details?.sentence?.range
  if (failure === undefined || failure.start.line > line || failure.end.line < line
    || (failure.start.line === line && failure.start.column > column)
    || (failure.end.line === line && failure.end.column < column)) return undefined
  const rawMessage = response.error.details?.diagnostics?.find(item => item.severity === 'error')?.message
  const message = rawMessage === undefined ? '' : diagnosticText(rawMessage)
  if (!message || !error.text.replace(/\s+/gu, ' ').includes(message.replace(/\s+/gu, ' '))) return undefined
  if ((await ctx.fs.stat(target, signal))?.version !== info.version) return undefined
  return { key, context: renderCompileContext(response.lastSuccessfulState, spec.maxReportChars) }
}

/**
 * Register compilation summaries without changing the original command or canonical tool value.
 * @param ctx - Scoped filesystem, subprocess, tool policy and prompt services.
 * @param spec - Same native environment as rocq_inspect, with the automatic inspection deadline.
 * @param lifetime - Plugin cancellation.
 * @param active - Optional inspections joined during plugin disposal.
 * @param options - Enable compiler error summaries and saved proof confirmations independently.
 */
export function registerCompileFeedback(ctx: Context, spec: RocqProcessSpec, lifetime: AbortSignal, active: Set<Promise<unknown>>,
  options: { summarize: boolean; proofProgress: boolean }): void {
  const prompt = ctx.get('systemPrompt')
  if (!prompt) throw new Error('tool-rocq: compileFeedback requires systemPrompt')
  const previous = new WeakMap<NonNullable<ToolExecution['agent']>, string>()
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
      const original = progress === undefined ? undefined : [...result.content, { type: 'text' as const, text: progress }]
      if (signal.aborted) return undefined
      const projected = progress ? summarizeCompile(exitCode, stdout.text, stderr.text, true) : options.summarize ? summary : undefined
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
      let context: string | undefined
      if (projected.error && ctx.tools.get('rocq_inspect', agent, exec.toolSet)) {
        const inspectionSignal = AbortSignal.any([signal, AbortSignal.timeout(spec.timeoutMs)])
        try {
          const inspected = await inspectError(ctx, spec, cwd, projected.error, previous.get(agent), inspectionSignal)
          if (inspected && !inspectionSignal.aborted) {
            context = inspected.context
            previous.set(agent, inspected.key)
          }
        } catch (error: unknown) {
          if (!inspectionSignal.aborted) ctx.logger.debug('Automatic proof inspection was unavailable.', error)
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
