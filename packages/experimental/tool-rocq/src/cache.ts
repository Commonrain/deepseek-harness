/** Plugin-owned prefix processes with isolated trials, bounded frames and idle eviction. */
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { z } from 'zod'
import { RocqProcessError, renderQueryResult, runQuery, trialProgressArgs } from './process.ts'
import { RocqTrialFrames } from './progress.ts'
import type { RocqTrialResponse } from './protocol.ts'
import type { RocqProcessSpec, RocqTrialQuery } from './process.ts'

/** Resolved retention policy for read-only prefix processes. */
export interface RocqCacheLimits {
  /** Maximum retained or starting prefix processes. */
  readonly maxEntries: number
  /** Idle lifetime in milliseconds. */
  readonly idleMs: number
}

const ready = z.object({ schemaVersion: z.literal(1), operation: z.literal('cache-ready'), sourceVersionGuard: z.literal(true).optional() })
const initializationFailure = z.object({ status: z.literal('error') })
const greeting = z.union([ready, initializationFailure])
const reply = z.object({ exitCode: z.number().int(), result: z.record(z.string(), z.unknown()) })

class Worker {
  private pending: { resolve: (text: string) => void; reject: (error: Error) => void } | undefined
  private readonly frames: RocqTrialFrames
  private failure: Error | undefined
  private closed = false
  private readonly ready: Promise<string>
  private stopping: Promise<void> | undefined
  private readonly controller = new AbortController()
  readonly handle: SubprocessHandle
  reusable = true
  busy = true
  idle: ReturnType<typeof setTimeout> | undefined

