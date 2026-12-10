import { Fraction } from 'xen-dev-utils'
import { version } from '../../package.json'
import {
  APERIODIC_TIMBRES,
  BASIC_OSCILLATOR_TYPES,
  PERIODIC_TIMBRES,
  isChipOperatorIndex,
} from '../../sw-patch'
import {
  DEFAULT_CHIP_SETTINGS,
  isChipOscillatorType,
  isChipSettings,
  type ChipOscillatorType,
  type ChipSettings,
} from '../patches/chip'
import {
  parseDoughSampleMap,
  parseStrudelSampleMap,
  type DoughSampleMap,
  type StrudelSampleMap,
} from '../../sw-seq'

export type Beat = Fraction

export interface TempoChange {
  id: string
  beat: Beat
  bpm: number
}

export interface TimeSignatureChange {
  id: string
  beat: Beat
  numerator: number
  denominator: number
}

export interface GlobalTrack {
  source: string
  tempoChanges: TempoChange[]
  timeSignatureChanges: TimeSignatureChange[]
}

export const PERIODIC_OSCILLATOR_TYPES = [...BASIC_OSCILLATOR_TYPES, ...PERIODIC_TIMBRES] as const

export const OSCILLATOR_TYPES = [...PERIODIC_OSCILLATOR_TYPES, ...APERIODIC_TIMBRES] as const
export type PeriodicOscillatorType = (typeof PERIODIC_OSCILLATOR_TYPES)[number]
export type OscillatorType = (typeof OSCILLATOR_TYPES)[number]

export const NOISE_COLORS = ['brown', 'pink', 'white', 'blue', 'violet'] as const
export type NoiseColor = (typeof NOISE_COLORS)[number]
export const NOISE_INTERPOLATIONS = ['impulse', 'constant', 'linear'] as const
export type NoiseInterpolation = (typeof NOISE_INTERPOLATIONS)[number]

export const CLIP_DISPLAY_MODES = ['piano-roll', 'source'] as const
export type ClipDisplayMode = (typeof CLIP_DISPLAY_MODES)[number]

export interface SourceClip {
  id: string
  start: Beat
  length: Beat
  source: string
}

interface BaseLane {
  id: string
  name: string
  gain: number
  source: string
  clips: SourceClip[]
  /** Effect bus receiving this lane, or the master output when omitted. */
  effectBusId?: string
}

export interface EffectLane {
  id: string
  kind: 'effect'
  name: string
  patchPreset: 'ping-pong-delay'
  gain: number
  source: string
}

export interface PitchedInstrumentLane extends BaseLane {
  kind: 'instrument'
  instrument: InstrumentSource
}

export interface SampledInstrumentSource {
  type: 'samples'
  url: string
  doughJson: DoughSampleMap
  instrument: string
}

export interface PatchInstrumentSource {
  type: 'patch'
  patchPreset: string
  oscillatorType: OscillatorType | ChipOscillatorType
  /** Fixed number of voices in the bundled unison patch. */
  numberOfVoices?: number
  color?: NoiseColor
  interpolation?: NoiseInterpolation
  chip?: ChipSettings
}

export type InstrumentSource = PatchInstrumentSource | SampledInstrumentSource

export type DrumkitSource =
  | { type: 'patch'; patchPreset: string }
  | { type: 'samples'; url: string; strudelJson: StrudelSampleMap }

export interface DrumLane extends BaseLane {
  kind: 'drum'
  drumkit: DrumkitSource
}

export type InstrumentLane = PitchedInstrumentLane | DrumLane

export interface DawProject {
  format: 'xenpaper3-daw'
  version: 3
  createdAt: string
  xenpaperVersion: string
  title: string
  globalTrack: GlobalTrack
  instrumentLanes: InstrumentLane[]
  effectLanes: EffectLane[]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

const isString = (value: unknown): value is string => typeof value === 'string'
const isId = (value: unknown): value is string => isString(value) && !value.includes('\u0000')
const hasUniqueIds = (values: readonly unknown[]): boolean => {
  const ids = new Set<string>()
  return values.every((value) => {
    if (!isRecord(value) || !isId(value.id) || ids.has(value.id)) return false
    ids.add(value.id)
    return true
  })
}
const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)
const isPositiveInteger = (value: unknown): value is number =>
  Number.isInteger(value) && Number(value) > 0
const isBeat = (value: unknown): value is Beat =>
  value instanceof Fraction && Number.isFinite(value.valueOf())
