/** Preset-scoped tool restrictions for retrieval-only children. @module */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { STRUCTURED_OUTPUT_TOOL } from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-tools'
import { reportProblem, reportSchema } from './report.ts'

export const name = 'proof-search-read-only'
export const inject = ['tools']

/** Optional retrieval-call ceiling; reporting remains available after exhaustion. */
export interface Config {
  /** Maximum admissions per child residency; omission adds no call-count limit. */
  maxCalls?: number
}
export const Config: z<Config> = z.object({ maxCalls: z.number().step(1).min(1) })

/** Apply restrictions only to Agents bound to this exact preset generation. */
export function apply(ctx: Context, config: Config): void {
  const presetScope = scopeOf(ctx)
  if (presetScope === undefined) throw new Error('proof-search-read-only must be mounted inside an independent preset')
  const allowed = ['read', 'grep', 'glob']
  ctx.tools.guard((exec) => {
    if (exec.name === STRUCTURED_OUTPUT_TOOL) {
      const parsed = reportSchema.safeParse(exec.arguments)
      return parsed.success ? reportProblem(parsed.data) : `Invalid retrieval report: ${parsed.error.message}`
    }
    return allowed.includes(exec.name) ? undefined : 'Proof search permits only read, grep, glob, and structured output.'
  })
  ctx.on('agent/created', ({ agent }) => {
    agent.ctx.tools.restrict({ allow: allowed })
    const maxCalls = config.maxCalls
    if (maxCalls === undefined) return
    let calls = 0
    agent.ctx.tools.guard((exec) => {
      if (!allowed.includes(exec.name)) return undefined
      if (calls >= maxCalls) return 'Retrieval-call budget exhausted; report the search as incomplete with the available references.'
      calls++
      return undefined
    })
  })
}
