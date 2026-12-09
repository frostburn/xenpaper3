import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EffectPatch, PlayableDrumkitPatch, PlayableSynthPatch } from '../../sw-patch'
import type { SampledDrumkit, SampledInstrument } from '../../sw-seq'
import { DawAudioEngine } from '../daw/audio-engine'
import type { PlaybackPlan } from '../daw/playback-plan'
import { TempoMap } from '../daw/timeline'
import { WebAudioPlaybackSession } from '../daw/web-audio-playback'
import { chipPatchConfig, DEFAULT_CHIP_SETTINGS } from '../patches/chip'

class MockAudioParam {
  value = 0
  readonly values: Array<{ value: number; time: number }> = []
  readonly curves: Array<{ values: number[]; time: number; duration: number }> = []
  readonly cancellations: number[] = []

  setValueAtTime(value: number, time: number): MockAudioParam {
    this.value = value
    this.values.push({ value, time })
    return this
  }

  setValueCurveAtTime(values: Float32Array, time: number, duration: number): MockAudioParam {
    this.curves.push({ values: [...values], time, duration })
    return this
  }

  cancelScheduledValues(time: number): MockAudioParam {
    this.cancellations.push(time)
    return this
  }
}

class MockGainNode {
  static readonly instances: MockGainNode[] = []
  readonly gain = new MockAudioParam()
  readonly connections: unknown[] = []
  disconnected = false

  constructor(
    readonly context: BaseAudioContext,
    options: GainOptions = {},
  ) {
    this.gain.value = options.gain ?? 1
    MockGainNode.instances.push(this)
  }

  connect(target: unknown): unknown {
    this.connections.push(target)
    return target
  }

  disconnect(): void {
    this.disconnected = true
  }
}

class MockConstantSource extends EventTarget {
  readonly offset = new MockAudioParam()
  readonly starts: number[] = []
  readonly stops: number[] = []
  disconnected = false
  targetedConnectionActive = false

  start(time = 0): void {
    this.starts.push(time)
  }

  stop(time = 0): void {
    this.stops.push(time)
  }

  disconnect(): void {
    this.disconnected = true
  }
}

class MockAudioContext {
  currentTime = 0
  readonly sampleRate = 10
  readonly destination = {} as AudioDestinationNode
  readonly sources: MockConstantSource[] = []
  readonly close = vi.fn<() => Promise<void>>(() => Promise.resolve())

  createConstantSource(): ConstantSourceNode {
    const source = new MockConstantSource()
    this.sources.push(source)
    return source as unknown as ConstantSourceNode
  }
}

const createPlan = (): PlaybackPlan => ({
  startBeat: 0,
  startTime: 0,
  endBeat: 1,
  endTime: 1,
  tempoMap: new TempoMap([]),
  lanes: [
    {
      id: 'lead',
      name: 'Lead',
      kind: 'instrument',
      instrument: { type: 'patch', patchPreset: 'custom patch', oscillatorType: 'triangle' },
      gain: 0.5,
      notes: [
        {
          startBeat: 0,
          endBeat: 1,
          when: 0,
          duration: 1,
          velocity: 0.8,
          envelope: { attack: 0.1, decay: 0.2, sustain: 0.7, release: 0.3 },
          pitch: {
            initialValue: 0,
            curves: [
              {
                offset: 0.5,
                duration: 0.5,
                startValue: 100,
                values: [100, 200],
              },
            ],
          },
        },
      ],
    },
  ],
})

