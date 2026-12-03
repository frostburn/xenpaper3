import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import PitchedLane from '../components/daw/PitchedLane.vue'
import DawView from '../views/DawView.vue'
import { createPlaybackPlan, type PlaybackPlan } from '../daw/playback-plan'
import type { DawProject } from '../daw/project'
import { deferred } from './deferred'

const controls = vi.hoisted(() => ({
  resume: vi.fn<() => Promise<void>>(),
  play: vi.fn<(_project: unknown, _fromBeat?: number) => Promise<void>>(),
  apply: vi.fn<(_project: DawProject) => Promise<PlaybackPlan | undefined>>(),
  cancel: vi.fn<() => void>(),
  plan: undefined as PlaybackPlan | undefined,
}))

vi.mock('../daw/audio-engine', () => ({
  DawAudioEngine: class extends EventTarget {
    context = { state: 'suspended', resume: controls.resume }
    analyser = null
    play = controls.play
    applyAtNextBeat = controls.apply
    cancelPendingPlay = controls.cancel
    stop = vi.fn<() => void>()
    dispose = vi.fn<() => void>()
    positionBeats = 0
    get playbackPlan() {
      return controls.plan
    }
  },
}))

afterEach(() => {
  vi.unstubAllGlobals()
  controls.resume.mockReset()
  controls.play.mockReset()
  controls.apply.mockReset()
  controls.cancel.mockReset()
  controls.plan = undefined
})

