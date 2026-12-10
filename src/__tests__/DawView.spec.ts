import { mount } from '@vue/test-utils'
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { Fraction } from 'xen-dev-utils'
import router from '../router'
import { demoProjects } from '../demo-projects'
import DawView from '../views/DawView.vue'
import PitchedLane from '../components/daw/PitchedLane.vue'
import DrumLane from '../components/daw/DrumLane.vue'
import ClipSourcePreview from '../components/daw/ClipSourcePreview.vue'
import XenpaperSourceHighlight from '../components/daw/XenpaperSourceHighlight.vue'
import XenpaperSourceEditor from '../components/daw/XenpaperSourceEditor.vue'
import { DEFAULT_CHIP_SETTINGS } from '../patches/chip'
import {
  OSCILLATOR_TYPES,
  beat,
  beatToNumber,
  createDefaultProject,
  createClip,
  createDrumLane,
  createInstrumentLane,
  pointerXToBeat,
  parseDawProject,
  serializeDawProject,
  snapBeat,
  type PitchedInstrumentLane,
} from '../daw/project'
import {
  parseProjectNotes,
  parseClipNotes,
  parseDrumClipNotes,
  notePlaybackWindow,
  easeGlissando,
  glissandoPitchAtBeat,
  glissandoPitchAtElapsedTime,
  glissandoCurveDuration,
  projectBeatToSeconds,
  projectSecondsToBeat,
  sourceClipLength,
} from '../daw/audio-engine'
import {
  clipSourceDiagnostics,
  compileSourceInitialization,
  drumSamplesForLane,
  sourceLineCarets,
} from '../daw/score'
import { createPlaybackPlan } from '../daw/playback-plan'

