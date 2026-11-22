/** Compact model reports from validated native proof snapshots and deltas. */

import type { RocqBackendResponse, RocqDelta, RocqGoal, RocqGoalId, RocqProofState, RocqTrialResponse } from './protocol.ts'

type Group = keyof NonNullable<RocqProofState['proof']>
type Entry = { goal: RocqGoal; locations: Group[] }
const GROUPS = ['goals', 'unfocusedGoals', 'shelvedGoals', 'givenUpGoals'] as const
const LABELS: Record<Group, string> = { goals: 'Active goal', unfocusedGoals: 'Unfocused goal', shelvedGoals: 'Shelved goal', givenUpGoals: 'Given-up goal' }

/** History modes accepted by the model tool and native CLI. */
export type RocqChanges = 'none' | 'sentence' | 'prefix'

function expanded(goal: RocqGoal): RocqGoal {
  return { ...goal, hypotheses: goal.hypotheses.flatMap(hyp => hyp.names.map(name => ({ ...hyp, names: [name] }))) }
}

function entries(state: RocqProofState): Map<RocqGoalId, Entry> {
  const result = new Map<RocqGoalId, Entry>()
  if (state.proof === null) return result
  for (const location of GROUPS) for (const goal of state.proof[location]) {
    const current = result.get(goal.id)
    if (current) current.locations.push(location)
    else result.set(goal.id, { goal: expanded(goal), locations: [location] })
  }
  return result
}

function requireEntry(map: Map<RocqGoalId, Entry>, id: RocqGoalId): Entry {
  const entry = map.get(id)
  if (!entry) throw new Error('Native delta references a goal absent from the preceding state; rebuild ProofStateDiff.')
  return entry
}

function applyDelta(before: RocqProofState, delta: RocqDelta): RocqProofState {
  const map = entries(before)
  for (const goal of delta.removed) {
    requireEntry(map, goal.id)
    map.delete(goal.id)
  }
  for (const goal of delta.added) {
    if (map.has(goal.id)) throw new Error('Native delta adds an existing goal.')
    map.set(goal.id, { goal: expanded(goal), locations: goal.locations })
  }
  for (const update of delta.updated) {
    const entry = requireEntry(map, update.id)
    if (update.name) entry.goal.name = update.name.after
    if (update.goal) entry.goal.goal = update.goal.after
    if (update.locations) entry.locations = update.locations.after
    if (update.hypotheses) {
      const patch = update.hypotheses
      const hyps = new Map(entry.goal.hypotheses.map(hyp => [hyp.names.join(''), hyp]))
      for (const hyp of patch.removed) hyps.delete(hyp.name)
      for (const hyp of [...patch.added, ...patch.updated.map(change => change.after)]) {
        hyps.set(hyp.name, { names: [hyp.name], type: hyp.type, body: hyp.body })
      }
      entry.goal.hypotheses = patch.orderAfter.map((name) => {
        const hyp = hyps.get(name)
        if (!hyp) throw new Error('Native delta hypothesis order references a missing hypothesis.')
        return hyp
      })
    }
  }
  const order = delta.orderAfter
  if (order === null) {
    if (map.size !== 0) throw new Error('Native delta closes a proof with remaining goal entries.')
    return { proof: null }
  }
  const list = (group: Group): RocqGoal[] => order[group].map((id) => {
    const entry = requireEntry(map, id)
    if (!entry.locations.includes(group)) throw new Error('Native delta goal membership disagrees with its order.')
    return entry.goal
  })
  return { proof: { goals: list('goals'), unfocusedGoals: list('unfocusedGoals'), shelvedGoals: list('shelvedGoals'), givenUpGoals: list('givenUpGoals') } }
}

function hypothesis(hyp: RocqGoal['hypotheses'][number]): string {
  return `${hyp.names.join(', ')}${hyp.body === null ? '' : ` := ${hyp.body}`} : ${hyp.type}`
}

function category(entry: Entry): Group {
  return entry.locations.includes('goals') ? 'goals'
    : entry.locations.includes('shelvedGoals') ? 'shelvedGoals'
      : entry.locations.includes('givenUpGoals') ? 'givenUpGoals' : 'unfocusedGoals'
}

