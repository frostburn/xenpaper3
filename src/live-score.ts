import { Fraction } from 'xen-dev-utils/fraction'
import type { BeatTimedScore, Diagnostic, Program } from 'xenpaper-lang'
import { beat, type DawProject, type InstrumentLane, type TimeSignatureChange } from './daw/project'
import {
  createPlaybackPlan,
  type PlaybackPlan,
  type PlaybackPlanOptions,
} from './daw/playback-plan'
import {
  CLIP_SOURCE,
  compileClipSource,
  drumSamplesForLane,
  inspectSourceInitialization,
  realizeScoreNotes,
  ScoreSourceError,
  sourceLineCarets,
  type ScheduledLaneNote,
  type SourceLineCaret,
  type SourceInitialization,
} from './daw/score'
import { TempoMap } from './daw/timeline'
import { pianoRollDisplay, type PianoRollDisplay } from './piano-roll'
import { compileSnippet, SNIPPET_PLAYBACK_OPTIONS, type Snippet } from './snippet'
import { highlightXenpaper, type XenpaperHighlightToken } from './xenpaperSyntaxHighlight'

const LIVE_EXPANSION_LIMIT = 4_000
const LIVE_EVENT_LIMIT = 8_000
const GLOBAL_SOURCE = 'xenpaper:global-source'
const LANE_SOURCE = 'xenpaper:lane-source'

export const previewLimitDiagnostic = (message: string): Diagnostic => ({
  code: 'XP_EXPANSION_LIMIT',
  severity: 'error',
  locations: [],
  message,
})

const checkPreviewSize = (score: BeatTimedScore) => {
  if (score.events.length > LIVE_EVENT_LIMIT)
    throw new ScoreSourceError([
      previewLimitDiagnostic('Score exceeds the live preview event limit.'),
    ])
}

export interface SourceFeedback {
  tokens: readonly XenpaperHighlightToken[]
  diagnostics: readonly Diagnostic[]
}

const feedback = (
  program: Program | undefined,
  diagnostics: readonly Diagnostic[],
  sourceId: string,
): SourceFeedback => ({
  tokens: program ? highlightXenpaper(program) : [],
  diagnostics: diagnostics.map((diagnostic) => ({
    ...diagnostic,
    locations: diagnostic.locations.filter(({ source }) => source === sourceId),
  })),
})

interface ClipPreview extends SourceFeedback {
  length?: string
  notes: readonly ScheduledLaneNote[]
  lineCarets: readonly SourceLineCaret[]
}

export interface LanePreview {
  source: SourceFeedback
  clips: Readonly<Record<string, ClipPreview>>
}

interface WireTimeSignature extends Omit<TimeSignatureChange, 'beat'> {
  beat: string
}

export interface DawPreview {
  global: SourceFeedback
  meterChanges?: readonly WireTimeSignature[]
  lanes: Readonly<Record<string, LanePreview>>
}

const wireTimeSignature = ({ beat, ...signature }: TimeSignatureChange): WireTimeSignature => ({
  ...signature,
  beat: beat.toFraction(),
})

export const readTimeSignature = ({
  beat,
  ...signature
}: WireTimeSignature): TimeSignatureChange => ({
  ...signature,
  beat: new Fraction(beat),
})

interface DawPreviewInput {
  global: string
  signature: WireTimeSignature
  lanes: readonly {
    id: string
    source: string
    samples: readonly string[]
    clips: readonly { id: string; source: string; start: string }[]
  }[]
}

const previewLane = (lane: InstrumentLane): DawPreviewInput['lanes'][number] => ({
  id: lane.id,
  source: lane.source,
  samples: drumSamplesForLane(lane),
  clips: lane.clips.map(({ id, source, start }) => ({ id, source, start: start.toFraction() })),
})

export const dawPreviewInput = (project: DawProject): DawPreviewInput => ({
  global: project.globalTrack.source,
  signature: wireTimeSignature(project.globalTrack.timeSignatureChanges[0]!),
  lanes: project.instrumentLanes.map(previewLane),
})

