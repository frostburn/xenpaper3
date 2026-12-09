import { clamp } from 'xen-dev-utils'

export const CHIP_OSCILLATOR_TYPES = [
  'pulse',
  'triangle',
  'phase-modulation',
  'noise-93',
  'noise-127',
  'cycling-noise',
] as const
export type ChipOscillatorType = (typeof CHIP_OSCILLATOR_TYPES)[number]

export const CHIP_NOISE_SEEDS = {
  'noise-93': { min: 1, max: 0x7fff, defaultSeed: 1 },
  'noise-127': { min: 1, max: 0x7f, defaultSeed: 127 },
  'cycling-noise': { min: 0, max: 0xffffffff, defaultSeed: 1 },
} as const

export const isChipNoiseType = (type: ChipOscillatorType): type is keyof typeof CHIP_NOISE_SEEDS =>
  type === 'noise-93' || type === 'noise-127' || type === 'cycling-noise'

export const CHIP_PULSE_DUTIES = [0.125, 0.25, 0.5, 0.75] as const
export const CHIP_TRIANGLE_RISES = [0, 0.25, 0.5, 0.75, 1] as const
export const CHIP_PHASE_POSITIONS = 256
export const CHIP_MAX_OPERATOR_INDEX = CHIP_PHASE_POSITIONS / 2 - 1
export const DEFAULT_CHIP_PHASE_RATIO = '1:2'
export const DEFAULT_CHIP_PHASE_DEPTH = 0.125

export function isChipOperatorIndex(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= CHIP_MAX_OPERATOR_INDEX
}

export function parseChipPhaseRatio(
  value: string,
): [carrier: number, modulator: number] | undefined {
  const match = /^([1-9]\d*):([1-9]\d*)$/.exec(value)
  if (!match) return undefined
  const carrier = Number(match[1])
  const modulator = Number(match[2])
  return isChipOperatorIndex(carrier) && isChipOperatorIndex(modulator)
    ? [carrier, modulator]
    : undefined
}

export function quantizeChipTriangleRise(rise: number): number {
  if (!(rise >= 0 && rise <= 1)) {
    throw new RangeError('ChipOscillatorNode triangleRise must be between 0 and 1')
  }
  return CHIP_TRIANGLE_RISES[Math.round(rise * (CHIP_TRIANGLE_RISES.length - 1))]!
}
export const CHIP_TIMER_CLOCK = 1789773 / 16
export const CHIP_TIMER_MAX_PERIOD = 65536

export const CHIP_SINE = Float64Array.from(
  { length: 1024 },
  (_, address) => Math.round(2047 * Math.sin((2 * Math.PI * address) / 1024)) / 2047,
)

interface ChipPhaseModulationOptions {
  modulationRatio?: string
  modulationDepth?: number
}

/**
 * A virtual timer grid, independent of the output sample rate. The default
 * clock has the NES pulse timer's tick rate, with an extended 16-bit range.
 * This is a tuning comparison, not a model of every NES register restriction.
 */
export function chipTimerFrequency(frequency: number, clockRate = CHIP_TIMER_CLOCK): number {
  if (!(frequency > 0) || !Number.isFinite(frequency)) return 0
  if (!(clockRate > 0) || !Number.isFinite(clockRate)) {
    throw new RangeError('Chip timer clock must be a positive, finite number')
  }
  return clockRate / clamp(1, CHIP_TIMER_MAX_PERIOD, Math.round(clockRate / frequency))
}

/** Return one complete binary LFSR cycle, with an inverted low-bit output. */
export function chipLfsrSequence(bits: 7 | 15, tap: 1 | 6, seed: number): Float64Array {
  const mask = (1 << bits) - 1
  if (!Number.isInteger(seed) || seed < 1 || seed > mask) {
    throw new RangeError('Chip noise seed must be a nonzero register state')
  }
  const result: number[] = []
  let state = seed
  do {
    result.push(state & 1 ? -1 : 1)
    const feedback = (state ^ (state >>> tap)) & 1
    state = (state >>> 1) | (feedback << (bits - 1))
  } while (state !== seed && result.length <= mask)
  if (state !== seed) throw new RangeError('Chip noise feedback must form a repeating cycle')
  return Float64Array.from(result)
}

/**
 * Values held for equal fractions of a waveform period. These are phase
 * positions, not output audio samples: a higher note plays the same table faster.
 */
