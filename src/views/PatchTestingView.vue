<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { valueToCents } from 'xen-dev-utils'
import {
  createPatch,
  registerMathWorklets,
  type NoteOff,
  type PlayableSynthPatch,
  type RuntimeOptions,
} from '../../sw-patch'
import TimeDomainVisualiser from '../components/TimeDomainVisualiser.vue'
import ChipControls from '../components/ChipControls.vue'
import {
  CHIP_OSCILLATOR_LABELS,
  CHIP_OSCILLATOR_TYPES,
  DEFAULT_CHIP_SETTINGS,
  chipPatchConfig,
  chipShapeParameter,
  isChipOscillatorType,
  type ChipOscillatorType,
  type ChipSettings,
  type ChipShapeParameter,
} from '../patches/chip'
import CHIP_PATCH from '../patches/chip.swpatch?raw'
import BASS_PATCH from '../patches/adr-bass.swpatch?raw'
import DEFAULT_PATCH from '../patches/default.swpatch?raw'
import PING_PONG_DELAY_PATCH from '../patches/ping-pong-delay.swpatch?raw'
import PTOLEMY_PATCH from '../patches/ptolemy.swpatch?raw'
import SOFTSAW_PATCH from '../patches/softsaw.swpatch?raw'
import SOFT_NATIVE_PATCH from '../patches/soft-native.swpatch?raw'

const standardOscillatorTypes = ['sine', 'square', 'sawtooth', 'triangle'] as const
const softOscillatorTypes = ['triangle', 'sawtooth', 'square', 'parabolic'] as const
type OscillatorType =
  | (typeof softOscillatorTypes)[number]
  | (typeof standardOscillatorTypes)[number]
  | ChipOscillatorType

// Dummy audio code just to get something going
const ctx = new AudioContext({ latencyHint: 'interactive' })
const output = new GainNode(ctx, { gain: 0.4 })
const analyser = new AnalyserNode(ctx)
output.connect(analyser).connect(ctx.destination)
const delayTime = new ConstantSourceNode(ctx, { offset: 0.25 })
const feedback = new ConstantSourceNode(ctx, { offset: 0.55 })
const wet = new ConstantSourceNode(ctx, { offset: 0.35 })
const Q = new ConstantSourceNode(ctx, { offset: 5 })
for (const signal of [delayTime, feedback, wet, Q]) signal.start()
const inputDelay = 0.01
let mounted = true
let delay: AudioNode
let synth: PlayableSynthPatch | undefined
let activeSynthPatch: SynthPatch
const synthPatchModel = ref<SynthPatch>('bass')
const oscillatorTypeModel = ref<OscillatorType>('sawtooth')
const chipSettings = ref<ChipSettings>({ ...DEFAULT_CHIP_SETTINGS })
const chipConfig = computed(() => chipPatchConfig(chipSettings.value))
const chipShapeSignals = new Map<ChipShapeParameter, ConstantSourceNode>()
function chipShapeSignal(type: OscillatorType) {
  const parameter = chipShapeParameter(type)
  if (!parameter) return undefined
  const existing = chipShapeSignals.get(parameter)
  if (existing) return existing
  const source = new ConstantSourceNode(ctx, {
    offset: chipSettings.value[parameter] ?? DEFAULT_CHIP_SETTINGS[parameter],
  })
  source.start()
  chipShapeSignals.set(parameter, source)
  return source
}
watch(chipSettings, (settings) => {
  for (const [parameter, source] of chipShapeSignals) {
    source.offset.value = settings[parameter] ?? DEFAULT_CHIP_SETTINGS[parameter]
  }
})
const chipWaveform = ref<ChipOscillatorType>('pulse')
const oscillatorTypeOptions = computed<readonly OscillatorType[]>(() =>
  synthPatchModel.value === 'chip'
    ? CHIP_OSCILLATOR_TYPES
    : synthPatchModel.value === 'soft'
      ? softOscillatorTypes
      : standardOscillatorTypes,
)
const retiredSynths = new Map<PlayableSynthPatch, ReturnType<typeof setTimeout>>()

