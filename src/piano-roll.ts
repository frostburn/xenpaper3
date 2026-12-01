import { toRaw } from 'vue'
import type { Fraction } from 'xen-dev-utils/fraction'
import type { BeatTimedNoteEvent, BeatTimedScore } from 'xenpaper-lang'

export interface PianoRollElementInfo {
  index: number
  label: string
  kind: 'note'
  pitchKind: string
  cents: number
  start: string
  duration: string
  end: string
  dynamic: string
  glissando?: {
    segments: {
      curve: string
      fromCents: number
      toCents: number
      start: string
      duration: string
    }[]
    holdDuration?: string
  }
}

export interface PianoRollInspection {
  inspected?: PianoRollElementInfo
  selected: PianoRollElementInfo[]
}

export interface PianoRollDisplay {
  duration: number
  notes: readonly {
    start: number
    end: number
    duration: number
    info: PianoRollElementInfo
  }[]
}

// Exact-form internals can be frozen. Read their methods through the raw value
// so a score can also be supplied by a deeply reactive Vue caller.
const raw = toRaw
const beat = (value: { valueOf(): number }) => raw(value).valueOf()
const noteEnd = (note: BeatTimedNoteEvent) => raw(note.start).add(raw(note.duration))
const tooltip = (note: BeatTimedNoteEvent) =>
  note.label ??
  (note.pitch.kind === 'frequency' ? undefined : note.pitch.spelling?.raw) ??
  `${beat(note.pitch.value).toFixed(2)}¢`
const formatBeat = (value: Fraction) => {
  const fraction = raw(value)
  const whole = Math.floor(fraction.n / fraction.d)
  const remainder = fraction.n % fraction.d
  const sign = fraction.s < 0 ? '−' : ''
  if (!remainder) return `${sign}${whole}`
  return whole ? `${sign}${whole} ${remainder}/${fraction.d}` : `${sign}${remainder}/${fraction.d}`
}
const formatDynamic = (value: Fraction) => {
  const dynamic = raw(value)
  return `${formatBeat(dynamic)} (${(dynamic.valueOf() * 100).toFixed(2)}%)`
}
const pitchCents = (pitch: BeatTimedNoteEvent['pitch']) => beat(pitch.value)
const finalAutomationSegment = (note: BeatTimedNoteEvent) => {
  const segments = note.automation?.segments
  return segments?.[segments.length - 1]
}
const glissandoInfo = (note: BeatTimedNoteEvent) => {
  const automation = note.automation!
  const zero = raw(note.duration).sub(note.duration)
  const finalSegment = finalAutomationSegment(note)
  const holdDuration = raw(note.duration).sub(
    (finalSegment?.start ?? zero).add(finalSegment?.duration ?? automation.duration),
  )
  return {
    segments: (
      automation.segments ?? [
        {
          ...automation,
          start: zero,
        },
      ]
    ).map((segment) => ({
      curve: segment.curve,
      fromCents: pitchCents(segment.from),
      toCents: pitchCents(segment.to),
      start: formatBeat(segment.start),
      duration: formatBeat(segment.duration),
    })),
    ...(holdDuration.n ? { holdDuration: formatBeat(holdDuration) } : {}),
  }
}
const elementInfo = (note: BeatTimedNoteEvent, index: number): PianoRollElementInfo => ({
  index,
  label: tooltip(note),
  kind: 'note',
  pitchKind: note.pitch.kind,
  cents: beat(note.pitch.value),
  start: formatBeat(note.start),
  duration: formatBeat(note.duration),
  end: formatBeat(noteEnd(note)),
  dynamic: formatDynamic(note.dynamic),
  ...(note.automation
    ? {
        glissando: glissandoInfo(note),
      }
    : {}),
})
export const pianoRollDisplay = (score: BeatTimedScore): PianoRollDisplay => ({
  duration: beat(score.duration),
  notes: score.events
    .filter((event) => event.kind === 'note')
    .map((note, index) => ({
      start: beat(note.start),
      end: beat(noteEnd(note)),
      duration: beat(note.duration),
      info: elementInfo(note, index),
    })),
})
