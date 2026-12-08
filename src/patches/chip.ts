import { CHIP_OSCILLATOR_TYPES, CHIP_PULSE_DUTIES, type ChipOscillatorType } from '../../sw-patch'

export { CHIP_OSCILLATOR_TYPES, CHIP_PULSE_DUTIES, type ChipOscillatorType }

export const CHIP_OSCILLATOR_LABELS: Record<ChipOscillatorType, string> = {
  pulse: 'Pulse',
  triangle: 'Stepped triangle',
  sawtooth: 'Stepped saw',
  'noise-93': 'Short noise (93)',
  'noise-127': 'Short noise (127)',
}

export interface ChipSettings {
  duty: number
  tuning: 'exact' | 'timer'
  clockRate: number
  envelopeRate: number
  volumeCurve: 'linear' | 'db'
  outputFilter: boolean
}

export const DEFAULT_CHIP_SETTINGS: Readonly<ChipSettings> = Object.freeze({
  duty: 0.25,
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
