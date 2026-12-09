import {
  createDrumkit,
  createPatch,
  isAperiodicTimbre,
  type PlayableDrumkitPatch,
  type PlayableSynthPatch,
  type EffectPatch,
  type SynthPatch,
} from '../../sw-patch'
import { SampledDrumkit, SampledInstrument, Transport, type TransportOptions } from '../../sw-seq'
import { isAppleWebKit } from '../browser'
import DEFAULT_PATCH_SOURCE from '../patches/default.swpatch?raw'
import UNISON_PATCH_SOURCE from '../patches/unison.swpatch?raw'
import DRIVEN_NOISE_PATCH_SOURCE from '../patches/driven-noise.swpatch?raw'
import CHIP_PATCH_SOURCE from '../patches/chip.swpatch?raw'
import { chipPatchConfig, chipShapeParameter, DEFAULT_CHIP_SETTINGS } from '../patches/chip'
import DRUMKIT_PATCH_SOURCE from '../patches/drumkit.swpatch?raw'
import PING_PONG_DELAY_PATCH_SOURCE from '../patches/ping-pong-delay.swpatch?raw'
import type { PlaybackLane, PlaybackPlan } from './playback-plan'
import { applyLaneSignalAutomation } from './spread-automation'
import { applyPitchAutomation } from './web-audio-automation'

const DEFAULT_OUTPUT_GAIN = 0.35
// Treat feedback repeats below -60 dB as silent, while bounding non-decaying feedback.
const EFFECT_TAIL_SILENCE_LEVEL = 0.001
const MAX_EFFECT_TAIL_SECONDS = 30

type PlaybackState = 'ready' | 'playing' | 'tail' | 'stopped' | 'ended'

type PatchFactory = (
  source: string,
  context: BaseAudioContext,
  options: {
    config: Record<string, unknown>
  },
) => SynthPatch
type DrumkitFactory = typeof createDrumkit

export interface WebAudioPlaybackOptions {
  readonly outputGain?: number
  /** Destination for the session mix. Defaults to the audio context destination. */
  readonly output?: AudioNode
  readonly patchFactory?: PatchFactory
  readonly effectFactory?: PatchFactory
  readonly drumkitFactory?: DrumkitFactory
  readonly sampledDrumkits?: ReadonlyMap<string, SampledDrumkit>
  readonly sampledInstruments?: ReadonlyMap<string, SampledInstrument>
  readonly resolvePatchSource?: (source: string) => string
  readonly transportOptions?: TransportOptions
  readonly nativePatchNoise?: boolean
  readonly onEnded?: () => void
}

const defaultPatchSource = (source: string): string =>
  source === 'default'
    ? DEFAULT_PATCH_SOURCE
    : source === 'unison'
      ? UNISON_PATCH_SOURCE
      : source === 'driven-noise'
        ? DRIVEN_NOISE_PATCH_SOURCE
        : source === 'chip'
          ? CHIP_PATCH_SOURCE
          : source === 'drumkit'
            ? DRUMKIT_PATCH_SOURCE
            : source === 'ping-pong-delay'
              ? PING_PONG_DELAY_PATCH_SOURCE
              : source

const requirePlayableSynth = (patch: SynthPatch, lane: PlaybackLane): PlayableSynthPatch => {
  if (typeof (patch as Partial<PlayableSynthPatch>).on === 'function')
    return patch as PlayableSynthPatch
  patch.dispose()
  throw new TypeError(`Patch for lane "${lane.name}" must export an on() function`)
}

/** One disposable translation of a pure playback plan into Web Audio nodes and events. */
export class WebAudioPlaybackSession {
  readonly context: BaseAudioContext
  readonly plan: PlaybackPlan
  readonly transport: Transport

  private readonly output: GainNode
  private readonly outputGain: number
  private readonly patchFactory: PatchFactory
  private readonly effectFactory: PatchFactory
  private readonly drumkitFactory: DrumkitFactory
  private readonly resolvePatchSource: (source: string) => string
  private readonly nativePatchNoise: boolean
  private readonly onEnded?: () => void
  private readonly synths: PlayableSynthPatch[] = []
  private readonly drumkits: PlayableDrumkitPatch[] = []
  private readonly sampledDrumkits: ReadonlyMap<string, SampledDrumkit>
  private readonly sampledInstruments: ReadonlyMap<string, SampledInstrument>
  private readonly pitchSignals: ConstantSourceNode[] = []
  private readonly effectSignals: ConstantSourceNode[] = []
  private readonly effectAutomations: Array<{
    readonly signal: ConstantSourceNode
    readonly automation?: import('./playback-plan').PitchAutomationPlan
    readonly values: readonly { readonly when: number; readonly value: number }[]
  }> = []
  private readonly effects: EffectPatch[] = []
  private readonly effectInputs = new Map<string, AudioNode>()
  private completionTimer: ReturnType<typeof setTimeout> | undefined
  private latestCutoff = 0
  private readonly effectTailDuration: number
  private state: PlaybackState = 'ready'

