import { describe, expect, it, vi } from 'vitest'
import {
  CHIP_OSCILLATOR_TYPES,
  CHIP_PULSE_DUTIES,
  CHIP_TIMER_CLOCK,
  chipFourierCoefficients,
  chipLfsrSequence,
  chipTimerFrequency,
  chipWaveform,
  getChipPeriodicWave,
  quantizeChipTriangleRise,
} from '../chip'

describe('chip phase waveforms', () => {
  it('quantizes intermediate rise values while retaining both saw directions', () => {
    expect([0, 0.12, 0.13, 0.49, 0.62, 0.63, 1].map(quantizeChipTriangleRise)).toEqual([
      0, 0, 0.25, 0.5, 0.5, 0.75, 1,
    ])
  })

  it('allows independent integer operator indices and preserves their literal multipliers', () => {
    const render = (carrierIndex: number, modulatorIndex: number) =>
      chipWaveform('phase-modulation', undefined, undefined, { carrierIndex, modulatorIndex })
    const doubled = render(2, 4)
    const original = render(1, 2)
    expect(doubled).not.toEqual(original)
    expect(doubled).toEqual(original.map((_, phase) => original[(phase * 2) % original.length]!))
    expect(render(127, 8)).toHaveLength(256)
    expect(() => render(128, 1)).toThrow('indices')
    expect(() => render(1, 0)).toThrow('indices')
  })

  it('adds sidebands around the carrier as phase depth increases', () => {
    const render = (modulationDepth: number) =>
      chipFourierCoefficients(
        chipWaveform('phase-modulation', undefined, undefined, {
          modulatorIndex: 3,
          modulationDepth,
        }),
        10,
      )
    const dry = render(0)
    const modulated = render(0.125)
    expect(Math.hypot(dry.real[1]!, dry.imag[1]!)).toBeCloseTo(1, 3)
    expect(Math.hypot(dry.real[4]!, dry.imag[4]!)).toBeCloseTo(0, 6)
    expect(Math.hypot(modulated.real[4]!, modulated.imag[4]!)).toBeGreaterThan(0.3)
  })
  it('uses the 32-position triangle DAC sequence with duplicated extrema', () => {
    const table = chipWaveform('triangle')
    expect(Array.from(table, (value) => Math.round((value + 1) * 7.5))).toEqual([
      15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
      12, 13, 14, 15,
    ])
  })

  it.each(CHIP_PULSE_DUTIES)('holds pulse duty %s in phase space', (duty) => {
    const table = chipWaveform('pulse', duty)
    expect(table).toHaveLength(8)
    expect(Array.from(table).filter((value) => value === 1)).toHaveLength(8 * duty)
    expect(Array.from(table).every((value) => value === 1 || value === -1)).toBe(true)
  })

  it('distinguishes the NES short sequence from the Game Boy short sequence', () => {
    const nes = chipWaveform('noise-93')
    const gb = chipWaveform('noise-127')
    expect(nes).toHaveLength(93)
    expect(gb).toHaveLength(127)
    expect(Array.from(nes.slice(0, 16))).toEqual([-1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1])
    expect(Array.from(gb.slice(0, 14))).toEqual([-1, -1, -1, -1, -1, -1, -1, 1, 1, 1, 1, 1, 1, -1])
    // Neither sequence is an arbitrary 32-bin random wavetable or fresh noise.
    expect(chipWaveform('noise-93')).toEqual(nes)
    expect(chipWaveform('noise-127')).toEqual(gb)
    expect(chipLfsrSequence(15, 1, 1)).toHaveLength(32767)
    expect(() => chipLfsrSequence(15, 6, 0)).toThrow('nonzero')
  })

  it('uses the selected binary register seeds and repeats a multilevel cycle for the same seed', () => {
    expect(chipWaveform('noise-93', undefined, 2)).toEqual(chipLfsrSequence(15, 6, 2))
    expect(chipWaveform('noise-93', undefined, 1847)).toHaveLength(31)
    expect(chipWaveform('noise-127', undefined, 7)).toEqual(chipLfsrSequence(7, 1, 7))
    expect(chipWaveform('noise-127', undefined, 7)).not.toEqual(chipWaveform('noise-127'))
    const cycle = chipWaveform('cycling-noise', undefined, 0)
    expect(cycle).toHaveLength(32)
    expect(new Set(cycle).size).toBe(32)
    expect(chipWaveform('cycling-noise', undefined, 0)).toEqual(cycle)
    expect(chipWaveform('cycling-noise', undefined, 42)).not.toEqual(cycle)
    expect(() => chipWaveform('cycling-noise', undefined, 2 ** 32)).toThrow('seed')
  })
})

