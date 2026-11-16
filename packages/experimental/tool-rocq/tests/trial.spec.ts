/** Candidate feedback exposes a final environment or bounded sentence changes without unselected intermediate states. */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { brandNumber } from '@deepseek-ai/dsh-brand'
import { parseResponse, parseTrialResponse } from '../src/protocol.ts'
import type { RocqGoalId, RocqProofState } from '../src/protocol.ts'
import { renderTrial } from '../src/render.ts'
import type { RocqTrialView } from '../src/render.ts'

const view: RocqTrialView = { steps: null, goal: 1, hypotheses: null }
function fixture(name = 'trial-success') {
  const response = parseTrialResponse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'))
  if (!('operation' in response)) throw new Error('Expected trial fixture')
  return response
}
function inspectFixture(name: string) {
  const response = parseResponse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'))
  if (response.status !== 'ok' || !response.initialState || !response.changes) throw new Error('Expected prefix fixture')
  return { ...fixture(), status: 'ok' as const, initialState: response.initialState,
    state: response.state, lastSuccessfulState: response.state, changes: response.changes }
}
const report = (response = fixture(), options = view, limit = 4_000) => renderTrial(response, options, limit)

describe('bounded candidate feedback', () => {
  it('shows completion status without claiming an open proof is closed', () => {
    const text = report()
    expect(text).toContain('Candidate accepted; executed 2 sentence(s).')
    expect(text).toContain('Proof is open with no remaining goals.')
    expect(text).toContain('Source unchanged; prover state discarded.')
    expect(text).not.toContain('intros P HP.')
    expect(text).not.toContain('Initial state:')
  })

  it('returns local hypotheses with the last valid goal and candidate error coordinates', () => {
    const text = report(fixture('trial-failure'))
    expect(text).toContain('Candidate rejected; executed 1 sentence(s).')
    expect(text).toContain('Candidate failed at line 1, column 14.')
    expect(text).toContain('Execution failed: exact 0.')
    expect(text).toContain('Last valid state before error:')
    expect(text).toContain('Remaining goals: 1 (active: 1; unfocused: 0; shelved: 0; given-up: 0).')
    expect(text).toContain('[1] P : Prop')
    expect(text).toContain('[2] HP : P')
    expect(text.match(/HP : P/g)).toHaveLength(1)
    expect(text).toContain('⊢ P')
    expect(text).not.toMatch(/Raised at|Called from/)
  })

  it('reports parse-error coordinates relative to the candidate and preserves progress without a sentence', () => {
    const response = fixture('trial-failure')
    if (response.status !== 'error') throw new Error('Expected rejected candidate')
    response.error.details = { range: { start: { line: response.candidateStart.line + 1, column: 4 },
      end: { line: response.candidateStart.line + 1, column: 6 } } }
    expect(report(response)).toContain('Candidate failed at line 2, column 4.')
    response.error.details = {}
    expect(report(response)).not.toContain('Candidate failed at line')
  })

  it('checks every delta even when the requested trace excludes it', () => {
    const response = fixture()
    response.state = response.initialState
    expect(() => report(response)).toThrow('Trial deltas')
    expect(() => report(response, { ...view, steps: { start: 20, end: 21 } })).toThrow('Trial deltas')
  })

  it('allows an empty history at EOF', () => {
    const response = fixture()
    response.anchor = null
    response.changes = []
    response.state = response.initialState
    expect(report(response)).toContain('⊢ forall P : Prop, P -> P')
  })

  it('deduplicates warnings and ignores routine notices', () => {
    const response = fixture()
    for (const step of response.changes) step.diagnostics.push({ severity: 'warning', message: 'deprecated tactic' },
      { severity: 'error', message: 'plugin diagnostic' }, { severity: 'notice', message: 'routine notice' })
    const text = report(response)
    expect(text.match(/deprecated tactic/g)).toHaveLength(1)
    expect(text).toContain('plugin diagnostic')
    expect(text).not.toContain('routine notice')
  })

  it('returns only requested candidate changes without repeating the final environment', () => {
    const text = report(fixture(), { ...view, steps: { start: 1, end: 1 } })
    expect(text).toContain('Candidate steps 1-1:')
    expect(text).toContain('[1] intros P HP.')
    expect(text).toContain('+ Hypothesis HP : P')
    expect(text).toContain('Goal: P')
    expect(text).not.toContain('exact HP.')
    expect(text).not.toContain('Context:')
    expect(text).not.toContain('- Goal:')
    const second = report(fixture(), { ...view, steps: { start: 2, end: 2 } })
    expect(second).toContain('[2] exact HP.')
    expect(second).toContain('Removed 1 goal(s).')
    expect(second).not.toContain('intros P HP.')
  })

  it('handles unreached intervals and keeps prefix failures distinct from candidate rejection', () => {
    const text = report(fixture('trial-prefix-failure'), { ...view, steps: { start: 2, end: 3 } })
    expect(text).toContain('Prefix failed; candidate was not executed.')
    expect(text).toContain('Prefix failed at line 3, column 3.')
    expect(text).toContain('No successful candidate sentences were reached in this interval.')
    expect(text).not.toContain('Candidate rejected;')
    expect(report(fixture('trial-prefix-failure'))).toContain('⊢ True')
  })

  it('groups adjacent same-type variables and pages hypotheses without repeating a large conclusion', () => {
    const response = fixture()
    response.changes = []
    const state: RocqProofState = { proof: { goals: [{ id: brandNumber<RocqGoalId>(20), name: null,
      goal: 'LARGE_CONCLUSION', hypotheses: [
        { names: ['x', 'y'], type: 'Z', body: null }, { names: ['z'], type: 'Z', body: null },
        { names: ['k'], type: 'Z', body: '0' }, { names: ['H'], type: 'x = y', body: null }] }],
    unfocusedGoals: [], shelvedGoals: [], givenUpGoals: [] } }
    response.initialState = state; response.state = state
    expect(report(response)).toContain('[1-3] x, y, z : Z')
    expect(report(response)).toContain('[4] k := 0 : Z')
    const page = report(response, { ...view, hypotheses: { start: 2, end: 4 } })
    expect(page).toContain('[2-3] y, z : Z')
    expect(page).toContain('Showing hypotheses 2-4 only.')
    expect(page).not.toContain('LARGE_CONCLUSION')
    expect(report(response, { ...view, hypotheses: { start: 20, end: 30 } })).toContain('outside this context')
    expect(report(response, { ...view, goal: 2 })).toContain('Goal 2 is unavailable')
  })

  it('distinguishes given-up and shelved goals from successful completion', () => {
    const response = fixture()
    response.changes = []
    const proof = response.initialState.proof!
    const goal = proof.goals[0]!
    proof.shelvedGoals = [goal]
    proof.givenUpGoals = [{ ...goal, id: brandNumber<RocqGoalId>(21), goal: 'Q' }]
    proof.goals = []; proof.unfocusedGoals = []
    response.state = response.initialState
    expect(report(response)).toContain('shelved: 1; given-up: 1')
    expect(report(response)).toContain('Goal 1/2 (shelved goal):')
    expect(report(response, { ...view, goal: 2 })).toContain('Goal 2/2 (given-up goal):')
    expect(report(response)).not.toContain('no remaining goals')
  })

  it('traces proof opening, unchanged sentences and closure with compact messages', () => {
    const response = inspectFixture('identity-closed')
    const text = report(response, { ...view, steps: { start: 1, end: 6 } })
    expect(text).toContain('Proof opened.')
    expect(text).toContain('No goal or hypothesis changes; order or focus may have changed.')
    expect(text).toContain('Proof closed.')
    expect(text).toContain('No active proof.')
  })

  it('caps all reports including Unicode, failures, range traces and retrieval instructions', () => {
    const response = fixture('trial-failure')
    if (response.status !== 'error') throw new Error('Expected rejection')
    response.error.message = '🧪'.repeat(10_000)
    for (const steps of [null, { start: 1, end: 2 }]) for (const limit of [512, 4_000]) {
      const text = report(response, { ...view, steps }, limit)
      expect(Array.from(text)).toHaveLength(limit)
      expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u)
      expect(text).toContain('Candidate failed at line 1, column 14.')
      expect(text).toContain('[Report truncated;')
      expect(text).toContain('Elapsed: 0.030 s')
      expect(text).toContain('hypotheses={start,end}')
    }
  })

  it('does not mark an exact-length report as truncated', () => {
    const text = report(fixture('trial-failure'))
    expect(report(fixture('trial-failure'), view, Array.from(text).length)).toBe(text)
  })

  it('rejects old or malformed responses and accepts initialization errors', () => {
    expect(parseTrialResponse('{"schemaVersion":1,"status":"error","state":null,"error":{"code":"TIMEOUT","message":"expired"}}'))
      .toMatchObject({ status: 'error', error: { code: 'TIMEOUT' } })
    const old = readFileSync(new URL('./fixtures/identity-sentence.json', import.meta.url), 'utf8')
    expect(() => parseTrialResponse(old)).toThrow('does not support rocq_try')
    expect(() => parseTrialResponse('{"operation":"try","status":"ok"}')).toThrow()
  })
})