const isNonnegativeBeat = (value: unknown): value is Beat => isBeat(value) && value.valueOf() >= 0
const isPositiveBeat = (value: unknown): value is Beat => isBeat(value) && value.valueOf() > 0

export const parseDawProject = (source: string): DawProject => {
  const project: unknown = JSON.parse(source, Fraction.reviver)
  if (!isRecord(project)) throw new TypeError('Invalid Xenpaper project file')

  const globalTrack = project.globalTrack
  const validGlobalTrack =
    isRecord(globalTrack) &&
    isString(globalTrack.source) &&
    Array.isArray(globalTrack.tempoChanges) &&
    globalTrack.tempoChanges.length > 0 &&
    hasUniqueIds(globalTrack.tempoChanges) &&
    globalTrack.tempoChanges.every(
      (change) =>
        isRecord(change) &&
        isNonnegativeBeat(change.beat) &&
        isFiniteNumber(change.bpm) &&
        change.bpm > 0,
    ) &&
    Array.isArray(globalTrack.timeSignatureChanges) &&
    globalTrack.timeSignatureChanges.length > 0 &&
    hasUniqueIds(globalTrack.timeSignatureChanges) &&
    globalTrack.timeSignatureChanges.every(
      (change) =>
        isRecord(change) &&
        isNonnegativeBeat(change.beat) &&
        isPositiveInteger(change.numerator) &&
        isPositiveInteger(change.denominator),
    )

  const effectLanes = project.effectLanes ?? []
  const validEffectLanes =
    Array.isArray(effectLanes) &&
    hasUniqueIds(effectLanes) &&
    effectLanes.every(
      (lane) =>
        isRecord(lane) &&
        lane.kind === 'effect' &&
        isId(lane.id) &&
        isString(lane.name) &&
        lane.patchPreset === 'ping-pong-delay' &&
        isFiniteNumber(lane.gain) &&
        isString(lane.source),
    )
  const effectIds = new Set(
    validEffectLanes ? (effectLanes as unknown as EffectLane[]).map(({ id }) => id) : [],
  )
  const validInstrumentLanes =
    Array.isArray(project.instrumentLanes) &&
    hasUniqueIds(project.instrumentLanes) &&
    project.instrumentLanes.every(
      (lane) =>
        isRecord(lane) &&
        (lane.kind === 'instrument' || lane.kind === 'drum') &&
        isString(lane.name) &&
        (lane.kind === 'instrument'
          ? isRecord(lane.instrument) &&
            ((lane.instrument.type === 'patch' &&
              isString(lane.instrument.patchPreset) &&
              (lane.instrument.patchPreset === 'chip'
                ? isChipOscillatorType(lane.instrument.oscillatorType) ||
                  lane.instrument.oscillatorType === 'sawtooth'
                : OSCILLATOR_TYPES.includes(lane.instrument.oscillatorType as OscillatorType)) &&
              (lane.instrument.chip === undefined || isChipSettings(lane.instrument.chip)) &&
              (lane.instrument.numberOfVoices === undefined ||
                (Number.isInteger(lane.instrument.numberOfVoices) &&
                  (lane.instrument.numberOfVoices as number) >= 1 &&
                  (lane.instrument.numberOfVoices as number) <= 32)) &&
              (lane.instrument.patchPreset !== 'unison' ||
                PERIODIC_OSCILLATOR_TYPES.includes(
                  lane.instrument.oscillatorType as PeriodicOscillatorType,
                )) &&
              (lane.instrument.color === undefined ||
                NOISE_COLORS.includes(lane.instrument.color as NoiseColor)) &&
              (lane.instrument.interpolation === undefined ||
                NOISE_INTERPOLATIONS.includes(
                  lane.instrument.interpolation as NoiseInterpolation,
                ))) ||
              (lane.instrument.type === 'samples' &&
                isString(lane.instrument.url) &&
                isString(lane.instrument.instrument) &&
                (() => {
                  try {
                    const manifest = parseDoughSampleMap(lane.instrument.doughJson)
                    return isRecord(manifest[lane.instrument.instrument])
                  } catch {
                    return false
                  }
                })()))
          : isRecord(lane.drumkit) &&
            ((lane.drumkit.type === 'patch' && isString(lane.drumkit.patchPreset)) ||
              (lane.drumkit.type === 'samples' &&
                isString(lane.drumkit.url) &&
                (() => {
                  try {
                    parseStrudelSampleMap(lane.drumkit.strudelJson)
                    return true
                  } catch {
                    return false
                  }
                })()))) &&
        isFiniteNumber(lane.gain) &&
        (lane.effectBusId === undefined ||
          (isString(lane.effectBusId) && effectIds.has(lane.effectBusId))) &&
        isString(lane.source) &&
        Array.isArray(lane.clips) &&
        hasUniqueIds(lane.clips) &&
        lane.clips.every(
          (clip) =>
            isRecord(clip) &&
            isNonnegativeBeat(clip.start) &&
            isPositiveBeat(clip.length) &&
            isString(clip.source),
        ),
    )

  if (
    project.format !== 'xenpaper3-daw' ||
    project.version !== 3 ||
    !isString(project.createdAt) ||
    !Number.isFinite(Date.parse(project.createdAt)) ||
    !isString(project.xenpaperVersion) ||
    !isString(project.title) ||
    !validGlobalTrack ||
    !validInstrumentLanes ||
    !validEffectLanes
  ) {
    throw new TypeError('Invalid Xenpaper project file')
  }
  const parsed = { ...project, effectLanes } as unknown as DawProject
  for (const lane of parsed.instrumentLanes) {
    if (lane.kind !== 'instrument' || lane.instrument.type !== 'patch') continue
    const instrument = lane.instrument
    if (instrument.patchPreset !== 'chip') continue
    // Older projects stored both operator indices in one field.
    if (instrument.chip && 'modulationRatio' in instrument.chip) {
      const { modulationRatio, ...chip } = instrument.chip
      const match =
        typeof modulationRatio === 'string' ? /^([1-9]\d*):([1-9]\d*)$/.exec(modulationRatio) : null
      const carrierIndex = Number(match?.[1])
      const modulatorIndex = Number(match?.[2])
      if (!isChipOperatorIndex(carrierIndex) || !isChipOperatorIndex(modulatorIndex)) {
        throw new TypeError('Invalid Xenpaper project file')
      }
      instrument.chip = {
        ...chip,
        carrierIndex: chip.carrierIndex ?? carrierIndex,
        modulatorIndex: chip.modulatorIndex ?? modulatorIndex,
      }
    }
    if (instrument.oscillatorType === 'sawtooth') {
      // The former Chip saw was a rising ramp. Use the rising endpoint of the stepped triangle.
      instrument.oscillatorType = 'triangle'
      instrument.chip = { ...(instrument.chip ?? DEFAULT_CHIP_SETTINGS), triangleRise: 1 }
    }
  }
  return parsed
}

