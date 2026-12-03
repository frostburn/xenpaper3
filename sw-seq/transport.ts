import { mmod } from 'xen-dev-utils/fraction'

const round = Math.round

type ParametricEvent = {
  id: number
  callback: (time: number) => void
  when: number
}

/** Releases a scheduled note and returns the time at which its audio tail is silent. */
export type NoteOff = (time: number) => number

export type ParametricNote = {
  /** Starts the note and returns its matching release callback. */
  noteOn: (time: number) => NoteOff
  when: number
  duration: number
}

type ParametricNoteHandle = ParametricNote & {
  id: number
}

type TransportEvent = {
  id: number
  callback: () => void
  when: number
}

type TimeoutHandle = ReturnType<typeof setTimeout>

export type TransportOptions = {
  interval?: number
  lookAhead?: number
  useSetTimeoutFallback?: boolean
}

const validateTimingOption = (value: number, name: string, minimum: number): void => {
  if (!Number.isFinite(value) || value < minimum)
    throw new RangeError(`${name} must be finite and at least ${minimum}`)
}

function firstNoteAtOrAfter(notes: readonly ParametricNoteHandle[], position: number): number {
  let low = 0
  let high = notes.length
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (notes[middle]!.when < position) low = middle + 1
    else high = middle
  }
  return low
}

/** Look-ahead event scheduler whose public position follows the audible context clock. */
export class Transport extends EventTarget {
  active = false
  loop = false

  // Private times and durations are integral sample positions.
  // "Time" refers to context time; "position" refers to event time.
  private interval: number
  private _lookAhead: number
  private audibleStartTime = NaN
  private startPosition = 0
  private lastTickTime = NaN
  private schedulePosition = 0
  private stoppedPosition = 0
  private endPos = Infinity
  private loopStartPos = 0
  private loopEndPos = 0
  private readonly parametricEventsById = new Map<number, ParametricEvent>()
  private readonly parametricNotesById = new Map<number, ParametricNoteHandle>()
  private notesByTime?: readonly ParametricNoteHandle[]
  private readonly eventsById = new Map<number, TransportEvent>()
  private nextEventId = 1
  private useSetTimeoutFallback: boolean
  private tickTimeout: TimeoutHandle | undefined
  private runId = 0
  private endedDispatched = false

  constructor(
    readonly context: BaseAudioContext,
    options: TransportOptions = {},
  ) {
    super()

    const { interval = 0.1, lookAhead = 0.2, useSetTimeoutFallback = false } = options
    validateTimingOption(interval, 'Transport interval', Number.EPSILON)
    validateTimingOption(lookAhead, 'Transport look-ahead', 0)

    this.interval = Math.max(1, round(interval * context.sampleRate))
    this._lookAhead = Math.max(0, round(lookAhead * context.sampleRate))
    this.useSetTimeoutFallback = useSetTimeoutFallback
  }

  get lookAhead() {
    return this._lookAhead / this.context.sampleRate
  }

  /** Event position at the audible audio clock, not the scheduler's look-ahead horizon. */
  get position() {
    const samples = this.active ? this.clockPosition() : this.stoppedPosition
    return this.normalizePosition(samples) / this.context.sampleRate
  }

  get endTime() {
    return this.endPos / this.context.sampleRate
  }

  set endTime(value: number) {
    if ((value !== Infinity && !Number.isFinite(value)) || value < 0)
      throw new RangeError('Transport end time must be non-negative and finite or Infinity')
    this.endPos = round(value * this.context.sampleRate)
  }

  get loopStart() {
    return this.loopStartPos / this.context.sampleRate
  }

  set loopStart(value: number) {
    if (!Number.isFinite(value)) throw new RangeError('Loop start must be finite')
    this.loopStartPos = round(value * this.context.sampleRate)
  }

  get loopEnd() {
    return this.loopEndPos / this.context.sampleRate
  }

  set loopEnd(value: number) {
    if (!Number.isFinite(value)) throw new RangeError('Loop end must be finite')
    this.loopEndPos = round(value * this.context.sampleRate)
  }

  private get loopLength() {
    return this.loopEndPos - this.loopStartPos
  }

