/** Model-visible proof reports from real native response fixtures. */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { renderLookup } from '../src/lookup.ts'
import { parseResponse } from '../src/protocol.ts'
import { diagnosticText, renderResponse } from '../src/render.ts'

const fixture = (name: string) => parseResponse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'))

it('leads with usable references and labels declarations found outside the active environment', () => {
  const declaration = { signature: 'True', arguments: null, source: null, module: null }
  const report = renderLookup({
    schemaVersion: 1, operation: 'lookup', status: 'ok', sourceVersion: 'md5:fixture',
    environmentError: null, sourceSearch: 'declarations', limited: false,
    matches: [
      { ...declaration, name: 'Library.Main.shared', reference: 'Main.shared', availability: 'available' },
      { ...declaration, name: 'Library.Other.shared', reference: 'Library.Other.shared', availability: 'available' },
      { ...declaration, name: 'Library.External.shared', reference: null, availability: 'requires-import', signature: null, module: 'Library.External' },
      { ...declaration, name: 'Library.Unbuilt.shared', reference: null, availability: 'source-only', signature: null },
    ],
  }, { scope: 'project' }, 4000)
  expect(report.split('\n\n').slice(0, 4)).toEqual([
    'Use: Main.shared\nDeclaration: Library.Main.shared\nTrue',
    'Use: Library.Other.shared\nTrue',
    'Library.External.shared — Compiled source match. Load the module before use\nModule to require: Library.External',
    'Library.Unbuilt.shared — Source declaration. Availability is unverified',
  ])
})