const inspectGlobal = (input: DawPreviewInput) => {
  const initial = readTimeSignature(input.signature)
  const result = inspectSourceInitialization(
    input.global,
    {
      timeSignature: initial,
      allowDuration: true,
      allowTempoDirective: true,
      expansionLimit: LIVE_EXPANSION_LIMIT,
    },
    GLOBAL_SOURCE,
  )
  const initialization = result.initialization
  const meterChanges = new Map([[initial.beat.toFraction(), initial]])
  if (initialization) {
    const contexts = [
      ...(initialization.context ? [{ start: beat(0), context: initialization.context }] : []),
      ...(initialization.changes ?? []),
    ]
    let previous = initialization.timelineShape ? initialization.context?.timeSignature : undefined
    contexts.forEach(({ start, context }, index) => {
      if (context.timeSignature && context.timeSignature !== previous)
        meterChanges.set(start.toFraction(), {
          id: `global-source-time-${index}`,
          beat: start,
          ...context.timeSignature,
        })
      previous = context.timeSignature
    })
  }
  return {
    ...result,
    initial,
    meterChanges: [...meterChanges.values()].sort((left, right) => left.beat.compare(right.beat)),
  }
}

const inspectLane = (
  lane: DawPreviewInput['lanes'][number],
  global: ReturnType<typeof inspectGlobal>,
) =>
  inspectSourceInitialization(
    lane.source,
    {
      initialization: global.initialization,
      timeSignature: global.initial,
      allowDuration: true,
      expansionLimit: LIVE_EXPANSION_LIMIT,
    },
    LANE_SOURCE,
  )

const inspectClip = (
  clip: DawPreviewInput['lanes'][number]['clips'][number],
  samples: readonly string[],
  global: ReturnType<typeof inspectGlobal>,
  initialization: SourceInitialization | undefined,
): ClipPreview => {
  const compiled = compileClipSource(clip.source, samples, {
    initialization,
    beatOffset: new Fraction(clip.start),
    timeSignature: global.initial,
    timeSignatureChanges: global.meterChanges,
    expansionLimit: LIVE_EXPANSION_LIMIT,
  })
  let diagnostics = compiled.diagnostics
  if (compiled.score) {
    try {
      checkPreviewSize(compiled.score)
      const length = compiled.score.duration.n
        ? compiled.score.duration
        : beat(global.initial.numerator * 4, global.initial.denominator)
      const notes = realizeScoreNotes(compiled.score, length, samples)
      return {
        ...feedback(compiled.program, diagnostics, CLIP_SOURCE),
        length: length.toFraction(),
        notes,
        lineCarets: sourceLineCarets(clip.source, notes),
      }
    } catch (error) {
      if (!(error instanceof ScoreSourceError)) throw error
      diagnostics = error.diagnostics
    }
  }
  return { ...feedback(compiled.program, diagnostics, CLIP_SOURCE), notes: [], lineCarets: [] }
}

function createDawPreviewCompiler() {
  type CachedLane = {
    source: string
    initialization: SourceInitialization | undefined
    feedback: SourceFeedback
    clips: Map<string, { key: string; preview: ClipPreview }>
  }
  let globalDraft: { key: string; feedback: SourceFeedback } | undefined
  let lastGlobal: ReturnType<typeof inspectGlobal> | undefined
  let lanes = new Map<string, CachedLane>()

  return (input: DawPreviewInput): DawPreview => {
    const key = JSON.stringify([input.global, input.signature])
    if (globalDraft?.key !== key) {
      const current = inspectGlobal(input)
      globalDraft = { key, feedback: feedback(current.program, current.diagnostics, GLOBAL_SOURCE) }
      if (current.initialization) {
        lastGlobal = current
        lanes.clear()
      }
    }
    // Keep the most recent usable context while a setting is half written.
    const global = (lastGlobal ??= inspectGlobal({ ...input, global: '' }))
    const nextLanes = new Map<string, CachedLane>()
    const result = input.lanes.map((lane): [string, LanePreview] => {
      let entry = lanes.get(lane.id)
      if (entry?.source !== lane.source) {
        const current = inspectLane(lane, global)
        const initialization =
          current.initialization ?? entry?.initialization ?? global.initialization
        entry = {
          source: lane.source,
          initialization,
          feedback: feedback(current.program, current.diagnostics, LANE_SOURCE),
          clips: initialization === entry?.initialization ? (entry?.clips ?? new Map()) : new Map(),
        }
      }
      nextLanes.set(lane.id, entry)
      const oldClips = entry.clips
      entry.clips = new Map()
      const clips = lane.clips.map((clip) => {
        const key = JSON.stringify([clip.source, clip.start, lane.samples])
        let cached = oldClips.get(clip.id)
        if (cached?.key !== key)
          cached = { key, preview: inspectClip(clip, lane.samples, global, entry.initialization) }
        entry.clips.set(clip.id, cached)
        return [clip.id, cached.preview] as const
      })
      return [lane.id, { source: entry.feedback, clips: Object.fromEntries(clips) }]
    })
    lanes = nextLanes
    return {
      global: globalDraft.feedback,
      meterChanges: global.meterChanges.map(wireTimeSignature),
      lanes: Object.fromEntries(result),
    }
  }
}