describe('DAW project model', () => {
  it('paginates clip source sideways and repeats it across the clip', () => {
    const firstPage = [`${'C'.repeat(48)}.`, 'D', 'E', 'F', 'G', 'A']
    const source = [...firstPage, 'B'].join('\n')
    const wrapper = mount(ClipSourcePreview, {
      props: { source, width: 1200, visibleWidth: 1200 },
    })
    const pages = wrapper.findAll('.source-page')

    expect(pages).toHaveLength(4)
    expect(pages[0]!.findAll('.source-line').map((line) => line.text())).toEqual(firstPage)
    expect(pages[1]!.text()).toBe('B')
    expect(pages.filter((page) => page.classes('cycle-end'))).toHaveLength(2)
    expect(pages[0]!.classes()).not.toContain('cycle-end')
    expect(pages[1]!.classes()).toContain('cycle-end')
    expect(pages[2]!.text()).toBe(pages[0]!.text())
    expect(pages[0]!.attributes('style')).toContain('width: 408px')
    expect(pages[1]!.attributes('style')).toContain('width: 256px')
    expect(pages[2]!.attributes('style')).toContain('left: 664px')
  })

  it('only renders source pages around the visible part of a very long clip', () => {
    const wrapper = mount(ClipSourcePreview, {
      props: { source: 'C', width: 1_000_000, visibleStart: 500_000, visibleWidth: 800 },
    })

    expect(wrapper.findAll('.source-page')).toHaveLength(4)
    expect(wrapper.get('.source-page').attributes('style')).toContain('left: 499968px')
  })

  it('measures the rendered monospace font when sizing source pages', async () => {
    const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 100,
    } as DOMRect)
    const wrapper = mount(ClipSourcePreview, {
      props: { source: 'C'.repeat(49), width: 1000, visibleWidth: 1000 },
    })
    await wrapper.vm.$nextTick()

    expect(wrapper.get('.source-page').attributes('style')).toContain('width: 506px')
    bounds.mockRestore()
  })

  it('paginates at the number of source rows that fit in the preview', async () => {
    const bounds = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains('character-probe')) return { width: 80 } as DOMRect
        if (this.classList.contains('row-probe')) return { height: 12 } as DOMRect
        if (this.classList.contains('clip-source-preview')) return { height: 50 } as DOMRect
        return {} as DOMRect
      })
    const wrapper = mount(ClipSourcePreview, {
      props: { source: 'C\nD\nE\nF\nG', width: 1000, visibleWidth: 1000 },
    })
    await wrapper.vm.$nextTick()

    const pages = wrapper.findAll('.source-page')
    expect(pages[0]!.findAll('.source-line').map((line) => line.text())).toEqual([
      'C',
      'D',
      'E',
      'F',
    ])
    expect(pages[1]!.text()).toBe('G')
    bounds.mockRestore()
  })

  it('debounces parsing work while a large source is being edited', async () => {
    vi.useFakeTimers()
    const source = 'C '.repeat(20)
    const wrapper = mount(XenpaperSourceEditor, {
      props: { source, sourceKey: 'first', editorLabel: 'Large source' },
    })
    const editor = wrapper.get('textarea')

    await editor.setValue(`${source}D`)
    await editor.setValue(`${source}D E`)

    expect(wrapper.emitted('update:source')).toBeUndefined()
    expect((editor.element as HTMLTextAreaElement).value).toBe(`${source}D E`)
    expect(wrapper.get('[data-highlight="unparsed"]').text()).toBe('D E')
    expect(wrapper.get('[data-highlight="pitch-latin"]').text()).toContain('C')
    await vi.advanceTimersByTimeAsync(200)
    expect(wrapper.emitted('update:source')).toEqual([[`${source}D E`, 'first']])

    await editor.setValue(`${source}F`)
    await wrapper.setProps({ source: 'new clip', sourceKey: 'second' })
    const updates = wrapper.emitted('update:source')!
    expect(updates[updates.length - 1]).toEqual([`${source}F`, 'first'])
    expect((editor.element as HTMLTextAreaElement).value).toBe('new clip')

    wrapper.unmount()
    vi.useRealTimers()
  })

  it('keeps stable highlighting aligned around a pending insertion', () => {
    const wrapper = mount(XenpaperSourceHighlight, {
      props: { source: 'C XX D', stableSource: 'C D' },
    })

    expect(wrapper.findAll('[data-highlight="pitch-latin"]').map((token) => token.text())).toEqual([
      'C',
      'D',
    ])
    expect(wrapper.get('[data-highlight="unparsed"]').text()).toBe('XX')
    expect(wrapper.get('code').text()).toBe('C XX D')
  })

  it('highlights an off-cycle barline using the clip project offset', () => {
    const source = 'C D |'
    const diagnostics = clipSourceDiagnostics(source, [], {}, beat(1), {
      numerator: 4,
      denominator: 4,
    })
    const wrapper = mount(XenpaperSourceHighlight, { props: { source, diagnostics } })

    expect(diagnostics).toContainEqual(expect.objectContaining({ code: 'XP_BARLINE_OFF_CYCLE' }))
    expect(wrapper.get('[data-highlight="warning"]').text()).toBe('|')
  })

  it('uses the global time signature for bar rests in DAW clips', () => {
    const source = '0;|1;|2;|'
    const signature = { numerator: 4, denominator: 4 }

    expect(
      parseClipNotes(source, Infinity, {}, beat(0), signature).map(({ beat }) => beat),
    ).toEqual([0, 4, 8])
    expect(clipSourceDiagnostics(source, [], {}, beat(0), signature)).toEqual([])
    expect(sourceClipLength(source, beat(4), [], {}, signature)).toEqual(beat(12))
  })

  it('uses global meter changes for clip bar rests and barline diagnostics', () => {
    const signature = { numerator: 4, denominator: 4 }
    const changes = [
      { id: 'four-four', beat: beat(0), ...signature },
      { id: 'five-four', beat: beat(4), numerator: 5, denominator: 4 },
      { id: 'three-four', beat: beat(14), numerator: 3, denominator: 4 },
    ]

    const crossingSource = 'C;|D;|'
    expect(
      parseClipNotes(crossingSource, Infinity, {}, beat(0), signature, changes).map(
        ({ beat }) => beat,
      ),
    ).toEqual([0, 4])
    expect(clipSourceDiagnostics(crossingSource, [], {}, beat(0), signature, changes)).toEqual([])
    expect(sourceClipLength(crossingSource, beat(4), [], {}, signature, beat(0), changes)).toEqual(
      beat(9),
    )

    const laterSource = 'C==|'
    expect(clipSourceDiagnostics(laterSource, [], {}, beat(14), signature, changes)).toEqual([])
    expect(sourceClipLength(laterSource, beat(4), [], {}, signature, beat(14), changes)).toEqual(
      beat(3),
    )
  })

  it('marks only the currently playing parts of a source token', () => {
    const wrapper = mount(XenpaperSourceHighlight, {
      props: { source: 'C4 D', playingRanges: [{ start: 0, end: 1 }] },
    })

    expect(wrapper.get('[data-playing="true"]').text()).toBe('C')
    expect(wrapper.get('[data-playing="true"]').classes()).toContain('source-playing')
    expect(wrapper.get('code').text()).toBe('C4 D')
  })

  it('retains source ranges on compiled clip notes for playback highlighting', () => {
    const notes = parseClipNotes('C D')

    expect(notes[0]!.sourceRanges).toContainEqual({ start: 0, end: 1 })
    expect(notes[1]!.sourceRanges).toContainEqual({ start: 2, end: 3 })
  })

  it('highlights each named value reference alongside its value without leaking other uses', () => {
    const source = 'let tone <- C\ntone tone'
    const notes = parseClipNotes(source)
    const valueRange = { start: source.indexOf('C'), end: source.indexOf('C') + 1 }
    const firstUse = source.indexOf('tone', source.indexOf('\n'))
    const secondUse = source.lastIndexOf('tone')

    expect(notes).toHaveLength(2)
    expect(notes[0]!.sourceRanges).toEqual([
      valueRange,
      { start: 4, end: 8 },
      { start: firstUse, end: firstUse + 4 },
    ])
    expect(notes[1]!.sourceRanges).toEqual([
      valueRange,
      { start: 4, end: 8 },
      { start: secondUse, end: secondUse + 4 },
    ])
    const wrapper = mount(XenpaperSourceHighlight, {
      props: { source, playingRanges: notes[0]!.sourceRanges },
    })
    expect(wrapper.findAll('[data-playing="true"]').map((token) => token.text())).toEqual([
      'tone',
      'C',
      'tone',
    ])
  })

  it.each([
    ['[C D]', 'scale[0]'],
    ['[[C D] [E F]]', 'scale[0][0]'],
    ['[C D]', 'arrayReduce((first, next) => first, scale)'],
  ])('retains named container references when extracting from %s with %s', (value, use) => {
    const source = `let scale <- ${value}\n${use}\n${use}`
    const notes = parseClipNotes(source)
    const firstUse = source.indexOf('scale', source.indexOf('\n'))
    const secondUse = source.lastIndexOf('scale')
    const valueRange = { start: source.indexOf('C'), end: source.indexOf('C') + 1 }

    expect(notes).toHaveLength(2)
    for (const [index, reference] of [firstUse, secondUse].entries()) {
      expect(notes[index]!.sourceRanges).toContainEqual(valueRange)
      expect(notes[index]!.sourceRanges).toContainEqual({ start: reference, end: reference + 5 })
      const otherReference = index === 0 ? secondUse : firstUse
      expect(notes[index]!.sourceRanges).not.toContainEqual({
        start: otherReference,
        end: otherReference + 5,
      })
    }
    const wrapper = mount(XenpaperSourceHighlight, {
      props: { source, playingRanges: notes[0]!.sourceRanges },
    })
    expect(wrapper.findAll('[data-playing="true"]').map((token) => token.text())).toContain('scale')
  })

  it('highlights clip-local names for inherited values', () => {
    const initialization = compileSourceInitialization('let tone <- C')
    const source = 'tone'
    const notes = parseClipNotes(source, Infinity, initialization)

    expect(notes).toHaveLength(1)
    expect(notes[0]!.sourceRanges).toEqual([{ start: 0, end: source.length }])
  })

  it('recursively highlights variable names, references, and only their playing values', async () => {
    const source = 'let sec <- 2\nlet con <- (1 sec 3)\ncon='
    const notes = parseClipNotes(source)
    expect(notes).toHaveLength(3)
    const range = (text: string, offset = 0) => {
      const start = source.indexOf(text, offset)
      expect(start).toBeGreaterThanOrEqual(0)
      return { start, end: start + text.length }
    }
    const declaration = range('con')
    const reference = range('con', declaration.end)
    const secDeclaration = range('sec')
    const secReference = range('sec', secDeclaration.end)
    const common = [declaration, reference]
    const expected = [
      [...common, range('1')],
      [...common, secDeclaration, secReference, range('2')],
      [...common, range('3')],
    ]
    const wrapper = mount(XenpaperSourceHighlight, {
      props: { source, playingRanges: [] },
    })
    for (const [index, note] of notes.entries()) {
      for (const value of expected[index]!) expect(note.sourceRanges).toContainEqual(value)
      const excluded = [range('1'), range('2'), range('3'), secDeclaration, secReference].filter(
        (value) => !expected[index]!.some((r) => r.start === value.start),
      )
      for (const value of excluded) expect(note.sourceRanges).not.toContainEqual(value)
      await wrapper.setProps({ playingRanges: note.sourceRanges })
      const activeText = wrapper.findAll('[data-playing="true"]').map((token) => token.text())
      expect(activeText.filter((text) => text === 'con')).toHaveLength(2)
      expect(activeText.filter((text) => text === 'sec')).toHaveLength(index === 1 ? 2 : 0)
      expect(activeText.filter((text) => /^[123]$/.test(text))).toEqual([
        String(index === 0 ? 1 : index === 1 ? 2 : 3),
      ])
    }
  })

  it('retains recursive origins through nested container aliases and indexing', () => {
    const source =
      'let note <- 2\nlet inner <- [1 note]\nlet outer <- [inner 3]\nlet alias <- outer\nalias[0]'
    const notes = parseClipNotes(source)
    expect(notes).toHaveLength(2)
    const texts = notes.map((note) =>
      note.sourceRanges.map(({ start, end }) => source.slice(start, end)),
    )
    for (const parts of texts) {
      expect(parts).toEqual(expect.arrayContaining(['inner', 'outer', 'alias']))
      expect(parts).not.toContain('3')
    }
    expect(texts[0]).not.toContain('note')
    expect(texts[1]).toEqual(expect.arrayContaining(['note', '2']))
  })

  it('places a playback caret at the first note beat on each source line', () => {
    const source = 'C D\nE F'

    expect(sourceLineCarets(source, parseClipNotes(source))).toEqual([
      { line: 0, beat: 0 },
      { line: 1, beat: 2 },
    ])
  })

  it('excludes inherited function bodies from clip-local playback ranges', () => {
    const initialization = compileSourceInitialization('fn phrase() { ret C D }')
    const source = 'phrase() # trailing text that must not be highlighted'
    const notes = parseClipNotes(source, Infinity, initialization)

    expect(notes).toHaveLength(2)
    const ranges = notes.flatMap(({ sourceRanges }) => sourceRanges)
    expect(ranges).not.toHaveLength(0)
    expect(ranges).not.toContainEqual(
      expect.objectContaining({ start: source.indexOf('trailing') }),
    )
    expect(
      notes.every(({ sourceRanges }) =>
        sourceRanges.every(({ start, end }) => source.slice(start, end) === 'phrase()'),
      ),
    ).toBe(true)
  })

  it('offers periodic and aperiodic oscillator timbres', () => {
    expect(OSCILLATOR_TYPES).toContain('rich')
    expect(OSCILLATOR_TYPES).toContain('piano')
    expect(OSCILLATOR_TYPES).toContain('steel')
  })

  it('resumes sustained notes at the playhead with their remaining duration', () => {
    expect(notePlaybackWindow(0, 4, 2)).toEqual({ startBeat: 2, endBeat: 4 })
    expect(notePlaybackWindow(3, 1, 2)).toEqual({ startBeat: 3, endBeat: 4 })
    expect(notePlaybackWindow(0, 2, 2)).toBeUndefined()
  })

  it('creates the production-ready project defaults', () => {
    const project = createDefaultProject()

    expect(project.globalTrack.tempoChanges).toEqual([{ id: 'tempo-1', beat: beat(0), bpm: 120 }])
    expect(project.globalTrack.source).toContain('Shared tuning')
    expect(project.globalTrack.timeSignatureChanges[0]).toMatchObject({
      id: 'time-signature-1',
      beat: beat(0),
      numerator: 4,
      denominator: 4,
    })
    expect(project.instrumentLanes[0]).toMatchObject({
      id: 'instrument-1',
      instrument: { type: 'patch', patchPreset: 'default', oscillatorType: 'sawtooth' },
      source: expect.stringContaining('@adsr(100ms'),
      clips: [],
    })
    expect(JSON.parse(JSON.stringify(project), Fraction.reviver)).toEqual(project)
  })

  it('parses serialized project fractions', () => {
    const serialized = JSON.stringify(createDefaultProject())
    const project = parseDawProject(serialized)

    expect(project.globalTrack.tempoChanges[0]!.beat).toBeInstanceOf(Fraction)
    expect(project.globalTrack.timeSignatureChanges[0]!.beat.valueOf()).toBe(0)
  })

  it('serializes projects as readable, round-trippable JSON files', () => {
    const project = createDefaultProject()
    project.title = 'Exported piece'

    const serialized = serializeDawProject(project)

    expect(serialized.endsWith('\n')).toBe(true)
    expect(serialized).toContain('\n  "format": "xenpaper3-daw"')
    expect(serialized).toContain('"patchPreset": "default"')
    expect(serialized).not.toContain('patchSource')
    expect(parseDawProject(serialized)).toEqual(project)

    project.globalTrack.tempoChanges[0]!.bpm = 0
    expect(() => serializeDawProject(project)).toThrow('Invalid Xenpaper project file')
  })

  it('serializes sampled drum metadata without runtime samples', () => {
    const project = createDefaultProject()
    const lane = createDrumLane(project)
    lane.drumkit = {
      type: 'samples',
      url: 'https://example.com/kits/acoustic/strudel.json',
      strudelJson: { _base: './audio/', bd: ['kick.wav'], sd: ['snare.wav'] },
    }
    ;(lane.drumkit as unknown as Record<string, unknown>).samples = ['decoded audio data']
    project.instrumentLanes = [lane]

    const serialized = serializeDawProject(project)
    const restored = parseDawProject(serialized).instrumentLanes[0]!

    expect(serialized).not.toContain('decoded audio data')
    expect(restored).toMatchObject({
      kind: 'drum',
      drumkit: {
        type: 'samples',
        url: 'https://example.com/kits/acoustic/strudel.json',
        strudelJson: { _base: './audio/', bd: ['kick.wav'], sd: ['snare.wav'] },
      },
    })
    expect(restored).not.toHaveProperty('oscillatorType')
  })

  it('round-trips sampled instrument metadata', () => {
    const project = createDefaultProject()
    const lane = project.instrumentLanes[0]!
    if (lane.kind !== 'instrument') throw new Error('Expected instrument lane')
    lane.instrument = {
      type: 'samples',
      url: 'https://example.com/piano.json',
      doughJson: { _base: './piano/', piano: { C4: 'C4.mp3' } },
      instrument: 'piano',
    }
    ;(lane.instrument as unknown as Record<string, unknown>).samples = ['decoded audio data']

    const serialized = serializeDawProject(project)
    const restored = parseDawProject(serialized).instrumentLanes[0]!

    expect(serialized).not.toContain('decoded audio data')
    expect(restored).toMatchObject({
      instrument: {
        type: 'samples',
        url: 'https://example.com/piano.json',
        doughJson: { _base: './piano/', piano: { C4: 'C4.mp3' } },
        instrument: 'piano',
      },
    })
  })

  it('rejects data that is not a Xenpaper project', () => {
    expect(() => parseDawProject('{"version": 2}')).toThrow('Invalid Xenpaper project file')

    const missingGlobalFields = createDefaultProject() as unknown as Record<string, unknown>
    missingGlobalFields.globalTrack = {}
    expect(() => parseDawProject(JSON.stringify(missingGlobalFields))).toThrow(
      'Invalid Xenpaper project file',
    )

    const invalidClip = createDefaultProject()
    invalidClip.instrumentLanes[0]!.clips.push({
      id: 'invalid',
      start: undefined as unknown as Fraction,
      length: beat(1),
      source: 'C',
    })
    expect(() => parseDawProject(JSON.stringify(invalidClip))).toThrow(
      'Invalid Xenpaper project file',
    )

    const ambiguousIds = createDefaultProject()
    ambiguousIds.instrumentLanes[0]!.id = 'instrument-1\u0000clip'
    expect(() => parseDawProject(JSON.stringify(ambiguousIds))).toThrow(
      'Invalid Xenpaper project file',
    )
  })

  it('rejects duplicate IDs that would make editor operations ambiguous', () => {
    const duplicateLane = createDefaultProject()
    duplicateLane.instrumentLanes.push({ ...duplicateLane.instrumentLanes[0]!, clips: [] })

    const duplicateClip = createDefaultProject()
    const clip = createClip(duplicateClip.instrumentLanes[0]!, beat(0))
    duplicateClip.instrumentLanes[0]!.clips.push(clip, { ...clip })

    const duplicateTempo = createDefaultProject()
    duplicateTempo.globalTrack.tempoChanges.push({
      ...duplicateTempo.globalTrack.tempoChanges[0]!,
      beat: beat(4),
    })

    const duplicateTimeSignature = createDefaultProject()
    duplicateTimeSignature.globalTrack.timeSignatureChanges.push({
      ...duplicateTimeSignature.globalTrack.timeSignatureChanges[0]!,
      beat: beat(4),
    })

    for (const project of [duplicateLane, duplicateClip, duplicateTempo, duplicateTimeSignature]) {
      expect(() => parseDawProject(JSON.stringify(project))).toThrow(
        'Invalid Xenpaper project file',
      )
    }
  })

  it('loads the Minuet example as a playable two-lane project', () => {
    const project = parseDawProject(readFileSync('src/demo-projects/minuet.xenpaper.json', 'utf8'))

    expect(project.globalTrack.timeSignatureChanges[0]).toMatchObject({
      numerator: 3,
      denominator: 4,
    })
    expect(
      project.instrumentLanes.map((lane) =>
        lane.kind === 'instrument' && lane.instrument.type === 'patch'
          ? lane.instrument.oscillatorType
          : undefined,
      ),
    ).toEqual(['semisine', 'triangle'])
    expect(project.instrumentLanes.every(({ clips }) => clips.length === 2)).toBe(true)
    expect(project.instrumentLanes.every(({ clips }) => clips[1]!.start.valueOf() === 96)).toBe(
      true,
    )
    expect(parseProjectNotes(project).length).toBeGreaterThan(0)
  })

  it('creates an instrument lane with a reusable unique number', () => {
    const project = createDefaultProject()
    project.instrumentLanes.push(createInstrumentLane(project))
    project.instrumentLanes.splice(0, 1)

    const lane = createInstrumentLane(project)
    expect(lane).toMatchObject({ id: 'instrument-1', name: 'Instrument 1', clips: [] })
    expect(lane.source).toContain('@adsr(100ms')
  })

  it('creates drum lanes with a basic 4/4 clip and named events', () => {
    const project = createDefaultProject()
    const lane = createDrumLane(project)
    const clip = createClip(lane, beat(0))
    const samples = drumSamplesForLane(lane)

    expect(lane).toMatchObject({
      id: 'drum-1',
      kind: 'drum',
      drumkit: { type: 'patch', patchPreset: 'drumkit' },
    })
    expect(lane.source).toBe('# Defaults inherited by every clip in this lane\n')
    expect(clip.source).toContain('[bd,hh hh] [hh hh] [sd,hh hh] [hh hh]')
    expect(
      parseDrumClipNotes(clip.source, samples).map(({ beat, sample }) => [beat, sample]),
    ).toEqual([
      [0, 'bd'],
      [0, 'hh'],
      [0.5, 'hh'],
      [1, 'hh'],
      [1.5, 'hh'],
      [2, 'sd'],
      [2, 'hh'],
      [2.5, 'hh'],
      [3, 'hh'],
      [3.5, 'hh'],
    ])
  })

  it('uses Strudel manifest bank names as drum lane samples', () => {
    const lane = createDrumLane(createDefaultProject())
    lane.drumkit = {
      type: 'samples',
      url: 'https://example.com/kit/strudel.json',
      strudelJson: { bd: ['bd/one.wav', 'bd/two.wav'], sd: ['sd/one.wav'] },
    }

    expect(drumSamplesForLane(lane)).toEqual(['bd', 'sd'])
    expect(parseDrumClipNotes('[bd sd]', drumSamplesForLane(lane))).toMatchObject([
      { sample: 'bd' },
      { sample: 'sd' },
    ])
  })

  it('converts scrolled, zoomed pointer coordinates and snaps exactly', () => {
    expect(pointerXToBeat(96, 32, 64)).toBe(2)
    expect(snapBeat(2.13, beat(1, 4))).toEqual(beat(9, 4))
    expect(beat(-1, 2).valueOf()).toBe(-0.5)
  })

  it('parses Xenpaper clip notes and offsets them onto the project timeline', () => {
    const project = createDefaultProject()
    project.instrumentLanes[0]!.clips.push({
      id: 'melody',
      start: beat(2),
      length: beat(4),
      source: 'C D E',
    })

    const notes = parseProjectNotes(project)
    expect(notes).toHaveLength(3)
    expect(notes.map(({ beat: start }) => start)).toEqual([2, 3, 4])
    expect(notes.every(({ duration }) => duration === 1)).toBe(true)
    expect(notes[0]!.cents).not.toBe(notes[1]!.cents)
  })

  it('parses clip-local notes for piano-roll rendering', () => {
    expect(parseClipNotes('C D E', 2)).toMatchObject([
      { beat: 0, duration: 1, cents: 0 },
      { beat: 1, duration: 1 },
    ])
  })

  it('converts scheduled pitches and glissandi to SW Patch A-based cents', () => {
    const project = createDefaultProject()
    project.instrumentLanes[0]!.clips.push({
      id: 'gliss',
      start: beat(0),
      length: beat(2),
      source: '@gliss C A',
    })
    const clipNotes = parseClipNotes('@gliss C A')
    const notes = parseProjectNotes(project)

    expect(notes[0]!.cents).toBe(clipNotes[0]!.cents - 900)
    expect(notes[0]!.glissando![0]!.from).toBe(clipNotes[0]!.glissando![0]!.from - 900)
    expect(notes[0]!.glissando![0]!.to).toBe(clipNotes[0]!.glissando![0]!.to - 900)
  })

  it('derives clip length from source and keeps zero-duration source visible for a bar', () => {
    expect(sourceClipLength('C D E')).toEqual(beat(3))
    expect(sourceClipLength('# only a comment')).toEqual(beat(4))
    expect(sourceClipLength('@tempo(120)')).toEqual(beat(4))
  })

  it('derives clip length using pitch context inherited from initialization sources', () => {
    const initialization = compileSourceInitialization('MOS{5L4s}')

    expect(sourceClipLength('J K L M N O P Q R j', beat(4), [], initialization)).toEqual(beat(10))
  })

  it('carries authored patch envelope parameters into scheduled notes', () => {
    const project = createDefaultProject()
    project.instrumentLanes[0]!.clips.push({
      id: 'envelope',
      start: beat(0),
      length: beat(4),
      source: '@patch(attack: 20ms, decay: 150ms, sustain: 55%, release: 400ms) C',
    })

    expect(parseProjectNotes(project)[0]!.envelope).toMatchObject({
      attack: expect.closeTo(0.02),
      decay: expect.closeTo(0.15),
      sustain: expect.closeTo(0.55),
      release: expect.closeTo(0.4),
    })
  })

  it('supports concise ADSR envelopes and partial patch updates across aliases', () => {
    const notes = parseClipNotes('@adsr(100ms, 200ms, 70%, 300ms) C @patch(sustain: 45%) D')

    expect(notes[0]!.envelope).toMatchObject({
      attack: expect.closeTo(0.1),
      decay: expect.closeTo(0.2),
      sustain: expect.closeTo(0.7),
      release: expect.closeTo(0.3),
    })
    expect(notes[1]!.envelope).toMatchObject({
      attack: expect.closeTo(0.1),
      decay: expect.closeTo(0.2),
      sustain: expect.closeTo(0.45),
      release: expect.closeTo(0.3),
    })
  })

  it('keeps ADSR changes lexical and supports initialization and drum sources', () => {
    const scoped = parseClipNotes('C (@adsr(10ms, 20ms, 30%, 40ms) D) E')
    expect(scoped.find(({ beat: start }) => start === 0)!.envelope.attack).toBe(0.1)
    expect(scoped.find(({ envelope }) => envelope.attack === 0.01)).toBeDefined()
    expect(scoped.find(({ beat: start }) => start === 2)!.envelope.attack).toBe(0.1)

    const initialization = compileSourceInitialization('@adsr(20ms, 30ms, 40%, 50ms)')
    expect(parseClipNotes('C', Infinity, initialization)[0]!.envelope.sustain).toBe(0.4)
    expect(parseDrumClipNotes('@adsr(20ms, 30ms, 40%, 50ms) bd', ['bd'])[0]!.envelope).toEqual({
      attack: 0.02,
      decay: 0.03,
      sustain: 0.4,
      release: 0.05,
    })
  })

  it('reports clear ADSR shape, scalar, and dimension diagnostics', () => {
    expect(() => parseClipNotes('@adsr(100ms, 200ms, 70%) C')).toThrow(
      'exactly four positional arguments',
    )
    expect(() =>
      parseClipNotes('@adsr(attack: 100ms, decay: 200ms, sustain: 70%, release: 300ms) C'),
    ).toThrow('positional arguments only')
    expect(() => parseClipNotes('@adsr(C, 200ms, 70%, 300ms) D')).toThrow('must be scalar')
    expect(() => parseClipNotes('@adsr(100, 200ms, 70%, 300ms) C')).toThrow('must be a time value')
    expect(() => parseClipNotes('@patch(sustain: 100ms) C')).toThrow('must be dimensionless')
  })

  it('uses lane ADSR defaults and keeps clip patch directives as overrides', () => {
    const project = createDefaultProject()
    const lane = project.instrumentLanes[0]! as PitchedInstrumentLane
    lane.source = '@patch(attack: 30ms, decay: 400ms, sustain: 25%, release: 800ms)'
    lane.clips.push({
      id: 'defaults',
      start: beat(0),
      length: beat(2),
      source: 'C @patch(sustain: 90%) D',
    })

    const notes = parseProjectNotes(project)
    expect(notes[0]!.envelope).toEqual({ attack: 0.03, decay: 0.4, sustain: 0.25, release: 0.8 })
    expect(notes[1]!.envelope).toEqual({ attack: 0.03, decay: 0.4, sustain: 0.9, release: 0.8 })
  })

  it('rejects pitch-bearing initialization sources', () => {
    const project = createDefaultProject()
    project.instrumentLanes[0]!.clips.push({
      id: 'clip',
      start: beat(0),
      length: beat(1),
      source: 'D',
    })
    project.globalTrack.source = 'C'
    expect(() => parseProjectNotes(project)).toThrow(
      'Initialization sources cannot contain pitch-bearing expressions.',
    )
  })

  it('applies timed tuning and ADSR changes authored in lane sources', () => {
    const project = createDefaultProject()
    const lane = project.instrumentLanes[0]! as PitchedInstrumentLane
    lane.source =
      '|: {19edo} @adsr(10ms, 20ms, 30%, 40ms); {12edo} @adsr(50ms, 60ms, 70%, 80ms); :|'
    lane.clips.push({
      id: 'lane-time',
      start: beat(0),
      length: beat(9),
      source: '@2 D D D D D D D D D D D D D D D D D D',
    })

    const notes = parseProjectNotes(project)
    expect(notes[0]!.envelope.attack).toBeCloseTo(0.01)
    expect(notes[8]!.envelope.attack).toBeCloseTo(0.05)
    expect(notes[16]!.envelope.attack).toBeCloseTo(0.01)
    expect(notes[0]!.cents).not.toBeCloseTo(notes[8]!.cents)
    expect(notes[16]!.cents).toBeCloseTo(notes[0]!.cents)
  })

  it('overlays timed lane changes on timed global changes', () => {
    const project = createDefaultProject()
    const lane = project.instrumentLanes[0]! as PitchedInstrumentLane
    project.globalTrack.source = '|: {19edo} @groove([0= 0]); {12edo} @groove([0= 0]); :|'
    lane.source = '|: @adsr(10ms, 20ms, 30%, 40ms); @adsr(50ms, 60ms, 70%, 80ms); :|'
    lane.clips.push({
      id: 'layered-lane-time',
      start: beat(0),
      length: beat(9),
      source: '@2 D D D D D D D D D D D D D D D D D D',
    })

    const notes = parseProjectNotes(project)
    expect(notes[1]!.beat).toBeGreaterThan(0.5)
    expect(notes[0]!.envelope.attack).toBeCloseTo(0.01)
    expect(notes[8]!.envelope.attack).toBeCloseTo(0.05)
    expect(notes[16]!.envelope.attack).toBeCloseTo(0.01)
    expect(notes[0]!.cents).not.toBeCloseTo(notes[8]!.cents)
    expect(notes[16]!.cents).toBeCloseTo(notes[0]!.cents)
  })

  it('keeps tempo directives global-only in timed lane sources', () => {
    const project = createDefaultProject()
    project.instrumentLanes[0]!.source = '@tempo(90bpm);'
    expect(() => parseProjectNotes(project)).toThrow('@tempo is only allowed in a global source.')
  })

  it('initializes every lane clip from the global and instrument sources', () => {
    const project = createDefaultProject()
    const lane = project.instrumentLanes[0]! as PitchedInstrumentLane
    project.globalTrack.source = '{19edo}'
    lane.source = '@patch(sustain: 25%)'
    lane.clips.push({ id: 'initialized', start: beat(0), length: beat(2), source: 'C D' })

    const notes = parseProjectNotes(project)
    expect(notes[0]!.envelope.sustain).toBe(0.25)
    expect(notes[1]!.cents).not.toBe(parseClipNotes('{12edo} D')[0]!.cents - 900)
  })

  it('propagates global and lane subdivision and articulation visitor context', () => {
    const global = compileSourceInitialization('@2 @.')
    const globalNotes = parseClipNotes('C D', Infinity, compileSourceInitialization('', global))
    expect(globalNotes.map(({ beat }) => beat)).toEqual([0, 0.5])
    expect(globalNotes.map(({ duration }) => duration)).toEqual([0.25, 0.25])

    const lane = compileSourceInitialization('@4 @.')
    const laneNotes = parseClipNotes('C D', Infinity, lane)
    expect(laneNotes.map(({ beat }) => beat)).toEqual([0, 0.25])
    expect(laneNotes.map(({ duration }) => duration)).toEqual([0.125, 0.125])

    const nested = compileSourceInitialization('@4', compileSourceInitialization('@2'))
    expect(parseClipNotes('C D', Infinity, nested).map(({ beat }) => beat)).toEqual([0, 0.125])
  })

  it('propagates initialization context through declarations and repeats', () => {
    const declared = compileSourceInitialization(
      'let subdivision <- 4/1 $ @subdivision(subdivision)',
    )
    expect(parseClipNotes('C D', Infinity, declared).map(({ beat }) => beat)).toEqual([0, 0.25])

    const repeated = compileSourceInitialization('|: @ff @. :|')
    const inherited = parseClipNotes('C', Infinity, repeated)[0]!
    const explicit = parseClipNotes('@ff @. C')[0]!
    expect(inherited.velocity).toBe(explicit.velocity)
    expect(inherited.duration).toBe(explicit.duration)
  })

  it('propagates global function declarations into lane and clip sources', () => {
    const project = createDefaultProject()
    const lane = project.instrumentLanes[0]! as PitchedInstrumentLane
    project.globalTrack.source = 'fn LICC() { ret @2 D E F G E= C D== }'
    lane.source = 'fn phrase() { ret LICC() }'
    lane.clips.push({ id: 'function-call', start: beat(0), length: beat(8), source: 'phrase()' })

    const notes = parseProjectNotes(project)
    expect(notes).toHaveLength(7)
    expect(notes.map(({ beat }) => beat)).toEqual([0, 0.5, 1, 1.5, 2, 3, 3.5])
  })

  it('propagates a global groove through lane initialization into every clip', () => {
    const project = createDefaultProject()
    const instrument = project.instrumentLanes[0]!
    const drum = createDrumLane(project)
    project.instrumentLanes.push(drum)
    project.globalTrack.source = '@groove([0= 0])'
    instrument.clips.push({ id: 'melody', start: beat(0), length: beat(2), source: '[C D]' })
    drum.clips.push({ id: 'rhythm', start: beat(0), length: beat(2), source: '[bd sd]' })

    const notes = parseProjectNotes(project)
    expect(notes.filter(({ sample }) => !sample).map(({ beat }) => beat)).toEqual([0, 2 / 3])
    expect(notes.filter(({ sample }) => sample).map(({ beat }) => beat)).toEqual([0, 2 / 3])
  })

  it('repeats duration-bearing global groove changes over absolute project time', () => {
    const project = createDefaultProject()
    const instrument = project.instrumentLanes[0]!
    project.globalTrack.source = '|: @groove([0==0=]);@groove([0=0==]); :|'
    instrument.clips.push({
      id: 'alternating-swing',
      start: beat(0),
      length: beat(10),
      source: '@2 C C C C C C C C C C C C C C C C C C',
    })

    const beats = parseProjectNotes(project).map(({ beat: noteBeat }) => noteBeat)
    expect(beats[1]).toBeGreaterThan(0.5)
    expect(beats[9]).toBeLessThan(4.5)
    expect(beats[17]! - 8).toBeCloseTo(beats[1]!)
  })

  it('selects global tuning changes from each clip position and repeats them', () => {
    const project = createDefaultProject()
    const instrument = project.instrumentLanes[0]!
    project.globalTrack.source = '|: {19edo};{12edo}; :|'
    instrument.clips.push(
      { id: 'nineteen-a', start: beat(0), length: beat(1), source: 'D' },
      { id: 'twelve', start: beat(4), length: beat(1), source: 'D' },
      { id: 'nineteen-b', start: beat(8), length: beat(1), source: 'D' },
    )

    const notes = parseProjectNotes(project)
    expect(notes[0]!.cents).not.toBeCloseTo(notes[1]!.cents)
    expect(notes[2]!.cents).toBeCloseTo(notes[0]!.cents)
  })

  it('applies cascading global tuning changes within a clip', () => {
    const project = createDefaultProject()
    const instrument = project.instrumentLanes[0]!
    project.globalTrack.source = '|: {5edo};{12edo}; :|'
    instrument.clips.push({
      id: 'cascading-tuning',
      start: beat(0),
      length: beat(9),
      source: '@2 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1',
    })

    const notes = parseProjectNotes(project)
    expect(notes[0]!.cents).not.toBeCloseTo(notes[8]!.cents)
    expect(notes[16]!.cents).toBeCloseTo(notes[0]!.cents)
  })

  it('preserves lane rhythm and relative context around timed tuning changes', () => {
    const project = parseDawProject(demoProjects.minuet!)
    const baseline = parseProjectNotes(project)
    project.globalTrack.source += ';{12edo}'

    const changed = parseProjectNotes(project)
    expect(changed.map(({ beat, duration }) => [beat, duration])).toEqual(
      baseline.map(({ beat, duration }) => [beat, duration]),
    )
    expect(changed.filter(({ beat: noteBeat }) => noteBeat < 3).map(({ cents }) => cents)).toEqual(
      baseline.filter(({ beat: noteBeat }) => noteBeat < 3).map(({ cents }) => cents),
    )
  })

  it('restores a global groove after its isolated timeline scope', () => {
    const project = createDefaultProject()
    const instrument = project.instrumentLanes[0]!
    project.globalTrack.source = '(@groove([0= 0]) ;);'
    instrument.clips.push({
      id: 'scoped-swing',
      start: beat(0),
      length: beat(6),
      source: '@2 C C C C C C C C C C',
    })

    const beats = parseProjectNotes(project).map(({ beat: noteBeat }) => noteBeat)
    expect(beats[1]).toBeGreaterThan(0.5)
    expect(beats[9]).toBe(4.5)
  })

  it('compiles glissando segments and implements all supported easing curves', () => {
    const note = parseClipNotes('@gliss(ease-in) C @gliss(ease-out) D E')[0]!
    expect(note.glissando).toMatchObject([
      { start: 0, duration: 1, easing: 'ease-in' },
      { start: 1, duration: 1, easing: 'ease-out' },
    ])
    expect(note.glissando![0]!.from).toBe(note.cents)
    expect(note.glissando![0]!.to).not.toBe(note.cents)
    expect(easeGlissando('linear', 0.5)).toBe(0.5)
    expect(easeGlissando('ease-in', 0.5)).toBe(0.25)
    expect(easeGlissando('ease-out', 0.5)).toBe(0.75)
    expect(easeGlissando('ease-in-out', 0.5)).toBe(0.5)
    expect(easeGlissando('ease', 0.5)).toBeCloseTo(0.59375)
  })

  it('holds a completed glide target when playback resumes later in the note', () => {
    const note = parseClipNotes('@gliss C G')[0]!

    expect(note.duration).toBe(2)
    expect(glissandoPitchAtBeat(note, 1.5)).toBe(note.glissando![0]!.to)
  })

  it('samples glissando pitch in project beats across tempo changes', () => {
    const project = createDefaultProject()
    project.globalTrack.tempoChanges[0]!.bpm = 60
    project.globalTrack.tempoChanges.push({ id: 'faster', beat: beat(1), bpm: 120 })
    const note = parseClipNotes('@gliss C= G?')[0]!
    const segment = note.glissando![0]!
    const durationSeconds = projectBeatToSeconds(project, 2)

    // Half of the 1.5-second glide is only beat 0.75, not beat 1, because its
    // second beat is twice as fast as its first.
    expect(projectSecondsToBeat(project, durationSeconds / 2)).toBe(0.75)
    expect(glissandoPitchAtElapsedTime(note, project, 0, durationSeconds, 0.5)).toBeCloseTo(
      segment.from + (segment.to - segment.from) * 0.375,
    )
  })

  it('keeps adjacent 250 BPM glissando curves clear of their shared boundary', () => {
    const segmentStart = 14.024
    const segmentDuration = (3 * 60) / 250
    const sharedBoundary = 14.744

    // Chromium treats a curve ending exactly at another event's timestamp as an
    // overlap, even though both times display as the same shared boundary.
    expect(segmentStart + segmentDuration).toBe(sharedBoundary)
    expect(segmentStart + glissandoCurveDuration(segmentDuration)).toBeLessThan(sharedBoundary)
  })

  it('integrates every tempo segment and converts audio time back to beats', () => {
    const project = createDefaultProject()
    project.globalTrack.tempoChanges.push({ id: 'slow', beat: beat(4), bpm: 60 })
    project.globalTrack.tempoChanges.push({ id: 'fast', beat: beat(6), bpm: 240 })

    expect(projectBeatToSeconds(project, 4)).toBe(2)
    expect(projectBeatToSeconds(project, 6)).toBe(4)
    expect(projectBeatToSeconds(project, 8)).toBe(4.5)
    expect(projectSecondsToBeat(project, 4.5)).toBe(8)
  })
})

