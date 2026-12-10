import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPatch, type PlayableSynthPatch } from '../runtime'
import CHIP_PATCH from '../../src/patches/chip.swpatch?raw'
import { chipFourierCoefficients, chipWaveform } from '../chip'

class Parameter {
  value = 0
  setValueAtTime = vi.fn<(value: number, when: number) => void>()
  cancelScheduledValues = vi.fn<(when: number) => void>()
}

class Node extends EventTarget {
  connect = vi.fn<(target: unknown) => void>()
  disconnect = vi.fn<() => void>()
}

function audio() {
  const oscillators: Oscillator[] = []
  const worklets: Worklet[] = []
  const gains: Gain[] = []
  class Oscillator extends Node {
    detune = new Parameter()
    start = vi.fn<(when: number) => void>()
    stop = vi.fn<(when?: number) => void>()
    constructor(
      _context: unknown,
      readonly options: OscillatorOptions,
    ) {
      super()
      oscillators.push(this)
    }
  }
  class Gain extends Node {
    gain = new Parameter()
    constructor(
      _context: unknown,
      readonly options: GainOptions,
    ) {
      super()
      this.gain.value = options.gain ?? 1
      gains.push(this)
    }
  }
  class Worklet extends Node {
    port = {
      onmessage: null as ((event: { data: unknown }) => void) | null,
      postMessage: vi.fn<(message: unknown) => void>(),
    }
    parameters = new Map(
      ['startTime', 'stopped', 'gate', 'detune', 'duty', 'triangleRise', 'modulationDepth'].map(
        (name) => [name, new Parameter()],
      ),
    )
    constructor(
      _context: unknown,
      readonly name: string,
      readonly options: AudioWorkletNodeOptions,
    ) {
      super()
      worklets.push(this)
    }
  }
  vi.stubGlobal('OscillatorNode', Oscillator)
  vi.stubGlobal('GainNode', Gain)
  vi.stubGlobal('AudioWorkletNode', Worklet)
  const context = {
    currentTime: 0,
    sampleRate: 48000,
    createPeriodicWave: vi.fn<BaseAudioContext['createPeriodicWave']>(() => ({}) as PeriodicWave),
  } as unknown as BaseAudioContext
  return { context, oscillators, worklets, gains }
}

afterEach(() => vi.unstubAllGlobals())