export function chipWaveform(
  type: ChipOscillatorType,
  duty = 0.25,
  seed?: number,
  {
    modulationRatio = DEFAULT_CHIP_PHASE_RATIO,
    modulationDepth = DEFAULT_CHIP_PHASE_DEPTH,
  }: ChipPhaseModulationOptions = {},
): Float64Array {
  switch (type) {
    case 'pulse': {
      if (!(CHIP_PULSE_DUTIES as readonly number[]).includes(duty)) {
        throw new RangeError('Chip pulse duty must be 0.125, 0.25, 0.5 or 0.75')
      }
      return Float64Array.from({ length: 8 }, (_, index) => (index < duty * 8 ? 1 : -1))
    }
    case 'triangle':
      // The repeated extrema distinguish this 32-position DAC sequence from
      // quantizing a mathematical triangle evaluated on the output sample grid.
      return Float64Array.from(
        { length: 32 },
        (_, index) => (2 * (index < 16 ? 15 - index : index - 16)) / 15 - 1,
      )
    case 'phase-modulation': {
      const indices = parseChipPhaseRatio(modulationRatio)
      if (!indices) {
        throw new RangeError(`Unknown Chip phase modulation ratio: ${modulationRatio}`)
      }
      if (!(modulationDepth >= 0 && modulationDepth <= 1)) {
        throw new RangeError('Chip modulationDepth must be between 0 and 1 carrier cycle')
      }
      const [carrier, modulator] = indices
      const phaseMask = CHIP_SINE.length - 1
      // Two sine operators address a fixed-point lookup table, with phase modulation
      // added to the carrier's address. The table covers one period of the shared clock.
      return Float64Array.from({ length: CHIP_PHASE_POSITIONS }, (_, index) => {
        const phase = index * (CHIP_SINE.length / CHIP_PHASE_POSITIONS)
        const modulation = CHIP_SINE[(phase * modulator) & phaseMask]!
        const phaseOffset = Math.round(modulation * modulationDepth * CHIP_SINE.length)
        return CHIP_SINE[(phase * carrier + phaseOffset) & phaseMask]!
      })
    }
    case 'noise-93':
      return chipLfsrSequence(15, 6, seed ?? CHIP_NOISE_SEEDS[type].defaultSeed)
    case 'noise-127':
      return chipLfsrSequence(7, 1, seed ?? CHIP_NOISE_SEEDS[type].defaultSeed)
    case 'cycling-noise': {
      const { min, max, defaultSeed } = CHIP_NOISE_SEEDS[type]
      let state = seed ?? defaultSeed
      if (!Number.isInteger(state) || state < min || state > max) {
        throw new RangeError('Chip cycling noise seed must be an unsigned 32-bit integer')
      }
      // The fixed table uses the same pseudorandom sequence as the Retro cycling noise.
      return Float64Array.from({ length: 32 }, () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0
        return state / 0x80000000 - 1
      })
    }
    default:
      throw new RangeError(`Unknown chip oscillator type: ${String(type)}`)
  }
}

export interface ChipFourierCoefficients {
  real: Float32Array<ArrayBuffer>
  imag: Float32Array<ArrayBuffer>
}

/**
 * Fourier series of a held phase table, including the hold's sinc response and
 * half-position phase offset. A DFT of point samples alone describes a different
 * waveform. DC is removed; the native oscillator handles playback bandlimiting.
 */
export function chipFourierCoefficients(
  table: ArrayLike<number>,
  harmonics = 2048,
  midpointPhase = 0.5,
): ChipFourierCoefficients {
  if (!table.length || !Number.isInteger(harmonics) || harmonics < 1 || harmonics > 2048) {
    throw new RangeError('Chip Fourier conversion needs a table and 1–2048 harmonics')
  }
  const real = new Float32Array(harmonics + 1)
  const imag = new Float32Array(harmonics + 1)
  const count = table.length
  const uniform = midpointPhase === 0.5
  if (!uniform && (count % 2 !== 0 || !(midpointPhase >= 0 && midpointPhase <= 1))) {
    throw new RangeError('A chip waveform midpoint needs an even table and a phase from 0 to 1')
  }
  // Move the midpoint of the two slopes without changing the triangle's DAC values.
  const half = count / 2
  const firstWidth = midpointPhase / half
  const secondWidth = (1 - midpointPhase) / half
  for (let harmonic = 1; harmonic <= harmonics; harmonic += 1) {
    // At multiples of the table length, integrating each complete held bin
    // gives exactly zero. Do not retain floating-point sin(pi*n) residue.
    if (uniform && harmonic % count === 0) continue
    const angular = Math.PI * harmonic
    const firstAngle = angular * firstWidth
    const secondAngle = angular * secondWidth
    const firstScale = (2 * Math.sin(firstAngle)) / angular
    const secondScale = (2 * Math.sin(secondAngle)) / angular
    let cosine = 0
    let sine = 0
    for (let index = 0; index < count; index += 1) {
      const first = uniform || index < half
      const phase = first
        ? 2 * firstAngle * (index + 0.5)
        : 2 * (angular * midpointPhase + secondAngle * (index - half + 0.5))
      const amplitude = table[index]! * (first ? firstScale : secondScale)
      cosine += amplitude * Math.cos(phase)
      sine += amplitude * Math.sin(phase)
    }
    real[harmonic] = cosine
    imag[harmonic] = sine
  }
  return { real, imag }
}

const waves = new WeakMap<BaseAudioContext, Map<string, PeriodicWave>>()

/** Cache the moderately expensive Fourier conversion once per sound/context. */
export function getChipPeriodicWave(
  context: BaseAudioContext,
  type: ChipOscillatorType,
  duty = 0.25,
  {
    triangleRise = 0.5,
    seed,
    modulationRatio = DEFAULT_CHIP_PHASE_RATIO,
    modulationDepth = DEFAULT_CHIP_PHASE_DEPTH,
  }: ChipPhaseModulationOptions & { triangleRise?: number; seed?: number } = {},
): PeriodicWave {
  let cache = waves.get(context)
  if (!cache) {
    cache = new Map()
    waves.set(context, cache)
  }
  const noiseSeed = isChipNoiseType(type) ? (seed ?? CHIP_NOISE_SEEDS[type].defaultSeed) : undefined
  const rise = type === 'triangle' ? quantizeChipTriangleRise(triangleRise) : 0.5
  const shape =
    type === 'phase-modulation'
      ? `${modulationRatio}:${modulationDepth}`
      : type === 'pulse'
        ? duty
        : rise
  const key = `${type}:${noiseSeed ?? shape}`
  const existing = cache.get(key)
  if (existing) return existing
  const { real, imag } = chipFourierCoefficients(
    chipWaveform(type, duty, noiseSeed, { modulationRatio, modulationDepth }),
    2048,
    1 - rise,
  )
  const wave = context.createPeriodicWave(real, imag, { disableNormalization: true })
  // Seed and phase modulation settings can otherwise retain every auditioned wave for a context.
  if (cache.size >= 64) cache.delete(cache.keys().next().value!)
  cache.set(key, wave)
  return wave
}
