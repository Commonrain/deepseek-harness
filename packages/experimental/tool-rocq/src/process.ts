/** One bounded, cancellable native query through the subprocess service. */

import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { LookupLimits, LookupRequest } from './lookup.ts'
import { parseLookupResponse, renderLookup } from './lookup.ts'
import type { RocqBackendResponse, RocqTrialResponse } from './protocol.ts'
import { parseResponse, parseTrialResponse } from './protocol.ts'
import { RocqTrialFrames } from './progress.ts'
import { diagnosticText, renderResponse, renderTrial } from './render.ts'
import type { RocqChanges, RocqTrialView } from './render.ts'

/** Fully resolved native invocation and resource budgets. */
export interface RocqProcessSpec {
  /** Executable plus fixed launcher arguments, already resolved at activation. */
  readonly argv: readonly string[]
  /** Canonical execution-world directory. */
  readonly cwd: string
  /** Coq load-path/options appended after the CLI separator. */
  readonly coqArgs: readonly string[]
  /** Explicit native project root, if configured. */
  readonly projectRoot?: string
  /** Overall process deadline. */
  readonly timeoutMs: number
  /** Managed-range termination grace. */
  readonly graceMs: number
  /** Native event budget. */
  readonly maxEvents: number
  /** Complete native JSON acquisition bound. */
  readonly maxStdoutBytes: number
  /** Complete trial report bound in Unicode characters. */
  readonly maxReportChars: number
  /** Diagnostic-tail bound. */
  readonly maxStderrBytes: number
}

/** A normalized model request in the filesystem/subprocess execution world. */
export interface RocqQuery {
  readonly file: string
  readonly line: number
  readonly column: number
  readonly changes: RocqChanges
}

/** One multi-sentence candidate executed before the selected source sentence. */
export interface RocqTrialQuery extends RocqQuery {
  /** Candidate sentences sent as UTF-8 stdin, without shell expansion. */
  readonly code: string
  /** Explicitly resolved final-state selection and optional trace interval. */
  readonly view: RocqTrialView
  /** Exact native source version required before a retained candidate can execute. */
  readonly expectedSourceVersion?: string
}

/** A read-only declaration query at a validated source position. */
export interface RocqLookupQuery extends RocqQuery {
  /** Selection passed to the native lookup. */
  readonly lookup: LookupRequest
  /** Project-scan and result limits. */
  readonly limits: LookupLimits
}

/** Structured identity for native query and infrastructure failures. */
export class RocqProcessError extends HarnessError {
  /**
   * @param code - Native or infrastructure failure category, persisted with the ROCQ_ prefix.
   * @param message - Readable failure and next action.
   * @param options - Original error when available.
   */
  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, `ROCQ_${code}`, options)
  }
}

/**
 * Request bounded progress on a native trial's stdout protocol pipe.
 * @param spec - Resolved frame and report budgets.
 * @returns CLI arguments when the frame budget can carry a progress record.
 */
export function trialProgressArgs(spec: RocqProcessSpec): string[] {
  const bytes = Math.floor(Math.min(spec.maxStdoutBytes, spec.maxReportChars * 4))
  return bytes < 256 ? [] : ['--trial-progress-bytes', String(bytes)]
}

async function readTrialOutput(stdout: Readable, progress: RocqTrialFrames): Promise<string> {
  let result: string | undefined
  for await (const chunk of stdout) {
    try {
      progress.push(chunk, (text) => {
        if (result !== undefined) throw new Error('More than one terminal reply.')
        result = text
      })
    } catch (error: unknown) {
      if (error instanceof RangeError) throw new RocqProcessError('OUTPUT_LIMIT', error.message)
      throw new RocqProcessError('PROTOCOL', 'ProofStateDiff returned invalid trial frames. Rebuild the native executable.', { cause: error })
    }
  }
  if (result === undefined) throw new RocqProcessError('PROCESS', 'ProofStateDiff exited without a complete trial reply.')
  return result
}

/**
 * Execute one native query and return only its compact proof report.
 * @param subprocess - Provider sharing the filesystem's execution world.
 * @param spec - Resolved command and bounds.
 * @param query - Validated file position and optional candidate or lookup request.
 * @param signal - Caller and plugin lifetime cancellation.
 * @param onTrial - Receives a validated trial after successful report validation; never called for prefix failures.
 * @param onInspection - Receives a validated inspection, including its last state on execution failure.
 * @returns Inspection or candidate feedback, including ordinary candidate rejection, for Native and PTC callers.
 * @throws On cancellation, timeout, invalid output, process failure, or a native query error.
 */
