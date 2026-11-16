/** Optional model tool over the independently compiled ProofStateDiff executable. */

import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-working-directory'
import { RocqProcessError, runQuery } from './process.ts'
import type { RocqProcessSpec } from './process.ts'
import type { RocqQuery, RocqTrialQuery } from './process.ts'
import type { RocqChanges } from './render.ts'

/** Cordis plugin name. */
export const name = 'tool-rocq'
/** Execution services required by this optional tool. */
export const inject = ['tools', 'subprocess', 'fs', 'workingDirectory']

/** Native toolchain selection and explicit acquisition/execution budgets. */
export interface Config {
  /** Native executable path in the subprocess execution world. */
  binary: string
  /** Working directory for process launch and relative binary arguments. */
  cwd: string
  /** Fixed arguments before the native query flags; normally empty. */
  binaryArgs?: string[]
  /** Target opam switch; omit to run an already configured environment directly. */
  opamSwitch?: string
  /** opam executable when a switch is selected. */
  opamCommand?: string
  /** Explicit native project root; omit for project-file discovery. */
  projectRoot?: string
  /** Extra Coq arguments, such as absolute -Q/-R mappings. */
  coqArgs?: string[]
  /** Complete query deadline, including opam startup (default 60000 ms). */
  timeoutMs?: number
  /** Termination grace before provider escalation (default 2000 ms). */
  graceMs?: number
  /** Native parser/executor event budget (default 1000000). */
  maxEvents?: number
  /** Native stdout collection bound (default 16000000 bytes). */
  maxStdoutBytes?: number
  /** Native stderr diagnostic tail (default 64000 bytes). */
  maxStderrBytes?: number
}

export const Config: z<Config> = z.object({
  binary: z.string().required(), cwd: z.string().required(), binaryArgs: z.array(String).default([]),
  opamSwitch: z.string(), opamCommand: z.string().default('opam'), projectRoot: z.string(), coqArgs: z.array(String).default([]),
  timeoutMs: z.number().default(60_000), graceMs: z.number().default(2_000), maxEvents: z.number().default(1_000_000),
  maxStdoutBytes: z.number().default(16_000_000), maxStderrBytes: z.number().default(64_000),
})

type ResolvedConfig = Required<Omit<Config, 'opamSwitch' | 'projectRoot'>> & Pick<Config, 'opamSwitch' | 'projectRoot'>

function resolveRequest(args: { file: string; line: number; column: number; changes?: RocqChanges }): RocqQuery {
  if (!args.file.trim() || !Number.isSafeInteger(args.line) || !Number.isSafeInteger(args.column) || args.line < 1 || args.column < 1) {
    throw new Error('rocq_inspect requires a nonempty file and positive integer line/column.')
  }
  return { file: args.file, line: args.line, column: args.column, changes: args.changes ?? 'sentence' }
}

