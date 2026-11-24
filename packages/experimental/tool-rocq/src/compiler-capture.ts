/** Bind a compiler wrapper and its diagnostic output to one foreground Bash call. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-shell-env'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { constants } from 'node:fs'
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import type { CompileError } from './compile-output.ts'
import type { RocqProcessSpec } from './process.ts'

const location = z.object({ file: z.string(), line: z.number().int().positive(),
  column: z.number().int().nonnegative().optional(), message: z.string() })
const report = location.extend({ context: z.string() })
const failure = location.extend({
  reason: z.enum(['unsupported-arguments', 'capture-setup-failed', 'missing-byte-column', 'diagnostic-source-mismatch',
    'source-changed', 'invalid-source-position', 'timing-unavailable', 'sentence-boundary-unmatched', 'replay-budget-used',
    'replay-process-failed', 'replay-error-unmatched', 'proof-state-unavailable', 'capture-io-failed']),
  replayMs: z.number().int().nonnegative().optional(),
})

type CaptureFailure = Pick<z.infer<typeof failure>, 'reason' | 'replayMs'>
type HostFailure = 'capture-unavailable' | 'compiler-not-observed' | 'diagnostic-unmatched' | 'report-unreadable'

function shellWord(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

async function readReport<T>(path: string, maxBytes: number, schema: z.ZodType<T>): Promise<T | undefined> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  })
  if (handle === undefined) return undefined
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > maxBytes) throw new Error('Invalid Rocq capture report file')
    const buffer = Buffer.alloc(info.size)
    const { bytesRead } = await handle.read(buffer, 0, info.size, 0)
    if (bytesRead !== info.size) throw new Error('Incomplete Rocq capture report file')
    return schema.parse(JSON.parse(buffer.toString('utf8')))
  } finally {
    await handle.close()
  }
}

function matches(value: z.infer<typeof location> | undefined, error: CompileError): boolean {
  return value !== undefined && value.file === error.file && value.line === error.line && value.column === error.byteColumn
    && error.text.includes(value.message)
}

function logFailure(exec: ToolExecution, error: CompileError, outcome: CaptureFailure | { reason: HostFailure }): void {
  process.stderr.write('dsh: rocq-compile-feedback ' + JSON.stringify({ callId: exec.callId, file: error.file,
    line: error.line, column: error.byteColumn, ...outcome }) + '\n')
}

/** Proof context collected during the original Bash call and consumed by its result formatter. */
export interface CompilerCapture {
  /**
   * Match a captured compiler error to the visible diagnostic and optionally log why context is missing.
   * @param exec - the completed Bash call.
   * @param error - the diagnostic selected from that call's output.
   * @returns the proof context before the matching failure, if available.
   */
  context(exec: ToolExecution, error: CompileError): string | undefined
}

/**
 * Observe named compiler calls in foreground Bash on a shared POSIX filesystem.
 * @param ctx - shell environment, tool execution and filesystem providers.
 * @param spec - compiler output budgets.
 * @param lifetime - cancellation for the owning Rocq plugin.
 * @param active - in-flight collectors joined when the plugin unloads.
 * @param logFailures - whether to report unavailable state on host stderr.
 * @returns the compiler collector, including a diagnostic for hosts that cannot run the wrapper.
 */
