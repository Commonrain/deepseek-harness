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

const stream = z.object({ text: z.string(), truncated: z.literal(false) })
const bashResult = z.object({ kind: z.literal('foreground'), cwd: z.string(), exitCode: z.number().int(),
  timedOut: z.literal(false), aborted: z.literal(false), signal: z.null(), stopped: z.undefined().optional(),
  sandbox: z.object({ denied: z.literal(false), runnerFailed: z.boolean().optional() }).optional(), stdout: stream, stderr: stream })
const bashArgs = z.object({ command: z.string() })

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
  const directory = await ctx.fs.resolve(spec.projectRoot ?? cwd, { signal })
  const target = await ctx.fs.resolve(file, { cwd, signal })
  if (!ctx.fs.contains(directory, target)) return undefined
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
 */
export function registerCompileFeedback(ctx: Context, spec: RocqProcessSpec, lifetime: AbortSignal, active: Set<Promise<unknown>>): void {
  const prompt = ctx.get('systemPrompt')
  if (!prompt) throw new Error('tool-rocq: compileFeedback requires systemPrompt')
  const previous = new WeakMap<NonNullable<ToolExecution['agent']>, string>()
  prompt.section({
    name: 'tool:rocq-compile-feedback', order: prompt.getSectionOrder('TOOL_BASH'),
    text: ({ scope, toolSet }) => ctx.tools.get('bash', scope, toolSet) === undefined ? ''
      : 'Recognized Coq/Rocq builds may return a short status and compiler errors. Read the original log when the result provides a reference. '
        + 'A failure may include proof context from before the failing sentence. OK reports exit code 0. The command defines what was verified.',
  })
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (exec.name !== 'bash' || !exec.agent || result.isError || decision.kind !== 'accept'
      || Object.hasOwn(decision, 'value') || decision.content !== undefined) return decision
    const args = bashArgs.safeParse(exec.arguments)
    const run = bashResult.safeParse(result.value)
    if (!args.success || !run.success || run.data.sandbox?.runnerFailed) return decision
    const { cwd, exitCode, stdout, stderr } = run.data
    const summary = summarizeCompile(args.data.command, exitCode, stdout.text, stderr.text)
    if (!summary) return decision
    const agent = exec.agent
    const signal = AbortSignal.any([lifetime, exec.signal])
    const output = (async () => {
      let log: string | undefined
      if (summary.omitted) {
        const spillStore = ctx.get('spillStore')
        if (!spillStore || !result.content.every(block => block.type === 'text')) return undefined
        try {
          const saved = await spillStore.saveText({ owner: { sessionId: agent.session.id },
            source: { kind: 'tool', toolName: exec.name, callId: exec.callId, label: 'original compiler output' },
            suggestedName: 'rocq-build.txt', content: result.content.map(block => block.text).join('\n') })
          log = `Compiler output summarized. Original log: ${saved.locator}. ${saved.retrievalHint}`
        } catch (error: unknown) {
          ctx.logger.warn('Could not save the original compiler output. Keeping the Bash result.', error)
          return undefined
        }
      }
      let context: string | undefined
      if (summary.error && ctx.tools.get('rocq_inspect', agent, exec.toolSet)) {
        const inspectionSignal = AbortSignal.any([signal, AbortSignal.timeout(spec.timeoutMs)])
        try {
          const inspected = await inspectError(ctx, spec, cwd, summary.error, previous.get(agent), inspectionSignal)
          if (inspected && !inspectionSignal.aborted) {
            context = inspected.context
            previous.set(agent, inspected.key)
          }
        } catch (error: unknown) {
          if (!inspectionSignal.aborted) ctx.logger.debug('Automatic proof inspection was unavailable.', error)
        }
      }
      if (signal.aborted) return undefined
      return [summary.text, context, log, exitCode ? `[exit code: ${exitCode}]` : ''].filter(Boolean).join('\n\n')
    })()
    active.add(output)
    try {
      const text = await output
      return text === undefined ? decision : { kind: 'accept', content: [{ type: 'text', text }],
        ...decision.additionalContexts === undefined ? {} : { additionalContexts: decision.additionalContexts } }
    } finally {
      active.delete(output)
    }
  })
}
