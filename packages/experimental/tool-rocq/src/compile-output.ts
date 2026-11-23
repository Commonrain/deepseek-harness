/** Recognition of Coq/Rocq diagnostics and compiler-generated build chatter. */
import { isProofTiming } from './compile-progress.ts'

const location = /^\s*File "([^"]+\.v)", lines? (\d+)(?:-\d+)?(?:, characters (\d+)-\d+)?:\s*$/u
const trace = /^\+ (?:\S*\/)?(?:coqc|coqdep|coqchk|rocq)(?:\s|$)/u
const dependencyTrace = /^\+ (?:\S*\/)?(?:coqdep|rocq dep)\s+(?:.*\s)?-sort(?:\s|$)/u
const libraryTrace = /^\+ (?:\S*\/)?(?:coqc|rocq(?: compile)?)\s+--?where\s*$/u
const sourceList = /^(?:'[^']+\.v'|[^\s:='"]+\.v)(?:\s+(?:'[^']+\.v'|[^\s:='"]+\.v))*$/u
const warningLine = /^\s*Warning:/u
const warningCategories = /\[[\w-]+(?:\s*,\s*[\w-]+)*\]\s*$/u

/** Location or first byte column of a compiler error. Columns count UTF-8 bytes from zero. */
export interface CompileError {
  readonly file: string
  readonly line: number
  readonly byteColumn: number | undefined
  readonly text: string
}

/** One completed compilation's model-facing projection, before retrieval and inspection. */
export interface CompileSummary {
  readonly text: string
  readonly error: CompileError | undefined
  readonly omitted: boolean
}

function diagnostic(lines: readonly string[], i: number) {
  const [, file, line, column] = location.exec(lines[i] ?? '') ?? []
  const severity = /^\s*(Error|Warning):/u.exec(lines[i + 1] ?? '')?.[1]
  if (file === undefined || line === undefined || severity === undefined) return undefined
  return { file, line: Number(line), byteColumn: column === undefined ? undefined : Number(column), severity }
}

function dependencyList(line: string): boolean {
  const joinedTrace = line.indexOf(' + ')
  const paths = joinedTrace >= 0 && trace.test(line.slice(joinedTrace + 1)) ? line.slice(0, joinedTrace) : line
  return sourceList.test(paths)
}

function projectStream(lines: readonly string[], buildTrace: boolean, timings: boolean) {
  const kept: string[] = []
  let error: CompileError | undefined
  let omitted = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    const found = diagnostic(lines, i)
    if (found || warningLine.test(line)) {
      const start = found ? i + 1 : i
      let end = start + 1
      while (end < lines.length && !diagnostic(lines, end) && !trace.test(lines[end] ?? '') && !warningLine.test(lines[end] ?? '')) end++
      if (found?.severity === 'Error') {
        const block = lines.slice(i, end).join('\n').trimEnd()
        error ??= { file: found.file, line: found.line, byteColumn: found.byteColumn, text: block }
        kept.push(block)
        i = end - 1
        continue
      }
      const last = lines.slice(start, end).findIndex(item => warningCategories.test(item))
      if (last >= 0) {
        omitted = true
        i = start + last
        continue
      }
    }
    if (timings && isProofTiming(line)) {
      omitted = true
    } else if (buildTrace && trace.test(line)) {
      const next = lines[i + 1]?.trim()
      if (next && ((dependencyTrace.test(line) && dependencyList(next)) || (libraryTrace.test(line) && /^\/\S+$/u.test(next)))) i++
      omitted = true
    } else if (buildTrace && /^(?:(?:The Coq Proof Assistant|The Rocq Prover), version |compiled with OCaml )/u.test(line)) {
      omitted = true
    } else {
      kept.push(line)
    }
  }
  return { text: kept.join('\n').trim(), error, omitted }
}

/**
 * Summarize recognized Coq/Rocq output from a completed command, preserving located errors and unrecognized lines.
 * @param exitCode - Exact shell exit status, after interruption and sandbox handling.
 * @param stdout - Complete captured stdout.
 * @param stderr - Complete captured stderr.
 * @param verifiedTiming - Omit stdout timing from a verified full compiler run.
 * @returns A summary with retained output and any located error, or undefined when there is nothing to summarize.
 */
export function summarizeCompile(exitCode: number, stdout: string, stderr: string, verifiedTiming = false): CompileSummary | undefined {
  const stdoutLines = stdout.split(/\r?\n/u)
  const stderrLines = stderr.split(/\r?\n/u)
  const streams = [stdoutLines, stderrLines]
  const buildTrace = streams.some(lines => lines.some(line => trace.test(line) && /(?:\.v|coqchk)(?:\s|$)/u.test(line)))
  const compilerIdentified = verifiedTiming || buildTrace || streams.some(lines => lines.some((_, i) => diagnostic(lines, i) !== undefined))
  if (!compilerIdentified) return undefined
  const out = projectStream(stdoutLines, buildTrace, verifiedTiming)
  const err = projectStream(stderrLines, buildTrace, false)
  const error = out.error ?? err.error
  const omitted = out.omitted || err.omitted
  if (!error && !omitted) return undefined
  const status = exitCode !== 0 ? '' : error ? 'Compiler error reported despite shell exit code 0.' : 'OK'
  const text = [status, out.text, err.text && `[stderr]\n${err.text}`].filter(Boolean).join('\n')
  return { text, error, omitted }
}