it('traces real hypothesis removals, type/body changes and multi-goal focus without old formulas', () => {
  const response = fixture('trial-context-changes')
  const first = report(response, { ...view, steps: { start: 1, end: 5 } })
  expect(first).toContain('Hypothesis n := 0 : nat')
  expect(first).toContain('Hypothesis HP : id P')
  const second = report(response, { ...view, steps: { start: 6, end: 10 } })
  expect(second).toContain('- Hypothesis HQ')
  expect(second).toContain('+ Hypothesis Hpair : P /\\ P')
  expect(second).toContain('Goal: same as step')
  const third = report(response, { ...view, steps: { start: 11, end: 15 } })
  expect(third).toContain('Candidate steps 11-15:')
  expect(report(response)).toContain('Hpair : P /\\ P')
})

it('accepts both a complete hypothesis interval and one starting at the first declaration', () => {
  const response = fixture('trial-failure')
  expect(report(response, { ...view, hypotheses: { start: 1, end: 1 } })).toContain('Showing hypotheses 1-1 only.')
  const whole = report(response, { ...view, hypotheses: { start: 1, end: 100 } })
  expect(whole).not.toContain('Showing hypotheses')
  expect(whole).toContain('[2] HP : P')
})


it('shows a bounded multi-goal overview with an identical shared context once and explicit per-goal differences', () => {
  const response = fixture('trial-failure')
  const state: RocqProofState = { proof: { goals: [1, 2, 3].map(id => ({ id: brandNumber<RocqGoalId>(id), name: null,
    goal: `conclusion_${id}`,
    hypotheses: [{ names: ['x'], type: 'nat', body: null }, { names: ['H'], type: id === 3 ? 'x = 1' : 'x = 0', body: null }],
  })), unfocusedGoals: [], shelvedGoals: [], givenUpGoals: [] } }
  response.initialState = state; response.lastSuccessfulState = state; response.changes = []
  const text = report(response, { ...view, goal: null })
  expect(text).toContain('Goals 1-3/3:')
  for (const id of [1, 2, 3]) expect(text).toContain(`conclusion_${id}`)
  expect(text.match(/x : nat/g)).toHaveLength(1)
  expect(text).toContain('Goal 3 additional context:')
  expect(text).toContain('[2] H : x = 1')
  const selection = report(response, { ...view, goal: null, goals: { start: 2, end: 3 } })
  expect(selection).not.toContain('conclusion_1')
  expect(selection).toContain('conclusion_2')
  expect(selection).toContain('conclusion_3')
  state.proof!.goals[0]!.goal = '🧪'.repeat(20_000)
  const long = report(response, { ...view, goal: null })
  expect(Array.from(long).length).toBeLessThanOrEqual(4_000)
  expect(long).toContain('[select goal=1]')
  expect(long).toContain('conclusion_3')
})

