/** Optional model tool over the independently compiled ProofStateDiff executable. */

import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import { createHash } from 'node:crypto'
import { relative } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-working-directory'
import { RocqResults } from './results.ts'
import { applyCandidate, reviseCandidate } from './candidate.ts'
import { registerCompileFeedback } from './compile-feedback.ts'
import type { RocqTrialResponse } from './protocol.ts'
import { renderTrial } from './render.ts'
import { RocqPrefixCache } from './cache.ts'
import { RocqProcessError, runQuery } from './process.ts'
import type { RocqProcessSpec } from './process.ts'
import type { RocqQuery, RocqTrialQuery } from './process.ts'
import type { RocqChanges, RocqRange, RocqTrialView } from './render.ts'

/** Cordis plugin name. */
export const name = 'tool-rocq'
/** Execution services required by this optional tool. */
export const inject = ['tools', 'subprocess', 'fs', 'workingDirectory']

/** Native toolchain selection and explicit acquisition/execution budgets. */
export interface Config {
  /** Native executable path, required with cwd to register Rocq query tools. */
  binary?: string
  /** Native backend working directory, required when binary is set. */
  cwd?: string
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
  /** Maximum ordered alternatives in one rocq_try call (default 4). */
  maxAlternatives?: number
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
  /** Summarize recognized foreground Bash builds and inspect the first proof error (default false). */
  compileFeedback?: boolean
  /** Log unavailable compiler proof context to host stderr when compile feedback is enabled (default false). */
  compileFeedbackLogFailures?: boolean
  /** Report verified proof closes in saved source (default false). */
  proofProgress?: boolean
  /** Maximum source files considered by a project declaration lookup (default 512). */
  lookupMaxFiles?: number
  /** Maximum bytes read from each lookup source or compiler index (default 2000000). */
  lookupMaxFileBytes?: number
  /** Maximum names, symbols, and results per lookup (default 12). */
  lookupMaxResults?: number
}

export const Config: z<Config> = z.object({
  binary: z.string(), cwd: z.string(), binaryArgs: z.array(String).default([]),
  opamSwitch: z.string(), opamCommand: z.string().default('opam'), projectRoot: z.string(), coqArgs: z.array(String).default([]),
  timeoutMs: z.number().default(60_000), graceMs: z.number().default(2_000), maxEvents: z.number().default(1_000_000),
  maxStdoutBytes: z.number().default(16_000_000), maxReportChars: z.number().default(4_000),
  cacheEnabled: z.boolean().default(true), cacheMaxEntries: z.number().default(2), cacheIdleMs: z.number().default(300_000),
  resultMaxEntries: z.number().default(4), resultIdleMs: z.number().default(300_000),
  maxTraceSteps: z.number().default(5), maxAlternatives: z.number().min(2).default(4), maxStderrBytes: z.number().default(64_000),
  proofProgress: z.boolean().default(false),
  compileFeedback: z.boolean().default(false), compileFeedbackLogFailures: z.boolean().default(false),
  lookupMaxFiles: z.number().default(512), lookupMaxFileBytes: z.number().default(2_000_000), lookupMaxResults: z.number().default(12),
})

type OptionalBackendConfig = Pick<Config, 'binary' | 'cwd' | 'opamSwitch' | 'projectRoot'>
type ResolvedConfig = Required<Omit<Config, keyof OptionalBackendConfig>> & OptionalBackendConfig
type CallingAgent = NonNullable<ToolRunContext['agent']>

