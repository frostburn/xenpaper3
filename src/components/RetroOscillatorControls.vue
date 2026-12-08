<script setup lang="ts">
import { useId } from 'vue'
import { RETRO_MODULATION_RATIOS } from '../../sw-patch'
import {
  isModulatedTriangle,
  type RetroOscillatorSettings,
  type RetroOscillatorType,
} from '../patches/retro'

const props = defineProps<{ oscillatorType: RetroOscillatorType; idPrefix?: string }>()
const settings = defineModel<RetroOscillatorSettings>({ required: true })
const id = useId()
const prefix = props.idPrefix ?? id
const undersamplingFactors = [1, 2, 4, 8, 16, 32]

function update(key: keyof RetroOscillatorSettings, event: Event) {
  const control = event.target as HTMLInputElement | HTMLSelectElement
  settings.value = { ...settings.value, [key]: Number(control.value) }
}
</script>

<template>
  <div class="retro-controls">
    <div>
      <label :for="`${prefix}-bit-depth`">Bit depth</label>
      <input
        :id="`${prefix}-bit-depth`"
        type="range"
        min="1"
        max="24"
        :value="settings.bitDepth"
        @input="update('bitDepth', $event)"
      />
      <output :for="`${prefix}-bit-depth`">
        {{ settings.bitDepth }} {{ settings.bitDepth === 1 ? 'bit' : 'bits' }}
      </output>
    </div>
    <div>
      <label :for="`${prefix}-undersampling`">Undersampling</label>
      <select
        :id="`${prefix}-undersampling`"
        :value="settings.sampleRateDivisor"
        @change="update('sampleRateDivisor', $event)"
      >
        <option v-for="divisor in undersamplingFactors" :key="divisor" :value="divisor">
          {{ divisor === 1 ? 'Off' : `${divisor}×` }}
        </option>
        <option
          v-if="!undersamplingFactors.includes(settings.sampleRateDivisor)"
          :value="settings.sampleRateDivisor"
        >
          {{ settings.sampleRateDivisor }}×
        </option>
      </select>
    </div>
    <div>
      <label :for="`${prefix}-alignment`">Alignment</label>
      <select
        :id="`${prefix}-alignment`"
        :value="settings.dither"
        @change="update('dither', $event)"
      >
        <option :value="0">Round</option>
        <option :value="1">Dither</option>
      </select>
    </div>
    <div v-if="oscillatorType === 'pulse'">
      <label :for="`${prefix}-pulse-width`">Pulse width</label>
      <input
        :id="`${prefix}-pulse-width`"
        type="range"
        min="0"
        max="1"
        step="0.01"
        :value="settings.pulseWidth"
        @input="update('pulseWidth', $event)"
      />
      <output :for="`${prefix}-pulse-width`">{{ Math.round(settings.pulseWidth * 100) }}%</output>
    </div>
    <div v-else-if="oscillatorType === 'triangle' || isModulatedTriangle(oscillatorType)">
      <label :for="`${prefix}-triangle-bias`">Triangle rise</label>
      <input
        :id="`${prefix}-triangle-bias`"
        type="range"
        min="0"
        max="1"
        step="0.01"
        :value="settings.triangleBias"
        @input="update('triangleBias', $event)"
      />
      <output :for="`${prefix}-triangle-bias`"
        >{{ Math.round(settings.triangleBias * 100) }}%</output
      >
    </div>
    <div v-if="isModulatedTriangle(oscillatorType)">
      <label :for="`${prefix}-modulation-ratio`">Carrier : modulator</label>
      <select
        :id="`${prefix}-modulation-ratio`"
        :value="settings.modulationRatioIndex"
        @change="update('modulationRatioIndex', $event)"
      >
        <option v-for="(ratio, index) in RETRO_MODULATION_RATIOS" :key="index" :value="index">
          {{ ratio.join(':') }}
        </option>
      </select>
    </div>
    <div v-if="oscillatorType === 'phase-triangle'">
      <label :for="`${prefix}-phase-depth`">Phase depth</label>
      <input
        :id="`${prefix}-phase-depth`"
        type="range"
        min="0"
        max="1"
        step="0.005"
        :value="settings.phaseDepth"
        @input="update('phaseDepth', $event)"
      />
      <output :for="`${prefix}-phase-depth`">
        {{ Math.round(settings.phaseDepth * 1000) / 10 }}% of a cycle
      </output>
    </div>
  </div>
</template>

<style scoped>
.retro-controls {
  display: grid;
  gap: 0.5rem;
}

.retro-controls > div {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
}
</style>
