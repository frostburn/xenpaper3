import { describe, expect, it } from 'vitest'
import {
  createDefaultProject,
  parseDawProject,
  serializeDawProject,
  type PitchedInstrumentLane,
} from '../daw/project'
import { DEFAULT_CHIP_SETTINGS } from '../patches/chip'

describe('saved Chip settings', () => {
  const projectWithChip = () => {
    const project = createDefaultProject()
    const lane = project.instrumentLanes[0]! as PitchedInstrumentLane
    lane.instrument = {
      type: 'patch',
      patchPreset: 'chip',
      oscillatorType: 'triangle',
      chip: { ...DEFAULT_CHIP_SETTINGS },
    }
    return { project, settings: lane.instrument.chip! }
  }

  it('accepts a custom envelope clock and defaults when settings are omitted', () => {
    const { project, settings } = projectWithChip()
    settings.envelopeRate = 127.5
    expect(parseDawProject(serializeDawProject(project))).toEqual(project)
    const lane = project.instrumentLanes[0]! as PitchedInstrumentLane
    if (lane.instrument.type !== 'patch') throw new Error('Expected patch')
    delete lane.instrument.chip
    expect(parseDawProject(serializeDawProject(project))).toEqual(project)
  })

  it.each([
    { duty: 0.3 },
    { triangleRise: 1.01 },
    { carrierIndex: 0 },
    { modulatorIndex: 128 },
    { modulatorIndex: 1.5 },
    { carrierIndex: '2' },
    { carrierIndex: undefined },
    { modulationDepth: '150%' },
    { noise93Seed: 0 },
    { noise127Seed: 128 },
    { cyclingNoiseSeed: 0.5 },
    { tuning: 'round' },
    { clockRate: 999 },
    { clockRate: 2_000_001 },
    { envelopeRate: 0 },
    { envelopeRate: 2001 },
    { volumeCurve: 'log' },
    { outputFilter: 1 },
    { clockRate: null },
    { envelopeRate: '240' },
  ])('rejects invalid Chip settings %j', (invalid) => {
    const { project, settings } = projectWithChip()
    Object.assign(settings, invalid)
    expect(() => parseDawProject(JSON.stringify(project))).toThrow('Invalid Xenpaper project file')
  })

  it('rejects Chip-only waveforms in ordinary patches', () => {
    const { project } = projectWithChip()
    const lane = project.instrumentLanes[0]! as PitchedInstrumentLane
    lane.instrument = { type: 'patch', patchPreset: 'default', oscillatorType: 'noise-127' }
    expect(() => parseDawProject(JSON.stringify(project))).toThrow('Invalid Xenpaper project file')
  })

  it('accepts sawtooth for ordinary patches and uses triangle rise for Chip', () => {
    const { project } = projectWithChip()
    const lane = project.instrumentLanes[0]! as PitchedInstrumentLane
    if (lane.instrument.type !== 'patch') throw new Error('Expected patch')
    lane.instrument.oscillatorType = 'sawtooth'
    expect(() => parseDawProject(JSON.stringify(project))).toThrow('Invalid Xenpaper project file')
    lane.instrument = { type: 'patch', patchPreset: 'default', oscillatorType: 'sawtooth' }
    expect(parseDawProject(serializeDawProject(project))).toEqual(project)
  })
})
