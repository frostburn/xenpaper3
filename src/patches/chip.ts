import {
  CHIP_NOISE_SEEDS,
  CHIP_OSCILLATOR_TYPES,
  CHIP_PULSE_DUTIES,
  DEFAULT_CHIP_PHASE_DEPTH,
  DEFAULT_CHIP_CARRIER_INDEX,
  DEFAULT_CHIP_MODULATOR_INDEX,
  isChipOperatorIndex,
  type ChipOscillatorType,
} from '../../sw-patch'

export { CHIP_OSCILLATOR_TYPES, CHIP_PULSE_DUTIES, type ChipOscillatorType }

export const CHIP_OSCILLATOR_LABELS: Record<ChipOscillatorType, string> = {
  pulse: 'Pulse',
  triangle: 'Stepped triangle',
  'phase-modulation': 'Phase modulation',
  'noise-93': 'Short noise (93/31)',
  'noise-127': 'Short noise (127)',
  'cycling-noise': 'Cycling noise',
}

export const CHIP_NOISE_SEED_SETTINGS = {
  'noise-93': 'noise93Seed',
  'noise-127': 'noise127Seed',
  'cycling-noise': 'cyclingNoiseSeed',
} as const

export const CHIP_SHAPE_PARAMETERS = ['duty', 'triangleRise', 'modulationDepth'] as const
export type ChipShapeParameter = (typeof CHIP_SHAPE_PARAMETERS)[number]

export function chipShapeParameter(type: string): ChipShapeParameter | undefined {
  switch (type) {
    case 'pulse':
      return 'duty'
    case 'triangle':
      return 'triangleRise'
    case 'phase-modulation':
      return 'modulationDepth'
  }
}

export function chipPatchConfig(settings: ChipSettings) {
  const { duty: _duty, triangleRise: _rise, modulationDepth: _depth, ...config } = settings
  return config
}

export interface ChipSettings {
  duty: number
  triangleRise?: number
  carrierIndex?: number
  modulatorIndex?: number
  modulationDepth?: number
  noise93Seed?: number
  noise127Seed?: number
  cyclingNoiseSeed?: number
  tuning: 'exact' | 'timer'
  clockRate: number
  envelopeRate: number
  volumeCurve: 'linear' | 'db'
  outputFilter: boolean
}

export const DEFAULT_CHIP_SETTINGS: Readonly<Required<ChipSettings>> = Object.freeze({
  duty: 0.25,
  triangleRise: 0.5,
  carrierIndex: DEFAULT_CHIP_CARRIER_INDEX,
  modulatorIndex: DEFAULT_CHIP_MODULATOR_INDEX,
  modulationDepth: DEFAULT_CHIP_PHASE_DEPTH,
  noise93Seed: CHIP_NOISE_SEEDS['noise-93'].defaultSeed,
  noise127Seed: CHIP_NOISE_SEEDS['noise-127'].defaultSeed,
  cyclingNoiseSeed: CHIP_NOISE_SEEDS['cycling-noise'].defaultSeed,
  tuning: 'exact',
  clockRate: 111860.8125,
  envelopeRate: 240,
  volumeCurve: 'linear',
  outputFilter: true,
})

export const isChipOscillatorType = (value: unknown): value is ChipOscillatorType =>
  typeof value === 'string' && CHIP_OSCILLATOR_TYPES.includes(value as ChipOscillatorType)

export const isChipSettings = (value: unknown): value is ChipSettings => {
  if (typeof value !== 'object' || value === null) return false
  const settings = value as Record<string, unknown>
  return (
    CHIP_PULSE_DUTIES.includes(settings.duty as (typeof CHIP_PULSE_DUTIES)[number]) &&
    (settings.triangleRise === undefined ||
      (typeof settings.triangleRise === 'number' &&
        settings.triangleRise >= 0 &&
        settings.triangleRise <= 1)) &&
    (settings.carrierIndex === undefined || isChipOperatorIndex(settings.carrierIndex)) &&
    (settings.modulatorIndex === undefined || isChipOperatorIndex(settings.modulatorIndex)) &&
    (settings.modulationDepth === undefined ||
      (typeof settings.modulationDepth === 'number' &&
        Number.isFinite(settings.modulationDepth))) &&
    (Object.keys(CHIP_NOISE_SEED_SETTINGS) as (keyof typeof CHIP_NOISE_SEED_SETTINGS)[]).every(
      (type) => {
        const seed = settings[CHIP_NOISE_SEED_SETTINGS[type]]
        const { min, max } = CHIP_NOISE_SEEDS[type]
        return (
          seed === undefined ||
          (typeof seed === 'number' && Number.isInteger(seed) && seed >= min && seed <= max)
        )
      },
    ) &&
    (settings.tuning === 'exact' || settings.tuning === 'timer') &&
    typeof settings.clockRate === 'number' &&
    Number.isFinite(settings.clockRate) &&
    settings.clockRate >= 1000 &&
    settings.clockRate <= 2_000_000 &&
    typeof settings.envelopeRate === 'number' &&
    Number.isFinite(settings.envelopeRate) &&
    settings.envelopeRate >= 1 &&
    settings.envelopeRate <= 2000 &&
    (settings.volumeCurve === 'linear' || settings.volumeCurve === 'db') &&
    typeof settings.outputFilter === 'boolean'
  )
}
