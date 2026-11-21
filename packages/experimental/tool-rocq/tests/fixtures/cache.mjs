/** A bounded worker fixture exposes startup, requests and termination without a model API. */
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
const get = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback
const mode = get('--fixture-mode', 'normal')
const fixture = get('--fixture-response', new URL('./trial-success.json', import.meta.url))
const log = get('--fixture-log')
const record = data => { if (log) appendFileSync(log, JSON.stringify({ pid: process.pid, ...data }) + '\n') }
record({ event: 'start', cache: args.includes('--cache-worker') })
process.on('SIGTERM', () => { record({ event: 'stop' }); process.exit(0) })
const emit = value => process.stdout.write(JSON.stringify(value) + '\n')
if (args.includes('--cache-worker')) {
  if (mode === 'init-error') {
    emit({ schemaVersion: 1, status: 'error', state: null, error: { code: 'INVALID_PROJECT', message: 'Invalid project configuration' } })
    process.exit(2)
  }
  if (mode === 'bad-ready') process.stdout.write('bad\n')
  else if (mode === 'exit-ready') process.exit(1)
  else emit({ schemaVersion: 1, operation: 'cache-ready', sourceVersionGuard: true })
  const source = get('--file')
  const version = readFileSync(source, 'utf8')
  let count = 0
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    const { code } = JSON.parse(line)
    record({ event: 'query', code })
    if (code === 'hang') continue
    if (code === 'crash') process.exit(7)
    if (code === 'garbage') { process.stdout.write('bad\n'); continue }
    if (code === 'oversize') { process.stdout.write('x'.repeat(100000) + '\n'); continue }
    if (code === 'extra') { process.stdout.write('{}\n{}\n'); continue }
    if (version !== readFileSync(source, 'utf8') || mode === 'always-stale') {
      emit({ exitCode: 2, result: { schemaVersion: 1, status: 'error', state: null,
        error: { code: 'CACHE_STALE', message: 'Prefix changed', details: null } } })
      process.exit(0)
    }
    if (mode === 'barrier') {
      const release = get('--fixture-release')
      while (!existsSync(release)) await new Promise(resolve => setTimeout(resolve, 5))
    }
    const result = JSON.parse(readFileSync(fixture, 'utf8'))
    result.cache = mode === 'bypass' ? 'bypass' : count++ === 0 ? 'miss' : 'hit'
    const response = JSON.stringify({ exitCode: result.status === 'ok' ? 0 : 3, result }) + '\n'
    if (mode === 'split') {
      process.stdout.write(response.slice(0, 30))
      await new Promise(resolve => setImmediate(resolve))
      process.stdout.write(response.slice(30))
    } else process.stdout.write(response)
  }
} else {
  for await (const _chunk of process.stdin) { /* The one-shot path consumes its candidate once. */ }
  process.stdout.write(readFileSync(fixture, 'utf8'))
}