it('keeps result references and original timing within the smallest report budget', () => {
  const response = fixture('trial-failure')
  if (response.status !== 'error') throw new Error('Expected failed trial')
  response.error.message = '🧪'.repeat(20_000)
  const text = renderTrial(response, view, 512, { result: 'a'.repeat(64), read: true })
  expect(Array.from(text).length).toBeLessThanOrEqual(512)
  expect(text).toContain('not re-executed')
  expect(text).toContain('Result: ' + 'a'.repeat(64))
  expect(text).toContain('Original trial elapsed:')
})


it('keeps independent goal contexts separate and supports empty or shorter contexts', () => {
  const response = fixture('trial-failure')
  const state: RocqProofState = { proof: { goals: [1, 2].map(id => ({ id: brandNumber<RocqGoalId>(id), name: null,
    goal: `G${id}`, hypotheses: id === 1 ? [{ names: ['x'], type: 'nat', body: null }] : [],
  })), unfocusedGoals: [], shelvedGoals: [], givenUpGoals: [] } }
  response.initialState = state; response.lastSuccessfulState = state; response.changes = []
  const text = report(response, { ...view, goal: null })
  expect(text).not.toContain('Shared context:')
  expect(text).toContain('Goal 1 additional context:')
  expect(text).not.toContain('Goal 2 additional context:')
  state.proof!.goals[0]!.hypotheses = []
  expect(report(response, { ...view, goal: null })).toContain('Context: 0 hypothesis(es).')
})