  constructor(subprocess: SubprocessRuntime, readonly spec: RocqProcessSpec, query: RocqTrialQuery, signal: AbortSignal) {
    this.frames = new RocqTrialFrames(spec.maxStdoutBytes)
    this.ready = this.read()
    // Readiness may reject before the first caller reaches exchange().
    void this.ready.catch(() => {})
    this.handle = subprocess.spawn({
      argv: [...spec.argv, '--file', query.file, '--line', String(query.line), '--column', String(query.column),
        '--try-stdin', '--cache-worker', ...trialProgressArgs(spec), '--timeout', String(spec.timeoutMs / 1000), '--max-events', String(spec.maxEvents),
        '--max-frame-bytes', String(spec.maxStdoutBytes),
        ...spec.projectRoot === undefined ? [] : ['--project-root', spec.projectRoot],
        ...spec.coqArgs.length === 0 ? [] : ['--', ...spec.coqArgs]],
      cwd: spec.cwd, graceMs: spec.graceMs, signal: AbortSignal.any([signal, this.controller.signal]),
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: spec.maxStderrBytes } },
    })
    this.handle.stdout?.on('data', this.data)
    this.handle.stdout?.on('error', this.fail)
    this.handle.stdin?.on('error', this.fail)
    void this.handle.done.then(() => { this.fail(new RocqProcessError('CACHE_PROCESS', 'The prefix process exited; retry the trial.')) },
      (error: unknown) => { this.fail(new RocqProcessError('CACHE_PROCESS', 'The prefix process failed to start or run.', { cause: error })) })
    if (!this.handle.stdin || !this.handle.stdout) this.fail(new RocqProcessError('PROCESS', 'Prefix caching requires native stdin/stdout pipes.'))
  }

  private fail = (error: Error): void => {
    this.failure ??= error instanceof RocqProcessError ? error
      : new RocqProcessError('CACHE_PROCESS', `Prefix process I/O failed: ${error.message}`, { cause: error })
    this.pending?.reject(this.failure)
    this.pending = undefined
    this.controller.abort(error)
  }

  private data = (chunk: Buffer): void => {
    if (this.failure) return
    try {
      this.frames.push(chunk, (text) => {
        if (this.pending === undefined) throw new Error('Unexpected terminal reply.')
        this.pending.resolve(text)
        this.pending = undefined
      })
    } catch (error: unknown) {
      this.fail(error instanceof RangeError ? new RocqProcessError('OUTPUT_LIMIT', error.message)
        : new RocqProcessError('CACHE_PROTOCOL', 'The prefix process emitted an invalid response frame.', { cause: error }))
    }
  }

  private read(): Promise<string> {
    return new Promise((resolve, reject) => { this.pending = { resolve, reject } })
  }

  async exchange(query: RocqTrialQuery, onTrial?: (response: RocqTrialResponse) => void): Promise<string> {
    try {
      const text = await this.ready
      const result = greeting.parse(JSON.parse(text))
      if ('status' in result) {
        renderQueryResult(text, 2, this.handle.collected.stderr?.readFrom(0).text ?? '', this.spec, query)
      } else if (query.expectedSourceVersion !== undefined && !result.sourceVersionGuard) {
        throw new RocqProcessError('CACHE_PROTOCOL', 'Rebuild ProofStateDiff to reuse a candidate with source-version checking.')
      }
    } catch (error: unknown) {
      if (error instanceof RocqProcessError) throw error
      throw new RocqProcessError('CACHE_PROTOCOL', 'The native executable does not support prefix caching; rebuild it or set cacheEnabled=false.', { cause: error })
    }
    const frame = JSON.stringify({ code: query.code, sourceVersion: query.expectedSourceVersion }) + '\n'
    if (Buffer.byteLength(frame) > this.spec.maxStdoutBytes) throw new RocqProcessError('INPUT_LIMIT', 'The candidate exceeds maxStdoutBytes; shorten it or increase the limit.')
    if (this.failure) throw this.failure
    this.frames.reset()
    const response = this.read()
    this.handle.stdin?.write(frame)
    let result: z.infer<typeof reply>
    try {
      result = reply.parse(JSON.parse(await response))
    } catch (error: unknown) {
      if (error instanceof RocqProcessError) throw error
      throw new RocqProcessError('CACHE_PROTOCOL', 'The prefix process returned an invalid response; rebuild the native executable.', { cause: error })
    }
    if (this.failure) throw this.failure
    this.reusable = result.result['cache'] !== 'bypass'
    return renderQueryResult(JSON.stringify(result.result), result.exitCode,
      this.handle.collected.stderr?.readFrom(0).text ?? '', this.spec, query, onTrial)
  }

  timeout(cause: unknown): RocqProcessError {
    return new RocqProcessError('TIMEOUT', this.frames.timeout(this.spec.timeoutMs, this.spec.maxReportChars), { cause })
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping
    this.closed = true
    clearTimeout(this.idle)
    this.fail(new RocqProcessError('DISPOSED', 'The prefix process was stopped.'))
    this.handle.terminate()
    this.stopping = this.handle.waitForExit().then(() => {
      this.handle.stdout?.off('data', this.data)
      this.handle.stdout?.off('error', this.fail)
      this.handle.stdin?.off('error', this.fail)
    })
    return this.stopping
  }

  get available(): boolean { return !this.closed && !this.failure }
}

/** Owns reusable prefixes for one configured backend; busy entries never serialize independent calls. */
export class RocqPrefixCache {
  private readonly entries = new Map<string, Worker>()
  private readonly closing = new Set<Promise<void>>()
  private readonly cleanupErrors = new Set<unknown>()
  private disposed = false

  /**
   * @param subprocess - Execution provider shared with the source filesystem.
   * @param spec - Fixed backend and query limits.
   * @param limits - Explicit retention policy.
   * @param lifetime - Plugin cancellation, including idle workers.
   */
  constructor(private readonly subprocess: SubprocessRuntime, private readonly spec: RocqProcessSpec,
    private readonly limits: RocqCacheLimits, private readonly lifetime: AbortSignal) {}

