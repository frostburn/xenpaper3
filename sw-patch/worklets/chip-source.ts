import { centsToValue, clamp, valueToCents } from 'xen-dev-utils'
import { CHIP_TIMER_CLOCK, CHIP_TIMER_MAX_PERIOD } from '../chip'

/** Appended after the common SW Patch processor base classes. */
export const CHIP_WORKLET_SOURCE = `
// These xen-dev-utils helpers are pure functions and need no module imports in
// the AudioWorklet's blob module. Keep conversions consistent with the host.
const chipClamp = (${clamp.toString()})
const chipCentsToValue = (${centsToValue.toString()})
const chipValueToCents = (${valueToCents.toString()})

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
    if (tick !== this.lastTick) {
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
`