watch(synthPatchModel, () => {
  if (synthPatchModel.value === 'chip') {
    wetModel.value = '0'
    oscillatorTypeModel.value = chipWaveform.value
  }
  if (!oscillatorTypeOptions.value.includes(oscillatorTypeModel.value)) {
    oscillatorTypeModel.value = oscillatorTypeOptions.value[0]!
  }
})
watch(oscillatorTypeModel, (type) => {
  if (synthPatchModel.value === 'chip' && isChipOscillatorType(type)) chipWaveform.value = type
})

const synthPatches = {
  bass: BASS_PATCH,
  default: DEFAULT_PATCH,
  ptolemy: PTOLEMY_PATCH,
  softsaw: SOFTSAW_PATCH,
  soft: SOFT_NATIVE_PATCH,
  chip: CHIP_PATCH,
} as const satisfies Record<string, string>
type SynthPatch = keyof typeof synthPatches

const createSynth = (patch: SynthPatch, oscillatorType: OscillatorType) =>
  createPatch(synthPatches[patch], ctx, {
    config: { ...(patch === 'chip' ? chipConfig.value : {}), oscillatorType },
  } as RuntimeOptions) as PlayableSynthPatch

const retireSynth = (oldSynth: PlayableSynthPatch, after: number) => {
  const delayMilliseconds = Math.max(0, (after - ctx.currentTime) * 1000)
  if (delayMilliseconds === 0) {
    oldSynth.dispose()
    return
  }
  const timer = setTimeout(() => {
    retiredSynths.delete(oldSynth)
    oldSynth.dispose()
  }, delayMilliseconds)
  retiredSynths.set(oldSynth, timer)
}

const selectSynth = (patch: SynthPatch, oscillatorType: OscillatorType) => {
  stopComparison()
  const oldSynth = synth
  const notesEnd = oldSynth ? releaseAllNotes() : ctx.currentTime
  synth = createSynth(patch, oscillatorType)
  activeSynthPatch = patch
  if (oldSynth) retireSynth(oldSynth, notesEnd)
}

// A patch may instantiate a math worklet while its top-level connections are
// evaluated. Do not evaluate either patch until the worklet module is loaded.
const patchesReady = registerMathWorklets(ctx).then(() => {
  if (!mounted) return false
  delay = createPatch(PING_PONG_DELAY_PATCH, ctx, {
    config: { delayTime, feedback, wet },
  }) as unknown as AudioNode
  delay.connect(output)
  selectSynth(synthPatchModel.value, oscillatorTypeModel.value)
  return true
})

// A string because <input type="range"> has a silly API.
const delayTimeModel = ref('0.25')
const feedbackModel = ref('0.55')
const wetModel = ref('0.35')
const qModel = ref('5')

const bindSignal = (model: typeof wetModel, signal: ConstantSourceNode) =>
  watch(
    model,
    (value) => signal.offset.setTargetAtTime(Number(value), ctx.currentTime + inputDelay, 0.01),
    { immediate: true },
  )

bindSignal(delayTimeModel, delayTime)
bindSignal(feedbackModel, feedback)
bindSignal(wetModel, wet)
bindSignal(qModel, Q)

type ActiveNote = [off: NoteOff, pitch: ConstantSourceNode]

const noteOffs = new Map<number, ActiveNote>()
const pendingNotes = new Set<number>()
const releaseNote = (keyCode: number): number => {
  pendingNotes.delete(keyCode)
  const note = noteOffs.get(keyCode)
  if (note) {
    const [off, pitch] = note
    // Remove the note before running patch code so re-entrant release events
    // cannot call a patch's `once fn off` more than once.
    noteOffs.delete(keyCode)
    const cutTime = off(ctx.currentTime + inputDelay)
    pitch.stop(cutTime)
    return cutTime
  }
  return ctx.currentTime
}

const releaseAllNotes = () => {
  pendingNotes.clear()
  let notesEnd = ctx.currentTime
  for (const keyCode of noteOffs.keys()) notesEnd = Math.max(notesEnd, releaseNote(keyCode))
  return notesEnd
}

watch(
  [synthPatchModel, oscillatorTypeModel, () => JSON.stringify(chipConfig.value)],
  async ([patch, oscillatorType, settings]) => {
    const ready = await patchesReady
    if (
      !ready ||
      !mounted ||
      patch !== synthPatchModel.value ||
      oscillatorType !== oscillatorTypeModel.value ||
      settings !== JSON.stringify(chipConfig.value)
    )
      return
    selectSynth(patch, oscillatorType)
  },
)

