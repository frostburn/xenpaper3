<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { SNIPPET_PLAYBACK_OPTIONS, type Snippet } from '../snippet'
import { DawAudioEngine } from '../daw/audio-engine'
import {
  createDefaultProject,
  parseDawProject,
  type InstrumentSource,
  type PitchedInstrumentLane,
} from '../daw/project'
import XenpaperSourceEditor from './daw/XenpaperSourceEditor.vue'
import InstrumentSettings from './daw/InstrumentSettings.vue'
import PianoRoll from './PianoRoll.vue'
import { ScoreSourceError } from '../daw/score'
import type { PlaybackNote } from '../daw/playback-plan'
import { useLivePlayback } from '../daw/live-playback'
import { provideSourceDrafts } from '../daw/source-drafts'
import { ScoreWorkerClient } from '../live-score-client'
import { previewLimitDiagnostic, readPlaybackSnapshot, type SnippetPreview } from '../live-score'

const props = withDefaults(
  defineProps<{
    source: string
    instrument: InstrumentSource
    gain: number
    laneSource?: string
    simplified?: boolean
    editorLabel?: string
    rows?: number
  }>(),
  { laneSource: '', simplified: false, editorLabel: 'Xenpaper snippet source', rows: 16 },
)
const emit = defineEmits<{
  'update:source': [source: string]
  'update:instrument': [instrument: InstrumentSource]
  'update:gain': [gain: number]
}>()
const snippet = computed(() => ({
  source: props.source,
  lane: { source: props.laneSource, instrument: props.instrument, gain: props.gain },
}))
const settingsLane = computed<PitchedInstrumentLane>(() => ({
  ...(createDefaultProject().instrumentLanes[0]! as PitchedInstrumentLane),
  ...snippet.value.lane,
}))
const audioError = ref('')
const hasSourceDraft = provideSourceDrafts()
const playing = ref(false)
const pending = ref(false)
const playhead = ref(0)
const active = shallowRef<{ source: string; notes: readonly PlaybackNote[] }>()
const playingRanges = computed(() =>
  active.value?.source === props.source
    ? active.value.notes
        .filter(({ startBeat, endBeat }) => startBeat <= playhead.value && playhead.value < endBeat)
        .flatMap(({ sourceRanges }) => sourceRanges ?? [])
    : [],
)

const compiler = new ScoreWorkerClient()
const fullCompiler = new ScoreWorkerClient()
const liveCompiler = new ScoreWorkerClient()
const request = computed(() => JSON.stringify(snippet.value))
const reply = shallowRef<{ request: string; result: SnippetPreview }>()
const lastPreview = shallowRef<SnippetPreview>()
const current = computed(() =>
  reply.value?.request === request.value ? reply.value.result : undefined,
)
const previewLimited = computed(() =>
  current.value?.diagnostics.some(({ code }) => code === 'XP_EXPANSION_LIMIT'),
)
const canPlay = computed(() => current.value?.playback || previewLimited.value)
const fullLivePreview = shallowRef<{ key: string; result: SnippetPreview }>()
const preparingLivePreview = ref(false)

watch([current, playing, pending, hasSourceDraft], (_, __, onCleanup) => {
  fullLivePreview.value = undefined
  if (!previewLimited.value || !playing.value || pending.value || hasSourceDraft.value) return
  const key = request.value
  preparingLivePreview.value = true
  liveCompiler.run(
    { kind: 'snippet', snippet: JSON.parse(key) as Snippet, full: true },
    (reply) => {
      preparingLivePreview.value = false
      if (reply.kind === 'snippet') fullLivePreview.value = { key, result: reply.result }
    },
  )
  onCleanup(() => liveCompiler.cancel())
})

let engine: DawAudioEngine | undefined
let timer: ReturnType<typeof setInterval> | undefined
let playRequest = 0
const live = useLivePlayback(
  () => {
    const full = fullLivePreview.value
    const result = full?.key === request.value ? full.result : current.value
    if (
      !playing.value ||
      pending.value ||
      hasSourceDraft.value ||
      !result?.playback ||
      !result.project
    )
      return
    return { key: request.value, project: parseDawProject(result.project) }
  },
  () => engine,
  SNIPPET_PLAYBACK_OPTIONS,
  (plan, key) => {
    active.value = {
      source: (JSON.parse(key) as Snippet).source,
      notes: plan.lanes[0]?.notes ?? [],
    }
  },
)
const liveStatus = computed(() => {
  if (!playing.value || pending.value) return ''
  if (
    live.updating.value ||
    preparingLivePreview.value ||
    (!hasSourceDraft.value && !current.value)
  )
    return 'Updating playback…'
  if (hasSourceDraft.value || request.value !== live.activeKey.value)
    return 'Playing previous version'
  return ''
})

