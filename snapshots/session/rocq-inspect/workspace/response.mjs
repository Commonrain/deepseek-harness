// Deterministic external prover response used by keyless DSH composition tests.
import { createHash } from 'node:crypto'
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
const emit = value => process.stdout.write(JSON.stringify(value) + '\n')
const trialTimeout = code => {
  if (code !== 'intros P HP.\ndo 100000000 idtac.') return undefined
  const { lastSuccessfulState: state } = JSON.parse(readFileSync('./trial-failure.json', 'utf8'))
  const progress = { schemaVersion: 1, operation: 'trial-progress', phase: 'candidate', candidateStart: { line: 4, column: 1 } }
  emit({ ...progress, event: 'completed', index: 1, position: { line: 4, column: 1 }, text: 'intros P HP.', state })
  emit({ ...progress, event: 'started', index: 2, position: { line: 5, column: 1 }, text: 'do 100000000 idtac.' })
  return { schemaVersion: 1, status: 'error', state: null, error: { code: 'TIMEOUT', message: 'The query exceeded --timeout.', details: null } }
}
if (process.argv.includes('--fixture-hang')) {
  setInterval(() => {}, 60_000)
} else if (process.argv.includes('--cache-worker')) {
  process.stdout.write('{"schemaVersion":1,"operation":"cache-ready","sourceVersionGuard":true}\n')
  let count = 0
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    const { code } = JSON.parse(line)
    const timedOut = trialTimeout(code)
    if (timedOut) {
      emit({ exitCode: 124, result: timedOut })
      continue
    }
    const multiple = flag('--file')?.endsWith('Multi.v')
    const failed = code.includes('exact 0.')
    const proved = code.endsWith('\nQed.')
    const result = JSON.parse(readFileSync(multiple ? './trial-multi.json' : failed ? './trial-failure.json'
      : proved ? './trial-proved.json' : './trial-success.json', 'utf8'))
    if (code.includes('assumption.')) result.changes[1].sentence.text = 'assumption.'
    result.cache = count++ === 0 ? 'miss' : 'hit'
    process.stdout.write(JSON.stringify({ exitCode: failed ? 3 : 0, result }) + '\n')
  }
} else if (process.argv.includes('--lookup-stdin')) {
  const { names, view } = JSON.parse(readFileSync(0, 'utf8'))
  if (names?.length !== 1 || names[0] !== (view === 'proof' ? 'Subject.identity' : 'identity')) {
    throw new Error('Unexpected lookup request')
  }
  const sourceVersion = 'md5:' + createHash('md5').update(readFileSync(flag('--file'))).digest('hex')
  const range = { start: { line: 1, column: 1 }, end: { line: 1, column: 41 } }
  const body = view === 'proof'
    ? { range: { start: { line: 2, column: 1 }, end: { line: 5, column: 5 } }, text: 'Proof.\nintros P HP.\nassumption.\nQed.' }
    : null
  process.stdout.write(JSON.stringify({
    schemaVersion: 1, operation: 'lookup', status: 'ok', sourceVersion,
    matches: [{
      name: 'Subject.identity', reference: 'identity', availability: 'available',
      signature: 'forall P : Prop, P -> P', arguments: '', module: 'Subject',
      source: { file: 'Subject.v', version: sourceVersion, matchesArtifact: false, currentSource: true,
        kind: 'Lemma', range, statement: 'Lemma identity : forall P : Prop, P -> P.', body },
    }],
    limited: false, environmentError: null, sourceSearch: 'disabled',
  }) + '\n')
} else if (process.argv.includes('--try-stdin')) {
  const code = readFileSync(0, 'utf8')
  const timedOut = trialTimeout(code)
  const failed = code.includes('exact 0.')
  emit(timedOut ?? JSON.parse(readFileSync(failed ? './trial-failure.json' : './trial-success.json', 'utf8')))
  if (timedOut) process.exitCode = 124
  else if (failed) process.exitCode = 3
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