export async function registerCompilerCapture(
  ctx: Context, spec: Pick<RocqProcessSpec, 'maxStdoutBytes' | 'maxReportChars'>,
  lifetime: AbortSignal, active: Set<Promise<unknown>>, logFailures: boolean,
): Promise<CompilerCapture> {
  const shellEnv = ctx.get('shellEnv')
  const parent = tmpdir()
  if (!shellEnv || process.platform === 'win32' || process.env.PATH === undefined
    || ctx.fs.processPathFromHostPath(parent) !== parent || parent.includes(delimiter)) {
    return { context(exec, error) {
      if (logFailures) logFailure(exec, error, { reason: 'capture-unavailable' })
      return undefined
    } }
  }

  const directory = await mkdtemp(join(parent, 'dsh-rocq-compiler-'))
  ctx.effect(() => async () => {
    await Promise.allSettled(active)
    await rm(directory, { recursive: true, force: true })
  })
  const helper = fileURLToPath(new URL('../src/compiler-probe.mjs', import.meta.url))
  const launcher = '#!/bin/sh\nexec '
    + (process.versions.electron ? 'env ELECTRON_RUN_AS_NODE=1 ' : '')
    + [process.execPath, helper].map(shellWord).join(' ') + ' "$0" '
    + [directory, String(spec.maxStdoutBytes), String(spec.maxReportChars), String(logFailures)]
      .map(shellWord).join(' ')
    + ' "$@"\n'
  await Promise.all(['coqc', 'rocq'].map(name => writeFile(join(directory, name), launcher, { flag: 'wx', mode: 0o700 })))

  const pending = new WeakMap<ToolExecution, string>()
  const captured = new WeakMap<ToolExecution, {
    context: z.infer<typeof report> | undefined
    failure: z.infer<typeof failure> | undefined
    unreadable: boolean
  }>()
  ctx.effect(() => shellEnv.register({
    name: 'rocq-compiler-capture',
    variables: {
      DSH_ROCQ_CAPTURE: { description: 'Private output directory for this call’s Rocq compiler feedback.' },
    },
    resolve: (exec) => {
      const path = pending.get(exec)
      return path === undefined ? {} : { DSH_ROCQ_CAPTURE: path }
    },
    resolvePath: exec => pending.has(exec) ? directory : undefined,
  }))
  ctx.on('tools/execute', async (exec, next) => {
    if (exec.name !== 'bash' || !exec.agent || lifetime.aborted
      || (typeof exec.arguments === 'object' && exec.arguments !== null
        && 'run_in_background' in exec.arguments && exec.arguments.run_in_background === true)) return next()
    const collect = (async () => {
      let path: string
      try {
        path = await mkdtemp(join(directory, 'call-'))
      } catch (error: unknown) {
        ctx.logger.debug('Could not prepare Rocq compiler capture.', error)
        return next()
      }
      pending.set(exec, path)
      try {
        const result = await next()
        if (!exec.signal.aborted && !lifetime.aborted) {
          const [success, miss] = await Promise.allSettled([
            readReport(join(path, 'context.json'), spec.maxStdoutBytes, report),
            logFailures ? readReport(join(path, 'failure.json'), spec.maxStdoutBytes, failure) : Promise.resolve(undefined),
          ])
          captured.set(exec, { context: success.status === 'fulfilled' ? success.value : undefined,
            failure: miss.status === 'fulfilled' ? miss.value : undefined,
            unreadable: success.status === 'rejected' || miss.status === 'rejected' })
        }
        return result
      } finally {
        pending.delete(exec)
        try {
          await rm(path, { recursive: true, force: true })
        } catch (error: unknown) {
          ctx.logger.debug('Could not remove Rocq compiler capture.', error)
        }
      }
    })()
    active.add(collect)
    try {
      return await collect
    } finally {
      active.delete(collect)
    }
  })
  return {
    context(exec, error) {
      const value = captured.get(exec)
      captured.delete(exec)
      if (value?.context && matches(value.context, error)) {
        return 'Proof context before the failing sentence (captured Rocq compile):\n' + value.context.context
      }
      if (!logFailures) return undefined
      if (value?.failure && matches(value.failure, error)) {
        const { reason, replayMs } = value.failure
        logFailure(exec, error, { reason, replayMs })
      } else {
        const reason = value?.unreadable ? 'report-unreadable'
          : value?.context || value?.failure ? 'diagnostic-unmatched' : 'compiler-not-observed'
        logFailure(exec, error, { reason })
      }
      return undefined
    },
  }
}
