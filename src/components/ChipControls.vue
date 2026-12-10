<script setup lang="ts">
import { computed, ref, useId } from 'vue'
import { valueToCents } from 'xen-dev-utils'
import {
  CHIP_NOISE_SEEDS,
  CHIP_MAX_OPERATOR_INDEX,
  CHIP_TRIANGLE_RISES,
  chipTimerFrequency,
  isChipNoiseType,
  isChipOperatorIndex,
  parseChipPhaseRatio,
  quantizeChipTriangleRise,
} from '../../sw-patch'
import {
  CHIP_NOISE_SEED_SETTINGS,
  CHIP_PULSE_DUTIES,
  DEFAULT_CHIP_SETTINGS,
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
const triangleRise = computed(() =>
  quantizeChipTriangleRise(settings.value.triangleRise ?? DEFAULT_CHIP_SETTINGS.triangleRise),
)
const modulationDepth = computed(
  () => settings.value.modulationDepth ?? DEFAULT_CHIP_SETTINGS.modulationDepth,
)
const operatorIndices = computed(() =>
  parseChipPhaseRatio(settings.value.modulationRatio ?? DEFAULT_CHIP_SETTINGS.modulationRatio)!,
)
const seedControl = computed(() => {
  const type = props.oscillatorType
  if (!isChipNoiseType(type)) return undefined
  const key = CHIP_NOISE_SEED_SETTINGS[type]
  return {
    ...CHIP_NOISE_SEEDS[type],
    key,
    value: settings.value[key] ?? DEFAULT_CHIP_SETTINGS[key],
  }
})

function update<K extends keyof ChipSettings>(key: K, value: ChipSettings[K]) {
  const next = { ...settings.value, [key]: value }
  if (isChipSettings(next)) settings.value = next
}

function updateOperator(index: 0 | 1, input: HTMLInputElement) {
  const value = input.valueAsNumber
  if (!isChipOperatorIndex(value)) {
    input.value = String(operatorIndices.value[index])
    return
  }
  const indices = [...operatorIndices.value]
  indices[index] = value
  update('modulationRatio', indices.join(':'))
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
    <label v-else-if="oscillatorType === 'triangle'" :for="`${prefix}-triangle-rise`">
      Triangle rise
      <select
        :id="`${prefix}-triangle-rise`"
        :value="triangleRise"
        @change="update('triangleRise', Number(($event.target as HTMLSelectElement).value))"
      >
        <option v-for="rise in CHIP_TRIANGLE_RISES" :key="rise" :value="rise">
          {{ rise * 100 }}%{{ rise === 0 ? ' (falling saw)' : rise === 1 ? ' (rising saw)' : '' }}
        </option>
      </select>
    </label>
    <template v-else-if="oscillatorType === 'phase-modulation'">
      <label :for="`${prefix}-carrier-index`">
        Carrier index
        <input
          :id="`${prefix}-carrier-index`"
          type="number"
          min="1"
          :max="CHIP_MAX_OPERATOR_INDEX"
          step="1"
          :value="operatorIndices[0]"
          @change="updateOperator(0, $event.target as HTMLInputElement)"
        />
      </label>
      <label :for="`${prefix}-modulator-index`">
        Modulator index
        <input
          :id="`${prefix}-modulator-index`"
          type="number"
          min="1"
          :max="CHIP_MAX_OPERATOR_INDEX"
          step="1"
          :value="operatorIndices[1]"
          @change="updateOperator(1, $event.target as HTMLInputElement)"
        />
      </label>
      <label :for="`${prefix}-modulation-depth`">
        Modulation depth
        <input
          :id="`${prefix}-modulation-depth`"
          type="range"
          min="0"
          max="1.5"
          step="0.015625"
          :value="modulationDepth"
          @input="update('modulationDepth', ($event.target as HTMLInputElement).valueAsNumber)"
        />
        <output :for="`${prefix}-modulation-depth`"
          >{{ Math.round(modulationDepth * 1000) / 10 }}% of a cycle</output
        >
      </label>
    </template>
    <label v-else-if="seedControl" :for="`${prefix}-noise-seed`">
      Noise seed
      <input
        :id="`${prefix}-noise-seed`"
        type="number"
        :min="seedControl.min"
        :max="seedControl.max"
        step="1"
        :value="seedControl.value"
        @change="update(seedControl.key, ($event.target as HTMLInputElement).valueAsNumber)"
      />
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
