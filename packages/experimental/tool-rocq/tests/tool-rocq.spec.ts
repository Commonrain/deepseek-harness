/** Real Loader, tool pipeline and managed subprocess tests over an external prover fixture. */
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import LlmRuntime, { ToolCallId } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { SpillLocator, SpillStore, type SaveTextSpill, type SpillRef } from '@deepseek-ai/dsh-spill'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import * as ToolRocq from '../src/index.ts'

const script = fileURLToPath(new URL('./fixtures/response.mjs', import.meta.url))
const response = fileURLToPath(new URL('./fixtures/identity-sentence.json', import.meta.url))
const source = fileURLToPath(new URL('../native/ProofStateDiff/tests/fixtures/Identity.v', import.meta.url))
const owned: { ctx: Context; directory: string }[] = []

afterEach(async () => {
  for (const { ctx, directory } of owned.splice(0).reverse()) {
    try {
      await ctx.fiber.dispose()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
})

async function mount(overrides: Partial<ToolRocq.Config> = {}, fixture = response) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'dsh-rocq-')))
  const ctx = new Context()
  owned.push({ ctx, directory })
  await writeFile(join(directory, 'Subject.v'), await readFile(source))
  const argsFile = join(directory, 'argv.json')
  const readyFile = join(directory, 'ready')
  const config: ToolRocq.Config = { cacheEnabled: false, binary: process.execPath, cwd: directory,
    binaryArgs: [script, '--fixture-response', fixture, '--record-args', argsFile, '--fixture-ready', readyFile], ...overrides }
  const modules = new Map<string, unknown>([
    ['sessions', SessionStore], ['session-projections', SessionProjectionRegistry], ['system-prompt', SystemPrompt],
    ['llm', LlmRuntime], ['tools', ToolRuntime], ['native-executor', NativeToolExecutor], ['fs', LocalFileSystem], ['subprocess', LocalSubprocess],
    ['working-directory', WorkingDirectory], ['agents', AgentRegistry], ['agent-loop', AgentLoop], ['rocq', ToolRocq],
  ])
  const yaml = [...modules.keys()].map(name => `- name: cordis:${name}\n${name === 'rocq' ? `  config: ${JSON.stringify(config)}\n` : name === 'agent-loop' ? '  config: {agents: []}\n' : ''}`).join('')
  const path = join(directory, 'cordis.yml')
  await writeFile(path, yaml)
  ctx.baseUrl = pathToFileURL(directory).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  for (const [name, plugin] of modules) ctx.loader.builtins[name] = plugin
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(path).href } })
  await ctx.loader.await()
  const agent = await ctx.agentLoop.create(SessionId('rocq-loader'), {}, { cwd: directory })
  const call = (args: unknown = { file: 'Subject.v', line: 3, column: 5 }, signal = new AbortController().signal) =>
    executeToolFixture(ctx, { name: 'rocq_inspect', callId: ToolCallId('rocq-call'), arguments: args, signal, agent })
  const trial = (args: unknown = { file: 'Subject.v', line: 3, column: 5, code: 'intros P HP. exact HP.' },
    signal = new AbortController().signal) => executeToolFixture(ctx, { name: 'rocq_try', callId: ToolCallId('trial-call'), arguments: args, signal, agent })
  const apply = (args: unknown, signal = new AbortController().signal) =>
    executeToolFixture(ctx, { name: 'rocq_apply', callId: ToolCallId('apply-call'), arguments: args, signal, agent })
  return { ctx, agent, directory, argsFile, readyFile, call, trial, apply }
}

describe('Bash compilation feedback', () => {
  it.each(['unchanged', 'edited', 'failed', 'stale artifact', 'truncated', 'partial', 'compound'] as const)(
    'records progress from the native timing trace only for a verified full compile (%s)', async (kind) => {
      const { ctx, directory, agent } = await mount({ proofProgress: true })
      const path = join(directory, 'Subject.v')
      const source = 'Lemma checked : True.\nProof. exact I. Qed.\nLemma pending : True.\nProof. Fail Qed. Abort.\n'
      await writeFile(path, source)
      const artifact = join(directory, 'Subject.vo')
      if (kind === 'stale artifact') await writeFile(artifact, 'previous compilation')
      const timing = [...source.matchAll(/[^.\n]+\./gu)].map(({ 0: statement, index }) =>
        `Chars ${index} - ${index + statement.length} [${statement.trim().replace(/ /gu, '~')}] 0. secs (0.u,0.s)`)
      const stdout = timing.join('\n')
      ctx.effect(() => ctx.tools.register({ name: 'bash', description: 'Run the compiler fixture.',
        parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
        output: { schema: { type: 'object', additionalProperties: true }, render: () => [{ type: 'text', text: stdout }] },
        async execute() {
          if (kind !== 'stale artifact') await writeFile(artifact, 'compiled')
          if (kind === 'edited') await writeFile(path, source + '\n(* changed during build *)\n')
          return { kind: 'foreground', cwd: directory, exitCode: kind === 'failed' ? 1 : 0, timedOut: false, aborted: false,
            signal: null, stdout: { text: stdout, truncated: kind === 'truncated' }, stderr: { text: '', truncated: false } }
        },
      }))
      const command = kind === 'partial' ? 'coqc -time -vos Subject.v'
        : kind === 'compound' ? 'coqc -time Subject.v || true' : 'coqc -q -time Subject.v'
      const result = await executeToolFixture(ctx, { name: 'bash', callId: ToolCallId('native-progress'), arguments: { command },
        signal: new AbortController().signal, agent })
      const progress = result.content.find(block => block.type === 'text' && block.text.startsWith('Saved proof progress:'))
      if (kind === 'unchanged') {
        expect(progress?.type === 'text' && progress.text).toContain('close of checked (line 1)')
        expect(progress?.type === 'text' && progress.text).not.toContain('pending')
      } else {
        expect(progress).toBeUndefined()
      }
    },
  )

  it.each([true, false])('only hides warning text after preserving the original result (storage available: %s)', async (available) => {
    const { ctx, directory, agent } = await mount({ compileFeedback: true })
    const warning = 'File "./Subject.v", line 1, characters 0-10:\nWarning: Deprecated import. [deprecated]'
    const original = `[stderr]\n${warning}`
    const value = { kind: 'foreground', cwd: directory, exitCode: 0, timedOut: false, aborted: false, signal: null,
      stdout: { text: '', truncated: false }, stderr: { text: warning, truncated: false } }
    const save = vi.fn((input: SaveTextSpill): Promise<SpillRef> => available
      ? Promise.resolve({ locator: SpillLocator('/logs/rocq-build.txt'), bytes: Buffer.byteLength(input.content), retrievalHint: 'Use read.' })
      : Promise.reject(new Error('Storage unavailable.')))
    await ctx.plugin(class extends SpillStore {
      saveText = save
    })
    ctx.effect(() => ctx.tools.register({ name: 'bash', description: 'Return captured compiler output.',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
      output: { schema: { type: 'object', additionalProperties: true }, render: () => [{ type: 'text', text: original }] },
      execute: () => Promise.resolve(value),
    }))
    const callId = ToolCallId('compiler-call')
    const result = await executeToolFixture(ctx, { name: 'bash', callId, arguments: { command: 'prepare\n./check' },
      signal: new AbortController().signal, agent })
    expect(result.value).toEqual(value)
    expect(save).toHaveBeenCalledExactlyOnceWith({ owner: { sessionId: agent.session.id }, content: original, suggestedName: 'rocq-build.txt',
      source: { kind: 'tool', toolName: 'bash', callId, label: 'original compiler output' } })
    expect(result.content).toEqual([{ type: 'text', text: available
      ? 'OK\n\nCompiler output summarized. Original log: /logs/rocq-build.txt. Use read.' : original }])
  })
})