describe('bundled Chip patch', () => {
  it('wires pitch, a clocked envelope and zero intrinsic gain, and schedules note-off on the audio clock', () => {
    const { context, worklets, gains } = audio()
    const patch = createPatch(CHIP_PATCH, context, {
      config: { outputFilter: false, tuning: 'timer', volumeCurve: 'db', envelopeRate: 64 },
    }) as PlayableSynthPatch
    const pitch = new Node()
    const destination = new Node()
    const shape = new Node()
    const off = patch.on(
      destination as unknown as AudioNode,
      1,
      pitch as unknown as AudioNode,
      0.8,
      0,
      0.12,
      0.5,
      0.04,
      shape,
    )
    const oscillator = worklets.find((node) => node.name === 'sw-patch-chip-oscillator')!
    const tuning = worklets.find((node) => node.name === 'sw-patch-chip-pitch')!
    const envelope = worklets.find((node) => node.name === 'sw-patch-chip-envelope')!
    expect(tuning.options.processorOptions).toEqual({ mode: 'timer', clockRate: 111860.8125 })
    expect(envelope.options.processorOptions).toEqual({
      attack: 0,
      decay: 0.12,
      sustain: 0.5,
      release: 0.04,
      velocity: 0.8,
      rate: 64,
      curve: 'db',
    })
    expect(envelope.options.outputChannelCount).toEqual([1])
    expect(pitch.connect).toHaveBeenCalledWith(tuning)
    expect(tuning.connect).toHaveBeenCalledWith(oscillator.parameters.get('detune'))
    expect(shape.connect).toHaveBeenCalledWith(oscillator.parameters.get('duty'))
    expect(Number(oscillator.parameters.get('duty')?.value)).toBe(0)
    expect(gains[0]!.gain.value).toBe(0)
    expect(envelope.connect).toHaveBeenCalledWith(gains[0]!.gain)
    expect(oscillator.parameters.get('startTime')!.setValueAtTime).toHaveBeenCalledWith(1, 1)
    expect(envelope.parameters.get('startTime')!.setValueAtTime).toHaveBeenCalledWith(1, 1)

    const cutoff = off(2)
    expect(cutoff).toBeCloseTo(2 + 0.04 + 1 / 64 + 0.05)
    expect(envelope.parameters.get('gate')!.setValueAtTime).toHaveBeenCalledWith(0, 2)
    expect(oscillator.parameters.get('stopped')!.setValueAtTime).toHaveBeenCalledWith(
      1,
      Number(cutoff),
    )
    expect(envelope.parameters.get('stopped')!.setValueAtTime).toHaveBeenCalledWith(
      1,
      Number(cutoff),
    )

    oscillator.port.onmessage?.({ data: 'ended' })
    expect(tuning.port.postMessage).toHaveBeenCalledWith('stop')
    expect(pitch.disconnect).toHaveBeenCalled()
    expect(oscillator.disconnect).toHaveBeenCalled()
    expect(shape.disconnect).toHaveBeenCalled()
    patch.dispose()
  })

  it('reuses the native chip waveform across voices and stops active native sources on disposal', () => {
    const { context, oscillators } = audio()
    const patch = createPatch(CHIP_PATCH, context, {
      config: { outputFilter: false, oscillatorType: 'cycling-noise' },
    }) as PlayableSynthPatch
    const destination = new Node() as unknown as AudioNode
    const pitch = new Node() as unknown as AudioNode
    // DAW lane gain is allowed above unity and multiplies note velocity.
    patch.on(destination, 1, pitch, 1.5)
    patch.on(destination, 1, pitch, 1.5)
    expect(context.createPeriodicWave).toHaveBeenCalledOnce()
    expect(oscillators[0]!.options.periodicWave).toBe(oscillators[1]!.options.periodicWave)
    patch.dispose()
    for (const oscillator of oscillators) {
      expect(oscillator.stop).toHaveBeenCalledOnce()
      expect(oscillator.disconnect).toHaveBeenCalledWith()
    }
  })

  it.each([
    [-1.25, 0.05],
    [1.25, 0.5],
  ])('adds a one-shot parameter offset with peak %s and decay %s', (peak, decay) => {
    const { context, worklets, gains } = audio()
    const patch = createPatch(CHIP_PATCH, context, {
      config: {
        outputFilter: false,
        oscillatorType: 'phase-modulation',
        carrierIndex: 8,
        modulatorIndex: 12,
      },
    }) as PlayableSynthPatch
    const shape = new Node()
    const pluck = { attack: 0.01, peak, decay }
    const off = patch.on(
      new Node() as unknown as AudioNode,
      1,
      new Node() as unknown as AudioNode,
      0.8,
      0,
      0.12,
      0.5,
      0.1,
      shape,
      pluck,
    )
    const oscillator = worklets.find((node) => node.name === 'sw-patch-chip-oscillator')!
    expect(oscillator.options.processorOptions).toMatchObject({ carrier: 8, modulator: 12 })
    const depth = oscillator.parameters.get('modulationDepth')
    const envelopes = worklets.filter((node) => node.name === 'sw-patch-chip-envelope')
    expect(envelopes).toHaveLength(2)
    const [pluckEnvelope, volumeEnvelope] = envelopes
    expect(pluckEnvelope!.options.processorOptions).toEqual({
      attack: 0.01,
      decay,
      sustain: 0,
      release: 0,
      velocity: 1,
      rate: 240,
      curve: 'linear',
      peakAtAttackEnd: true,
    })
    expect(gains[0]?.gain.value).toBe(peak)
    expect(shape.connect).toHaveBeenCalledWith(depth)
    expect(pluckEnvelope!.connect).toHaveBeenCalledWith(gains[0])
    expect(gains[0]?.connect).toHaveBeenCalledWith(depth)
    const noteEnd = 1.02
    const cutoff = Number(off(noteEnd))
    const pluckStop = pluckEnvelope!.parameters.get('stopped')?.setValueAtTime
    const pluckEnd = 1 + pluck.attack + decay
    expect(pluckStop?.mock.calls).toEqual(
      pluckEnd > cutoff
        ? [
            [1, pluckEnd],
            [1, cutoff],
          ]
        : [[1, pluckEnd]],
    )
    expect(pluckEnvelope!.parameters.get('gate')?.setValueAtTime).not.toHaveBeenCalled()
    expect(volumeEnvelope!.parameters.get('gate')?.setValueAtTime).toHaveBeenCalledWith(0, noteEnd)
    expect(volumeEnvelope!.parameters.get('stopped')?.setValueAtTime).toHaveBeenCalledWith(
      1,
      cutoff,
    )
    patch.dispose()
  })

  it.each([
    ['noise-93', 'noise93Seed', 2],
    ['noise-127', 'noise127Seed', 7],
    ['cycling-noise', 'cyclingNoiseSeed', 0],
  ] as const)('uses the bundled patch seed for %s', (oscillatorType, key, seed) => {
    const { context } = audio()
    const patch = createPatch(CHIP_PATCH, context, {
      config: { oscillatorType, [key]: seed, outputFilter: false },
    }) as PlayableSynthPatch
    patch.on(new Node() as unknown as AudioNode, 1, new Node() as unknown as AudioNode, 0.8)
    const { real, imag } = chipFourierCoefficients(chipWaveform(oscillatorType, undefined, seed))
    expect(context.createPeriodicWave).toHaveBeenCalledWith(real, imag, {
      disableNormalization: true,
    })
    patch.dispose()
  })

  it.each([
    ["ChipOscillatorNode(type = 'missing')", 'type'],
    ["ChipOscillatorNode(type = 'sawtooth')", 'type'],
    ['ChipOscillatorNode(duty = 1.3)', 'duty'],
    ["ChipOscillatorNode(type = 'triangle', triangleRise = -1)", 'triangleRise'],
    ["ChipOscillatorNode(type = 'phase-modulation', modulatorIndex = 128)", 'indices'],
    ["ChipOscillatorNode(type = 'phase-modulation', carrierIndex = 0)", 'indices'],
    [
      "ChipOscillatorNode(type = 'phase-modulation', modulationDepth = 'invalid')",
      'modulationDepth',
    ],
    ["ChipPitchNode(mode = 'missing')", 'mode'],
    ['ChipPitchNode(clockRate = 0)', 'clockRate'],
    ['ChipEnvelopeNode(rate = 0)', 'rate'],
    ['ChipEnvelopeNode(rate = 2001)', 'rate'],
    ['ChipEnvelopeNode(attack = -1ms)', 'attack'],
    ['ChipEnvelopeNode(sustain = 2)', 'sustain'],
    ["ChipEnvelopeNode(curve = 'missing')", 'curve'],
  ])('rejects invalid construction %s', (expression, field) => {
    const { context } = audio()
    expect(() => createPatch(`source = ${expression}\n`, context)).toThrow(field)
  })
})
