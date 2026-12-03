import { afterEach, describe, expect, it, vi } from 'vitest'
import * as swPatch from '../../sw-patch'
import * as swSeq from '../../sw-seq'
import { DawAudioEngine, renderProjectToWavBlob } from '../daw/audio-engine'
import { beat, createDefaultProject, createDrumLane, createEffectLane } from '../daw/project'
import { WebAudioPlaybackSession } from '../daw/web-audio-playback'
import { deferred } from './deferred'

vi.mock('../daw/web-audio-playback', () => {
  class MockSession {
    start = vi.fn<(time?: number) => void>()
    fadeIn = vi.fn<(time: number, duration: number) => void>()
    fadeOut = vi.fn<(time: number, duration: number) => void>()
    cancelFadeOut = vi.fn<(time: number, duration: number) => void>()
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
  it('switches the complete project at the beat boundary and disposes an obsolete handoff', async () => {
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
    const clip = { id: 'clip', start: beat(0), length: beat(4), source: 'C===' }
    const removed = { id: 'removed', start: beat(5), length: beat(1), source: 'E' }
    lane.clips.push(clip, removed)
    await engine.play(project)
    const old = vi.mocked(WebAudioPlaybackSession).mock.results[0]!.value
    const active = engine.playbackPlan

    clip.source = 'D==='
    const obsolete = engine.applyAtNextBeat(project, { deriveClipLengths: true })
    await vi.waitFor(() => expect(ticks).toHaveLength(1))

    clip.source = 'G==='
    clip.start = beat(3)
    lane.clips = [clip]
    lane.gain = 0.35
    const effect = createEffectLane(project)
    lane.effectBusId = effect.id
    effect.gain = 0.4
    project.effectLanes.push(effect)
    project.globalTrack.tempoChanges[0]!.bpm = 60
    const drum = createDrumLane(project)
    drum.clips.push({ id: 'drums', start: beat(2), length: beat(1), source: 'bd' })
    project.instrumentLanes.push(drum)
    const queued = engine.applyAtNextBeat(project, { deriveClipLengths: true })
    await expect(obsolete).resolves.toBeUndefined()
    expect(old.cancelFadeOut).toHaveBeenCalledWith(0.695, 0.005)
    expect(vi.mocked(WebAudioPlaybackSession).mock.results[1]!.value.dispose).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(ticks).toHaveLength(2))
    expect(engine.playbackPlan).toBe(active)
    expect(old.stop).not.toHaveBeenCalled()
    const incoming = vi.mocked(WebAudioPlaybackSession).mock.results[2]!.value
    expect(incoming.start).toHaveBeenCalledWith(0.7)
    expect(old.fadeOut).toHaveBeenLastCalledWith(0.695, 0.005)

    context.currentTime = 0.702
    ticks[1]!.dispatchEvent(new Event('ended'))
    await expect(queued).resolves.toMatchObject({ startBeat: 1, startTime: 1 })
    expect(engine.playbackPlan?.lanes[0]).toMatchObject({
      gain: 0.35,
      effectBusId: effect.id,
      notes: [{ clipId: 'clip', startBeat: 3, when: 3 }],
    })
    expect(engine.playbackPlan?.lanes[0]?.clips).toEqual({ clip: { source: 'G===', start: '3' } })
    expect(engine.playbackPlan?.lanes[1]).toMatchObject({
      kind: 'drum',
      notes: [{ clipId: 'drums', startBeat: 2 }],
    })
    expect(engine.playbackPlan?.effects?.[0]).toMatchObject({ id: effect.id, gain: 0.4 })
    expect(old.stop).toHaveBeenCalledOnce()
    engine.dispose()
  })

  it('applies a prepared sampled instrument at the next beat after a short final note', async () => {
    const tick = Object.assign(new EventTarget(), {
      start: vi.fn<() => void>(),
      stop: vi.fn<(time?: number) => void>(),
    })
    const context = { currentTime: 0.77, createConstantSource: () => tick }
    vi.spyOn(swPatch, 'registerMathWorklets').mockResolvedValue()
    const sample = { dispose: vi.fn<() => void>() } as unknown as swSeq.SampledInstrument
    vi.spyOn(swSeq, 'loadSampledInstrument').mockResolvedValue(sample)
    const engine = new DawAudioEngine(context as unknown as AudioContext)
    const ended = vi.fn<() => void>()
    engine.addEventListener('ended', ended)
    const project = createDefaultProject()
    const lane = project.instrumentLanes[0]!
    if (lane.kind !== 'instrument') throw new Error('Expected instrument lane')
    const clip = { id: 'clip', start: beat(1, 4), length: beat(1), source: 'C' }
    lane.clips.push(clip)
    await engine.play(project)
    expect(engine.playbackPlan?.endBeat).toBe(1.25)
    const sessions = vi.mocked(WebAudioPlaybackSession)
    sessions.mock.results[0]!.value.positionTime = 0.57

    clip.start = beat(2)
    lane.instrument = {
      type: 'samples',
      url: '',
      instrument: 'piano',
      doughJson: { piano: { C4: 'piano.wav' } },
    }
    const queued = engine.applyAtNextBeat(project, { deriveClipLengths: true })
    await vi.waitFor(() => expect(tick.stop).toHaveBeenCalledWith(1.2))

    context.currentTime = 1
    sessions.mock.calls[0]![2]!.onEnded?.()
    expect(ended).not.toHaveBeenCalled()
    expect(engine.positionBeats).toBe(1.6)

    context.currentTime = 1.2
    tick.dispatchEvent(new Event('ended'))
    await expect(queued).resolves.toMatchObject({ startBeat: 2 })
    expect(sessions.mock.calls[1]![2]!.sampledInstruments?.get(lane.id)).toBe(sample)
    engine.dispose()
  })

  it('keeps the active score through invalid edits and ends after deleting its last note', async () => {
    const tick = Object.assign(new EventTarget(), {
      start: vi.fn<() => void>(),
      stop: vi.fn<(time?: number) => void>(),
    })
    const context = { currentTime: 0.32, createConstantSource: () => tick }
    vi.spyOn(swPatch, 'registerMathWorklets').mockResolvedValue()
    const engine = new DawAudioEngine(context as unknown as AudioContext)
    const ended = vi.fn<() => void>()
    engine.addEventListener('ended', ended)
    const project = createDefaultProject()
    const lane = project.instrumentLanes[0]!
    const clip = { id: 'clip', start: beat(0), length: beat(4), source: 'C===' }
    lane.clips.push(clip)
    await engine.play(project)
    const active = engine.playbackPlan

    clip.source = 'C ('
    await expect(engine.applyAtNextBeat(project, { deriveClipLengths: true })).rejects.toThrow(
      /Expected /,
    )
    expect(engine.playbackPlan).toBe(active)

    lane.clips = []
    const deletion = engine.applyAtNextBeat(project, { deriveClipLengths: true })
    await vi.waitFor(() => expect(tick.stop).toHaveBeenCalledWith(0.7))
    expect(engine.playbackPlan).toBe(active)
    context.currentTime = 0.702
    tick.dispatchEvent(new Event('ended'))
    await expect(deletion).resolves.toBeUndefined()
    expect(engine.playbackPlan).toBeUndefined()
    expect(ended).toHaveBeenCalledOnce()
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