export async function runQuery(
  subprocess: SubprocessRuntime, spec: RocqProcessSpec, query: RocqQuery | RocqTrialQuery | RocqLookupQuery, signal: AbortSignal,
  onTrial?: (response: RocqTrialResponse) => void,
  onInspection?: (response: RocqBackendResponse) => void,
): Promise<string> {
  signal.throwIfAborted()
  const trial = 'code' in query
  const progress = trial ? new RocqTrialFrames(spec.maxStdoutBytes) : undefined
  const lookup = 'lookup' in query
  const tool = trial ? 'rocq_try' : lookup ? 'rocq_lookup' : 'rocq_inspect'
  const stdin = trial ? query.code : lookup ? JSON.stringify(query.lookup) : undefined
  const deadline = new AbortController()
  const timeout = setTimeout(() => {
    deadline.abort(new RocqProcessError('TIMEOUT', `${tool} exceeded ${spec.timeoutMs} ms; its native process was stopped.`))
  }, spec.timeoutMs)
  const combined = AbortSignal.any([signal, deadline.signal])
  const argv = [...spec.argv, '--file', query.file, '--line', String(query.line), '--column', String(query.column),
    '--changes', query.changes, ...trial ? ['--try-stdin', ...trialProgressArgs(spec)] : [], '--timeout', String(spec.timeoutMs / 1000), '--max-events', String(spec.maxEvents),
    ...lookup ? ['--lookup-stdin', '--max-frame-bytes', String(spec.maxStdoutBytes), '--lookup-max-files', String(query.limits.files),
      '--lookup-max-file-bytes', String(query.limits.fileBytes), '--lookup-max-results', String(query.limits.results)] : [],
    ...trial && query.expectedSourceVersion !== undefined ? ['--expect-source-version', query.expectedSourceVersion] : [],
    ...spec.projectRoot === undefined ? [] : ['--project-root', spec.projectRoot],
    ...spec.coqArgs.length === 0 ? [] : ['--', ...spec.coqArgs]]
  try {
    const handle = subprocess.spawn({ argv, cwd: spec.cwd, graceMs: spec.graceMs, signal: combined,
      stdio: { stdin: stdin === undefined ? 'ignore' : 'pipe', stdout: trial ? 'pipe' : { maxBytes: spec.maxStdoutBytes }, stderr: { maxBytes: spec.maxStderrBytes } } })
    const reading = progress && handle.stdout
      ? readTrialOutput(handle.stdout, progress).then(text => ({ text }), (error: unknown) => {
        handle.terminate()
        return { error }
      })
      : undefined
    let input: Promise<unknown> = Promise.resolve(undefined)
    try {
      if (stdin !== undefined && handle.stdin === undefined) throw new RocqProcessError('PROCESS', `${tool} requires a subprocess stdin pipe.`)
      input = stdin !== undefined && handle.stdin
        ? pipeline(Readable.from([stdin]), handle.stdin, { signal: combined }).then(() => undefined, (error: unknown) => error)
        : Promise.resolve(undefined)
      const outcome = await handle.done
      const inputError = await input
      const received = await reading
      if (progress && combined.aborted && combined.reason instanceof RocqProcessError && combined.reason.code === 'ROCQ_TIMEOUT') {
        throw new RocqProcessError('TIMEOUT', progress.timeout(spec.timeoutMs, spec.maxReportChars))
      }
      combined.throwIfAborted()
      if (inputError !== undefined) throw new RocqProcessError('PROCESS', `${tool} could not send the complete ${trial ? 'candidate' : 'lookup request'}.`, { cause: inputError })
      if (received && 'error' in received && received.error instanceof RocqProcessError && received.error.code !== 'ROCQ_PROCESS') throw received.error
      if (outcome.signal !== null) throw new RocqProcessError('PROCESS', `ProofStateDiff terminated with ${outcome.signal}; no proof state is trusted.`)
      if (received && 'error' in received) throw received.error
      const output = trial ? received && { text: received.text, lossy: false } : handle.collected.stdout?.readFrom(0)
      if (output === undefined) throw new RocqProcessError('PROCESS', 'The subprocess provider did not collect ProofStateDiff stdout.')
      if (output.lossy) throw new RocqProcessError('OUTPUT_LIMIT', `ProofStateDiff JSON exceeded ${spec.maxStdoutBytes} bytes. Increase maxStdoutBytes or inspect a shorter prefix.`)
      const stderr = handle.collected.stderr?.readFrom(0).text ?? ''
      if (lookup) {
        let result: ReturnType<typeof parseLookupResponse>
        try {
          result = parseLookupResponse(output.text)
        } catch (error: unknown) {
          throw new RocqProcessError('PROTOCOL', 'ProofStateDiff returned an invalid lookup result. Rebuild the native executable.', { cause: error })
        }
        if (result.status === 'error') throw new RocqProcessError(result.error.code, `Lookup failed. ${diagnosticText(result.error.message)}`)
        if (outcome.exitCode !== 0) throw new RocqProcessError('PROCESS', `ProofStateDiff reported lookup success but exited ${outcome.exitCode}.`)
        return renderLookup(result, query.lookup, spec.maxReportChars)
      }
      try {
        return renderQueryResult(output.text, outcome.exitCode, stderr, spec, query, onTrial, onInspection)
      } catch (error: unknown) {
        if (progress && error instanceof RocqProcessError && error.code === 'ROCQ_TIMEOUT') {
          throw new RocqProcessError('TIMEOUT', progress.timeout(spec.timeoutMs, spec.maxReportChars), { cause: error })
        }
        throw error
      }
    } finally {
      handle.terminate()
      await handle.waitForExit()
      await input
      await reading
    }
  } finally {
    clearTimeout(timeout)
  }
}

