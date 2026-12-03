<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { githubRawUrl, parseStrudelSampleMap } from '../../../sw-seq'
import {
  compileLaneSourceInitialization,
  compileSourceInitialization,
  drumSamplesForLane,
  parseDrumClipNotes,
} from '../../daw/score'
import type { SourceRange } from '../../daw/score'
import type { LanePreview } from '../../live-score'
import {
  beatToNumber,
  type ClipDisplayMode,
  type DrumkitSource,
  type DrumLane,
  type TimeSignatureChange,
  type SourceClip,
} from '../../daw/project'
import InstrumentLaneComponent from './InstrumentLane.vue'

const props = defineProps<{
  lane: DrumLane
  globalSource?: string
  timeSignature?: { readonly numerator: number; readonly denominator: number }
  timeSignatureChanges?: readonly TimeSignatureChange[]
  scorePreview?: LanePreview
  selectedClipId?: string
  pixelsPerBeat: number
  scrollLeft: number
  gridDenominator?: number
  displayMode: ClipDisplayMode
  collapsed?: boolean
  playingRangesByClip?: Readonly<Record<string, readonly SourceRange[]>>
  settingsOpen?: boolean
  settingsTarget?: HTMLElement
  canMoveUp?: boolean
  canMoveDown?: boolean
}>()
const emit = defineEmits<{
  insert: [beat: number]
  select: [clip: SourceClip]
  'place-playhead': [beat: number]
  move: [clip: SourceClip, beat: number]
  delete: [clip: SourceClip]
  'update-source': [source: string]
  'update-drumkit': [drumkit: DrumkitSource]
  'update-name': [name: string]
  'update-gain': [gain: number]
  deleteLane: []
  'toggle-collapse': []
  'edit-settings': []
  'move-up': []
  'move-down': []
}>()

type DrumkitMode = 'patch' | 'samples'

const drumkitMode = ref<DrumkitMode>(props.lane.drumkit.type)
const drumkitUrl = ref(props.lane.drumkit.type === 'samples' ? props.lane.drumkit.url : '')
const drumkitError = ref('')
const loadingDrumkit = ref(false)

watch(
  () => props.lane.drumkit,
  (drumkit) => {
    drumkitMode.value = drumkit.type
    if (drumkit.type === 'samples') drumkitUrl.value = drumkit.url
  },
)

const commitDrumkitSource = (drumkit: DrumkitSource): boolean => {
  try {
    drumSamplesForLane({ ...props.lane, drumkit })
    drumkitError.value = ''
    emit('update-drumkit', drumkit)
    return true
  } catch (error) {
    drumkitError.value = error instanceof Error ? error.message : String(error)
    return false
  }
}

const selectDrumkitMode = (mode: DrumkitMode) => {
  drumkitMode.value = mode
  drumkitError.value = ''
  if (mode === 'patch') commitDrumkitSource({ type: 'patch', patchPreset: 'drumkit' })
}

const importDrumkitJson = (source: string, manifestUrl = '') => {
  const manifest = parseStrudelSampleMap(JSON.parse(source))
  drumkitMode.value = 'samples'
  commitDrumkitSource({ type: 'samples', url: manifestUrl, strudelJson: manifest })
}

const loadDrumkitUrl = async () => {
  loadingDrumkit.value = true
  drumkitError.value = ''
  try {
    const url = githubRawUrl(drumkitUrl.value, globalThis.location.href)
    const response = await fetch(url)
    if (!response.ok) throw new Error(`Unable to load drumkit: HTTP ${response.status}`)
    importDrumkitJson(await response.text(), drumkitUrl.value)
  } catch (error) {
    drumkitError.value = error instanceof Error ? error.message : String(error)
  } finally {
    loadingDrumkit.value = false
  }
}

const uploadDrumkit = async (event: Event) => {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  try {
    importDrumkitJson(await file.text())
  } catch (error) {
    drumkitError.value = error instanceof Error ? error.message : String(error)
  } finally {
    input.value = ''
  }
}

// Rows run top-to-bottom, so reverse alphabetical order puts alphabetical
// progression from the bottom of the roll upwards.
const samples = computed(() => {
  if (drumkitMode.value === 'samples' && props.lane.drumkit.type !== 'samples') return []
  return [...drumSamplesForLane(props.lane)].sort((left, right) => right.localeCompare(left))
})
const labelStaggerColumns = computed(() => Math.max(1, Math.ceil(samples.value.length / 8)))
const sampleLabelStyle = (index: number) => {
  const stagger = index % labelStaggerColumns.value
  return {
    top: `${((index + 0.5) * 100) / samples.value.length}%`,
    left: `${stagger * 2.5}rem`,
    width: `calc(100% - ${stagger * 2.5}rem)`,
  }
}
const eventsByClip = computed(() => {
  const compiled = props.scorePreview
  if (compiled)
    return Object.fromEntries(
      props.lane.clips.map((clip) => [clip.id, compiled.clips[clip.id]?.notes ?? []]),
    )
  let initialization
  try {
    const globalInitialization = compileSourceInitialization(
      props.globalSource ?? '',
      {},
      true,
      props.timeSignature,
    )
    initialization = compileLaneSourceInitialization(
      props.lane.source,
      globalInitialization,
      props.timeSignature,
    )
  } catch {
    initialization = undefined
  }
  return Object.fromEntries(
    props.lane.clips.map((clip) => {
      try {
        if (!initialization) throw new Error('Invalid initialization source')
        return [
          clip.id,
          parseDrumClipNotes(
            clip.source,
            samples.value,
            beatToNumber(clip.length),
            initialization,
            clip.start,
            props.timeSignature,
            props.timeSignatureChanges,
          ),
        ]
      } catch {
        return [clip.id, []]
      }
    }),
  )
})
</script>

