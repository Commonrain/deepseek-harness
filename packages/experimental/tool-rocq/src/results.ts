/** Bounded, caller-scoped immutable trial snapshots; reads never contact the prover or filesystem. */
import { createHash } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { RocqTrialResponse } from './protocol.ts'
import { RocqProcessError } from './process.ts'
import type { RocqQuery } from './process.ts'

/** Content-addressed reference, valid only for its calling agent and plugin lifetime. */
export type RocqResultId = Branded<'RocqResultId'>

/** Candidate text and its original canonical query position. */
export type RocqCandidate = Omit<RocqQuery, 'changes'> & { readonly code: string }

type Entry = { owner: object; id: RocqResultId; response: RocqTrialResponse; candidate?: RocqCandidate; used: number }

/** Plugin-owned LRU store with idle expiry checked on every read or insertion. */
export class RocqResults {
  private readonly entries = new Set<Entry>()

  /**
   * @param maxEntries - Maximum snapshots, each holding bounded native output and candidate text.
   * @param idleMs - Maximum idle age before a reference becomes invalid.
   * @param now - Monotonic clock for expiry checks.
   */
  constructor(private readonly maxEntries: number, private readonly idleMs: number,
    private readonly now: () => number = () => performance.now()) {}

  private prune(): void {
    for (const entry of this.entries) if (this.now() - entry.used >= this.idleMs) this.entries.delete(entry)
  }

  /**
   * Retain a validated snapshot, evicting the least recently used snapshot at capacity.
   * @param owner - Calling agent identity; references cannot be shared across agents.
   * @param response - Native response whose history has already been validated.
   * @param candidate - Exact candidate text and position used by the native query.
   * @param projectPath - Source path relative to the configured execution directory.
   * @param retainText - Keep the submitted text within the per-result budget.
   * @returns Stable reference to the result and the submitted candidate.
   */
  retain(owner: object, response: RocqTrialResponse, candidate: RocqCandidate, projectPath: string, retainText = true): RocqResultId {
    this.prune()
    const id = brandString<RocqResultId>(createHash('sha256')
      .update(JSON.stringify([response, projectPath, candidate.line, candidate.column, retainText ? candidate.code : null]))
      .update(retainText ? '' : candidate.code).digest('hex'))
    for (const entry of this.entries) if (entry.owner === owner && entry.id === id) this.entries.delete(entry)
    const oldest = this.entries.values().next().value
    if (oldest !== undefined && this.entries.size >= this.maxEntries) this.entries.delete(oldest)
    this.entries.add({ owner, id, response, ...retainText ? { candidate } : {}, used: this.now() })
    return id
  }

  /**
   * Read a frozen response without checking or executing current source.
   * @param owner - Calling agent identity.
   * @param reference - Model-supplied reference admitted only by an exact retained entry match.
   * @returns The original validated response and candidate, borrowed as immutable values.
   * @throws When the reference is unknown, expired, evicted or belongs to another agent.
   */
  read(owner: object, reference: string): Readonly<Pick<Entry, 'id' | 'response' | 'candidate'>> {
    this.prune()
    const entry = [...this.entries].find(item => item.owner === owner && item.id === reference)
    if (!entry) throw new RocqProcessError('RESULT_UNAVAILABLE', 'Trial result is unavailable for this agent (expired, evicted or unknown). Run a new candidate only if a fresh trial is needed.')
    this.entries.delete(entry)
    entry.used = this.now()
    this.entries.add(entry)
    return { id: entry.id, response: entry.response, ...entry.candidate ? { candidate: entry.candidate } : {} }
  }

  /** Release all snapshot data when the plugin unloads. */
  clear(): void { this.entries.clear() }
}
