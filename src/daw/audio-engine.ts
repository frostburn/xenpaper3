import type { DawProject } from './project'
import { Fraction } from 'xen-dev-utils/fraction'
import audioBufferToWav from 'audiobuffer-to-wav'
import { createPlaybackPlan, type PlaybackPlan, type PlaybackPlanOptions } from './playback-plan'
import { parseProjectScoreNotes, type PitchGlideSegment, type ScheduledLaneNote } from './score'
import { xenpaperPitchToPatchDetune } from './web-audio-automation'
import { WebAudioPlaybackSession } from './web-audio-playback'
import { ScoreWorkerClient } from '../live-score-client'
import { readPlaybackSnapshot } from '../live-score'
import { registerMathWorklets } from '../../sw-patch'
import {
  githubRawUrl,
  loadSampledDrumkit,
  loadSampledInstrument,
  type SampledDrumkit,
  type SampledInstrument,
} from '../../sw-seq'

// Compatibility exports for non-UI consumers. Pure musical operations live in
// score/playback-plan/timeline; browser-specific operations live in web-audio-*.
export {
  createPlaybackPlan,
  glissandoPitchAtBeat,
  glissandoPitchAtElapsedTime,
  notePlaybackWindow,
} from './playback-plan'
export type {
  NotePlaybackWindow,
  PitchAutomationPlan,
  PitchCurvePlan,
  PlaybackLane,
  PlaybackNote,
  PlaybackPlan,
} from './playback-plan'
export {
  compileLaneSourceInitialization,
  parseClipNotes,
  parseDrumClipNotes,
  parseLaneNotes,
  parseProjectScoreNotes,
  sourceClipLength,
} from './score'
export type { EnvelopeSettings, PitchGlideSegment, ScheduledLaneNote } from './score'
export { createTempoMap, projectBeatToSeconds, projectSecondsToBeat, TempoMap } from './timeline'
export { easeGlissando, type GlissandoEasing } from './easing'
export {
  applyPitchAutomation,
  glissandoCurveDuration,
  XENPAPER_C_TO_SW_PATCH_DETUNE,
  xenpaperPitchToPatchDetune,
} from './web-audio-automation'

const convertGlissando = (segments: readonly PitchGlideSegment[] | undefined) =>
  segments?.map((segment) => ({
    ...segment,
    from: xenpaperPitchToPatchDetune(segment.from),
    to: xenpaperPitchToPatchDetune(segment.to),
  }))

/**
 * Legacy projection used by the original audio engine: notes expressed as SW Patch detune.
 * Prefer `parseProjectScoreNotes` or `createPlaybackPlan` in new code.
 */
export const parseProjectPatchNotes = (project: DawProject): ScheduledLaneNote[] =>
  parseProjectScoreNotes(project).map((note) => ({
    ...note,
    cents: xenpaperPitchToPatchDetune(note.cents),
    glissando: convertGlissando(note.glissando),
  }))

/** @deprecated Use `parseProjectScoreNotes` for musical data or `createPlaybackPlan` for audio. */
export const parseProjectNotes = parseProjectPatchNotes

const prepareSamples = async (context: BaseAudioContext, plan: PlaybackPlan) => {
  const sampledDrumkits = new Map<string, SampledDrumkit>()
  const sampledInstruments = new Map<string, SampledInstrument>()
  let failed = false
  const retain = <T extends SampledDrumkit | SampledInstrument>(
    samples: Map<string, T>,
    id: string,
    sample: T,
  ) => {
    // Promise.all rejects before sibling loads settle. A late result still
    // needs disposal after the caller has already handled the failure.
    if (failed) sample.dispose()
    else samples.set(id, sample)
  }
  try {
    await Promise.all([
      ...plan.lanes.map(async (lane) => {
        if (lane.kind !== 'drum' || lane.drumkit.type !== 'samples') return
        retain(
          sampledDrumkits,
          lane.id,
          await loadSampledDrumkit(context, lane.drumkit.strudelJson, {
            baseUrl: lane.drumkit.url
              ? githubRawUrl(lane.drumkit.url, globalThis.location.href)
              : globalThis.location.href,
          }),
        )
      }),
      ...plan.lanes.map(async (lane) => {
        if (lane.kind !== 'instrument' || lane.instrument.type !== 'samples') return
        const source = lane.instrument
        retain(
          sampledInstruments,
          lane.id,
          await loadSampledInstrument(context, source.doughJson, source.instrument, {
            baseUrl: source.url
              ? githubRawUrl(source.url, globalThis.location.href)
              : globalThis.location.href,
          }),
        )
      }),
    ])
  } catch (error) {
    failed = true
    disposeSamples(sampledDrumkits, sampledInstruments)
    throw error
  }
  return { sampledDrumkits, sampledInstruments }
}

