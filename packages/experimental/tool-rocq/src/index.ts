/** Optional model tool over the independently compiled ProofStateDiff executable. */

import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-working-directory'
import { RocqResults } from './results.ts'
import type { RocqTrialResponse } from './protocol.ts'
import { renderTrial } from './render.ts'
import { RocqPrefixCache } from './cache.ts'
import { RocqProcessError, runQuery } from './process.ts'
import type { RocqProcessSpec } from './process.ts'
import type { RocqQuery, RocqTrialQuery } from './process.ts'
import type { RocqChanges, RocqRange } from './render.ts'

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
  /** Complete trial report limit in Unicode characters, at least 512 (default 4000). */
  maxReportChars?: number
  /** Maximum candidate sentences shown in a requested trace interval (default 5). */
  maxTraceSteps?: number
  /** Reuse read-only prefixes for rocq_try (default true). */
  cacheEnabled?: boolean
  /** Maximum retained prefix processes (default 2). */
  cacheMaxEntries?: number
  /** Idle prefix lifetime (default 300000 ms). */
  cacheIdleMs?: number
  /** Maximum retained trial snapshots across calling agents (default 4). */
  resultMaxEntries?: number
  /** Snapshot idle expiry, checked on access (default 300000 ms). */
  resultIdleMs?: number
  /** Native stderr diagnostic tail (default 64000 bytes). */
  maxStderrBytes?: number
}

export const Config: z<Config> = z.object({
  binary: z.string().required(), cwd: z.string().required(), binaryArgs: z.array(String).default([]),
  opamSwitch: z.string(), opamCommand: z.string().default('opam'), projectRoot: z.string(), coqArgs: z.array(String).default([]),
  timeoutMs: z.number().default(60_000), graceMs: z.number().default(2_000), maxEvents: z.number().default(1_000_000),
  maxStdoutBytes: z.number().default(16_000_000), maxReportChars: z.number().default(4_000),
  cacheEnabled: z.boolean().default(true), cacheMaxEntries: z.number().default(2), cacheIdleMs: z.number().default(300_000),
  resultMaxEntries: z.number().default(4), resultIdleMs: z.number().default(300_000),
  maxTraceSteps: z.number().default(5), maxStderrBytes: z.number().default(64_000),
})

type ResolvedConfig = Required<Omit<Config, 'opamSwitch' | 'projectRoot'>> & Pick<Config, 'opamSwitch' | 'projectRoot'>

function resolveRequest(args: { file: string; line: number; column: number; changes?: RocqChanges }): RocqQuery {
  if (!args.file.trim() || !Number.isSafeInteger(args.line) || !Number.isSafeInteger(args.column) || args.line < 1 || args.column < 1) {
    throw new Error('rocq_inspect requires a nonempty file and positive integer line/column.')
  }
  return { file: args.file, line: args.line, column: args.column, changes: args.changes ?? 'sentence' }
}

function resolveRange(range: RocqRange | undefined, name: string): RocqRange | null {
  if (range === undefined) return null
  if (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) || range.start < 1 || range.end < range.start) {
    throw new Error(`rocq_try ${name} requires positive safe integers with start <= end.`)
  }
  return { start: range.start, end: range.end }
}

