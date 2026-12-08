<script setup lang="ts">
import { computed, ref, useId } from 'vue'
import { valueToCents } from 'xen-dev-utils'
import { chipTimerFrequency } from '../../sw-patch'
import {
  CHIP_PULSE_DUTIES,
  isChipSettings,
  type ChipOscillatorType,
  type ChipSettings,
} from '../patches/chip'

const props = defineProps<{ oscillatorType: ChipOscillatorType; idPrefix?: string }>()
const settings = defineModel<ChipSettings>({ required: true })
const id = useId()
const prefix = props.idPrefix ?? id
const referenceFrequency = ref(440)
const validReference = computed(
  () => Number.isFinite(referenceFrequency.value) && referenceFrequency.value > 0,
)
const timerFrequency = computed(() =>
  validReference.value ? chipTimerFrequency(referenceFrequency.value, settings.value.clockRate) : 0,
)
const errorCents = computed(() =>
  validReference.value ? valueToCents(timerFrequency.value / referenceFrequency.value) : 0,
)
const envelopeRates = [60, 64, 240]

function update<K extends keyof ChipSettings>(key: K, value: ChipSettings[K]) {
  const next = { ...settings.value, [key]: value }
  if (isChipSettings(next)) settings.value = next
}
</script>

<template>
  <div class="chip-controls">
    <label v-if="oscillatorType === 'pulse'" :for="`${prefix}-duty`"
      >Pulse duty
      <select
        :id="`${prefix}-duty`"
        :value="settings.duty"
        @change="update('duty', Number(($event.target as HTMLSelectElement).value))"
      >
        <option v-for="duty in CHIP_PULSE_DUTIES" :key="duty" :value="duty">
          {{ duty * 100 }}%
        </option>
      </select>
    </label>
    <label :for="`${prefix}-tuning`"
      >Pitch
      <select
        :id="`${prefix}-tuning`"
        :value="settings.tuning"
        @change="
          update('tuning', ($event.target as HTMLSelectElement).value as ChipSettings['tuning'])
        "
      >
        <option value="exact">Exact</option>
        <option value="timer">Timer grid</option>
      </select>
    </label>
    <template v-if="settings.tuning === 'timer'">
      <label :for="`${prefix}-clock-rate`"
        >Timer clock (Hz)
        <input
          :id="`${prefix}-clock-rate`"
          type="number"
          min="1000"
          max="2000000"
          step="any"
          :value="settings.clockRate"
          @change="update('clockRate', ($event.target as HTMLInputElement).valueAsNumber)"
        />
      </label>
      <label :for="`${prefix}-reference`"
        >Compare pitch (Hz)
        <input
          :id="`${prefix}-reference`"
          v-model.number="referenceFrequency"
          type="number"
          min="1"
          max="20000"
          step="any"
        />
      </label>
      <output
        v-if="validReference"
        :for="`${prefix}-reference ${prefix}-clock-rate`"
        aria-label="Timer pitch comparison"
      >
        {{ referenceFrequency }} Hz → {{ timerFrequency.toFixed(3) }} Hz ({{
          errorCents >= 0 ? '+' : ''
        }}{{ errorCents.toFixed(2) }} cents)
      </output>
    </template>
    <label :for="`${prefix}-envelope-rate`"
      >Envelope clock
      <select
        :id="`${prefix}-envelope-rate`"
        :value="settings.envelopeRate"
        @change="update('envelopeRate', Number(($event.target as HTMLSelectElement).value))"
      >
        <option v-for="rate in envelopeRates" :key="rate" :value="rate">{{ rate }} Hz</option>
        <option
          v-if="!envelopeRates.includes(settings.envelopeRate)"
          :value="settings.envelopeRate"
        >
          {{ settings.envelopeRate }} Hz
        </option>
      </select>
    </label>
    <label :for="`${prefix}-volume-curve`"
      >Volume steps
      <select
        :id="`${prefix}-volume-curve`"
        :value="settings.volumeCurve"
        @change="
          update(
            'volumeCurve',
            ($event.target as HTMLSelectElement).value as ChipSettings['volumeCurve'],
          )
        "
      >
        <option value="linear">Linear</option>
        <option value="db">2 dB</option>
      </select>
    </label>
    <label :for="`${prefix}-output-filter`">
      <input
        :id="`${prefix}-output-filter`"
        type="checkbox"
        :checked="settings.outputFilter"
        @change="update('outputFilter', ($event.target as HTMLInputElement).checked)"
      />
      Output filter
    </label>
  </div>
</template>

<style scoped>
.chip-controls {
  display: grid;
  gap: 0.5rem;
}
.chip-controls label {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
}
.chip-controls input[type='number'] {
  width: 9rem;
}
</style>
