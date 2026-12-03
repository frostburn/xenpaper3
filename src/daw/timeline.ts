import { evaluateTimeline, gridMeasureBoundaries, parse } from 'xenpaper-lang'
import type { DawProject, TempoChange, TimeSignatureChange } from './project'

const DEFAULT_BPM = 120

export interface TempoPoint {
  readonly beat: number
  readonly seconds: number
  readonly bpm: number
}

const assertFinite = (value: number, name: string): void => {
  if (!Number.isFinite(value)) throw new RangeError(`${name} must be finite`)
}

const lastPointAtOrBefore = (
  points: readonly TempoPoint[],
  target: number,
  coordinate: 'beat' | 'seconds',
): TempoPoint => {
  let low = 0
  let high = points.length
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (points[middle]![coordinate] <= target) low = middle + 1
    else high = middle
  }
  return points[Math.max(0, low - 1)]!
}

type TempoInput = Pick<TempoChange, 'bpm'> & {
  readonly beat: TempoChange['beat'] | number
  readonly id?: string
}

const normalizeTempoChanges = (changes: readonly TempoInput[]) => {
  const byBeat = new Map<number, number>()
  for (const change of changes) {
    const changeBeat = change.beat.valueOf()
    if (!Number.isFinite(changeBeat) || changeBeat < 0) continue
    if (!Number.isFinite(change.bpm) || change.bpm <= 0) continue
    byBeat.set(changeBeat, change.bpm)
  }
  if (!byBeat.has(0)) byBeat.set(0, DEFAULT_BPM)
  return [...byBeat]
    .map(([beat, bpm]) => ({ beat, bpm }))
    .sort((left, right) => left.beat - right.beat)
}

/**
 * Immutable, pre-integrated snapshot of a project's piecewise-constant tempo map.
 *
 * Playback and visualisation can share one instance without repeatedly sorting the
 * project or observing tempo edits halfway through an already scheduled session.
 */
export class TempoMap {
  readonly points: readonly TempoPoint[]

  constructor(changes: readonly TempoInput[]) {
    const points: TempoPoint[] = []
    let seconds = 0
    let previousBeat = 0
    let previousBpm = DEFAULT_BPM
    for (const point of normalizeTempoChanges(changes)) {
      seconds += ((point.beat - previousBeat) * 60) / previousBpm
      points.push(Object.freeze({ ...point, seconds }))
      previousBeat = point.beat
      previousBpm = point.bpm
    }
    this.points = Object.freeze(points)
    Object.freeze(this)
  }

  static fromProject(project: DawProject): TempoMap {
    return new TempoMap(
      globalTempoChanges(
        project.globalTrack.source,
        project.globalTrack.tempoChanges,
        project.globalTrack.timeSignatureChanges[0],
      ),
    )
  }

  /** Integrate the tempo map from beat zero, extrapolating backwards at the initial tempo. */
  beatToSeconds(targetBeat: number): number {
    assertFinite(targetBeat, 'Target beat')
    const point = lastPointAtOrBefore(this.points, targetBeat, 'beat')
    return point.seconds + ((targetBeat - point.beat) * 60) / point.bpm
  }

  /** Invert the tempo map, extrapolating backwards at the initial tempo. */
  secondsToBeat(targetSeconds: number): number {
    assertFinite(targetSeconds, 'Target seconds')
    const point = lastPointAtOrBefore(this.points, targetSeconds, 'seconds')
    return point.beat + ((targetSeconds - point.seconds) * point.bpm) / 60
  }
}

export const createTempoMap = (project: DawProject): TempoMap => TempoMap.fromProject(project)

/** Compatibility helper for callers that do not need to retain a tempo-map snapshot. */
export const projectBeatToSeconds = (project: DawProject, targetBeat: number): number =>
  TempoMap.fromProject(project).beatToSeconds(targetBeat)

/** Compatibility helper for callers that do not need to retain a tempo-map snapshot. */
export const projectSecondsToBeat = (project: DawProject, seconds: number): number =>
  TempoMap.fromProject(project).secondsToBeat(seconds)

/** Adapt the language's exact meter timeline to editor change IDs. */
export const globalTimeSignatureChanges = (
  source: string,
  initial: TimeSignatureChange,
): TimeSignatureChange[] => {
  try {
    const result = evaluateTimeline(parse(source), { timeSignature: initial })
    if (!result.initialization) return [initial]
    const changes = new Map([[initial.beat.toFraction(), initial]])
    result.timeSignatureChanges.forEach((change, index) =>
      changes.set(change.beat.toFraction(), {
        ...change,
        id: `global-source-time-${index}`,
      }),
    )
    return [...changes.values()].sort((left, right) => left.beat.compare(right.beat))
  } catch {
    return [initial]
  }
}

/** Adapt abstract tempo declarations to the sound renderer's numeric BPM values. */
export const globalTempoChanges = (
  source: string,
  initial: readonly TempoChange[],
  timeSignature = { numerator: 4, denominator: 4 },
): TempoChange[] => {
  try {
    const result = evaluateTimeline(parse(source), {
      timeSignature,
      tempo: initial[0]?.bpm ?? DEFAULT_BPM,
    })
    if (!result.initialization) return [...initial]
    const changes = new Map(initial.map((change) => [change.beat.toFraction(), change]))
    result.tempoChanges.forEach((change, index) =>
      changes.set(change.beat.toFraction(), {
        id: `global-source-tempo-${index}`,
        beat: change.beat,
        bpm: change.bpm.valueOf(),
      }),
    )
    return [...changes.values()].sort((left, right) => left.beat.compare(right.beat))
  } catch {
    return [...initial]
  }
}

/** Convert exact measure positions only at the visualisation boundary. */
export const measureBoundaries = (
  changes: readonly TimeSignatureChange[],
  endBeat: number,
): number[] => gridMeasureBoundaries(changes, endBeat).map((beat) => beat.valueOf())

/** Project only the bars in view. Skip visually overlapping lines when zoomed out. */
export const visibleMeasureBoundaries = (
  changes: readonly TimeSignatureChange[],
  firstBeat: number,
  lastBeat: number,
  pixelsPerBeat: number,
): number[] => {
  const result = new Set<number>()
  changes.forEach((change, index) => {
    const origin = change.beat.valueOf()
    const end = Math.min(changes[index + 1]?.beat.valueOf() ?? lastBeat, lastBeat)
    if (end < firstBeat || origin > end) return
    const bar = (change.numerator * 4) / change.denominator
    if (bar <= 0) return
    const stride = Math.max(1, Math.ceil(4 / (bar * pixelsPerBeat)))
    const step = bar * stride

    // Viewport edges come from pixel coordinates and can exceed Fraction's limits.
    // Round the index range outward and clip the projected lines to the viewport.
    const firstIndex = Math.max(0, Math.floor((firstBeat - origin) / step))
    const lastIndex = Math.ceil((end - origin) / step)
    for (let offset = 0; offset <= lastIndex - firstIndex; offset++) {
      const position = origin + (firstIndex + offset) * step
      if (position >= firstBeat && position <= end) result.add(position)
    }
  })
  return [...result]
}