  constructor(
    context: BaseAudioContext,
    plan: PlaybackPlan,
    options: WebAudioPlaybackOptions = {},
  ) {
    this.context = context
    this.plan = plan
    this.transport = new Transport(context, {
      useSetTimeoutFallback: isAppleWebKit(),
      ...options.transportOptions,
    })
    this.patchFactory = options.patchFactory ?? createPatch
    this.effectFactory = options.effectFactory ?? options.patchFactory ?? createPatch
    this.drumkitFactory = options.drumkitFactory ?? createDrumkit
    this.sampledDrumkits = options.sampledDrumkits ?? new Map()
    this.sampledInstruments = options.sampledInstruments ?? new Map()
    this.resolvePatchSource = options.resolvePatchSource ?? defaultPatchSource
    this.nativePatchNoise = options.nativePatchNoise ?? false
    this.onEnded = options.onEnded
    this.outputGain = options.outputGain ?? DEFAULT_OUTPUT_GAIN
    this.output = new GainNode(context, { gain: this.outputGain })
    this.output.connect(options.output ?? context.destination)
    let effectTailDuration = 0
    for (const effect of plan.effects ?? []) {
      const busOutput = new GainNode(context, { gain: effect.gain })
      busOutput.connect(this.output)
      const config: Record<string, ConstantSourceNode> = {}
      for (const property of ['delayTime', 'feedback', 'wet', 'separation'] as const) {
        const signal = context.createConstantSource()
        signal.offset.value = effect.config[property]
        signal.start()
        config[property] = signal
        this.effectSignals.push(signal)
        this.effectAutomations.push({
          signal,
          automation: effect.automation?.[property],
          values: effect.configChanges.map(({ when, config }) => ({
            when,
            value: config[property],
          })),
        })
      }
      const patch = this.effectFactory(this.resolvePatchSource(effect.patchPreset), context, {
        config,
      }) as EffectPatch
      if (typeof patch.connect !== 'function') {
        patch.dispose()
        throw new TypeError(`Patch for effect lane "${effect.name}" must expose input and output`)
      }
      patch.connect(busOutput)
      this.effects.push(patch)
      this.effectInputs.set(effect.id, patch)
      const configs = [effect.config, ...effect.configChanges.map(({ config }) => config)]
      for (const effectConfig of configs) {
        if (
          effectConfig.delayTime <= 0 ||
          effectConfig.wet <= 0 ||
          !plan.lanes.some(({ effectBusId }) => effectBusId === effect.id)
        )
          continue
        const repeats =
          effectConfig.feedback === 0
            ? 1
            : effectConfig.feedback >= 1
              ? Number.POSITIVE_INFINITY
              : 1 + Math.ceil(Math.log(EFFECT_TAIL_SILENCE_LEVEL) / Math.log(effectConfig.feedback))
        effectTailDuration = Math.max(
          effectTailDuration,
          Math.min(MAX_EFFECT_TAIL_SECONDS, effectConfig.delayTime * repeats),
        )
      }
    }
    this.effectTailDuration = effectTailDuration
  }

  get positionTime(): number {
    return this.transport.position
  }

  start(audibleTime?: number): void {
    if (this.state !== 'ready') throw new Error('A Web Audio playback session is one-shot')
    try {
      const contextStart = audibleTime ?? this.context.currentTime
      for (const { signal, values, automation } of this.effectAutomations) {
        let previous = automation?.initialValue ?? signal.offset.value
        for (const { when, value } of values) {
          const offset = when - this.plan.startTime
          const inCurve = automation?.curves.some(
            (curve) => offset >= curve.offset && offset < curve.offset + curve.duration,
          )
          if (!inCurve && value !== previous)
            signal.offset.setValueAtTime(value, contextStart + offset)
          previous = value
        }
        if (automation) applyPitchAutomation(signal.offset, automation, contextStart, 0)
      }
      this.schedulePlan(contextStart)
      this.state = 'playing'
      this.transport.addEventListener('ended', this.handleTransportEnded, { once: true })
      this.transport.endTime = this.plan.endTime
      this.transport.start(this.plan.startTime, audibleTime)
    } catch (error) {
      this.stop()
      throw error
    }
  }

  fadeIn(time: number, duration: number): void {
    this.output.gain.setValueAtTime(0, this.context.currentTime)
    this.output.gain.setValueAtTime(0, time)
    this.output.gain.linearRampToValueAtTime(this.outputGain, time + duration)
  }

  fadeOut(time: number, duration: number): void {
    this.output.gain.setValueAtTime(this.outputGain, time)
    this.output.gain.linearRampToValueAtTime(0, time + duration)
  }