describe('compact Rocq proof reports', () => {
  it('shows only the initial state, executed sentence, observed changes and current state', () => {
    const result = renderResponse(fixture('identity-sentence'), 'sentence')
    expect(result).toMatchInlineSnapshot(`
      "Proposition: Lemma identity : forall P : Prop, P -> P.

      Initial state:
      ⊢ forall P : Prop, P -> P

      Executed: intros P HP.
      + Hypothesis P : Prop
      + Hypothesis HP : P
      - Goal: forall P : Prop, P -> P
      + Goal: P

      Current state:
      P : Prop
      HP : P
      ⊢ P"
    `)
    expect(result).not.toMatch(/schemaVersion|sourceVersion|toolchain|unfocusedGoals|"id"|byte/)
  })

  it('folds unchanged sentences and deduplicates unfocused copies of active goals', () => {
    const result = renderResponse(fixture('identity-prefix'), 'prefix')
    expect(result).toContain('Initial state:\nNo active proof.')
    expect(result).toContain('Executed: Lemma identity : forall P : Prop, P -> P.')
    expect(result).toContain('Omitted 1 sentence(s) with unchanged proof state.')
    expect(result).not.toContain('Executed: Proof.')
    expect(result.match(/⊢ P/g)).toHaveLength(1)
  })

  it('distinguishes closing a proof from merely removing its last goal', () => {
    const result = renderResponse(fixture('identity-closed'), 'prefix')
    expect(result).toContain('Executed: exact HP.\n- Goal P')
    expect(result).toContain('Executed: Qed.\nProof closed.')
    expect(result).toContain('Current state:\nNo active proof.')
    expect(result).not.toContain('identity is defined')
  })

  it('shows the selected sentence even when it leaves the proof state unchanged', () => {
    const good = fixture('identity-prefix')
    if (good.status !== 'ok' || !good.changes) throw new Error('Expected prefix fixture')
    const opening = good.changes[0]
    const unchanged = good.changes[1]
    if (!opening || opening.status !== 'ok' || !unchanged) throw new Error('Expected opening and Proof sentences')
    const state = { proof: { goals: opening.delta.added.filter(goal => goal.locations.includes('goals')),
      unfocusedGoals: opening.delta.added.filter(goal => goal.locations.includes('unfocusedGoals')),
      shelvedGoals: [], givenUpGoals: [] } }
    const response = parseResponse(JSON.stringify({ ...good, initialState: state, state, changes: [unchanged] }))
    const result = renderResponse(response, 'sentence')
    expect(result).toContain('Executed: Proof.\nProof state unchanged.')
    expect(result).not.toContain('Omitted')
  })

  it('uses the current state alone when changes are not requested', () => {
    const result = renderResponse(fixture('identity-sentence'), 'none')
    expect(result).toContain('Sentence: intros P HP.')
    expect(result).not.toContain('Initial state:')
    expect(result).not.toContain('+ Hypothesis')
    expect(result).toContain('Current state:\nP : Prop\nHP : P\n⊢ P')
  })

  it('keeps the failing sentence and explanation while refusing an untrusted current state', () => {
    const good = fixture('identity-prefix')
    if (good.status !== 'ok') throw new Error('Expected success fixture')
    const error = { severity: 'error', message: 'The term 0 has type nat; expected P.\nRaised at fixture.ml:1\nCalled from internal' }
    const failure = parseResponse(JSON.stringify({ ...good, status: 'error', state: null,
      diagnostics: [error], changes: [...good.changes ?? [], { sentence: { index: 4, text: 'exact 0.', range: good.sentence.range }, status: 'error', delta: null, diagnostics: [error] }],
      error: { code: 'EXECUTION_FAILED', message: 'The prefix failed.', details: { sentence: { ...good.sentence, text: 'exact 0.' }, diagnostics: [error] } },
    }))
    const result = renderResponse(failure, 'prefix')
    expect(result).toContain('Execution failed: exact 0.')
    expect(result.match(/The term 0/g)).toHaveLength(1)
    expect(result).not.toMatch(/Raised at|Called from/)
    expect(result).toContain('Current state: State at the requested position is unavailable')
  })

  it.each(['none', 'sentence', 'prefix'] as const)('shows the last valid failure context in %s mode', (mode) => {
    const good = fixture('identity-sentence')
    if (good.status !== 'ok') throw new Error('Expected success fixture')
    const response = parseResponse(JSON.stringify({ schemaVersion: 1, status: 'error', state: null,
      declaration: good.declaration, lastSuccessfulState: good.state,
      error: { code: 'EXECUTION_FAILED', message: 'The prefix failed.',
        details: { sentence: { ...good.sentence, text: 'exact 0.' },
          diagnostics: [{ severity: 'error', message: 'Expected P, got nat.' }] } },
    }))
    const text = renderResponse(response, mode)
    expect(text).toContain('Last valid state before error:\nP : Prop\nHP : P\n⊢ P')
    expect(text).toContain('Execution failed: exact 0.')
    expect(text).toContain('Expected P, got nat.')
    expect(text).toContain('Current state: State at the requested position is unavailable')
    expect(text).not.toContain('Current state:\nP : Prop')
  })

  it('rejects missing before-state data from an older native build', () => {
    const good = fixture('identity-sentence')
    const missing = parseResponse(JSON.stringify({ ...good, initialState: undefined }))
    expect(() => renderResponse(missing, 'sentence')).toThrow(/Rebuild ProofStateDiff/)
  })

  it('rejects unsupported or malformed process responses', () => {
    expect(() => parseResponse('not-json')).toThrow()
    expect(() => parseResponse('{"schemaVersion":2,"status":"ok"}')).toThrow()
    expect(() => parseResponse(JSON.stringify({ schemaVersion: 1, status: 'error', state: null,
      lastSuccessfulState: { proof: {} }, error: { code: 'EXECUTION_FAILED', message: 'Prefix failed.' },
    }))).toThrow()
  })

  it('rejects a delta stream which disagrees with the final state', () => {
    const good = fixture('identity-prefix')
    if (good.status !== 'ok') throw new Error('Expected success fixture')
    const mismatch = parseResponse(JSON.stringify({ ...good, state: { proof: null } }))
    expect(() => renderResponse(mismatch, 'prefix')).toThrow(/does not reconstruct/)
  })

  it('retains warnings on unchanged sentences and strips OCaml frames only', () => {
    const good = fixture('identity-prefix')
    if (good.status !== 'ok' || !good.changes) throw new Error('Expected prefix fixture')
    const changes = good.changes.map(record => record.sentence.text === 'Proof.'
      ? { ...record, diagnostics: [{ severity: 'warning', message: 'Check this proof option.' }] } : record)
    const result = renderResponse(parseResponse(JSON.stringify({ ...good, changes })), 'prefix')
    expect(result).toContain('Executed: Proof.')
    expect(result).toContain('Check this proof option.')
    expect(diagnosticText('Line one\nLine two\nCalled from internal')).toBe('Line one\nLine two')
  })
})
