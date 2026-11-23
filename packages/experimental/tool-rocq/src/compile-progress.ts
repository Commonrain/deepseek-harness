/** Recover saved proof progress from a direct full compiler run with a timing trace. */
import type { Context } from '@deepseek-ai/cordis'
import type { FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import { createHash } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'

const timing = /^Chars (\d+) - (\d+) \[(.*)\] \d+(?:\.\d*)? secs \(.*\)$/u
const declaration = new RegExp(String.raw`^(?:(?:Local|Global|Polymorphic|Monomorphic)\s+)*`
  + String.raw`(?:Lemma|Theorem|Fact|Remark|Corollary|Proposition|Property|Example|Definition)\s+([\p{L}_][\p{L}\p{N}_']*)(?=\s|[:(])`, 'u')
const proof = /^Proof(?:\s+using\s+[^.]+)?\s*\.$/u
const fullFlags = new Map([['-q', 0], ['-quiet', 0], ['-time', 0], ['-Q', 2], ['-R', 2], ['-I', 1], ['-w', 1]])
const safeWord = String.raw`(?:[\w./:+,@%-]+|'[^'\r\n]+')`
const directCommand = new RegExp(`^${safeWord}(?:[ \t]+${safeWord})*$`, 'u')
const words = new RegExp(safeWord, 'gu')

/** Source and compiler artifact observations made before a direct foreground compile. */
export interface CompileProgressSource {
  readonly file: string
  readonly key: FsTargetKey
  readonly version: FsVersion
  readonly artifactVersion: FsVersion | undefined
}

/**
 * Identify a single literal source operand on a direct full Coq/Rocq compile.
 * @param command - Original foreground Bash command.
 * @returns The sole source operand when timing and full checking are requested.
 */
export function timedCompileFile(command: string): string | undefined {
  const input = command.trim()
  if (!directCommand.test(input)) return undefined
  const args = [...input.matchAll(words)].map(([word]) => word.startsWith("'") ? word.slice(1, -1) : word)
  const compiler = args.shift()?.split('/').at(-1)
  if (compiler !== 'coqc' && (compiler !== 'rocq' || args.shift() !== 'compile')) return undefined
  let file: string | undefined
  let timed = false
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === undefined) return undefined
    if (arg === '-time') timed = true
    const operands = fullFlags.get(arg)
    if (operands !== undefined) {
      if (args.slice(index + 1, index + 1 + operands).length !== operands
        || args.slice(index + 1, index + 1 + operands).some(value => value.startsWith('-'))) return undefined
      index += operands
    } else if (!file && !arg.startsWith('-') && arg.endsWith('.v')) {
      file = arg
    } else {
      return undefined
    }
  }
  return timed ? file : undefined
}

/**
 * Recognize one physical compiler timing line.
 * @param line - One stdout line.
 * @returns Whether the line contains a Coq/Rocq sentence timing.
 */
export function isProofTiming(line: string): boolean { return timing.test(line) }

/**
 * Observe the file and its .vo before the admitted compiler call runs.
 * @param ctx - Filesystem and working-directory providers.
 * @param exec - Admitted tool invocation, including its literal command.
 * @param signal - Bounds setup and file observation.
 * @returns A source observation for an identifiable full foreground compile.
 */
export async function observeCompileSource(ctx: Context, exec: ToolExecution,
  signal: AbortSignal): Promise<CompileProgressSource | undefined> {
  if (exec.name !== 'bash' || exec.agent === undefined || typeof exec.arguments !== 'object' || exec.arguments === null
    || !('command' in exec.arguments) || typeof exec.arguments.command !== 'string'
    || ('run_in_background' in exec.arguments && exec.arguments.run_in_background === true)) return undefined
  const file = timedCompileFile(exec.arguments.command)
  if (file === undefined) return undefined
  const sessionCwd = await ctx.workingDirectory.ensure(exec.agent, signal)
  const workdir = 'workdir' in exec.arguments && typeof exec.arguments.workdir === 'string' ? exec.arguments.workdir : sessionCwd
  const cwd = isAbsolute(workdir) ? workdir : resolve(sessionCwd, workdir)
  const target = await ctx.fs.resolve(file, { cwd, signal })
  const info = await ctx.fs.stat(target, signal)
  if (info?.type !== 'file') return undefined
  const artifact = await ctx.fs.resolve(file.slice(0, -2) + '.vo', { cwd, signal })
  const previous = await ctx.fs.stat(artifact, signal)
  return { file, key: target.targetKey, version: info.version, artifactVersion: previous?.version }
}