  cancelFadeOut(time: number, duration: number): void {
    const now = this.context.currentTime
    const gain = this.output.gain
    if (now <= time) {
      gain.cancelScheduledValues(time)
      return
    }
    const progress = Math.min(1, (now - time) / duration)
    gain.cancelScheduledValues(time)
    gain.setValueAtTime(this.outputGain * (1 - progress), now)
    gain.linearRampToValueAtTime(this.outputGain, now + duration)
  }

  stop(): void {
    if (this.state === 'stopped' || this.state === 'ended') return
    this.transport.removeEventListener('ended', this.handleTransportEnded)
    this.transport.stop()
    this.transport.clearAll()
    if (this.completionTimer !== undefined) clearTimeout(this.completionTimer)
    this.completionTimer = undefined
    this.muteAndRelease()
    this.state = 'stopped'
  }

  dispose(): void {
    this.stop()
  }

  private schedulePlan(contextStart: number): void {
    for (const lane of this.plan.lanes) {
      const destination = lane.effectBusId
        ? (this.effectInputs.get(lane.effectBusId) ?? this.output)
        : this.output
      if (lane.kind === 'drum') {
        const sampledKit = this.sampledDrumkits.get(lane.id)
        if (sampledKit) {
          for (const note of lane.notes) {
            if (!note.sample)
              throw new TypeError(`Drum lane "${lane.name}" contains a pitched note`)
            this.transport.scheduleParametricNote({
              when: note.when,
              duration: note.duration,
              noteOn: (time) =>
                sampledKit.hit(note.sample!, destination, time, {
                  gain: note.velocity * lane.gain,
                }),
            })
          }
          continue
        }
        if (lane.drumkit.type !== 'patch')
          throw new Error(`Sampled drumkit for lane "${lane.name}" was not prepared`)
        const kit = this.drumkitFactory(
          this.resolvePatchSource(lane.drumkit.patchPreset),
          this.context,
          ...(this.nativePatchNoise ? [{ nativeNoise: true }] : []),
        )
        this.drumkits.push(kit)
        for (const note of lane.notes) {
          if (!note.sample) throw new TypeError(`Drum lane "${lane.name}" contains a pitched note`)
          this.transport.scheduleParametricNote({
            when: note.when,
            duration: note.duration,
            noteOn: (time) => {
              const { attack, decay, sustain, release } = note.envelope
              const off = kit.hit(
                note.sample!,
                destination,
                time,
                note.velocity * lane.gain,
                attack,
                decay,
                sustain,
                release,
              )
              return (end) => {
                const cutoff = Number(off(end))
                if (!Number.isFinite(cutoff) || cutoff < end) {
                  throw new RangeError(
                    'A drum patch note-off must return a finite cutoff at or after note end',
                  )
                }
                this.latestCutoff = Math.max(this.latestCutoff, cutoff)
                return cutoff
              }
            },
          })
        }
        continue
      }
      const sampledInstrument = this.sampledInstruments.get(lane.id)
      if (lane.instrument.type === 'samples') {
        if (!sampledInstrument)
          throw new Error(`Sampled instrument for lane "${lane.name}" was not prepared`)
        for (const note of lane.notes) {
          this.transport.scheduleParametricNote({
            when: note.when,
            duration: note.duration,
            noteOn: (time) => {
              const initialPitch = note.pitch.initialValue
              const off = sampledInstrument.note(60 + initialPitch / 100, destination, time, {
                velocity: note.velocity * lane.gain,
                release: note.envelope.release,
                configureDetune: (detune) =>
                  applyPitchAutomation(
                    detune,
                    {
                      initialValue: 0,
                      curves: note.pitch.curves.map((curve) => ({
                        ...curve,
                        startValue: curve.startValue - initialPitch,
                        values: curve.values.map((value) => value - initialPitch),
                      })),
                    },
                    time,
                    0,
                  ),
              })
              return (end) => {
                const cutoff = off(end)
                this.latestCutoff = Math.max(this.latestCutoff, cutoff)
                return cutoff
              }
            },
          })
        }
        continue
      }
      let spread: ConstantSourceNode | undefined
      let chipShape: ConstantSourceNode | undefined
      if (lane.instrument.patchPreset === 'unison') {
        spread = this.context.createConstantSource()
        this.effectSignals.push(spread)
        const start = contextStart
        const automation = lane.spread ?? { initialValue: 20, curves: [], changes: [] }
        applyLaneSignalAutomation(spread.offset, automation, start, this.plan.startTime)
        spread.start(start)
      }
      if (lane.instrument.patchPreset === 'chip') {
        const parameter = chipShapeParameter(lane.instrument.oscillatorType)
        if (parameter) {
          chipShape = this.context.createConstantSource()
          this.effectSignals.push(chipShape)
          const automation = lane.chipShape ?? {
            initialValue: lane.instrument.chip?.[parameter] ?? DEFAULT_CHIP_SETTINGS[parameter],
            changes: [],
            curves: [],
          }
          applyLaneSignalAutomation(chipShape.offset, automation, contextStart, this.plan.startTime)
          chipShape.start(contextStart)
        }
      }
      const patch = this.patchFactory(
        this.resolvePatchSource(lane.instrument.patchPreset),
        this.context,
        {
          config:
            lane.instrument.patchPreset === 'unison'
              ? {
                  oscillatorType: lane.instrument.oscillatorType,
                  numberOfVoices: lane.instrument.numberOfVoices ?? 5,
                  spread,
                }
              : lane.instrument.patchPreset === 'driven-noise'
                ? {
                    color: lane.instrument.color ?? 'white',
                    interpolation: lane.instrument.interpolation ?? 'constant',
                  }
                : lane.instrument.patchPreset === 'chip'
                  ? {
                      ...chipPatchConfig({ ...DEFAULT_CHIP_SETTINGS, ...lane.instrument.chip }),
                      oscillatorType: lane.instrument.oscillatorType,
                    }
                  : {
                      oscillatorType: lane.instrument.oscillatorType,
                      aperiodic: isAperiodicTimbre(lane.instrument.oscillatorType),
                    },
        },
      )
      const synth = requirePlayableSynth(patch, lane)
      this.synths.push(synth)

      for (const note of lane.notes) {
        this.transport.scheduleParametricNote({
          when: note.when,
          duration: note.duration,
          noteOn: (time) => {
            const pitch = this.context.createConstantSource()
            applyPitchAutomation(pitch.offset, note.pitch, time)
            pitch.start(time)
            this.pitchSignals.push(pitch)
            const { attack, decay, sustain, release } = note.envelope
            let off: ReturnType<PlayableSynthPatch['on']>
            try {
              off = synth.on(
                destination,
                time,
                pitch,
                note.velocity * lane.gain,
                attack,
                decay,
                sustain,
                release,
                ...(chipShape ? [chipShape, note.parameterEnvelope] : []),
              )
            } catch (error) {
              pitch.stop(time)
              throw error
            }
            return (end) => {
              let cutoff: number
              try {
                // SW Patch represents unit-bearing return values as number-coercible
                // quantities. Normalize the Instant at this JavaScript/Web Audio boundary.
                cutoff = Number(off(end))
              } catch (error) {
                pitch.stop(end)
                throw error
              }
              if (!Number.isFinite(cutoff) || cutoff < end) {
                pitch.stop(end)
                throw new RangeError(
                  'A patch note-off must return a finite cutoff at or after note end',
                )
              }
              this.latestCutoff = Math.max(this.latestCutoff, cutoff)
              pitch.stop(cutoff)
              return cutoff
            }
          },
        })
      }
    }
  }

