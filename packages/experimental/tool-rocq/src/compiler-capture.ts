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

const report = z.object({ file: z.string(), line: z.number().int().positive(),
  column: z.number().int().nonnegative(), message: z.string(), context: z.string() })

function shellWord(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

async function readReport(path: string, maxBytes: number): Promise<z.infer<typeof report> | undefined> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > maxBytes) return undefined
    const buffer = Buffer.alloc(info.size)
    const { bytesRead } = await handle.read(buffer, 0, info.size, 0)
    if (bytesRead !== info.size) return undefined
    return report.parse(JSON.parse(buffer.toString('utf8')))
  } finally {
    await handle.close()
  }
}

/** Proof context collected during the original Bash call and consumed by its result formatter. */
export interface CompilerCapture {
  /**
   * Match a captured compiler error to the visible diagnostic.
   * @param exec - the completed Bash call.
   * @param error - the diagnostic selected from that call's output.
   * @returns the proof context before the matching failure, if available.
   */
  context(exec: ToolExecution, error: CompileError): string | undefined
}

/**
 * Observe named compiler calls in foreground Bash on a shared POSIX filesystem.
 * @param ctx - shell environment, tool execution and filesystem providers.
 * @param spec - diagnostic replay and output budgets.
 * @param lifetime - cancellation for the owning Rocq plugin.
 * @param active - in-flight collectors joined when the plugin unloads.
 * @returns the collector when the Bash host can run the local wrapper.
 */
export async function registerCompilerCapture(
  ctx: Context, spec: Pick<RocqProcessSpec, 'timeoutMs' | 'maxStdoutBytes' | 'maxReportChars'>,
  lifetime: AbortSignal, active: Set<Promise<unknown>>,
): Promise<CompilerCapture | undefined> {
  const shellEnv = ctx.get('shellEnv')
  const parent = tmpdir()
  if (!shellEnv || process.platform === 'win32' || process.env.PATH === undefined
    || ctx.fs.processPathFromHostPath(parent) !== parent || parent.includes(delimiter)) return undefined

  const directory = await mkdtemp(join(parent, 'dsh-rocq-compiler-'))
  ctx.effect(() => async () => {
    await Promise.allSettled(active)
    await rm(directory, { recursive: true, force: true })
  })
  const helper = fileURLToPath(new URL('../src/compiler-probe.mjs', import.meta.url))
  const launcher = '#!/bin/sh\nexec '
    + (process.versions.electron ? 'env ELECTRON_RUN_AS_NODE=1 ' : '')
    + [process.execPath, helper].map(shellWord).join(' ') + ' "$0" '
    + [directory, String(spec.maxStdoutBytes), String(spec.maxReportChars), String(spec.timeoutMs)].map(shellWord).join(' ')
    + ' "$@"\n'
  await Promise.all(['coqc', 'rocq'].map(name => writeFile(join(directory, name), launcher, { flag: 'wx', mode: 0o700 })))

  const pending = new WeakMap<ToolExecution, string>()
  const captured = new WeakMap<ToolExecution, z.infer<typeof report>>()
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
          try {
            const value = await readReport(join(path, 'context.json'), spec.maxStdoutBytes)
            if (value !== undefined) captured.set(exec, value)
          } catch (error: unknown) {
            if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
              ctx.logger.debug('Could not read Rocq compiler capture.', error)
            }
          }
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
      if (value?.file !== error.file || value.line !== error.line || value.column !== error.byteColumn
        || !error.text.includes(value.message)) return undefined
      return 'Proof context before the failing sentence (captured Rocq compile):\n' + value.context
    },
  }
}