watch(
  request,
  (revision) => {
    audioError.value = ''
    if (pending.value) cancelPreparation()
    compiler.run({ kind: 'snippet', snippet: JSON.parse(revision) as Snippet }, (response) => {
      if (revision !== request.value || response.kind === 'cancelled') return
      if (props.simplified) compiler.dispose()
      if (response.kind === 'snippet') {
        reply.value = { request: revision, result: response.result }
        if (response.result.pianoRoll) lastPreview.value = response.result
      } else if (response.kind === 'error') {
        reply.value = {
          request: revision,
          result: {
            tokens: [],
            diagnostics: [
              response.timedOut
                ? previewLimitDiagnostic(response.message)
                : {
                    code: 'XP_EVALUATION',
                    severity: 'error',
                    locations: [],
                    message: response.message,
                  },
            ],
          },
        }
      }
    })
  },
  { immediate: true },
)

const finishPlayback = () => {
  clearInterval(timer)
  timer = undefined
  active.value = undefined
  playing.value = false
  live.cancel()
  live.activeKey.value = undefined
  playhead.value = 0
}

function cancelPreparation() {
  playRequest++
  fullCompiler.cancel()
  engine?.cancelPendingPlay()
  pending.value = false
}

function stop() {
  cancelPreparation()
  engine?.stop()
  finishPlayback()
}

const compileForPlayback = (snapshot: Snippet) =>
  new Promise<SnippetPreview | undefined>((resolve, reject) => {
    fullCompiler.run({ kind: 'snippet', snippet: snapshot, full: true }, (response) => {
      if (response.kind === 'snippet') resolve(response.result)
      else if (response.kind === 'error') reject(new Error(response.message))
      else resolve(undefined)
    })
  })

const play = async () => {
  if (!canPlay.value || pending.value) return
  live.cancel()
  const key = request.value
  const snapshot = JSON.parse(key) as Snippet
  const revision = ++playRequest
  let result = current.value
  pending.value = true
  audioError.value = ''
  try {
    engine ??= new DawAudioEngine()
    engine.addEventListener('ended', finishPlayback)
    if (engine.context.state === 'suspended') await engine.context.resume()
    if (revision !== playRequest) return
    if (!result?.playback) result = await compileForPlayback(snapshot)
    if (revision !== playRequest) return
    if (!result?.project || !result.playback) throw new ScoreSourceError(result?.diagnostics ?? [])
    const plan = readPlaybackSnapshot(result.playback)
    await engine.play(parseDawProject(result.project), 0, SNIPPET_PLAYBACK_OPTIONS, plan)
    if (revision !== playRequest) return
    clearInterval(timer)
    active.value = { source: snapshot.source, notes: plan.lanes[0]?.notes ?? [] }
    live.activeKey.value = key
    playhead.value = engine.positionBeats
    playing.value = true
    timer = setInterval(() => {
      playhead.value = engine?.positionBeats ?? 0
    }, 25)
  } catch (error) {
    if (revision === playRequest)
      audioError.value = error instanceof Error ? error.message : String(error)
  } finally {
    if (revision === playRequest) pending.value = false
  }
}
defineExpose({ stop })
onBeforeUnmount(() => {
  stop()
  compiler.cancel()
  compiler.dispose()
  fullCompiler.dispose()
  liveCompiler.dispose()
  engine?.removeEventListener('ended', finishPlayback)
  engine?.dispose()
})
</script>

<template>
  <div class="snippet-editor" :class="{ simplified }">
    <div class="toolbar">
      <div class="transport" aria-label="Transport controls">
        <button
          type="button"
          aria-label="Play"
          :aria-pressed="playing"
          :disabled="pending || !canPlay"
          @click="play"
        >
          Play
        </button>
        <button type="button" aria-label="Stop" @click="stop">Stop</button>
        <output v-if="!simplified">Beat {{ playhead.toFixed(2) }}</output>
      </div>
      <span
        class="preparing"
        :class="{ pending, 'live-status': liveStatus }"
        :role="pending || liveStatus ? 'status' : undefined"
        :aria-hidden="!pending && !liveStatus"
        >{{ pending ? 'Preparing audio…' : liveStatus }}</span
      >
      <span v-if="!simplified && lastPreview" class="duration"
        >{{ lastPreview.duration }} beats</span
      >
    </div>
    <p v-if="audioError || live.error.value" role="alert" class="error">
      {{ audioError || live.error.value }}
    </p>
    <div class="workspace">
      <section aria-label="Clip editor" class="clip-editor">
        <h2 v-if="!simplified">Clip source</h2>
        <XenpaperSourceEditor
          :editor-label="editorLabel"
          :source="source"
          :rows="rows"
          :syntax-tokens="current?.tokens ?? []"
          :diagnostics="current?.diagnostics"
          :playing-ranges="playingRanges"
          @update:source="emit('update:source', $event)"
        />
      </section>
      <section aria-label="Instrument config" class="instrument-config">
        <h2 v-if="!simplified">Instrument config</h2>
        <label class="gain"
          >Gain
          <input
            aria-label="Instrument gain"
            :value="gain"
            type="range"
            min="0"
            max="1"
            step="0.01"
            @input="emit('update:gain', ($event.target as HTMLInputElement).valueAsNumber)"
          />
          <output>{{ Math.round(gain * 100) }}%</output>
        </label>
        <InstrumentSettings
          :lane="settingsLane"
          :simplified="simplified"
          @update-instrument="emit('update:instrument', $event)"
        />
      </section>
    </div>
    <section v-if="!simplified" class="preview" aria-label="Snippet piano roll">
      <PianoRoll :preview="lastPreview?.pianoRoll" theme="dark" />
    </section>
  </div>
