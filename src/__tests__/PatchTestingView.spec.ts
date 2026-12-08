import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

type NoteOff = (stop?: number) => number
type MockGainNode = {
  connect: (to: AudioNode) => MockGainNode
  gain: object
}

class MockGainNodeConstructor {
  gain = {}
  connect = vi.fn<(to: AudioNode) => MockGainNodeConstructor>(() => this)
}

class MockAnalyserNodeConstructor {
  fftSize = 2048
  connect = vi.fn<(to: AudioNode) => MockAnalyserNodeConstructor>(() => this)
  getFloatTimeDomainData = vi.fn<(buffer: Float32Array<ArrayBuffer>) => void>((buffer) =>
    buffer.fill(0),
  )
}

const { createPatch, effectConnect, registerMathWorklets, synthDisposes, synthOn } = vi.hoisted(
  () => ({
    createPatch: vi.fn<(source: string, ...args: unknown[]) => unknown>(),
    effectConnect: vi.fn<(to: AudioNode) => void>(),
    registerMathWorklets: vi.fn<() => Promise<void>>(),
    synthDisposes: [] as Array<ReturnType<typeof vi.fn>>,
    synthOn: vi.fn<(...arguments_: unknown[]) => NoteOff>(),
  }),
)

vi.mock('../../sw-patch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../sw-patch')>()),
  createPatch,
  registerMathWorklets,
}))

import PatchTestingView from '../views/PatchTestingView.vue'

const contexts: MockAudioContext[] = []
const sources: MockConstantSourceNode[] = []

class MockAudioContext {
  state: AudioContextState = 'suspended'
  currentTime = 1
  destination = {} as AudioDestinationNode
  resume = vi.fn<() => Promise<void>>(async () => {
    this.state = 'running'
  })
  close = vi.fn<() => Promise<void>>(async () => {
    this.state = 'closed'
  })

  constructor() {
    contexts.push(this)
  }

  createGain() {
    const node: MockGainNode = {
      connect: vi.fn<(to: AudioNode) => MockGainNode>(() => node),
      gain: {},
    }
    return node
  }
}

class MockConstantSourceNode {
  start = vi.fn<() => void>()
  stop = vi.fn<(when?: number) => void>()
  offset = {
    value: 0,
    setTargetAtTime: vi.fn<(value: number, startTime: number, timeConstant: number) => void>(),
  }

  constructor(_context: MockAudioContext, options?: ConstantSourceOptions) {
    this.offset.value = options?.offset ?? 1
    sources.push(this)
  }
}

const dispatchKey = (type: 'keydown' | 'keyup', keyCode: number) =>
  window.dispatchEvent(new KeyboardEvent(type, { keyCode }))

beforeEach(() => {
  contexts.length = 0
  sources.length = 0
  synthDisposes.length = 0
  synthOn.mockReset()
  effectConnect.mockReset()
  createPatch.mockReset()
  createPatch.mockImplementation((source) => {
    if (source.includes('delayTime')) return { connect: effectConnect }
    const dispose = vi.fn<() => void>()
    synthDisposes.push(dispose)
    return { dispose, on: synthOn }
  })
  registerMathWorklets.mockReset()
  registerMathWorklets.mockResolvedValue(undefined)
  synthOn.mockReturnValue(vi.fn<NoteOff>(() => 2))
  vi.stubGlobal('AudioContext', MockAudioContext)
  vi.stubGlobal('GainNode', MockGainNodeConstructor)
  vi.stubGlobal('AnalyserNode', MockAnalyserNodeConstructor)
  vi.stubGlobal('ConstantSourceNode', MockConstantSourceNode)
})

