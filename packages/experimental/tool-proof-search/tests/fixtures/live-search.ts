/** Real local-model search through the supported CLI; only the parent model is replayed. */
import { globSync } from 'node:fs'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import { runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'
import { parseSessionLog } from '@deepseek-ai/dsh-llm-replay'
import { materializeProfilePatch } from '@deepseek-ai/dsh-session-snapshot'
import { reportSchema } from '../../src/report.ts'

const repo = fileURLToPath(new URL('../../../../../', import.meta.url))
const headerSchema = z.object({ parentSession: z.string().optional() })
const responseSchema = reportSchema.extend({ provider: z.string(), model: z.string() })

/** Caller-owned endpoint and credential; no credential is written into the fixture workspace. */
interface LiveOptions {
  baseURL: string
  model: string
  apiKey: string
}

/**
 * Retrieve a declaration from synthetic Coq sources using the real configured model.
 * @param options - endpoint, model, and credential used only by the child inference requests.
 * @returns report, model-step count, executed tools, and elapsed time including CLI startup.
 */
export async function runLiveSearch(options: LiveOptions) {
  const sources = [
    join(repo, 'snapshots/session/text-turn/cordis.yml'),
    join(repo, 'snapshots/session/proof-search-local/cordis.snapshot.yml'),
    join(repo, 'apps/cli/config/examples/proof-search-strata.patch.yml'),
  ]
  const task = 'Search only Coq .v sources in the current project for an existing lemma stating that '
    + 'mapping a function over a list preserves its length. Read the declaration and proof and return '
    + 'the exact source references and assumptions. Do not search installed libraries.'
  const call = { type: 'tool-call', id: 'live-search', name: 'proof_search', arguments: JSON.stringify({ prompt: task }) }
  const start = performance.now()
  let observed: { report: z.infer<typeof responseSchema>; modelSteps: number; tools: string[]; elapsedMs: number } | undefined
  await runLoaderSmoke({
    label: 'live Strata theorem retrieval', mode: 'src', sourceImport: 'tsx/esm',
    binScript: join(repo, 'apps/cli/src/bin.ts'), configPath: sources[0]!, tsconfigPath: join(repo, 'tsconfig.json'),
    tempDirPrefix: 'dsh-strata-search-', processTimeoutMs: 180_000,
    binArgs: ['--profile', 'headless', ...sources.flatMap((source, index) => ['--patch', `.snapshot-patches/${index}-${basename(source)}`]),
      '--patch', '.snapshot-patches/live.yml', task],
    env: { STRATA_API_KEY: options.apiKey, STRATA_BASE_URL: options.baseURL, STRATA_MODEL: options.model,
      DSH_TELEMETRY_DISABLED: '1', DSH_SNAPSHOT: 'replay' },
    prepare: async (cwd) => {
      const patches = join(cwd, '.snapshot-patches')
      await mkdir(patches)
      for (const [index, source] of sources.entries()) {
        const target = materializeProfilePatch(source, cwd, 'headless', patches, index)
        if (index === 2) {
          const patch = await readFile(target, 'utf8')
          await writeFile(target, patch.replace(/^(\s*)baseURL:.*$/m,
            (_line: string, indent: string) => `${indent}baseURL: ${JSON.stringify(options.baseURL)}`))
        }
      }
      await writeFile(join(patches, 'parent.json'), JSON.stringify([
        { kind: 'chunks', chunks: [
          { type: 'block-start', index: 0, blockType: 'tool-call' },
          { type: 'tool-call-delta', index: 0, id: call.id, name: call.name, argumentsDelta: call.arguments },
          { type: 'block-end', index: 0, block: call }, { type: 'finish', reason: { kind: 'tool-calls' } },
        ] },
        { kind: 'chunks', chunks: [
          { type: 'block-start', index: 0, blockType: 'text' },
          { type: 'text-delta', index: 0, text: 'Proof search complete.' },
          { type: 'block-end', index: 0, block: { type: 'text', text: 'Proof search complete.' } },
          { type: 'finish', reason: { kind: 'stop' } },
        ] },
      ]))
      await writeFile(join(patches, 'live.yml'), JSON.stringify([
        { id: 'llm-replay', name: '@deepseek-ai/dsh-llm-replay', config: {
          file: join(repo, 'snapshots/session/proof-search-local/session.v4.jsonl'),
          overrideFile: join(patches, 'parent.json'),
          providers: [{ id: 'deepseek-official', models: [{ id: 'deepseek-v4-flash' }] }],
        } },
        { id: 'agent-default-model', name: '@deepseek-ai/dsh-agent-default-model',
          config: { provider: 'deepseek-official', model: 'deepseek-v4-flash' } },
      ]))
      await copyFile(new URL('./Subject.v', import.meta.url), join(cwd, 'List.v'))
    },
    inspect: async (cwd) => {
      let parent: ReturnType<typeof parseSessionLog> | undefined
      let child: ReturnType<typeof parseSessionLog> | undefined
      for (const path of globSync(`.dsh/sessions/**/session.v${SESSION_FORMAT_VERSION}.jsonl`, { cwd })) {
        const raw = await readFile(join(cwd, path), 'utf8')
        const first: unknown = JSON.parse(raw.split('\n')[0]!)
        const header = headerSchema.parse(first)
        if (header.parentSession === undefined) parent = parseSessionLog(raw)
        else child = parseSessionLog(raw)
      }
      if (parent === undefined || child === undefined) throw new Error('Expected parent and retrieval child Sessions')
      const result = parent.find(event => event.type === 'tool/result')?.data.message
      if (result === undefined || result.isError) throw new Error('Live proof_search did not return a successful report')
      const text = result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
      const raw: unknown = JSON.parse(text)
      const report = responseSchema.parse(raw)
      if (report.outcome !== 'found' || report.hits.length === 0) throw new Error('Expected an existing source reference')
      observed = { report, modelSteps: child.filter(event => event.type === 'step/start').length,
        tools: child.flatMap(event => event.type === 'tool/call' ? [event.data.name] : []), elapsedMs: performance.now() - start }
    },
  })
  if (observed === undefined) throw new Error('Expected a persisted retrieval result')
  return observed
}