/**
 * Validate and format a complete native result before publishing any trusted state.
 * @param text - Bounded JSON from the native process.
 * @param exitCode - Native query exit status.
 * @param stderr - Bounded diagnostic tail.
 * @param spec - Resolved output limits.
 * @param query - File position, candidate and requested view.
 * @param onTrial - Receives the validated trial before publication, excluding prefix failures.
 * @param onInspection - Receives the validated inspection before errors are reported.
 * @returns Compact proof feedback, including ordinary candidate rejection.
 * @throws On inconsistent output or a prefix/infrastructure failure.
 */
export function renderQueryResult(text: string, exitCode: number | null, stderr: string,
  spec: RocqProcessSpec, query: RocqQuery | RocqTrialQuery, onTrial?: (response: RocqTrialResponse) => void,
  onInspection?: (response: RocqBackendResponse) => void): string {
  const trial = 'code' in query
  const view = trial ? query.view : { steps: null, goal: 1, hypotheses: null }
  let response: ReturnType<typeof parseResponse> | ReturnType<typeof parseTrialResponse>
  try {
    response = trial ? parseTrialResponse(text) : parseResponse(text)
  } catch (error: unknown) {
    const detail = stderr.trim() ? ` ${diagnosticText(stderr)}` : ''
    throw new RocqProcessError('PROTOCOL', `ProofStateDiff returned invalid JSON/result fields (exit ${exitCode}). Rebuild the native executable.${detail}`, { cause: error })
  }
  if (response.status === 'ok' && exitCode !== 0) {
    throw new RocqProcessError('PROCESS', `ProofStateDiff reported success but exited ${exitCode}; no proof state is trusted.`)
  }
  if ('operation' in response && response.status === 'error' && exitCode !== 3) {
    throw new RocqProcessError('PROCESS', `ProofStateDiff reported candidate rejection but exited ${exitCode}; its result is untrusted.`)
  }
  if (trial && 'operation' in response && query.expectedSourceVersion !== undefined && response.sourceVersion !== query.expectedSourceVersion) {
    throw new RocqProcessError('SOURCE_CHANGED', 'The source changed since the retained trial. Start a new trial at the current position.')
  }
  let report: string
  try {
    report = 'operation' in response ? renderTrial(response, view, spec.maxReportChars) : renderResponse(response, query.changes)
  } catch (error: unknown) {
    throw new RocqProcessError('PROTOCOL', 'ProofStateDiff returned an inconsistent state history. Rebuild the native executable.', { cause: error })
  }
  if (!trial && !('operation' in response)) onInspection?.(response)
  if (response.status === 'error' && (!('operation' in response) || response.error.phase === 'prefix')) throw new RocqProcessError(response.error.code, report)
  if ('operation' in response) onTrial?.(response)
  return report
}