/**
 * Resolve the native backend and register rocq_inspect for model and PTC calls.
 * @param ctx - Scoped tools and execution services.
 * @param config - Loader-validated native configuration.
 * @returns Activation after executable and directory checks finish.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const resolved = config as ResolvedConfig
  for (const field of ['binary', 'cwd', 'opamCommand'] as const) {
    if (!resolved[field].trim()) throw new Error(`tool-rocq: ${field} must be nonempty`)
  }
  if (resolved.opamSwitch !== undefined && !resolved.opamSwitch.trim()) throw new Error('tool-rocq: opamSwitch must be nonempty')
  for (const field of ['timeoutMs', 'graceMs', 'maxEvents', 'maxStdoutBytes', 'maxStderrBytes'] as const) {
    if (!Number.isSafeInteger(resolved[field]) || resolved[field] < 1) throw new Error(`tool-rocq: ${field} must be a positive safe integer`)
  }
  for (const field of ['timeoutMs', 'graceMs'] as const) {
    if (resolved[field] > 2_147_483_647) throw new Error(`tool-rocq: ${field} exceeds the Node timer range`)
  }
  const lifetime = new AbortController()
  const active = new Set<Promise<string>>()
  ctx.on('internal/plugin', (fiber) => {
    if (fiber === ctx.fiber && fiber.uid === null) lifetime.abort(new RocqProcessError('DISPOSED', 'rocq_inspect plugin was unloaded.'))
  })
  ctx.effect(() => async () => {
    lifetime.abort(new RocqProcessError('DISPOSED', 'rocq_inspect plugin was unloaded.'))
    // Calls report their own failures; unload waits until all process cleanup has settled.
    await Promise.allSettled([...active])
  })
  const cwdTarget = await ctx.fs.resolve(resolved.cwd, { signal: lifetime.signal })
  if ((await ctx.fs.stat(cwdTarget, lifetime.signal))?.type !== 'directory') throw new Error('tool-rocq: cwd must be an existing directory')
  const cwd = ctx.fs.processPath(cwdTarget)
  const binaryTarget = await ctx.fs.resolve(resolved.binary, { cwd, signal: lifetime.signal })
  const binary = await ctx.subprocess.resolveExecutable(ctx.fs.processPath(binaryTarget), undefined, lifetime.signal)
  let projectRoot: string | undefined
  if (resolved.projectRoot !== undefined) {
    const target = await ctx.fs.resolve(resolved.projectRoot, { cwd, signal: lifetime.signal })
    if ((await ctx.fs.stat(target, lifetime.signal))?.type !== 'directory') throw new Error('tool-rocq: projectRoot must be an existing directory')
    projectRoot = ctx.fs.processPath(target)
  }
  const argv = resolved.opamSwitch === undefined ? [binary, ...resolved.binaryArgs]
    : [await ctx.subprocess.resolveExecutable(resolved.opamCommand, undefined, lifetime.signal), 'exec', `--switch=${resolved.opamSwitch}`, '--', binary, ...resolved.binaryArgs]
  const spec: RocqProcessSpec = { argv, cwd, coqArgs: resolved.coqArgs, timeoutMs: resolved.timeoutMs, graceMs: resolved.graceMs,
    maxEvents: resolved.maxEvents, maxStdoutBytes: resolved.maxStdoutBytes, maxStderrBytes: resolved.maxStderrBytes,
    ...projectRoot === undefined ? {} : { projectRoot } }
  lifetime.signal.throwIfAborted()
  const execute = async (request: RocqQuery | RocqTrialQuery, exec: ToolRunContext): Promise<string> => {
    const pending = (async (): Promise<string> => {
      const signal = AbortSignal.any([exec.signal, lifetime.signal])
      signal.throwIfAborted()
      const tool = 'code' in request ? 'rocq_try' : 'rocq_inspect'
      if (exec.agent === undefined) throw new Error(`${tool} requires a calling agent with a working directory.`)
      const directory = await ctx.workingDirectory.ensure(exec.agent, signal)
      const target = await ctx.fs.resolve(request.file, { cwd: directory, signal })
      if ((await ctx.fs.stat(target, signal))?.type !== 'file') throw new Error(`${tool} source is not a regular file: ${request.file}`)
      return runQuery(ctx.subprocess, spec, { ...request, file: ctx.fs.processPath(target) }, signal)
    })()
    active.add(pending)
    try {
      return await pending
    } finally {
      active.delete(pending)
    }
  }
  ctx.tools.register(defineTool({
    name: 'rocq_inspect',
    description: 'Inspect a Coq/Rocq sentence and its enclosing proposition. file is absolute or relative to the session directory; line and column start at 1, columns count Unicode characters. changes defaults to sentence (before, sentence diff, current); prefix shows every proof-state change from file start; none shows only current state. Returns a concise text report. Coq dependencies must already be compiled in the configured environment.',
    parameters: {
      file: { type: 'string', required: true, description: 'Coq/Rocq .v source file.' },
      line: { type: 'integer', required: true, description: 'One-based source line.' },
      column: { type: 'integer', required: true, description: 'One-based Unicode scalar column inside the sentence.' },
      changes: { type: 'string', enum: ['none', 'sentence', 'prefix'], description: 'History to show; default sentence.' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    timeoutMs: resolved.timeoutMs,
    async execute(args, exec) {
      return execute(resolveRequest(args), exec)
    },
    presentCall: args => ({ card: 'generic', title: 'rocq_inspect', kind: 'read', locations: [{ path: args.file, line: args.line }] }),
  }))
  ctx.tools.register(defineTool({
    name: 'rocq_try',
    description: 'Try a multi-sentence Coq/Rocq candidate before the sentence at file/line/column, or append at EOF. The selected original sentence and later source are not executed. Replays the real prefix with its imports, scopes and local hypotheses; does not edit the source. Returns each successful step’s state changes, remaining goals, candidate-local error location and elapsed time. Incomplete proofs are allowed. Each call uses a disposable prover; Coq state is discarded, but external I/O by tactics/plugins is not rolled back. Apply a chosen candidate separately and compile to verify the complete proof.',
    parameters: {
      file: { type: 'string', required: true, description: 'Coq/Rocq .v source file, absolute or session-relative.' },
      line: { type: 'integer', required: true, description: 'One-based line inside the statement to replace, or EOF.' },
      column: { type: 'integer', required: true, description: 'One-based Unicode scalar column inside that statement, or EOF.' },
      code: { type: 'string', required: true, description: 'One or more complete Coq sentences to try. May leave goals open.' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    timeoutMs: resolved.timeoutMs,
    async execute(args, exec) {
      if (!args.code.trim()) throw new Error('rocq_try requires a nonempty candidate.')
      return execute({ ...resolveRequest(args), code: args.code }, exec)
    },
    presentCall: args => ({ card: 'generic', title: 'rocq_try', kind: 'execute',
      rawInput: args.code, locations: [{ path: args.file, line: args.line }] }),
  }))

}