const handleKeyDown = (e: KeyboardEvent) => {
  if (
    e.target instanceof HTMLElement &&
    (e.target.isContentEditable || /^(INPUT|SELECT|TEXTAREA|BUTTON)$/.test(e.target.tagName))
  )
    return
  if (noteOffs.has(e.keyCode) || pendingNotes.has(e.keyCode)) return

  if (ctx.state === 'suspended') void ctx.resume()
  pendingNotes.add(e.keyCode)
  void patchesReady.then((ready) => {
    if (!ready || !mounted || !pendingNotes.delete(e.keyCode)) return
    const pitch = new ConstantSourceNode(ctx, {
      offset: (1200 * (e.keyCode % 23)) / 11 - 1200 * 3,
    })
    const velocity = 0.8
    pitch.start()
    const commonArgs: [AudioNode, number, AudioNode, number, number, number] = [
      delay,
      ctx.currentTime + inputDelay,
      pitch,
      velocity,
      activeSynthPatch === 'chip' ? 0 : 0.01,
      activeSynthPatch === 'chip' ? 0.12 : 0.5,
    ]
    // The stock patch takes sustain before release, while the bass patch takes
    // release and its filter Q signal. Keeping the calls distinct prevents an
    // AudioNode from being interpreted as the default patch's release duration.
    const off =
      activeSynthPatch === 'chip'
        ? synth!.on(...commonArgs, 0.6, 0.04, chipShapeSignal(oscillatorTypeModel.value))
        : activeSynthPatch !== 'bass'
          ? synth!.on(...commonArgs, 0.7, 0.1)
          : synth!.on(...commonArgs, 0.1, Q)
    noteOffs.set(e.keyCode, [off, pitch])
  })
}

const handleKeyUp = (e: KeyboardEvent) => {
  releaseNote(e.keyCode)
}

const comparisonModel = ref<'31edo' | 'ji'>('31edo')
const comparisonPlaying = ref(false)
const comparisonError = ref('')
let comparisonGeneration = 0
let comparison:
  | {
      patch: PlayableSynthPatch
      pitches: ConstantSourceNode[]
      output: GainNode
      timer: ReturnType<typeof setTimeout>
    }
  | undefined

function stopComparison() {
  comparisonGeneration++
  comparisonPlaying.value = false
  if (!comparison) return
  clearTimeout(comparison.timer)
  comparison.output.disconnect()
  comparison.patch.dispose()
  for (const pitch of comparison.pitches) pitch.stop()
  comparison = undefined
}

async function playComparison() {
  stopComparison()
  const generation = comparisonGeneration
  comparisonError.value = ''
  let patch: PlayableSynthPatch | undefined
  let comparisonOutput: GainNode | undefined
  const pitches: ConstantSourceNode[] = []
  try {
    if (ctx.state === 'suspended') await ctx.resume()
    const ready = await patchesReady
    if (!ready || !mounted || generation !== comparisonGeneration) return
    patch = createSynth('chip', oscillatorTypeModel.value)
    await patch.ready
    if (!mounted || generation !== comparisonGeneration) {
      patch.dispose()
      return
    }
    comparisonOutput = new GainNode(ctx, { gain: 0.35 })
    comparisonOutput.connect(delay)
    const start = ctx.currentTime + inputDelay
    const chord = comparisonModel.value === 'ji'
    const offsets = chord
      ? [1, 5 / 4, 3 / 2, 7 / 4].map(valueToCents)
      : [0, 5, 10, 13, 18, 23, 28, 31].map((step) => (step * 1200) / 31)
    let end = start
    const shape = chipShapeSignal(oscillatorTypeModel.value)
    for (const [index, offset] of offsets.entries()) {
      const when = start + (chord ? 0 : index * 0.25)
      const pitch = new ConstantSourceNode(ctx, { offset: offset - 1200 })
      pitch.start(when)
      pitches.push(pitch)
      const off = patch.on(comparisonOutput, when, pitch, 0.8, 0, 0.12, 0.65, 0.04, shape)
      const cutoff = off(when + (chord ? 2 : 0.2))
      pitch.stop(cutoff)
      end = Math.max(end, cutoff)
    }
    comparisonPlaying.value = true
    comparison = {
      patch,
      pitches,
      output: comparisonOutput,
      timer: setTimeout(stopComparison, Math.max(0, (end - ctx.currentTime) * 1000)),
    }
  } catch (error) {
    comparisonOutput?.disconnect()
    patch?.dispose()
    for (const pitch of pitches) pitch.stop()
    comparisonError.value = error instanceof Error ? error.message : String(error)
  }
}