const disposeSamples = (
  sampledDrumkits: ReadonlyMap<string, SampledDrumkit>,
  sampledInstruments: ReadonlyMap<string, SampledInstrument>,
) => {
  for (const drumkit of sampledDrumkits.values()) drumkit.dispose()
  for (const instrument of sampledInstruments.values()) instrument.dispose()
}

const planUsesPatches = (plan: PlaybackPlan): boolean =>
  plan.lanes.some((lane) =>
    lane.kind === 'drum' ? lane.drumkit.type === 'patch' : lane.instrument.type === 'patch',
  )

export const WAV_MIME_TYPE = 'audio/wav'
export const DEFAULT_RENDER_SAMPLE_RATE = 48_000
export const RENDER_CHANNEL_COUNT = 2

const EDIT_SCHEDULE_LEAD = 0.025
const EDIT_CROSSFADE = 0.005

const compilePlayback = (
  compiler: ScoreWorkerClient,
  project: DawProject,
  fromBeat: number,
  options: PlaybackPlanOptions,
) =>
  new Promise<PlaybackPlan | undefined>((resolve, reject) => {
    compiler.run(
      { kind: 'playback', project: JSON.stringify(project), fromBeat, options },
      (reply) => {
        if (reply.kind === 'playback') resolve(readPlaybackSnapshot(reply.result))
        else if (reply.kind === 'error') reject(new Error(reply.message))
        else resolve(undefined)
      },
    )
  })

/** Render a complete project, plus an optional effect/release tail, into a WAV file. */
export const renderProjectToWavBlob = async (
  project: DawProject,
  tailSeconds: number,
  sampleRate = DEFAULT_RENDER_SAMPLE_RATE,
  options: PlaybackPlanOptions = {},
): Promise<Blob> => {
  if (!Number.isFinite(tailSeconds) || tailSeconds < 0)
    throw new RangeError('Render tail must be a finite, non-negative number of seconds')
  if (!Number.isFinite(sampleRate) || sampleRate <= 0)
    throw new RangeError('Render sample rate must be finite and positive')

  let plan: PlaybackPlan | undefined
  if (typeof Worker === 'undefined') plan = createPlaybackPlan(project, 0, options)
  else {
    const compiler = new ScoreWorkerClient()
    try {
      plan = await compilePlayback(compiler, project, 0, options)
    } finally {
      compiler.dispose()
    }
  }
  if (!plan) throw new Error('Cannot prepare score for rendering.')
  const duration = plan.endTime + tailSeconds
  const frameCount = Math.max(1, Math.ceil(duration * sampleRate))
  const renderDuration = frameCount / sampleRate
  const context = new OfflineAudioContext(RENDER_CHANNEL_COUNT, frameCount, sampleRate)
  const samples = await prepareSamples(context, plan)
  let session: WebAudioPlaybackSession | undefined
  try {
    if (planUsesPatches(plan)) await registerMathWorklets(context)
    session = new WebAudioPlaybackSession(context, plan, {
      ...samples,
      transportOptions: { interval: renderDuration, lookAhead: 0 },
      // Native scheduled sources remain dormant until their start time. Worklet-based
      // noise processes every preceding render quantum for every future drum voice.
      nativePatchNoise: true,
    })
    session.start()
    const renderedBuffer = await context.startRendering()
    return new Blob([audioBufferToWav(renderedBuffer)], { type: WAV_MIME_TYPE })
  } catch (error) {
    if (!session) disposeSamples(samples.sampledDrumkits, samples.sampledInstruments)
    throw error
  } finally {
    session?.dispose()
  }
}

/** Small owner/facade around immutable playback plans and disposable Web Audio sessions. */
export class DawAudioEngine extends EventTarget {
  readonly context: AudioContext
  /** Analyses the final session mix without changing the audible signal path. */
  readonly analyser: AnalyserNode | null
  private readonly ownsContext: boolean
  private session: WebAudioPlaybackSession | undefined
  private activePlan: PlaybackPlan | undefined
  private activeScore?: { project: DawProject; options: PlaybackPlanOptions }
  private pendingEdit?: {
    time: number
    incoming?: WebAudioPlaybackSession
    apply: () => void
    cancel: () => void
  }
  private readonly compiler = new ScoreWorkerClient()
  private disposed = false
  private playRequestId = 0