describe('PatchTestingView', () => {
  it('mounts and renders properly', () => {
    const wrapper = mount(PatchTestingView)
    expect(wrapper.text()).toContain('sw-patch testing')
    wrapper.unmount()
  })

  it('initializes patches only after math worklets are registered', async () => {
    let finishRegistration!: () => void
    registerMathWorklets.mockReturnValue(
      new Promise((resolve) => {
        finishRegistration = resolve
      }),
    )

    const wrapper = mount(PatchTestingView)
    expect(createPatch).not.toHaveBeenCalled()

    finishRegistration()
    await flushPromises()

    expect(createPatch).toHaveBeenCalledTimes(2)
    expect(effectConnect).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it('resumes a suspended context before starting a note', async () => {
    const wrapper = mount(PatchTestingView)

    dispatchKey('keydown', 65)
    await flushPromises()
    const context = contexts[0]!
    const source = sources[4]!
    expect(context.resume).toHaveBeenCalledOnce()
    expect(source.start).toHaveBeenCalledOnce()
    expect(synthOn).toHaveBeenCalledOnce()
    expect(synthOn.mock.calls[0]?.slice(4)).toEqual([0.01, 0.5, 0.1, sources[3]])
    expect(context.resume.mock.invocationCallOrder[0]!).toBeLessThan(
      source.start.mock.invocationCallOrder[0]!,
    )
    wrapper.unmount()
  })

  it('releases active notes when the window loses focus', async () => {
    const off = vi.fn<NoteOff>(() => 2)
    synthOn.mockReturnValue(off)
    const wrapper = mount(PatchTestingView)
    dispatchKey('keydown', 65)
    await flushPromises()

    window.dispatchEvent(new Event('blur'))

    expect(off).toHaveBeenCalledWith(1.01)
    expect(sources[4]!.stop).toHaveBeenCalledWith(2)
    wrapper.unmount()
  })

  it('routes the filter Q slider as a decibel signal', async () => {
    const wrapper = mount(PatchTestingView)

    await wrapper.get('#filter-q').setValue('15')

    expect(sources[3]!.offset.setTargetAtTime).toHaveBeenLastCalledWith(15, 1.01, 0.01)
    wrapper.unmount()
  })

  it('switches between the bass and default synth patches', async () => {
    const bassOff = vi.fn<NoteOff>(() => 2)
    synthOn.mockReturnValueOnce(bassOff).mockReturnValue(vi.fn<NoteOff>(() => 2))
    const wrapper = mount(PatchTestingView)
    await flushPromises()

    dispatchKey('keydown', 65)
    await flushPromises()
    expect(synthOn.mock.calls[0]?.slice(4)).toEqual([0.01, 0.5, 0.1, sources[3]])

    await wrapper.get('#synth-patch').setValue('default')
    await flushPromises()
    expect(bassOff).toHaveBeenCalledOnce()
    expect(createPatch).toHaveBeenCalledTimes(3)
    expect(synthDisposes[0]).not.toHaveBeenCalled()

    dispatchKey('keydown', 66)
    await flushPromises()
    expect(synthOn.mock.calls[1]?.slice(4)).toEqual([0.01, 0.5, 0.7, 0.1])
    wrapper.unmount()
    expect(synthDisposes[0]).toHaveBeenCalledOnce()
  })

  it('selects softsaw with the standard ADSR arguments', async () => {
    const wrapper = mount(PatchTestingView)
    await flushPromises()

    await wrapper.get('#synth-patch').setValue('softsaw')
    await flushPromises()
    dispatchKey('keydown', 65)
    await flushPromises()

    expect(synthOn.mock.calls[0]?.slice(4)).toEqual([0.01, 0.5, 0.7, 0.1])
    wrapper.unmount()
  })

  it('updates the live Retro settings without recreating a held note', async () => {
    const wrapper = mount(PatchTestingView)
    await flushPromises()
    await wrapper.get('#synth-patch').setValue('retro')
    await flushPromises()

    expect(createPatch.mock.lastCall).toBeDefined()
    const { config } = createPatch.mock.lastCall![2] as {
      config: Record<string, MockConstantSourceNode>
    }
    const off = vi.fn<NoteOff>(() => 2)
    synthOn.mockReturnValueOnce(off)
    dispatchKey('keydown', 65)
    await flushPromises()

    await wrapper.get('#retro-bit-depth').setValue('3')
    await wrapper.get('#retro-undersampling').setValue('8')
    await wrapper.get('#retro-alignment').setValue('0')
    await wrapper.get('#retro-pulse-width').setValue('0.25')
    expect(config.bitDepth?.offset.value).toBe(3)
    expect(config.sampleRateDivisor?.offset.value).toBe(8)
    expect(config.dither?.offset.value).toBe(0)
    expect(config.pulseWidth?.offset.value).toBe(0.25)
    expect(createPatch).toHaveBeenCalledTimes(3)
    expect(synthOn).toHaveBeenCalledOnce()
    expect(off).not.toHaveBeenCalled()

    await wrapper.get('#oscillator-type').setValue('triangle')
    await flushPromises()
    expect(wrapper.find('#retro-pulse-width').exists()).toBe(false)
    await wrapper.get('#retro-triangle-bias').setValue('0.7')
    expect(config.triangleBias?.offset.value).toBe(0.7)
    wrapper.unmount()
    expect(config.pulseWidth?.stop).toHaveBeenCalledOnce()
  })

  it('offers the same carrier to modulator ratios in both modulated triangle modes', async () => {
    const wrapper = mount(PatchTestingView)
    await flushPromises()
    await wrapper.get('#synth-patch').setValue('retro')
    expect(wrapper.find('#retro-modulation-ratio').exists()).toBe(false)

    const waveform = wrapper.get('#oscillator-type')
    await waveform.setValue('ring-triangle')
    await flushPromises()
    expect(
      wrapper.findAll('#retro-modulation-ratio option').map((option) => option.text()),
    ).toEqual(['1:2', '1:3', '1:4', '1:5', '2:3', '2:5', '3:4', '3:5', '4:5'])
    expect(wrapper.find('#retro-phase-depth').exists()).toBe(false)
    await waveform.setValue('phase-triangle')
    await flushPromises()
    const depth = wrapper.get('#retro-phase-depth')
    const { config } = createPatch.mock.lastCall![2] as {
      config: Record<string, MockConstantSourceNode>
    }
    dispatchKey('keydown', 65)
    await flushPromises()
    const patchCount = createPatch.mock.calls.length
    await wrapper.get('#retro-modulation-ratio').setValue('8')
    await depth.setValue('0.25')
    expect(config.modulationRatioIndex?.offset.value).toBe(8)
    expect(config.phaseDepth?.offset.value).toBe(0.25)
    expect(createPatch).toHaveBeenCalledTimes(patchCount)
    expect(synthOn).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it('recreates and disposes the synth when its oscillator config changes', async () => {
    const wrapper = mount(PatchTestingView)
    await flushPromises()

    expect(createPatch.mock.calls[1]?.[2]).toEqual({ config: { oscillatorType: 'sawtooth' } })
    await wrapper.get('#oscillator-type').setValue('square')
    await flushPromises()

    expect(synthDisposes[0]).toHaveBeenCalledOnce()
    expect(createPatch.mock.calls[2]?.[2]).toEqual({ config: { oscillatorType: 'square' } })
    wrapper.unmount()
  })

  it('shows oscillator types supported by the selected synth patch', async () => {
    const wrapper = mount(PatchTestingView)
    await flushPromises()
    const optionValues = () =>
      wrapper.findAll('#oscillator-type option').map((option) => option.attributes('value'))

    expect(optionValues()).toEqual(['sine', 'square', 'sawtooth', 'triangle'])
    await wrapper.get('#oscillator-type').setValue('sine')
    await wrapper.get('#synth-patch').setValue('soft')
    await flushPromises()

    expect(optionValues()).toEqual(['triangle', 'sawtooth', 'square', 'parabolic'])
    expect((wrapper.get('#oscillator-type').element as HTMLSelectElement).value).toBe('triangle')
    expect(createPatch.mock.lastCall?.[2]).toEqual({ config: { oscillatorType: 'triangle' } })
    wrapper.unmount()
  })

  it('removes listeners, releases notes, and closes its context on unmount', async () => {
    const off = vi.fn<NoteOff>(() => 2)
    synthOn.mockReturnValue(off)
    const wrapper = mount(PatchTestingView)
    dispatchKey('keydown', 65)
    await flushPromises()

    wrapper.unmount()
    dispatchKey('keydown', 66)

    expect(off).toHaveBeenCalledOnce()
    expect(contexts[0]!.close).toHaveBeenCalledOnce()
    expect(synthOn).toHaveBeenCalledOnce()
  })
})
