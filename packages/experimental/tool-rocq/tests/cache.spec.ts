/** Prefix processes remain isolated, bounded and owned through cancellation and eviction. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PassThrough } from 'node:stream'
import { z } from 'zod'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import { RocqPrefixCache } from '../src/cache.ts'
import type { RocqProcessSpec, RocqTrialQuery } from '../src/process.ts'

const script = fileURLToPath(new URL('./fixtures/cache.mjs', import.meta.url))
const owned: { ctx: Context; cache: RocqPrefixCache; directory: string; cleanupFailure?: boolean }[] = []
afterEach(async () => {
  vi.useRealTimers()
  for (const { ctx, cache, directory, cleanupFailure } of owned.splice(0).reverse()) {
    try {
      if (cleanupFailure) await expect(cache.dispose()).rejects.toThrow('cleanup failed')
      else await cache.dispose()
    } finally {
      await ctx.fiber.dispose()
      await rm(directory, { recursive: true, force: true })
    }
  }
})
async function mount(options: { mode?: string; maxEntries?: number; idleMs?: number; timeoutMs?: number; maxStdoutBytes?: number } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-prefix-'))
  const file = join(directory, 'Subject.v')
  const log = join(directory, 'events.jsonl')
  const release = join(directory, 'release')
  await writeFile(file, 'Goal True. Proof. exact I. Qed.')
  const ctx = new Context()
  await ctx.plugin(LocalSubprocess)
  const spec: RocqProcessSpec = { argv: [process.execPath, script, '--fixture-mode', options.mode ?? 'normal',
    '--fixture-log', log, '--fixture-release', release], cwd: directory, coqArgs: [], timeoutMs: options.timeoutMs ?? 60_000,
  graceMs: 200, maxEvents: 1000, maxStdoutBytes: options.maxStdoutBytes ?? 16_000, maxStderrBytes: 2000, maxReportChars: 4000 }
  const lifetime = new AbortController()
  const cache = new RocqPrefixCache(ctx.subprocess, spec, { maxEntries: options.maxEntries ?? 2, idleMs: options.idleMs ?? 300_000 },
    lifetime.signal)
  owned.push({ ctx, cache, directory })
  const query: RocqTrialQuery = { file, line: 1, column: 25, changes: 'sentence', code: 'exact I.', view: { steps: null, goal: 1, hypotheses: null } }
  const eventSchema = z.object({ pid: z.number(), event: z.string(), cache: z.boolean().optional(), code: z.string().optional() })
  const events = async () => (await readFile(log, 'utf8')).trim().split('\n').map(line => eventSchema.parse(JSON.parse(line)))
  const run = (overrides: Partial<RocqTrialQuery> = {}, signal = new AbortController().signal) =>
    cache.run({ ...query, ...overrides }, signal)
  return { ctx, cache, directory, file, log, release, lifetime, run, events }
}

it('reuses a prefix and handles response frames split across chunks', async () => {
  const { run, events } = await mount({ mode: 'split' })
  expect(await run()).toContain('Prefix cache: miss.')
  expect(await run({ code: 'other candidate' })).toContain('Prefix cache: hit.')
  expect((await events()).filter(event => event.event === 'start')).toHaveLength(1)
})

it('rebuilds edited sources before executing a candidate exactly once', async () => {
  const { run, file, events } = await mount()
  await run()
  await writeFile(file, 'changed source')
  expect(await run({ code: 'after edit' })).toContain('Prefix cache: miss.')
  expect((await events()).filter(event => event.event === 'start')).toHaveLength(2)
  expect(await run()).toContain('Prefix cache: hit.')
})

it('does not loop when a prefix keeps changing', async () => {
  const { run, events } = await mount({ mode: 'always-stale' })
  await expect(run()).rejects.toMatchObject({ code: 'ROCQ_CACHE_STALE' })
  expect((await events()).filter(event => event.event === 'start')).toHaveLength(2)
})

it('uses isolated cold queries when the same cached position is busy', async () => {
  const { run, events, release } = await mount({ mode: 'barrier' })
  const first = run()
  await expect.poll(async () => (await events()).some(event => event.event === 'query')).toBe(true)
  const second = await run()
  expect(second).not.toContain('Prefix cache:')
  await writeFile(release, '')
  expect(await first).toContain('Prefix cache: miss.')
  expect((await events()).filter(event => event.event === 'start').map(event => event.cache)).toEqual([true, false])
})

it('uses cold queries when every cache entry is active', async () => {
  const { run, events, release } = await mount({ mode: 'barrier', maxEntries: 1 })
  const first = run()
  await expect.poll(async () => (await events()).some(event => event.event === 'query')).toBe(true)
  expect(await run({ column: 26 })).not.toContain('Prefix cache:')
  await writeFile(release, '')
  await first
})

it('evicts the least recently used idle prefix and waits for its process range', async () => {
  const { ctx, run, events } = await mount({ maxEntries: 1 })
  const spawn = vi.spyOn(ctx.subprocess, 'spawn')
  await run()
  const handle = (spawn.mock.results[0]?.value as SubprocessHandle)
  const wait = vi.spyOn(handle, 'waitForExit')
  await run({ column: 26 })
  expect(wait).toHaveBeenCalled()
  expect((await events()).filter(event => event.event === 'start')).toHaveLength(2)
})

it('expires idle entries without retaining a timer or process after disposal', async () => {
  const { ctx, cache, run } = await mount({ idleMs: 1000 })
  const spawn = vi.spyOn(ctx.subprocess, 'spawn')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  await run()
  const handle = (spawn.mock.results[0]?.value as SubprocessHandle)
  const terminate = vi.spyOn(handle, 'terminate')
  await vi.advanceTimersByTimeAsync(1000)
  vi.useRealTimers()
  await cache.dispose()
  expect(terminate).toHaveBeenCalled()
  await expect(run()).rejects.toMatchObject({ code: 'ROCQ_DISPOSED' })
})

it.each(['bad-ready', 'exit-ready'])('contains an unusable worker handshake (%s)', async (mode) => {
  const { run, events } = await mount({ mode })
  await expect(run()).rejects.toBeInstanceOf(Error)
  expect((await events()).filter(event => event.event === 'start')).toHaveLength(1)
})

it.each([
  ['hang', 'ROCQ_TIMEOUT'], ['crash', 'ROCQ_CACHE_PROCESS'], ['garbage', undefined],
  ['oversize', 'ROCQ_OUTPUT_LIMIT'], ['extra', 'ROCQ_CACHE_PROTOCOL'],
])('stops and joins an untrusted worker without rerunning its candidate (%s)', async (code, errorCode) => {
  const { ctx, run, events } = await mount({ timeoutMs: code === 'hang' ? 1000 : 60_000 })
  const spawn = vi.spyOn(ctx.subprocess, 'spawn')
  const pending = run({ code })
  if (errorCode) await expect(pending).rejects.toMatchObject({ code: errorCode })
  else await expect(pending).rejects.toBeInstanceOf(Error)
  expect((await events()).filter(event => event.event === 'query')).toHaveLength(1)
  expect(await (spawn.mock.results[0]?.value as SubprocessHandle).waitForExit()).toBe(true)
})

it('rejects oversized requests before sending candidate bytes', async () => {
  const { run, events } = await mount({ maxStdoutBytes: 2000 })
  await expect(run({ code: 'x'.repeat(2100) })).rejects.toMatchObject({ code: 'ROCQ_INPUT_LIMIT' })
  expect((await events()).filter(event => event.event === 'query')).toHaveLength(0)
})

it('cancels an active candidate, awaits cleanup and permits a fresh subsequent trial', async () => {
  const { run, events } = await mount()
  const cancellation = new AbortController()
  const pending = run({ code: 'hang' }, cancellation.signal)
  const rejected = expect(pending).rejects.toThrow('caller cancelled')
  await expect.poll(async () => (await events()).some(event => event.event === 'query')).toBe(true)
  cancellation.abort(new Error('caller cancelled'))
  await rejected
  expect(await run()).toContain('Prefix cache: miss.')
})

it('disposal joins busy and idle workers and rejects further work', async () => {
  const { ctx, run, cache, events } = await mount()
  const spawn = vi.spyOn(ctx.subprocess, 'spawn')
  await run()
  const pending = run({ column: 26, code: 'hang' })
  const rejected = expect(pending).rejects.toBeInstanceOf(Error)
  await expect.poll(async () => (await events()).some(event => event.code === 'hang')).toBe(true)
  await cache.dispose()
  await rejected
  for (const result of spawn.mock.results) expect(await (result.value as SubprocessHandle).waitForExit()).toBe(true)
})

it('honors lifetime and already-aborted caller cancellation without starting processes', async () => {
  const { run, lifetime } = await mount()
  const cancellation = new AbortController()
  cancellation.abort(new Error('cancelled'))
  await expect(run({}, cancellation.signal)).rejects.toThrow('cancelled')
  lifetime.abort(new Error('unloaded'))
  await expect(run()).rejects.toThrow('unloaded')
})

it('discards non-reusable prefixes before the next call', async () => {
  const { run, events } = await mount({ mode: 'bypass' })
  expect(await run()).toContain('Prefix cache: bypass.')
  expect(await run()).toContain('Prefix cache: bypass.')
  expect((await events()).filter(event => event.event === 'start')).toHaveLength(2)
})

it('passes explicit project roots and Coq options to a retained worker', async () => {
  const { ctx, directory } = await mount()
  const spawn = vi.spyOn(ctx.subprocess, 'spawn')
  const cache = new RocqPrefixCache(ctx.subprocess, { argv: [process.execPath, script], cwd: directory,
    projectRoot: directory, coqArgs: ['-Q', directory, 'CacheTest'], timeoutMs: 60_000, graceMs: 200,
    maxEvents: 1000, maxStdoutBytes: 16000, maxStderrBytes: 2000, maxReportChars: 4000 },
  { maxEntries: 1, idleMs: 300_000 }, new AbortController().signal)
  try {
    await cache.run({ file: join(directory, 'Subject.v'), line: 1, column: 25, changes: 'none', code: 'exact I.',
      view: { steps: null, goal: 1, hypotheses: null } }, new AbortController().signal)
    expect(spawn.mock.calls[0]?.[0].argv).toEqual(expect.arrayContaining(['--project-root', directory, '--', '-Q', directory, 'CacheTest']))
  } finally { await cache.dispose() }
})

function simulatedHandle(pipes = true) {
  const input = new PassThrough()
  const output = new PassThrough()
  const done = Promise.withResolvers<{ exitCode: number | null; signal: NodeJS.Signals | null }>()
  const handle: SubprocessHandle = { stdin: pipes ? input : undefined, stdout: pipes ? output : undefined,
    stderr: undefined, control: undefined, collected: {}, done: done.promise,
    terminate: vi.fn(() => { done.resolve({ exitCode: 0, signal: null }) }), waitForExit: vi.fn(async () => true) }
  return { input, output, done, handle }
}

it('contains provider start failures and unsupported pipe acquisition', async () => {
  const { ctx, run } = await mount()
  const rejected = simulatedHandle()
  vi.spyOn(ctx.subprocess, 'spawn').mockReturnValueOnce(rejected.handle)
  const pending = run()
  const expected = expect(pending).rejects.toMatchObject({ code: 'ROCQ_CACHE_PROCESS' })
  rejected.done.reject(new Error('provider failed'))
  await expected
  const missing = simulatedHandle(false)
  vi.spyOn(ctx.subprocess, 'spawn').mockReturnValueOnce(missing.handle)
  await expect(run()).rejects.toMatchObject({ code: 'ROCQ_PROCESS' })
  expect(await missing.handle.waitForExit()).toBe(true)
})

it('does not write a candidate when the ready stream fails before input admission', async () => {
  const { ctx, run } = await mount()
  const mock = simulatedHandle()
  vi.spyOn(ctx.subprocess, 'spawn').mockReturnValueOnce(mock.handle)
  const write = vi.spyOn(mock.input, 'write')
  const pending = run()
  const expected = expect(pending).rejects.toThrow('stream failed')
  mock.output.write('{"schemaVersion":1,"operation":"cache-ready"}\n')
  mock.output.emit('error', new Error('stream failed'))
  mock.output.write('ignored bytes')
  await expected
  expect(write).not.toHaveBeenCalled()
})

it('evicts an unexpectedly dead idle worker instead of submitting another candidate to it', async () => {
  const { ctx, run } = await mount()
  const spawn = vi.spyOn(ctx.subprocess, 'spawn')
  await run()
  const handle = spawn.mock.results[0]?.value as SubprocessHandle
  handle.terminate()
  await handle.done
  expect(await run()).toContain('Prefix cache: miss.')
})

it('surfaces cleanup failures, rejects dependent work and reports them again at disposal', async () => {
  const { ctx, cache, run } = await mount({ maxEntries: 1 })
  const spawn = vi.spyOn(ctx.subprocess, 'spawn')
  await run()
  const handle = spawn.mock.results[0]?.value as SubprocessHandle
  vi.spyOn(handle, 'waitForExit').mockRejectedValue(new Error('cleanup failed'))
  const owner = owned.find(entry => entry.cache === cache)
  if (!owner) throw new Error('Missing test cleanup owner')
  owner.cleanupFailure = true
  await expect(run({ column: 26 })).rejects.toThrow('cleanup failed')
  await expect(run()).rejects.toThrow('could not be cleaned up')
  await expect(cache.dispose()).rejects.toThrow('cleanup failed')
})

it('formats trusted worker replies when the provider has no stderr collection', async () => {
  const { ctx, run } = await mount()
  const response: unknown = JSON.parse(await readFile(new URL('./fixtures/trial-success.json', import.meta.url), 'utf8'))
  const mock = simulatedHandle()
  vi.spyOn(ctx.subprocess, 'spawn').mockReturnValueOnce(mock.handle)
  mock.input.on('data', () => { mock.output.write(JSON.stringify({ exitCode: 0, result: response }) + '\n') })
  const pending = run()
  mock.output.write('{"schemaVersion":1,"operation":"cache-ready"}\n')
  expect(await pending).toContain('State after candidate')
})

it('preserves native initialization errors instead of suggesting a protocol rebuild', async () => {
  const { run } = await mount({ mode: 'init-error' })
  await expect(run()).rejects.toMatchObject({ code: 'ROCQ_INVALID_PROJECT' })
})

it('accepts native initialization diagnostics without a provider stderr stream', async () => {
  const { ctx, run } = await mount()
  const mock = simulatedHandle()
  vi.spyOn(ctx.subprocess, 'spawn').mockReturnValueOnce(mock.handle)
  const pending = run()
  const expected = expect(pending).rejects.toMatchObject({ code: 'ROCQ_INVALID_PROJECT' })
  mock.output.write(JSON.stringify({ schemaVersion: 1, status: 'error', state: null,
    error: { code: 'INVALID_PROJECT', message: 'Invalid project configuration' } }) + '\n')
  await expected
})
