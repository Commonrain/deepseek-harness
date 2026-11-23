/** Run a captured Coq/Rocq invocation and recover its first failing proof's local state. */
import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, mkdtemp, open, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, extname, join, resolve } from 'node:path'

const argumentCounts = new Map([
  ['-q', 0], ['-quiet', 0], ['-time', 0], ['-Q', 2], ['-R', 2], ['-I', 1], ['-w', 1],
  ['-color', 1], ['-no-glob', 0], ['-noglob', 0], ['-boot', 0], ['-noinit', 0],
  ['-native-compiler', 1], ['-o', 1], ['-dump-glob', 1], ['-native-output-dir', 1],
  ['-output-dir', 1], ['-output-directory', 1],
])
const redirectedOutputs = new Set(['-o', '-dump-glob', '-native-output-dir', '-output-dir', '-output-directory'])
const diagnostic = /^\s*File "([^"\r\n]+\.v)", lines? (\d+)(?:-\d+)?, characters (\d+)-\d+:\s*\r?\n\s*Error:\s*([^\r\n]+)/mu
const timing = /^Chars (\d+) - (\d+) \[.*\] \d+(?:\.\d*)? secs \(.*\)$/u

function sourceOperand(args) {
  let source
  let nativeTiming = false
  const outputs = []
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]
    if (argument === '-time') nativeTiming = true
    const count = argumentCounts.get(argument)
    if (count !== undefined) {
      if (index + count >= args.length) return undefined
      if (redirectedOutputs.has(argument)) outputs.push(index + 1)
      index += count
    } else if (source === undefined && !argument.startsWith('-') && extname(argument) === '.v') {
      source = index
    } else {
      return undefined
    }
  }
  return source === undefined ? undefined : { source, nativeTiming, outputs }
}

async function findExecutable(command, env, launcher) {
  for (const part of (env.PATH ?? '').split(':')) {
    const path = resolve(part, command)
    try {
      await access(path, constants.X_OK)
      if ((await stat(path)).isFile() && await realpath(path) !== launcher) return path
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR' && error.code !== 'EACCES') throw error
    }
  }
}

function launch(program, args, { env, forward, captureStdout = false, maxBytes, signal }) {
  return new Promise(resolveResult => {
    const child = spawn(program, args, {
      env, signal, killSignal: 'SIGKILL',
      stdio: forward ? ['inherit', captureStdout ? 'pipe' : 'inherit', maxBytes > 0 ? 'pipe' : 'inherit']
        : ['ignore', 'ignore', 'pipe'],
    })
    const stdout = []
    const stderr = []
    let outBytes = 0
    let errBytes = 0
    let error
    child.on('error', cause => { error = cause })
    child.stdout?.on('data', chunk => {
      outBytes += chunk.length
      if (outBytes <= maxBytes) stdout.push(chunk)
    })
    child.stderr?.on('data', chunk => {
      errBytes += chunk.length
      if (errBytes <= maxBytes) stderr.push(chunk)
    })
    if (forward) {
      child.stdout?.pipe(process.stdout, { end: false })
      child.stderr?.pipe(process.stderr, { end: false })
    }
    child.once('close', (code, signal) => resolveResult({
      code: code ?? 1, signal, error,
      stdout: outBytes <= maxBytes ? Buffer.concat(stdout).toString('utf8') : '',
      stderr: errBytes <= maxBytes ? Buffer.concat(stderr).toString('utf8') : '',
    }))
  })
}

async function boundedRead(path, maxBytes) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > maxBytes) return undefined
    const buffer = Buffer.alloc(info.size)
    const result = await file.read(buffer, 0, buffer.length, 0)
    return result.bytesRead === info.size ? buffer : undefined
  } finally {
    await file.close()
  }
}

function fingerprint(info) {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':')
}

function byteOffset(source, line, byteColumn) {
  if (!Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(byteColumn) || byteColumn < 0) return undefined
  let start = 0
  for (let current = 1; current < line; current++) {
    const newline = source.indexOf(10, start)
    if (newline === -1) return undefined
    start = newline + 1
  }
  const newline = source.indexOf(10, start)
  const offset = start + byteColumn
  return offset <= (newline < 0 ? source.length : newline) ? offset : undefined
}

function insertionOffset(trace, position, sourceBytes, message) {
  let last
  for (const line of trace.split(/\r?\n/u)) {
    const match = timing.exec(line)
    if (match === null) continue
    const start = Number(match[1])
    const end = Number(match[2])
    if (start < (last?.end ?? 0) || end <= start || end > sourceBytes) return undefined
    last = { start, end }
  }
  if (!last) return undefined
  if (last.start <= position && position < last.end) return last.start
  // An unparseable sentence has no timing range. The last range then belongs
  // to the last executed sentence, and its end is a parser-provided boundary.
  if (/^(?:Syntax error|Lexer:)/u.test(message) && last.end <= position) return last.end
}