  private evict(key: string, worker: Worker): Promise<void> {
    if (this.entries.get(key) === worker) this.entries.delete(key)
    const pending = worker.stop()
    this.closing.add(pending)
    void pending.catch((error: unknown) => this.cleanupErrors.add(error)).finally(() => this.closing.delete(pending))
    return pending
  }

  /**
   * Try a candidate under one end-to-end deadline, rebuilding a stale prefix once before execution.
   * @param query - Canonical source position and candidate.
   * @param signal - Caller cancellation.
   * @param onTrial - Receives validated candidate output, excluding stale-prefix and initialization failures.
   * @returns Bounded trial feedback.
   * @throws When cancelled, timed out, disposed or native execution fails.
   */
  async run(query: RocqTrialQuery, signal: AbortSignal, onTrial?: (response: RocqTrialResponse) => void): Promise<string> {
    const deadline = new AbortController()
    const timer = setTimeout(() => { deadline.abort(new RocqProcessError('TIMEOUT', `rocq_try exceeded ${this.spec.timeoutMs} ms; its prover processes were stopped.`)) }, this.spec.timeoutMs)
    const combined = AbortSignal.any([signal, this.lifetime, deadline.signal])
    const key = JSON.stringify([query.file, query.line, query.column])
    let rebuilt = false
    try {
      while (true) {
        let worker: Worker
        while (true) {
          combined.throwIfAborted()
          if (this.disposed) throw new RocqProcessError('DISPOSED', 'The prefix cache was disposed.')
          if (this.cleanupErrors.size) throw new AggregateError(this.cleanupErrors, 'A prefix process could not be cleaned up; reload the plugin.')
          const existing = this.entries.get(key)
          if (existing) {
            if (!existing.available) { await this.evict(key, existing); continue }
            if (existing.busy) return await runQuery(this.subprocess, this.spec, query, combined, onTrial)
            worker = existing
            break
          }
          if (this.entries.size >= this.limits.maxEntries) {
            const idle = [...this.entries].find(([, entry]) => !entry.busy)
            if (!idle) return await runQuery(this.subprocess, this.spec, query, combined, onTrial)
            await this.evict(...idle)
            continue
          }
          worker = new Worker(this.subprocess, this.spec, query, this.lifetime)
          this.entries.set(key, worker)
          break
        }
        worker.busy = true
        clearTimeout(worker.idle)
        this.entries.delete(key)
        this.entries.set(key, worker)
        const current = worker
        const cancel = (): void => { void this.evict(key, current) }
        combined.addEventListener('abort', cancel, { once: true })
        try {
          const report = await worker.exchange(query, onTrial)
          combined.throwIfAborted()
          if (!worker.reusable) { await this.evict(key, worker); return report }
          worker.busy = false
          worker.idle = setTimeout(() => { void this.evict(key, current) }, this.limits.idleMs)
          worker.idle.unref()
          return report
        } catch (error: unknown) {
          await this.evict(key, worker)
          if (deadline.signal.aborted && combined.reason === deadline.signal.reason) throw worker.timeout(error)
          combined.throwIfAborted()
          if (error instanceof RocqProcessError && error.code === 'ROCQ_TIMEOUT') throw worker.timeout(error)
          if (!rebuilt && error instanceof RocqProcessError && error.code === 'ROCQ_CACHE_STALE') { rebuilt = true; continue }
          throw error
        } finally {
          combined.removeEventListener('abort', cancel)
        }
      }
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Stop admission and wait until every retained or evicted process range is empty.
   * @returns Completion after process cleanup settles.
   * @throws If the provider cannot confirm cleanup.
   */
  async dispose(): Promise<void> {
    this.disposed = true
    const stops = [...this.entries].map(([key, worker]) => this.evict(key, worker))
    await Promise.allSettled([...stops, ...this.closing])
    if (this.cleanupErrors.size) throw new AggregateError(this.cleanupErrors, 'Prefix process cleanup failed.')
  }
}
