export const RETRO_OSCILLATOR_LABELS = {
  pulse: 'Pulse',
  triangle: 'Triangle',
  'ring-triangle': 'Ring-modulated triangle',
  'phase-triangle': 'Phase-modulated triangle',
  noise: 'Noise',
  'cycling-noise': 'Cycling noise',
} as const

export type RetroOscillatorType = keyof typeof RETRO_OSCILLATOR_LABELS

export const RETRO_OSCILLATOR_TYPES = Object.keys(RETRO_OSCILLATOR_LABELS) as RetroOscillatorType[]

export const isRetroOscillatorType = (value: unknown): value is RetroOscillatorType =>
  typeof value === 'string' && RETRO_OSCILLATOR_TYPES.includes(value as RetroOscillatorType)

export const isModulatedTriangle = (type: RetroOscillatorType) =>
  type === 'ring-triangle' || type === 'phase-triangle'

export const DEFAULT_RETRO_SETTINGS = Object.freeze({
  bitDepth: 6,
  sampleRateDivisor: 4,
  dither: 1,
  pulseWidth: 0.5,
  triangleBias: 0.5,
  modulationRatioIndex: 0,
  phaseDepth: 0.125,
})

export type RetroOscillatorSettings = Record<keyof typeof DEFAULT_RETRO_SETTINGS, number>