function trialReference(value: unknown): string {
  const reference = typeof value === 'string' ? value.match(/Result: ([a-f0-9]{64})/)?.[1] : undefined
  if (reference === undefined) throw new Error(`Expected a retained trial reference, received ${String(value)}`)
  return reference
}

describe('rocq_inspect through real Loader composition', () => {
  it('registers a model tool and returns compact text as both canonical value and model content', async () => {
    const { ctx, directory, call, argsFile } = await mount()
    expect('default' in ToolRocq).toBe(false)
    expect(ctx.tools.schemas().some(tool => tool.name === 'rocq_inspect')).toBe(true)
    const result = await call()
    expect(result.isError).toBe(false)
    expect(typeof result.value).toBe('string')
    expect(result.content).toEqual([{ type: 'text', text: result.value }])
    expect(result.value).toContain('Executed: intros P HP.')
    expect(result.value).toContain('+ Hypothesis HP : P')
    expect(result.value).not.toMatch(/schemaVersion|sourceVersion|toolchain|"id"/)
    const argv: unknown = JSON.parse(await readFile(argsFile, 'utf8'))
    expect(argv).toEqual(expect.arrayContaining(['--file', join(directory, 'Subject.v'), '--line', '3', '--column', '5', '--changes', 'sentence']))
    expect(ctx.tools.get('rocq_inspect')?.presentCall?.({ file: 'Subject.v', line: 3, column: 5 })).toMatchObject({ card: 'generic', kind: 'read', locations: [{ path: 'Subject.v', line: 3 }] })
  })

  it('does not route inspection through a denied trial using extra arguments', async () => {
    const { ctx, call, trial, argsFile } = await mount()
    ctx.tools.guard(exec => exec.name === 'rocq_try' ? 'Trials are disabled' : undefined)
    expect((await trial()).isError).toBe(true)
    const result = await call({ file: 'Subject.v', line: 3, column: 5, code: 'intros P HP. exact HP.' })
    expect(result.isError).toBe(false)
    expect(result.value).toContain('Current state:')
    expect(result.value).not.toContain('Candidate trial')
    const argv: unknown = JSON.parse(await readFile(argsFile, 'utf8'))
    expect(argv).not.toContain('--try-stdin')
  })

  it('rejects invalid positions and absent source files before starting the native process', async () => {
    const { call, argsFile } = await mount()
    const result = await call({ file: 'Subject.v', line: 0, column: 5 })
    expect(result.isError).toBe(true)
    await expect(readFile(argsFile)).rejects.toMatchObject({ code: 'ENOENT' })
    const absent = await call({ file: 'Missing.v', line: 1, column: 1 })
    expect(absent.isError).toBe(true)
  })

  it('contains malformed and truncated native output instead of showing raw JSON', async () => {
    const garbage = await mount({ binaryArgs: [script, '--fixture-garbage'] })
    const invalid = await garbage.call()
    expect(invalid.isError).toBe(true)
    expect(invalid.error?.info).toEqual({ name: 'RocqProcessError', code: 'ROCQ_PROTOCOL' })
    expect(invalid.content[0]?.type === 'text' ? invalid.content[0].text : undefined).toContain('invalid JSON/result fields')
    const capped = await mount({ maxStdoutBytes: 20 })
    const truncated = await capped.call()
    expect(truncated.isError).toBe(true)
    expect(truncated.content[0]?.type === 'text' ? truncated.content[0].text : undefined).toContain('exceeded 20 bytes')
  })

  it('refuses a success response from a failed process', async () => {
    const { call } = await mount({ binaryArgs: [script, '--fixture-response', response, '--fixture-bad-exit'] })
    const result = await call()
    expect(result.isError).toBe(true)
    expect(result.content[0]?.type === 'text' ? result.content[0].text : undefined).toContain('reported success but exited 3')
  })

  it('marks a failed proof query as a tool failure with a persisted error code', async () => {
    const failure = fileURLToPath(new URL('./fixtures/failure-prefix.json', import.meta.url))
    const { call } = await mount({ binaryArgs: [script, '--fixture-response', failure, '--fixture-bad-exit'] })
    const result = await call({ file: 'Subject.v', line: 4, column: 4, changes: 'prefix' })
    expect(result.isError).toBe(true)
    expect(result.error?.info).toEqual({ name: 'RocqProcessError', code: 'ROCQ_EXECUTION_FAILED' })
    expect(result.content[0]?.type === 'text' ? result.content[0].text : undefined).toContain('Execution failed: exact 0.')
    expect(result.content[0]?.type === 'text' ? result.content[0].text : undefined).toContain('State at the requested position is unavailable')
  })

  it('terminates and joins an active native process when the plugin unloads', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-rocq-ready-'))
    try {
      const ready = join(directory, 'ready')
      const { ctx, call } = await mount({ binaryArgs: [script, '--fixture-hang', '--fixture-ready', ready] })
      const pending = call()
      let pid = 0
      await expect.poll(async () => {
        try { pid = Number(await readFile(ready, 'utf8')); return pid > 0 } catch (error: unknown) {
          if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false
          throw error
        }
      }).toBe(true)
      const entry = [...ctx.loader.entries()].find(entry => entry.options.name === 'cordis:rocq')
      if (!entry?.fiber) throw new Error('Rocq plugin entry is missing')
      await entry.fiber.dispose()
      expect((await pending).isError).toBe(true)
      expect(ctx.tools.schemas().some(tool => tool.name === 'rocq_inspect')).toBe(false)
      expect(ctx.tools.schemas().some(tool => tool.name === 'rocq_try')).toBe(false)
      expect(ctx.tools.schemas().some(tool => tool.name === 'rocq_apply')).toBe(false)
      expect(() => process.kill(pid, 0)).toThrow()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('enforces its own deadline even without a timeout-policy plugin', async () => {
    const { call } = await mount({ timeoutMs: 150, graceMs: 50, binaryArgs: [script, '--fixture-hang'] })
    const result = await call()
    expect(result.isError).toBe(true)
    expect(result.content[0]?.type === 'text' ? result.content[0].text : undefined).toContain('exceeded 150 ms')
  })

  it('fails activation for missing executables and invalid bounds', async () => {
    const missing = await mount({ binary: './MissingBinary' })
    expect(missing.ctx.tools.get('rocq_inspect')).toBeUndefined()
    const invalid = await mount({ maxEvents: 0 })
    expect(invalid.ctx.tools.get('rocq_inspect')).toBeUndefined()
  })

  it.each([
    { binary: ' ' }, { cwd: ' ' }, { opamCommand: ' ' }, { opamSwitch: ' ' },
    { timeoutMs: 2_147_483_648 }, { graceMs: 2_147_483_648 }, { cwd: source }, { projectRoot: source },
  ])('rejects unusable configuration before publishing the tool (%j)', async (config) => {
    const { ctx } = await mount(config)
    expect(ctx.tools.get('rocq_inspect')).toBeUndefined()
  })

  it('rejects agentless calls and empty file names', async () => {
    const { ctx, call } = await mount()
    const agentless = await executeToolFixture(ctx, { name: 'rocq_inspect', callId: ToolCallId('agentless'),
      arguments: { file: 'Subject.v', line: 1, column: 1 }, signal: new AbortController().signal })
    expect(agentless.isError).toBe(true)
    expect(agentless.error?.message).toContain('requires a calling agent')
    expect((await call({ file: ' ', line: 1, column: 1 })).isError).toBe(true)
  })

  it('wraps the exact native argv in the selected opam switch', async () => {
    const { ctx, call } = await mount({ opamSwitch: 'selected-switch', opamCommand: process.execPath })
    const spawn = ctx.subprocess.spawn.bind(ctx.subprocess)
    const wrapped = vi.spyOn(ctx.subprocess, 'spawn').mockImplementationOnce((spec) => {
      expect(spec.argv.slice(0, 5)).toEqual([process.execPath, 'exec', '--switch=selected-switch', '--', process.execPath])
      return spawn({ ...spec, argv: spec.argv.slice(4) })
    })
    try {
      expect((await call()).isError).toBe(false)
      expect(wrapped).toHaveBeenCalledOnce()
    } finally {
      wrapped.mockRestore()
    }
  })

  it('accepts an explicit project root and forwards Coq mappings without shell expansion', async () => {
    const project = await mkdtemp(join(tmpdir(), 'dsh-rocq-project-'))
    try {
      await mkdir(join(project, 'theories'))
      const { call, argsFile } = await mount({ projectRoot: project, coqArgs: ['-Q', 'theories with spaces', 'Example'] })
      expect((await call()).isError).toBe(false)
      const argv: unknown = JSON.parse(await readFile(argsFile, 'utf8'))
      expect(argv).toEqual(expect.arrayContaining(['--project-root', await realpath(project), '--', '-Q', 'theories with spaces', 'Example']))
    } finally {
      await rm(project, { recursive: true, force: true })
    }
  })
  it.runIf(process.env.ROCQ_NATIVE_BINARY)('queries a real native backend in all history modes', async () => {
    const { call } = await mount({ binary: process.env.ROCQ_NATIVE_BINARY!, binaryArgs: [],
      ...process.env.ROCQ_OPAM_SWITCH ? { cacheEnabled: true, opamSwitch: process.env.ROCQ_OPAM_SWITCH } : {} })
    for (const changes of ['none', 'sentence', 'prefix']) {
      const result = await call({ file: process.env.ROCQ_TEST_FILE ?? source,
        line: Number(process.env.ROCQ_TEST_LINE ?? 3), column: Number(process.env.ROCQ_TEST_COLUMN ?? 5), changes })
      expect(result.isError).toBe(false)
      expect(typeof result.value).toBe('string')
      expect(result.value).toContain('Proposition: ')
      expect(result.value).toContain('Current state:')
      expect(result.value).not.toMatch(/schemaVersion|toolchain|sourceVersion/)
      if (changes !== 'none') {
        expect(result.value).toContain('Initial state:')
        expect(result.value).toContain('Executed: ')
      }
    }
    const failureFile = fileURLToPath(new URL('../native/ProofStateDiff/tests/fixtures/Failure.v', import.meta.url))
    for (const changes of ['none', 'sentence', 'prefix']) {
      const failed = await call({ file: failureFile, line: 4, column: 4, changes })
      expect(failed.isError).toBe(true)
      expect(failed.error?.info).toEqual({ name: 'RocqProcessError', code: 'ROCQ_EXECUTION_FAILED' })
      const text = failed.content[0]?.type === 'text' ? failed.content[0].text : undefined
      expect(text).toContain('Last valid state before error:\n⊢ True')
      expect(text).toContain('State at the requested position is unavailable')
    }
  })

})


describe('rocq_try through real Loader composition', () => {
  it.runIf(process.env.ROCQ_NATIVE_BINARY)('records a proof close only after the rechecked candidate is saved', async () => {
    const { trial, apply, directory } = await mount({ binary: process.env.ROCQ_NATIVE_BINARY!, binaryArgs: [], proofProgress: true,
      ...process.env.ROCQ_OPAM_SWITCH ? { cacheEnabled: true, opamSwitch: process.env.ROCQ_OPAM_SWITCH } : {} })
    const path = join(directory, 'Subject.v')
    const before = await readFile(path, 'utf8')
    const target = { file: 'Subject.v', line: 3, column: 5 }
    const partial = await trial({ ...target, code: 'intros P HP.' })
    const aborted = await trial({ ...target, code: 'Abort.' })
    const proved = await trial({ ...target, code: 'intros P HP. assumption.\nQed.' })
    for (const report of [partial, aborted, proved]) {
      expect(report.isError).toBe(false)
      expect(report.value).not.toContain('Saved proof progress')
    }
    const end = { line: 5, column: 5 }
    const abortedSave = await apply({ candidate: trialReference(aborted.value), end })
    expect(abortedSave.isError).toBe(false)
    expect(abortedSave.value).not.toContain('Saved proof progress')
    await writeFile(path, before)
    const saved = await apply({ candidate: trialReference(proved.value), end })
    expect(saved.isError).toBe(false)
    expect(saved.value).toMatch(/Saved proof progress: Rocq accepted the close of identity .*source version md5:[a-f0-9]{32}/u)
    expect(await readFile(path, 'utf8')).toBe(before.replace('intros P HP.\n  exact HP.', 'intros P HP. assumption.'))
  })

  it('rejects invalid batches before starting Rocq', async () => {
    const { trial, argsFile } = await mount({ maxAlternatives: 2, maxStdoutBytes: 4096 })
    const source = { file: 'Subject.v', line: 3, column: 5 }
    for (const args of [
      { ...source, alternatives: ['idtac.'] },
      { ...source, alternatives: ['idtac.', ' ', 'idtac.'] },
      { ...source, alternatives: ['idtac.', ' '] },
      { ...source, code: 'idtac.', alternatives: ['idtac.', 'auto.'] },
      { ...source, code: 'idtac.', stop: 'accepted' },
      { result: 'previous', alternatives: ['idtac.', 'auto.'] },
      { base: 'previous', append: 'idtac.', alternatives: ['idtac.', 'auto.'] },
    ]) {
      expect((await trial(args)).error?.info).toMatchObject({ code: 'ROCQ_CANDIDATE_EDIT' })
    }
    expect((await trial({ ...source, alternatives: ['idtac.', 'é'.repeat(2048)] })).error?.info)
      .toMatchObject({ code: 'ROCQ_INPUT_LIMIT' })
    await expect(readFile(argsFile)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.runIf(process.env.ROCQ_NATIVE_BINARY).each([false, true])('isolates alternatives and applies only the matching candidate (cache: %s)', async (cacheEnabled) => {
    const { trial, apply, directory } = await mount({ binary: process.env.ROCQ_NATIVE_BINARY!, binaryArgs: [], cacheEnabled,
      maxReportChars: 512, resultMaxEntries: 1, ...process.env.ROCQ_OPAM_SWITCH ? { opamSwitch: process.env.ROCQ_OPAM_SWITCH } : {} })
    const path = join(directory, 'Subject.v')
    const before = await readFile(path, 'utf8')
    const source = { file: 'Subject.v', line: 3, column: 5 }
    const noMatch = await trial({ ...source, alternatives: ['Abort.', 'intros P HP. shelve.'] })
    expect(noMatch.isError, JSON.stringify(noMatch.content)).toBe(false)
    expect(noMatch.value).toContain('No match (2 tried, 0 rejected). Last alternative:')
    const result = await trial({ ...source, alternatives: ['intros P HP. exact 0.', 'intros P HP.',
      'intros P HP. assumption.', 'intros P HP. exact HP.'] })
    expect(result.isError).toBe(false)
    expect(result.value).toContain('Alternative 3 matched (3/4 tried, 1 rejected).')
    if (typeof result.value !== 'string') throw new Error('Expected a text trial report.')
    expect(Array.from(result.value).length).toBeLessThanOrEqual(512)
    const reference = trialReference(result.value)
    expect((await trial({ result: reference })).value).toContain('Frozen trial result; candidate was not re-executed.')
    expect(await readFile(path, 'utf8')).toBe(before)
    expect((await apply({ candidate: reference, end: { line: 4, column: 12 } })).isError).toBe(false)
    expect(await readFile(path, 'utf8')).toBe(before.replace('intros P HP.\n  exact HP.', 'intros P HP. assumption.'))
    const qed = await trial({ ...source, stop: 'accepted', alternatives: ['intros P HP. exact HP. Qed.', 'Abort.'] })
    expect(qed.value).toContain('Alternative 1 matched (1/2 tried, 0 rejected).')
  })

  it('sends a candidate through stdin and shows state changes without source edits', async () => {
    const fixture = fileURLToPath(new URL('./fixtures/trial-success.json', import.meta.url))
    const { ctx, trial, directory, argsFile } = await mount({}, fixture)
    const before = await readFile(join(directory, 'Subject.v'), 'utf8')
    expect(ctx.tools.schemas().some(tool => tool.name === 'rocq_try')).toBe(true)
    const result = await trial()
    expect(result.isError).toBe(false)
    expect(result.value).not.toContain('Initial state:')
    expect(result.value).not.toContain('Executed: intros P HP.')
    expect(result.value).toContain('Candidate accepted; executed 2 sentence(s).')
    expect(result.value).toContain('0.030 s')
    expect(result.value).toContain('Save the accepted candidate with rocq_apply and compile.')
    expect(await readFile(join(directory, 'Subject.v'), 'utf8')).toBe(before)
    const argv: unknown = JSON.parse(await readFile(argsFile, 'utf8'))
    expect(argv).toContain('--try-stdin')
    expect(argv).not.toContain('intros P HP. exact HP.')
    expect(await readFile(argsFile + '.stdin', 'utf8')).toBe('intros P HP. exact HP.')
    expect(ctx.tools.get('rocq_try')?.presentCall?.({ file: 'Subject.v', line: 3, column: 5, code: 'idtac.' }))
      .toMatchObject({ card: 'generic', kind: 'execute', rawInput: 'idtac.' })
  })

  it('offers bounded sentence intervals and final context', async () => {
    const fixture = fileURLToPath(new URL('./fixtures/trial-failure.json', import.meta.url))
    const { trial } = await mount({ binaryArgs: [script, '--fixture-response', fixture, '--fixture-bad-exit'] })
    const args = { file: 'Subject.v', line: 3, column: 5, code: 'intros P HP. exact 0.' }
    const state = await trial(args)
    expect(state.isError).toBe(false)
    expect(state.value).toContain('[2] HP : P')
    const trace = await trial({ ...args, steps: { start: 1, end: 1 } })
    expect(trace.isError).toBe(false)
    expect(trace.value).toContain('[1] intros P HP.')
    expect(trace.value).not.toContain('Context:')
    const context = await trial({ ...args, goal: 1, hypotheses: { start: 2, end: 2 } })
    expect(context.isError).toBe(false)
    expect(context.value).toContain('[2] HP : P')
    expect(context.value).not.toContain('[1] P : Prop')
  })

  it.each([
    { steps: { start: 0, end: 1 } }, { steps: { start: 2, end: 1 } }, { steps: { start: 1, end: 6 } },
    { steps: { start: 1.5, end: 2 } }, { steps: { start: 1, end: 2.5 } },
    { steps: { start: 1 } }, { steps: { start: 1, end: 1, extra: true } }, { hypotheses: { start: 0, end: 1 } }, { goal: 0 },
    { steps: { start: 1, end: 1 }, goal: 1 }, { steps: { start: 1, end: 1 }, hypotheses: { start: 1, end: 2 } },
  ])('rejects invalid feedback selections before launching the prover (%j)', async (selection) => {
    const { trial, argsFile } = await mount()
    const result = await trial({ file: 'Subject.v', line: 3, column: 5, code: 'idtac.', ...selection })
    expect(result.isError).toBe(true)
    await expect(readFile(argsFile)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('enforces the same report limit for final states and selected traces', async () => {
    const fixture = fileURLToPath(new URL('./fixtures/trial-failure.json', import.meta.url))
    const { trial } = await mount({ maxReportChars: 512, maxTraceSteps: 1,
      binaryArgs: [script, '--fixture-response', fixture, '--fixture-bad-exit'] })
    for (const selection of [{}, { steps: { start: 1, end: 1 } }]) {
      const result = await trial({ file: 'Subject.v', line: 3, column: 5, code: 'intros P HP. exact 0.', ...selection })
      expect(result.isError).toBe(false)
      if (typeof result.value !== 'string') throw new Error('Expected text report')
      expect(Array.from(result.value).length).toBeLessThanOrEqual(512)
      expect(result.value).toContain('[Report truncated;')
    }
    expect((await trial({ file: 'Subject.v', line: 3, column: 5, code: 'idtac.', steps: { start: 1, end: 2 } })).isError).toBe(true)
  })

  it('rejects summary budgets too small to retain status and retrieval instructions', async () => {
    const { ctx } = await mount({ maxReportChars: 511 })
    expect(ctx.tools.get('rocq_try')).toBeUndefined()
  })

  it('returns rejected candidates as useful feedback rather than infrastructure failures', async () => {
    const fixture = fileURLToPath(new URL('./fixtures/trial-failure.json', import.meta.url))
    const { trial } = await mount({ binaryArgs: [script, '--fixture-response', fixture, '--fixture-bad-exit'] })
    const result = await trial()
    expect(result.isError).toBe(false)
    expect(result.value).toContain('Candidate failed at line 1, column 14.')
    expect(result.value).toContain('Last valid state before error:')
    expect(result.value).toContain('⊢ P')
  })

  it('reports prefix errors, invalid code and unsupported backends as failures', async () => {
    const fixture = fileURLToPath(new URL('./fixtures/trial-prefix-failure.json', import.meta.url))
    const { trial } = await mount({ binaryArgs: [script, '--fixture-response', fixture, '--fixture-bad-exit'] })
    const prefix = await trial()
    expect(prefix.isError).toBe(true)
    expect(prefix.content[0]?.type === 'text' ? prefix.content[0].text : undefined).toContain('candidate was not executed')
    expect((await trial({ file: 'Subject.v', line: 3, column: 5, code: ' ' })).isError).toBe(true)
    const old = await mount()
    expect((await old.trial()).error?.info).toMatchObject({ code: 'ROCQ_PROTOCOL' })
  })

  it('bounds candidate execution with its own deadline', async () => {
    const { trial } = await mount({ timeoutMs: 150, graceMs: 50, binaryArgs: [script, '--fixture-hang'] })
    const result = await trial()
    expect(result.isError).toBe(true)
    expect(result.content[0]?.type === 'text' ? result.content[0].text : undefined).toContain('rocq_try exceeded 150 ms')
  })

  it.runIf(process.env.ROCQ_NATIVE_BINARY).each([false, true])('reports the last confirmed proof state on native timeout (cache: %s)', async (cacheEnabled) => {
    const { trial, directory } = await mount({ binary: process.env.ROCQ_NATIVE_BINARY!, binaryArgs: [], cacheEnabled,
      timeoutMs: 1500, graceMs: 250, ...process.env.ROCQ_OPAM_SWITCH ? { opamSwitch: process.env.ROCQ_OPAM_SWITCH } : {} })
    const path = join(directory, 'Subject.v')
    const before = await readFile(path, 'utf8')
    const result = await trial({ file: 'Subject.v', line: 3, column: 5, code: 'intros P HP.\ndo 100000000 idtac.' })
    expect(result.error?.info).toMatchObject({ code: 'ROCQ_TIMEOUT' })
    const text = result.content.find(part => part.type === 'text')?.text
    expect(text).toContain('Last sentence observed in progress: candidate line 2, column 1 (do 100000000 idtac.)')
    expect(text).toContain('Last completed sentence: candidate line 1, column 1 (intros P HP.)')
    expect(text).toContain('Last confirmed proof state:\nP : Prop\nHP : P\n⊢ P')
    expect(await readFile(path, 'utf8')).toBe(before)
  })

  it.runIf(process.env.ROCQ_NATIVE_BINARY)('uses the real prover for independent successful and rejected candidates', async () => {
    const { trial, directory } = await mount({ binary: process.env.ROCQ_NATIVE_BINARY!, binaryArgs: [],
      ...process.env.ROCQ_OPAM_SWITCH ? { cacheEnabled: true, opamSwitch: process.env.ROCQ_OPAM_SWITCH } : {} })
    const before = await readFile(join(directory, 'Subject.v'), 'utf8')
    const failed = await trial({ file: 'Subject.v', line: 3, column: 5, code: 'intros P HP.\nexact 0.' })
    expect(failed.isError).toBe(false)
    expect(failed.value).toContain('Candidate failed at line 2, column 1.')
    expect(failed.value).toContain('[2] HP : P')
    const trace = await trial({ file: 'Subject.v', line: 3, column: 5, code: 'intros P HP. exact HP.', steps: { start: 1, end: 1 } })
    expect(trace.isError).toBe(false)
    expect(trace.value).toContain('[1] intros P HP.')
    expect(trace.value).not.toContain('Context:')
    const success = await trial()
    expect(success.isError).toBe(false)
    expect(success.value).toContain('no remaining goals')
    expect(await readFile(join(directory, 'Subject.v'), 'utf8')).toBe(before)
  })
})

it.runIf(process.env.ROCQ_NATIVE_BINARY)('looks up a declaration through the real Loader and expands only an explicit source view', async () => {
  const { ctx, agent, directory } = await mount({ binary: process.env.ROCQ_NATIVE_BINARY!, binaryArgs: [],
    ...process.env.ROCQ_OPAM_SWITCH ? { opamSwitch: process.env.ROCQ_OPAM_SWITCH } : {} })
  const path = join(directory, 'Subject.v')
  const source = 'Lemma identity : True.\nProof.\n  exact I.\nQed.\nCheck identity.\n'
  await writeFile(path, source)
  const lookup = (names: string[], view?: 'proof') => executeToolFixture(ctx, {
    name: 'rocq_lookup', callId: ToolCallId('lookup-call'), arguments: { file: 'Subject.v', line: 5, column: 1, names, ...view ? { view } : {} },
    signal: new AbortController().signal, agent,
  })
  const declaration = await lookup(['identity', 'not_a_declaration'])
  expect(declaration.error).toBeUndefined()
  expect(declaration.value).toMatch(/^Use: identity\nDeclaration: Subject\.identity\n/)
  expect(declaration.value).not.toContain('exact I.')
  const expanded = await lookup(['Subject.identity'], 'proof')
  expect(expanded.error).toBeUndefined()
  expect(expanded.value).toContain('exact I.')
  const rejected = await lookup(['identity'], 'proof')
  expect(rejected.error?.info).toMatchObject({ code: 'ROCQ_INVALID_LOOKUP' })
  expect(await readFile(path, 'utf8')).toBe(source)
})

it('enables prefix reuse through the real Loader and tool pipeline', async () => {
  const cacheScript = fileURLToPath(new URL('./fixtures/cache.mjs', import.meta.url))
  const { trial } = await mount({ cacheEnabled: true, binaryArgs: [cacheScript] })
  expect((await trial()).value).toContain('Prefix cache: miss.')
  expect((await trial()).value).toContain('Prefix cache: hit.')
})

it('passes only the reconstructed candidate to the prover and writes it in a separate tool call', async () => {
  const fixture = fileURLToPath(new URL('./fixtures/trial-success.json', import.meta.url))
  const cacheScript = fileURLToPath(new URL('./fixtures/cache.mjs', import.meta.url))
  const logDirectory = await mkdtemp(join(tmpdir(), 'dsh-rocq-delta-'))
  try {
    const log = join(logDirectory, 'worker.jsonl')
    const { trial, apply, directory, ctx } = await mount({ cacheEnabled: true, binaryArgs: [cacheScript, '--fixture-response', fixture, '--fixture-log', log] })
    const baseCode = '(* Preserve this comment. *)\nintros P HP.'
    const path = join(directory, 'Subject.v')
    const before = await readFile(path, 'utf8')
    const base = trialReference((await trial({ file: 'Subject.v', line: 3, column: 5, code: baseCode })).value)
    const appended = trialReference((await trial({ base, append: 'exact HP.' })).value)
    const revised = trialReference((await trial({ base: appended, replace: { old_string: 'exact HP.', new_string: 'assumption.' } })).value)
    expect(await readFile(path, 'utf8')).toBe(before)
    const other = await ctx.agentLoop.create(SessionId('other-candidate-owner'), {}, { cwd: directory })
    for (const name of ['rocq_try', 'rocq_apply']) {
      const denied = await executeToolFixture(ctx, { name, callId: ToolCallId('foreign-candidate'),
        arguments: name === 'rocq_try' ? { base: revised, append: 'Qed.' } : { candidate: revised },
        signal: new AbortController().signal, agent: other })
      expect(denied.error?.info).toMatchObject({ code: 'ROCQ_RESULT_UNAVAILABLE' })
    }
    const ambiguous = await trial({ base, replace: { old_string: 'P', new_string: 'Q' } })
    expect(ambiguous.error?.info).toMatchObject({ code: 'ROCQ_CANDIDATE_EDIT' })
    expect((await apply({ candidate: revised, end: { line: 3, column: 4 } })).error?.info).toMatchObject({ code: 'ROCQ_APPLY_RANGE' })
    expect((await apply({ candidate: revised, end: { line: 4, column: 12 } })).isError).toBe(false)
    const finalCode = `${baseCode}\nassumption.`
    expect(await readFile(path, 'utf8')).toBe(before.replace('intros P HP.\n  exact HP.', finalCode))
    const queries = (await readFile(log, 'utf8')).trim().split('\n').flatMap((line) => {
      const event: unknown = JSON.parse(line)
      if (event && typeof event === 'object' && 'event' in event && event.event === 'query' && 'code' in event) return [event.code]
      return []
    })
    expect(queries).toEqual([baseCode, `${baseCode}\nexact HP.`, finalCode, finalCode])
    expect((await apply({ candidate: revised })).error?.info).toMatchObject({ code: 'ROCQ_SOURCE_CHANGED' })
  } finally {
    await rm(logDirectory, { recursive: true, force: true })
  }
})

it('preserves a concurrent source edit made after the apply preflight', async () => {
  const cacheScript = fileURLToPath(new URL('./fixtures/cache.mjs', import.meta.url))
  const { ctx, trial, apply, directory } = await mount({ cacheEnabled: true, binaryArgs: [cacheScript] })
  const candidate = trialReference((await trial()).value)
  const path = join(directory, 'Subject.v')
  const concurrent = (await readFile(path, 'utf8')) + '\n(* Concurrent edit. *)\n'
  const writeText = ctx.fs.writeText.bind(ctx.fs)
  const writer = vi.spyOn(ctx.fs, 'writeText').mockImplementationOnce(async (...args) => {
    await writeFile(path, concurrent)
    return writeText(...args)
  })
  try {
    const rejected = await apply({ candidate })
    expect(rejected.error?.info).toMatchObject({ code: 'FS_STALE_VERSION' })
    expect(await readFile(path, 'utf8')).toBe(concurrent)
  } finally {
    writer.mockRestore()
  }
})

it.runIf(process.env.ROCQ_NATIVE_BINARY).each([false, true])('checks revised source versions using the real prover (cache=%s)', async (cacheEnabled) => {
  const { trial, apply, call, directory } = await mount({ binary: process.env.ROCQ_NATIVE_BINARY!, binaryArgs: [], cacheEnabled,
    ...process.env.ROCQ_OPAM_SWITCH ? { opamSwitch: process.env.ROCQ_OPAM_SWITCH } : {} })
  const file = join(directory, 'Subject.v')
  const before = await readFile(file, 'utf8')
  const base = trialReference((await trial({ file: 'Subject.v', line: 3, column: 5, code: 'intros P HP.' })).value)
  const appended = trialReference((await trial({ base, append: 'exact HP.' })).value)
  const replaced = trialReference((await trial({ base: appended, replace: { old_string: 'exact HP.', new_string: 'assumption.' } })).value)
  const cancelled = await apply({ candidate: replaced }, AbortSignal.abort())
  expect(cancelled.isError).toBe(true)
  expect(await readFile(file, 'utf8')).toBe(before)
  expect((await apply({ candidate: replaced, end: { line: 4, column: 12 } })).isError).toBe(false)
  const after = await readFile(file, 'utf8')
  const laterProof = after.split('\n').findIndex(line => line.includes('intros [HP HQ]')) + 1
  expect((await call({ file: 'Subject.v', line: laterProof, column: 3 })).isError).toBe(false)
  expect((await trial({ base: replaced, append: 'Qed.' })).error?.info).toMatchObject({ code: 'ROCQ_SOURCE_CHANGED' })
  expect((await trial({ result: replaced })).value).toContain('not re-executed')
})

it.runIf(process.env.ROCQ_NATIVE_BINARY).each([false, true])('writes past-column and past-line trials at their tested insertion points (cache=%s)', async (cacheEnabled) => {
  const { trial, apply, directory } = await mount({ binary: process.env.ROCQ_NATIVE_BINARY!, binaryArgs: [], cacheEnabled,
    ...process.env.ROCQ_OPAM_SWITCH ? { opamSwitch: process.env.ROCQ_OPAM_SWITCH } : {} })
  const path = join(directory, 'Subject.v')
  const before = 'Goal True. Proof. (* α *)\r\nQed.\r\n'
  await writeFile(path, before)
  const inline = await trial({ file: 'Subject.v', line: 1, column: 999, code: 'exact I.' })
  expect(inline.value).toContain('no remaining goals')
  expect(await readFile(path, 'utf8')).toBe(before)
  expect((await apply({ candidate: trialReference(inline.value) })).isError).toBe(false)
  const after = 'Goal True. Proof. (* α *) exact I.\r\nQed.\r\n'
  expect(await readFile(path, 'utf8')).toBe(after)
  const tail = await trial({ file: 'Subject.v', line: 999, column: 999, code: 'Check True.' })
  expect((await apply({ candidate: trialReference(tail.value) })).isError).toBe(false)
  expect(await readFile(path, 'utf8')).toBe(after + 'Check True.\r\n')
})

it('reports prefix cleanup failure through the owning plugin lifecycle', async () => {
  const cacheScript = fileURLToPath(new URL('./fixtures/cache.mjs', import.meta.url))
  const { ctx, trial } = await mount({ cacheEnabled: true, binaryArgs: [cacheScript] })
  const spawn = vi.spyOn(ctx.subprocess, 'spawn')
  expect((await trial()).isError).toBe(false)
  const handle = spawn.mock.results[0]?.value as import('@deepseek-ai/dsh-subprocess').SubprocessHandle
  const originalWait = handle.waitForExit.bind(handle)
  vi.spyOn(handle, 'waitForExit').mockImplementation(async () => {
    await originalWait()
    throw new Error('provider cleanup failed')
  })
  const entry = [...ctx.loader.entries()].find(entry => entry.options.name === 'cordis:rocq')
  if (!entry?.fiber) throw new Error('Rocq plugin entry is missing')
  const errors = vi.spyOn(entry.fiber.ctx.logger, 'error').mockImplementation(() => {})
  await entry.fiber.dispose()
  expect(errors.mock.calls.flat().some(error => error instanceof Error && error.message.includes('Prefix process cleanup failed'))).toBe(true)
})


it.each([false, true])('reads retained rejected trials without re-executing code or accessing current files (prefix cache=%s)', async (cacheEnabled) => {
  const fixture = fileURLToPath(new URL('./fixtures/trial-failure.json', import.meta.url))
  const cacheScript = fileURLToPath(new URL('./fixtures/cache.mjs', import.meta.url))
  const { ctx, trial, directory } = await mount({ cacheEnabled,
    ...cacheEnabled ? { binaryArgs: [cacheScript, '--fixture-response', fixture] } : { binaryArgs: [script, '--fixture-response', fixture, '--fixture-bad-exit'] } })
  const spawn = vi.spyOn(ctx.subprocess, 'spawn')
  try {
    const result = await trial()
    expect(result.isError).toBe(false)
    if (typeof result.value !== 'string') throw new Error('Expected trial report')
    const reference = result.value.match(/Result: ([a-f0-9]{64})/)?.[1]
    expect(reference).toBeDefined()
    const count = spawn.mock.calls.length
    await rm(join(directory, 'Subject.v'))
    const page = await trial({ result: reference, hypotheses: { start: 1, end: 1 } })
    expect(page.isError).toBe(false)
    expect(page.value).toContain('not re-executed')
    expect(page.value).toContain('Source may have changed')
    expect(page.value).toContain('Conclusion omitted')
    const trace = await trial({ result: reference, steps: { start: 1, end: 1 } })
    expect(trace.isError).toBe(false)
    expect(trace.value).toContain('Candidate steps 1-1:')
    expect(spawn.mock.calls.length).toBe(count)
    const another = await ctx.agentLoop.create(SessionId('other-agent'), {}, { cwd: directory })
    const denied = await executeToolFixture(ctx, { name: 'rocq_try', callId: ToolCallId('other-result'),
      arguments: { result: reference }, signal: new AbortController().signal, agent: another })
    expect(denied.isError).toBe(true)
    expect(denied.error?.info).toMatchObject({ code: 'ROCQ_RESULT_UNAVAILABLE' })
    expect(ctx.tools.get('rocq_try')?.presentCall?.({ result: reference })).toMatchObject({ kind: 'read', locations: [] })
  } finally { spawn.mockRestore() }
})

it('rejects ambiguous trial/read modes and conflicting view selectors before execution', async () => {
  const { ctx, trial } = await mount()
  const spawn = vi.spyOn(ctx.subprocess, 'spawn')
  try {
    for (const args of [{}, { result: 'missing', code: 'idtac.' }, { result: 'missing', goals: { start: 1, end: 2 }, goal: 1 },
      { result: 'missing', steps: { start: 1, end: 2 }, goals: { start: 1, end: 2 } }, { result: 'missing' }]) {
      expect((await trial(args)).isError).toBe(true)
    }
    expect(spawn).not.toHaveBeenCalled()
  } finally { spawn.mockRestore() }
})


it('supports goal intervals on retained views and reports agentless reads', async () => {
  const fixture = fileURLToPath(new URL('./fixtures/trial-failure.json', import.meta.url))
  const { ctx, trial } = await mount({ binaryArgs: [script, '--fixture-response', fixture, '--fixture-bad-exit'] })
  const first = await trial()
  if (typeof first.value !== 'string') throw new Error('Expected trial report')
  const result = first.value.match(/Result: ([a-f0-9]{64})/)![1]!
  expect((await trial({ result, goals: { start: 1, end: 1 } })).value).toContain('Goal 1/1')
  const missingAgent = await executeToolFixture(ctx, { name: 'rocq_try', callId: ToolCallId('agentless-read'),
    arguments: { result }, signal: new AbortController().signal })
  expect(missingAgent.isError).toBe(true)
  expect(missingAgent.error?.message).toContain('requires a calling agent')
  expect(ctx.tools.get('rocq_try')?.presentCall?.({ file: 'Subject.v' })).toMatchObject({ locations: [{ path: 'Subject.v' }] })
})
