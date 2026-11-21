/** Snapshot retention never replays code and isolates references by calling agent. */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { RocqResults } from '../src/results.ts'
import { parseTrialResponse } from '../src/protocol.ts'

const candidate = { file: '/work/A.v', line: 3, column: 5, code: 'intros P HP.' }

function response() {
  const result = parseTrialResponse(readFileSync(new URL('./fixtures/trial-success.json', import.meta.url), 'utf8'))
  if (!('operation' in result)) throw new Error('Expected trial')
  return result
}

describe('retained trial results', () => {
  it('isolates equal references between agents and invalidates all references on disposal', () => {
    const store = new RocqResults(4, 100)
    const owner = {}, other = {}, data = response()
    const id = store.retain(owner, data, candidate, 'A.v')
    expect(() => store.read(other, id)).toThrow('unavailable')
    expect(store.retain(owner, data, candidate, 'A.v')).toBe(id)
    expect(store.retain(other, data, candidate, 'A.v')).toBe(id)
    expect(store.read(owner, id).response).toBe(data)
    expect(store.read(other, id).response).toBe(data)
    store.clear()
    expect(() => store.read(owner, id)).toThrow('unavailable')
  })

  it('expires idle snapshots and evicts the least recently read snapshot at capacity', () => {
    let now = 0
    const store = new RocqResults(2, 100, () => now), owner = {}
    const first = store.retain(owner, response(), candidate, 'A.v')
    const second = store.retain(owner, response(), { ...candidate, code: '(* second *) ' + candidate.code }, 'A.v')
    now = 50
    store.read(owner, first)
    const third = store.retain(owner, response(), { ...candidate, file: '/work/B.v' }, 'B.v')
    expect(() => store.read(owner, second)).toThrow('unavailable')
    now = 100
    expect(store.read(owner, third).id).toBe(third)
    expect(store.read(owner, third).candidate?.file).toBe('/work/B.v')
    now = 150
    expect(() => store.read(owner, first)).toThrow('unavailable')
    now = 200
    expect(() => store.read(owner, third)).toThrow('unavailable')
  })
})
