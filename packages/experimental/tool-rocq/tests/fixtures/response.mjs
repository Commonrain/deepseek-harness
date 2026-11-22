// Deterministic external prover response used by keyless DSH composition tests.
import { readFileSync, writeFileSync } from 'node:fs'
const flag = name => {
  const index = process.argv.indexOf(name)
  return index < 0 ? undefined : process.argv[index + 1]
}
const ready = flag('--fixture-ready')
if (ready !== undefined) writeFileSync(ready, String(process.pid), { flag: 'wx', mode: 0o600 })
const argsFile = flag('--record-args')
if (argsFile !== undefined) writeFileSync(argsFile, JSON.stringify(process.argv.slice(2)), { flag: 'wx', mode: 0o600 })
if (process.argv.includes('--try-stdin')) {
  const code = readFileSync(0, 'utf8')
  if (argsFile !== undefined) writeFileSync(argsFile + '.stdin', code, { flag: 'wx', mode: 0o600 })
}
if (process.argv.includes('--fixture-hang')) {
  setInterval(() => {}, 60_000)
} else if (process.argv.includes('--fixture-garbage')) {
  process.stderr.write('Native fixture failed.\n')
  process.stdout.write('not JSON\n')
  process.exitCode = 1
} else if (process.argv.includes('--fixture-bad-exit')) {
  process.stdout.write(JSON.stringify(JSON.parse(readFileSync(flag('--fixture-response'), 'utf8'))) + '\n')
  process.exitCode = 3
} else {
  const input = flag('--fixture-response')
  if (input === undefined) throw new Error('--fixture-response is required')
  process.stdout.write(JSON.stringify(JSON.parse(readFileSync(input, 'utf8'))) + '\n')
}