function closedProofs(bytes: Buffer, stdout: string): string[] {
  let previousEnd = 0
  let nextLine = bytes.indexOf(10)
  let lineNumber = 1
  let current: string | undefined
  let opened = false
  const proofs: string[] = []
  for (const line of stdout.split(/\r?\n/u)) {
    const match = timing.exec(line)
    if (match === null) continue
    const start = Number(match[1])
    const end = Number(match[2])
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < previousEnd || end <= start || end > bytes.length) return []
    previousEnd = end
    const text = bytes.toString('utf8', start, end).trim()
    if (/^Load\b/u.test(text)) return []
    const name = declaration.exec(text)?.[1]
    if (name !== undefined) {
      while (nextLine >= 0 && nextLine < start) {
        lineNumber++
        nextLine = bytes.indexOf(10, nextLine + 1)
      }
      current = `${name} (line ${lineNumber})`
      opened = false
    } else if (current !== undefined && !opened && proof.test(text)) {
      opened = true
    } else if (current !== undefined && opened && /^(?:Qed|Defined)\.$/u.test(text) && match[3] === text) {
      proofs.push(current)
      current = undefined
    } else if (!opened || /^(?:Goal|Next\s+Obligation|Obligation|Abort|Admitted|Save|Reset|Restart)\b/u.test(text)) {
      current = undefined
    }
  }
  return proofs
}

/**
 * Confirm the unchanged source and a newly written .vo, then read accepted proof closes.
 * @param ctx - Filesystem provider in the compiler's execution world.
 * @param before - Observation taken immediately before dispatch.
 * @param cwd - Actual compiler call working directory.
 * @param stdout - Complete stdout from the successfully exited full compiler.
 * @param maxBytes - Maximum source size read for verification.
 * @param maxChars - Maximum characters in the appended progress record.
 * @param signal - Bounds file verification.
 * @returns An optional confirmation of named proofs in the compiled source version.
 */
export async function compiledProofProgress(ctx: Context, before: CompileProgressSource, cwd: string, stdout: string,
  maxBytes: number, maxChars: number, signal: AbortSignal): Promise<string | undefined> {
  const target = await ctx.fs.resolve(before.file, { cwd, signal })
  if (target.targetKey !== before.key) return undefined
  const artifact = await ctx.fs.resolve(before.file.slice(0, -2) + '.vo', { cwd, signal })
  const output = await ctx.fs.stat(artifact, signal)
  if (output?.type !== 'file' || output.version === before.artifactVersion) return undefined
  if ((await ctx.fs.stat(target, signal))?.version !== before.version) return undefined
  const bytes = Buffer.from(await ctx.fs.readBytes(target, signal, maxBytes))
  if ((await ctx.fs.stat(target, signal))?.version !== before.version) return undefined
  const proofs = closedProofs(bytes, stdout)
  if (!proofs.length) return undefined
  const version = createHash('md5').update(bytes).digest('hex')
  const prefix = 'Saved proof progress: Rocq accepted the close of '
  const suffix = ` in ${target.displayPath} (source version md5:${version}).`
  const names: string[] = []
  let remaining = maxChars - Array.from(prefix + suffix).length - ' (more in compiler trace)'.length
  for (const name of proofs) {
    remaining -= Array.from(name).length + (names.length ? 2 : 0)
    if (remaining < 0) break
    names.push(name)
  }
  if (!names.length) return undefined
  const more = names.length < proofs.length ? ' (more in compiler trace)' : ''
  return prefix + names.join(', ') + more + suffix
}