export const serializeDawProject = (project: DawProject): string => {
  const instrumentLanes = project.instrumentLanes.map((lane) => {
    const common = {
      kind: lane.kind,
      id: lane.id,
      name: lane.name,
      gain: lane.gain,
      source: lane.source,
      clips: lane.clips,
      ...(lane.effectBusId === undefined ? {} : { effectBusId: lane.effectBusId }),
    }
    return lane.kind === 'instrument'
      ? {
          ...common,
          instrument:
            lane.instrument.type === 'patch'
              ? {
                  type: 'patch',
                  patchPreset: lane.instrument.patchPreset,
                  oscillatorType: lane.instrument.oscillatorType,
                  ...(lane.instrument.numberOfVoices === undefined
                    ? {}
                    : { numberOfVoices: lane.instrument.numberOfVoices }),
                  ...(lane.instrument.color === undefined ? {} : { color: lane.instrument.color }),
                  ...(lane.instrument.interpolation === undefined
                    ? {}
                    : { interpolation: lane.instrument.interpolation }),
                  ...(lane.instrument.chip === undefined ? {} : { chip: lane.instrument.chip }),
                }
              : {
                  type: 'samples',
                  url: lane.instrument.url,
                  doughJson: lane.instrument.doughJson,
                  instrument: lane.instrument.instrument,
                },
        }
      : {
          ...common,
          drumkit:
            lane.drumkit.type === 'patch'
              ? { type: 'patch', patchPreset: lane.drumkit.patchPreset }
              : {
                  type: 'samples',
                  url: lane.drumkit.url,
                  strudelJson: lane.drumkit.strudelJson,
                },
        }
  })
  const source = `${JSON.stringify({ ...project, instrumentLanes }, null, 2)}\n`
  parseDawProject(source)
  return source
}

