import { centsToValue, clamp, valueToCents } from 'xen-dev-utils'
import {
  CHIP_PULSE_DUTIES,
  CHIP_PHASE_POSITIONS,
  CHIP_SINE,
  CHIP_TIMER_CLOCK,
  CHIP_TIMER_MAX_PERIOD,
  CHIP_TRIANGLE_RISES,
  DEFAULT_CHIP_PHASE_DEPTH,
} from '../chip'

/** Appended after the common SW Patch processor base classes. */
export const CHIP_WORKLET_SOURCE = `
// These xen-dev-utils helpers are pure functions and need no module imports in
// the AudioWorklet's blob module. Keep conversions consistent with the host.
const chipClamp = (${clamp.toString()})
const chipCentsToValue = (${centsToValue.toString()})
const chipValueToCents = (${valueToCents.toString()})

const chipSine = ${JSON.stringify(Array.from(CHIP_SINE))}
const chipPulseDuties = ${JSON.stringify(CHIP_PULSE_DUTIES)}
const chipRiseCount = ${CHIP_TRIANGLE_RISES.length - 1}
const chipOversampling = 4
const chipFilterLength = 64
const chipFilterMask = chipFilterLength - 1
// Blackman-windowed sinc before decimation. All shape changes happen on the
// same free-running phase, including transitions between discrete duty or rise steps.
const chipFilter = Float64Array.from({ length: chipFilterLength }, (_, index) => {
  const distance = index - chipFilterMask / 2
  const angle = 2 * Math.PI * index / chipFilterMask
  const window = 0.42 - 0.5 * Math.cos(angle) + 0.08 * Math.cos(2 * angle)
  return window * Math.sin(2 * Math.PI * 0.43 / chipOversampling * distance) / (Math.PI * distance)
})
const chipFilterGain = chipFilter.reduce((sum, tap) => sum + tap, 0)
for (let index = 0; index < chipFilterLength; index++) chipFilter[index] /= chipFilterGain

function chipParamAt(values, sample) {
  return values.length === 1 ? values[0] : values[sample]
}

function chipPulseDuty(value) {
  for (let index = 1; index < chipPulseDuties.length; index++) {
    if (value < (chipPulseDuties[index - 1] + chipPulseDuties[index]) / 2) {
      return chipPulseDuties[index - 1]
    }
  }
  return chipPulseDuties[chipPulseDuties.length - 1]
}

class SwPatchChipOscillatorProcessor extends SwPatchScheduledSourceProcessor {
  static get parameterDescriptors() {
    return [
      ...super.parameterDescriptors,
      { name: 'frequency', defaultValue: 440, minValue: 0 },
      { name: 'detune', defaultValue: 0 },
      { name: 'duty', defaultValue: 0.25, minValue: 0, maxValue: 1 },
      { name: 'triangleRise', defaultValue: 0.5, minValue: 0, maxValue: 1 },
      { name: 'modulationDepth', defaultValue: ${DEFAULT_CHIP_PHASE_DEPTH} },
    ]
  }
  constructor({ processorOptions }) {
    super()
    this.type = processorOptions.type
    this.carrier = processorOptions.carrier
    this.modulator = processorOptions.modulator
    this.phase = 0
    this.history = new Float64Array(chipFilterLength)
    this.position = 0
  }
  wave(phase, shape) {
    if (this.type === 'pulse') {
      return 2 * ((phase < shape ? 1 : 0) - shape)
    }
    if (this.type === 'triangle') {
      const fall = 1 - shape
      const level = phase < fall
        ? 15 - Math.floor(16 * phase / fall)
        : Math.floor(16 * (phase - fall) / shape)
      return 2 * level / 15 - 1
    }
    const address = Math.floor(${CHIP_PHASE_POSITIONS} * phase) * (chipSine.length / ${CHIP_PHASE_POSITIONS})
    const mask = chipSine.length - 1
    const modulation = chipSine[(this.modulator * address) & mask]
    const offset = Math.round(((modulation * shape) % 1) * chipSine.length)
    return chipSine[(this.carrier * address + offset) & mask]
  }
  valueAt(_time, sample, parameters) {
    const frequency = chipParamAt(parameters.frequency, sample)
    const detune = chipParamAt(parameters.detune, sample)
    const hertz = frequency * chipCentsToValue(detune)
    const audible = hertz > 0 && hertz < sampleRate / 2
    const increment = Number.isFinite(hertz) ? hertz / (sampleRate * chipOversampling) : 0
    const shape = this.type === 'pulse'
      ? chipPulseDuty(chipParamAt(parameters.duty, sample))
      : this.type === 'triangle'
        ? Math.round(chipClamp(0, 1, chipParamAt(parameters.triangleRise, sample)) * chipRiseCount) / chipRiseCount
        : chipParamAt(parameters.modulationDepth, sample)
    for (let index = 0; index < chipOversampling; index++) {
      this.history[this.position] = audible ? this.wave(this.phase, shape) : 0
      this.position = (this.position + 1) & chipFilterMask
      const phase = this.phase + increment
      this.phase = phase - Math.floor(phase)
    }
    let value = 0
    for (let tap = 0; tap < chipFilterLength; tap++) {
      value += this.history[(this.position - 1 - tap) & chipFilterMask] * chipFilter[tap]
    }
    return value
  }
}

class SwPatchChipPitchProcessor extends SwPatchWorkletProcessor {
  constructor({ processorOptions = {} } = {}) {
    super()
    this.mode = processorOptions.mode ?? 'exact'
    this.clockRate = processorOptions.clockRate ?? ${CHIP_TIMER_CLOCK}
  }
  transform(detune) {
    if (this.mode === 'exact') return detune
    const frequency = 440 * chipCentsToValue(detune)
    if (!(frequency > 0) || !Number.isFinite(frequency)) return 0
    const period = chipClamp(1, ${CHIP_TIMER_MAX_PERIOD}, Math.round(this.clockRate / frequency))
    return chipValueToCents(this.clockRate / period / 440)
  }
}

class SwPatchChipEnvelopeProcessor extends SwPatchScheduledSourceProcessor {
  static get parameterDescriptors() {
    return [
      ...super.parameterDescriptors,
      { name: 'gate', defaultValue: 1, minValue: 0, maxValue: 1 },
    ]
  }
  constructor({ processorOptions = {} } = {}) {
    super()
    this.attack = processorOptions.attack ?? 0
    this.decay = processorOptions.decay ?? 0.12
    this.sustain = processorOptions.sustain ?? 0.5
    this.release = processorOptions.release ?? 0.04
    this.velocity = processorOptions.velocity ?? 1
    this.rate = processorOptions.rate ?? 240
    this.curve = processorOptions.curve ?? 'linear'
    this.peakAtAttackEnd = processorOptions.peakAtAttackEnd ?? false
    this.frame = 0
    this.lastTick = -1
    this.gate = false
    this.stage = 'idle'
    this.stageStart = 0
    this.releaseStart = 0
    this.level = 0
  }
  envelopeAt(frame) {
    let elapsed = (frame - this.stageStart) / sampleRate
    if (this.stage === 'attack') {
      if (this.attack > 0 && elapsed < this.attack) return elapsed / this.attack
      this.stage = 'decay'
      this.stageStart += this.attack * sampleRate
      elapsed = (frame - this.stageStart) / sampleRate
    }
    if (this.stage === 'decay') {
      if (this.decay > 0 && elapsed < this.decay) {
        return 1 + (this.sustain - 1) * elapsed / this.decay
      }
      this.stage = 'sustain'
    }
    if (this.stage === 'sustain') return this.sustain
    if (this.stage === 'release') {
      if (this.release > 0 && elapsed < this.release) {
        return this.releaseStart * (1 - elapsed / this.release)
      }
      this.stage = 'idle'
    }
    return 0
  }
  valueAt(_time, sample, parameters) {
    const gates = parameters.gate
    const gate = (gates.length === 1 ? gates[0] : gates[sample]) >= 0.5
    if (gate && !this.gate) {
      this.stage = 'attack'
      this.stageStart = this.frame
      // A note trigger is an immediate envelope tick. Subsequent ticks use
      // fractional elapsed time, independent of worklet block boundaries.
      this.lastTick = -1
    } else if (!gate && this.gate) {
      this.stage = 'release'
      this.stageStart = this.frame
      // Start from the level actually heard, including quantization and hold.
      this.releaseStart = this.level / 15
      if (this.release === 0) this.level = 0
    }
    this.gate = gate
    const tick = Math.floor(this.frame * this.rate / sampleRate + 1e-10)
    const attackEnd = this.stageStart + this.attack * sampleRate
    if (this.peakAtAttackEnd && this.stage === 'attack' && this.frame >= attackEnd) {
      // A pluck can be shorter than a clock tick. Render its peak at the attack boundary.
      this.stage = 'decay'
      this.stageStart = attackEnd
      this.lastTick = tick
      this.level = 15
    } else if (tick !== this.lastTick) {
      this.lastTick = tick
      this.level = Math.round(chipClamp(0, 1, this.envelopeAt(this.frame)) * 15)
    }
    this.frame += 1
    if (this.level === 0) return 0
    const gain = this.curve === 'db' ? 10 ** ((this.level - 15) / 10) : this.level / 15
    return this.velocity * gain
  }
}

registerProcessor('sw-patch-chip-pitch', SwPatchChipPitchProcessor)
registerProcessor('sw-patch-chip-envelope', SwPatchChipEnvelopeProcessor)
registerProcessor('sw-patch-chip-oscillator', SwPatchChipOscillatorProcessor)
`
