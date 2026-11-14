/** Real Loader, independent preset, managed child, filesystem, and OpenAI transport tests. */
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include, { entryListSchema } from '@deepseek-ai/cordis-plugin-include'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import Presets from '@deepseek-ai/dsh-agent-preset-registry'
import Preset from '@deepseek-ai/dsh-agent-preset'
import FsLocal from '@deepseek-ai/dsh-fs-local'
import LlmRuntime, { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import Subagents from '@deepseek-ai/dsh-subagent'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import Subprocess from '@deepseek-ai/dsh-subprocess-local'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as Native from '@deepseek-ai/dsh-tool-executor-native'
import * as FsTools from '@deepseek-ai/dsh-tool-fs'
import * as SearchTools from '@deepseek-ai/dsh-tool-fs-search'
import * as Persona from '@deepseek-ai/dsh-persona'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as YAML from 'js-yaml'
import { describe, expect, it, vi } from 'vitest'
import type { TestContext } from 'vitest'
import { z } from 'zod'
import { reportSchema } from '../src/report.ts'
import { defineTool } from '@deepseek-ai/dsh-tools'
import * as ProofSearch from '../src/index.ts'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { startOpenAiServer } from './fixtures/openai-server.ts'
import * as ReadOnly from '../src/read-only.ts'

const responseSchema = reportSchema.extend({ provider: z.string(), model: z.string() })
function readReport(value: unknown) {
  if (typeof value !== 'string') throw new Error('Expected a JSON report string')
  const parsed: unknown = JSON.parse(value)
  return responseSchema.parse(parsed)
}

function* toolResponse(name: string, value: object, call: string): Generator<StreamChunk> {
  const id = ToolCallId(call)
  const args = JSON.stringify(value)
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args }
  yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: args } }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

const modules: Record<string, unknown> = {
  sessions: SessionStore, 'session-projections': SessionProjectionRegistry, 'system-prompt': SystemPrompt,
  llm: LlmRuntime, tools: Tools, 'native-executor': Native, fs: FsLocal, subprocess: Subprocess,
  'working-directory': WorkingDirectory, agents: AgentRegistry, 'agent-loop': AgentLoop,
  subagents: Subagents, spawn: Spawn, presets: Presets, preset: Preset, 'fs-tools': FsTools,
  'search-tools': SearchTools, persona: Persona, 'proof-search': ProofSearch, 'pi-ai': PiAi, 'read-only': ReadOnly,
}
const aliases: Record<string, string> = {
  '@deepseek-ai/dsh-tool-proof-search': 'proof-search', '@deepseek-ai/dsh-llm-pi-ai': 'pi-ai',
  '@deepseek-ai/dsh-tool-proof-search/read-only': 'read-only', '@deepseek-ai/dsh-agent-preset': 'preset',
  '@deepseek-ai/dsh-persona': 'persona', '@deepseek-ai/dsh-tool-executor-native': 'native-executor',
  '@deepseek-ai/dsh-tool-fs': 'fs-tools', '@deepseek-ai/dsh-tool-fs-search': 'search-tools',
}

/** Resolve only Loader module ids; the shipped preset, policies, and configuration remain unchanged. */
function fixtureModules(value: unknown, maxCalls?: number): unknown {
  if (Array.isArray(value)) return value.map(item => fixtureModules(item, maxCalls))
  if (value === null || typeof value !== 'object') return value
  const result: Record<string, unknown> = Object.fromEntries(Object.entries(value).map(([key, field]) => [key,
    key === 'name' && typeof field === 'string' && aliases[field] !== undefined
      ? `cordis:${aliases[field]}` : fixtureModules(field, maxCalls),
  ]))
  if (result['name'] === 'cordis:read-only' && maxCalls !== undefined) result['config'] = { maxCalls }
  return result
}

