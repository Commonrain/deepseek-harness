/** One bounded, cancellable native query through the subprocess service. */

import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { parseResponse } from './protocol.ts'
import { diagnosticText, renderResponse } from './render.ts'
import type { RocqChanges } from './render.ts'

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
 * Execute one native query and return only its compact proof report.
 * @param subprocess - Provider sharing the filesystem's execution world.
 * @param spec - Resolved command and bounds.
 * @param query - Validated file position and history mode.
 * @param signal - Caller and plugin lifetime cancellation.
 * @returns The successful compact report consumed by Native and PTC callers.
 * @throws On cancellation, timeout, invalid output, process failure, or a native query error.
 */
export async function runQuery(
  subprocess: SubprocessRuntime, spec: RocqProcessSpec, query: RocqQuery, signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted()
  const deadline = new AbortController()
  const timeout = setTimeout(() => {
    deadline.abort(new RocqProcessError('TIMEOUT', `rocq_inspect exceeded ${spec.timeoutMs} ms; its native process was stopped.`))
  }, spec.timeoutMs)
  const combined = AbortSignal.any([signal, deadline.signal])
  const argv = [...spec.argv, '--file', query.file, '--line', String(query.line), '--column', String(query.column),
    '--changes', query.changes, '--timeout', String(spec.timeoutMs / 1000), '--max-events', String(spec.maxEvents),
    ...spec.projectRoot === undefined ? [] : ['--project-root', spec.projectRoot],
    ...spec.coqArgs.length === 0 ? [] : ['--', ...spec.coqArgs]]
  try {
    const handle = subprocess.spawn({ argv, cwd: spec.cwd, graceMs: spec.graceMs, signal: combined,
      stdio: { stdin: 'ignore', stdout: { maxBytes: spec.maxStdoutBytes }, stderr: { maxBytes: spec.maxStderrBytes } } })
    try {
      const outcome = await handle.done
      combined.throwIfAborted()
      if (outcome.signal !== null) throw new RocqProcessError('PROCESS', `ProofStateDiff terminated with ${outcome.signal}; no proof state is trusted.`)
      const output = handle.collected.stdout?.readFrom(0)
      if (output === undefined) throw new RocqProcessError('PROCESS', 'The subprocess provider did not collect ProofStateDiff stdout.')
      if (output.lossy) throw new RocqProcessError('OUTPUT_LIMIT', `ProofStateDiff JSON exceeded ${spec.maxStdoutBytes} bytes. Increase maxStdoutBytes or inspect a shorter prefix.`)
      let response: ReturnType<typeof parseResponse>
      try {
        response = parseResponse(output.text)
      } catch (error: unknown) {
        const stderr = handle.collected.stderr?.readFrom(0)
        const detail = stderr?.text.trim() ? ` ${diagnosticText(stderr.text)}` : ''
        throw new RocqProcessError('PROTOCOL', `ProofStateDiff returned invalid JSON/result fields (exit ${outcome.exitCode}). Rebuild the native executable.${detail}`, { cause: error })
      }
      if (response.status === 'ok' && outcome.exitCode !== 0) {
        throw new RocqProcessError('PROCESS', `ProofStateDiff reported success but exited ${outcome.exitCode}; no proof state is trusted.`)
      }
      let report: string
      try {
        report = renderResponse(response, query.changes)
      } catch (error: unknown) {
        throw new RocqProcessError('PROTOCOL', 'ProofStateDiff returned an inconsistent state history. Rebuild the native executable.', { cause: error })
      }
      if (response.status === 'error') throw new RocqProcessError(response.error.code, report)
      return report
    } finally {
      handle.terminate()
      await handle.waitForExit()
    }
  } finally {
    clearTimeout(timeout)
  }
}
