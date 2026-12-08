export const UNARY_MATH_FUNCTIONS = [
  'abs',
  'acos',
  'acosh',
  'asin',
  'asinh',
  'atan',
  'atanh',
  'cbrt',
  'ceil',
  'cos',
  'cosh',
  'clz32',
  'exp',
  'expm1',
  'floor',
  'fround',
  'log',
  'log10',
  'log1p',
  'log2',
  'round',
  'sign',
  'sin',
  'sinh',
  'sqrt',
  'tan',
  'tanh',
  'trunc',
] as const

export const MULTI_MATH_FUNCTIONS = ['atan2', 'hypot', 'imul', 'max', 'min', 'pow'] as const

export const RETRO_MODULATION_RATIOS = [
  [1, 2],
  [1, 3],
  [1, 4],
  [1, 5],
  [2, 3],
  [2, 5],
  [3, 4],
  [3, 5],
  [4, 5],
] as const

export const WORKLET_SOURCE = `
/** Base class for stoppable, sample-by-sample SW Patch worklets. */
class SwPatchWorkletProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    this.stopped = false
    this.inputChannels = []
    this.values = []
    this.port.onmessage = ({ data }) => { if (data === 'stop') this.stopped = true }
  }
  process(inputs, outputs) {
    if (this.stopped) return false
    const output = outputs[0] || []
    const sources = this.inputChannels
    const values = this.values
    values.length = inputs.length
    for (let channel = 0; channel < output.length; channel++) {
      const target = output[channel]
      for (let input = 0; input < inputs.length; input++) {
        sources[input] = inputs[input][channel] || inputs[input][0]
      }
      // Avoid packing arguments for every sample of the common unary and binary operators.
      if (inputs.length === 1) {
        const source = sources[0]
        for (let sample = 0; sample < target.length; sample++) {
          target[sample] = this.transform(source?.[sample] ?? 0)
        }
        continue
      }
      if (inputs.length === 2) {
        const left = sources[0]
        const right = sources[1]
        for (let sample = 0; sample < target.length; sample++) {
          target[sample] = this.transform(left?.[sample] ?? 0, right?.[sample] ?? 0)
        }
        continue
      }
      for (let sample = 0; sample < target.length; sample++) {
        for (let input = 0; input < inputs.length; input++) {
          values[input] = sources[input]?.[sample] ?? 0
        }
        target[sample] = this.transform(...values)
      }
    }
    return true
  }
}
class SwPatchInvertProcessor extends SwPatchWorkletProcessor {
  transform(value) { return 1 / value }
}
class SwPatchAtodbProcessor extends SwPatchWorkletProcessor {
  transform(value) { return 20 * Math.log10(Math.abs(value)) }
}
class SwPatchDbtoaProcessor extends SwPatchWorkletProcessor {
  transform(value) { return 10 ** (value / 20) }
}
class SwPatchQuantizerProcessor extends SwPatchWorkletProcessor {
  constructor({ processorOptions }) {
    super()
    this.step = processorOptions.step
  }
  transform(value) {
    const units = value / this.step
    return Number.isFinite(units) ? Math.round(units) * this.step : value
  }
}
class SwPatchModuloProcessor extends SwPatchWorkletProcessor {
  transform(left, right) {
    const remainder = ((left % right) + right) % right
    return Object.is(remainder, -0) ? 0 : remainder
  }
}
class SwPatchLessThanProcessor extends SwPatchWorkletProcessor { transform(a, b) { return +(a < b) } }
class SwPatchGreaterThanProcessor extends SwPatchWorkletProcessor { transform(a, b) { return +(a > b) } }
class SwPatchLessThanOrEqualProcessor extends SwPatchWorkletProcessor { transform(a, b) { return +(a <= b) } }
class SwPatchGreaterThanOrEqualProcessor extends SwPatchWorkletProcessor { transform(a, b) { return +(a >= b) } }
class SwPatchEqualProcessor extends SwPatchWorkletProcessor { transform(a, b) { return +(a === b) } }
class SwPatchNotEqualProcessor extends SwPatchWorkletProcessor { transform(a, b) { return +(a !== b) } }
class SwPatchWhereProcessor extends SwPatchWorkletProcessor { transform(test, yes, no) { return test ? yes : no } }
registerProcessor('sw-patch-invert', SwPatchInvertProcessor)
registerProcessor('sw-patch-atodb', SwPatchAtodbProcessor)
registerProcessor('sw-patch-dbtoa', SwPatchDbtoaProcessor)
registerProcessor('sw-patch-quantizer', SwPatchQuantizerProcessor)
registerProcessor('sw-patch-modulo', SwPatchModuloProcessor)
registerProcessor('sw-patch-less-than', SwPatchLessThanProcessor)
registerProcessor('sw-patch-greater-than', SwPatchGreaterThanProcessor)
registerProcessor('sw-patch-less-than-or-equal', SwPatchLessThanOrEqualProcessor)
registerProcessor('sw-patch-greater-than-or-equal', SwPatchGreaterThanOrEqualProcessor)
registerProcessor('sw-patch-equal', SwPatchEqualProcessor)
registerProcessor('sw-patch-not-equal', SwPatchNotEqualProcessor)
registerProcessor('sw-patch-where', SwPatchWhereProcessor)
for (const name of ${JSON.stringify([...UNARY_MATH_FUNCTIONS, ...MULTI_MATH_FUNCTIONS])}) {
  class MathProcessor extends SwPatchWorkletProcessor {}
  MathProcessor.prototype.transform = Math[name]
  registerProcessor('sw-patch-' + name, MathProcessor)
}
class SwPatchScheduledSourceProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'startTime', defaultValue: -1 },
      { name: 'stopped', defaultValue: 0 },
    ]
  }
  constructor() {
    super()
    this.ended = false
  }
  valueAt() { return 0 }
  process(_inputs, outputs, parameters) {
    if (this.ended) return false
    const { startTime, stopped } = parameters
    // Web Audio clears the output buffers before each call. Only render active frames.
    const first = startTime.length === 1
      ? (startTime[0] >= 0 ? 0 : -1)
      : startTime.findIndex(time => time >= 0)
    const stop = stopped.indexOf(1)
    if (first >= 0) {
      for (const channel of outputs[0]) {
        const end = stop < 0 ? channel.length : stop
        for (let sample = first; sample < end; sample++) {
          channel[sample] = this.valueAt(currentTime + sample / sampleRate, sample, parameters)
        }
      }
    }
    if (stop < 0) return true
    this.ended = true
    this.port.postMessage('ended')
    return false
  }
}
class SwPatchTimeProcessor extends SwPatchScheduledSourceProcessor {
  static get parameterDescriptors() {
    return [
      ...super.parameterDescriptors,
      { name: 'startTimeRemainder', defaultValue: 0, automationRate: 'k-rate' },
    ]
  }
  valueAt(time, sample, parameters) {
    const starts = parameters.startTime
    const start = (starts.length === 1 ? starts[0] : starts[sample]) + parameters.startTimeRemainder[0]
    return Math.max(0, time - start)
  }
}
class SwPatchPhaserProcessor extends SwPatchScheduledSourceProcessor {
  static get parameterDescriptors() {
    return [
      ...super.parameterDescriptors,
      { name: 'frequency', defaultValue: 440 },
      { name: 'detune', defaultValue: 0 },
    ]
  }
  constructor() { super(); this.phase = 0 }
  valueAt(_time, sample, parameters) {
    const frequency = parameters.frequency.length === 1 ? parameters.frequency[0] : parameters.frequency[sample]
    const detune = parameters.detune.length === 1 ? parameters.detune[0] : parameters.detune[sample]
    const value = this.phase
    const computedFrequency = frequency * 2 ** (detune / 1200)
    this.phase = ((this.phase + computedFrequency / sampleRate) % 1 + 1) % 1
    return value
  }
}
class SwPatchSoftOscillatorProcessor extends SwPatchPhaserProcessor {
  static get parameterDescriptors() {
    return [
      ...super.parameterDescriptors,
      { name: 'bite', defaultValue: 0.5 },
    ]
  }
  valueAt(time, sample, parameters) {
    super.valueAt(time, sample, parameters)
    const rawBite = parameters.bite.length === 1 ? parameters.bite[0] : parameters.bite[sample]
    // Keep inverse-trigonometric inputs and the square transform away from
    // their singular limits. Individual shapes apply their own bite mapping.
    const bite = Math.min(1 - 1e-6, Math.max(1e-6, rawBite))
    return this.waveform(bite, 2 * Math.PI * this.phase)
  }
}
class SwPatchSoftTriangleProcessor extends SwPatchSoftOscillatorProcessor {
  waveform(rawBite, angle) {
    const bite = rawBite ** 0.4
    const sine = Math.sin(angle)
    return Math.asin(bite * sine) / Math.asin(bite)
  }
}
class SwPatchSoftSawtoothProcessor extends SwPatchSoftOscillatorProcessor {
  waveform(bite, angle) {
    const sine = Math.sin(angle)
    const cosine = Math.cos(angle)
    return Math.atan(bite * sine / (1 + bite * cosine)) / Math.asin(bite)
  }
}
class SwPatchSoftSquareProcessor extends SwPatchSoftOscillatorProcessor {
  waveform(bite, angle) {
    const shapedBite = 2 * bite / (1 - bite ** 2)
    return Math.atan(shapedBite * Math.sin(angle)) / (2 * Math.atan(bite))
  }
}
class SwPatchSoftParabolicProcessor extends SwPatchSoftOscillatorProcessor {
  waveform(rawBite, angle) {
    const bite = rawBite ** 0.4
    const cosine = Math.cos(angle)
    const shapedCosine = Math.asin(bite * cosine)
    const shapedBite = Math.asin(bite)
    return (shapedCosine - (shapedCosine ** 2 - shapedBite ** 2) / Math.PI) / shapedBite
  }
}
class SwPatchNoiseProcessor extends SwPatchScheduledSourceProcessor {
  valueAt() { return Math.random() * 2 - 1 }
}
class SwPatchDrivenNoiseProcessor extends SwPatchScheduledSourceProcessor {
  static get parameterDescriptors() {
    return [
      ...super.parameterDescriptors,
      { name: 'frequency', defaultValue: 440, minValue: 0 },
      { name: 'detune', defaultValue: 0 },
    ]
  }
  constructor(options) {
    super()
    const processorOptions = options.processorOptions || {}
    const colors = ['brown', 'pink', 'white', 'blue', 'violet']
    const interpolations = ['impulse', 'constant', 'linear']
    this.color = colors.includes(processorOptions.color) ? processorOptions.color : 'white'
    this.interpolation = interpolations.includes(processorOptions.interpolation)
      ? processorOptions.interpolation : 'constant'
    this.phase = 1
    this.currentValue = 0
    this.previousWhite = 0
    this.previousPink = 0
    this.brown = 0
    this.pinkOctaves = new Float64Array(15)
    this.pinkIndex = 0
    this.pinkChunk = null
    this.pinkOffset = 0
    this.nextValue = this.coloredSample()
  }
  whiteSample() { return Math.random() * 2 - 1 }
  refillPinkChunk() {
    const chunk = this.pinkChunk ??= new Float64Array(128)
    for (let sample = 0; sample < chunk.length; sample++) {
      this.pinkIndex = (this.pinkIndex + 1) >>> 0
      let octave = 0
      let index = this.pinkIndex
      while ((index & 1) === 0 && octave < this.pinkOctaves.length - 1) {
        octave += 1
        index >>>= 1
      }
      this.pinkOctaves[octave] = this.whiteSample()
      let sum = this.whiteSample()
      for (const value of this.pinkOctaves) sum += value
      chunk[sample] = sum / (this.pinkOctaves.length + 1)
    }
    // Treat the widest octave as a DC blocker for the chunk that will be
    // consumed next. This keeps slow random drift without accumulating bias.
    let mean = 0
    for (const value of chunk) mean += value
    mean /= chunk.length
    let peak = 0
    for (const value of chunk) peak = Math.max(peak, Math.abs(value - mean))
    for (let sample = 0; sample < chunk.length; sample++) {
      chunk[sample] = peak === 0 ? 0 : (chunk[sample] - mean) / peak
    }
    this.pinkOffset = 0
  }
  pinkSample() {
    if (!this.pinkChunk || this.pinkOffset === this.pinkChunk.length) this.refillPinkChunk()
    return this.pinkChunk[this.pinkOffset++]
  }
  coloredSample() {
    const white = this.whiteSample()
    if (this.color === 'brown') {
      this.brown = (this.brown + 0.02 * white) / 1.02
      return Math.max(-1, Math.min(1, this.brown * 4))
    }
    if (this.color === 'violet') {
      const violet = (white - this.previousWhite) / 2
      this.previousWhite = white
      return violet
    }
    if (this.color === 'pink' || this.color === 'blue') {
      const pink = this.pinkSample()
      if (this.color === 'pink') return pink
      const blue = (pink - this.previousPink) * 1.5
      this.previousPink = pink
      return blue
    }
    return white
  }
  valueAt(_time, sample, parameters) {
    const frequency = parameters.frequency.length === 1 ? parameters.frequency[0] : parameters.frequency[sample]
    const detune = parameters.detune.length === 1 ? parameters.detune[0] : parameters.detune[sample]
    const effectiveFrequency = Math.min(sampleRate, Math.max(0, frequency * 2 ** (detune / 1200)))
    let triggered = false
    if (this.phase >= 1) {
      this.phase -= 1
      this.currentValue = this.nextValue
      this.nextValue = this.coloredSample()
      triggered = true
    }
    let value = this.currentValue
    if (this.interpolation === 'impulse') value = triggered ? this.currentValue : 0
    if (this.interpolation === 'linear') {
      value = this.currentValue + (this.nextValue - this.currentValue) * this.phase
    }
    this.phase += effectiveFrequency / sampleRate
    return value
  }
}
class SwPatchRandomProcessor extends SwPatchScheduledSourceProcessor {
  valueAt() { return Math.random() }
}
function audioParamAt(values, sample) {
  return values.length === 1 ? values[0] : values[sample]
}
const retroModulationRatios = ${JSON.stringify(RETRO_MODULATION_RATIOS)}
function retroTriangleAt(phase, rise) {
  phase -= Math.floor(phase)
  const height = rise > 0 && phase <= rise ? phase / rise : (1 - phase) / (1 - rise)
  return 2 * height - 1
}
class SwPatchRetroOscillatorProcessor extends SwPatchScheduledSourceProcessor {
  static get parameterDescriptors() {
    return [
      ...super.parameterDescriptors,
      { name: 'frequency', defaultValue: 440, minValue: 0 },
      { name: 'detune', defaultValue: 0 },
      { name: 'pulseWidth', defaultValue: 0.5, minValue: 0, maxValue: 1 },
      { name: 'triangleBias', defaultValue: 0.5, minValue: 0, maxValue: 1 },
      { name: 'modulationRatioIndex', defaultValue: 0, minValue: 0, maxValue: retroModulationRatios.length - 1 },
      { name: 'phaseDepth', defaultValue: 0.125, minValue: 0, maxValue: 1 },
      { name: 'dither', defaultValue: 0, minValue: 0, maxValue: 1 },
      { name: 'sampleRateDivisor', defaultValue: 1, minValue: 0, maxValue: Number.MAX_SAFE_INTEGER },
      { name: 'bitDepth', defaultValue: 8, minValue: 0, maxValue: 24 },
    ]
  }
  constructor({ processorOptions }) {
    super()
    const { type, seed } = processorOptions
    this.type = type
    this.cycleLength = 0
    this.position = 0
    this.frame = 0
    this.previous = 0
    this.current = 0
    if (type === 'cycling-noise') {
      // Pick from the same phase bins even when a cycle changes length.
      let state = seed
      this.table = Float32Array.from({ length: 32 }, () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0
        return state / 0x80000000 - 1
      })
    }
  }
  align(value) {
    if (!this.dither) return Math.round(value)
    const lower = Math.floor(value)
    const fraction = value - lower
    return fraction > 0 && Math.random() < fraction ? lower + 1 : lower
  }
  quantize(value) {
    return 2 * Math.round((value + 1) * 0.5 * this.levelSteps) / this.levelSteps - 1
  }
  beginCycle(sample, parameters) {
    const frequency = audioParamAt(parameters.frequency, sample)
    const detune = audioParamAt(parameters.detune, sample)
    const hertz = frequency > 0 ? frequency * 2 ** (detune / 1200) : 0
    this.divisor = Math.max(1, Math.round(audioParamAt(parameters.sampleRateDivisor, sample)))
    this.dither = audioParamAt(parameters.dither, sample) >= 0.5
    const bitDepth = Math.max(1, Math.round(audioParamAt(parameters.bitDepth, sample)))
    this.levelSteps = 2 ** bitDepth - 1
    this.position = 0
    this.silent = !(hertz > 0)
    if (this.silent) {
      this.cycleLength = 1
      return
    }
    const period = Math.min(Number.MAX_SAFE_INTEGER, Math.max(2, sampleRate / this.divisor / hertz))
    const length = this.align(period)
    this.cycleLength = length
    if (this.type === 'pulse') {
      this.split = this.align(length * audioParamAt(parameters.pulseWidth, sample))
    } else if (this.type === 'triangle') {
      const rising = length * audioParamAt(parameters.triangleBias, sample)
      this.split = this.align(Math.min(length - 1, Math.max(1, rising)))
    } else if (this.type === 'ring-triangle' || this.type === 'phase-triangle') {
      const ratio = Math.round(audioParamAt(parameters.modulationRatioIndex, sample))
      const [carrierCycles, modulatorCycles] = retroModulationRatios[ratio] ?? retroModulationRatios[0]
      this.carrierCycles = carrierCycles
      this.modulatorCycles = modulatorCycles
      this.triangleRise = audioParamAt(parameters.triangleBias, sample)
      this.phaseDepth = audioParamAt(parameters.phaseDepth, sample)
    } else if (this.type === 'noise') {
      this.noise = this.quantize(Math.random() * 2 - 1)
    }
  }
  internalSample(sample, parameters) {
    if (this.position === this.cycleLength) this.beginCycle(sample, parameters)
    const position = this.position++
    if (this.silent) return 0
    switch (this.type) {
      case 'pulse': return position < this.split ? 1 : -1
      case 'triangle': {
        const height = position < this.split
          ? position / this.split
          : (this.cycleLength - position) / (this.cycleLength - this.split)
        return this.quantize(2 * height - 1)
      }
      case 'ring-triangle':
      case 'phase-triangle': {
        // A single period covers both oscillators, including when dither changes its length.
        const phase = position / this.cycleLength
        const carrierPhase = phase * this.carrierCycles
        const modulator = retroTriangleAt(phase * this.modulatorCycles, 0.5)
        const value = this.type === 'ring-triangle'
          ? retroTriangleAt(carrierPhase, this.triangleRise) * modulator
          : retroTriangleAt(carrierPhase + this.phaseDepth * modulator, this.triangleRise)
        return this.quantize(value)
      }
      case 'noise': return this.noise
      case 'cycling-noise': {
        const bin = Math.floor(position * this.table.length / this.cycleLength)
        return this.quantize(this.table[bin])
      }
    }
  }
  valueAt(_time, sample, parameters) {
    if (this.frame === 0) {
      this.previous = this.current
      this.current = this.internalSample(sample, parameters)
    }
    if (this.divisor === 1) return this.current
    // Interpolate one internal sample behind so future modulation is never read early.
    const value = this.previous + (this.current - this.previous) * (this.frame / this.divisor)
    if (++this.frame === this.divisor) this.frame = 0
    return value
  }
}
registerProcessor('sw-patch-time', SwPatchTimeProcessor)
registerProcessor('sw-patch-phaser', SwPatchPhaserProcessor)
registerProcessor('sw-patch-soft-triangle', SwPatchSoftTriangleProcessor)
registerProcessor('sw-patch-soft-sawtooth', SwPatchSoftSawtoothProcessor)
registerProcessor('sw-patch-soft-square', SwPatchSoftSquareProcessor)
registerProcessor('sw-patch-soft-parabolic', SwPatchSoftParabolicProcessor)
registerProcessor('sw-patch-noise', SwPatchNoiseProcessor)
registerProcessor('sw-patch-driven-noise', SwPatchDrivenNoiseProcessor)
registerProcessor('sw-patch-retro-oscillator', SwPatchRetroOscillatorProcessor)
registerProcessor('sw-patch-random', SwPatchRandomProcessor)
`
