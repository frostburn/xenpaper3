import { afterEach, describe, expect, it, vi } from 'vitest'
import * as swPatch from '../../sw-patch'
import * as swSeq from '../../sw-seq'
import { DawAudioEngine, renderProjectToWavBlob } from '../daw/audio-engine'
import { beat, createDefaultProject, createDrumLane } from '../daw/project'
import { WebAudioPlaybackSession } from '../daw/web-audio-playback'
import { deferred } from './deferred'

vi.mock('../daw/web-audio-playback', () => {
  class MockSession {
    start = vi.fn<(time?: number) => void>()
    fadeIn = vi.fn<(time: number, duration: number) => void>()
    fadeOut = vi.fn<(time: number, duration: number) => void>()
    cancelFadeOut = vi.fn<(time: number) => void>()
    positionTime = 0.12
    transport = { contextTimeAt: (position: number) => position + 0.2 }
    stop = vi.fn<() => void>()
    dispose = vi.fn<() => void>()
  }
  return { WebAudioPlaybackSession: vi.fn<typeof MockSession>(MockSession) }
})

const drumProject = () => {
  const project = createDefaultProject()
  const lane = createDrumLane(project)
  lane.clips.push({ id: 'beat', start: beat(0), length: beat(1), source: 'bd' })
  project.instrumentLanes = [lane]
  return project
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.mocked(WebAudioPlaybackSession).mockClear()
})