<template>
  <InstrumentLaneComponent
    class="drum-lane"
    :lane="lane"
    :selected-clip-id="selectedClipId"
    :pixels-per-beat="pixelsPerBeat"
    :scroll-left="scrollLeft"
    :grid-denominator="gridDenominator"
    :display-mode="displayMode"
    :collapsed="collapsed"
    :playing-ranges-by-clip="playingRangesByClip"
    :score-preview="scorePreview"
    :settings-open="settingsOpen"
    :settings-target="settingsTarget"
    :can-move-up="canMoveUp"
    :can-move-down="canMoveDown"
    lane-label="Drum lane"
    timeline-label="Drum lane"
    editor-label="Drum lane source"
    :drum-samples="samples"
    @insert="emit('insert', $event)"
    @select="emit('select', $event)"
    @place-playhead="emit('place-playhead', $event)"
    @move="(clip, beat) => emit('move', clip, beat)"
    @delete="emit('delete', $event)"
    @update-source="emit('update-source', $event)"
    @update-name="emit('update-name', $event)"
    @update-gain="emit('update-gain', $event)"
    @delete-lane="emit('deleteLane')"
    @toggle-collapse="emit('toggle-collapse')"
    @edit-settings="emit('edit-settings')"
    @move-up="emit('move-up')"
    @move-down="emit('move-down')"
  >
    <template #settings>
      <fieldset class="drumkit-kind">
        <legend>Drum sound source</legend>
        <label>
          <input
            type="radio"
            value="patch"
            :checked="drumkitMode === 'patch'"
            @change="selectDrumkitMode('patch')"
          />
          SW Patch
        </label>
        <label>
          <input
            type="radio"
            value="samples"
            :checked="drumkitMode === 'samples'"
            @change="selectDrumkitMode('samples')"
          />
          Sampled drums
        </label>
      </fieldset>
      <section v-if="drumkitMode === 'patch'" class="drumkit-source" aria-label="Drum samples">
        <strong>{{ samples.length }} samples available</strong>
        <span class="drum-description">{{ samples.join(' · ') }}</span>
      </section>
      <section v-else class="drumkit-source" aria-label="Sampled drumkit source">
        <strong>{{
          samples.length
            ? `${samples.length} sample banks loaded`
            : 'Choose a Strudel JSON manifest'
        }}</strong>
        <span v-if="samples.length" class="drum-description">{{ samples.join(' · ') }}</span>
        <span class="drumkit-import">
          <input
            v-model="drumkitUrl"
            aria-label="Drumkit JSON URL"
            type="url"
            placeholder="https://…/strudel.json"
          />
          <button type="button" :disabled="loadingDrumkit || !drumkitUrl" @click="loadDrumkitUrl">
            {{ loadingDrumkit ? 'Loading…' : 'Load URL' }}
          </button>
          <label class="drumkit-upload">
            Upload JSON
            <input
              aria-label="Upload drumkit JSON"
              type="file"
              accept="application/json,.json"
              @change="uploadDrumkit"
            />
          </label>
        </span>
      </section>
      <span v-if="drumkitError" class="drumkit-error" role="alert">{{ drumkitError }}</span>
    </template>
    <template #preview="{ clip }">
      <span class="drum-preview" aria-label="Drum pattern preview">
        <span
          v-for="(sample, index) in samples"
          :key="sample"
          class="drum-row-label"
          :style="sampleLabelStyle(index)"
          >{{ sample }}</span
        >
        <i
          v-for="(event, index) in eventsByClip[clip.id]"
          :key="`${event.sample}-${event.beat}-${index}`"
          :data-sample="event.sample"
          :data-beat="event.beat"
          :style="{
            left: `${(event.beat / beatToNumber(clip.length)) * 100}%`,
            width: `${(event.duration / beatToNumber(clip.length)) * 100}%`,
            height: `${60 / samples.length}%`,
            top: `${(samples.indexOf(event.sample ?? '') * 100 + 20) / samples.length}%`,
          }"
        />
      </span>
    </template>
  </InstrumentLaneComponent>
</template>

<style scoped>
.drum-description {
  flex: 1;
  color: var(--xenpaper-lavender);
}
.drumkit-kind {
  display: flex;
  gap: 0.75rem;
  border: 0;
  padding: 0;
}
.drumkit-source {
  display: grid;
  gap: 0.25rem;
  flex: 1 1 24rem;
}
.drumkit-source textarea {
  min-width: 20rem;
  color: inherit;
  background: var(--xenpaper-slate-850);
}
.drumkit-import {
  display: flex;
  gap: 0.4rem;
}
.drumkit-import input[type='url'] {
  flex: 1;
  min-width: 12rem;
}
.drumkit-upload {
  cursor: pointer;
}
.drumkit-upload input {
  position: absolute;
  width: 1px;
  height: 1px;
  clip-path: inset(50%);
}
.drumkit-error {
  color: var(--xenpaper-light-red);
}
.drum-preview {
  position: absolute;
  inset: 0;
}
.drum-row-label {
  position: absolute;
  display: block;
  z-index: 2;
  overflow: hidden;
  padding-inline: 0.25rem;
  transform: translateY(-50%);
  text-align: left;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: white;
  font-size: 0.7rem;
  font-weight: 700;
  line-height: 1;
  text-shadow: 0 1px 2px var(--xenpaper-slate-950);
  pointer-events: none;
}
.drum-preview i {
  position: absolute;
  z-index: 1;
  min-width: 2px;
  border-radius: 0.2rem;
  background: var(--xenpaper-lavender);
}
</style>