  /** Start at an explicit audio-clock time when replacing an already sounding score. */
  start(offset = 0, audibleTime?: number) {
    if (!Number.isFinite(offset)) throw new RangeError('Transport offset must be finite')
    if (audibleTime !== undefined && !Number.isFinite(audibleTime))
      throw new RangeError('Transport start time must be finite')
    if (this.active) this.stop()
    if (this.tickTimeout !== undefined) clearTimeout(this.tickTimeout)
    this.tickTimeout = undefined

    const runId = ++this.runId
    this.endedDispatched = false
    const now = round(this.context.currentTime * this.context.sampleRate)
    this.audibleStartTime =
      audibleTime === undefined
        ? now + this._lookAhead
        : Math.max(now, round(audibleTime * this.context.sampleRate))
    this.lastTickTime = this.audibleStartTime - this._lookAhead
    this.startPosition = this.normalizePosition(round(offset * this.context.sampleRate))
    this.schedulePosition = this.startPosition
    this.stoppedPosition = this.startPosition
    this.active = true
    this.onInterval(runId)
  }

  /** Audio-clock time for an absolute position in the current, unlooped run. */
  contextTimeAt(position: number): number {
    const samples = round(position * this.context.sampleRate)
    return (this.audibleStartTime + samples - this.startPosition) / this.context.sampleRate
  }

  private clockPosition(): number {
    if (!Number.isFinite(this.audibleStartTime)) return 0
    const contextTime = round(this.context.currentTime * this.context.sampleRate)
    return this.startPosition + Math.max(0, contextTime - this.audibleStartTime)
  }

  private normalizePosition(position: number): number {
    if (this.loop && this.loopLength > 0 && position >= this.loopEndPos) {
      return this.loopStartPos + mmod(position - this.loopStartPos, this.loopLength)
    }
    if (!this.loop && Number.isFinite(this.endPos)) return Math.min(position, this.endPos)
    return position
  }

  private isCurrentRun(runId: number): boolean {
    return runId === this.runId && this.active
  }

  private scheduleTimeout(callback: () => void, time: number) {
    const delay = Math.max(0, (time - this.context.currentTime) * 1000)
    return setTimeout(callback, delay)
  }

  private scheduleTick(runId: number, time: number, completes: boolean): void {
    const scheduledTime = Math.max(time, this.context.currentTime + 1 / this.context.sampleRate)
    const callback = () => {
      if (!this.isCurrentRun(runId)) return
      if (completes) this.finish(runId)
      else this.onInterval(runId)
    }

    if (this.useSetTimeoutFallback) {
      this.tickTimeout = this.scheduleTimeout(() => {
        this.tickTimeout = undefined
        callback()
      }, scheduledTime)
      return
    }

    const ticker = this.context.createConstantSource()
    ticker.addEventListener('ended', callback, { once: true })
    ticker.start(this.context.currentTime)
    ticker.stop(scheduledTime)
  }

  /** Fire the next scheduling interval, wrapping through the active loop when necessary. */
  private onInterval(runId = this.runId) {
    if (!this.isCurrentRun(runId)) return

    let startTime = this.lastTickTime
    let startPos = this.schedulePosition
    const loopLength = this.loopLength
    if (this.loop && loopLength > 0) {
      let endPos = startPos + this.interval
      while (endPos > this.loopEndPos) {
        this.fireInRange(runId, startTime, startPos, this.loopEndPos)
        if (!this.isCurrentRun(runId)) return
        startTime += this.loopEndPos - startPos
        startPos = this.loopStartPos
        endPos -= loopLength
      }
      this.fireInRange(runId, startTime, startPos, endPos)
      if (!this.isCurrentRun(runId)) return
      this.schedulePosition = endPos
      this.lastTickTime += this.interval
      this.scheduleTick(runId, this.lastTickTime / this.context.sampleRate, false)
      return
    }

    const endPos = Math.min(startPos + this.interval, this.endPos)
    this.fireInRange(runId, startTime, startPos, endPos)
    if (!this.isCurrentRun(runId)) return
    const advance = Math.max(0, endPos - startPos)
    this.schedulePosition = endPos
    this.lastTickTime += advance
    const completes = endPos >= this.endPos
    const tickTime = this.lastTickTime + (completes ? this._lookAhead : 0)
    this.scheduleTick(runId, tickTime / this.context.sampleRate, completes)
  }