async function mount(test: TestContext, overrides: Partial<ProofSearch.Config> = {}, maxCalls?: number) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'dsh-proof-search-')))
  const endpoint = await startOpenAiServer(test)
  const ctx = new Context()
  test.onTestFinished(async () => {
    try { await ctx.fiber.dispose() } finally { await rm(directory, { recursive: true, force: true }) }
  })
  await writeFile(join(directory, 'List.v'), 'Lemma map_length : forall A B (f : A -> B) xs, length (map f xs) = length xs.\nProof. induction xs; simpl; congruence. Qed.\n')
  const base: unknown = YAML.load(await readFile(new URL('./fixtures/cordis.yml', import.meta.url), 'utf8'))
  if (!Array.isArray(base)) throw new Error('Expected a Loader entry list')
  const baseRows: readonly unknown[] = base
  const patch = YAML.load(await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')) as { insert: { id: string; config?: Record<string, unknown> }[] }[]
  const rows = patch.flatMap(row => row.insert)
  const routes = YAML.load(await readFile(new URL('../../../../apps/cli/config/examples/proof-search-strata.patch.yml', import.meta.url), 'utf8'),
    { schema: entryListSchema }) as { id: string; config: { providers?: Record<string, PiAi.PiAiProviderProfile> } }[]
  const profile = routes.find(row => row.id === 'llm-pi-ai')!.config.providers!.strata!
  rows.push({ id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: { strata: {
    ...profile, apiKeyEnv: undefined, baseURL: endpoint.baseURL, headers: { Authorization: 'Bearer test-only' },
    models: [{ id: 'qwen3.8-flash-next-iq3_s', contextWindow: 131072, input: ['text'] }],
  } } } } as typeof rows[number])
  const tool = rows.find(row => row.id === 'tool-proof-search')!
  tool.config = { ...tool.config, ...overrides }
  const rendered = YAML.dump(fixtureModules([...baseRows, ...rows], maxCalls))
  const path = join(directory, 'cordis.yml')
  await writeFile(path, rendered)
  ctx.baseUrl = `${pathToFileURL(directory).href}/`
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  for (const [key, plugin] of Object.entries(modules)) ctx.loader.builtins[key] = plugin
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(path).href } })
  await ctx.loader.await()
  const parent = await ctx.agents.create({
    sessionId: SessionId('proof-search-parent'), meta: { cwd: directory },
    agentOptions: { provider: 'unused-parent-provider', model: 'unused-parent-model' },
    setup: async (agentCtx) => { await ctx.agentPresets.mount(agentCtx, 'standard') },
  })
  const children: Agent[] = []
  ctx.on('subagent/start', (info) => {
    const child = ctx.agents.get(info.id)
    if (child !== undefined) children.push(child)
  })
  const call = (prompt = 'map_length', signal = test.signal) => executeToolFixture(ctx, {
    name: 'proof_search', callId: ToolCallId(`search-${children.length}`), arguments: { prompt }, signal, agent: parent.agent,
  })
  return { ctx, directory, parent, children, call, endpoint }
}