function stateLines(state: RocqProofState): string[] {
  if (state.proof === null) return ['No active proof.']
  const all = [...entries(state).values()]
  if (all.length === 0) return ['Proof is open with no remaining goals.']
  const result: string[] = []
  for (const [i, entry] of all.entries()) {
    if (all.length > 1 || category(entry) !== 'goals') result.push(`${LABELS[category(entry)]} ${i + 1}:`)
    result.push(...entry.goal.hypotheses.map(hypothesis), `⊢ ${entry.goal.goal}`)
  }
  return result
}

function observable(state: RocqProofState): string {
  const proof = state.proof
  if (proof === null) return 'null'
  return JSON.stringify(GROUPS.map(group => proof[group].map(goal => ({
    name: goal.name, goal: goal.goal, hypotheses: expanded(goal).hypotheses,
  }))))
}

function goalChanges(before: RocqGoal, after: RocqGoal): string[] {
  const oldHyps = new Map(expanded(before).hypotheses.map(hyp => [hyp.names.join(''), hyp]))
  const newHyps = new Map(expanded(after).hypotheses.map(hyp => [hyp.names.join(''), hyp]))
  const lines: string[] = []
  for (const [name, hyp] of oldHyps) {
    const next = newHyps.get(name)
    if (!next) lines.push(`- Hypothesis ${hypothesis(hyp)}`)
    else if (hyp.type !== next.type || hyp.body !== next.body) lines.push(`Hypothesis: ${hypothesis(hyp)} → ${hypothesis(next)}`)
  }
  for (const [name, hyp] of newHyps) if (!oldHyps.has(name)) lines.push(`+ Hypothesis ${hypothesis(hyp)}`)
  if (before.goal !== after.goal) lines.push(`- Goal: ${before.goal}`, `+ Goal: ${after.goal}`)
  if (before.name !== after.name) lines.push(`Goal name: ${before.name ?? 'unnamed'} → ${after.name ?? 'unnamed'}`)
  if (lines.length === 0 && JSON.stringify([...oldHyps.keys()]) !== JSON.stringify([...newHyps.keys()])) lines.push('Hypothesis order changed.')
  return lines
}

function changesLines(before: RocqProofState, after: RocqProofState, delta: RocqDelta): string[] {
  const oldEntries = entries(before)
  const newEntries = entries(after)
  const oldSingle = oldEntries.size === 1 ? [...oldEntries.values()][0] : undefined
  const newSingle = newEntries.size === 1 ? [...newEntries.values()][0] : undefined
  const lines: string[] = []
  if (delta.proofOpened) lines.push('Proof opened.')
  if (oldSingle && newSingle) {
    lines.push(...goalChanges(oldSingle.goal, newSingle.goal))
    if (category(oldSingle) !== category(newSingle)) lines.push(`${LABELS[category(oldSingle)]} → ${LABELS[category(newSingle)]}`)
  } else {
    for (const entry of delta.removed) lines.push(`- Goal ${entry.goal}`)
    for (const entry of delta.added) {
      lines.push(`+ Goal ${entry.goal}`)
      lines.push(...entry.hypotheses.map(hyp => `  ${hypothesis(hyp)}`))
    }
    for (const update of delta.updated) {
      const previous = requireEntry(oldEntries, update.id)
      const current = requireEntry(newEntries, update.id)
      lines.push(`Goal ${current.goal.goal}:`, ...goalChanges(previous.goal, current.goal))
      if (category(previous) !== category(current)) lines.push(`${LABELS[category(previous)]} → ${LABELS[category(current)]}`)
    }
  }
  if (delta.proofClosed) lines.push('Proof closed.')
  if (lines.length === 0) lines.push('Goal order, hypothesis order, or focus changed.')
  return lines
}

/**
 * Keep Rocq's explanation while removing OCaml stack frames from model prose.
 * @param message - Native diagnostic text.
 * @returns The diagnostic before any backtrace.
 */
export function diagnosticText(message: string): string {
  const backtrace = message.search(/\n(?:Raised at|Called from|Re-raised at|Raised by primitive operation at)\b/)
  return (backtrace < 0 ? message : message.slice(0, backtrace)).trim()
}

