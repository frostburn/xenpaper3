import { ref, shallowRef, watch } from 'vue'
import type { DawAudioEngine } from './audio-engine'
import type { PlaybackPlan, PlaybackPlanOptions } from './playback-plan'
import type { DawProject } from './project'

interface PlaybackRevision {
  key: string
  project: DawProject
}

export const useLivePlayback = (
  revision: () => PlaybackRevision | undefined,
  getEngine: () => DawAudioEngine | undefined,
  options: PlaybackPlanOptions,
  onApplied: (plan: PlaybackPlan, key: string) => void,
) => {
  const activeKey = shallowRef<string>()
  const updating = ref(false)
  const error = ref('')
  let cancelUpdate: (() => void) | undefined

  const cancel = () => {
    cancelUpdate?.()
    cancelUpdate = undefined
    updating.value = false
    error.value = ''
  }

  watch([() => revision()?.key, activeKey], ([key]) => {
    cancel()
    const engine = getEngine()
    const next = revision()
    if (!engine || !next || key === activeKey.value) return

    let started = false
    updating.value = true
    // Coalesce bursts such as dragging a fader or moving a clip.
    const timer = setTimeout(async () => {
      started = true
      try {
        const plan = await engine.applyAtNextBeat(next.project, options)
        // The scheduled cut can precede the UI callback. If it is already
        // audible, show that revision even if a newer request is underway.
        if (plan && engine.playbackPlan === plan) {
          activeKey.value = next.key
          onApplied(plan, next.key)
        }
      } catch (reason) {
        if (cancelUpdate === abort)
          error.value = reason instanceof Error ? reason.message : String(reason)
      } finally {
        if (cancelUpdate === abort) {
          cancelUpdate = undefined
          updating.value = false
        }
      }
    }, 40)
    const abort = () => {
      clearTimeout(timer)
      if (started) engine.cancelPendingPlay()
    }
    cancelUpdate = abort
  })

  return { activeKey, updating, error, cancel }
}