  /** Fire all events in the half-open event-position range `[startPos, endPos)`. */
  private fireInRange(runId: number, startTime: number, startPos: number, endPos: number) {
    if (endPos <= startPos) return

    for (const event of this.parametricEventsById.values()) {
      if (!this.isCurrentRun(runId)) return
      if (event.when >= startPos && event.when < endPos) {
        event.callback(
          (event.when - startPos + startTime + this._lookAhead) / this.context.sampleRate,
        )
      }
    }

    // Keep a stable snapshot during callbacks. Edits invalidate the index for the next range.
    this.notesByTime ??= Array.from(this.parametricNotesById.values()).sort(
      (left, right) => left.when - right.when || left.id - right.id,
    )
    const notes = this.notesByTime
    for (let index = firstNoteAtOrAfter(notes, startPos); index < notes.length; index++) {
      const event = notes[index]!
      if (event.when >= endPos) break
      if (!this.isCurrentRun(runId)) return
      if (!this.parametricNotesById.has(event.id)) continue
      const noteOff = event.noteOn(
        (event.when - startPos + startTime + this._lookAhead) / this.context.sampleRate,
      )

      // Commit to the matching release together with note-on. Unpaired events are hard
      // to reason about and can leak voices even though this schedules farther ahead
      // than an ideal cancellation-aware transport would.
      noteOff(
        (event.when + event.duration - startPos + startTime + this._lookAhead) /
          this.context.sampleRate,
      )
    }

    for (const event of this.eventsById.values()) {
      if (!this.isCurrentRun(runId)) return
      if (event.when < startPos || event.when >= endPos) continue
      const eventTime =
        (event.when - startPos + startTime + this._lookAhead) / this.context.sampleRate
      const callback = () => {
        if (runId !== this.runId || !this.eventsById.has(event.id)) return
        event.callback()
      }

      if (this.useSetTimeoutFallback) {
        this.scheduleTimeout(callback, eventTime)
        continue
      }

      const timer = this.context.createConstantSource()
      timer.addEventListener('ended', callback, { once: true })
      timer.start(this.context.currentTime)
      timer.stop(eventTime)
    }
  }

  private finish(runId: number): void {
    if (!this.isCurrentRun(runId)) return
    this.stoppedPosition = Number.isFinite(this.endPos)
      ? this.endPos
      : this.normalizePosition(this.clockPosition())
    this.active = false
    this.dispatchEnded()
  }

  private dispatchEnded(): void {
    if (this.endedDispatched) return
    this.endedDispatched = true
    this.dispatchEvent(new Event('ended'))
  }

  stop() {
    if (!this.active) return
    this.stoppedPosition = this.normalizePosition(this.clockPosition())
    this.active = false
    this.runId += 1
    if (this.tickTimeout !== undefined) clearTimeout(this.tickTimeout)
    this.tickTimeout = undefined
    this.dispatchEnded()
  }

  clear(id: number) {
    this.parametricEventsById.delete(id)
    if (this.parametricNotesById.delete(id)) this.notesByTime = undefined
    this.eventsById.delete(id)
  }

  clearAll() {
    this.parametricEventsById.clear()
    this.parametricNotesById.clear()
    this.notesByTime = undefined
    this.eventsById.clear()
  }

  private eventPosition(value: number, name: string): number {
    if (!Number.isFinite(value)) throw new RangeError(`${name} must be finite`)
    return round(value * this.context.sampleRate)
  }

  scheduleParametric(callback: (time: number) => void, when: number) {
    const position = this.eventPosition(when, 'Event time')
    const id = this.nextEventId++
    this.parametricEventsById.set(id, { id, callback, when: position })
    return id
  }

  scheduleParametricNote(note: ParametricNote) {
    const position = this.eventPosition(note.when, 'Note time')
    if (!Number.isFinite(note.duration) || note.duration < 0)
      throw new RangeError('Note duration must be finite and non-negative')
    const id = this.nextEventId++
    this.parametricNotesById.set(id, {
      ...note,
      id,
      when: position,
      duration: round(note.duration * this.context.sampleRate),
    })
    this.notesByTime = undefined
    return id
  }

  scheduleEvent(callback: () => void, when: number) {
    const position = this.eventPosition(when, 'Event time')
    const id = this.nextEventId++
    this.eventsById.set(id, { id, callback, when: position })
    return id
  }
}
