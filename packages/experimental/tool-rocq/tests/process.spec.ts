/** Alternate subprocess outcomes must not publish a successful proof report. */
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
  graceMs: 2_000, maxEvents: 1_000_000, maxStdoutBytes: 16_000_000, maxStderrBytes: 64_000 }
const query = { file: '/Subject.v', line: 3, column: 5, changes: 'sentence' as const }

async function setup(text: string | undefined, outcome: SubprocessOutcome = { exitCode: 0, signal: null }) {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LocalSubprocess)
  const terminate = vi.fn()
  const waitForExit = vi.fn(async () => true)
  const handle: SubprocessHandle = { stdin: undefined, stdout: undefined, stderr: undefined, control: undefined,
    done: Promise.resolve(outcome), terminate, waitForExit,
    collected: text === undefined ? {} : { stdout: { readFrom: () => ({ text, nextOffset: text.length, lossy: false }) } },
  }
  vi.spyOn(ctx.subprocess, 'spawn').mockReturnValueOnce(handle)
  return { run: () => runQuery(ctx.subprocess, spec, query, new AbortController().signal), terminate, waitForExit }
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
