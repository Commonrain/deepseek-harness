/** Trial reports preserve partial progress without conflating it with proof completion. */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseTrialResponse } from '../src/protocol.ts'
import { renderTrial } from '../src/render.ts'

function fixture(name = 'trial-success') {
  const response = parseTrialResponse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'))
  if (!('operation' in response)) throw new Error('Expected a trial fixture')
  return response
}

describe('trial protocol and rendering', () => {
  it('renders a proof that is still open without claiming completion', () => {
    const report = renderTrial(fixture())
    expect(report).toContain('Proof is open with no remaining goals.')
    expect(report).toContain('Final compilation is still required.')
  })

  it('renders syntax-error positions relative to candidate code', () => {
    const response = fixture('trial-failure')
    if (response.status !== 'error') throw new Error('Expected rejected candidate')
    response.error.details = { range: { start: { line: response.candidateStart.line + 1, column: 4 },
      end: { line: response.candidateStart.line + 1, column: 6 } } }
    const report = renderTrial(response)
    expect(report).toContain('Candidate failed at line 2, column 4.')
    expect(report).toContain('Last valid state before error:')
  })

  it('rejects deltas inconsistent with the last trusted state', () => {
    const response = fixture()
    response.state = response.initialState
    expect(() => renderTrial(response)).toThrow('Trial deltas')
  })

  it('handles an empty history and EOF anchor', () => {
    const response = fixture()
    response.anchor = null
    response.changes = []
    response.state = response.initialState
    expect(renderTrial(response)).toContain('Initial state:')
  })

  it('accepts generic initialization errors and rejects old or malformed successes', () => {
    expect(parseTrialResponse('{"schemaVersion":1,"status":"error","state":null,"error":{"code":"TIMEOUT","message":"expired"}}'))
      .toMatchObject({ status: 'error', error: { code: 'TIMEOUT' } })
    const old = readFileSync(new URL('./fixtures/identity-sentence.json', import.meta.url), 'utf8')
    expect(() => parseTrialResponse(old)).toThrow('does not support rocq_try')
    expect(() => parseTrialResponse('{"operation":"try","status":"ok"}')).toThrow()
  })
  it('preserves candidate notices and errors without source positions', () => {
    const response = fixture('trial-failure')
    if (response.status !== 'error') throw new Error('Expected rejection')
    response.changes[0]!.diagnostics.push({ severity: 'notice', message: 'trial feedback' })
    response.error.details = {}
    const report = renderTrial(response)
    expect(report).toContain('notice: trial feedback')
    expect(report).not.toContain('Candidate failed at line')
    expect(report).toContain('Last valid state before error:')
  })

})
