/** Text edits for retained candidates and their source replacement ranges. */
import { RocqProcessError } from './process.ts'

type Position = { line: number; column: number }
type Replacement = { old_string: string; new_string: string }

/**
 * Construct the complete text of a new trial from a retained candidate.
 * @param code - Retained candidate text.
 * @param append - Complete sentences to append on a new line.
 * @param replace - One unique literal occurrence to replace in the candidate.
 * @returns The revised candidate text.
 * @throws When the requested edit is ambiguous, empty, or does not uniquely match.
 */
export function reviseCandidate(code: string, append?: string, replace?: Replacement): string {
  if (append !== undefined && replace === undefined && append.trim()) return `${code}\n${append}`
  if (append !== undefined || replace === undefined || !replace.old_string) {
    throw new RocqProcessError('CANDIDATE_EDIT', 'Supply exactly one nonempty append or a literal replacement with a nonempty old_string.')
  }
  const first = code.indexOf(replace.old_string)
  if (first < 0 || code.indexOf(replace.old_string, first + 1) >= 0) {
    throw new RocqProcessError('CANDIDATE_EDIT', 'old_string must occur exactly once in the retained candidate; include enough surrounding text.')
  }
  return code.slice(0, first) + replace.new_string + code.slice(first + replace.old_string.length)
}

function sourceOffset(source: string, position: Position): number {
  const { line, column } = position
  const invalid = () => new RocqProcessError('APPLY_RANGE', 'Use a valid one-based line and Unicode column in the original source.')
  if (!Number.isSafeInteger(line) || !Number.isSafeInteger(column) || line < 1 || column < 1) throw invalid()
  let start = 0
  for (let row = 1; row < line; row++) {
    const newline = source.indexOf('\n', start)
    if (newline < 0) throw invalid()
    start = newline + 1
  }
  const newline = source.indexOf('\n', start)
  const characters = Array.from(source.slice(start, newline < 0 ? undefined : newline).replace(/\r$/, ''))
  if (column > characters.length + 1) throw invalid()
  return start + characters.slice(0, column - 1).join('').length
}

/**
 * Insert at a line end or EOF, or replace the selected statement or explicit range.
 * @param source - Exact source verified against the trial version.
 * @param code - Complete retained candidate text.
 * @param anchor - Native statement range, empty range at a line end, or null at EOF.
 * @param end - Optional exclusive replacement end in the original source.
 * @returns Source with the candidate written and the surrounding bytes preserved.
 * @throws When the end falls outside the source or before the selected statement ends.
 */
export function applyCandidate(source: string, code: string, anchor: { start: Position; end: Position } | null, end?: Position): string {
  const start = anchor === null ? source.length : sourceOffset(source, anchor.start)
  const minimum = anchor === null ? start : sourceOffset(source, anchor.end)
  const stop = end === undefined ? minimum : sourceOffset(source, end)
  if (stop < minimum || minimum < start) {
    throw new RocqProcessError('APPLY_RANGE', 'The replacement must include the selected statement and end at or before EOF.')
  }
  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  const prefix = source.slice(0, start)
  const suffix = source.slice(stop)
  const separator = anchor !== null && start === minimum ? ' ' : newline
  const before = prefix && !/\s$/u.test(prefix) && !/^\s/u.test(code) ? separator : ''
  const after = !/\s$/u.test(code) && !/^\s/u.test(suffix) ? newline : ''
  return prefix + before + code + after + suffix
}