/**
 * Format one query as initial state, executed sentences with changes, and current state.
 * @param response - Validated native response.
 * @param mode - Requested amount of history.
 * @returns Plain model-facing text, including the last valid state on execution failure when available, without backend JSON or goal ids.
 * @throws If the native delta stream cannot reconstruct its declared final state.
 */
export function renderResponse(response: RocqBackendResponse, mode: RocqChanges): string {
  const lines: string[] = []
  if (response.declaration) lines.push(`Proposition: ${response.declaration.text}`, '')
  const reported = new Set<string>()
  const diagnostics = (items: readonly { severity: string; message: string }[]): string[] => items
    .filter(item => item.severity === 'warning' || item.severity === 'error')
    .map(item => diagnosticText(item.message))
    .filter((message) => {
      if (!message || reported.has(message)) return false
      reported.add(message)
      return true
    })
  let previous = response.initialState
  let omitted = 0
  if (mode !== 'none' && response.status === 'ok' && (previous === undefined || previous === null || response.changes === undefined)) {
    throw new Error('Native response lacks initialState or changes. Rebuild ProofStateDiff before using rocq_inspect.')
  }
  if (mode !== 'none' && previous) lines.push('Initial state:', ...stateLines(previous), '')
  if (mode !== 'none' && previous) for (const record of response.changes ?? []) {
    const notes = diagnostics(record.diagnostics)
    if (record.status === 'error') {
      lines.push(`Execution failed: ${record.sentence.text}`, ...notes, '')
      break
    }
    const after = applyDelta(previous, record.delta)
    const unchanged = observable(previous) === observable(after)
    if (unchanged && notes.length === 0 && mode === 'prefix') omitted++
    else lines.push(`Executed: ${record.sentence.text}`,
      ...unchanged ? ['Proof state unchanged.'] : changesLines(previous, after, record.delta), ...notes, '')
    previous = after
  }
  if (omitted > 0) lines.push(`Omitted ${omitted} sentence(s) with unchanged proof state.`, '')
  if (response.status === 'error') {
    if (response.error.details?.sentence && !response.changes?.some(record => record.status === 'error')) {
      lines.push(`Execution failed: ${response.error.details.sentence.text}`)
    }
    lines.push(...diagnostics(response.error.details?.diagnostics ?? []), ...diagnostics(response.diagnostics ?? []))
    lines.push(`Error: ${diagnosticText(response.error.message)}`, '')
    if (response.lastSuccessfulState) {
      lines.push('Last valid state before error:', ...stateLines(response.lastSuccessfulState), '')
    }
    lines.push('Current state: State at the requested position is unavailable; execution stopped.')
  } else {
    if (mode === 'none') lines.push(`Sentence: ${response.sentence.text}`, '')
    if (mode !== 'none' && previous && observable(previous) !== observable(response.state)) {
      throw new Error('Native delta stream does not reconstruct the returned proof state.')
    }
    lines.push(...diagnostics(response.diagnostics ?? []), 'Current state:', ...stateLines(response.state))
  }
  return lines.join('\n').trim()
}

/**
 * Render the bounded proof state preceding a confirmed compiler failure.
 * @param state - Valid proof state established by replay up to the failing sentence.
 * @param maxChars - Maximum Unicode character count, including the truncation notice.
 * @returns Model-facing proof context without repeating the compiler diagnostic.
 */
export function renderCompileContext(state: RocqProofState, maxChars: number): string {
  const characters = Array.from(['Proof context before the failing sentence (rocq_inspect):', ...stateLines(state)].join('\n'))
  const notice = '\n[Proof context truncated. Use rocq_inspect for details.]'
  return characters.length <= maxChars ? characters.join('') : characters.slice(0, maxChars - notice.length).join('') + notice
}

/**
 * Print the goals and hypotheses from a completed trial observation.
 * @param state - The latest fully received proof state.
 * @returns Text for the timeout report's proof-state section.
 */
export function renderObservedState(state: RocqProofState): string {
  return stateLines(state).join('\n')
}

/** Inclusive one-based candidate-sentence or local-hypothesis interval. */
export interface RocqRange {
  readonly start: number
  readonly end: number
}