  constructor(context?: AudioContext) {
    super()
    this.ownsContext = context === undefined
    this.context = context ?? new AudioContext({ latencyHint: 'interactive' })
    this.analyser = this.context.createAnalyser?.() ?? null
    if (this.analyser) {
      this.analyser.fftSize = 2048
      this.analyser.connect(this.context.destination)
    }
  }

  async play(
    project: DawProject,
    fromBeat = 0,
    options: PlaybackPlanOptions = {},
    prepared?: PlaybackPlan,
  ): Promise<void> {
    if (this.disposed) throw new Error('Cannot play a disposed audio engine.')

    const requestId = ++this.playRequestId
    // Invalidate pending preparation before compiling, while delaying stop() so invalid
    // edits still do not tear down a currently audible session.
    this.clearPendingWork()
    const snapshot = JSON.parse(JSON.stringify(project), Fraction.reviver) as DawProject
    const plan =
      prepared ??
      (typeof Worker === 'undefined'
        ? createPlaybackPlan(snapshot, fromBeat, options)
        : await compilePlayback(this.compiler, snapshot, fromBeat, options))
    if (!plan || requestId !== this.playRequestId) return
    const { sampledDrumkits, sampledInstruments } = await prepareSamples(this.context, plan)
    let samplesTransferred = false
    try {
      if (requestId !== this.playRequestId) return
      // Patch voices can instantiate math/noise worklets when their scheduled note begins.
      // Finish module registration before creating or starting the playback session.
      if (planUsesPatches(plan)) await registerMathWorklets(this.context)
      if (requestId !== this.playRequestId) return
      this.stop()

      const session = this.createSession(plan, { sampledDrumkits, sampledInstruments })
      // A constructed session owns its sample players and releases them on stop/dispose.
      samplesTransferred = true
      this.session = session
      this.activePlan = plan
      this.activeScore = { project: snapshot, options }
      try {
        session.start()
      } catch (error) {
        if (this.session === session) {
          this.session = undefined
          this.activePlan = undefined
          this.activeScore = undefined
        }
        session.dispose()
        throw error
      }
    } finally {
      // Preparation can be superseded or fail before a session takes ownership. In either
      // case, release decoded sample players rather than leaving their buffers and voices alive.
      if (!samplesTransferred) disposeSamples(sampledDrumkits, sampledInstruments)
    }
  }

  /** Apply valid text changes to clips in the current playback selection. */
  applyClipEdits(
    edits: readonly { laneId: string; clipId: string; source: string }[],
  ): Promise<PlaybackPlan | undefined> | undefined {
    // A cut may already be audible even if the corresponding UI event has not fired.
    this.settlePendingEdit()
    const active = this.activeScore
    if (!active) return
    const { project, options } = active
    const sources = new Map(
      edits.map(({ laneId, clipId, source }) => [`${laneId}\u0000${clipId}`, source]),
    )
    let changed = false
    const instrumentLanes = project.instrumentLanes.map((lane) => ({
      ...lane,
      clips: lane.clips.map((clip) => {
        const source = sources.get(`${lane.id}\u0000${clip.id}`)
        if (source === undefined || source === clip.source) return clip
        changed = true
        return { ...clip, source }
      }),
    }))
    if (changed) return this.applyAtNextBeat({ ...project, instrumentLanes }, options)
  }

  /** Prepare a replacement while the active score plays and switch on the audio clock. */
  async applyAtNextBeat(
    project: DawProject,
    options: PlaybackPlanOptions,
  ): Promise<PlaybackPlan | undefined> {
    this.cancelPendingPlay()
    const requestId = this.playRequestId
    const outgoing = this.session
    const active = this.activePlan
    if (!outgoing || !active) return
    const snapshot = JSON.parse(JSON.stringify(project), Fraction.reviver) as DawProject
    const isCurrent = () => this.playRequestId === requestId && this.session === outgoing
    let lead = EDIT_SCHEDULE_LEAD
    let samples: Awaited<ReturnType<typeof prepareSamples>> | undefined
    try {
      while (isCurrent()) {
        const now = this.context.currentTime
        const position = outgoing.positionTime
        const positionTime = outgoing.transport.contextTimeAt(position)
        const beat = Math.max(
          Math.floor(active.tempoMap.secondsToBeat(position)) + 1,
          Math.ceil(active.tempoMap.secondsToBeat(position + now + lead - positionTime)),
        )
        if (beat > active.endBeat) return
        const time = outgoing.transport.contextTimeAt(active.tempoMap.beatToSeconds(beat))
        const plan =
          typeof Worker === 'undefined'
            ? createPlaybackPlan(snapshot, beat, options)
            : await compilePlayback(this.compiler, snapshot, beat, options)
        if (!plan || !isCurrent()) return
        samples ??= await prepareSamples(this.context, plan)
        if (!isCurrent()) return
        if (planUsesPatches(plan)) await registerMathWorklets(this.context)
        if (!isCurrent()) return
        if (time < this.context.currentTime + EDIT_SCHEDULE_LEAD) {
          // Use the time the previous attempt needed when looking for the next usable beat.
          lead = this.context.currentTime - now + EDIT_SCHEDULE_LEAD
          continue
        }

        const incoming = plan.endBeat > beat ? this.createSession(plan, samples) : undefined
        if (incoming) {
          // A constructed session owns the prepared sample players.
          samples = undefined
          try {
            incoming.fadeIn(time, EDIT_CROSSFADE)
            incoming.start(time)
          } catch (error) {
            incoming.dispose()
            throw error
          }
        }
        return await this.scheduleEdit(
          outgoing,
          incoming,
          plan,
          { project: snapshot, options },
          time,
        )
      }
    } finally {
      if (samples) disposeSamples(samples.sampledDrumkits, samples.sampledInstruments)
    }
  }

