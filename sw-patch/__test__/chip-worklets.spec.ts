import { describe, expect, it, vi } from 'vitest'
import { centsToValue, valueToCents } from 'xen-dev-utils'
import { chipTimerFrequency } from '../chip'
import { WORKLET_SOURCE } from '../worklets/source'

interface Processor {
  port: { postMessage(data: unknown): void }
  process(
    inputs: Float32Array[][],
    outputs: Float32Array[][],
    parameters?: Record<string, Float32Array>,
  ): boolean
}
type ProcessorConstructor = new (options: AudioWorkletNodeOptions) => Processor

function createProcessor(name: string, processorOptions = {}, sampleRate = 48000) {
  const processors = new Map<string, ProcessorConstructor>()
  new Function(
    'AudioWorkletProcessor',
    'registerProcessor',
    'sampleRate',
    'currentTime',
    WORKLET_SOURCE,
  )(
    class {
      port = { postMessage: vi.fn<(data: unknown) => void>() }
    },
    (key: string, processor: ProcessorConstructor) => processors.set(key, processor),
    sampleRate,
    0,
  )
  return new (processors.get(`sw-patch-chip-${name}`)!)({ processorOptions })
}

function renderEnvelope(
  processor: Processor,
  length: number,
  gate = Float32Array.of(1),
  startTime = Float32Array.of(0),
  stopped = Float32Array.of(0),
) {
  const result = new Float32Array(length)
  processor.process([], [[result]], { gate, startTime, stopped })
  return result
}

function renderOscillator(type: string, shape: Record<string, Float32Array>, frequency = 1) {
  const osc = createProcessor('oscillator', { type, carrier: 1, modulator: 3 })
  const output = new Float32Array(400)
  const params = {
    startTime: Float32Array.of(0),
    stopped: Float32Array.of(0),
    frequency: Float32Array.of(frequency),
    detune: Float32Array.of(0),
    duty: Float32Array.of(0.25),
    triangleRise: Float32Array.of(0.5),
    modulationDepth: Float32Array.of(0),
    ...shape,
  }
  osc.process([], [[output]], params)
  return output
}

describe('automatable Chip oscillator', () => {
  it('uses phase modulation depths above the slider range and below zero', () => {
    const render = (depth: number) =>
      renderOscillator('phase-modulation', { modulationDepth: Float32Array.of(depth) }, 440)
    expect(render(2.25)).not.toEqual(render(1.5))
    expect(render(1.5)).not.toEqual(render(1))
    expect(render(-1.25)).not.toEqual(render(0))
  })

  it('rounds pulse duty and triangle rise during a fractional pitch period', () => {
    const values = (first: number, second: number) =>
      Float32Array.from({ length: 400 }, (_, i) => (i < 160 ? first : second))
    const pulse = renderOscillator('pulse', { duty: values(0.13, 0.72) })
    expect(pulse[150]).toBeCloseTo(1.75)
    expect(pulse[190]).toBeCloseTo(0.5)
    const triangle = renderOscillator('triangle', { triangleRise: values(0.04, 0.95) })
    expect(triangle[150]).toBeCloseTo(1)
    expect(triangle[190]).toBeCloseTo(-1)
  })

  it('changes phase depth in the middle of a cycle while retaining the same phase', () => {
    const frequency = 119.5
    const dry = renderOscillator('phase-modulation', {}, frequency)
    const wet = renderOscillator(
      'phase-modulation',
      { modulationDepth: Float32Array.of(0.125) },
      frequency,
    )
    const automated = renderOscillator(
      'phase-modulation',
      {
        modulationDepth: Float32Array.from({ length: 400 }, (_, index) =>
          index < 160 ? 0 : 0.125,
        ),
      },
      frequency,
    )
    expect(automated.slice(0, 160)).toEqual(dry.slice(0, 160))
    expect(automated.slice(180)).toEqual(wet.slice(180))
    expect(automated.slice(180)).not.toEqual(dry.slice(180))
  })
})

describe('chip pitch worklet', () => {
  it.each([44100, 48000])('preserves arbitrary detune and glides at %i Hz', (sampleRate) => {
    const pitch = createProcessor('pitch', { mode: 'exact' }, sampleRate)
    const input = Float32Array.from({ length: 273 }, (_, index) => -1371.3 + index * 0.73)
    const output = new Float32Array(input.length)
    pitch.process([[input]], [[output]])
    expect(output).toEqual(input)
  })

  it('uses the same timer formula as the UI across fractional pitch changes', () => {
    const pitch = createProcessor('pitch', { mode: 'timer', clockRate: 111860.8125 })
    const input = Float32Array.of(-6000, -1173.2, 0, 38.71, 701.955, 4817.3)
    const output = new Float32Array(input.length)
    pitch.process([[input]], [[output]])
    const expected = Float32Array.from(input, (detune) =>
      valueToCents(chipTimerFrequency(440 * centsToValue(detune)) / 440),
    )
    expect(output).toEqual(expected)
  })
})

