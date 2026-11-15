/** Printed proof transitions and refusal of inconsistent process histories. */
import { describe, expect, it } from 'vitest'
import { parseResponse } from '../src/protocol.ts'
import { renderResponse } from '../src/render.ts'

type Group = 'goals' | 'unfocusedGoals' | 'shelvedGoals' | 'givenUpGoals'
type Hypothesis = { names: string[]; type: string; body: string | null }
type Goal = { id: number; name: string | null; goal: string; hypotheses: Hypothesis[] }
type State = { proof: Record<Group, Goal[]> | null }
const goal = (id: number, properties: Partial<Goal> = {}): Goal => ({ id, name: null, goal: 'P', hypotheses: [], ...properties })
const hyp = (name: string, type = 'P', body: string | null = null): Hypothesis => ({ names: [name], type, body })
const named = (value: Hypothesis) => ({ name: value.names[0], type: value.type, body: value.body })
const state = (goals: Goal[], others: Partial<Record<Group, Goal[]>> = {}): State =>
  ({ proof: { goals, unfocusedGoals: [], shelvedGoals: [], givenUpGoals: [], ...others } })
const order = (value: State) => value.proof === null ? null : Object.fromEntries(
  Object.entries(value.proof).map(([group, goals]) => [group, goals.map(goal => goal.id)]),
)
const sentence = { index: 1, text: 'step.', range: { start: { line: 1, column: 1 }, end: { line: 1, column: 6 } } }

function report(before: State, after: State, patch: Record<string, unknown> = {}) {
  const delta = { proofOpened: false, proofClosed: false, added: [], removed: [], updated: [], orderAfter: order(after), ...patch }
  return renderResponse(parseResponse(JSON.stringify({ schemaVersion: 1, status: 'ok', sentence, declaration: null,
    initialState: before, changes: [{ sentence, status: 'ok', delta, diagnostics: [] }], state: after })), 'sentence')
}

describe('proof contexts beyond the initial identity tactic', () => {
  it('shows changed and removed hypotheses, local definitions, names and shelving', () => {
    const keep = hyp('keep')
    const removed = hyp('removed')
    const typedBefore = hyp('typed')
    const typedAfter = hyp('typed', 'Q')
    const definedBefore = hyp('n', 'nat', '0')
    const definedAfter = hyp('n', 'nat', '1')
    const added = hyp('new', 'Q')
    const before = goal(1, { hypotheses: [keep, removed, typedBefore, definedBefore] })
    const after = goal(1, { name: 'main', goal: 'Q', hypotheses: [definedAfter, keep, typedAfter, added] })
    const text = report(state([before]), state([], { shelvedGoals: [after] }), { updated: [{ id: 1,
      name: { before: null, after: 'main' }, goal: { before: 'P', after: 'Q' },
      locations: { before: ['goals'], after: ['shelvedGoals'] },
      hypotheses: { added: [named(added)], removed: [named(removed)],
        updated: [{ before: named(typedBefore), after: named(typedAfter) }, { before: named(definedBefore), after: named(definedAfter) }],
        orderAfter: ['n', 'keep', 'typed', 'new'] },
    }] })
    expect(text).toContain('- Hypothesis removed : P')
    expect(text).toContain('Hypothesis: typed : P → typed : Q')
    expect(text).toContain('Hypothesis: n := 0 : nat → n := 1 : nat')
    expect(text).toContain('+ Hypothesis new : Q')
    expect(text).toContain('Goal name: unnamed → main')
    expect(text).toContain('Active goal → Shelved goal')
    expect(text).toContain('Current state:\nShelved goal 1:\nn := 1 : nat')
  })

  it('shows hypothesis reordering and removal of a goal name', () => {
    const h = hyp('H'), k = hyp('K')
    const before = goal(1, { hypotheses: [h, k] })
    const after = goal(1, { hypotheses: [k, h] })
    expect(report(state([before]), state([after]), { updated: [{ id: 1,
      hypotheses: { added: [], removed: [], updated: [], orderAfter: ['K', 'H'] },
    }] })).toContain('Hypothesis order changed.')
    expect(report(state([goal(1, { name: 'main' })]), state([goal(1)]), {
      updated: [{ id: 1, name: { before: 'main', after: null } }],
    })).toContain('Goal name: main → unnamed')
  })

  it('shows multiple goals with independent updates and focus categories', () => {
    const a = goal(1), b = goal(2), c = goal(3, { goal: 'Q' })
    const changed = goal(1, { goal: 'R' })
    const text = report(state([a, b]), state([b], { givenUpGoals: [changed], unfocusedGoals: [c] }), {
      added: [{ ...c, locations: ['unfocusedGoals'] }],
      updated: [{ id: 1, goal: { before: 'P', after: 'R' }, locations: { before: ['goals'], after: ['givenUpGoals'] } }],
    })
    expect(text).toContain('Goal R:\n- Goal: P\n+ Goal: R\nActive goal → Given-up goal')
    expect(text).toContain('Unfocused goal 2:\n⊢ Q')
    expect(text).toContain('Given-up goal 3:\n⊢ R')
    expect(report(state([a, b]), state([changed, b]), {
      updated: [{ id: 1, goal: { before: 'P', after: 'R' } }],
    })).toContain('Goal R:')
  })

  it('shows new goal contexts when a tactic splits a goal', () => {
    const a = goal(1), b = goal(2, { hypotheses: [hyp('H')] }), c = goal(3)
    const text = report(state([a]), state([b, c]), {
      removed: [{ ...a, locations: ['goals'] }],
      added: [{ ...b, locations: ['goals'] }, { ...c, locations: ['goals'] }],
    })
    expect(text).toContain('+ Goal P\n  H : P')
  })

  it('distinguishes open proofs with zero goals, unfocused goals and focus-only changes', () => {
    const a = goal(1)
    expect(report(state([]), state([]))).toContain('Proof is open with no remaining goals.')
    expect(report(state([a]), state([], { unfocusedGoals: [a] }), {
      updated: [{ id: 1, locations: { before: ['goals'], after: ['unfocusedGoals'] } }],
    })).toContain('Active goal → Unfocused goal')
    expect(report(state([a]), state([a], { unfocusedGoals: [a] }), {
      updated: [{ id: 1, locations: { before: ['goals'], after: ['goals', 'unfocusedGoals'] } }],
    })).toContain('Goal order, hypothesis order, or focus changed.')
  })
})