/**
 * Resolve the native backend and register proof inspection and candidate trials for model and PTC calls.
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
  for (const field of ['timeoutMs', 'graceMs', 'maxEvents', 'maxStdoutBytes', 'maxStderrBytes', 'maxReportChars', 'maxTraceSteps', 'cacheMaxEntries', 'cacheIdleMs', 'resultMaxEntries', 'resultIdleMs'] as const) {
    if (!Number.isSafeInteger(resolved[field]) || resolved[field] < 1) throw new Error(`tool-rocq: ${field} must be a positive safe integer`)
  }
  for (const field of ['timeoutMs', 'graceMs', 'cacheIdleMs'] as const) {
    if (resolved[field] > 2_147_483_647) throw new Error(`tool-rocq: ${field} exceeds the Node timer range`)
  }
  if (resolved.maxReportChars < 512) throw new Error('tool-rocq: maxReportChars must be at least 512')
  const results = new RocqResults(resolved.resultMaxEntries, resolved.resultIdleMs)
  const lifetime = new AbortController()
  const active = new Set<Promise<string>>()
  let cache: RocqPrefixCache | undefined
  ctx.on('internal/plugin', (fiber) => {
    if (fiber === ctx.fiber && fiber.uid === null) lifetime.abort(new RocqProcessError('DISPOSED', 'rocq_inspect plugin was unloaded.'))
  })
  ctx.effect(() => async () => {
    lifetime.abort(new RocqProcessError('DISPOSED', 'rocq_inspect plugin was unloaded.'))
    results.clear()
    // Calls report their own failures; unload waits until all process cleanup has settled.
    const [cleanup] = await Promise.allSettled([cache?.dispose(), ...active])
    if (cleanup.status === 'rejected') throw cleanup.reason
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
    maxEvents: resolved.maxEvents, maxStdoutBytes: resolved.maxStdoutBytes,
    maxReportChars: resolved.maxReportChars, maxStderrBytes: resolved.maxStderrBytes,
    ...projectRoot === undefined ? {} : { projectRoot } }
  lifetime.signal.throwIfAborted()
  if (resolved.cacheEnabled) cache = new RocqPrefixCache(ctx.subprocess, spec,
    { maxEntries: resolved.cacheMaxEntries, idleMs: resolved.cacheIdleMs }, lifetime.signal)
  const execute = async (request: RocqQuery | RocqTrialQuery, exec: ToolRunContext): Promise<string> => {
    const pending = (async (): Promise<string> => {
      const signal = AbortSignal.any([exec.signal, lifetime.signal])
      signal.throwIfAborted()
      const tool = 'code' in request ? 'rocq_try' : 'rocq_inspect'
      if (exec.agent === undefined) throw new Error(`${tool} requires a calling agent with a working directory.`)
      const directory = await ctx.workingDirectory.ensure(exec.agent, signal)
      const target = await ctx.fs.resolve(request.file, { cwd: directory, signal })
      if ((await ctx.fs.stat(target, signal))?.type !== 'file') throw new Error(`${tool} source is not a regular file: ${request.file}`)
      const canonical = { ...request, file: ctx.fs.processPath(target) }
      let response: RocqTrialResponse | undefined
      const capture = (value: RocqTrialResponse): void => { response = value }
      const report = cache && 'code' in canonical ? await cache.run(canonical, signal, capture)
        : await runQuery(ctx.subprocess, spec, canonical, signal, capture)
      signal.throwIfAborted()
      if (!('code' in canonical) || response === undefined) return report
      const result = results.retain(exec.agent, response)
      return renderTrial(response, canonical.view, resolved.maxReportChars, { result, read: false })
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
    description: 'Try Coq/Rocq code before the statement at file/line/column, or append at EOF. The selected statement and suffix are excluded; the real prefix preserves imports, scopes and hypotheses. Supply file, line, column and code for a new trial. Default feedback gives a bounded multi-goal overview with shared context once, diagnostics and elapsed time. Returns a result reference: to read other views, supply only result and selectors, without file/line/column/code; this never re-executes the candidate. Frozen results identify their source version and may differ from current source; references expire or are evicted. Select goals={start,end} for an inclusive goal interval, goal=N for one goal, or goal=N with hypotheses={start,end} to page its numbered context without repeating its conclusion. Use steps={start,end} for candidate-sentence changes (including Proof/Qed and bullets), separately from goal/context selectors. All reports share one output limit. Incomplete proofs and ordinary rejected candidates return the last valid state. Unchanged prefixes may be cached, but every new trial executes its complete candidate in an isolated prover. Source is not edited; prover state is discarded. External I/O by tactics/plugins is not rolled back. Apply chosen edits separately and compile. Before costly automation or witness construction, compare logical alternatives and available hypotheses or lemmas; reconsider a route that creates unnecessary obligations.',
    parameters: {
      result: { type: 'string', description: 'Read a retained trial without execution. Supply selectors only; omit file, line, column and code.' },
      goals: { type: 'object', additionalProperties: false, description: 'Inclusive final goal interval; default all goals within the report limit. Use without goal, hypotheses or steps.',
        properties: { start: { type: 'integer', required: true }, end: { type: 'integer', required: true } } },
      file: { type: 'string', description: 'Coq/Rocq .v source file, absolute or session-relative.' },
      line: { type: 'integer', description: 'One-based line inside the statement to replace, or EOF.' },
      column: { type: 'integer', description: 'One-based Unicode scalar column inside that statement, or EOF.' },
      code: { type: 'string', description: 'One or more complete Coq sentences to try. May leave goals open.' },
      steps: { type: 'object', additionalProperties: false, description: `Optional inclusive candidate-sentence interval to trace, at most ${resolved.maxTraceSteps} sentences; omit for final state only.`,
        properties: { start: { type: 'integer', required: true }, end: { type: 'integer', required: true } } },
      goal: { type: 'integer', description: 'One-based remaining goal to display without steps; omit for all goals. Goals are deduplicated across focus groups.' },
      hypotheses: { type: 'object', additionalProperties: false, description: 'Optional inclusive hypothesis interval for the selected final goal; omits the conclusion while paging context. Use without steps.',
        properties: { start: { type: 'integer', required: true }, end: { type: 'integer', required: true } } },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    timeoutMs: resolved.timeoutMs,
    async execute(args, exec) {
      if (args.result !== undefined && [args.file, args.line, args.column, args.code].some(value => value !== undefined)) {
        throw new Error('rocq_try result reads accept selectors only; omit file, line, column and code.')
      }
      if (args.code !== undefined && !args.code.trim()) throw new Error('rocq_try requires a nonempty candidate.')
      const steps = resolveRange(args.steps, 'steps')
      const goals = resolveRange(args.goals, 'goals')
      const hypotheses = resolveRange(args.hypotheses, 'hypotheses')
      if (steps && steps.end - steps.start + 1 > resolved.maxTraceSteps) {
        throw new Error(`rocq_try steps must select at most ${resolved.maxTraceSteps} sentences; narrow the interval.`)
      }
      if (steps && (args.goal !== undefined || goals || hypotheses)) {
        throw new Error('rocq_try steps cannot be combined with goals, goal or hypotheses; omit steps to inspect the final environment.')
      }
      if (goals && (args.goal !== undefined || hypotheses)) throw new Error('rocq_try goals cannot be combined with goal or hypotheses.')
      const goal = args.goal ?? (hypotheses ? 1 : null)
      if (goal !== null && (!Number.isSafeInteger(goal) || goal < 1)) throw new Error('rocq_try goal must be a positive safe integer.')
      const view = { steps, goal, goals, hypotheses }
      if (args.result !== undefined) {
        AbortSignal.any([exec.signal, lifetime.signal]).throwIfAborted()
        if (exec.agent === undefined) throw new Error('rocq_try requires a calling agent with a working directory.')
        const retained = results.read(exec.agent, args.result)
        return renderTrial(retained.response, view, resolved.maxReportChars, { result: retained.id, read: true })
      }
      if (args.file === undefined || args.line === undefined || args.column === undefined || args.code === undefined) {
        throw new Error('rocq_try requires file, line, column and code for a new trial, or result for a read-only view.')
      }
      return execute({ ...resolveRequest({ file: args.file, line: args.line, column: args.column }), code: args.code, view }, exec)
    },
    presentCall: args => ({ card: 'generic', title: 'rocq_try', kind: args.result === undefined ? 'execute' : 'read',
      rawInput: args.code ?? args.result,
      locations: args.file === undefined ? [] : [{ path: args.file, ...args.line === undefined ? {} : { line: args.line } }] }),
  }))

}