/** Resolved selection for one bounded candidate report. */
export interface RocqTrialView {
  /** Optional candidate sentences whose changes should be printed. */
  readonly steps: RocqRange | null
  /** One-based goal in active, unfocused, shelved, then given-up order, without duplicates. */
  readonly goal: number | null
  /** Optional goal interval; null goal without an interval selects all remaining goals. */
  readonly goals?: RocqRange | null
  /** Optional local hypotheses of the selected final goal. */
  readonly hypotheses: RocqRange | null
}

function compactContext(goal: RocqGoal, range: RocqRange | null): string[] {
  const hyps = expanded(goal).hypotheses
  const start = range ? range.start - 1 : 0
  const end = range ? range.end : hyps.length
  const groups: { first: number; last: number; hyp: RocqGoal['hypotheses'][number] }[] = []
  for (const [offset, hyp] of hyps.slice(start, end).entries()) {
    const previous = groups.at(-1)
    if (previous && previous.hyp.type === hyp.type && previous.hyp.body === hyp.body) {
      previous.last = start + offset + 1
      previous.hyp.names.push(...hyp.names)
    } else groups.push({ first: start + offset + 1, last: start + offset + 1, hyp: { ...hyp, names: [...hyp.names] } })
  }
  if (range && start >= hyps.length) return [`Context: ${hyps.length} hypothesis(es).`,
    `Requested hypotheses ${range.start}-${range.end} are outside this context.`]
  return [`Context: ${hyps.length} hypothesis(es).`, ...groups.map(({ first, last, hyp }) =>
    `[${first === last ? first : `${first}-${last}`}] ${hypothesis(hyp)}`),
  ...range && (start > 0 || end < hyps.length) ? [`Showing hypotheses ${range.start}-${Math.min(end, hyps.length)} only.`] : []]
}

function finalEnvironment(state: RocqProofState, view: RocqTrialView, maxReportChars: number): string[] {
  if (state.proof === null) return ['No active proof.']
  const goals = [...entries(state).values()]
  if (goals.length === 0) return ['Proof is open with no remaining goals.']
  const count = (group: Group): number => goals.filter(entry => category(entry) === group).length
  const lines = [`Remaining goals: ${goals.length} (active: ${count('goals')}; unfocused: ${count('unfocusedGoals')}; ` +
    `shelved: ${count('shelvedGoals')}; given-up: ${count('givenUpGoals')}).`]
  if (view.steps) return lines
  const start = view.goal ?? view.goals?.start ?? 1
  const end = view.goal ?? view.goals?.end ?? goals.length
  const selected = goals.slice(start - 1, end)
  const firstEntry = selected[0]
  if (!firstEntry) return [...lines, `Goal ${start} is unavailable; select goal between 1 and ${goals.length}.`]
  if (selected.length === 1) return [...lines, `Goal ${start}/${goals.length} (${LABELS[category(firstEntry)].toLowerCase()}):`,
    ...view.hypotheses ? ['Conclusion omitted while paging hypotheses.'] : [`⊢ ${firstEntry.goal.goal}`],
    ...compactContext(firstEntry.goal, view.hypotheses)]
  // Share only an identical ordered prefix so dependencies and hypothesis indices remain meaningful.
  const first = firstEntry.goal
  let shared = 0
  for (const [index, hyp] of first.hypotheses.entries()) {
    if (!selected.every((entry) => {
      const other = entry.goal.hypotheses[index]
      return other !== undefined && hypothesis(other) === hypothesis(hyp)
    })) break
    shared++
  }
  const goalBudget = Math.max(40, Math.floor(maxReportChars / (2 * selected.length)))
  const conclusion = (entry: Entry, index: number): string => {
    const text = Array.from(entry.goal.goal)
    return text.length <= goalBudget ? entry.goal.goal : text.slice(0, goalBudget).join('') + ` … [select goal=${start + index}]`
  }
  lines.push(`Goals ${start}-${Math.min(end, goals.length)}/${goals.length}:`,
    ...selected.map((entry, index) => `Goal ${start + index} (${LABELS[category(entry)].toLowerCase()}): ⊢ ${conclusion(entry, index)}`))
  if (shared) lines.push('Shared context:', ...compactContext(first, { start: 1, end: shared }))
  for (const [index, entry] of selected.entries()) {
    const length = entry.goal.hypotheses.length
    if (length > shared) lines.push(`Goal ${start + index} additional context:`,
      ...compactContext(entry.goal, { start: shared + 1, end: length }))
  }
  if (!shared && selected.every(entry => entry.goal.hypotheses.length === 0)) lines.push('Context: 0 hypothesis(es).')
  return lines
}

