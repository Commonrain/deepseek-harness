/** Validation of the one-shot ProofStateDiff process response. */

import { z } from 'zod'
import { brandNumber } from '@deepseek-ai/dsh-brand'
import type { BrandedNumber } from '@deepseek-ai/dsh-brand'

/** Process-local evar identity, used only while applying adjacent proof states. */
export type RocqGoalId = BrandedNumber<'RocqGoalId'>

const goalId = z.number().int().nonnegative().transform(value => brandNumber<RocqGoalId>(value))
const hypothesis = z.object({ names: z.array(z.string()), type: z.string(), body: z.string().nullable() })
const goal = z.object({ id: goalId, name: z.string().nullable(), goal: z.string(), hypotheses: z.array(hypothesis) })
const group = z.enum(['goals', 'unfocusedGoals', 'shelvedGoals', 'givenUpGoals'])
const groups = z.object({
  goals: z.array(goalId), unfocusedGoals: z.array(goalId), shelvedGoals: z.array(goalId), givenUpGoals: z.array(goalId),
})
const proof = z.object({
  goals: z.array(goal), unfocusedGoals: z.array(goal), shelvedGoals: z.array(goal), givenUpGoals: z.array(goal),
})
const state = z.object({ proof: proof.nullable() })
const position = z.object({ line: z.number().int().positive(), column: z.number().int().positive() })
const sentence = z.object({ index: z.number().int().positive(), text: z.string(), range: z.object({ start: position, end: position }) })
const diagnostic = z.object({ severity: z.string(), message: z.string() })
const namedHypothesis = z.object({ name: z.string(), type: z.string(), body: z.string().nullable() })
const change = <T extends z.ZodType>(value: T) => z.object({ before: value, after: value })
const entry = goal.extend({ locations: z.array(group) })
const update = z.object({
  id: goalId,
  name: change(z.string().nullable()).optional(),
  goal: change(z.string()).optional(),
  locations: change(z.array(group)).optional(),
  hypotheses: z.object({
    added: z.array(namedHypothesis), removed: z.array(namedHypothesis),
    updated: z.array(change(namedHypothesis)), orderAfter: z.array(z.string()),
  }).optional(),
})
const delta = z.object({
  proofOpened: z.boolean(), proofClosed: z.boolean(), added: z.array(entry), removed: z.array(entry),
  updated: z.array(update), orderAfter: groups.nullable(),
})
const record = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ok'), sentence, delta, diagnostics: z.array(diagnostic) }),
  z.object({ status: z.literal('error'), sentence, delta: z.null(), diagnostics: z.array(diagnostic) }),
])
const declaration = z.object({ name: z.string(), text: z.string() }).nullable()
const common = z.object({ schemaVersion: z.literal(1), sentence: sentence.optional(), declaration: declaration.optional(),
  initialState: state.nullable().optional(), changes: z.array(record).optional(), diagnostics: z.array(diagnostic).optional() })
const response = z.discriminatedUnion('status', [
  common.extend({ status: z.literal('ok'), sentence, declaration, state }),
  common.extend({ status: z.literal('error'), state: z.null(),
    lastSuccessfulState: state.optional(), error: z.object({ code: z.string(), message: z.string(),
      details: z.object({ sentence: sentence.optional(), diagnostics: z.array(diagnostic).optional() }).nullable().optional(),
    }) }),
])

/** Printable proof state admitted from the native process. */
export type RocqProofState = z.infer<typeof state>

const progressSentence = { index: z.number().int().positive(), position, text: z.string().nullable(),
  candidateStart: position.nullable(), phase: z.enum(['prefix', 'candidate']) }
const progress = z.discriminatedUnion('event', [
  z.object({ event: z.literal('phase'), phase: z.enum(['setup', 'prefix', 'candidate']), state: state.nullable().optional() }),
  z.object({ event: z.literal('started'), ...progressSentence }),
  z.object({ event: z.literal('completed'), ...progressSentence, state: state.nullable() }),
])

/** A bounded observation emitted by a native trial before its terminal reply. */
export type RocqTrialProgress = z.infer<typeof progress>

/**
 * Validate a progress frame while leaving greetings and terminal replies to their own decoders.
 * @param value - Parsed JSON from the native protocol pipe.
 * @returns A validated progress event, or undefined for another frame type.
 * @throws When a recognized progress frame violates the protocol.
 */
export function readTrialProgress(value: unknown): RocqTrialProgress | undefined {
  if (typeof value !== 'object' || value === null || !('operation' in value) || value.operation !== 'trial-progress') return undefined
  if (!('schemaVersion' in value) || value.schemaVersion !== 1) throw new Error('Unsupported Rocq trial progress version.')
  return progress.parse(value)
}
/** One goal with its printed local context. */
export type RocqGoal = z.infer<typeof goal>
/** One native sentence delta. */
export type RocqDelta = z.infer<typeof delta>
/** Validated native success or domain failure. */
export type RocqBackendResponse = z.infer<typeof response>
/** One sentence record in a queried prefix. */
export type RocqChangeRecord = z.infer<typeof record>

/**
 * Parse bounded native stdout and validate the fields consumed by the tool.
 * @param text - Complete, untruncated stdout.
 * @returns A validated version-one response.
 * @throws If JSON or the native response fields are invalid.
 */
export function parseResponse(text: string): RocqBackendResponse {
  const value: unknown = JSON.parse(text)
  return response.parse(value)
}

const trialCommon = z.object({ schemaVersion: z.literal(1), operation: z.literal('try'), cache: z.enum(['miss', 'hit', 'bypass']).optional(), sourceVersion: z.string(),
  anchor: z.object({ start: position, end: position }).nullable(), candidateStart: position,
  initialState: state, lastSuccessfulState: state, changes: z.array(record),
  timing: z.object({ prefixSeconds: z.number().nonnegative(), candidateSeconds: z.number().nonnegative(),
    totalSeconds: z.number().nonnegative() }),
})
const trial = z.discriminatedUnion('status', [
  trialCommon.extend({ status: z.literal('ok'), state, closedProof: z.string().min(1).optional() }),
  trialCommon.extend({ status: z.literal('error'), state: z.null(), error: z.object({
    code: z.string(), phase: z.enum(['prefix', 'candidate']), message: z.string(),
    details: z.object({ sentence: sentence.optional(), diagnostics: z.array(diagnostic).optional(),
      range: z.object({ start: position, end: position }).optional() }),
  }) }),
])

/** Validated disposable candidate execution and its last trusted state. */
export type RocqTrialResponse = z.infer<typeof trial>

/**
 * Validate a native trial, or an initialization failure emitted before a trial starts.
 * @param text - Complete native stdout.
 * @returns A trial response or a generic native error.
 * @throws If the JSON or consumed response fields are invalid.
 */
export function parseTrialResponse(text: string): RocqTrialResponse | Extract<RocqBackendResponse, { status: 'error' }> {
  const value: unknown = JSON.parse(text)
  if (typeof value === 'object' && value !== null && 'operation' in value) return trial.parse(value)
  const failure = response.parse(value)
  if (failure.status !== 'error') throw new Error('Native executable does not support rocq_try; rebuild it.')
  return failure
}