async function recover(original, compiler, args, env, sourcePath, sourceFingerprint, scratch, settings) {
  const error = diagnostic.exec(original.stderr)
  if (!error || await realpath(error[1]) !== sourcePath) return
  const info = await stat(sourcePath, { bigint: true })
  if (fingerprint(info) !== sourceFingerprint) return
  const source = await boundedRead(sourcePath, settings.maxBytes)
  if (!source || fingerprint(await stat(sourcePath, { bigint: true })) !== sourceFingerprint) return
  const position = byteOffset(source, Number(error[2]), Number(error[3]))
  const trace = settings.nativeTiming ? original.stdout
    : (await boundedRead(join(scratch, 'sentences'), settings.maxBytes))?.toString('utf8')
  if (position === undefined || trace === undefined) return
  const insert = insertionOffset(trace, position, source.length, error[4])
  if (insert === undefined) return
  const claim = await open(join(settings.capture, 'claimed'), 'wx', 0o600)
  await claim.close()

  const probePath = join(await realpath(scratch), basename(sourcePath))
  const proofPath = join(scratch, 'proof-state')
  // Rocq uses double double-quotes to escape a quote in a string.
  const probe = Buffer.from('\nRedirect "' + proofPath.replaceAll('"', '""') + '" Show.\n')
  const patched = Buffer.concat([source.subarray(0, insert), probe, source.subarray(insert)])
  await writeFile(probePath, patched, { flag: 'wx', mode: 0o600 })
  const replayArgs = [...args, '-noglob']
  replayArgs[settings.operand] = probePath
  for (const index of settings.outputs) {
    switch (args[index - 1]) {
      case '-o': replayArgs[index] = probePath.slice(0, -2) + '.vo'; break
      case '-dump-glob': replayArgs[index] = join(scratch, 'compile.glob'); break
      case '-native-output-dir':
      case '-output-dir':
      case '-output-directory': replayArgs[index] = scratch; break
    }
  }
  const replay = await launch(compiler, replayArgs, {
    env, forward: false, maxBytes: settings.maxBytes, signal: AbortSignal.timeout(settings.timeoutMs),
  })
  const repeated = diagnostic.exec(replay.stderr)
  if (replay.error || replay.code === 0 || !repeated || await realpath(repeated[1]) !== probePath
    || byteOffset(patched, Number(repeated[2]), Number(repeated[3])) !== position + probe.length
    || repeated[4] !== error[4]) return
  const proof = await boundedRead(proofPath + '.out', settings.maxBytes)
  if (!proof?.length) return
  const text = [...proof.toString('utf8').trim()]
  if (!text.length) return
  const notice = '\n[Proof context truncated.]'
  const context = text.length <= settings.maxChars ? text.join('')
    : text.slice(0, settings.maxChars - notice.length).join('') + notice
  const record = JSON.stringify({ file: error[1], line: Number(error[2]), column: Number(error[3]), message: error[4], context })
  await writeFile(join(settings.capture, 'context.json'), record, { flag: 'wx', mode: 0o600 })
}

async function main() {
  const [, , launcher, runDirectory, maxBytes, maxChars, timeoutMs, ...args] = process.argv
  const command = basename(launcher)
  const env = { ...process.env }
  const capture = env.DSH_ROCQ_CAPTURE
  delete env.DSH_ROCQ_CAPTURE
  // Remove only this wrapper from the lookup path, preserving any changes
  // the caller's script made to the other entries.
  env.PATH = (env.PATH ?? '').split(':').filter(part => resolve(part) !== runDirectory).join(':')
  const compiler = await findExecutable(command, env, await realpath(launcher))
  if (!compiler) {
    process.stderr.write(command + ': command not found\n')
    return { code: 127 }
  }
  const plain = { env, forward: true, maxBytes: 0 }
  const prefix = command === 'rocq' ? 1 : 0
  const operand = sourceOperand(args.slice(prefix))
  if (capture === undefined || operand === undefined || (prefix && args[0] !== 'compile')) {
    return launch(compiler, args, plain)
  }
  const { nativeTiming } = operand
  const index = operand.source + prefix
  const settings = { capture, nativeTiming, maxBytes: Number(maxBytes), maxChars: Number(maxChars),
    timeoutMs: Number(timeoutMs), operand: index, outputs: operand.outputs.map(output => output + prefix) }
  let sourcePath
  let sourceFingerprint
  let scratch
  try {
    sourcePath = await realpath(args[index])
    const info = await stat(sourcePath, { bigint: true })
    if (!info.isFile() || info.size > BigInt(settings.maxBytes)) return launch(compiler, args, plain)
    sourceFingerprint = fingerprint(info)
    scratch = await mkdtemp(join(tmpdir(), 'dsh-rocq-probe-'))
  } catch {
    // Optional capture setup; the real compiler still owns its diagnostics.
    return launch(compiler, args, plain)
  }
  try {
    const original = await launch(compiler, nativeTiming ? args : args.concat('-time-file', join(scratch, 'sentences')), {
      env, forward: true, captureStdout: nativeTiming, maxBytes: settings.maxBytes,
    })
    if (original.code !== 0 && !original.error && !original.signal) {
      await recover(original, compiler, args, env, sourcePath, sourceFingerprint, scratch, settings)
        .catch(() => undefined)
    }
    return original
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined)
  }
}

try {
  const outcome = await main()
  if (outcome.error) process.stderr.write(outcome.error.message + '\n')
  if (outcome.signal) process.kill(process.pid, outcome.signal)
  process.exitCode = outcome.code
} catch (error) {
  process.stderr.write(error.message + '\n')
  process.exitCode = 1
}
