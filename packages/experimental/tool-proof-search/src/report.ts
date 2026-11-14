/** Structured retrieval reports and consistency checks shared by caller and child. @module */
import { z } from 'zod'
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'

/** Model-authored references; relevance is a suggestion, not proof verification. */
export const reportSchema = z.object({
  outcome: z.enum(['found', 'no-match', 'incomplete']),
  summary: z.string().min(1),
  searched: z.array(z.string().min(1)),
  hits: z.array(z.object({
    name: z.string().min(1),
    path: z.string().min(1),
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
    excerpt: z.string().min(1),
    relevance: z.string().min(1),
  }).strict()),
}).strict()

/**
 * Explain a report inconsistency without changing the model's search outcome.
 * @param report - schema-validated report submitted by the retrieval model.
 * @param maxResults - optional deployment reference cap; omission adds no cap.
 * @returns a correction the model can apply, or undefined for consistent references.
 */
export function reportProblem(report: z.infer<typeof reportSchema>, maxResults?: number): string | undefined {
  if (maxResults !== undefined && report.hits.length > maxResults) {
    return `The retrieval report contains ${report.hits.length} references, exceeding configured maxResults=${maxResults}.`
  }
  const reversed = report.hits.findIndex(hit => hit.endLine < hit.startLine)
  if (reversed !== -1) return `Reference ${reversed + 1} has endLine before startLine; correct its source line range.`
  if (report.outcome === 'found' && report.hits.length === 0) {
    return 'outcome=found requires at least one matching reference in hits.'
  }
  if (report.outcome === 'no-match' && report.hits.length !== 0) {
    return 'outcome=no-match requires an empty hits array; describe near misses and search-scope evidence in summary or searched.'
  }
  return undefined
}

/** Subagent field schema; the read-only preset and caller also check report consistency. */
export const reportJsonSchema: ObjectJsonSchema = {
  type: 'object',
  properties: {
    outcome: { type: 'string', enum: ['found', 'no-match', 'incomplete'],
      description: 'found requires matching references in hits; no-match requires hits=[]; incomplete means retrieval could not finish.' },
    summary: { type: 'string', description: 'Search conclusion and relevant context; describe near misses here when outcome is no-match.' },
    searched: { type: 'array', items: { type: 'string' } },
    hits: {
      type: 'array',
      description: 'Matching source references only. For no-match, submit an empty array; put near misses and scope evidence in summary or searched.',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' }, path: { type: 'string' },
          startLine: { type: 'integer' }, endLine: { type: 'integer' },
          excerpt: { type: 'string' }, relevance: { type: 'string' },
        },
        required: ['name', 'path', 'startLine', 'endLine', 'excerpt', 'relevance'],
        additionalProperties: false,
      },
    },
  },
  required: ['outcome', 'summary', 'searched', 'hits'],
  additionalProperties: false,
}