export interface PlaybackSnapshot extends Omit<PlaybackPlan, 'tempoMap'> {
  tempos: TempoMap['points']
}

const snapshotPlayback = ({ tempoMap, ...plan }: PlaybackPlan): PlaybackSnapshot => ({
  ...plan,
  tempos: tempoMap.points,
})

export const readPlaybackSnapshot = ({ tempos, ...plan }: PlaybackSnapshot): PlaybackPlan => ({
  ...plan,
  tempoMap: new TempoMap(tempos),
})

export interface SnippetPreview extends SourceFeedback {
  pianoRoll?: PianoRollDisplay
  duration?: string
  project?: string
  playback?: PlaybackSnapshot
}

function prepareSnippet(snippet: Snippet, full: boolean) {
  const { project, program, score, diagnostics, initialization } = compileSnippet(
    snippet,
    full ? undefined : LIVE_EXPANSION_LIMIT,
  )
  if (!full) checkPreviewSize(score)
  const lane = project.instrumentLanes[0]!
  const clip = lane.clips[0]!
  const notes = realizeScoreNotes(score, clip.length).map((note) => ({ clip, note }))
  return {
    project,
    lane,
    laneScore: { initialization, notes },
    preview: {
      ...feedback(program, diagnostics, CLIP_SOURCE),
      ...(full
        ? {}
        : { pianoRoll: pianoRollDisplay(score), duration: score.duration.toFraction() }),
    },
  }
}

function createSnippetCompiler() {
  let cached: { key: string; prepared: ReturnType<typeof prepareSnippet> } | undefined
  return (snippet: Snippet, full = false): SnippetPreview => {
    const key = JSON.stringify([snippet.source, snippet.lane.source, full])
    try {
      if (cached?.key !== key) cached = { key, prepared: prepareSnippet(snippet, full) }
      const { project, lane, laneScore, preview } = cached.prepared
      Object.assign(lane, snippet.lane)
      return {
        ...preview,
        project: JSON.stringify(project),
        playback: snapshotPlayback(
          createPlaybackPlan(project, 0, SNIPPET_PLAYBACK_OPTIONS, new Map([[lane.id, laneScore]])),
        ),
      }
    } catch (error) {
      if (!(error instanceof ScoreSourceError)) throw error
      return feedback(undefined, error.diagnostics, CLIP_SOURCE)
    }
  }
}

export type ScoreTask =
  | { kind: 'snippet'; snippet: Snippet; full?: boolean }
  | { kind: 'daw'; input: DawPreviewInput }
  | { kind: 'playback'; project: string; fromBeat: number; options: PlaybackPlanOptions }

export type ScoreReply =
  | { kind: 'snippet'; result: SnippetPreview }
  | { kind: 'daw'; result: DawPreview }
  | { kind: 'playback'; result: PlaybackSnapshot }
  | { kind: 'error'; message: string; timedOut?: boolean }
  | { kind: 'cancelled' }

export const createScoreCompiler = () => {
  const daw = createDawPreviewCompiler()
  const snippet = createSnippetCompiler()
  return (task: ScoreTask): ScoreReply => {
    try {
      switch (task.kind) {
        case 'daw':
          return { kind: 'daw', result: daw(task.input) }
        case 'snippet':
          return { kind: 'snippet', result: snippet(task.snippet, task.full) }
        case 'playback':
          return {
            kind: 'playback',
            result: snapshotPlayback(
              createPlaybackPlan(
                JSON.parse(task.project, Fraction.reviver) as DawProject,
                task.fromBeat,
                task.options,
              ),
            ),
          }
      }
    } catch (error) {
      return { kind: 'error', message: error instanceof Error ? error.message : String(error) }
    }
  }
}