function compactGoalChanges(before: RocqGoal, after: RocqGoal, printGoal: (text: string) => string): string[] {
  const old = new Map(expanded(before).hypotheses.map(hyp => [hyp.names.join(''), hyp]))
  const next = new Map(expanded(after).hypotheses.map(hyp => [hyp.names.join(''), hyp]))
  const lines: string[] = []
  for (const [name, hyp] of old) {
    const value = next.get(name)
    if (!value) lines.push(`- Hypothesis ${name}`)
    else if (value.type !== hyp.type || value.body !== hyp.body) lines.push(`Hypothesis ${hypothesis(value)}`)
  }
  for (const [name, hyp] of next) if (!old.has(name)) lines.push(`+ Hypothesis ${hypothesis(hyp)}`)
  if (before.goal !== after.goal) lines.push(printGoal(after.goal))
  return lines
}

function compactChanges(before: RocqProofState, after: RocqProofState, delta: RocqDelta,
  printGoal: (text: string) => string): string[] {
  const old = entries(before), next = entries(after)
  const lines: string[] = []
  if (delta.proofOpened) lines.push('Proof opened.')
  const oldSingle = old.size === 1 ? [...old.values()][0] : undefined
  const nextSingle = next.size === 1 ? [...next.values()][0] : undefined
  if (oldSingle && nextSingle) {
    lines.push(...compactGoalChanges(oldSingle.goal, nextSingle.goal, printGoal))
  } else {
    if (delta.removed.length) lines.push(`Removed ${delta.removed.length} goal(s).`)
    const known = new Set([...old.values()].flatMap(entry => entry.goal.hypotheses.map(hypothesis)))
    for (const goal of delta.added) {
      lines.push(printGoal(goal.goal))
      for (const hyp of expanded(goal).hypotheses) {
        const text = hypothesis(hyp)
        if (!known.has(text)) lines.push(`+ Hypothesis ${text}`)
        known.add(text)
      }
    }
    for (const update of delta.updated) {
      const previous = requireEntry(old, update.id), current = requireEntry(next, update.id)
      lines.push(...compactGoalChanges(previous.goal, current.goal, printGoal))
    }
  }
  if (delta.proofClosed) lines.push('Proof closed.')
  return lines.length ? lines : ['No goal or hypothesis changes; order or focus may have changed.']
}

/**
 * Render the final proof environment and optional candidate-sentence changes within one report budget.
 * @param response - Validated trial response.
 * @param view - Resolved goal, local-hypothesis interval, and optional candidate-sentence interval.
 * @param maxReportChars - Complete report limit in Unicode characters, at least 512.
 * @param snapshot - Retained result reference, frozen-view mode, and candidate-text availability.
 * @returns Bounded state, diagnostics and selected deltas, without unselected intermediate states; truncation is explicit.
 * @throws If the candidate deltas disagree with the last trusted state.
 */