</template>

<style scoped>
.snippet-editor {
  min-width: 0;
  color: var(--xenpaper-slate-100);
  font-size: 0.875rem;
}
.toolbar,
.transport,
.gain {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  flex-wrap: wrap;
}
.toolbar {
  border-block: 1px solid var(--xenpaper-slate-500);
  padding: 0.75rem 0;
}
.preparing {
  flex: none;
  inline-size: 12rem;
  max-inline-size: 100%;
  min-block-size: 1.25rem;
  line-height: 1.25rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  opacity: 0;
  transition: opacity 100ms ease-out;
}
.preparing.live-status,
.preparing.pending {
  opacity: 1;
}
.preparing.pending {
  transition: opacity 200ms ease-in 150ms;
}
@media (prefers-reduced-motion: reduce) {
  .preparing.pending {
    transition: opacity 0s 150ms;
  }
  .preparing {
    transition: none;
  }
}
.duration {
  margin-left: auto;
  color: var(--xenpaper-slate-400);
}
.workspace {
  display: grid;
  grid-template-columns: minmax(0, 2fr) minmax(0, 1fr);
  gap: 1.5rem;
  margin-top: 1.5rem;
}
.clip-editor,
.instrument-config {
  min-width: 0;
}
.instrument-config {
  padding-left: 1.5rem;
  border-left: 1px solid var(--xenpaper-slate-500);
}
h2 {
  margin: 0 0 1rem;
  font-size: 1.15rem;
}
.gain {
  margin-bottom: 1rem;
}
.gain input {
  flex: 1;
  min-width: 5rem;
}
.gain output {
  min-width: 3rem;
}
.error {
  color: var(--xenpaper-light-red);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.preview {
  margin: 1.5rem 0;
  min-width: 0;
  overflow-x: auto;
}
.snippet-editor :deep(button:not(.line-caret)),
.snippet-editor :deep(select),
.snippet-editor :deep(input:not([type='range']):not([type='radio']):not([type='file'])) {
  min-height: 2rem;
  border: 1px solid var(--xenpaper-slate-500);
  border-radius: 0.3rem;
  padding: 0.35rem 0.55rem;
  color: inherit;
  background: var(--xenpaper-slate-850);
  font: inherit;
}
.snippet-editor :deep(button) {
  cursor: pointer;
}
.snippet-editor :deep(button:disabled) {
  opacity: 0.5;
  cursor: not-allowed;
}
.snippet-editor :deep(input[type='range']),
.snippet-editor :deep(input[type='radio']) {
  accent-color: var(--xenpaper-cyan);
}
.snippet-editor :deep(.instrument-kind),
.snippet-editor :deep(.instrument-import) {
  flex-wrap: wrap;
}
.snippet-editor :deep(.instrument-import input[type='url']) {
  min-width: 0;
  width: 100%;
}
.snippet-editor :deep(.instrument-source label) {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  margin-top: 0.4rem;
}
.snippet-editor :deep(.instrument-source select) {
  min-width: 0;
  max-width: 70%;
}
.simplified .workspace {
  grid-template-columns: minmax(0, 1fr);
  gap: 1rem;
  margin-top: 1rem;
}
.simplified .instrument-config {
  padding: 0;
  border: 0;
}
.simplified .toolbar {
  border: 0;
  padding: 0;
}
@media (max-width: 760px) {
  .workspace {
    grid-template-columns: minmax(0, 1fr);
  }
  .instrument-config {
    padding: 1rem 0 0;
    border-left: 0;
    border-top: 1px solid var(--xenpaper-slate-500);
  }
  .duration {
    margin-left: 0;
  }
}
</style>
