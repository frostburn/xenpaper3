import { clamp } from 'xen-dev-utils'

export const CHIP_OSCILLATOR_TYPES = [
  'pulse',
  'triangle',
  'sawtooth',
  'noise-93',
  'noise-127',
] as const
export type ChipOscillatorType = (typeof CHIP_OSCILLATOR_TYPES)[number]

export const CHIP_PULSE_DUTIES = [0.125, 0.25, 0.5, 0.75] as const
export const CHIP_TIMER_CLOCK = 1789773 / 16
export const CHIP_TIMER_MAX_PERIOD = 65536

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
export function chipWaveform(type: ChipOscillatorType, duty = 0.25): Float64Array {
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
    case 'sawtooth':
      return Float64Array.from({ length: 32 }, (_, index) => (2 * index) / 31 - 1)
    case 'noise-93':
      // NES short mode: 15-bit register, bit-6 feedback, seed 1 => 93 states.
      return chipLfsrSequence(15, 6, 1)
    case 'noise-127':
      // Game Boy short-mode equivalent using XOR/all-ones convention.
      return chipLfsrSequence(7, 1, 127)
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
): ChipFourierCoefficients {
  if (!table.length || !Number.isInteger(harmonics) || harmonics < 1 || harmonics > 2048) {
    throw new RangeError('Chip Fourier conversion needs a table and 1–2048 harmonics')
  }
  const real = new Float32Array(harmonics + 1)
  const imag = new Float32Array(harmonics + 1)
  const count = table.length
  for (let harmonic = 1; harmonic <= harmonics; harmonic += 1) {
    // At multiples of the table length, integrating each complete held bin
    // gives exactly zero. Do not retain floating-point sin(pi*n) residue.
    if (harmonic % count === 0) continue
    const angle = (Math.PI * harmonic) / count
    const scale = (2 * Math.sin(angle)) / (Math.PI * harmonic)
    let cosine = 0
    let sine = 0
    for (let index = 0; index < count; index += 1) {
      const phase = 2 * angle * (index + 0.5)
      cosine += table[index]! * Math.cos(phase)
      sine += table[index]! * Math.sin(phase)
    }
    real[harmonic] = scale * cosine
    imag[harmonic] = scale * sine
  }
  return { real, imag }
}

const waves = new WeakMap<BaseAudioContext, Map<string, PeriodicWave>>()

/** Cache the moderately expensive Fourier conversion once per sound/context. */
export function getChipPeriodicWave(
  context: BaseAudioContext,
  type: ChipOscillatorType,
  duty = 0.25,
): PeriodicWave {
  let cache = waves.get(context)
  if (!cache) {
    cache = new Map()
    waves.set(context, cache)
  }
  const key = type === 'pulse' ? `${type}:${duty}` : type
  let wave = cache.get(key)
  if (!wave) {
    const { real, imag } = chipFourierCoefficients(chipWaveform(type, duty))
    wave = context.createPeriodicWave(real, imag, { disableNormalization: true })
    cache.set(key, wave)
  }
  return wave
}