export function renderTrial(
  response: RocqTrialResponse, view: RocqTrialView, maxReportChars: number,
  snapshot?: { result: string; read: boolean; hasCandidate?: boolean },
): string {
  const prefixFailed = response.status === 'error' && response.error.phase === 'prefix'
  const lines = [prefixFailed ? 'Prefix failed; candidate was not executed.' : snapshot?.read
    ? 'Frozen trial result; candidate was not re-executed. Source may have changed.' : 'Candidate trial; source edits were not applied.',
  ...snapshot ? [`Source version: ${JSON.stringify(Array.from(response.sourceVersion).slice(0, 64).join(''))}.`] : []]
  const current = response.status === 'ok' ? response.state : response.lastSuccessfulState
  const selectedGoal = [...entries(current).values()][(view.goal ?? view.goals?.start ?? 1) - 1]
  const contextPrefix = !view.steps && !view.hypotheses && selectedGoal
    ? ['In environment', ...selectedGoal.goal.hypotheses.map(hypothesis), ''].join('\n') : null
  const diagnostic = (message: string): string => {
    const text = diagnosticText(message)
    return contextPrefix && text.startsWith(contextPrefix)
      ? text.slice(contextPrefix.length) + '\n(Local hypotheses shown in the final environment.)' : text
  }
  const printedGoals = new Map<string, string>()
  let traceStep = 0
  const printGoal = (text: string): string => {
    const reference = printedGoals.get(text)
    if (reference) return `Goal: same as ${reference}.`
    printedGoals.set(text, `step ${traceStep}`)
    return `Goal: ${text}`
  }
  let previous = response.initialState
  let executed = 0
  const trace: string[] = []
  const notes = new Set<string>()
  for (const [offset, record] of response.changes.entries()) {
    if (record.status === 'error') break
    const after = applyDelta(previous, record.delta)
    const index = offset + 1
    if (view.steps && index >= view.steps.start && index <= view.steps.end) {
      traceStep = index
      trace.push(`[${index}] ${record.sentence.text}`, ...compactChanges(previous, after, record.delta, printGoal))
    }
    for (const item of record.diagnostics) {
      if (item.severity === 'warning' || item.severity === 'error') notes.add(`${item.severity}: ${diagnosticText(item.message)}`)
    }
    executed++
    previous = after
  }
  if (observable(previous) !== observable(current)) throw new Error('Trial deltas do not reconstruct the last valid state.')
  if (!prefixFailed) lines.push(`Candidate ${response.status === 'ok' ? 'accepted' : 'rejected'}; executed ${executed} sentence(s).`)
  if (response.status === 'error') {
    const failure = response.error
    const location = failure.details.sentence?.range.start ?? failure.details.range?.start
    if (location) {
      const line = prefixFailed ? location.line : location.line - response.candidateStart.line + 1
      const column = !prefixFailed && line === 1 ? location.column - response.candidateStart.column + 1 : location.column
      lines.push(`${prefixFailed ? 'Prefix' : 'Candidate'} failed at line ${line}, column ${column}.`)
    }
    if (failure.details.sentence) lines.push(`Execution failed: ${failure.details.sentence.text}`)
    lines.push(`Error: ${diagnostic(failure.message)}`,
      ...(failure.details.diagnostics ?? []).map(item => `${item.severity}: ${diagnostic(item.message)}`))
  }
  lines.push(response.status === 'ok' ? 'State after candidate:' : 'Last valid state before error:',
    ...finalEnvironment(current, view, maxReportChars), ...notes)
  if (view.steps) lines.push(`Candidate steps ${view.steps.start}-${view.steps.end}:`,
    ...trace.length ? trace : ['No successful candidate sentences were reached in this interval.'])
  const footer = ['Source unchanged; prover state discarded.',
    ...response.cache === undefined ? [] : [`Prefix cache: ${response.cache}.`],
    ...snapshot ? [`Result: ${snapshot.result}`] : [],
    `${snapshot?.read ? 'Original trial elapsed' : 'Elapsed'}: ${response.timing.totalSeconds.toFixed(3)} s (prefix ${response.timing.prefixSeconds.toFixed(3)} s; ` +
    `candidate ${response.timing.candidateSeconds.toFixed(3)} s).`,
    'Read result with goals={start,end}, goal=N, hypotheses={start,end} or steps={start,end}.',
    ...snapshot?.hasCandidate && !snapshot.read ? ['Revise with base and append or replace.',
      ...response.status === 'ok' ? ['Save the accepted candidate with rocq_apply and compile.'] : []] : []].join('\n')
  const body = lines.join('\n').trim()
  const characters = Array.from(body)
  const available = maxReportChars - Array.from(footer).length - 1
  const marker = '\n[Report truncated; select goals, hypotheses or steps.]'
  return (characters.length <= available ? body : characters.slice(0, available - marker.length).join('') + marker) + '\n' + footer
}
