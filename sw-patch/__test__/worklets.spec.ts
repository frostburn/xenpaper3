import { describe, expect, it, vi } from 'vitest'
import { WORKLET_SOURCE } from '../worklets/source'

interface Processor {
  port: { onmessage(event: { data: unknown }): void; postMessage(data: unknown): void }
  process(
    inputs: Float32Array[][],
    outputs: Float32Array[][],
    parameters?: Record<string, Float32Array>,
  ): boolean
}

type ProcessorConstructor = new (options: AudioWorkletNodeOptions) => Processor
const sampleRate = 48000
const loadWorklets = new Function(
  'AudioWorkletProcessor',
  'registerProcessor',
  'sampleRate',
  'currentTime',
  WORKLET_SOURCE,
)
function createProcessor(name: string, options: AudioWorkletNodeOptions = {}, currentTime = 0) {
  const processors = new Map<string, ProcessorConstructor>()
  loadWorklets(
    class {
      port = { postMessage: vi.fn<(data: unknown) => void>() }
    },
    (key: string, processor: ProcessorConstructor) => processors.set(key, processor),
    sampleRate,
    currentTime,
  )
  const Constructor = processors.get('sw-patch-' + name)!
  return new Constructor(options)
}

const playing = { startTime: Float32Array.of(0), stopped: Float32Array.of(0) }

describe('SW Patch audio worklets', () => {
  it('reads stereo, mono and disconnected ports across render blocks', () => {
    const power = createProcessor('pow')
    const output = [new Float32Array(2), new Float32Array(2)]
    const exponents = [Float32Array.of(3, 2)]

    power.process([[Float32Array.of(2, 3), Float32Array.of(4, 5)], exponents], [output])
    expect(output).toEqual([Float32Array.of(8, 9), Float32Array.of(64, 25)])
    power.process([[Float32Array.of(-2, 3)], exponents], [output])
    expect(output).toEqual([Float32Array.of(-8, 9), Float32Array.of(-8, 9)])
    power.process([[], exponents], [output])
    expect(output).toEqual([Float32Array.of(0, 0), Float32Array.of(0, 0)])

    power.port.onmessage({ data: 'stop' })
    expect(power.process([[], []], [output])).toBe(false)
  })

  it.each([1, 2, 3, 4, 5])('passes exactly %i inputs to variadic math', (arity) => {
    const maximum = createProcessor('max')
    const inputs = Array.from({ length: arity }, (_, i) => [Float32Array.of(i - 6, i + 1)])
    const output = new Float32Array(2)
    maximum.process(inputs, [[output]])
    expect(output).toEqual(Float32Array.of(arity - 7, arity))
  })

  it('reads an unconnected branch of where() as silence', () => {
    const where = createProcessor('where')
    const output = new Float32Array(2)
    where.process([[Float32Array.of(0, 1)], [Float32Array.of(2, 3)], []], [[output]])
    expect(output).toEqual(Float32Array.of(0, 3))
  })

  it('keeps the soft oscillator phase across blocks and follows audio-rate detune', () => {
    const oscillator = createProcessor('soft-square')
    const parameters = {
      ...playing,
      frequency: Float32Array.of(sampleRate / 4),
      detune: Float32Array.of(0, 1200),
      bite: Float32Array.of(0.5),
    }
    const output = new Float32Array(2)
    oscillator.process([], [[output]], parameters)
    expect(output).toEqual(Float32Array.of(1, -1))
    oscillator.process([], [[output]], parameters)
    expect(output[0]).toBeCloseTo(0)
    expect(output[1]).toBeCloseTo(0)
  })

  it('keeps each pink-noise chunk centered and normalized across render boundaries', () => {
    const noise = createProcessor('driven-noise', { processorOptions: { color: 'pink' } })
    const parameters = {
      ...playing,
      frequency: Float32Array.of(sampleRate),
      detune: Float32Array.of(0),
    }
    const samples = new Float32Array(384)
    // The 128-sample noise chunks straddle these 96-frame render blocks.
    for (let frame = 0; frame < samples.length; frame += 96) {
      noise.process([], [[samples.subarray(frame, frame + 96)]], parameters)
    }
    for (let frame = 0; frame < samples.length; frame += 128) {
      const chunk = samples.subarray(frame, frame + 128)
      expect(chunk.reduce((sum, value) => sum + value, 0) / chunk.length).toBeCloseTo(0, 7)
      expect(Math.max(...chunk.map(Math.abs))).toBe(1)
    }
  })

  it('renders only the active frames and reports ended once', () => {
    const currentTime = 32768
    const time = createProcessor('time', {}, currentTime)
    const start = currentTime + 1 / sampleRate
    const high = Math.fround(start)
    const parameters = {
      startTime: Float32Array.of(-1, high, high, high, high),
      startTimeRemainder: Float32Array.of(start - high),
      stopped: Float32Array.of(0, 0, 0, 0, 1),
    }
    const output = new Float32Array(5)
    expect(time.process([], [[output]], parameters)).toBe(false)
    expect(output[0]).toBe(0)
    expect(output[1]).toBe(0)
    expect(output[2]).toBeCloseTo(1 / sampleRate, 9)
    expect(output[3]).toBeCloseTo(2 / sampleRate, 9)
    expect(output[4]).toBe(0)
    parameters.stopped = Float32Array.of(1)
    expect(time.process([], [[output]], parameters)).toBe(false)
    expect(time.port.postMessage).toHaveBeenCalledExactlyOnceWith('ended')
  })
})