describe('inconsistent native histories', () => {
  const a = goal(1)
  it.each([
    [{ removed: [{ ...goal(2), locations: ['goals'] }] }, /absent/],
    [{ added: [{ ...a, locations: ['goals'] }] }, /existing/],
    [{ orderAfter: null }, /remaining goal/],
    [{ updated: [{ id: 1, locations: { before: ['goals'], after: [] } }] }, /membership/],
    [{ updated: [{ id: 1, hypotheses: { added: [], removed: [], updated: [], orderAfter: ['missing'] } }] }, /missing hypothesis/],
  ])('refuses a delta that cannot be applied (%j)', (patch, error) => {
    expect(() => report(state([a]), state([a]), patch)).toThrow(error)
  })

  it('reports pre-target failures and initialization failures without inventing a current state', () => {
    const common = { schemaVersion: 1, status: 'error', state: null }
    const failed = { ...common, initialState: state([]),
      error: { code: 'EXECUTION_FAILED', message: 'Prefix failed.', details: { sentence } } }
    const text = renderResponse(parseResponse(JSON.stringify(failed)), 'prefix')
    expect(text).toContain('Execution failed: step.')
    expect(text).toContain('State at the requested position is unavailable')
    const unavailable = renderResponse(parseResponse(JSON.stringify({ ...common,
      error: { code: 'FILE_ERROR', message: 'File could not be opened.' } })), 'sentence')
    expect(unavailable).not.toContain('Initial state:')
    expect(unavailable).not.toContain('Last valid state before error:')
    expect(unavailable).toContain('File could not be opened.')
  })

  it('ignores empty diagnostics without dropping a useful warning', () => {
    const response = { schemaVersion: 1, status: 'ok', sentence, declaration: null, state: state([]),
      diagnostics: [{ severity: 'warning', message: '' }, { severity: 'warning', message: 'Warning.' }] }
    expect(renderResponse(parseResponse(JSON.stringify(response)), 'none')).toContain('Warning.\nCurrent state:')
  })
})
