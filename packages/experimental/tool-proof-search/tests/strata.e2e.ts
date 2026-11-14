/** Opt-in real Strata test; the main Agent's model is replayed without an external API key. */
import { basename } from 'node:path'
import { expect, it } from 'vitest'
import { runLiveSearch } from './fixtures/live-search.ts'

const baseURL = process.env.STRATA_BASE_URL
const model = process.env.STRATA_MODEL
const apiKey = process.env.STRATA_API_KEY

it.skipIf(!baseURL || !model || !apiKey)('retrieves proof references through the real local model', { timeout: 210_000 }, async () => {
  if (!baseURL || !model || !apiKey) throw new Error('Set STRATA_BASE_URL, STRATA_MODEL, and STRATA_API_KEY')
  const result = await runLiveSearch({ baseURL, model, apiKey })
  expect(result.report.provider).toBe('strata')
  expect(result.report.model).toBe(model)
  expect(result.report.hits.some(hit => basename(hit.path) === 'List.v' && hit.excerpt.includes('map_length'))).toBe(true)
  expect(result.tools).toContain('read')
  expect(result.tools.at(-1)).toBe('structured_output')
  console.log(JSON.stringify({ elapsedSecondsIncludingStartup: Math.round(result.elapsedMs / 10) / 100,
    modelSteps: result.modelSteps, toolCalls: result.tools.length, references: result.report.hits.length }))
})