describe('DAW playback preparation', () => {
  it('queues edited notes on the audible beat and cancels superseded replacements', async () => {
    const ticks: EventTarget[] = []
    const context = {
      currentTime: 0.32,
      createConstantSource: () => {
        const tick = Object.assign(new EventTarget(), {
          start: vi.fn<() => void>(),
          stop: vi.fn<(_time?: number) => void>(),
        })
        ticks.push(tick)
        return tick
      },
    }
    vi.spyOn(swPatch, 'registerMathWorklets').mockResolvedValue()
    const engine = new DawAudioEngine(context as unknown as AudioContext)
    const project = createDefaultProject()
    const lane = project.instrumentLanes[0]!
    lane.clips.push({ id: 'clip', start: beat(0), length: beat(4), source: 'C===' })
    await engine.play(project)
    const old = vi.mocked(WebAudioPlaybackSession).mock.results[0]!.value
    const edit = (source: string) =>
      engine.applyClipEdits([{ laneId: lane.id, clipId: 'clip', source }])

    const superseded = edit('E===')
    await vi.waitFor(() => expect(ticks).toHaveLength(1))
    expect(old.stop).not.toHaveBeenCalled()
    expect(engine.playbackPlan?.startBeat).toBe(0)
    engine.cancelPendingPlay()
    await expect(superseded).resolves.toBeUndefined()
    expect(old.cancelFadeOut).toHaveBeenCalledWith(0.7)
    expect(vi.mocked(WebAudioPlaybackSession).mock.results[1]!.value.dispose).toHaveBeenCalledOnce()

    const queued = edit('G===')
    await vi.waitFor(() => expect(ticks).toHaveLength(2))
    const incoming = vi.mocked(WebAudioPlaybackSession).mock.results[2]!.value
    expect(incoming.start).toHaveBeenCalledWith(0.7)
    expect(old.fadeOut).toHaveBeenLastCalledWith(0.7, 0.005)
    expect(old.stop).not.toHaveBeenCalled()

    context.currentTime = 0.706
    ticks[1]!.dispatchEvent(new Event('ended'))
    await expect(queued).resolves.toMatchObject({ startBeat: 1 })
    expect(engine.playbackPlan?.lanes[0]?.clipSources).toEqual({ clip: 'G===' })
    expect(engine.playbackPlan?.lanes[0]?.notes[0]?.pitch.initialValue).toBeGreaterThan(600)
    expect(old.stop).toHaveBeenCalledOnce()
    engine.dispose()
  })

  it('routes playback through an analyser connected to the audio destination', async () => {
    const destination = {} as AudioDestinationNode
    const analyser = {
      connect: vi.fn<() => void>(),
      disconnect: vi.fn<() => void>(),
      fftSize: 0,
    } as unknown as AnalyserNode
    const context = {
      createAnalyser: vi.fn<() => AnalyserNode>(() => analyser),
      destination,
    } as unknown as AudioContext
    const engine = new DawAudioEngine(context)

    await engine.play(createDefaultProject())

    expect(engine.analyser).toBe(analyser)
    expect(analyser.fftSize).toBe(2048)
    expect(analyser.connect).toHaveBeenCalledWith(destination)
    expect(vi.mocked(WebAudioPlaybackSession).mock.calls[0]![2]).toMatchObject({
      output: analyser,
    })
    engine.dispose()
    expect(analyser.disconnect).toHaveBeenCalledOnce()
  })

  it('renders the complete project and requested tail to a stereo WAV blob', async () => {
    const project = createDefaultProject()
    project.instrumentLanes[0]!.clips.push({
      id: 'note',
      start: beat(0),
      length: beat(1),
      source: '0',
    })
    const renderedBuffer = {
      numberOfChannels: 2,
      length: 120_000,
      sampleRate: 48_000,
      getChannelData: () => new Float32Array(120_000),
    } as unknown as AudioBuffer
    const startRendering = vi.fn<() => Promise<AudioBuffer>>().mockResolvedValue(renderedBuffer)
    const OfflineContext = vi.fn<(channels: number, frames: number, sampleRate: number) => void>(
      function (
        this: { startRendering: typeof startRendering; sampleRate: number },
        _channels: number,
        _frames: number,
        sampleRate: number,
      ) {
        this.startRendering = startRendering
        this.sampleRate = sampleRate
      },
    )
    vi.stubGlobal('OfflineAudioContext', OfflineContext)
    const register = vi.spyOn(swPatch, 'registerMathWorklets').mockResolvedValue()

    const wav = await renderProjectToWavBlob(project, 2, 48_000)

    expect(OfflineContext).toHaveBeenCalledWith(2, 120_000, 48_000)
    expect(register).toHaveBeenCalledWith(OfflineContext.mock.instances[0])
    expect(register.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(WebAudioPlaybackSession).mock.invocationCallOrder[0]!,
    )
    expect(startRendering).toHaveBeenCalledOnce()
    expect(wav.type).toBe('audio/wav')
    expect(wav.size).toBeGreaterThan(44)
    const session = vi.mocked(WebAudioPlaybackSession).mock.results[0]!.value
    expect(session.start).toHaveBeenCalledOnce()
    expect(session.dispose).toHaveBeenCalledOnce()
    expect(vi.mocked(WebAudioPlaybackSession).mock.calls[0]![2]).toMatchObject({
      transportOptions: { interval: 2.5, lookAhead: 0 },
      nativePatchNoise: true,
    })
    vi.unstubAllGlobals()
  })

  it('rejects an invalid render tail before creating an offline context', async () => {
    const OfflineContext = vi.fn<() => void>()
    vi.stubGlobal('OfflineAudioContext', OfflineContext)

    await expect(renderProjectToWavBlob(createDefaultProject(), -1)).rejects.toThrow(
      'Render tail must be a finite, non-negative number of seconds',
    )
    expect(OfflineContext).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('loads sampled drumkits and passes them to the playback session', async () => {
    const project = drumProject()
    const lane = project.instrumentLanes[0]!
    if (lane.kind !== 'drum') throw new Error('Expected drum lane')
    lane.drumkit = {
      type: 'samples',
      url: 'https://github.com/example/drums/blob/main/strudel.json',
      strudelJson: { bd: ['bd.wav'] },
    }
    const sampledKit = { dispose: vi.fn<() => void>() } as unknown as swSeq.SampledDrumkit
    const load = vi.spyOn(swSeq, 'loadSampledDrumkit').mockResolvedValue(sampledKit)
    const register = vi.spyOn(swPatch, 'registerMathWorklets')
    const context = {} as AudioContext
    const engine = new DawAudioEngine(context)

    await engine.play(project)

    expect(load).toHaveBeenCalledWith(
      context,
      { bd: ['bd.wav'] },
      { baseUrl: new URL('https://raw.githubusercontent.com/example/drums/main/strudel.json') },
    )
    expect(register).not.toHaveBeenCalled()
    const options = vi.mocked(WebAudioPlaybackSession).mock.calls[0]![2]!
    expect(options.sampledDrumkits?.get('drum-1')).toBe(sampledKit)
    engine.dispose()
  })

  it('loads sampled instruments and passes them to the playback session', async () => {
    const project = createDefaultProject()
    const lane = project.instrumentLanes[0]!
    if (lane.kind !== 'instrument') throw new Error('Expected instrument lane')
    lane.clips.push({ id: 'note', start: beat(0), length: beat(1), source: '0' })
    lane.instrument = {
      type: 'samples',
      url: 'https://github.com/example/piano/blob/main/samples.json',
      doughJson: { _base: './audio/', piano: { C4: 'C4.mp3' } },
      instrument: 'piano',
    }
    const sampled = { dispose: vi.fn<() => void>() } as unknown as swSeq.SampledInstrument
    const load = vi.spyOn(swSeq, 'loadSampledInstrument').mockResolvedValue(sampled)
    const engine = new DawAudioEngine({} as AudioContext)

    await engine.play(project)

    expect(load).toHaveBeenCalledWith(engine.context, lane.instrument.doughJson, 'piano', {
      baseUrl: new URL('https://raw.githubusercontent.com/example/piano/main/samples.json'),
    })
    const options = vi.mocked(WebAudioPlaybackSession).mock.calls[0]![2]!
    expect(options.sampledInstruments?.get(lane.id)).toBe(sampled)
    engine.dispose()
  })

  it('disposes prepared samples when worklet registration fails', async () => {
    const project = drumProject()
    const sampledLane = createDrumLane(project)
    sampledLane.id = 'samples'
    sampledLane.clips.push({ id: 'sample', start: beat(0), length: beat(1), source: 'bd' })
    sampledLane.drumkit = {
      type: 'samples',
      url: '',
      strudelJson: { bd: ['bd.wav'] },
    }
    project.instrumentLanes.push(sampledLane)
    const sampledKit = { dispose: vi.fn<() => void>() } as unknown as swSeq.SampledDrumkit
    vi.spyOn(swSeq, 'loadSampledDrumkit').mockResolvedValue(sampledKit)
    vi.spyOn(swPatch, 'registerMathWorklets').mockRejectedValue(new Error('worklet failed'))
    const engine = new DawAudioEngine({} as AudioContext)

    await expect(engine.play(project)).rejects.toThrow('worklet failed')

    expect(sampledKit.dispose).toHaveBeenCalledOnce()
    expect(WebAudioPlaybackSession).not.toHaveBeenCalled()
  })

  it('disposes samples that finish loading after another lane fails', async () => {
    const project = drumProject()
    const drums = project.instrumentLanes[0]!
    if (drums.kind !== 'drum') throw new Error('Expected drum lane')
    drums.drumkit = { type: 'samples', url: '', strudelJson: { bd: ['kick.wav'] } }
    const piano = createDefaultProject().instrumentLanes[0]!
    if (piano.kind !== 'instrument') throw new Error('Expected instrument lane')
    piano.instrument = {
      type: 'samples',
      url: '',
      instrument: 'piano',
      doughJson: { piano: { C4: 'piano.wav' } },
    }
    piano.clips = [{ id: 'note', start: beat(0), length: beat(1), source: 'C' }]
    project.instrumentLanes.push(piano)
    const pending = deferred()
    const kit = { dispose: vi.fn<() => void>() } as unknown as swSeq.SampledDrumkit
    const loading = pending.promise.then(() => kit)
    vi.spyOn(swSeq, 'loadSampledDrumkit').mockReturnValue(loading)
    vi.spyOn(swSeq, 'loadSampledInstrument').mockRejectedValue(new Error('sample failed'))
    const engine = new DawAudioEngine({} as AudioContext)
    await expect(engine.play(project)).rejects.toThrow('sample failed')
    pending.resolve()
    await loading
    expect(kit.dispose).toHaveBeenCalledOnce()
    expect(WebAudioPlaybackSession).not.toHaveBeenCalled()
    engine.dispose()
  })

  it('cancels a pending play when stopped during worklet registration', async () => {
    const registration = deferred()
    vi.spyOn(swPatch, 'registerMathWorklets').mockReturnValue(registration.promise)
    const engine = new DawAudioEngine({} as AudioContext)
    const pending = engine.play(drumProject())

    engine.stop()
    registration.resolve()
    await pending

    expect(WebAudioPlaybackSession).not.toHaveBeenCalled()
  })

  it('does not let an older drum request replace a newer playback session', async () => {
    const registration = deferred()
    vi.spyOn(swPatch, 'registerMathWorklets').mockReturnValue(registration.promise)
    const engine = new DawAudioEngine({} as AudioContext)
    const older = engine.play(drumProject())
    await engine.play(createDefaultProject(), 4)

    registration.resolve()
    await older

    expect(WebAudioPlaybackSession).toHaveBeenCalledOnce()
    expect(vi.mocked(WebAudioPlaybackSession).mock.calls[0]![1].startBeat).toBe(4)
    engine.dispose()
  })

  it('cancels pending preparation when a newer playback plan is invalid', async () => {
    const registration = deferred()
    vi.spyOn(swPatch, 'registerMathWorklets').mockReturnValue(registration.promise)
    const engine = new DawAudioEngine({} as AudioContext)
    const older = engine.play(drumProject())
    const invalidProject = createDefaultProject()
    invalidProject.globalTrack.source = '{'

    await expect(engine.play(invalidProject)).rejects.toThrow(/end of input/)
    registration.resolve()
    await older

    expect(WebAudioPlaybackSession).not.toHaveBeenCalled()
    engine.dispose()
  })

  it('keeps the audible session when replacement compilation fails', async () => {
    const engine = new DawAudioEngine({} as AudioContext)
    await engine.play(createDefaultProject())
    const session = vi.mocked(WebAudioPlaybackSession).mock.results[0]!.value
    const invalidProject = createDefaultProject()
    invalidProject.globalTrack.source = '{'

    await expect(engine.play(invalidProject)).rejects.toThrow(/end of input/)

    expect(session.stop).not.toHaveBeenCalled()
    engine.dispose()
  })

  it('does not create a session after disposal during preparation', async () => {
    const registration = deferred()
    vi.spyOn(swPatch, 'registerMathWorklets').mockReturnValue(registration.promise)
    const engine = new DawAudioEngine({} as AudioContext)
    const pending = engine.play(drumProject())

    engine.dispose()
    registration.resolve()
    await pending

    expect(WebAudioPlaybackSession).not.toHaveBeenCalled()
    await expect(engine.play(createDefaultProject())).rejects.toThrow('disposed')
  })
})