describe('DAW asynchronous playback controls', () => {
  it('applies clip solo while playback is waiting for the audio context', async () => {
    vi.stubGlobal('AudioContext', class {})
    const resumed = deferred()
    controls.resume.mockReturnValueOnce(resumed.promise).mockResolvedValue(undefined)
    controls.play.mockResolvedValue(undefined)
    const wrapper = mount(DawView)
    await wrapper.getComponent(PitchedLane).trigger('dblclick', { clientX: 64 })
    await wrapper.get('button.add-lane').trigger('click')

    await wrapper.get('[aria-label="Play"]').trigger('click')
    await wrapper.get('[aria-label="Solo clip playback"]').trigger('click')
    await flushPromises()

    expect(controls.resume).toHaveBeenCalledTimes(2)
    expect(controls.play).toHaveBeenCalledOnce()
    const soloProject = controls.play.mock.calls[0]![0] as {
      instrumentLanes: Array<{ clips: unknown[] }>
    }
    expect(soloProject.instrumentLanes).toHaveLength(1)
    expect(soloProject.instrumentLanes[0]!.clips).toHaveLength(1)

    resumed.resolve()
    await flushPromises()
    expect(controls.play).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it('applies clip solo while the audio engine is preparing playback', async () => {
    vi.stubGlobal('AudioContext', class {})
    const prepared = deferred()
    controls.resume.mockResolvedValue(undefined)
    controls.play.mockReturnValueOnce(prepared.promise).mockResolvedValue(undefined)
    const wrapper = mount(DawView)
    await wrapper.getComponent(PitchedLane).trigger('dblclick', { clientX: 64 })
    await wrapper.get('button.add-lane').trigger('click')

    await wrapper.get('[aria-label="Play"]').trigger('click')
    await flushPromises()
    await wrapper.get('[aria-label="Solo clip playback"]').trigger('click')
    await flushPromises()

    expect(controls.play).toHaveBeenCalledTimes(2)
    const soloProject = controls.play.mock.calls[1]![0] as { instrumentLanes: unknown[] }
    expect(soloProject.instrumentLanes).toHaveLength(1)

    prepared.resolve()
    await flushPromises()
    expect(wrapper.get('[aria-label="Play"]').attributes('aria-pressed')).toBe('true')
    wrapper.unmount()
  })

  it('queues solo changes without restarting running playback', async () => {
    vi.stubGlobal('AudioContext', class {})
    controls.resume.mockResolvedValue(undefined)
    controls.play.mockResolvedValue(undefined)
    controls.apply.mockImplementation(async (project) => {
      controls.plan = createPlaybackPlan(project, 1)
      return controls.plan
    })
    const wrapper = mount(DawView)
    await wrapper.getComponent(PitchedLane).trigger('dblclick', { clientX: 64 })
    await wrapper.get('button.add-lane').trigger('click')
    await wrapper.get('[aria-label="Play"]').trigger('click')
    await flushPromises()

    await wrapper.get('[aria-label="Solo clip playback"]').trigger('click')
    await vi.waitFor(() => expect(controls.apply).toHaveBeenCalledTimes(1))
    expect(controls.apply.mock.calls[0]![0].instrumentLanes).toHaveLength(1)

    await wrapper.get('[aria-label="Solo clip playback"]').trigger('click')
    await vi.waitFor(() => expect(controls.apply).toHaveBeenCalledTimes(2))
    expect(controls.apply.mock.calls[1]![0].instrumentLanes).toHaveLength(2)
    expect(controls.play).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it.each(['stop', 'unmount'])('cancels context resume after %s', async (action) => {
    vi.stubGlobal('AudioContext', class {})
    const resumed = deferred()
    controls.resume.mockReturnValue(resumed.promise)
    controls.play.mockResolvedValue(undefined)
    const wrapper = mount(DawView)
    await wrapper.get('[aria-label="Play"]').trigger('click')
    expect(controls.resume).toHaveBeenCalledOnce()

    if (action === 'stop') await wrapper.get('[aria-label="Stop"]').trigger('click')
    else wrapper.unmount()
    resumed.resolve()
    await flushPromises()

    expect(controls.play).not.toHaveBeenCalled()
    if (action === 'stop') {
      wrapper.unmount()
    }
  })

  it('does not restart the playhead timer when a stopped play request finishes', async () => {
    vi.stubGlobal('AudioContext', class {})
    controls.resume.mockResolvedValue(undefined)
    const prepared = deferred()
    controls.play.mockReturnValue(prepared.promise)
    const wrapper = mount(DawView)
    await wrapper.get('[aria-label="Play"]').trigger('click')
    await flushPromises()
    expect(controls.play).toHaveBeenCalledOnce()

    await wrapper.get('[aria-label="Stop"]').trigger('click')
    prepared.resolve()
    await flushPromises()

    expect(wrapper.get('[aria-label="Play"]').attributes('aria-pressed')).toBe('false')
    wrapper.unmount()
  })

  it('highlights from the sounding source snapshot and hides offsets after an edit', async () => {
    vi.stubGlobal('AudioContext', class {})
    controls.resume.mockResolvedValue(undefined)
    controls.play.mockImplementation(async (project, fromBeat) => {
      controls.plan = createPlaybackPlan(project as DawProject, fromBeat)
    })
    const wrapper = mount(DawView)
    await wrapper.getComponent(PitchedLane).trigger('dblclick', { clientX: 0 })
    const editor = wrapper.get('textarea[aria-label="Xenpaper clip source"]')
    await editor.setValue('C D')
    await editor.trigger('blur')
    await wrapper.get('[aria-label="Play from clip start"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('.source-editor [data-playing="true"]').text()).toBe('C')

    await editor.setValue('# inserted line\nC D')
    await editor.trigger('blur')
    await flushPromises()
    expect(wrapper.find('.source-editor [data-playing="true"]').exists()).toBe(false)
    expect(wrapper.get('[aria-label="Play"]').attributes('aria-pressed')).toBe('true')
    wrapper.unmount()
  })

  it('queues the moved position with new source and clears the stale highlight', async () => {
    vi.stubGlobal('AudioContext', class {})
    controls.resume.mockResolvedValue(undefined)
    controls.play.mockImplementation(async (project, fromBeat) => {
      controls.plan = createPlaybackPlan(project as DawProject, fromBeat)
    })
    const boundary = deferred()
    controls.apply.mockImplementation(async (project) => {
      const plan = createPlaybackPlan(project, 1)
      await boundary.promise
      controls.plan = plan
      return plan
    })
    const wrapper = mount(DawView)
    const lane = wrapper.getComponent(PitchedLane)
    await lane.trigger('dblclick', { clientX: 0 })
    await wrapper.get('[aria-label="Play from clip start"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('.source-editor [data-playing="true"]').exists()).toBe(true)

    lane.vm.$emit('move', lane.props('lane').clips[0]!, 4)
    const editor = wrapper.get('textarea[aria-label="Xenpaper clip source"]')
    await editor.setValue('A B')
    await editor.trigger('blur')
    await vi.waitFor(() => expect(controls.apply).toHaveBeenCalledOnce())
    expect(controls.plan?.lanes[0]?.notes[0]?.startBeat).toBe(0)
    expect(wrapper.find('.source-editor [data-playing="true"]').exists()).toBe(false)

    boundary.resolve()
    await flushPromises()
    expect(controls.play).toHaveBeenCalledOnce()
    expect(controls.plan?.lanes[0]?.notes[0]?.startBeat).toBe(4)
    expect(Object.values(controls.plan?.lanes[0]?.clips ?? {})).toEqual([
      { start: '4', source: 'A B' },
    ])
    wrapper.unmount()
  })

  it('ignores an error from a cancelled play request', async () => {
    vi.stubGlobal('AudioContext', class {})
    const resumed = deferred()
    controls.resume.mockReturnValue(resumed.promise)
    const wrapper = mount(DawView)
    await wrapper.get('[aria-label="Play"]').trigger('click')
    await wrapper.get('[aria-label="Stop"]').trigger('click')

    resumed.reject(new Error('Obsolete resume failure'))
    await flushPromises()

    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    wrapper.unmount()
  })
})