describe('DAW routing', () => {
  it('provides the DAW without replacing either development route', () => {
    const paths = router.getRoutes().map(({ path }) => path)
    expect(paths).toContain('/daw')
    expect(paths).toContain('/patch-testing')
    expect(paths).toContain('/xenpaper-lang-testing')
  })
})

describe('DawView', () => {
  it.each(Object.entries(demoProjects))(
    'compiles the bundled %s demo for playback',
    (_id, serializedProject) => {
      const plan = createPlaybackPlan(parseDawProject(serializedProject))
      expect(plan.lanes.length).toBeGreaterThan(0)
    },
  )

  it('loads a built-in demo without fetching it', async () => {
    const fetcher = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetcher)
    window.history.replaceState({}, '', '/daw?demo=minuet')

    const wrapper = mount(DawView)

    await vi.waitFor(() =>
      expect((wrapper.get('[aria-label="Project title"]').element as HTMLInputElement).value).toBe(
        parseDawProject(demoProjects.minuet!).title,
      ),
    )
    expect(fetcher).not.toHaveBeenCalled()
    wrapper.unmount()
    window.history.replaceState({}, '', '/')
    vi.unstubAllGlobals()
  })

  it('reports an unknown built-in demo ID without fetching it', async () => {
    const fetcher = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetcher)
    window.history.replaceState({}, '', '/daw?demo=missing')

    const wrapper = mount(DawView)

    await vi.waitFor(() => expect(wrapper.get('[role="alert"]').text()).toContain('missing'))
    expect(fetcher).not.toHaveBeenCalled()
    wrapper.unmount()
    window.history.replaceState({}, '', '/')
    vi.unstubAllGlobals()
  })

  it('fetches external project URLs supplied with the project parameter', async () => {
    const externalProject = createDefaultProject()
    externalProject.title = 'External project'
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue({
      ok: true,
      text: async () => serializeDawProject(externalProject),
    } as Response)
    vi.stubGlobal('fetch', fetcher)
    window.history.replaceState({}, '', '/daw?project=https%3A%2F%2Fexample.com%2Fpiece.json')

    const wrapper = mount(DawView)

    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    expect(String(fetcher.mock.calls[0]![0])).toBe('https://example.com/piece.json')
    await vi.waitFor(() =>
      expect((wrapper.get('[aria-label="Project title"]').element as HTMLInputElement).value).toBe(
        'External project',
      ),
    )
    wrapper.unmount()
    window.history.replaceState({}, '', '/')
    vi.unstubAllGlobals()
  })

  it('exports the current titled project as a .xenpaper.json download', async () => {
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:project')
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const wrapper = mount(DawView)

    await wrapper.get('[aria-label="Project title"]').setValue('My First / Piece')
    await wrapper.get('button.project-file-button').trigger('click')

    expect(createObjectURL).toHaveBeenCalledWith(expect.any(Blob))
    expect(click).toHaveBeenCalledOnce()
    expect(click.mock.instances[0]).toMatchObject({
      href: 'blob:project',
      download: 'My-First-Piece.xenpaper.json',
    })
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:project')

    createObjectURL.mockClear()
    click.mockClear()
    await wrapper
      .get('[aria-label="Edit global tempo, time signature, and source"]')
      .trigger('click')
    await wrapper.get('[aria-label="Tempo in BPM"]').setValue('')
    await wrapper.get('button.project-file-button').trigger('click')

    expect(wrapper.get('[role="alert"]').text()).toContain('Invalid Xenpaper project file')
    expect(createObjectURL).not.toHaveBeenCalled()
    expect(click).not.toHaveBeenCalled()
  })

  it('imports a local project file and reports invalid files without replacing it', async () => {
    const wrapper = mount(DawView)
    const imported = createDefaultProject()
    imported.title = 'Imported piece'
    imported.instrumentLanes.push(createInstrumentLane(imported))
    const input = wrapper.get<HTMLInputElement>('[aria-label="Import Xenpaper project"]')
    const validFile = new File([serializeDawProject(imported)], 'piece.xenpaper.json', {
      type: 'application/json',
    })
    Object.defineProperty(validFile, 'text', {
      value: () => Promise.resolve(serializeDawProject(imported)),
    })
    Object.defineProperty(input.element, 'files', { configurable: true, value: [validFile] })

    await input.trigger('change')
    await vi.waitFor(() => expect(wrapper.findAll('.instrument-header')).toHaveLength(2))
    expect((wrapper.get('[aria-label="Project title"]').element as HTMLInputElement).value).toBe(
      'Imported piece',
    )

    const invalidFile = new File(['{}'], 'invalid.xenpaper.json', { type: 'application/json' })
    Object.defineProperty(invalidFile, 'text', { value: () => Promise.resolve('{}') })
    Object.defineProperty(input.element, 'files', { configurable: true, value: [invalidFile] })
    await input.trigger('change')
    await vi.waitFor(() => expect(wrapper.get('[role="alert"]').text()).toContain('Invalid'))
    expect(wrapper.findAll('.instrument-header')).toHaveLength(2)
  })

  it('edits a new lane clip without changing a deserialized clip with the same id', async () => {
    const wrapper = mount(DawView)
    const imported = parseDawProject(readFileSync('src/demo-projects/minuet.xenpaper.json', 'utf8'))
    const originalSource = imported.instrumentLanes[0]!.clips[0]!.source
    const input = wrapper.get<HTMLInputElement>('[aria-label="Import Xenpaper project"]')
    const file = new File([serializeDawProject(imported)], 'minuet.xenpaper.json', {
      type: 'application/json',
    })
    Object.defineProperty(file, 'text', {
      value: () => Promise.resolve(serializeDawProject(imported)),
    })
    Object.defineProperty(input.element, 'files', { configurable: true, value: [file] })

    await input.trigger('change')
    await vi.waitFor(() => expect(wrapper.findAll('.instrument-header')).toHaveLength(2))
    await wrapper.get('button.add-lane').trigger('click')
    await wrapper.findAllComponents(PitchedLane)[2]!.trigger('dblclick', { clientX: 64 })
    await wrapper.get('[aria-label="Xenpaper clip source"]').setValue('C D E')
    await wrapper.get('[aria-label="Xenpaper clip source"]').trigger('blur')
    await wrapper.get('[aria-label="Clip display"]').setValue('source')

    expect(wrapper.findAll('button.clip')[0]!.text()).toContain(originalSource.trim())
    expect(wrapper.findAllComponents(PitchedLane)[2]!.get('button.clip').text()).toContain('C D E')
  })

  it('adds and deletes instrument lanes while keeping their clips independent', async () => {
    const wrapper = mount(DawView)

    await wrapper.get('button.add-lane').trigger('click')
    expect(wrapper.findAll('.instrument-header')).toHaveLength(2)
    expect(
      wrapper
        .findAll('[aria-label="Instrument lane name"]')
        .map((name) => (name.element as HTMLInputElement).value),
    ).toEqual(['Instrument 1', 'Instrument 2'])

    const lanes = wrapper.findAllComponents(PitchedLane)
    await lanes[1]!.trigger('dblclick', { clientX: 64 })
    expect(lanes[0]!.find('button.clip').exists()).toBe(false)
    expect(lanes[1]!.find('button.clip').exists()).toBe(true)

    await wrapper.get('[aria-label="Edit sound and source for Instrument 2"]').trigger('click')
    await wrapper.get('button[aria-label="Delete Instrument 2"]').trigger('click')
    expect(wrapper.findAll('.instrument-header')).toHaveLength(1)
    expect(wrapper.find('textarea[aria-label="Xenpaper clip source"]').exists()).toBe(false)

    await wrapper.get('[aria-label="Edit sound and source for Instrument 1"]').trigger('click')
    await wrapper.get('button[aria-label="Delete Instrument 1"]').trigger('click')
    expect(wrapper.findAll('.instrument-header')).toHaveLength(0)
    await wrapper.get('button.add-lane').trigger('click')
    expect(
      (wrapper.get('[aria-label="Instrument lane name"]').element as HTMLInputElement).value,
    ).toBe('Instrument 1')
  })

  it('double-clicks the empty lane to create, select, and edit a snapped clip', async () => {
    const wrapper = mount(DawView, { attachTo: document.body })
    const lane = wrapper.getComponent(PitchedLane)
    vi.spyOn(lane.element, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 800,
      bottom: 144,
      width: 800,
      height: 144,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })

    await lane.trigger('dblclick', { clientX: 70 })

    const clip = wrapper.get('button.clip')
    expect(clip.classes()).toContain('selected')
    expect(clip.attributes('style')).toContain('left: 64px')
    const source = wrapper.get<HTMLTextAreaElement>('textarea[aria-label="Xenpaper clip source"]')
    expect(source.element.value).toContain('[0,4,7]')
    expect(source.element.value).not.toContain('@patch')
    expect(document.activeElement).toBe(source.element)
    expect(wrapper.get('.source-editor [data-highlight="punctuation"]').text()).toContain('[')
    expect(wrapper.get('.source-editor [data-highlight="pitch"]').text()).toContain('0')
    wrapper.unmount()
  })

  it('syntax-highlights every DAW source editor and tolerates incomplete input', async () => {
    const wrapper = mount(DawView)

    await wrapper
      .get('[aria-label="Edit global tempo, time signature, and source"]')
      .trigger('click')
    expect(wrapper.get('.global-settings [data-highlight="comment"]').text()).toContain(
      'Shared tuning',
    )
    await wrapper.get('[aria-label="Edit sound and source for Instrument 1"]').trigger('click')
    expect(wrapper.get('.lane-settings [data-highlight="directive"]').text()).toContain('@adsr')

    await wrapper.getComponent(PitchedLane).trigger('dblclick', { clientX: 64 })
    await wrapper.get('textarea[aria-label="Xenpaper clip source"]').setValue('C (')

    expect(wrapper.get('.source-editor [data-highlight="unparsed"]').text()).toBe('C (')

    const textarea = wrapper.get<HTMLTextAreaElement>('textarea[aria-label="Xenpaper clip source"]')
    textarea.element.scrollLeft = 24
    textarea.element.scrollTop = 12
    await textarea.trigger('scroll')
    expect(wrapper.get('.source-editor code').attributes('style')).toContain(
      'translate(-24px, -12px)',
    )

    await wrapper.get('[aria-label="DAW view"] button:nth-child(2)').trigger('click')
    await wrapper.get('.effect-bank header button').trigger('click')
    expect(wrapper.get('.effect-source [data-highlight="comment"]').text()).toContain(
      'Ping-pong delay configuration',
    )
    expect(wrapper.get('.effect-source [data-highlight="directive"]').text()).toContain('@delay')
  })

  it('uses a single click for playhead placement and an existing clip click for selection', async () => {
    const wrapper = mount(DawView)
    const lane = wrapper.getComponent(PitchedLane)
    await lane.trigger('click', { clientX: 128 })
    expect(wrapper.get('output').text()).toBe('Beat 2.00')

    await lane.trigger('dblclick', { clientX: 64 })
    await wrapper.get('button.clip').trigger('click')
    expect(wrapper.get('button.clip').classes()).toContain('selected')
    expect(beatToNumber(beat(1, 4))).toBe(0.25)
  })

  it('does not create overlapping clips when an existing clip is double-clicked', async () => {
    const wrapper = mount(DawView)
    const lane = wrapper.getComponent(PitchedLane)
    await lane.trigger('dblclick', { clientX: 64 })
    await wrapper.get('button.clip').trigger('dblclick', { clientX: 64 })

    expect(wrapper.findAll('button.clip')).toHaveLength(1)
  })

  it('deletes the selected clip with Delete while the instrument lane has focus', async () => {
    const wrapper = mount(DawView, { attachTo: document.body })
    const lane = wrapper.getComponent(PitchedLane)
    await lane.trigger('dblclick', { clientX: 64 })
    const laneElement = lane.element as HTMLElement
    laneElement.focus()

    expect(document.activeElement).toBe(laneElement)
    await lane.trigger('keydown', { key: 'Delete' })

    expect(wrapper.find('button.clip').exists()).toBe(false)
    expect(wrapper.find('textarea[aria-label="Xenpaper clip source"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('Select or create a clip')
    wrapper.unmount()
  })

  it('focuses a clicked clip and deletes it with Delete', async () => {
    const wrapper = mount(DawView, { attachTo: document.body })
    const lane = wrapper.getComponent(PitchedLane)
    await lane.trigger('dblclick', { clientX: 64 })
    const clip = wrapper.get('button.clip')
    const focus = vi.spyOn(clip.element as HTMLElement, 'focus')

    clip.element.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 64 }))
    expect(focus).toHaveBeenCalledWith({ preventScroll: true })
    expect(document.activeElement).toBe(clip.element)
    await clip.trigger('keydown', { key: 'Delete' })

    expect(wrapper.find('button.clip').exists()).toBe(false)
    wrapper.unmount()
  })

  it('deletes the selected clip from the Clip source header', async () => {
    const wrapper = mount(DawView)
    const lane = wrapper.getComponent(PitchedLane)
    await lane.trigger('dblclick', { clientX: 64 })

    await wrapper.get('button[aria-label="Delete clip"]').trigger('click')

    expect(wrapper.find('button.clip').exists()).toBe(false)
    expect(wrapper.find('button[aria-label="Delete clip"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('Select or create a clip')
  })

  it('keeps the visual grid aligned with zoom and scroll', async () => {
    const wrapper = mount(DawView)
    await wrapper.get('[aria-label="Timeline zoom"]').setValue('96')
    const scroll = wrapper.get<HTMLElement>('[aria-label="Timeline scroll"]')
    scroll.element.scrollLeft = 32
    await scroll.trigger('scroll')

    const style = wrapper.get('[aria-label="Instrument piano roll"]').attributes('style')
    expect(style).toContain('--beat-width: 96px')
    expect(style).toContain('--grid-offset: -32px')
  })

  it('renders measure lines and opens lane source after scrolling at an uneven zoom', async () => {
    const wrapper = mount(DawView)
    await wrapper.get('[aria-label="Timeline zoom"]').setValue('63')
    const scroll = wrapper.get<HTMLElement>('[aria-label="Timeline scroll"]')
    scroll.element.scrollLeft = 43
    await scroll.trigger('scroll')

    expect(wrapper.get('[aria-label="Instrument piano roll"]').attributes('style')).toContain(
      '--grid-offset: -43px',
    )
    expect(wrapper.get('.measure-barline').attributes('style')).toBe('left: 209px;')

    await wrapper.get('[aria-label="Edit sound and source for Instrument 1"]').trigger('click')
    expect(wrapper.find('textarea[aria-label="Instrument lane source"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('uses a native project-aware scrollbar and clamps it when zooming out', async () => {
    const wrapper = mount(DawView)
    const zoom = wrapper.get('[aria-label="Timeline zoom"]')
    const scroll = wrapper.get<HTMLElement>('[aria-label="Timeline scroll"]')

    expect(zoom.attributes('min')).toBe('8')
    expect(scroll.classes()).toContain('native-scroll')
    expect(scroll.get('div').attributes('style')).toContain(`width: ${16 * 64}px`)

    await wrapper.getComponent(PitchedLane).trigger('dblclick', { clientX: 1280 })
    expect(scroll.get('div').attributes('style')).toContain(`width: ${(24 + 8) * 64}px`)

    scroll.element.scrollLeft = 1000
    await scroll.trigger('scroll')
    await zoom.setValue('8')
    expect(scroll.element.scrollLeft).toBe(0)
  })

  it('collapses and expands instrument and drum lanes', async () => {
    const wrapper = mount(DawView)
    const instrumentGrid = wrapper.get('[aria-label="Instrument piano roll"]')

    await wrapper.get('[aria-label="Collapse Instrument 1"]').trigger('click')
    expect(instrumentGrid.attributes('style')).toContain('display: none')
    expect(wrapper.get('.instrument-header').classes()).toContain('collapsed')
    expect(wrapper.find('[aria-label="Instrument lane source"]').exists()).toBe(false)
    await wrapper.get('[aria-label="Expand Instrument 1"]').trigger('click')
    expect(wrapper.get('[aria-label="Instrument piano roll"]').attributes('style')).not.toContain(
      'display: none',
    )

    await wrapper.get('button.add-drum-lane').trigger('click')
    await wrapper.get('[aria-label="Collapse Drums 1"]').trigger('click')
    expect(wrapper.get('[aria-label="Drum lane"]').attributes('style')).toContain('display: none')
    expect(wrapper.get('.drum-lane header').classes()).toContain('collapsed')
    expect(wrapper.find('[aria-label="Drum gain"]').exists()).toBe(false)
  })

  it('reorders lanes with accessible controls and supports undo', async () => {
    const wrapper = mount(DawView)
    await wrapper.get('button.add-drum-lane').trigger('click')

    const laneNames = () =>
      wrapper
        .findAll<HTMLInputElement>('.instrument-lane .lane-name')
        .map((name) => name.element.value)
    expect(laneNames()).toEqual(['Instrument 1', 'Drums 1'])
    expect(wrapper.get('[aria-label="Move Instrument 1 up"]').attributes()).toHaveProperty(
      'disabled',
    )
    expect(wrapper.get('[aria-label="Move Drums 1 down"]').attributes()).toHaveProperty('disabled')

    await wrapper.get('[aria-label="Move Drums 1 up"]').trigger('click')

    expect(laneNames()).toEqual(['Drums 1', 'Instrument 1'])
    expect(wrapper.get('[aria-label="Move Drums 1 up"]').attributes()).toHaveProperty('disabled')
    expect(wrapper.get('[aria-label="Move Drums 1 down"]').attributes()).not.toHaveProperty(
      'disabled',
    )

    await wrapper.get('[aria-label="Undo"]').trigger('click')
    expect(laneNames()).toEqual(['Instrument 1', 'Drums 1'])
  })

  it('does not reuse the collapsed state of a deleted lane', async () => {
    const wrapper = mount(DawView)

    await wrapper.get('[aria-label="Collapse Instrument 1"]').trigger('click')
    await wrapper.get('[aria-label="Delete Instrument 1"]').trigger('click')
    await wrapper.get('button.add-lane').trigger('click')

    expect(wrapper.find('[aria-label="Collapse Instrument 1"]').exists()).toBe(true)
    expect(wrapper.get('[aria-label="Instrument piano roll"]').attributes('style')).not.toContain(
      'display: none',
    )
  })

  it('toggles playhead following with the shared switch control', async () => {
    const wrapper = mount(DawView)
    const follow = wrapper.get('[aria-label="Follow playhead"]')

    expect(follow.attributes('role')).toBe('switch')
    expect(follow.attributes('aria-checked')).toBe('true')
    await follow.trigger('click')
    expect(follow.attributes('aria-checked')).toBe('false')
  })

  it('uses the solo toggle for clip and source-line playback', async () => {
    const wrapper = mount(DawView)
    await wrapper.getComponent(PitchedLane).trigger('dblclick', { clientX: 64 })
    const sourceEditor = wrapper.get('[aria-label="Xenpaper clip source"]')
    await sourceEditor.setValue('C\nD')
    await sourceEditor.trigger('blur')

    const solo = wrapper.get('[aria-label="Solo clip playback"]')
    expect(solo.attributes('role')).toBe('switch')
    expect(solo.attributes('aria-checked')).toBe('false')
    await solo.trigger('click')
    expect(solo.attributes('aria-checked')).toBe('true')
    expect(wrapper.find('[aria-label="Play clip solo from clip start"]').exists()).toBe(false)

    await wrapper.get('[aria-label="Play from line 2"]').trigger('click')
    expect(wrapper.get('[aria-label="Play"]').attributes('aria-pressed')).toBe('true')
    expect(wrapper.get('output').text()).toBe('Beat 2.00')
    await wrapper.get('[aria-label="Play from clip start"]').trigger('click')
    expect(wrapper.get('[aria-label="Play"]').attributes('aria-pressed')).toBe('true')
    expect(wrapper.get('output').text()).toBe('Beat 1.00')
    await wrapper.get('[aria-label="Stop clip playback"]').trigger('click')
    expect(wrapper.get('output').text()).toBe('Beat 0.00')
    wrapper.unmount()
  })

  it('edits global controls, the instrument name, waveform, and the clip preview mode', async () => {
    const wrapper = mount(DawView)
    await wrapper.get('[aria-label="Instrument lane name"]').setValue('Lead')
    await wrapper
      .get('[aria-label="Edit global tempo, time signature, and source"]')
      .trigger('click')
    await wrapper.get('[aria-label="Tempo in BPM"]').setValue('144')
    await wrapper.get('[aria-label="Time signature numerator"]').setValue('7')
    await wrapper.get('[aria-label="Time signature denominator"]').setValue('8')
    await wrapper.get('[aria-label="Global source"]').setValue('{31edo}')
    expect((wrapper.get('[aria-label="Global source"]').element as HTMLTextAreaElement).value).toBe(
      '{31edo}',
    )
    await wrapper.get('[aria-label="Edit sound and source for Lead"]').trigger('click')
    await wrapper.get('[aria-label="Waveform"]').setValue('triangle')
    await wrapper.get('[aria-label="Instrument gain"]').setValue('0.42')
    await wrapper.get('[aria-label="Instrument lane source"]').setValue('@patch(sustain: 45%)')

    expect(wrapper.get('.global-summary').text()).toContain('144 BPM')
    expect(wrapper.get('.global-summary').text()).toContain('7/8')
    expect((wrapper.get('[aria-label="Waveform"]').element as HTMLSelectElement).value).toBe(
      'triangle',
    )
    expect(
      (wrapper.get('[aria-label="Instrument lane name"]').element as HTMLInputElement).value,
    ).toBe('Lead')
    expect(wrapper.find('[aria-label="Collapse Lead"]').exists()).toBe(true)
    expect(wrapper.find('[aria-label="Delete Lead"]').exists()).toBe(true)
    expect(wrapper.get('.instrument-header output').text()).toBe('42%')
    expect(wrapper.find('[aria-label="Default attack"]').exists()).toBe(false)
    expect(wrapper.find('[aria-label="Default sustain"]').exists()).toBe(false)
    expect(
      (wrapper.get('[aria-label="Instrument lane source"]').element as HTMLTextAreaElement).value,
    ).toBe('@patch(sustain: 45%)')

    await wrapper.getComponent(PitchedLane).trigger('dblclick', { clientX: 64 })
    expect(wrapper.find('[aria-label="Piano roll preview"]').exists()).toBe(true)
    await wrapper.get('[aria-label="Clip display"]').setValue('source')
    expect(wrapper.get('button.clip pre').text()).toContain('[0,4,7]===')
    expect(wrapper.get('button.clip [data-highlight="punctuation"]').text()).toContain('[')
    expect(wrapper.get('button.clip [data-highlight="pitch"]').text()).toContain('0')
  })

  it('adds a drum lane and creates its default 4/4 clip', async () => {
    const wrapper = mount(DawView)
    await wrapper.get('button.add-drum-lane').trigger('click')
    const lane = wrapper.getComponent(DrumLane)
    await lane.get('[aria-label="Drum lane name"]').setValue('Percussion')
    await lane.get('[aria-label="Drum gain"]').setValue('0.37')
    expect(wrapper.find('[aria-label="Collapse Percussion"]').exists()).toBe(true)
    expect(lane.get('output').text()).toBe('37%')
    expect(lane.find('.track-title [aria-label="Drum lane name"]').exists()).toBe(true)
    expect(lane.get('[aria-label="Add clip to Percussion"]').text()).toBe('+ Clip')
    expect(wrapper.find('.lane-settings').exists()).toBe(false)
    await lane.get('[aria-label="Edit sound and source for Percussion"]').trigger('click')
    expect(wrapper.get('[aria-label="Delete Percussion"]').classes()).toContain('delete-lane')
    expect(wrapper.find('.lane-settings [aria-label="Drum samples"]').exists()).toBe(true)
    expect(lane.get('[aria-label="Drum lane"]').attributes('aria-label')).toBe('Drum lane')
    const laneSource = wrapper.get('[aria-label="Drum lane source"]')
    expect((laneSource.element as HTMLTextAreaElement).value).toBe(
      '# Defaults inherited by every clip in this lane\n',
    )
    await laneSource.setValue('@adsr(10ms, 20ms, 50%, 30ms)')
    expect((laneSource.element as HTMLTextAreaElement).value).toBe('@adsr(10ms, 20ms, 50%, 30ms)')
    expect(wrapper.find('[aria-label="Drum patch source"]').exists()).toBe(false)
    expect(wrapper.get('[aria-label="Drum samples"]').text()).toContain('6 samples available')
    expect(wrapper.get('[aria-label="Drum samples"]').text()).toContain(
      'sd · mt · lt · ht · hh · bd',
    )
    expect(wrapper.get('.source-control > span').text()).toBe('Lane source')
    expect(lane.get('.gain-control [aria-label="Drum gain"]').attributes('type')).toBe('range')

    await lane.get('[aria-label="Drum lane"]').trigger('dblclick', { clientX: 64 })
    expect(wrapper.get('[aria-label="Xenpaper clip source"]').element).toHaveProperty(
      'value',
      expect.stringContaining('[bd,hh hh] [hh hh] [sd,hh hh] [hh hh]'),
    )
    const notes = lane.findAll('[aria-label="Drum pattern preview"] i')
    expect(notes).toHaveLength(10)
    expect(notes.every((note) => note.text() === '')).toBe(true)
    expect(lane.findAll('.drum-row-label').map((label) => label.text())).toEqual([
      'sd',
      'mt',
      'lt',
      'ht',
      'hh',
      'bd',
    ])
    expect(lane.findAll('.drum-row-label').map((label) => label.attributes('style'))).toEqual([
      'top: 8.333333333333334%; left: 0rem; width: calc(100% - 0rem);',
      'top: 25%; left: 0rem; width: calc(100% - 0rem);',
      'top: 41.666666666666664%; left: 0rem; width: calc(100% - 0rem);',
      'top: 58.333333333333336%; left: 0rem; width: calc(100% - 0rem);',
      'top: 75%; left: 0rem; width: calc(100% - 0rem);',
      'top: 91.66666666666667%; left: 0rem; width: calc(100% - 0rem);',
    ])
    await wrapper.get('[aria-label="Clip display"]').setValue('source')
    const highlightedDrums = lane
      .findAll('button.clip [data-highlight="identifier"]')
      .map((token) => token.text())
    expect(highlightedDrums).toContain('bd')
    expect(highlightedDrums).toContain('hh')
    expect(lane.find('button.clip [data-highlight^="pitch"]').exists()).toBe(false)

    await lane.get('[aria-label="Edit sound and source for Percussion"]').trigger('click')
    await wrapper.get('input[type="radio"][value="samples"]').setValue()
    expect(wrapper.find('[aria-label="Drum patch source"]').exists()).toBe(false)
    expect(wrapper.get('[aria-label="Sampled drumkit source"]').text()).toContain(
      'Choose a Strudel JSON manifest',
    )
    const sampleNames = [
      'tb',
      'sh',
      'sd',
      'rim',
      'rd',
      'oh',
      'mt',
      'misc',
      'lt',
      'ht',
      'hh',
      'cr',
      'cp',
      'cb',
      'brk',
      'bd',
    ]
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue({
      ok: true,
      text: async () =>
        JSON.stringify(
          Object.fromEntries(sampleNames.map((sample) => [sample, [`${sample}.wav`]])),
        ),
    } as Response)
    vi.stubGlobal('fetch', fetcher)
    await wrapper
      .get('[aria-label="Drumkit JSON URL"]')
      .setValue('https://github.com/tidalcycles/uzu-drumkit/blob/main/strudel.json')
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Load URL')!
      .trigger('click')
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    expect(String(fetcher.mock.calls[0]![0])).toBe(
      'https://raw.githubusercontent.com/tidalcycles/uzu-drumkit/main/strudel.json',
    )
    await vi.waitFor(() =>
      expect(wrapper.getComponent(DrumLane).props('lane').drumkit).toMatchObject({
        type: 'samples',
        url: 'https://github.com/tidalcycles/uzu-drumkit/blob/main/strudel.json',
      }),
    )
    expect(wrapper.get('[aria-label="Sampled drumkit source"]').text()).toContain(
      '16 sample banks loaded',
    )
    await wrapper.get('[aria-label="Clip display"]').setValue('piano-roll')
    const denseLabels = lane.findAll('.drum-row-label')
    expect(denseLabels).toHaveLength(16)
    expect(denseLabels[0]!.attributes('style')).toContain('left: 0rem')
    expect(denseLabels[1]!.attributes('style')).toContain('left: 2.5rem')
    expect(denseLabels[15]!.attributes('style')).toContain('left: 2.5rem')

    const upload = wrapper.get('[aria-label="Upload drumkit JSON"]')
    Object.defineProperty(upload.element, 'files', {
      configurable: true,
      value: [{ text: async () => '{"clap":["clap.wav"]}' }],
    })
    await upload.trigger('change')
    await vi.waitFor(() =>
      expect(wrapper.getComponent(DrumLane).props('lane').drumkit).toMatchObject({
        type: 'samples',
        url: '',
        strudelJson: { clap: ['clap.wav'] },
      }),
    )
  })

  it('resizes a clip when its source duration changes', async () => {
    const wrapper = mount(DawView)
    await wrapper.getComponent(PitchedLane).trigger('dblclick', { clientX: 64 })
    await wrapper.get('textarea[aria-label="Xenpaper clip source"]').setValue('C D')
    await wrapper.get('textarea[aria-label="Xenpaper clip source"]').trigger('blur')

    expect(wrapper.get('button.clip').attributes('style')).toContain('width: 128px')
  })

  it('highlights off-cycle barlines in the global source', async () => {
    const wrapper = mount(DawView)
    await wrapper
      .get('[aria-label="Edit global tempo, time signature, and source"]')
      .trigger('click')
    const source = wrapper.get('[aria-label="Global source"]')

    await source.setValue('C==|')
    await source.trigger('blur')
    expect(wrapper.get('.global-settings [data-highlight="warning"]').text()).toBe('|')

    await source.setValue('.... @time(3/4) C==|')
    await source.trigger('blur')
    expect(wrapper.find('.global-settings [data-highlight="warning"]').exists()).toBe(false)
  })

  it('resizes a MOS clip using the global source context', async () => {
    const wrapper = mount(DawView)
    await wrapper
      .get('[aria-label="Edit global tempo, time signature, and source"]')
      .trigger('click')
    await wrapper.get('[aria-label="Global source"]').setValue('MOS{5L4s}')
    await wrapper.get('[aria-label="Global source"]').trigger('blur')
    await wrapper.getComponent(PitchedLane).trigger('dblclick', { clientX: 64 })
    await wrapper.get('textarea[aria-label="Xenpaper clip source"]').setValue('J K L M N O P Q R j')
    await wrapper.get('textarea[aria-label="Xenpaper clip source"]').trigger('blur')

    expect(wrapper.get('button.clip').attributes('style')).toContain('width: 640px')
    expect(wrapper.findAll('[aria-label="Piano roll preview"] i')).toHaveLength(10)
  })

  it('recalculates an invalid MOS clip when the global source becomes compatible', async () => {
    const wrapper = mount(DawView)
    await wrapper
      .get('[aria-label="Edit global tempo, time signature, and source"]')
      .trigger('click')
    await wrapper.get('[aria-label="Global source"]').setValue('MOS{2L 1s}')
    await wrapper.get('[aria-label="Global source"]').trigger('blur')
    await wrapper.getComponent(PitchedLane).trigger('dblclick', { clientX: 64 })
    await wrapper.get('textarea[aria-label="Xenpaper clip source"]').setValue('J K L M j')
    await wrapper.get('textarea[aria-label="Xenpaper clip source"]').trigger('blur')

    expect(wrapper.get('button.clip').attributes('style')).toContain('width: 256px')
    expect(wrapper.findAll('[aria-label="Piano roll preview"] i')).toHaveLength(3)

    await wrapper
      .get('[aria-label="Edit global tempo, time signature, and source"]')
      .trigger('click')
    await wrapper.get('[aria-label="Global source"]').setValue('MOS{3L 1s}')
    await wrapper.get('[aria-label="Global source"]').trigger('blur')

    expect(wrapper.get('button.clip').attributes('style')).toContain('width: 320px')
    expect(wrapper.findAll('[aria-label="Piano roll preview"] i')).toHaveLength(5)
  })

  it('isolates incomplete clip syntax while recalculating other clips', async () => {
    const wrapper = mount(DawView)
    await wrapper
      .get('[aria-label="Edit global tempo, time signature, and source"]')
      .trigger('click')
    await wrapper.get('[aria-label="Global source"]').setValue('MOS{2L 1s}')
    await wrapper.get('[aria-label="Global source"]').trigger('blur')
    const lane = wrapper.getComponent(PitchedLane)
    await lane.trigger('dblclick', { clientX: 64 })
    await wrapper.get('textarea[aria-label="Xenpaper clip source"]').setValue('C (')
    await lane.trigger('dblclick', { clientX: 384 })
    await wrapper.get('textarea[aria-label="Xenpaper clip source"]').setValue('J K L M j')
    await wrapper.get('textarea[aria-label="Xenpaper clip source"]').trigger('blur')

    await wrapper
      .get('[aria-label="Edit global tempo, time signature, and source"]')
      .trigger('click')
    await wrapper.get('[aria-label="Global source"]').setValue('MOS{3L 1s}')
    await wrapper.get('[aria-label="Global source"]').trigger('blur')

    const clips = wrapper.findAll('button.clip')
    expect(clips[0]!.attributes('style')).toContain('width: 256px')
    expect(clips[1]!.attributes('style')).toContain('width: 320px')
  })

  it('falls back safely when resizing with an invalid initialization source', async () => {
    const wrapper = mount(DawView)
    await wrapper
      .get('[aria-label="Edit global tempo, time signature, and source"]')
      .trigger('click')
    await wrapper.get('[aria-label="Global source"]').setValue('MOS{')
    await wrapper.get('[aria-label="Global source"]').trigger('blur')
    await wrapper.getComponent(PitchedLane).trigger('dblclick', { clientX: 64 })
    await wrapper.get('textarea[aria-label="Xenpaper clip source"]').setValue('C D')
    await wrapper.get('textarea[aria-label="Xenpaper clip source"]').trigger('blur')

    expect(wrapper.get('button.clip').attributes('style')).toContain('width: 128px')
  })

  it('renders piano-roll notes parsed from the edited clip source', async () => {
    const wrapper = mount(DawView)
    await wrapper.getComponent(PitchedLane).trigger('dblclick', { clientX: 64 })
    await wrapper.get('textarea[aria-label="Xenpaper clip source"]').setValue('C D E')
    await wrapper.get('textarea[aria-label="Xenpaper clip source"]').trigger('blur')

    const notes = wrapper.findAll('[aria-label="Piano roll preview"] i')
    expect(notes).toHaveLength(3)
    expect(notes.map((note) => note.attributes('data-beat'))).toEqual(['0', '1', '2'])
    expect(notes[0]!.attributes('style')).toContain('left: 0%')
    expect(notes[1]!.attributes('style')).toContain('left: 33.333')
    expect(notes[0]!.attributes('data-cents')).not.toBe(notes[1]!.attributes('data-cents'))
  })

  it('uses the same sound-source radio pattern for pitched lanes as drum lanes', async () => {
    const wrapper = mount(DawView)
    await wrapper.get('[aria-label="Edit sound and source for Instrument 1"]').trigger('click')

    expect(wrapper.get('fieldset legend').text()).toBe('Instrument sound source')
    expect(wrapper.findAll('input[type="radio"]')).toHaveLength(5)
    await wrapper.get('input[type="radio"][value="samples"]').setValue()

    expect(wrapper.find('[aria-label="Sampled instrument source"]').exists()).toBe(true)
    expect(wrapper.find('[aria-label="Instrument JSON URL"]').exists()).toBe(true)
    expect(wrapper.find('[aria-label="Upload instrument JSON"]').exists()).toBe(true)
  })

  it('selects a periodic unison waveform and preserves fixed voices across mode changes', async () => {
    const wrapper = mount(DawView)
    await wrapper.get('[aria-label="Edit sound and source for Instrument 1"]').trigger('click')
    await wrapper.get('input[type="radio"][value="unison"]').setValue()
    await wrapper.get('[aria-label="Unison waveform"]').setValue('rich')
    await wrapper.get('[aria-label="Unison voices"]').setValue('7')
    expect(wrapper.getComponent(PitchedLane).props('lane').instrument).toEqual({
      type: 'patch',
      patchPreset: 'unison',
      oscillatorType: 'rich',
      numberOfVoices: 7,
    })
    expect(
      wrapper
        .get('[aria-label="Unison waveform"]')
        .findAll('option')
        .map((option) => option.text()),
    ).not.toContain('piano')
    await wrapper.get('input[type="radio"][value="patch"]').setValue()
    await wrapper.get('input[type="radio"][value="unison"]').setValue()
    expect(wrapper.get('[aria-label="Unison voices"]').element).toHaveProperty('value', '7')
    await wrapper.get('[aria-label="Unison voices"]').setValue('0')
    expect(wrapper.getComponent(PitchedLane).props('lane').instrument).toMatchObject({
      numberOfVoices: 7,
    })
  })

  it('selects the driven-noise patch from a pitched lane', async () => {
    const wrapper = mount(DawView)
    await wrapper.get('[aria-label="Edit sound and source for Instrument 1"]').trigger('click')

    await wrapper.get('input[type="radio"][value="driven-noise"]').setValue()

    expect(wrapper.getComponent(PitchedLane).props('lane').instrument).toEqual({
      type: 'patch',
      patchPreset: 'driven-noise',
      oscillatorType: 'sawtooth',
      color: 'white',
      interpolation: 'constant',
    })
    expect(wrapper.find('[aria-label="SW Patch instrument source"]').exists()).toBe(false)
    expect(wrapper.find('[aria-label="Sampled instrument source"]').exists()).toBe(false)
    expect(wrapper.get('[aria-label="Driven noise instrument source"] strong').text()).toBe(
      'Driven noise SW Patch',
    )
    await wrapper.get('select[aria-label="Noise color"]').setValue('pink')
    await wrapper.get('select[aria-label="Noise interpolation"]').setValue('linear')
    expect(wrapper.getComponent(PitchedLane).props('lane').instrument).toEqual({
      type: 'patch',
      patchPreset: 'driven-noise',
      oscillatorType: 'sawtooth',
      color: 'pink',
      interpolation: 'linear',
    })
  })

  it('preserves Chip settings across source modes and saved projects', async () => {
    const wrapper = mount(DawView)
    await wrapper.get('[aria-label="Edit sound and source for Instrument 1"]').trigger('click')
    await wrapper.get('input[type="radio"][value="chip"]').setValue()
    await wrapper.get('select[id$="-duty"]').setValue('0.125')
    await wrapper.get('select[id$="-tuning"]').setValue('timer')
    await wrapper.get('input[id$="-clock-rate"]').setValue('125000')
    await wrapper.get('select[id$="-envelope-rate"]').setValue('64')
    await wrapper.get('select[id$="-volume-curve"]').setValue('db')
    await wrapper.get('input[id$="-output-filter"]').setValue(false)
    const waveform = wrapper.get('[aria-label="Chip waveform"]')
    await waveform.setValue('triangle')
    await wrapper.get('select[id$="-triangle-rise"]').setValue('0.25')
    await waveform.setValue('phase-modulation')
    await wrapper.get('input[id$="-carrier-index"]').setValue('8')
    await wrapper.get('input[id$="-modulator-index"]').setValue('12')
    const depth = wrapper.get('input[id$="-modulation-depth"]')
    expect(depth.attributes('max')).toBe('1.5')
    await depth.setValue('1.5')
    await waveform.setValue('noise-93')
    await wrapper.get('input[id$="-noise-seed"]').setValue('609')
    await waveform.setValue('noise-127')
    await wrapper.get('input[id$="-noise-seed"]').setValue('7')
    await waveform.setValue('cycling-noise')
    await wrapper.get('input[id$="-noise-seed"]').setValue('0')
    await wrapper.get('input[type="radio"][value="patch"]').setValue()
    await wrapper.get('input[type="radio"][value="chip"]').setValue()
    const instrument = wrapper.getComponent(PitchedLane).props('lane').instrument
    expect(instrument).toEqual({
      type: 'patch',
      patchPreset: 'chip',
      oscillatorType: 'cycling-noise',
      chip: {
        ...DEFAULT_CHIP_SETTINGS,
        duty: 0.125,
        triangleRise: 0.25,
        carrierIndex: 8,
        modulatorIndex: 12,
        modulationDepth: 1.5,
        noise93Seed: 609,
        noise127Seed: 7,
        cyclingNoiseSeed: 0,
        tuning: 'timer',
        clockRate: 125000,
        envelopeRate: 64,
        volumeCurve: 'db',
        outputFilter: false,
      },
    })
    expect(wrapper.get('[aria-label="Chip waveform"]').element).toHaveProperty(
      'value',
      'cycling-noise',
    )
    const project = createDefaultProject()
    const lane = project.instrumentLanes[0]! as PitchedInstrumentLane
    lane.instrument = instrument
    expect(parseDawProject(serializeDawProject(project))).toEqual(project)
    if (lane.instrument.type !== 'patch') throw new Error('Expected Chip patch')
    lane.instrument.chip!.clockRate = -1
    expect(() => parseDawProject(JSON.stringify(project))).toThrow('Invalid Xenpaper project file')
    wrapper.unmount()
  })

  it('preserves patch settings when toggling instrument source modes', async () => {
    const wrapper = mount(DawView)
    await wrapper.get('[aria-label="Edit sound and source for Instrument 1"]').trigger('click')
    const waveform = wrapper.get('select[aria-label="Waveform"]')

    await waveform.setValue('triangle')
    await wrapper.get('input[type="radio"][value="samples"]').setValue()
    await wrapper.get('input[type="radio"][value="patch"]').setValue()

    const lane = wrapper.getComponent(PitchedLane).props('lane')
    expect(lane.instrument).toEqual({
      type: 'patch',
      patchPreset: 'default',
      oscillatorType: 'triangle',
    })
    expect(wrapper.get('select[aria-label="Waveform"]').element).toHaveProperty('value', 'triangle')
  })

  it('clamps notes outside human hearing to contrasting pitch boundaries', () => {
    const project = createDefaultProject()
    const lane = project.instrumentLanes[0]! as PitchedInstrumentLane
    lane.clips = [{ id: 'inaudible', start: beat(0), length: beat(3), source: '10Hz C 30kHz' }]
    const wrapper = mount(PitchedLane, {
      props: { lane, pixelsPerBeat: 64, scrollLeft: 0, displayMode: 'piano-roll' },
    })

    const notes = wrapper.findAll('[aria-label="Piano roll preview"] i')
    expect(notes).toHaveLength(3)
    expect(notes[0]!.classes()).toContain('inaudible')
    expect((notes[0]!.element as HTMLElement).style.top).toBe('100%')
    expect(notes[1]!.classes()).not.toContain('inaudible')
    expect(notes[2]!.classes()).toContain('inaudible')
    expect((notes[2]!.element as HTMLElement).style.top).toBe('0%')
  })

  it('renders pitched previews with duration-bearing global meter sources', () => {
    const project = createDefaultProject()
    const lane = project.instrumentLanes[0]! as PitchedInstrumentLane
    lane.clips = [{ id: 'meter-preview', start: beat(4), length: beat(1), source: 'C' }]
    const wrapper = mount(PitchedLane, {
      props: {
        lane,
        globalSource: ';@time(5/4)',
        pixelsPerBeat: 64,
        scrollLeft: 0,
        displayMode: 'piano-roll',
      },
    })

    expect(wrapper.findAll('[aria-label="Piano roll preview"] i')).toHaveLength(1)
  })

  it('renders drum previews with duration-bearing global meter sources', () => {
    const project = createDefaultProject()
    const lane = createDrumLane(project)
    lane.clips = [{ id: 'meter-preview', start: beat(4), length: beat(1), source: 'bd' }]
    const wrapper = mount(DrumLane, {
      props: {
        lane,
        globalSource: ';@time(5/4)',
        pixelsPerBeat: 64,
        scrollLeft: 0,
        displayMode: 'piano-roll',
      },
    })

    expect(wrapper.findAll('[aria-label="Drum pattern preview"] i')).toHaveLength(1)
  })

  it('keeps highly repeated drum hits at their beat-scaled widths', () => {
    const project = createDefaultProject()
    const lane = createDrumLane(project)
    lane.clips = [
      { id: 'dense-repeat', start: beat(0), length: beat(100), source: '|:@x100 bd :|' },
    ]
    const wrapper = mount(DrumLane, {
      props: {
        lane,
        pixelsPerBeat: 64,
        scrollLeft: 0,
        displayMode: 'piano-roll',
      },
    })

    const notes = wrapper.findAll('[aria-label="Drum pattern preview"] i')
    expect(notes).toHaveLength(100)
    expect((notes[0]!.element as HTMLElement).style.width).toBe('1%')
    expect((notes[1]!.element as HTMLElement).style.left).toBe('1%')
  })

  it('does not let an extreme pitch fold an audible clip out of view', () => {
    const project = createDefaultProject()
    const lane = project.instrumentLanes[0]! as PitchedInstrumentLane
    lane.clips = [
      { id: 'audible', start: beat(0), length: beat(1), source: 'C' },
      { id: 'extreme', start: beat(1), length: beat(1), source: '1000000000Hz' },
    ]
    const wrapper = mount(PitchedLane, {
      props: { lane, pixelsPerBeat: 64, scrollLeft: 0, displayMode: 'piano-roll' },
    })

    const previews = wrapper.findAll('[aria-label="Piano roll preview"]')
    const audibleNote = previews[0]!.get('i')
    const extremeNote = previews[1]!.get('i')
    expect(audibleNote.classes()).not.toContain('inaudible')
    expect((audibleNote.element as HTMLElement).style.top).not.toBe('0%')
    expect((audibleNote.element as HTMLElement).style.top).not.toBe('100%')
    expect(extremeNote.classes()).toContain('inaudible')
    expect((extremeNote.element as HTMLElement).style.top).toBe('0%')
    expect(wrapper.find('.register-label').exists()).toBe(false)
  })

  it('renders glissandi as eased bendy notes in the piano roll', () => {
    const project = createDefaultProject()
    const lane = project.instrumentLanes[0]! as PitchedInstrumentLane
    lane.clips = [
      { id: 'glissando', start: beat(0), length: beat(2), source: '@gliss(ease-in) C G' },
    ]
    const wrapper = mount(PitchedLane, {
      props: { lane, pixelsPerBeat: 64, scrollLeft: 0, displayMode: 'piano-roll' },
    })

    const preview = wrapper.get('[aria-label="Piano roll preview"]')
    const bendyNote = preview.get('.bendy-note')
    const path = bendyNote.attributes('d')
    expect(path).toMatch(/^M /)
    expect(path!.split(' L ')).toHaveLength(18)
    expect(bendyNote.attributes('data-beat')).toBe('0')
    expect(preview.findAll('i').filter((note) => note.isVisible())).toHaveLength(0)
  })

  it('stops a bendy note at the audible pitch when its glissando is clipped', () => {
    const project = createDefaultProject()
    const lane = project.instrumentLanes[0]! as PitchedInstrumentLane
    lane.clips = [
      { id: 'clipped-glissando', start: beat(0), length: beat(2), source: "@gliss C=== '''C" },
    ]
    const wrapper = mount(PitchedLane, {
      props: { lane, pixelsPerBeat: 64, scrollLeft: 0, displayMode: 'piano-roll' },
    })

    const path = wrapper.get('.bendy-note').attributes('d')!
    const xCoordinates = [...path.matchAll(/(?:M|L) ([^,]+),/g)].map((match) => Number(match[1]))
    expect(Math.max(...xCoordinates)).toBe(100)
    expect(xCoordinates[xCoordinates.length - 1]).toBe(100)
    expect(wrapper.find('.pitch-guide[data-cents="2400"]').exists()).toBe(false)
  })

  it('uses a lane-wide pitch scale and renders octave reference guides', () => {
    const project = createDefaultProject()
    const lane = project.instrumentLanes[0]! as PitchedInstrumentLane
    lane.clips = [
      { id: 'ascending', start: beat(0), length: beat(2), source: 'C D' },
      { id: 'descending', start: beat(2), length: beat(2), source: 'B C' },
    ]
    const wrapper = mount(PitchedLane, {
      props: { lane, pixelsPerBeat: 64, scrollLeft: 0, displayMode: 'piano-roll' },
    })

    const cPitch = String(parseClipNotes('C')[0]!.cents)
    const previews = wrapper.findAll('[aria-label="Piano roll preview"]')
    const firstC = previews[0]!.get(`i[data-cents="${cPitch}"]`)
    const secondC = previews[1]!.get(`i[data-cents="${cPitch}"]`)
    expect((firstC.element as HTMLElement).style.top).toBe(
      (secondC.element as HTMLElement).style.top,
    )

    const guides = previews[0]!.findAll('.pitch-guide')
    expect(guides.every((guide) => Number(guide.attributes('data-cents')) % 1200 === 0)).toBe(true)
    expect(previews[0]!.get('.pitch-guide[data-cents="0"]').classes()).toContain('global-reference')
  })

  it('renders the zero-cent guide as solid for the default chord clip', async () => {
    const wrapper = mount(DawView)
    await wrapper.getComponent(PitchedLane).trigger('dblclick', { clientX: 64 })

    const preview = wrapper.get('[aria-label="Piano roll preview"]')
    const zeroGuides = preview.findAll('.pitch-guide[data-cents="0"]')
    expect(zeroGuides).toHaveLength(1)
    expect(zeroGuides[0]!.classes()).toContain('global-reference')
  })

  it('folds disparate clip registers into view and labels their octave offset', () => {
    const project = createDefaultProject()
    const lane = project.instrumentLanes[0]! as PitchedInstrumentLane
    lane.clips = [
      { id: 'home-1', start: beat(0), length: beat(1), source: 'C' },
      { id: 'home-2', start: beat(1), length: beat(1), source: 'D' },
      { id: 'high', start: beat(2), length: beat(1), source: "''C" },
    ]
    const wrapper = mount(PitchedLane, {
      props: { lane, pixelsPerBeat: 64, scrollLeft: 0, displayMode: 'piano-roll' },
    })

    expect(wrapper.findAll('.register-label')).toHaveLength(1)
    expect(wrapper.get('.register-label').text()).toBe('+2400¢')
    const previews = wrapper.findAll('[aria-label="Piano roll preview"]')
    expect((previews[0]!.get('i').element as HTMLElement).style.top).toBe(
      (previews[2]!.get('i').element as HTMLElement).style.top,
    )
  })

  it('keeps the solid global-zero guide correct in a downward-shifted clip', () => {
    const project = createDefaultProject()
    const lane = project.instrumentLanes[0]! as PitchedInstrumentLane
    lane.clips = [
      { id: 'home-1', start: beat(0), length: beat(1), source: 'C' },
      { id: 'home-2', start: beat(1), length: beat(1), source: 'D' },
      { id: 'low', start: beat(2), length: beat(1), source: '`C' },
    ]
    const wrapper = mount(PitchedLane, {
      props: { lane, pixelsPerBeat: 64, scrollLeft: 0, displayMode: 'piano-roll' },
    })

    expect(wrapper.get('.register-label').text()).toBe('-1200¢')
    const lowPreview = wrapper.findAll('[aria-label="Piano roll preview"]')[2]!
    const globalZero = lowPreview.get('.pitch-guide[data-cents="0"]')
    expect(globalZero.classes()).toContain('global-reference')
    expect((globalZero.element as HTMLElement).style.top).not.toBe(
      (lowPreview.get('i').element as HTMLElement).style.top,
    )
  })

  it('moves clips on the snapped grid and wires play and stop', async () => {
    const wrapper = mount(DawView)
    const lane = wrapper.getComponent(PitchedLane)
    await lane.trigger('dblclick', { clientX: 64 })
    const clip = wrapper.get('button.clip')
    clip.element.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 70 }))
    lane.element.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 139 }))
    lane.element.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }))
    await wrapper.vm.$nextTick()
    expect(clip.attributes('style')).toContain('left: 128px')

    await wrapper.get('[aria-label="Play"]').trigger('click')
    expect(wrapper.get('[aria-label="Play"]').attributes('aria-pressed')).toBe('true')
    await wrapper.get('[aria-label="Stop"]').trigger('click')
    expect(wrapper.get('output').text()).toBe('Beat 0.00')
    wrapper.unmount()
  })
})