describe('chip held-table Fourier reconstruction', () => {
  it('matches the analytic square-wave series above the source table length', () => {
    const { real, imag } = chipFourierCoefficients(chipWaveform('pulse', 0.5), 65)
    expect(real[0]).toBe(0)
    expect(imag[0]).toBe(0)
    for (let harmonic = 1; harmonic < real.length; harmonic += 1) {
      expect(real[harmonic]).toBeCloseTo(0, 6)
      expect(imag[harmonic]).toBeCloseTo(harmonic % 2 ? 4 / (Math.PI * harmonic) : 0, 6)
    }
  })

  it('integrates the held bins, including their phase and sinc attenuation', () => {
    const table = Float64Array.of(-1, -0.5, 0.25, 1, 0.75)
    const { real, imag } = chipFourierCoefficients(table, 41)
    for (const harmonic of [1, 2, 5, 7, 13, 32, 41]) {
      let expectedReal = 0
      let expectedImag = 0
      const angular = 2 * Math.PI * harmonic
      // Independent reference: exact antiderivatives at both bin boundaries.
      for (let index = 0; index < table.length; index += 1) {
        const from = (angular * index) / table.length
        const to = (angular * (index + 1)) / table.length
        expectedReal += (2 * table[index]! * (Math.sin(to) - Math.sin(from))) / angular
        expectedImag += (2 * table[index]! * (Math.cos(from) - Math.cos(to))) / angular
      }
      expect(real[harmonic]).toBeCloseTo(expectedReal, 6)
      expect(imag[harmonic]).toBeCloseTo(expectedImag, 6)
    }
  })

  it.each([0, 0.25, 0.75, 1])('integrates the triangle slopes with rise fraction %s', (rise) => {
    const table = chipWaveform('triangle')
    const fall = 1 - rise
    const { real, imag } = chipFourierCoefficients(table, 33, fall)
    for (const harmonic of [1, 2, 5, 32, 33]) {
      const angular = 2 * Math.PI * harmonic
      let expectedReal = 0
      let expectedImag = 0
      for (let index = 0; index < table.length; index += 1) {
        const from = index < 16 ? (index * fall) / 16 : fall + ((index - 16) * rise) / 16
        const width = (index < 16 ? fall : rise) / 16
        const to = from + width
        expectedReal +=
          (2 * table[index]! * (Math.sin(angular * to) - Math.sin(angular * from))) / angular
        expectedImag +=
          (2 * table[index]! * (Math.cos(angular * from) - Math.cos(angular * to))) / angular
      }
      expect(real[harmonic]).toBeCloseTo(expectedReal, 6)
      expect(imag[harmonic]).toBeCloseTo(expectedImag, 6)
    }
  })

  it.each(CHIP_OSCILLATOR_TYPES)('produces finite, DC-free coefficients for %s', (type) => {
    const { real, imag } = chipFourierCoefficients(chipWaveform(type))
    expect(real).toHaveLength(2049)
    expect(imag).toHaveLength(2049)
    expect(real[0]).toBe(0)
    expect(imag[0]).toBe(0)
    expect([...real, ...imag].every(Number.isFinite)).toBe(true)
  })

  it('caches native waves per context and preserves their relative levels', () => {
    const createPeriodicWave = vi.fn<BaseAudioContext['createPeriodicWave']>(
      () => ({}) as PeriodicWave,
    )
    const context = { createPeriodicWave } as unknown as BaseAudioContext
    const pulse = getChipPeriodicWave(context, 'pulse', 0.25)
    expect(getChipPeriodicWave(context, 'pulse', 0.25)).toBe(pulse)
    expect(createPeriodicWave).toHaveBeenCalledTimes(1)
    expect(createPeriodicWave.mock.calls[0]?.[2]).toEqual({ disableNormalization: true })
    expect(getChipPeriodicWave(context, 'pulse', 0.5)).not.toBe(pulse)
    const other = { createPeriodicWave } as unknown as BaseAudioContext
    expect(getChipPeriodicWave(other, 'pulse', 0.25)).not.toBe(pulse)
    expect(createPeriodicWave).toHaveBeenCalledTimes(3)
  })

  it('caches distinct rise and seed settings separately', () => {
    const createPeriodicWave = vi.fn<BaseAudioContext['createPeriodicWave']>(
      () => ({}) as PeriodicWave,
    )
    const context = { createPeriodicWave } as unknown as BaseAudioContext
    const triangle = getChipPeriodicWave(context, 'triangle')
    const biasedTriangle = getChipPeriodicWave(context, 'triangle', 0.25, { triangleRise: 0.25 })
    expect(biasedTriangle).not.toBe(triangle)
    expect(getChipPeriodicWave(context, 'triangle', 0.25, { triangleRise: 0.22 })).toBe(
      biasedTriangle,
    )
    expect(getChipPeriodicWave(context, 'triangle', 0.75, { triangleRise: 0.5 })).toBe(triangle)
    const noise = getChipPeriodicWave(context, 'cycling-noise', 0.25, { seed: 0 })
    expect(getChipPeriodicWave(context, 'cycling-noise', 0.25, { seed: 1 })).not.toBe(noise)
    expect(getChipPeriodicWave(context, 'cycling-noise', 0.75, { seed: 0 })).toBe(noise)
    expect(createPeriodicWave).toHaveBeenCalledTimes(4)
  })
})

describe('virtual chip timer grid', () => {
  it('rounds timer counts without consulting the output sample rate', () => {
    expect(chipTimerFrequency(440)).toBe(CHIP_TIMER_CLOCK / 254)
    expect(chipTimerFrequency(440, 48000)).toBe(48000 / 109)
    expect(chipTimerFrequency(CHIP_TIMER_CLOCK / 10.49)).toBe(CHIP_TIMER_CLOCK / 10)
    expect(chipTimerFrequency(CHIP_TIMER_CLOCK / 10.51)).toBe(CHIP_TIMER_CLOCK / 11)
  })

  it('bounds the virtual register and rejects invalid clocks', () => {
    expect(chipTimerFrequency(1e10)).toBe(CHIP_TIMER_CLOCK)
    expect(chipTimerFrequency(1e-10)).toBe(CHIP_TIMER_CLOCK / 65536)
    expect(chipTimerFrequency(0)).toBe(0)
    expect(() => chipTimerFrequency(440, 0)).toThrow('clock')
  })
})