beforeEach(() => {
  MockGainNode.instances.length = 0
  vi.stubGlobal('GainNode', MockGainNode)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('Web Audio playback session', () => {
  it('schedules continuous effect curves without pitch conversion or overlapping steps', () => {
    const context = new MockAudioContext()
    context.currentTime = 3
    const config = { delayTime: 0.25, feedback: 0.2, wet: 0.35, separation: 1 }
    const empty = { initialValue: 0, curves: [] }
    const plan: PlaybackPlan = {
      ...createPlan(),
      effects: [
        {
          id: 'delay',
          name: 'Delay',
          patchPreset: 'ping-pong-delay',
          gain: 1,
          config,
          automation: {
            delayTime: { ...empty, initialValue: 0.25 },
            wet: { ...empty, initialValue: 0.35 },
            separation: { ...empty, initialValue: 1 },
            feedback: {
              initialValue: 0.2,
              curves: [
                { offset: 0, duration: 0.75, startValue: 0.2, values: [0.2, 0.5, 0.8] },
                { offset: 0.75, duration: 0.25, startValue: 0.8, values: [0.8, 0.4] },
              ],
            },
          },
          configChanges: [
            { when: 0.25, config: { ...config, wet: 0.7 } },
            { when: 0.75, config: { ...config, feedback: 0.8, wet: 0.7 } },
            { when: 1, config: { ...config, feedback: 0.4, wet: 0.7 } },
          ],
        },
      ],
    }
    const session = new WebAudioPlaybackSession(context as unknown as AudioContext, plan, {
      patchFactory: () =>
        ({
          on: () => (end: number) => end,
          dispose: vi.fn<PlayableSynthPatch['dispose']>(),
        }) as unknown as PlayableSynthPatch,
      effectFactory: () =>
        ({
          connect: vi.fn<EffectPatch['connect']>(),
          dispose: vi.fn<EffectPatch['dispose']>(),
        }) as unknown as EffectPatch,
    })
    session.start()
    const feedback = context.sources[1]!.offset
    expect(feedback.curves).toHaveLength(2)
    expect(feedback.curves[0]!.values[0]).toBeCloseTo(0.2)
    expect(feedback.curves[0]!.values[2]).toBeCloseTo(0.8)
    expect(feedback.curves[0]!.time).toBe(3)
    expect(feedback.curves[0]!.time + feedback.curves[0]!.duration).toBeLessThan(3.75)
    expect(feedback.values.some(({ time }) => time === 3.25)).toBe(false)
    expect(context.sources[2]!.offset.values).toContainEqual({ value: 0.7, time: 3.25 })
    session.dispose()
  })

  it('uses timeout scheduling instead of Web Audio timing sources in Safari', () => {
    vi.useFakeTimers()
    vi.stubGlobal('navigator', {
      platform: 'MacIntel',
      maxTouchPoints: 0,
      userAgent: 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15',
    })
    const context = new MockAudioContext()
    const session = new WebAudioPlaybackSession(context as unknown as AudioContext, createPlan(), {
      patchFactory: () =>
        ({ on: () => (end: number) => end, dispose: () => {} }) as unknown as PlayableSynthPatch,
    })

    session.start()

    // The only source belongs to the synth voice; the transport itself uses timeouts.
    expect(context.sources).toHaveLength(1)
    session.stop()
  })

  it('keeps Web Audio timing sources in Chrome on macOS', () => {
    vi.stubGlobal('navigator', {
      platform: 'MacIntel',
      maxTouchPoints: 0,
      userAgent: 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/128.0.0.0 Safari/537.36',
    })
    const context = new MockAudioContext()
    const session = new WebAudioPlaybackSession(context as unknown as AudioContext, createPlan(), {
      patchFactory: () =>
        ({ on: () => (end: number) => end, dispose: () => {} }) as unknown as PlayableSynthPatch,
    })

    session.start()

    // One source belongs to the synth voice and the other is the transport ticker.
    expect(context.sources).toHaveLength(2)
    session.stop()
  })

  it('dispatches named drum notes without creating pitch signals', () => {
    const context = new MockAudioContext()
    const hit = vi.fn<PlayableDrumkitPatch['hit']>(() => (end) => end + 0.1)
    const dispose = vi.fn<() => void>()
    const drumkitFactory = vi.fn<(_: string, __: BaseAudioContext) => PlayableDrumkitPatch>(
      () => ({ drumNames: ['bd'], hit, dispose, ready: Promise.resolve() }) as PlayableDrumkitPatch,
    )
    const pitchedPlan = createPlan()
    const plan: PlaybackPlan = {
      ...pitchedPlan,
      lanes: [
        {
          id: pitchedPlan.lanes[0]!.id,
          name: pitchedPlan.lanes[0]!.name,
          gain: pitchedPlan.lanes[0]!.gain,
          kind: 'drum',
          drumkit: { type: 'patch', patchPreset: 'drumkit' },
          notes: [{ ...pitchedPlan.lanes[0]!.notes[0]!, sample: 'bd' }],
        },
      ],
    }
    const session = new WebAudioPlaybackSession(context as unknown as AudioContext, plan, {
      drumkitFactory,
    })

    session.start()

    expect(drumkitFactory).toHaveBeenCalledOnce()
    expect(hit).toHaveBeenCalledWith('bd', MockGainNode.instances[0], 0.2, 0.4, 0.1, 0.2, 0.7, 0.3)
    // The transport owns one timing source; drum playback adds no pitch source.
    expect(context.sources).toHaveLength(1)
    session.stop()
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('dispatches drum notes to a prepared sampled drumkit', () => {
    const context = new MockAudioContext()
    const hit = vi.fn<SampledDrumkit['hit']>(() => (end) => end)
    const dispose = vi.fn<() => void>()
    const sampledKit = { hit, dispose } as unknown as SampledDrumkit
    const drumkitFactory = vi.fn<(_: string, __: BaseAudioContext) => PlayableDrumkitPatch>()
    const pitchedPlan = createPlan()
    const plan: PlaybackPlan = {
      ...pitchedPlan,
      lanes: [
        {
          id: 'samples',
          name: pitchedPlan.lanes[0]!.name,
          gain: pitchedPlan.lanes[0]!.gain,
          kind: 'drum',
          drumkit: { type: 'samples', url: '', strudelJson: { bd: ['bd.wav'] } },
          notes: [{ ...pitchedPlan.lanes[0]!.notes[0]!, sample: 'bd' }],
        },
      ],
    }
    const session = new WebAudioPlaybackSession(context as unknown as AudioContext, plan, {
      drumkitFactory,
      sampledDrumkits: new Map([['samples', sampledKit]]),
    })

    session.start()

    expect(hit).toHaveBeenCalledWith('bd', MockGainNode.instances[0], 0.2, { gain: 0.4 })
    expect(drumkitFactory).not.toHaveBeenCalled()
    session.stop()
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('dispatches pitched notes to a sampled instrument with envelope velocity and release', () => {
    const context = new MockAudioContext()
    const note = vi.fn<SampledInstrument['note']>(() => (end) => end + 0.3)
    const dispose = vi.fn<() => void>()
    const sampled = { note, dispose } as unknown as SampledInstrument
    const plan = createPlan()
    const lane = plan.lanes[0]!
    if (lane.kind !== 'instrument') throw new Error('Expected instrument lane')
    const session = new WebAudioPlaybackSession(
      context as unknown as AudioContext,
      {
        ...plan,
        lanes: [
          {
            ...lane,
            instrument: {
              type: 'samples',
              url: '',
              doughJson: { piano: { C4: 'C4.mp3' } },
              instrument: 'piano',
            },
          },
        ],
      },
      { sampledInstruments: new Map([['lead', sampled]]) },
    )

    session.start()

    expect(note).toHaveBeenCalledWith(
      60,
      MockGainNode.instances[0],
      0.2,
      expect.objectContaining({ velocity: 0.4, release: 0.3 }),
    )
    const detune = new MockAudioParam()
    note.mock.calls[0]![3]!.configureDetune?.(detune as unknown as AudioParam)
    expect(detune.values).toEqual([
      { value: 0, time: 0.2 },
      { value: 100, time: 0.7 },
    ])
    expect(detune.curves[0]!.values).toEqual([100, 200])
    session.stop()
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('provides a shared rampable spread signal and fixed voice count to the unison patch', () => {
    const context = new MockAudioContext()
    const plan = createPlan()
    const lane = plan.lanes[0]!
    if (lane.kind !== 'instrument') throw new Error('Expected instrument')
    const patchFactory = vi.fn<() => PlayableSynthPatch>(() => ({
      on: () => (end) => end,
      dispose: vi.fn<PlayableSynthPatch['dispose']>(),
      ready: Promise.resolve(),
    }))
    const session = new WebAudioPlaybackSession(
      context as unknown as AudioContext,
      {
        ...plan,
        lanes: [
          {
            ...lane,
            instrument: {
              type: 'patch',
              patchPreset: 'unison',
              oscillatorType: 'rich',
              numberOfVoices: 7,
            },
            spread: {
              initialValue: 0,
              changes: [],
              curves: [{ offset: 0, duration: 2, startValue: 0, values: [0, 20, 40] }],
            },
          },
        ],
      },
      { patchFactory },
    )
    session.start()
    const [source, , options] = (
      patchFactory.mock.calls as unknown as [string, unknown, { config: Record<string, unknown> }][]
    )[0]!
    expect(source).toContain('UnisonOscillator(numberOfVoices = numberOfVoices, spread = 0c)')
    expect(options.config).toEqual({
      oscillatorType: 'rich',
      numberOfVoices: 7,
      spread: context.sources[0],
    })
    expect(context.sources[0]!.offset.values).toEqual([
      { value: 0, time: 0 },
      { value: 0, time: 0 },
    ])
    expect(context.sources[0]!.offset.curves[0]!.values).toEqual([0, 20, 40])
    session.stop()
    expect(context.sources[0]!.disconnected).toBe(true)
    expect(context.sources[0]!.stops).toContain(0)
  })

  it('passes driven-noise settings to the bundled patch', () => {
    const context = new MockAudioContext()
    const plan = createPlan()
    const lane = plan.lanes[0]!
    if (lane.kind !== 'instrument') throw new Error('Expected instrument lane')
    const drivenNoisePlan: PlaybackPlan = {
      ...plan,
      lanes: [
        {
          ...lane,
          instrument: {
            type: 'patch',
            patchPreset: 'driven-noise',
            oscillatorType: 'sawtooth',
            color: 'blue',
            interpolation: 'impulse',
          },
        },
      ],
    }
    const patchFactory = vi.fn<
      (
        source: string,
        context: BaseAudioContext,
        options: { config: Record<string, unknown> },
      ) => PlayableSynthPatch
    >(() => ({
      on: () => (end) => end,
      dispose: vi.fn<() => void>(),
      ready: Promise.resolve(),
    }))
    const session = new WebAudioPlaybackSession(
      context as unknown as AudioContext,
      drivenNoisePlan,
      {
        patchFactory,
      },
    )

    session.start()

    expect(patchFactory.mock.calls[0]?.[0]).toContain("config color: string = 'white'")
    expect(patchFactory.mock.calls[0]?.[2]).toEqual({
      config: { color: 'blue', interpolation: 'impulse' },
    })
  })

  it('passes the Chip baseline signal and the note parameter envelope separately', () => {
    const context = new MockAudioContext()
    const plan = createPlan()
    const lane = plan.lanes[0]!
    if (lane.kind !== 'instrument') throw new Error('Expected instrument lane')
    const chip = {
      ...DEFAULT_CHIP_SETTINGS,
      tuning: 'timer' as const,
      duty: 0.125,
      clockRate: 125000,
      envelopeRate: 64,
      volumeCurve: 'db' as const,
      outputFilter: false,
    }
    const parameterEnvelope = {
      attack: 0.01,
      decay: 0.08,
      sustain: 0.2,
      release: 0.12,
      amount: -0.25,
    }
    const chipPlan: PlaybackPlan = {
      ...plan,
      lanes: [
        {
          ...lane,
          instrument: { type: 'patch', patchPreset: 'chip', oscillatorType: 'pulse', chip },
          chipShape: { initialValue: 0.125, changes: [{ when: 0.5, value: 0.75 }], curves: [] },
          notes: lane.notes.map((note) => ({ ...note, parameterEnvelope })),
        },
      ],
    }
    const on = vi.fn<PlayableSynthPatch['on']>(() => (end) => end)
    const patchFactory = vi.fn<() => PlayableSynthPatch>(() => ({
      on,
      dispose: () => {},
      ready: Promise.resolve(),
    }))
    const session = new WebAudioPlaybackSession(context as unknown as AudioContext, chipPlan, {
      patchFactory,
    })
    session.start()
    expect(patchFactory).toHaveBeenCalledWith(
      expect.stringContaining('ChipOscillatorNode('),
      context,
      { config: { ...chipPatchConfig(chip), oscillatorType: 'pulse' } },
    )
    expect(on).toHaveBeenCalledOnce()
    expect(on.mock.calls[0]?.[8]).toBe(context.sources[0])
    expect(on.mock.calls[0]?.[9]).toBe(parameterEnvelope)
    expect(context.sources[0]?.offset.values).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: 0.125 }),
        expect.objectContaining({ value: 0.75 }),
      ]),
    )
    session.dispose()
  })

  it('translates one pure plan into a disposable SW Patch voice', () => {
    const context = new MockAudioContext()
    const noteOff = vi.fn<(end: number) => number>((end) => end + 0.5)
    const on = vi.fn<PlayableSynthPatch['on']>(() => noteOff)
    const dispose = vi.fn<() => void>()
    const patchFactory = vi.fn<() => PlayableSynthPatch>(
      () => ({ on, dispose, ready: Promise.resolve() }) as PlayableSynthPatch,
    )
    const session = new WebAudioPlaybackSession(context as unknown as AudioContext, createPlan(), {
      patchFactory,
    })

    session.start()

    expect(patchFactory).toHaveBeenCalledWith('custom patch', context, {
      config: { oscillatorType: 'triangle', aperiodic: false },
    })
    expect(on).toHaveBeenCalledOnce()
    const [destination, start, pitch, velocity, ...envelope] = on.mock.calls[0]!
    const pitchSource = pitch as unknown as MockConstantSource
    expect(destination).toBe(MockGainNode.instances[0])
    expect(start).toBeCloseTo(0.2)
    expect(velocity).toBeCloseTo(0.4)
    expect(envelope).toEqual([0.1, 0.2, 0.7, 0.3])
    expect(pitchSource.offset.values).toEqual([
      { value: -900, time: 0.2 },
      { value: -800, time: 0.7 },
    ])
    expect(pitchSource.offset.curves[0]!.values).toEqual([-800, -700])
    expect(noteOff).toHaveBeenCalledWith(1.2)
    expect(pitchSource.stops).toEqual([1.7])

    context.currentTime = 0.4
    expect(session.positionTime).toBeCloseTo(0.2)
    session.stop()

    expect(dispose).toHaveBeenCalledOnce()
    expect(pitchSource.stops).toEqual([1.7, 0.4])
    expect(pitchSource.disconnected).toBe(true)
    expect(MockGainNode.instances[0]!.disconnected).toBe(true)
    expect(() => session.start()).toThrow(/one-shot/)
  })

  it('tears down its pitch source when a patch violates the note-off contract', () => {
    const context = new MockAudioContext()
    const dispose = vi.fn<() => void>()
    const session = new WebAudioPlaybackSession(context as unknown as AudioContext, createPlan(), {
      patchFactory: () =>
        ({ on: () => () => Number.NaN, dispose }) as unknown as PlayableSynthPatch,
    })

    expect(() => session.start()).toThrow(/finite cutoff/)

    expect(context.sources[0]!.stops).toEqual([1.2, 0])
    expect(context.sources[0]!.disconnected).toBe(true)
    expect(dispose).toHaveBeenCalledOnce()
    expect(MockGainNode.instances[0]!.disconnected).toBe(true)
  })

  it('normalizes a unit-bearing patch cutoff before validating and scheduling it', () => {
    const context = new MockAudioContext()
    const cutoff = { valueOf: () => 1.7 }
    const session = new WebAudioPlaybackSession(context as unknown as AudioContext, createPlan(), {
      patchFactory: () =>
        ({ on: () => () => cutoff, dispose: () => {} }) as unknown as PlayableSynthPatch,
    })

    expect(() => session.start()).not.toThrow()
    expect(context.sources[0]!.stops).toEqual([1.7])
  })

  it('waits for the release tail before reporting natural completion', () => {
    vi.useFakeTimers()
    const context = new MockAudioContext()
    const dispose = vi.fn<() => void>()
    const onEnded = vi.fn<() => void>()
    const session = new WebAudioPlaybackSession(context as unknown as AudioContext, createPlan(), {
      patchFactory: () =>
        ({ on: () => (end: number) => end + 0.5, dispose }) as unknown as PlayableSynthPatch,
      onEnded,
    })
    session.start()

    context.currentTime = 1.6
    session.transport.stop()
    vi.advanceTimersByTime(99)
    expect(onEnded).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)
    expect(onEnded).toHaveBeenCalledOnce()
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('automates effect signals at authored times and waits for the effect decay', () => {
    vi.useFakeTimers()
    const context = new MockAudioContext()
    const plan = createPlan()
    const lane = plan.lanes[0]!
    const effectDispose = vi.fn<() => void>()
    const effectFactory = vi.fn<
      (
        source: string,
        context: BaseAudioContext,
        options: { config: Record<string, unknown> },
      ) => EffectPatch
    >(
      () =>
        ({
          connect: vi.fn<EffectPatch['connect']>(),
          dispose: effectDispose,
          ready: Promise.resolve(),
        }) as unknown as EffectPatch,
    )
    const onEnded = vi.fn<() => void>()
    const session = new WebAudioPlaybackSession(
      context as unknown as AudioContext,
      {
        ...plan,
        lanes: [{ ...lane, effectBusId: 'delay' }],
        effects: [
          {
            id: 'delay',
            name: 'Delay',
            patchPreset: 'ping-pong-delay',
            gain: 1,
            config: { delayTime: 0.25, feedback: 0.5, wet: 0.35, separation: 1 },
            configChanges: [
              {
                when: 0.75,
                config: { delayTime: 0.25, feedback: 0.5, wet: 0.7, separation: 0.5 },
              },
            ],
          },
        ],
      },
      {
        patchFactory: () =>
          ({
            on: () => (end: number) => end + 0.5,
            dispose: vi.fn<() => void>(),
          }) as unknown as PlayableSynthPatch,
        effectFactory,
        onEnded,
      },
    )

    const effectConfig = effectFactory.mock.calls[0]?.[2].config
    expect(effectConfig).toEqual({
      delayTime: context.sources[0],
      feedback: context.sources[1],
      wet: context.sources[2],
      separation: context.sources[3],
    })
    expect(context.sources.slice(0, 4).map(({ offset }) => offset.value)).toEqual([
      0.25, 0.5, 0.35, 1,
    ])

    session.start()
    expect(context.sources[2]!.offset.values).toEqual([{ value: 0.7, time: 0.75 }])
    expect(context.sources[3]!.offset.values).toEqual([{ value: 0.5, time: 0.75 }])
    context.currentTime = 1.7
    session.transport.stop()
    vi.advanceTimersByTime(2749)
    expect(onEnded).not.toHaveBeenCalled()
    expect(effectDispose).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)
    expect(onEnded).toHaveBeenCalledOnce()
    expect(effectDispose).toHaveBeenCalledOnce()
  })

  it('lets patches remove targeted pitch connections before disconnecting the source', () => {
    const context = new MockAudioContext()
    const session = new WebAudioPlaybackSession(context as unknown as AudioContext, createPlan(), {
      patchFactory: () =>
        ({
          on: (_destination: AudioNode, _start: number, pitch: AudioNode) => {
            const source = pitch as unknown as MockConstantSource
            source.targetedConnectionActive = true
            return (end: number) => end
          },
          dispose: () => {
            const source = context.sources[0]!
            if (source.disconnected && source.targetedConnectionActive) {
              throw new DOMException('The given AudioParam is not connected.', 'InvalidAccessError')
            }
            source.targetedConnectionActive = false
          },
        }) as unknown as PlayableSynthPatch,
    })

    session.start()

    expect(() => session.stop()).not.toThrow()
    expect(context.sources[0]!.targetedConnectionActive).toBe(false)
    expect(context.sources[0]!.disconnected).toBe(true)
  })
})

describe('DAW audio context ownership', () => {
  it('does not close a context supplied by its caller', () => {
    const context = new MockAudioContext()
    const engine = new DawAudioEngine(context as unknown as AudioContext)

    engine.dispose()

    expect(context.close).not.toHaveBeenCalled()
  })

  it('closes the context it creates itself', () => {
    vi.stubGlobal('AudioContext', MockAudioContext)
    const engine = new DawAudioEngine()
    const context = engine.context as unknown as MockAudioContext

    engine.dispose()

    expect(context.close).toHaveBeenCalledOnce()
  })
})
