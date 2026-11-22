/** Native declaration-query parameters and bounded model-facing results. */

import { z } from 'zod'

const position = z.object({ line: z.number().int().positive(), column: z.number().int().positive() })
const span = z.object({ start: position, end: position })
const source = z.object({
  file: z.string(), version: z.string(), matchesArtifact: z.boolean(), currentSource: z.boolean(),
  kind: z.string(), range: span, statement: z.string(), body: z.object({ range: span, text: z.string() }).nullable(),
})
const declaration = z.object({
  name: z.string(), reference: z.string().nullable(), availability: z.enum(['available', 'requires-import', 'source-only']),
  signature: z.string().nullable(), arguments: z.string().nullable(), module: z.string().nullable(), source: source.nullable(),
})
const lookupSuccess = z.object({
  schemaVersion: z.literal(1), operation: z.literal('lookup'), status: z.literal('ok'), sourceVersion: z.string(),
  matches: z.array(declaration), unmatched: z.array(z.string()).optional(), limited: z.boolean(), environmentError: z.string().nullable(),
  sourceSearch: z.enum(['disabled', 'declarations', 'requires-symbols']),
})
const lookupFailure = z.object({
  schemaVersion: z.literal(1), status: z.literal('error'),
  error: z.object({ code: z.string(), message: z.string() }),
})
const lookupResponse = z.discriminatedUnion('status', [lookupSuccess, lookupFailure])

/** Model selections forwarded as JSON to the native declaration lookup. */
export interface LookupRequest {
  readonly names?: readonly string[]
  readonly pattern?: string
  readonly symbols?: readonly string[]
  readonly goal?: boolean
  readonly module?: string
  readonly scope?: 'environment' | 'project'
  readonly view?: 'statement' | 'proof' | 'definition'
  readonly limit?: number
}

/** Bounds for one native project scan and its results. */
export interface LookupLimits {
  readonly files: number
  readonly fileBytes: number
  readonly results: number
}

/** Validated native lookup result or structured failure. */
export type LookupResponse = z.infer<typeof lookupResponse>

/**
 * Validate a complete native lookup frame.
 * @param text - Bounded stdout from the matching native executable.
 * @returns A lookup result or a native failure.
 * @throws When the frame does not match the lookup protocol.
 */
export function parseLookupResponse(text: string): LookupResponse {
  const value: unknown = JSON.parse(text)
  return lookupResponse.parse(value)
}

const availability = {
  available: 'Available at this position',
  'requires-import': 'Compiled source match. Load the module before use',
  'source-only': 'Source declaration. Availability is unverified',
}

/**
 * Put each usable Rocq reference first and bound the report, including any requested source expansion.
 * @param response - Validated successful lookup response.
 * @param request - Requested source view.
 * @param maxChars - Unicode character budget.
 * @returns A report with usable references, source locations, and truncation notices when applicable.
 */
export function renderLookup(
  response: Extract<LookupResponse, { status: 'ok' }>, request: LookupRequest, maxChars: number,
): string {
  const blocks = response.matches.map((match) => {
    const entry = match.source
    const reference = match.availability === 'available' ? match.reference : null
    const lines = reference ? [`Use: ${reference}`] : [`${match.name} — ${availability[match.availability]}`]
    if (reference && reference !== match.name) lines.push(`Declaration: ${match.name}`)
    if (match.signature) lines.push(match.signature)
    if (match.arguments) lines.push(match.arguments)
    if (match.availability === 'requires-import' && match.module) lines.push(`Module to require: ${match.module}`)
    if (entry) {
      lines.push(`Source: ${entry.file}:${entry.range.start.line}:${entry.range.start.column} (${entry.version})`)
      if (!match.signature) lines.push(entry.statement)
      if (match.availability === 'available' && !entry.currentSource && !entry.matchesArtifact) {
        lines.push('The correspondence between this source and the compiled declaration could not be verified.')
      }
    }
    if (request.view === 'proof' || request.view === 'definition') {
      if (entry?.body) {
        lines.push(`Source ${request.view} at lines ${entry.body.range.start.line}–${entry.body.range.end.line}:`, entry.body.text)
      } else lines.push(`The ${request.view} is unavailable in the located source.`)
    }
    return lines.join('\n')
  })
  const notices = [
    ...response.unmatched?.length ? [`No match returned for: ${response.unmatched.join(', ')}.`] : [],
    ...response.environmentError ? [`Environment search: ${response.environmentError}`] : [],
    ...response.sourceSearch === 'declarations' ? ['Project source matches use names and symbols. Rocq confirms the available declarations.'] : [],
    ...response.sourceSearch === 'requires-symbols' ? ['Add symbols to include source declarations outside the current environment.'] : [],
    ...response.limited ? ['Lookup limit reached. Narrow the query by name or module.'] : [],
  ]
  if (!blocks.length) blocks.push('No declarations found in the requested scope.')
  const text = [...blocks, ...notices].join('\n\n')
  if (Array.from(text).length <= maxChars) return text
  const suffix = '\n[Lookup report truncated. Query one declaration or narrow the module.]'
  let report = ''
  for (const block of blocks) {
    const next = report ? `${report}\n\n${block}` : block
    if (Array.from(next).length + suffix.length > maxChars) break
    report = next
  }
  if (!report) report = Array.from(blocks[0] ?? '').slice(0, maxChars - suffix.length).join('')
  return report + suffix
}