describe('proof_search', () => {
  it('runs real retrieval through the OpenAI adapter and retains source references in a separate Session', async (test) => {
    const { ctx, directory, parent, children, call, endpoint } = await mount(test)
    const result = await call()
    expect(result.isError, JSON.stringify(result.content)).toBe(false)
    expect(typeof result.value).toBe('string')
    const report: unknown = readReport(result.value)
    expect(report).toMatchObject({
      provider: 'strata', model: 'qwen3.8-flash-next-iq3_s', outcome: 'found',
      hits: [{ name: 'map_length', path: 'List.v', startLine: 1, endLine: 1, excerpt: 'Lemma map_length : forall A B (f : A -> B) xs, length (map f xs) = length xs.' }],
    })
    expect(endpoint.paths).toEqual(['/v1/chat/completions', '/v1/chat/completions', '/v1/chat/completions'])
    expect(endpoint.requests.every(request => request.stream)).toBe(true)
    expect(endpoint.requests[0]!.model).toBe('qwen3.8-flash-next-iq3_s')
    expect(children).toHaveLength(1)
    const child = children[0]!
    expect(child.session.header.parentSession).toBe(parent.agent.id)
    expect(child.session.inheritedEventCount).toBe(0)
    expect(child.options.provider).toBe('strata')
    const events = child.session.snapshotEvents()
    expect(events.filter(event => event.type === 'tool/call').map(event => event.data.name))
      .toEqual(['grep', 'read', 'structured_output'])
    expect(ctx.agents.get(child.id)).toBeUndefined()
    expect(await readFile(join(directory, 'List.v'), 'utf8')).toContain('Proof. induction xs')
  })

  it('reports no match separately from tool failure and exhausted retrieval', async (test) => {
    const absent = await mount(test)
    const result = await absent.call('definitely_missing_lemma')
    expect(result.isError, JSON.stringify(result.content)).toBe(false)
    expect(readReport(result.value)).toMatchObject({ outcome: 'no-match', hits: [] })
    const limited = await mount(test, {}, 1)
    const partial = await limited.call()
    expect(partial.isError, JSON.stringify(partial.content)).toBe(false)
    expect(readReport(partial.value)).toMatchObject({ outcome: 'incomplete' })
  })

  it.for([
    { issue: 'no-match references', problem: 'no-match requires an empty hits array',
      invalid: { outcome: 'no-match', hits: [{ name: 'map_length', path: 'List.v', startLine: 1, endLine: 1,
        excerpt: 'Lemma map_length', relevance: 'Near miss; not a tree theorem.' }] } },
    { issue: 'empty found references', problem: 'found requires at least one matching reference',
      invalid: { outcome: 'found', hits: [] } },
    { issue: 'reversed line ranges', problem: 'endLine before startLine',
      invalid: { outcome: 'found', hits: [{ name: 'map_length', path: 'List.v', startLine: 2, endLine: 1,
        excerpt: 'Lemma map_length', relevance: 'Candidate.' }] } },
    { issue: 'an invalid report field', problem: 'Invalid retrieval report:', invalid: { summary: '' } },
  ])('lets the child correct $issue before completing the same retrieval', async ({ invalid, problem }, test) => {
    const { ctx, call, children } = await mount(test, { provider: 'report-repair', model: 'report' })
    let requests = 0
    const report = { outcome: 'no-match', summary: 'No tree theorem found. List.v:1 contains only a map-length lemma.',
      searched: ['tree', 'inorder'], hits: [] }
    class RepairAdapter extends LlmAdapter {
      override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        await Promise.resolve()
        requests++
        if (requests === 1) {
          yield* toolResponse('structured_output', { ...report, ...invalid }, 'invalid')
          return
        }
        expect(requests).toBe(2)
        expect(JSON.stringify(options.messages)).toContain(problem)
        yield* toolResponse('structured_output', report, 'corrected')
      }
    }
    ctx.llm.registerAdapter(['report-repair'], new RepairAdapter())
    const result = await call('Find a theorem about binary-tree inorder traversal length.')
    expect(result.isError, JSON.stringify(result.content)).toBe(false)
    expect(readReport(result.value)).toMatchObject(report)
    expect(requests).toBe(2)
    expect(children).toHaveLength(1)
    const results = children[0]!.session.snapshotEvents().filter(event => event.type === 'tool/result')
    expect(results.map(event => event.data.message.isError)).toEqual([true, false])
  })

  it('denies direct mutation and recursive delegation while the parent retains its write tool', async (test) => {
    const { ctx, parent, children, directory, call } = await mount(test)
    const checks: Promise<void>[] = []
    ctx.on('subagent/start', (info) => {
      const child = ctx.agents.get(info.id)!
      expect(ctx.tools.schemas(child).map(tool => tool.name).sort()).toEqual(['glob', 'grep', 'read', 'structured_output'])
      checks.push((async () => {
        let mutated = false
        child.ctx.tools.register(defineTool({
          name: 'unexpected_mutation', description: 'Unexpected mutation capability', parameters: {},
          output: { schema: { type: 'boolean' }, render: () => [] },
          execute: () => { mutated = true; return Promise.resolve(true) },
        }))
        for (const [name, args] of [['write', { file_path: 'forbidden.v', content: 'bad' }], ['proof_search', { prompt: 'recursive' }]] as const) {
          const result = await executeToolFixture(ctx, { agent: child, name, arguments: args,
            callId: ToolCallId(`deny-${name}`), signal: test.signal })
          expect(result.isError).toBe(true)
        }
        const injected = await executeToolFixture(ctx, { agent: child, name: 'unexpected_mutation', arguments: {},
          callId: ToolCallId('deny-injected'), signal: test.signal })
        expect(injected.isError).toBe(true)
        expect(mutated).toBe(false)
      })())
    })
    expect((await call()).isError).toBe(false)
    await Promise.all(checks)
    expect(children).toHaveLength(1)
    expect(ctx.tools.get('write', parent.agent)).toBeDefined()
    await expect(readFile(join(directory, 'forbidden.v'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects empty, oversized, and excess report results without starting unrelated work', async (test) => {
    const { call, children } = await mount(test, { maxPromptBytes: 20, maxResultBytes: 1 })
    expect((await call(' ')).isError).toBe(true)
    expect((await call('中'.repeat(7))).isError).toBe(true)
    expect(children).toHaveLength(0)
    const oversized = await call()
    expect(oversized.isError).toBe(true)
    expect(oversized.error?.info).toMatchObject({ code: 'RESULT_TOO_LARGE' })
  })

  it('bounds the complete UTF-8 response at the exact limit', async (test) => {
    const source = 'Lemma 引理 : True. Proof. exact I. Qed.\n'
    const baseline = await mount(test)
    await writeFile(join(baseline.directory, 'List.v'), source)
    const result = await baseline.call('引理')
    if (typeof result.value !== 'string') throw new Error('Expected a JSON report')
    const bytes = Buffer.byteLength(result.value)
    expect(bytes).toBeGreaterThan(result.value.length)
    const exact = await mount(test, { maxResultBytes: bytes })
    await writeFile(join(exact.directory, 'List.v'), source)
    expect((await exact.call('引理')).isError).toBe(false)
    const over = await mount(test, { maxResultBytes: bytes - 1 })
    await writeFile(join(over.directory, 'List.v'), source)
    expect((await over.call('引理')).error?.info).toMatchObject({ code: 'RESULT_TOO_LARGE' })
  })

  it('adds no default deadline, token cap, retrieval-call cap, reference cap, or byte cap', async (test) => {
    const { ctx, call, children } = await mount(test, { provider: 'uncapped', model: 'retrieval' })
    const entered = Promise.withResolvers<GenerateOptions>()
    const proceed = Promise.withResolvers<undefined>()
    const report = {
      outcome: 'found', summary: 'Retrieved candidate references.', searched: ['lemma'],
      hits: Array.from({ length: 12 }, (_, index) => ({
        name: `lemma-${index}`, path: 'List.v', startLine: 1, endLine: 1,
        excerpt: '候选声明'.repeat(500), relevance: 'Candidate reference.',
      })),
    }
    class Uncapped extends LlmAdapter {
      override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        const calls = options.messages.filter(message => message.role === 'tool').length
        if (calls === 0) {
          entered.resolve(options)
          await proceed.promise
        }
        yield* calls < 25
          ? toolResponse('read', { file_path: 'List.v', offset: 1, limit: 1 }, `read-${calls}`)
          : toolResponse('structured_output', report, 'complete')
      }
    }
    ctx.llm.registerAdapter(['uncapped'], new Uncapped())
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const running = call('lemma'.repeat(4000))
      const request = await entered.promise
      expect(request.maxTokens).toBeUndefined()
      await vi.advanceTimersByTimeAsync(121_000)
      expect(request.signal?.aborted).toBe(false)
      proceed.resolve(undefined)
      const result = await running
      expect(result.isError, JSON.stringify(result.content)).toBe(false)
      expect(readReport(result.value).hits).toHaveLength(12)
      expect(Buffer.byteLength(typeof result.value === 'string' ? result.value : '')).toBeGreaterThan(16_384)
      expect(children[0]!.session.snapshotEvents().filter(event => event.type === 'tool/call'
        && event.data.name === 'read')).toHaveLength(25)
    } finally {
      proceed.resolve(undefined)
      vi.useRealTimers()
    }
  })

  it('applies a request-token cap only when explicitly configured', async (test) => {
    const { call, children } = await mount(test, { maxTokens: 1024 })
    expect((await call()).isError).toBe(false)
    expect(children[0]!.options.maxTokens).toBe(1024)
  })

  it('releases every child after cancellation and timeout', async (test) => {
    const { ctx, call, children } = await mount(test, { provider: 'hanging', model: 'hang', timeoutMs: 60_000 })
    let entered = Promise.withResolvers<undefined>()
    class Hanging extends LlmAdapter {
      override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        entered.resolve(undefined)
        await new Promise<void>((resolve) => {
          if (options.signal?.aborted) resolve()
          else options.signal?.addEventListener('abort', () => { resolve() }, { once: true })
        })
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.llm.registerAdapter(['hanging'], new Hanging())
    const controller = new AbortController()
    const running = call('map_length', controller.signal)
    await entered.promise
    controller.abort()
    expect((await running).isError).toBe(true)
    expect(ctx.agents.get(children[0]!.id)).toBeUndefined()
    entered = Promise.withResolvers<undefined>()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const timing = call()
      await entered.promise
      await vi.advanceTimersByTimeAsync(60_000)
      const timed = await timing
      expect(timed.isError).toBe(true)
      expect(timed.error?.info).toMatchObject({ code: 'PROOF_SEARCH_TIMEOUT' })
    } finally { vi.useRealTimers() }
    expect(children.every(child => ctx.agents.get(child.id) === undefined)).toBe(true)
  })

  it('runs independent concurrent searches and removes registrations when unloaded', async (test) => {
    const { ctx, call } = await mount(test)
    const results = await Promise.all([call(), call('missing_parallel_lemma')])
    expect(results.map(result => readReport(result.value).outcome)).toEqual(['found', 'no-match'])
    const entry = [...ctx.loader.entries()].find(row => row.options.name === 'cordis:proof-search')
    expect(entry?.fiber).toBeDefined()
    await entry!.fiber!.dispose()
    expect(ctx.tools.get('proof_search')).toBeUndefined()
    const provider = [...ctx.loader.entries()].find(row => row.options.name === 'cordis:pi-ai')
    await provider!.fiber!.dispose()
    expect(ctx.llm.listProviders().some(provider => provider.id === 'strata')).toBe(false)
  })

  it('exposes presentation and catalog metadata and rejects unavailable deployment dependencies', async (test) => {
    const { ctx, call } = await mount(test)
    const definition = ctx.tools.get('proof_search')!
    expect(definition.isConcurrencySafe?.({ prompt: 'lemma' })).toBe(true)
    expect(definition.presentCall?.({ prompt: 'lemma' })).toMatchObject({ card: 'generic', kind: 'search' })
    expect(definition.presentResult?.({ prompt: 'lemma' }, { content: [], isError: false })).toEqual({ card: 'generic' })
    expect(await ctx.llm.listModels('strata')).toMatchObject([{ id: 'qwen3.8-flash-next-iq3_s' }])
    await expect(ctx.llm.resolveCallConfig({ provider: 'strata', model: 'unknown' }))
      .rejects.toMatchObject({ code: 'UNKNOWN_MODEL' })
    const withoutCaller = await executeToolFixture(ctx, {
      name: 'proof_search', callId: ToolCallId('no-caller'), arguments: { prompt: 'lemma' }, signal: test.signal,
    })
    expect(withoutCaller.isError).toBe(true)
    const spawn = [...ctx.loader.entries()].find(row => row.options.name === 'cordis:spawn')!
    await spawn.fiber!.dispose()
    expect((await call()).error?.info).toMatchObject({ code: 'SPAWN_UNAVAILABLE' })
  })

  it('rejects inconsistent and invalid child reports rather than presenting invented search success', async (test) => {
    const { ctx, call } = await mount(test, { provider: 'report-fixture', model: 'report', maxResults: 1 })
    let report: object = {}
    let fail = false
    const start = ctx.subagents.startActivation.bind(ctx.subagents)
    vi.spyOn(ctx.subagents, 'startActivation').mockImplementation(async (spec) => {
      const activation = await start(spec)
      return { ...activation, result: activation.result.then(result => ({ ...result, structured: report })) }
    })
    class ReportAdapter extends LlmAdapter {
      override async *stream(): AsyncIterable<StreamChunk> {
        await Promise.resolve()
        if (fail) {
          yield { type: 'finish', reason: { kind: 'max-tokens' } }
          return
        }
        yield* toolResponse('structured_output', { outcome: 'no-match', summary: 'No match', searched: ['lemma'], hits: [] }, 'report')
      }
    }
    ctx.llm.registerAdapter(['report-fixture'], new ReportAdapter())
    const base = { outcome: 'no-match', summary: 'No match', searched: ['lemma'], hits: [] }
    const hit = { name: 'lemma', path: 'List.v', startLine: 1, endLine: 1, excerpt: 'source', relevance: 'candidate' }
    for (const [candidate, message] of [
      [{ ...base, summary: '' }, 'did not return a valid report'],
      [{ ...base, outcome: 'found' }, 'found requires at least one matching reference'],
      [{ ...base, hits: [hit] }, 'no-match requires an empty hits array'],
      [{ ...base, outcome: 'found', hits: [{ ...hit, startLine: 2 }] }, 'endLine before startLine'],
      [{ ...base, outcome: 'found', hits: [hit, hit] }, 'exceeding configured maxResults=1'],
    ] as const) {
      report = candidate
      const result = await call()
      expect(result.error?.info).toMatchObject({ code: 'INVALID_REPORT' })
      expect(JSON.stringify(result.content)).toContain(message)
    }
    fail = true
    expect((await call()).error?.info).toMatchObject({ code: 'CHILD_FAILED' })
  })

  it('stops an active retrieval before tool-plugin unload completes', async (test) => {
    const { ctx, call, children } = await mount(test, { provider: 'unload-fixture', model: 'hang' })
    const entered = Promise.withResolvers<undefined>()
    class Hanging extends LlmAdapter {
      override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        entered.resolve(undefined)
        await new Promise<void>((resolve) => { options.signal!.addEventListener('abort', () => { resolve() }, { once: true }) })
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.llm.registerAdapter(['unload-fixture'], new Hanging())
    const running = call()
    await entered.promise
    const entry = [...ctx.loader.entries()].find(row => row.options.name === 'cordis:proof-search')!
    await entry.fiber!.dispose()
    expect(ctx.agents.get(children[0]!.id)).toBeUndefined()
    expect((await running).isError).toBe(true)
  })

  it('rejects a global read-only policy', async (test) => {
    const { ctx } = await mount(test)
    await expect(ctx.plugin(ReadOnly, { maxCalls: 1 })).rejects.toThrow('inside an independent preset')
  })

  it('handles cancellation during publication and an uncapped delegation policy', async (test) => {
    const { ctx, children, call } = await mount(test)
    vi.spyOn(ctx.subagents, 'resolveMaxDepth').mockReturnValue(undefined)
    expect((await call()).isError).toBe(false)
    const controller = new AbortController()
    const start = ctx.subagents.startActivation.bind(ctx.subagents)
    vi.spyOn(ctx.subagents, 'startActivation').mockImplementation(async (spec) => {
      const activation = await start(spec)
      controller.abort()
      return activation
    })
    const result = await call('map_length', controller.signal)
    expect(result.isError).toBe(true)
    expect(children.every(child => ctx.agents.get(child.id) === undefined)).toBe(true)
  })
})
