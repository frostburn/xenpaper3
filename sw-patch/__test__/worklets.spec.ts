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

function retroOscillator(type: string, seed = 1) {
  return createProcessor('retro-oscillator', {
    processorOptions: { type, seed },
  })
}

function renderRetro(
  processor: Processor,
  frames: number,
  frequency: number,
  parameters: Record<string, Float32Array> = {},
): Float32Array {
  const output = new Float32Array(frames)
  processor.process([], [[output]], {
    ...playing,
    frequency: Float32Array.of(frequency),
    detune: Float32Array.of(0),
    pulseWidth: Float32Array.of(0.5),
    triangleBias: Float32Array.of(0.5),
    modulationRatioIndex: Float32Array.of(0),
    phaseDepth: Float32Array.of(0.125),
    dither: Float32Array.of(0),
    sampleRateDivisor: Float32Array.of(1),
    bitDepth: Float32Array.of(8),
    ...parameters,
  })
  return output
}

describe('SW Patch audio worklets', () => {
  it('quantizes signed amplitudes per channel and preserves silence', () => {
    const quantizer = createProcessor('quantizer', { processorOptions: { step: 0.25 } })
    const left = new Float32Array(4)
    const right = new Float32Array(4)
    const output = [[left, right]]

    expect(
      quantizer.process(
        [[Float32Array.of(0, 0.12, 0.28, 1.15), Float32Array.of(-0.74, -0.22, -0.51, 0)]],
        output,
      ),
    ).toBe(true)
    expect(left).toEqual(Float32Array.of(0, 0, 0.25, 1.25))
    expect(right).toEqual(Float32Array.of(-0.75, -0.25, -0.5, 0))
    quantizer.process([[]], output)
    expect(left).toEqual(new Float32Array(4))
    expect(right).toEqual(new Float32Array(4))
    quantizer.port.onmessage({ data: 'stop' })
    expect(quantizer.process([[]], output)).toBe(false)
  })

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

  it('latches frequency, detune and pulse width at cycle boundaries across blocks', () => {
    const pulse = retroOscillator('pulse')
    const first = renderRetro(pulse, 3, 8_000, {
      pulseWidth: Float32Array.of(1 / 3, 0, 0),
      frequency: Float32Array.of(8_000, 12_000, 12_000),
    })
    const second = renderRetro(pulse, 7, 8_000, {
      detune: Float32Array.of(1200, 1200, 1200, 1200, 0, 0, 0),
      pulseWidth: Float32Array.of(0, 0, 0, 2 / 3, 0, 0, 0),
    })
    expect(first).toEqual(Float32Array.of(1, 1, -1))
    expect(second).toEqual(Float32Array.of(-1, -1, -1, 1, 1, -1, -1))
  })

  it('randomly rounds the period and pulse width at their fractional probabilities', () => {
    const random = vi.spyOn(Math, 'random')
    try {
      random
        .mockReturnValueOnce(0.3) // 5.25 -> 5 samples
        .mockReturnValueOnce(0.25) // 2.5 -> 3 high samples
        .mockReturnValueOnce(0.2) // 5.25 -> 6 samples, with 3 exact high samples
        .mockReturnValueOnce(0.8) // 5.25 -> 5 samples
        .mockReturnValueOnce(0.75) // 2.5 -> 2 high samples
      const pulse = retroOscillator('pulse')
      const output = renderRetro(pulse, 16, sampleRate / 5.25, { dither: Float32Array.of(1) })
      expect(output).toEqual(
        Float32Array.of(1, 1, 1, -1, -1, 1, 1, 1, -1, -1, -1, 1, 1, -1, -1, -1),
      )
      expect(random).toHaveBeenCalledTimes(5)
    } finally {
      random.mockRestore()
    }
  })

  it('moves the triangle peak on the grid and quantizes both slopes', () => {
    const triangle = retroOscillator('triangle')
    const output = renderRetro(triangle, 10, sampleRate / 5, {
      bitDepth: Float32Array.of(2),
      triangleBias: Float32Array.of(0.4, 0, 0, 0, 0, 0.6, 0, 0, 0, 0),
    })
    expect(output).toEqual(
      Float32Array.of(-1, 1 / 3, 1, 1 / 3, -1 / 3, -1, -1 / 3, 1 / 3, 1, 1 / 3),
    )
  })

  it('interpolates between quantized noise samples across blocks', () => {
    const random = vi.spyOn(Math, 'random')
    try {
      random.mockReturnValueOnce(0.25).mockReturnValueOnce(0.75)
      const noise = retroOscillator('noise')
      const settings = { bitDepth: Float32Array.of(1), sampleRateDivisor: Float32Array.of(2) }
      const first = renderRetro(noise, 3, 12_000, settings)
      const second = renderRetro(noise, 5, 12_000, settings)
      expect(first).toEqual(Float32Array.of(0, -0.5, -1))
      expect(second).toEqual(Float32Array.of(-1, -1, 0, 1, 1))
      expect(random).toHaveBeenCalledTimes(2)
    } finally {
      random.mockRestore()
    }
  })

  it('repeats seeded noise by phase as period lengths change', () => {
    const slow = renderRetro(retroOscillator('cycling-noise', 0), 16, sampleRate / 8)
    const fast = renderRetro(retroOscillator('cycling-noise', 0), 4, sampleRate / 4)
    const otherSeed = renderRetro(retroOscillator('cycling-noise', 51), 8, sampleRate / 8)
    expect(slow.slice(0, 8)).toEqual(slow.slice(8))
    expect(slow.slice(0, 8).filter((_, index) => index % 2 === 0)).toEqual(fast)
    expect(otherSeed).not.toEqual(slow.slice(0, 8))
  })

  it('latches bit depth and undersampling changes on an existing voice at the cycle boundary', () => {
    const triangle = retroOscillator('triangle')
    const first = renderRetro(triangle, 3, 12_000, { bitDepth: Float32Array.of(2) })
    const second = renderRetro(triangle, 6, 12_000, {
      bitDepth: Float32Array.of(1),
      sampleRateDivisor: Float32Array.of(2),
    })

    expect(first).toEqual(Float32Array.of(-1, 1 / 3, 1))
    // The old slope finishes in the first frame, then the new cycle starts on a 2-frame grid.
    expect(second).toEqual(Float32Array.of(1 / 3, 1 / 3, -1 / 3, -1, 0, 1))
  })

  it('quantizes the ring-modulated product without quantizing either triangle first', () => {
    const ring = retroOscillator('ring-triangle')
    const output = renderRetro(ring, 5, sampleRate / 16, { bitDepth: Float32Array.of(2) })

    // At frame 2 the raw product is -0.5 * 0. Quantizing the inputs first would make it negative.
    expect(output).toEqual(Float32Array.of(1, 1 / 3, 1 / 3, -1 / 3, 1 / 3))
  })

  it('uses the bipolar modulator to wrap carrier phase and samples depth once per shared period', () => {
    const phase = retroOscillator('phase-triangle')
    const output = renderRetro(phase, 16, sampleRate / 8, {
      bitDepth: Float32Array.of(3),
      phaseDepth: Float32Array.from({ length: 16 }, (_, index) => (index === 0 ? 0.125 : 0)),
    })

    expect(output.slice(0, 8)).toEqual(
      Float32Array.of(-3 / 7, -3 / 7, 3 / 7, 3 / 7, 3 / 7, 3 / 7, -3 / 7, -3 / 7),
    )
    expect(output.slice(8)).toEqual(
      Float32Array.of(-1, -3 / 7, 1 / 7, 3 / 7, 1, 3 / 7, 1 / 7, -3 / 7),
    )
  })

  it('dithers only the shared period and latches a new ratio at its boundary across blocks', () => {
    const random = vi.spyOn(Math, 'random')
    try {
      random.mockReturnValueOnce(0.8).mockReturnValueOnce(0.15)
      const ring = retroOscillator('ring-triangle')
      const frequency = sampleRate / 10.25
      const settings = { bitDepth: Float32Array.of(2), dither: Float32Array.of(1) }
      const first = renderRetro(ring, 5, frequency, {
        ...settings,
        modulationRatioIndex: Float32Array.of(4, 8, 8, 8, 8), // Start at 2:3 and request 4:5.
      })
      const second = renderRetro(ring, 16, frequency, {
        ...settings,
        modulationRatioIndex: Float32Array.of(8),
      })

      expect(first).toEqual(Float32Array.of(1, -1 / 3, 1 / 3, -1 / 3, 1 / 3))
      expect(second.slice(0, 5)).toEqual(Float32Array.of(-1, 1 / 3, -1 / 3, 1 / 3, -1 / 3))
      const nextPeriod = renderRetro(retroOscillator('ring-triangle'), 11, sampleRate / 11, {
        bitDepth: settings.bitDepth,
        modulationRatioIndex: Float32Array.of(8),
      })
      expect(second.slice(5)).toEqual(nextPeriod)
      expect(random).toHaveBeenCalledTimes(2)
    } finally {
      random.mockRestore()
    }
  })
})