  private readonly handleTransportEnded = (): void => {
    if (this.state !== 'playing') return
    this.state = 'tail'
    // A fractional millisecond timeout is rounded down by some hosts. Rounding up keeps
    // teardown from racing the scheduled release cutoff.
    const tailCutoff = this.latestCutoff + this.effectTailDuration
    const delay = Math.max(0, Math.ceil((tailCutoff - this.context.currentTime) * 1000))
    this.completionTimer = setTimeout(() => {
      this.completionTimer = undefined
      if (this.state !== 'tail') return
      this.muteAndRelease()
      this.state = 'ended'
      this.onEnded?.()
    }, delay)
  }

  private muteAndRelease(): void {
    this.output.gain.cancelScheduledValues(this.context.currentTime)
    this.output.gain.setValueAtTime(0, this.context.currentTime)
    this.output.disconnect()
    // Patches own the targeted pitch -> AudioParam connections. Dispose them before
    // disconnecting the sources wholesale: disconnecting a source first makes the
    // patch's later targeted disconnect throw in browsers.
    for (const synth of this.synths) synth.dispose()
    this.synths.length = 0
    for (const drumkit of this.drumkits) drumkit.dispose()
    this.drumkits.length = 0
    for (const effect of this.effects) effect.dispose()
    this.effects.length = 0
    this.effectInputs.clear()
    for (const signal of this.effectSignals) {
      signal.stop(this.context.currentTime)
      signal.disconnect()
    }
    this.effectSignals.length = 0
    this.effectAutomations.length = 0
    for (const drumkit of this.sampledDrumkits.values()) drumkit.dispose()
    for (const instrument of this.sampledInstruments.values()) instrument.dispose()
    for (const pitch of this.pitchSignals) {
      pitch.stop(this.context.currentTime)
      pitch.disconnect()
    }
    this.pitchSignals.length = 0
    this.latestCutoff = 0
  }
}