function resolveRequest(args: { file: string; line: number; column: number; changes?: RocqChanges }, tool = 'rocq_inspect'): RocqQuery {
  if (!args.file.trim() || !Number.isSafeInteger(args.line) || !Number.isSafeInteger(args.column) || args.line < 1 || args.column < 1) {
    throw new Error(`${tool} requires a nonempty file and positive integer line/column.`)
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
  const { binary: backend, cwd: backendCwd } = resolved
  if ((backend === undefined) !== (backendCwd === undefined)) throw new Error('tool-rocq: binary and cwd are required together')
  if (backend === undefined && !resolved.compileFeedback && !resolved.proofProgress) {
    throw new Error('tool-rocq: configure binary and cwd or enable compiler feedback or proof progress')
  }
  for (const field of ['binary', 'cwd', 'opamCommand'] as const) {
    if (resolved[field]?.trim() === '') throw new Error(`tool-rocq: ${field} must be nonempty`)
  }
  if (resolved.opamSwitch !== undefined && !resolved.opamSwitch.trim()) throw new Error('tool-rocq: opamSwitch must be nonempty')
  for (const field of ['timeoutMs', 'graceMs', 'maxEvents', 'maxStdoutBytes', 'maxStderrBytes', 'maxReportChars', 'maxTraceSteps', 'cacheMaxEntries',
    'cacheIdleMs', 'resultMaxEntries', 'resultIdleMs', 'lookupMaxFiles', 'lookupMaxFileBytes', 'lookupMaxResults', 'maxAlternatives'] as const) {
    if (!Number.isSafeInteger(resolved[field]) || resolved[field] < 1) throw new Error(`tool-rocq: ${field} must be a positive safe integer`)
  }
  const maxTimerMs = 2_147_483_647
  for (const field of ['timeoutMs', 'graceMs', 'cacheIdleMs'] as const) {
    if (resolved[field] > maxTimerMs) throw new Error(`tool-rocq: ${field} exceeds the Node timer range`)
  }
  if (resolved.maxReportChars < 512) throw new Error('tool-rocq: maxReportChars must be at least 512')
  const results = new RocqResults(resolved.resultMaxEntries, resolved.resultIdleMs)
  const lifetime = new AbortController()
  const active = new Set<Promise<unknown>>()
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
  if (resolved.compileFeedback || resolved.proofProgress) await registerCompileFeedback(ctx, {
    timeoutMs: resolved.timeoutMs,
    maxStdoutBytes: resolved.maxStdoutBytes, maxReportChars: resolved.maxReportChars,
  }, lifetime.signal, active, { summarize: resolved.compileFeedback, proofProgress: resolved.proofProgress,
    logFailures: resolved.compileFeedbackLogFailures })
  if (resolved.proofProgress) {
    const prompt = ctx.get('systemPrompt')
    if (!prompt) throw new Error('tool-rocq: proofProgress requires systemPrompt')
    prompt.section({
      name: 'tool:rocq-proof-progress', order: prompt.getSectionOrder('TOOL_BASH'),
      text: ({ scope, toolSet }) => ctx.tools.get('bash', scope, toolSet) === undefined ? ''
        : 'Use -time on direct full Coq/Rocq file builds to record saved proof progress.',
    })
  }
  if (backend === undefined || backendCwd === undefined) return
  const cwdTarget = await ctx.fs.resolve(backendCwd, { signal: lifetime.signal })
  if ((await ctx.fs.stat(cwdTarget, lifetime.signal))?.type !== 'directory') throw new Error('tool-rocq: cwd must be an existing directory')
  const cwd = ctx.fs.processPath(cwdTarget)
  const binaryTarget = await ctx.fs.resolve(backend, { cwd, signal: lifetime.signal })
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
  const sandbox = ctx.get('sandboxPolicy')
  if (ctx.fs.sandboxMode !== undefined && !sandbox) throw new Error('tool-rocq: the mounted filesystem requires sandboxPolicy for candidate edits')
  const withAgent = async (exec: ToolRunContext, run: (agent: CallingAgent, signal: AbortSignal) => Promise<string>): Promise<string> => {
    const pending = (async (): Promise<string> => {
      const signal = AbortSignal.any([exec.signal, lifetime.signal])
      signal.throwIfAborted()
      if (exec.agent === undefined) throw new Error(`${exec.name} requires a calling agent with a working directory.`)
      return run(exec.agent, signal)
    })()
    active.add(pending)
    try {
      return await pending
    } finally {
      active.delete(pending)
    }
  }
  const runNative = async (request: RocqQuery | RocqTrialQuery, signal: AbortSignal) => {
    let response: RocqTrialResponse | undefined
    const capture = (value: RocqTrialResponse): void => { response = value }
    const report = cache && 'code' in request ? await cache.run(request, signal, capture)
      : await runQuery(ctx.subprocess, spec, request, signal, capture)
    signal.throwIfAborted()
    return { report, response }
  }
  const resolveSource = async (request: RocqQuery, agent: CallingAgent, signal: AbortSignal): Promise<RocqQuery> => {
    const directory = await ctx.workingDirectory.ensure(agent, signal)
    const target = await ctx.fs.resolve(request.file, { cwd: directory, signal })
    if ((await ctx.fs.stat(target, signal))?.type !== 'file') throw new RocqProcessError('SOURCE_FILE', `Source is not a regular file: ${request.file}`)
    return { ...request, file: ctx.fs.processPath(target) }
  }
  const renderRetained = (request: RocqTrialQuery, agent: CallingAgent, response: RocqTrialResponse,
    hasCandidate: boolean, heading = ''): string => {
    const { file, line, column, code } = request
    const result = results.retain(agent, response, { file, line, column, code }, relative(spec.cwd, file), hasCandidate)
    return heading + renderTrial(response, request.view, resolved.maxReportChars - heading.length, { result, read: false, hasCandidate })
  }
  const runTrial = async (request: RocqTrialQuery, agent: CallingAgent, signal: AbortSignal): Promise<string> => {
    if (!request.code.trim()) throw new RocqProcessError('CANDIDATE_EDIT', 'The candidate must be nonempty.')
    const hasCandidate = Buffer.byteLength(request.code) <= spec.maxStdoutBytes
    if (!hasCandidate && request.expectedSourceVersion !== undefined) {
      throw new RocqProcessError('INPUT_LIMIT', 'The revised candidate exceeds maxStdoutBytes; shorten it or increase the limit.')
    }
    const { response, report } = await runNative(request, signal)
    if (response === undefined) return report
    return renderRetained(request, agent, response, hasCandidate)
  }
  const runAlternatives = async (source: RocqQuery, alternatives: readonly string[], stop: 'accepted' | 'no-goals',
    view: RocqTrialView, agent: CallingAgent, signal: AbortSignal): Promise<string> => {
    const deadline = new AbortController()
    const timer = setTimeout(() => {
      deadline.abort(new RocqProcessError('TIMEOUT', `rocq_try alternatives exceeded ${spec.timeoutMs} ms. Start a shorter batch.`))
    }, spec.timeoutMs)
    const combined = AbortSignal.any([signal, deadline.signal])
    let expectedSourceVersion: string | undefined
    let rejected = 0
    try {
      for (const [index, code] of alternatives.entries()) {
        const request = { ...source, code, view, ...expectedSourceVersion === undefined ? {} : { expectedSourceVersion } }
        const { response } = await runNative(request, combined)
        if (response === undefined) throw new RocqProcessError('PROTOCOL', 'ProofStateDiff returned no trial result.')
        expectedSourceVersion = response.sourceVersion
        if (response.status === 'error') rejected++
        const proof = response.state?.proof
        const solved = proof != null && !proof.goals.length && !proof.unfocusedGoals.length
          && !proof.shelvedGoals.length && !proof.givenUpGoals.length
        const matched = response.status === 'ok' && response.changes.length > 0 && (stop === 'accepted' || solved)
        const tried = index + 1
        if (matched || tried === alternatives.length) {
          const heading = matched
            ? `Alternative ${tried} matched (${tried}/${alternatives.length} tried, ${rejected} rejected).\n`
            : `No match (${tried} tried, ${rejected} rejected). Last alternative:\n`
          return renderRetained(request, agent, response, true, heading)
        }
      }
      throw new Error('Expected at least one Rocq alternative.')
    } finally {
      clearTimeout(timer)
    }
  }
  const trialGuardMs = resolved.timeoutMs + 2 * resolved.graceMs
  const readCandidate = (agent: CallingAgent, reference: string) => {
    const { candidate, response } = results.read(agent, reference)
    if (candidate === undefined) throw new RocqProcessError('CANDIDATE_UNAVAILABLE', 'This result retained feedback only because the candidate exceeded maxStdoutBytes. Start a shorter trial.')
    return { candidate, response }
  }
  ctx.tools.register(defineTool({
    name: 'rocq_lookup',
    description: 'Find Coq/Rocq declarations in the real environment before a source sentence. Look up known names in one call or search by a Rocq Search pattern, symbols, module, or the focused goal. Results include signatures and whether the declaration can be used at this position. Project scope also finds declarations in mapped source files and identifies import candidates. Default to statements. Expand one fully qualified name with view proof or definition to read its source body.',
    parameters: {
      file: { type: 'string', required: true, description: 'Coq/Rocq context file, absolute or session-relative.' },
      line: { type: 'integer', required: true, description: 'One-based source line at the statement to query before. Use EOF for the final environment.' },
      column: { type: 'integer', required: true, description: 'One-based Unicode scalar column.' },
      names: { type: 'array', items: { type: 'string' }, description: 'Exact short or fully qualified names. Use without pattern, symbols or goal.' },
      pattern: { type: 'string', description: 'Rocq Search argument, such as "(_ = _)" or "(length _)". Supply the pattern without the Search command.' },
      symbols: { type: 'array', items: { type: 'string' }, description: 'Require each symbol in a matching declaration. Also filters project source matches by the symbol basenames.' },
      goal: { type: 'boolean', description: 'Match the first focused goal in the current proof.' },
      module: { type: 'string', description: 'Restrict results to a fully qualified module and its descendants.' },
      scope: { type: 'string', enum: ['environment', 'project'], description: 'Default environment. Use project to also search mapped source files.' },
      view: { type: 'string', enum: ['statement', 'definition', 'proof'], description: 'Default statement. For a source body, supply one fully qualified name and select its definition or proof.' },
      limit: { type: 'integer', description: `Maximum matches, up to ${resolved.lookupMaxResults}.` },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    timeoutMs: resolved.timeoutMs,
    async execute(args, exec) {
      const { file, line, column, ...lookup } = args
      return withAgent(exec, async (agent, signal) => {
        const request = await resolveSource(resolveRequest({ file, line, column }, 'rocq_lookup'), agent, signal)
        return runQuery(ctx.subprocess, spec, { ...request, lookup, limits: {
          files: resolved.lookupMaxFiles, fileBytes: resolved.lookupMaxFileBytes, results: resolved.lookupMaxResults,
        } }, signal)
      })
    },
    presentCall: args => ({ card: 'generic', title: 'rocq_lookup', kind: 'search',
      rawInput: args.names?.join(', ') ?? args.pattern ?? args.symbols?.join(', ') ?? args.module ?? (args.goal ? 'Focused goal' : undefined),
      locations: [{ path: args.file, line: args.line }] }),
  }))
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
      return withAgent(exec, async (agent, signal) => {
        const request = await resolveSource(resolveRequest(args), agent, signal)
        return (await runNative(request, signal)).report
      })
    },
    presentCall: args => ({ card: 'generic', title: 'rocq_inspect', kind: 'read', locations: [{ path: args.file, line: args.line }] }),
  }))
  ctx.tools.register(defineTool({
    name: 'rocq_try',
    description: 'Try Coq/Rocq code at a source statement, line end or EOF. '
      + 'Rocq executes only the source prefix before the selected statement or insertion point, then the candidate. '
      + 'For `Proof.` followed by `Admitted.`, select `Admitted.` to try tactics after the existing `Proof.`. Add `Qed.` to test closing the proof. '
      + 'Select `Proof.` for a candidate beginning with `Proof.`. '
      + 'You can use a saved scratch .v file whose prefix and dependencies check in the configured project. '
      + 'Supply file, line, column and either code or ordered alternatives. '
      + 'Batch alternatives you can propose before seeing feedback, such as different lemma applications. Each starts at the same source position with fresh proof state. The batch stops at the first match and reports that trial, or reports the last trial if none matches. '
      + 'To revise a retained candidate, use base with exactly one of append or replace. The complete revised candidate is tested at the original source position. '
      + 'Use result with view selectors alone to read frozen feedback without execution. References expire or are evicted. '
      + 'Select goals={start,end} for a goal interval, goal=N for one goal, or hypotheses={start,end} to page local context. Use steps={start,end} separately for candidate-sentence changes. '
      + 'Incomplete and rejected candidates report the last valid state. Trials leave source unchanged and discard prover state. External I/O by tactics/plugins is not rolled back. Save an accepted candidate with rocq_apply and compile the project.',
    parameters: {
      result: { type: 'string', description: 'Read a retained trial without execution. Supply selectors only; omit file, line, column and code.' },
      base: { type: 'string', description: 'Retained trial reference to revise and execute again. Omit file, line, column, code and result.' },
      append: { type: 'string', description: 'With base, append these sentences on a new line.' },
      replace: { type: 'object', additionalProperties: false, description: 'With base, replace one unique literal occurrence in the retained candidate.',
        properties: { old_string: { type: 'string', required: true }, new_string: { type: 'string', required: true } } },
      goals: { type: 'object', additionalProperties: false, description: 'Inclusive final goal interval; default all goals within the report limit. Use without goal, hypotheses or steps.',
        properties: { start: { type: 'integer', required: true }, end: { type: 'integer', required: true } } },
      file: { type: 'string', description: 'Saved .v file, including a scratch file. Use an absolute or session-relative path.' },
      line: { type: 'integer', description: 'One-based line of the selected statement. A line beyond the file appends at EOF.' },
      column: { type: 'integer', description: 'One-based Unicode scalar column. For a statement, use its first character after indentation. A column past the line-end cursor inserts at the end of that line.' },
      code: { type: 'string', description: 'One or more complete Coq sentences to try. May leave goals open.' },
      alternatives: { type: 'array', items: { type: 'string' },
        description: `Try 2 to ${resolved.maxAlternatives} independent snippets in order instead of code. Each entry must be a complete candidate. The whole batch shares one trial deadline.` },
      stop: { type: 'string', enum: ['no-goals', 'accepted'],
        description: 'With alternatives only. Default no-goals requires an open proof with no active, unfocused, shelved or given-up goals. Omit Qed from these snippets. Use accepted to stop when Rocq accepts all sentences, including candidates ending in Qed or leaving goals open.' },
      steps: { type: 'object', additionalProperties: false, description: `Optional inclusive candidate-sentence interval to trace, at most ${resolved.maxTraceSteps} sentences; omit for final state only.`,
        properties: { start: { type: 'integer', required: true }, end: { type: 'integer', required: true } } },
      goal: { type: 'integer', description: 'One-based remaining goal to display without steps; omit for all goals. Goals are deduplicated across focus groups.' },
      hypotheses: { type: 'object', additionalProperties: false, description: 'Optional inclusive hypothesis interval for the selected final goal; omits the conclusion while paging context. Use without steps.',
        properties: { start: { type: 'integer', required: true }, end: { type: 'integer', required: true } } },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    // The native deadline and process cleanup settle before the outer tool guard.
    ...trialGuardMs <= maxTimerMs ? { timeoutMs: trialGuardMs } : {},
    async execute(args, exec) {
      const sourceArgs = [args.file, args.line, args.column, args.code, args.alternatives].some(value => value !== undefined)
      const edits = args.append !== undefined || args.replace !== undefined
      if ((args.result !== undefined && (sourceArgs || edits || args.base !== undefined))
        || (args.base !== undefined && sourceArgs) || (edits && args.base === undefined)
        || (args.stop !== undefined && args.alternatives === undefined)
        || (args.alternatives !== undefined && args.code !== undefined)) {
        throw new RocqProcessError('CANDIDATE_EDIT', 'Use fresh source arguments, a base with one edit, or a result with view selectors alone.')
      }
      if (args.alternatives !== undefined) {
        if (args.alternatives.length < 2 || args.alternatives.length > resolved.maxAlternatives
          || args.alternatives.some(code => !code.trim())) {
          throw new RocqProcessError('CANDIDATE_EDIT', `Supply 2 to ${resolved.maxAlternatives} nonempty alternatives.`)
        }
        if (Buffer.byteLength(JSON.stringify(args.alternatives)) > spec.maxStdoutBytes) {
          throw new RocqProcessError('INPUT_LIMIT', 'The alternatives exceed maxStdoutBytes. Submit fewer or shorter candidates.')
        }
      }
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
      return withAgent(exec, async (agent, signal) => {
        if (args.result !== undefined) {
          const retained = results.read(agent, args.result)
          return renderTrial(retained.response, view, resolved.maxReportChars, { result: retained.id, read: true })
        }
        if (args.base !== undefined) {
          const { candidate, response } = readCandidate(agent, args.base)
          const code = reviseCandidate(candidate.code, args.append, args.replace)
          const source = await resolveSource({ ...candidate, changes: 'sentence' }, agent, signal)
          if (source.file !== candidate.file) throw new RocqProcessError('SOURCE_CHANGED', 'The trial source path now resolves to a different file. Start a new trial.')
          return runTrial({ ...source, code, view, expectedSourceVersion: response.sourceVersion }, agent, signal)
        }
        const candidate = args.alternatives ?? args.code
        if (args.file === undefined || args.line === undefined || args.column === undefined || candidate === undefined) {
          throw new RocqProcessError('CANDIDATE_EDIT', 'Supply file, line, column and code or alternatives for a fresh trial.')
        }
        const source = await resolveSource(resolveRequest({ file: args.file, line: args.line, column: args.column }), agent, signal)
        if (typeof candidate !== 'string') return runAlternatives(source, candidate, args.stop ?? 'no-goals', view, agent, signal)
        return runTrial({ ...source, code: candidate, view }, agent, signal)
      })
    },
    presentCall: args => ({ card: 'generic', title: 'rocq_try', kind: args.result === undefined ? 'execute' : 'read',
      rawInput: args.code ?? args.alternatives?.join('\n---\n') ?? args.append ?? args.replace?.new_string ?? args.base ?? args.result,
      locations: args.file === undefined ? [] : [{ path: args.file, ...args.line === undefined ? {} : { line: args.line } }] }),
  }))
  ctx.tools.register(defineTool({
    name: 'rocq_apply',
    description: 'Save the exact text of an accepted rocq_try candidate to its original source. Rechecks the candidate in the current project. By default replace the selected source sentence or insert at the tested line end or EOF. To replace multiple sentences, pass the exclusive end of the original range. Read the affected source before applying. Compile the saved project to verify the complete proof.',
    parameters: {
      candidate: { type: 'string', required: true, description: 'Result reference from an accepted trial in this agent.' },
      end: { type: 'object', additionalProperties: false, description: 'Optional exclusive end of the replaced source range, at a sentence boundary.',
        properties: { line: { type: 'integer', required: true }, column: { type: 'integer', required: true } } },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    timeoutMs: resolved.timeoutMs,
    async execute(args, exec) {
      return withAgent(exec, async (agent, signal) => {
        const { candidate, response: retained } = readCandidate(agent, args.candidate)
        if (retained.status !== 'ok') throw new RocqProcessError('CANDIDATE_REJECTED', 'Revise the rejected candidate and obtain an accepted trial before applying.')
        const policy = sandbox?.resolve({ session: agent.session })
        const target = await ctx.fs.resolve(candidate.file, { signal })
        const info = await ctx.fs.stat(target, signal)
        if (info?.type !== 'file') throw new RocqProcessError('SOURCE_FILE', 'The trial source is unavailable. Start a new trial on an existing file.')
        if (ctx.fs.processPath(target) !== candidate.file) throw new RocqProcessError('SOURCE_CHANGED', 'The trial source path now resolves to a different file. Start a new trial.')
        const intent = await ctx.waterfall('fs/edit-intent', target, exec, () => undefined)
        const sourceBytes = await ctx.fs.readBytes(target, signal, spec.maxStdoutBytes)
        if ((intent && intent.version !== info.version) || `md5:${createHash('md5').update(sourceBytes).digest('hex')}` !== retained.sourceVersion) {
          throw new RocqProcessError('SOURCE_CHANGED', 'The source changed since the retained trial. Read the current source and start a new trial.')
        }
        const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(sourceBytes)
        const next = applyCandidate(source, candidate.code, retained.anchor, args.end)
        const { response } = await runNative({ ...candidate, changes: 'sentence', expectedSourceVersion: retained.sourceVersion,
          view: { steps: null, goal: null, goals: null, hypotheses: null } }, signal)
        if (response?.status !== 'ok') throw new RocqProcessError('CANDIDATE_REJECTED', 'The current project rejected the candidate. Run a new trial for diagnostics.')
        if (JSON.stringify(response.anchor) !== JSON.stringify(retained.anchor)) {
          throw new RocqProcessError('SOURCE_CHANGED', 'The current project parsed a different source sentence. Start a new trial before applying.')
        }
        const outcome = await ctx.fs.writeText(target, next, { kind: 'replaceIfVersion', version: info.version }, signal, policy)
        ctx.emit('fs/observed', target, { kind: 'present', version: outcome.version }, exec)
        const report = `Applied the retained candidate to ${target.displayPath}. Compile the saved project to verify the complete proof.`
        const proof = response.closedProof
        if (!resolved.proofProgress || proof === undefined) return report
        const version = createHash('md5').update(next).digest('hex')
        return `${report}\nSaved proof progress: Rocq accepted the close of ${proof} in the rechecked candidate saved to ${target.displayPath} (source version md5:${version}).`
      })
    },
    presentCall: args => ({ card: 'generic', title: 'rocq_apply', kind: 'execute', rawInput: args.candidate, locations: [] }),
  }))
}