describe('clocked chip envelope', () => {
  it('reaches the pluck peak between ticks and decays while the gate is still open', () => {
    const env = createProcessor(
      'envelope',
      { attack: 0.013, decay: 0.029, sustain: 0, rate: 100, peakAtAttackEnd: true },
      1000,
    )
    const output = renderEnvelope(
      env,
      60,
      undefined,
      undefined,
      Float32Array.from({ length: 60 }, (_, frame) => Number(frame >= 42)),
    )
    expect(output[0]).toBe(0)
    expect(output[12]).toBeLessThan(1)
    expect(output[13]).toBe(1)
    expect(output[20]).toBeLessThan(output[13]!)
    expect(output[30]).toBeLessThan(output[20]!)
    expect(output[42]).toBe(0)
    expect(output[59]).toBe(0)
    expect(Math.max(...output)).toBe(1)
  })

  it('updates 16-level gain only at its own clock ticks', () => {
    const sampleRate = 48000
    const rate = 240
    const env = createProcessor(
      'envelope',
      {
        attack: 0.05,
        decay: 0.05,
        sustain: 0.5,
        rate,
        velocity: 0.8,
      },
      sampleRate,
    )
    const output = renderEnvelope(env, 6000)
    const changedAt = output.reduce<number[]>((frames, value, frame) => {
      if (frame > 0 && value !== output[frame - 1]) frames.push(frame)
      return frames
    }, [])
    expect(changedAt.every((frame) => frame % (sampleRate / rate) === 0)).toBe(true)
    for (let frame = 1; frame < output.length; frame += 1) {
      expect((output[frame]! / 0.8) * 15).toBeCloseTo(Math.round((output[frame]! / 0.8) * 15), 5)
    }
    expect(output[0]).toBe(0)
    expect(output[2400]).toBeCloseTo(0.8)
    expect(output[5999]).toBeCloseTo((0.8 * 8) / 15)
  })

  it('keeps a fractional clock phase across irregular render blocks', () => {
    const options = { attack: 0.043, decay: 0.079, sustain: 0.4, rate: 73, release: 0.037 }
    const whole = createProcessor('envelope', options, 44100)
    const split = createProcessor('envelope', options, 44100)
    const length = 14000
    const gate = Float32Array.from({ length }, (_, frame) => (frame < 11003 ? 1 : 0))
    const expected = renderEnvelope(whole, length, gate)
    const actual = new Float32Array(length)
    const widths = [128, 37, 91, 511]
    let frame = 0
    let block = 0
    while (frame < length) {
      const end = Math.min(length, frame + widths[block++ % widths.length]!)
      actual.set(renderEnvelope(split, end - frame, gate.subarray(frame, end)), frame)
      frame = end
    }
    expect(actual).toEqual(expected)
  })

  it.each(['linear', 'db'])('releases from the held level during attack with %s gain', (curve) => {
    const env = createProcessor('envelope', { attack: 0.2, release: 0.1, rate: 60, curve })
    const off = 4700
    const output = renderEnvelope(
      env,
      11000,
      Float32Array.from({ length: 11000 }, (_, frame) => (frame < off ? 1 : 0)),
    )
    expect(output[off]).toBe(output[off - 1])
    expect(output[off]!).toBeGreaterThan(0)
    for (let frame = off; frame < output.length; frame += 1) {
      expect(output[frame]!).toBeLessThanOrEqual(output[frame - 1]!)
    }
    expect(output[output.length - 1]).toBe(0)
  })

  it('handles zero attack and zero release at the scheduled audio samples', () => {
    const env = createProcessor('envelope', { attack: 0, decay: 1, release: 0, rate: 60 })
    const output = renderEnvelope(
      env,
      10,
      Float32Array.of(1, 1, 1, 1, 1, 1, 1, 0, 0, 0),
      Float32Array.of(-1, -1, -1, 0, 0, 0, 0, 0, 0, 0),
    )
    expect(output).toEqual(Float32Array.of(0, 0, 0, 1, 1, 1, 1, 0, 0, 0))
  })

  it('uses a 2 dB ladder above silence, with velocity outside the ladder', () => {
    const env = createProcessor('envelope', {
      attack: 0,
      decay: 0,
      sustain: 14 / 15,
      velocity: 0.5,
      curve: 'db',
    })
    expect(renderEnvelope(env, 1)[0]).toBeCloseTo(0.5 * 10 ** (-2 / 20), 7)
  })

  it('finishes at the scheduled stop and reports ended once', () => {
    const env = createProcessor('envelope', { attack: 0, decay: 1 })
    const output = renderEnvelope(env, 4, undefined, undefined, Float32Array.of(0, 0, 1, 1))
    expect(output).toEqual(Float32Array.of(1, 1, 0, 0))
    expect(env.port.postMessage).toHaveBeenCalledExactlyOnceWith('ended')
    expect(env.process([], [[new Float32Array(2)]], {})).toBe(false)
    expect(env.port.postMessage).toHaveBeenCalledOnce()
  })
})
