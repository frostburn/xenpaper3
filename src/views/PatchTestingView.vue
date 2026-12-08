<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import {
  createPatch,
  registerMathWorklets,
  RETRO_MODULATION_RATIOS,
  type NoteOff,
  type PlayableSynthPatch,
  type RuntimeOptions,
} from '../../sw-patch'
import TimeDomainVisualiser from '../components/TimeDomainVisualiser.vue'
import BASS_PATCH from '../patches/adr-bass.swpatch?raw'
import DEFAULT_PATCH from '../patches/default.swpatch?raw'
import PING_PONG_DELAY_PATCH from '../patches/ping-pong-delay.swpatch?raw'
import PTOLEMY_PATCH from '../patches/ptolemy.swpatch?raw'
import RETRO_PATCH from '../patches/retro.swpatch?raw'
import SOFTSAW_PATCH from '../patches/softsaw.swpatch?raw'
import SOFT_NATIVE_PATCH from '../patches/soft-native.swpatch?raw'

const standardOscillatorTypes = ['sine', 'square', 'sawtooth', 'triangle'] as const
const softOscillatorTypes = ['triangle', 'sawtooth', 'square', 'parabolic'] as const
const retroOscillatorTypes = [
  'pulse',
  'triangle',
  'ring-triangle',
  'phase-triangle',
  'noise',
  'cycling-noise',
] as const
const modulatedTriangleLabels = {
  'ring-triangle': 'Ring-modulated triangle',
  'phase-triangle': 'Phase-modulated triangle',
} as const
type OscillatorType =
  | (typeof softOscillatorTypes)[number]
  | (typeof standardOscillatorTypes)[number]
  | (typeof retroOscillatorTypes)[number]

// Dummy audio code just to get something going
const ctx = new AudioContext({ latencyHint: 'interactive' })
const output = new GainNode(ctx, { gain: 0.4 })
const analyser = new AnalyserNode(ctx)
output.connect(analyser).connect(ctx.destination)
const retroInput = new GainNode(ctx)
const retroAnalyser = new AnalyserNode(ctx)
retroInput.connect(retroAnalyser)
const delayTime = new ConstantSourceNode(ctx, { offset: 0.25 })
const feedback = new ConstantSourceNode(ctx, { offset: 0.55 })
const wet = new ConstantSourceNode(ctx, { offset: 0.35 })
const Q = new ConstantSourceNode(ctx, { offset: 5 })
for (const signal of [delayTime, feedback, wet, Q]) signal.start()
const retroSettings = reactive({
  bitDepth: 6,
  sampleRateDivisor: 4,
  dither: 1,
  pulseWidth: 0.5,
  triangleBias: 0.5,
  modulationRatioIndex: 0,
  phaseDepth: 0.125,
})
const retroSettingsKeys = Object.keys(retroSettings) as (keyof typeof retroSettings)[]
let retroSignals: Record<keyof typeof retroSettings, ConstantSourceNode> | undefined
const getRetroSignals = () => {
  retroSignals ??= Object.fromEntries(
    retroSettingsKeys.map((key) => {
      const signal = new ConstantSourceNode(ctx, { offset: retroSettings[key] })
      signal.start()
      return [key, signal]
    }),
  ) as Record<keyof typeof retroSettings, ConstantSourceNode>
  return retroSignals
}
watch(retroSettings, () => {
  if (!retroSignals) return
  for (const key of retroSettingsKeys) retroSignals[key].offset.value = retroSettings[key]
})
const inputDelay = 0.01
let mounted = true
let delay: AudioNode
let synth: PlayableSynthPatch | undefined
let activeSynthPatch: SynthPatch
const synthPatchModel = ref<SynthPatch>('bass')
const oscillatorTypeModel = ref<OscillatorType>('sawtooth')
const isModulatedTriangle = (type: OscillatorType) =>
  type === 'ring-triangle' || type === 'phase-triangle'
const oscillatorTypeLabel = (type: OscillatorType) =>
  isModulatedTriangle(type)
    ? modulatedTriangleLabels[type]
    : type.charAt(0).toUpperCase() + type.slice(1).replace('-', ' ')
const oscillatorTypeOptions = computed<readonly OscillatorType[]>(() => {
  if (synthPatchModel.value === 'soft') return softOscillatorTypes
  if (synthPatchModel.value === 'retro') return retroOscillatorTypes
  return standardOscillatorTypes
})
const retiredSynths = new Map<PlayableSynthPatch, ReturnType<typeof setTimeout>>()

watch(synthPatchModel, () => {
  if (!oscillatorTypeOptions.value.includes(oscillatorTypeModel.value)) {
    oscillatorTypeModel.value = oscillatorTypeOptions.value[0]!
  }
})

const synthPatches = {
  bass: BASS_PATCH,
  default: DEFAULT_PATCH,
  ptolemy: PTOLEMY_PATCH,
  retro: RETRO_PATCH,
  softsaw: SOFTSAW_PATCH,
  soft: SOFT_NATIVE_PATCH,
} as const satisfies Record<string, string>
type SynthPatch = keyof typeof synthPatches