  private createSession(
    plan: PlaybackPlan,
    samples: Awaited<ReturnType<typeof prepareSamples>>,
  ): WebAudioPlaybackSession {
    const session = new WebAudioPlaybackSession(this.context, plan, {
      ...samples,
      output: this.analyser ?? undefined,
      onEnded: () => {
        const edit = this.pendingEdit
        if (
          edit &&
          (this.session === session || edit.incoming === session) &&
          this.context.currentTime >= edit.time
        )
          edit.apply()
        if (this.session === session) this.finishPlayback()
      },
    })
    return session
  }

  private scheduleEdit(
    outgoing: WebAudioPlaybackSession,
    incoming: WebAudioPlaybackSession | undefined,
    plan: PlaybackPlan,
    score: NonNullable<DawAudioEngine['activeScore']>,
    time: number,
  ): Promise<PlaybackPlan | undefined> {
    return new Promise((resolve, reject) => {
      try {
        const tick = this.context.createConstantSource()
        const apply = () => {
          if (this.pendingEdit?.apply !== apply) return
          this.pendingEdit = undefined
          tick.removeEventListener('ended', apply)
          this.session = incoming
          this.activePlan = incoming ? plan : undefined
          this.activeScore = incoming ? score : undefined
          outgoing.stop()
          if (!incoming) this.finishPlayback()
          resolve(this.activePlan)
        }
        const cancel = () => {
          this.pendingEdit = undefined
          tick.removeEventListener('ended', apply)
          tick.stop()
          outgoing.cancelFadeOut(time)
          incoming?.dispose()
          resolve(undefined)
        }
        tick.addEventListener('ended', apply, { once: true })
        tick.start()
        tick.stop(time + EDIT_CROSSFADE)
        outgoing.fadeOut(time, EDIT_CROSSFADE)
        this.pendingEdit = { time, incoming, apply, cancel }
      } catch (error) {
        outgoing.cancelFadeOut(time)
        incoming?.dispose()
        reject(error)
      }
    })
  }

  private settlePendingEdit(): void {
    const edit = this.pendingEdit
    if (edit && this.context.currentTime >= edit.time + EDIT_CROSSFADE) edit.apply()
  }

  private finishPlayback(): void {
    this.pendingEdit?.cancel()
    this.session = undefined
    this.activePlan = undefined
    this.activeScore = undefined
    this.dispatchEvent(new Event('ended'))
  }

  get positionBeats(): number {
    this.settlePendingEdit()
    if (!this.session || !this.activePlan) return 0
    return this.activePlan.tempoMap.secondsToBeat(this.session.positionTime)
  }

  get playbackPlan(): PlaybackPlan | undefined {
    this.settlePendingEdit()
    return this.activePlan
  }

  cancelPendingPlay(): void {
    this.playRequestId += 1
    this.clearPendingWork()
  }

  private clearPendingWork(): void {
    this.compiler.cancel()
    const edit = this.pendingEdit
    if (!edit) return
    if (this.context.currentTime >= edit.time) edit.apply()
    else edit.cancel()
  }

  stop(): void {
    this.cancelPendingPlay()
    const session = this.session
    this.session = undefined
    this.activePlan = undefined
    this.activeScore = undefined
    session?.stop()
  }

  dispose(): void {
    if (this.disposed) return
    this.stop()
    this.compiler.dispose()
    this.disposed = true
    this.analyser?.disconnect()
    if (this.ownsContext) void this.context.close()
  }
}