const handleVisibilityChange = () => {
  if (document.visibilityState === 'hidden') releaseAllNotes()
}

onMounted(() => {
  window.addEventListener('keydown', handleKeyDown)
  window.addEventListener('keyup', handleKeyUp)
  window.addEventListener('blur', releaseAllNotes)
  document.addEventListener('visibilitychange', handleVisibilityChange)
})

onUnmounted(() => {
  mounted = false
  stopComparison()
  window.removeEventListener('keydown', handleKeyDown)
  window.removeEventListener('keyup', handleKeyUp)
  window.removeEventListener('blur', releaseAllNotes)
  document.removeEventListener('visibilitychange', handleVisibilityChange)
  releaseAllNotes()
  synth?.dispose()
  for (const [retiredSynth, timer] of retiredSynths) {
    clearTimeout(timer)
    retiredSynth.dispose()
  }
  retiredSynths.clear()
  for (const signal of chipShapeSignals.values()) signal.stop()
  void ctx.close()
})
</script>

<template>
  <h1>sw-patch testing</h1>
  <label for="synth-patch">Synth patch</label>
  <select id="synth-patch" v-model="synthPatchModel">
    <option value="default">Default</option>
    <option value="bass">Bass</option>
    <option value="ptolemy">Ptolemy</option>
    <option value="softsaw">Softsaw</option>
    <option value="soft">Native Soft</option>
    <option value="chip">Chip</option>
  </select>
  <label for="oscillator-type">Oscillator type</label>
  <select id="oscillator-type" v-model="oscillatorTypeModel">
    <option v-for="type in oscillatorTypeOptions" :key="type" :value="type">
      {{
        synthPatchModel === 'chip' && isChipOscillatorType(type)
          ? CHIP_OSCILLATOR_LABELS[type]
          : type.charAt(0).toUpperCase() + type.slice(1)
      }}
    </option>
  </select>
  <section v-if="synthPatchModel === 'chip'" aria-label="Chip comparison">
    <ChipControls
      v-if="isChipOscillatorType(oscillatorTypeModel)"
      v-model="chipSettings"
      :oscillator-type="oscillatorTypeModel"
      id-prefix="chip"
    />
    <label for="chip-example">Example</label>
    <select id="chip-example" v-model="comparisonModel">
      <option value="31edo">31-EDO scale</option>
      <option value="ji">4:5:6:7 chord</option>
    </select>
    <button type="button" @click="playComparison">Play example</button>
    <button type="button" :disabled="!comparisonPlaying" @click="stopComparison">
      Stop example
    </button>
    <p v-if="comparisonError" role="alert">{{ comparisonError }}</p>
    <p>Computer keyboard: 11 equal divisions per octave.</p>
  </section>
  <label for="delay-time">Delay time</label>
  <input id="delay-time" type="range" v-model="delayTimeModel" min="0" max="2" step="any" />
  <label for="feedback">Feedback</label>
  <input id="feedback" type="range" v-model="feedbackModel" min="0" max="0.95" step="any" />
  <label for="wet">Wet level</label>
  <input id="wet" type="range" v-model="wetModel" min="0" max="1" step="any" />
  <label for="filter-q">Filter Q</label>
  <input id="filter-q" type="range" v-model="qModel" min="0" max="20" step="any" />
  <br />
  <TimeDomainVisualiser
    :analyser="analyser"
    :width="600"
    :height="300"
    :lineWidth="2"
    strokeStyle="black"
  />
</template>

<style scoped>
canvas {
  max-width: 100%;
  height: auto;
}
</style>
