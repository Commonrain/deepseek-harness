/** Alternate subprocess outcomes must not publish a successful proof report. */
import { Readable, Writable } from 'node:stream'
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import type { SubprocessHandle, SubprocessOutcome } from '@deepseek-ai/dsh-subprocess'
import { runQuery } from '../src/process.ts'
import { parseResponse } from '../src/protocol.ts'
import type { RocqProcessSpec } from '../src/process.ts'

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})
const spec: RocqProcessSpec = { argv: [process.execPath], cwd: process.cwd(), coqArgs: [], timeoutMs: 60_000,
  graceMs: 2_000, maxEvents: 1_000_000, maxStdoutBytes: 16_000_000, maxStderrBytes: 64_000, maxReportChars: 4_000 }
const query = { file: '/Subject.v', line: 3, column: 5, changes: 'sentence' as const }

async function setup(text: string | undefined, outcome: SubprocessOutcome = { exitCode: 0, signal: null }, stdin?: Writable) {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LocalSubprocess)
  const terminate = vi.fn()
  const waitForExit = vi.fn(async () => true)
  const stdout = stdin && text !== undefined ? Readable.from([Buffer.from(JSON.stringify(JSON.parse(text)) + '\n')]) : undefined
  const handle: SubprocessHandle = { stdin, stdout, stderr: undefined, control: undefined,
    done: Promise.resolve(outcome), terminate, waitForExit,
    collected: text === undefined ? {} : { stdout: { readFrom: () => ({ text, nextOffset: text.length, lossy: false }) } },
  }
  vi.spyOn(ctx.subprocess, 'spawn').mockReturnValueOnce(handle)
  return { trial: () => runQuery(ctx.subprocess, spec, { ...query, code: 'exact I.', view: { steps: null, goal: 1, hypotheses: null } }, new AbortController().signal),
    run: () => runQuery(ctx.subprocess, spec, query, new AbortController().signal), terminate, waitForExit }
}

describe('untrusted subprocess responses', () => {
  it.each([
    ['{}', { exitCode: null, signal: 'SIGTERM' as const }, 'ROCQ_PROCESS', 'terminated with SIGTERM'],
    [undefined, { exitCode: 0, signal: null }, 'ROCQ_PROCESS', 'did not collect'],
    ['not JSON', { exitCode: 1, signal: null }, 'ROCQ_PROTOCOL', 'invalid JSON'],
  ])('refuses incomplete process outcomes and joins the process (%s)', async (text, outcome, code, message) => {
    const { run, terminate, waitForExit } = await setup(text, outcome)
    const result = run()
    await expect(result).rejects.toMatchObject({ code })
    await expect(result).rejects.toThrow(message)
    expect(terminate).toHaveBeenCalledOnce()
    expect(waitForExit).toHaveBeenCalledOnce()
  })

  it('rejects valid JSON whose deltas do not reconstruct its declared current state', async () => {
    const response = parseResponse(readFileSync(new URL('./fixtures/identity-sentence.json', import.meta.url), 'utf8'))
    const { run, terminate, waitForExit } = await setup(JSON.stringify({ ...response, state: { proof: null } }))
    const result = run()
    await expect(result).rejects.toMatchObject({ code: 'ROCQ_PROTOCOL' })
    await expect(result).rejects.toHaveProperty('cause')
    expect(terminate).toHaveBeenCalledOnce()
    expect(waitForExit).toHaveBeenCalledOnce()
  })
})


it('rejects missing and failing candidate input pipes and still joins the child', async () => {
  const missing = await setup('{}')
  await expect(missing.trial()).rejects.toMatchObject({ code: 'ROCQ_PROCESS' })
  expect(missing.waitForExit).toHaveBeenCalledOnce()
  const stdin = new Writable({ write(_chunk, _encoding, callback) { callback(new Error('input failed')) } })
  const failed = await setup('{}', { exitCode: 1, signal: null }, stdin)
  await expect(failed.trial()).rejects.toThrow('could not send the complete candidate')
  expect(failed.waitForExit).toHaveBeenCalledOnce()
})


it('does not hide an abnormal trial process exit behind a candidate diagnostic', async () => {
  const response = readFileSync(new URL('./fixtures/trial-failure.json', import.meta.url), 'utf8')
  const stdin = new Writable({ write(_chunk, _encoding, callback) { callback() } })
  const { trial, waitForExit } = await setup(response, { exitCode: 7, signal: null }, stdin)
  await expect(trial()).rejects.toThrow('candidate rejection but exited 7')
  expect(waitForExit).toHaveBeenCalledOnce()
})
