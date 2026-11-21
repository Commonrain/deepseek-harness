// Deterministic external prover response used by keyless DSH composition tests.
import { createInterface } from 'node:readline'
import { readFileSync, writeFileSync } from 'node:fs'
const flag = name => {
  const index = process.argv.indexOf(name)
  return index < 0 ? undefined : process.argv[index + 1]
}
const ready = flag('--fixture-ready')
if (ready !== undefined) writeFileSync(ready, String(process.pid), { flag: 'wx', mode: 0o600 })
const argsFile = flag('--record-args')
if (argsFile !== undefined) writeFileSync(argsFile, JSON.stringify(process.argv.slice(2)), { flag: 'wx', mode: 0o600 })
if (process.argv.includes('--fixture-hang')) {
  setInterval(() => {}, 60_000)
} else if (process.argv.includes('--cache-worker')) {
  process.stdout.write('{"schemaVersion":1,"operation":"cache-ready","sourceVersionGuard":true}\n')
  let count = 0
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    const { code } = JSON.parse(line)
    const multiple = flag('--file')?.endsWith('Multi.v')
    const failed = code.includes('exact 0.')
    const result = JSON.parse(readFileSync(multiple ? './trial-multi.json' : failed ? './trial-failure.json' : './trial-success.json', 'utf8'))
    if (code.includes('assumption.')) result.changes[1].sentence.text = 'assumption.'
    result.cache = count++ === 0 ? 'miss' : 'hit'
    process.stdout.write(JSON.stringify({ exitCode: failed ? 3 : 0, result }) + '\n')
  }
} else if (process.argv.includes('--try-stdin')) {
  const code = readFileSync(0, 'utf8')
  const failed = code.includes('exact 0.')
  process.stdout.write(readFileSync(failed ? './trial-failure.json' : './trial-success.json', 'utf8'))
  if (failed) process.exitCode = 3
} else if (process.argv.includes('--fixture-garbage')) {
  process.stderr.write('Native fixture failed.\n')
  process.stdout.write('not JSON\n')
  process.exitCode = 1
} else if (process.argv.includes('--fixture-bad-exit')) {
  process.stdout.write(readFileSync(flag('--fixture-response'), 'utf8'))
  process.exitCode = 3
} else {
  const failed = flag('--file')?.endsWith('Failure.v')
  const input = failed ? flag('--fixture-failure') : flag('--fixture-response')
  if (input === undefined) throw new Error('--fixture-response is required')
  process.stdout.write(readFileSync(input, 'utf8'))
  if (failed) process.exitCode = 3
}