export const DEFAULT_CLIP_SOURCE = `# New Xenpaper clip
[0,4,7]===
`
export const DEFAULT_DRUM_CLIP_SOURCE = `# Basic 4/4 beat
[bd,hh hh] [hh hh] [sd,hh hh] [hh hh]
`
export const DEFAULT_SW_PATCH_SOURCE = 'default'
export const DEFAULT_GLOBAL_SOURCE = `# Shared tuning and score initialization (for example: {12edo})
`
export const DEFAULT_INSTRUMENT_SOURCE = `# Defaults inherited by every clip in this lane
@adsr(100ms, 200ms, 70%, 300ms)
`
export const DEFAULT_DRUM_SOURCE = `# Defaults inherited by every clip in this lane
`
export const DEFAULT_EFFECT_SOURCE = `# Ping-pong delay configuration
@delay(250ms)
@feedback(55%)
@wet(35%)
@separation(100%)
`

export const beat = (numerator: number, denominator = 1): Beat => {
  if (!Number.isInteger(numerator) || !Number.isInteger(denominator) || denominator <= 0) {
    throw new RangeError('Beat values require an integer numerator and positive denominator')
  }
  return new Fraction(numerator, denominator)
}

export const beatToNumber = (value: Beat) => value.valueOf()

export const snapBeat = (value: number, grid: Beat): Beat => {
  const units = Math.round(value / grid.valueOf())
  return grid.mul(units)
}

export const pointerXToBeat = (pointerX: number, scrollLeft: number, pixelsPerBeat: number) =>
  (pointerX + scrollLeft) / pixelsPerBeat

export const createInstrumentLane = (project: DawProject): PitchedInstrumentLane => {
  const usedIds = new Set(project.instrumentLanes.map((lane) => lane.id))
  let suffix = 1
  while (usedIds.has(`instrument-${suffix}`)) suffix += 1
  return {
    id: `instrument-${suffix}`,
    kind: 'instrument',
    name: `Instrument ${suffix}`,
    instrument: {
      type: 'patch',
      patchPreset: DEFAULT_SW_PATCH_SOURCE,
      oscillatorType: 'sawtooth',
    },
    gain: 0.8,
    source: DEFAULT_INSTRUMENT_SOURCE,
    clips: [],
  }
}

export const createDrumLane = (project: DawProject): DrumLane => {
  const usedIds = new Set(project.instrumentLanes.map((lane) => lane.id))
  let suffix = 1
  while (usedIds.has(`drum-${suffix}`)) suffix += 1
  return {
    id: `drum-${suffix}`,
    kind: 'drum',
    name: `Drums ${suffix}`,
    drumkit: { type: 'patch', patchPreset: 'drumkit' },
    gain: 0.8,
    source: DEFAULT_DRUM_SOURCE,
    clips: [],
  }
}

export const createEffectLane = (project: DawProject): EffectLane => {
  const usedIds = new Set(project.effectLanes.map(({ id }) => id))
  let suffix = 1
  while (usedIds.has(`effect-${suffix}`)) suffix += 1
  return {
    id: `effect-${suffix}`,
    kind: 'effect',
    name: `Ping-pong delay ${suffix}`,
    patchPreset: 'ping-pong-delay',
    gain: 1,
    source: DEFAULT_EFFECT_SOURCE,
  }
}

export const createDefaultProject = (): DawProject => {
  const project: DawProject = {
    format: 'xenpaper3-daw',
    version: 3,
    createdAt: new Date().toISOString(),
    xenpaperVersion: version,
    title: 'Untitled project',
    globalTrack: {
      source: DEFAULT_GLOBAL_SOURCE,
      tempoChanges: [{ id: 'tempo-1', beat: beat(0), bpm: 120 }],
      timeSignatureChanges: [
        { id: 'time-signature-1', beat: beat(0), numerator: 4, denominator: 4 },
      ],
    },
    instrumentLanes: [],
    effectLanes: [],
  }
  project.instrumentLanes.push(createInstrumentLane(project))
  return project
}

export const createClip = (lane: InstrumentLane, start: Beat): SourceClip => {
  const usedIds = new Set(lane.clips.map((clip) => clip.id))
  let suffix = lane.clips.length + 1
  while (usedIds.has(`clip-${suffix}`)) suffix += 1
  return {
    id: `clip-${suffix}`,
    start,
    length: beat(4),
    source: lane.kind === 'drum' ? DEFAULT_DRUM_CLIP_SOURCE : DEFAULT_CLIP_SOURCE,
  }
}
