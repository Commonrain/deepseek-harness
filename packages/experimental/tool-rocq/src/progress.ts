/** Bounded JSON-line transport and last confirmed observations for a native trial. */
import { readTrialProgress } from './protocol.ts'
import type { RocqProofState, RocqTrialProgress } from './protocol.ts'
import { renderObservedState } from './render.ts'

type Sentence = Extract<RocqTrialProgress, { event: 'started' | 'completed' }>

function describe(sentence: Sentence, textLimit: number): string {
  const { position, candidateStart } = sentence
  const line = candidateStart ? position.line - candidateStart.line + 1 : position.line
  const column = candidateStart && line === 1 ? position.column - candidateStart.column + 1 : position.column
  const characters = Array.from(sentence.text?.replace(/\s+/gu, ' ').trim() ?? '')
  const text = characters.length > textLimit ? `${characters.slice(0, textLimit).join('')}…` : characters.join('')
  return `${sentence.phase} line ${line}, column ${column}${text ? ` (${text})` : ''}`
}

/** Holds at most one unfinished frame and the latest observations for one trial at a time. */
export class RocqTrialFrames {
  private parts: Buffer[] = []
  private bytes = 0
  private phase: RocqTrialProgress['phase'] = 'setup'
  private started: Sentence | undefined
  private completed: Sentence | undefined
  private state: RocqProofState | undefined
  private seen = false

  /** @param maxBytes - Maximum byte length of an individual protocol line. */
  constructor(private readonly maxBytes: number) {}

  /** Discard observations when starting another request on the same worker. */
  reset(): void {
    this.phase = 'setup'
    this.started = undefined
    this.completed = undefined
    this.state = undefined
    this.seen = false
  }

  /**
   * Decode complete lines, retaining only the newest progress and an unfinished line.
   * @param chunk - Bytes read from the native protocol pipe.
   * @param receive - Receives complete greetings and terminal replies unchanged.
   * @throws On oversized or malformed frames.
   */
  push(chunk: Buffer, receive: (text: string) => void): void {
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(10, start)
      const end = newline === -1 ? chunk.length : newline
      const part = chunk.subarray(start, end)
      this.bytes += part.length
      if (this.bytes > this.maxBytes) throw new RangeError(`The native response exceeded ${this.maxBytes} bytes.`)
      this.parts.push(part)
      if (newline === -1) break
      const text = Buffer.concat(this.parts, this.bytes).toString('utf8')
      this.parts = []
      this.bytes = 0
      start = end + 1
      const value: unknown = JSON.parse(text)
      const event = readTrialProgress(value)
      if (event) this.observe(event)
      else receive(text)
    }
  }

  private observe(event: RocqTrialProgress): void {
    this.seen = true
    this.phase = event.phase
    switch (event.event) {
      case 'phase':
        this.started = undefined
        this.state = event.state ?? undefined
        break
      case 'started':
        this.started = event
        break
      case 'completed':
        this.started = undefined
        this.completed = event
        this.state = event.state ?? undefined
        break
    }
  }

  /**
   * Describe only fully received progress at the deadline. The output carries no executable state.
   * @param timeoutMs - Wall time allowed by the owner of the native trial.
   * @param maxChars - Maximum Unicode characters in the report.
   * @returns The timeout diagnostic including confirmed positions and available proof state.
   */
  timeout(timeoutMs: number, maxChars: number): string {
    const lines = [`rocq_try exceeded ${timeoutMs} ms.`]
    const textLimit = Math.floor(maxChars / 6)
    if (this.seen) lines.push(`Last observed phase: ${this.phase}.`)
    if (this.started) lines.push(`Last sentence observed in progress: ${describe(this.started, textLimit)}.`)
    if (this.completed) lines.push(`Last completed sentence: ${describe(this.completed, textLimit)}.`)
    if (this.state) lines.push(`Last confirmed proof state:\n${renderObservedState(this.state)}`)
    else lines.push('Last confirmed proof state unavailable.')
    const text = Array.from(lines.join('\n'))
    const suffix = '\n[Timeout feedback truncated.]'
    return text.length <= maxChars ? text.join('') : text.slice(0, maxChars - suffix.length).join('') + suffix
  }
}
