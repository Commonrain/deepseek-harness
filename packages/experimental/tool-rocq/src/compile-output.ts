/** Recognition of Coq/Rocq diagnostics and compiler-generated build chatter. */

const location = /^\s*File "([^"]+\.v)", lines? (\d+)(?:-\d+)?(?:, characters (\d+)-\d+)?:\s*$/u
const trace = /^\+ (?:\S*\/)?(?:coqc|coqdep|coqchk|rocq)(?:\s|$)/u
const dependencyTrace = /^\+ (?:\S*\/)?(?:coqdep|rocq dep)\s+(?:.*\s)?-sort(?:\s|$)/u
const libraryTrace = /^\+ (?:\S*\/)?(?:coqc|rocq(?: compile)?)\s+--?where\s*$/u
const sourceList = /^(?:'[^']+\.v'|[^\s:='"]+\.v)(?:\s+(?:'[^']+\.v'|[^\s:='"]+\.v))*$/u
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

function directCompile(command: string): boolean {
  const compilerCommand = command.trimStart().replace(/^(?:\S*\/)?opam\s+exec\s+(?:.*?\s)?--\s+/u, '')
  return /^(?:[^\s]+\/)?(?:coqc\s|rocq\s+(?:compile|c)\s)/u.test(compilerCommand)
    && /(?:\s|['"])[^\s]*\.v(?:\s|['"]|$)/u.test(command)
    && !/[;&|<>\n\r`$\\!#()*?\[\]{}~]/u.test(command)
    && !/(?:^|\s)(?:--?version|--?help|-where|-config)(?:\s|$)/u.test(command)
}

function buildInvocation(command: string): boolean {
  return /(?:^|&&\s*|;\s*)(?:[^\s]+\/)?(?:sh|bash|make|gmake|dune|[^\s]+\.sh)(?:\s|$)/u.test(command.trimStart())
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

function projectStream(text: string, buildTrace: boolean, compilerIdentified: boolean) {
  const lines = text.replaceAll('\r\n', '\n').split('\n')
  const kept: string[] = []
  let error: CompileError | undefined
  let warning = false
  let omitted = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    const found = diagnostic(lines, i)
    const unlocatedWarning = compilerIdentified && /^\s*Warning:/u.test(line)
    if (found || unlocatedWarning) {
      const start = found ? i + 1 : i
      let end = start + 1
      while (end < lines.length && !diagnostic(lines, end) && !trace.test(lines[end] ?? '')) end++
      if (found?.severity === 'Error') {
        const block = lines.slice(i, end).join('\n').trimEnd()
        error ??= { file: found.file, line: found.line, byteColumn: found.byteColumn, text: block }
        kept.push(block)
        i = end - 1
        continue
      }
      const last = lines.slice(start, end).findIndex(item => warningCategories.test(item))
      if (last >= 0) {
        warning = true
        omitted = true
        i = start + last
        continue
      }
    }
    if (buildTrace && trace.test(line)) {
      const next = lines[i + 1]?.trim()
      if (next && ((dependencyTrace.test(line) && dependencyList(next)) || (libraryTrace.test(line) && /^\/\S+$/u.test(next)))) i++
      omitted = true
    } else if (buildTrace && /^(?:(?:The Coq Proof Assistant|The Rocq Prover), version |compiled with OCaml )/u.test(line)) {
      omitted = true
    } else {
      kept.push(line)
    }
  }
  return { text: kept.join('\n').trim(), error, warning, omitted }
}

/**
 * Summarize a completed Coq/Rocq build, preserving located errors and unrecognized output.
 * @param command - Shell invocation. A simple compiler invocation can identify a silent success.
 * @param exitCode - Exact shell exit status, after interruption and sandbox handling.
 * @param stdout - Complete captured stdout.
 * @param stderr - Complete captured stderr.
 * @returns Summary eligibility, retained output and the first located error, if recognized.
 */
export function summarizeCompile(command: string, exitCode: number, stdout: string, stderr: string): CompileSummary | undefined {
  const direct = directCompile(command)
  const buildTrace = [stdout, stderr].some(stream => stream.split('\n').some(line => trace.test(line) && /(?:\.v|coqchk)(?:\s|$)/u.test(line)))
  const out = projectStream(stdout, buildTrace, direct || buildTrace)
  const err = projectStream(stderr, buildTrace, direct || buildTrace)
  const error = out.error ?? err.error
  if (exitCode !== 0 && !error) return undefined
  if (!direct && !buildTrace && exitCode === 0 && !(buildInvocation(command) && (out.warning || err.warning || error))) return undefined
  const status = error ? (exitCode ? '' : 'Compiler error reported despite shell exit code 0.') : 'OK'
  const text = [status, out.text, err.text && `[stderr]\n${err.text}`].filter(Boolean).join('\n')
  return { text, error, omitted: out.omitted || err.omitted }
}