const createSynth = (patch: SynthPatch, oscillatorType: OscillatorType) =>
  createPatch(synthPatches[patch], ctx, {
    config: patch === 'retro' ? { oscillatorType, ...getRetroSignals() } : { oscillatorType },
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
  retroInput.connect(delay)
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

watch([synthPatchModel, oscillatorTypeModel], async ([patch, oscillatorType]) => {
  const ready = await patchesReady
  if (
    !ready ||
    !mounted ||
    patch !== synthPatchModel.value ||
    oscillatorType !== oscillatorTypeModel.value
  )
    return
  selectSynth(patch, oscillatorType)
})

const handleKeyDown = (e: KeyboardEvent) => {
  if (
    e.target instanceof Element &&
    e.target.closest('.retro-settings') &&
    (e.key.length > 1 || e.key === ' ')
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
      activeSynthPatch === 'retro' ? retroInput : delay,
      ctx.currentTime + inputDelay,
      pitch,
      velocity,
      0.01,
      0.5,
    ]
    // The stock patch takes sustain before release, while the bass patch takes
    // release and its filter Q signal. Keeping the calls distinct prevents an
    // AudioNode from being interpreted as the default patch's release duration.
    const off =
      activeSynthPatch !== 'bass'
        ? synth!.on(...commonArgs, 0.7, 0.1)
        : synth!.on(...commonArgs, 0.1, Q)
    noteOffs.set(e.keyCode, [off, pitch])
  })
}

const handleKeyUp = (e: KeyboardEvent) => {
  releaseNote(e.keyCode)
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
  if (retroSignals) for (const signal of Object.values(retroSignals)) signal.stop()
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
    <option value="retro">Retro</option>
    <option value="softsaw">Softsaw</option>
    <option value="soft">Native Soft</option>
  </select>
  <label for="oscillator-type">Oscillator type</label>
  <select id="oscillator-type" v-model="oscillatorTypeModel">
    <option v-for="type in oscillatorTypeOptions" :key="type" :value="type">
      {{ oscillatorTypeLabel(type) }}
    </option>
  </select>
  <fieldset v-if="synthPatchModel === 'retro'" class="retro-settings">
    <legend>Retro oscillator</legend>
    <div>
      <label for="retro-bit-depth">Bit depth</label>
      <input
        id="retro-bit-depth"
        v-model.number="retroSettings.bitDepth"
        type="range"
        min="1"
        max="24"
      />
      <output for="retro-bit-depth"
        >{{ retroSettings.bitDepth }} {{ retroSettings.bitDepth === 1 ? 'bit' : 'bits' }}</output
      >
    </div>
    <div>
      <label for="retro-undersampling">Undersampling</label>
      <select id="retro-undersampling" v-model="retroSettings.sampleRateDivisor">
        <option :value="1">Off</option>
        <option v-for="divisor in [2, 4, 8, 16, 32]" :key="divisor" :value="divisor">
          {{ divisor }}×
        </option>
      </select>
    </div>
    <div>
      <label for="retro-alignment">Alignment</label>
      <select id="retro-alignment" v-model="retroSettings.dither">
        <option :value="0">Round</option>
        <option :value="1">Dither</option>
      </select>
    </div>
    <div v-if="oscillatorTypeModel === 'pulse'">
      <label for="retro-pulse-width">Pulse width</label>
      <input
        id="retro-pulse-width"
        v-model.number="retroSettings.pulseWidth"
        type="range"
        min="0"
        max="1"
        step="0.01"
      />
      <output for="retro-pulse-width">{{ Math.round(retroSettings.pulseWidth * 100) }}%</output>
    </div>
    <div v-else-if="oscillatorTypeModel === 'triangle' || isModulatedTriangle(oscillatorTypeModel)">
      <label for="retro-triangle-bias">Triangle rise</label>
      <input
        id="retro-triangle-bias"
        v-model.number="retroSettings.triangleBias"
        type="range"
        min="0"
        max="1"
        step="0.01"
      />
      <output for="retro-triangle-bias">{{ Math.round(retroSettings.triangleBias * 100) }}%</output>
    </div>
    <div v-if="isModulatedTriangle(oscillatorTypeModel)">
      <label for="retro-modulation-ratio">Carrier : modulator</label>
      <select id="retro-modulation-ratio" v-model="retroSettings.modulationRatioIndex">
        <option v-for="(ratio, index) in RETRO_MODULATION_RATIOS" :key="index" :value="index">
          {{ ratio.join(':') }}
        </option>
      </select>
    </div>
    <div v-if="oscillatorTypeModel === 'phase-triangle'">
      <label for="retro-phase-depth">Phase depth</label>
      <input
        id="retro-phase-depth"
        v-model.number="retroSettings.phaseDepth"
        type="range"
        min="0"
        max="1"
        step="0.005"
      />
      <output for="retro-phase-depth"
        >{{ Math.round(retroSettings.phaseDepth * 1000) / 10 }}% of a cycle</output
      >
    </div>
  </fieldset>
  <label for="delay-time">Delay time</label>
  <input id="delay-time" type="range" v-model="delayTimeModel" min="0" max="2" step="any" />
  <label for="feedback">Feedback</label>
  <input id="feedback" type="range" v-model="feedbackModel" min="0" max="0.95" step="any" />
  <label for="wet">Wet level</label>
  <input id="wet" type="range" v-model="wetModel" min="0" max="1" step="any" />
  <label for="filter-q">Filter Q</label>
  <input id="filter-q" type="range" v-model="qModel" min="0" max="20" step="any" />
  <br />
  <p v-if="synthPatchModel === 'retro'">Waveform before delay</p>
  <TimeDomainVisualiser
    class="patch-waveform"
    :analyser="synthPatchModel === 'retro' ? retroAnalyser : analyser"
    :width="600"
    :height="300"
    :lineWidth="2"
    strokeStyle="#438bce"
  />
</template>

<style scoped>
.retro-settings {
  display: grid;
  gap: 0.5rem;
  margin-block: 0.75rem;
}

.retro-settings > div {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
}

.patch-waveform {
  max-width: 100%;
  height: auto;
}
</style>
