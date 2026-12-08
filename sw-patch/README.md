# sw-patch

SW Patch is a wrapper DSL around the [Web Audio API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Audio_API).

It's supposed to make writing sound synth patches a little easier than plain JavaScript, but more importantly it forms a sandbox where only synth stuff is callable.

## Package

The code herein is intended to be split into a dedicated package published on npm in the future.

We're just pretending to be a monorepo while Xenpaper 3 is being developed.

Control flow uses Python-style indentation. `for` accepts any iterable value,
including list literals and arrays passed to patch functions, and `while` repeats
while its expression is truthy. A `ret` inside either loop immediately returns
from the enclosing function.

```swpatch
total = 0
for value in [1, 2, 3]:
    total = total + value

while total < 10:
    total = total + 1
```

The built-in `range(stop)`, `range(start, stop)`, and
`range(start, stop, step)` forms produce integer sequences. As in Python,
`break` exits the nearest loop, `continue` advances it to its next iteration,
and `pass` is an explicit no-op for otherwise empty suites.

## Runtime

`createPatch` parses a patch and returns its public configuration and functions.
For example, `default.swpatch` produces an object whose `on` function can be
called to start notes and get a handle for turning the note off.

```ts
import { createPatch, registerMathWorklets } from './sw-patch'
import source from './src/patches/default.swpatch?raw'

const context = new AudioContext()
await registerMathWorklets(context)
const synth = createPatch(source, context)
const start = context.currentTime + 1
const pitch = context.createConstantSource()
const velocity = 0.5
const off = synth.on(context.destination, start, pitch, velocity)
const end = context.currentTime + 2
const cutOff = off(end)
pitch.stop(cutOff)

// Release implicit signal-arithmetic nodes and internal connections when the
// whole patch is no longer needed.
synth.dispose()
```

## Drumkits

A live drumkit is an SW Patch whose top-level functions are its sample names.
Drum functions begin with the conventional parameters `destination: AudioNode`,
`start: Instant`, and `velocity: Level`; additional voice parameters may follow.
`drumNames()` discovers those names without creating audio nodes, so the same
list can be passed to Xenpaper's `parse(..., { drumSamples })`. `createDrumkit()`
compiles the source and exposes a common `hit(name, destination, start, velocity)`
dispatcher while leaving each named function directly callable for live-patch
tools.

```ts
import { createDrumkit, drumNames } from './sw-patch'
import { parse } from 'xenpaper-lang'
import source from './src/patches/drumkit.swpatch?raw'

const drums = drumNames(source) // ['bd', 'sd', 'hh']
const score = parse('[bd sd] hh hh', { drumSamples: drums })
const kit = createDrumkit(source, audioContext)
await kit.ready
const off = kit.hit('bd', audioContext.destination, audioContext.currentTime, 0.8)
off(audioContext.currentTime + 0.25)
```

`registerMathWorklets()` installs SW Patch's inversion, conversion, and
standard `Math` `AudioWorkletProcessor`s from a blob URL. All processors
share a stoppable sample-by-sample superclass. Registration is
cached per context. Await it before evaluating patch functions that divide one
audio signal by another or explicitly convert an audio signal with `atodb()` or
`dbtoa()`. Unit annotations do not implicitly convert signals: for example,
`AudioSignal(+10dB)` carries the value `10`, while `dbtoa(AudioSignal(+10dB))`
produces its linear amplitude. The same rule applies to node options and scheduled
`AudioParam` values; call `dbtoa()` rather than relying on the destination node's
type. `createPatch()` also starts registration automatically,
but remains synchronous for patches that do not need those processors.

The unary functions `abs`, `acos`, `acosh`, `asin`, `asinh`, `atan`, `atanh`,
`cbrt`, `ceil`, `cos`, `cosh`, `exp`, `expm1`, `floor`, `fround`, `log`,
`log10`, `log1p`, `log2`, `round`, `sign`, `sin`, `sinh`, `sqrt`, `tan`,
`tanh`, `trunc`, and `clz32` accept either scalar quantities or audio signals.
The multi-argument functions `atan2`, `hypot`, `imul`, `max`, `min`, and `pow`
do as well. `hypot`, `max`, and `min` accept up to five arguments. `atan2`
accepts either positional `(y, x)` arguments or named `x` and `y` arguments. Signal
transforms are explicit function calls, so this creates and connects a `tanh`
worklet between the oscillator and destination:

```swpatch
tanh(osc) -> destination
```

The standard `Math` constants `E`, `LN10`, `LN2`, `LOG10E`, `LOG2E`, `PI`,
`SQRT1_2`, and `SQRT2` are available as scalars. `random()` returns a random
scalar between zero (inclusive) and one (exclusive).

Standard Web Audio nodes can be created with their API constructor names:
`AnalyserNode`, `AudioBufferSourceNode`, `BiquadFilterNode`,
`ChannelMergerNode`, `ChannelSplitterNode`, `ConstantSourceNode`,
`ConvolverNode`, `DelayNode`, `DynamicsCompressorNode`, `GainNode`,
`IIRFilterNode`, `OscillatorNode`, `PannerNode`, `StereoPannerNode`, and
`WaveShaperNode`. Constructor options use named arguments in patch source.
When a browser only provides the older `AudioContext.create*()` form, SW Patch
uses it automatically and applies the same options, including `AudioParam`
initial values.

SW Patch also provides audio-rate utility sources that follow the native source
node API. `TimeNode()` outputs elapsed seconds after `start()`, `PhaserNode()`
outputs an unfiltered sawtooth phase from zero up to one and exposes an
automatable `frequency` parameter and an OscillatorNode-style `detune`
parameter measured in cents. Like `OscillatorNode`, its default frequency is
440 Hz. `NoiseNode()` retains its simple stream of independent white-noise
samples from -1 through +1. `DrivenNoiseNode()` is frequency-driven and exposes
`frequency` (440 Hz by default) and `detune` (0 cents by default). Its effective
frequency is silently capped at the context's sample rate. `color` selects
`'brown'`, `'pink'`, `'white'`, `'blue'`, or `'violet'` noise, and `interpolation`
selects `'impulse'`, `'constant'`, or `'linear'` transitions between generated
values. Both options default to white, constant noise. Brown noise is
leaky-integrated white noise; pink noise is octave-built with chunkwise DC
blocking; violet and blue noise are the differentiated forms of white and pink
noise respectively. `RandomNode()` retains its zero-to-one range. Each source
accepts an optional AudioContext
timestamp in `start()` and `stop()`:

```swpatch
t = TimeNode()
phase = PhaserNode(frequency = 2Hz, detune = 100c)
noise = DrivenNoiseNode(color = 'pink', interpolation = 'linear', frequency = 2kHz)
t.start(start)
phase.start(start)
noise.start(start)
```

Utility sources schedule their start and stop on the audio clock, including during
offline WAV rendering. Calling `stop()` again before the source ends replaces its
scheduled stop time.

`QuantizerNode(step = 1 / 15)` rounds each input sample to the nearest multiple
of a positive amplitude step. It processes each channel independently and works
on both signed audio and control signals. Zero stays at zero. For example,
`step = 1 / 15` gives a unipolar envelope 16 levels from silence to unity.

```swpatch
quantizer = QuantizerNode(step = 1 / 15)
envelope -> quantizer -> voice.gain
```

### Retro oscillator

`RetroOscillatorNode()` is a mono scheduled source. It reads `frequency` (440 Hz),
`detune` (0 cents), and its shape and resolution parameters at the start of each cycle.
Each cycle takes a whole number of internal samples, with a minimum of two.
A frequency of zero yields silence when the current cycle ends.

| `type` | Waveform |
| --- | --- |
| `'pulse'` (default) | High for `pulseWidth` of the cycle, then low. The default is `50%` and the range includes `0%` and `100%`. |
| `'triangle'` | Ascends for `triangleBias` of the cycle, then descends. `50%` is symmetric. Each section takes at least one internal sample. |
| `'ring-triangle'` | Multiplies a triangle carrier by a bipolar triangle modulator. |
| `'phase-triangle'` | Shifts the triangle carrier's phase by the modulator times `phaseDepth` (default `0.125` carrier cycles). |
| `'noise'` | Holds a fresh random amplitude for each cycle. Pitch sets the rate of these changes. |
| `'cycling-noise'` | Repeats a 32-value noise table indexed by phase. An unsigned 32-bit `seed` selects the timbre and defaults to `1`. |

`alignment = 'round'` (default) rounds the period and the pulse or triangle split
to the nearest internal sample. `alignment = 'dither'` randomly chooses between
the two neighboring sample counts, with the probability of rounding up equal to
the fractional part. The split is calculated from that cycle's actual length.

For both modulated triangles, `frequency` sets the rate of the full repeating
system. At `modulationRatio = '2:3'`, the carrier traverses two cycles and the
symmetric modulator traverses three in the same aligned period. `triangleBias`
sets the carrier's rise fraction. Both waves are evaluated at each internal
sample, and amplitude quantization is applied after modulation. Ratio changes
and phase-depth changes take effect at the beginning of the next shared period.

`modulationRatio` accepts `'1:2'` (default), `'1:3'`, `'1:4'`, `'1:5'`, `'2:3'`,
`'2:5'`, `'3:4'`, `'3:5'`, and `'4:5'`. Automate `modulationRatioIndex` with
values `0` through `8` in that order. `phaseDepth` accepts values from `0` to
`1` carrier cycle.

`bitDepth` sets the number of amplitude bits (1–24, default 8). Pulse uses the two
endpoints at any bit depth.
`sampleRateDivisor` is a positive integer (default 1). For example, `4` generates
one internal sample every four context frames. With a divisor above one, the
oscillator interpolates between quantized values with a one-internal-sample delay.
Both settings are AudioParams. The `dither` AudioParam selects rounding at `0`
and dithering at `1`. Its initial value comes from `alignment` unless supplied
explicitly. Constructor values for these parameters can also be audio signals.

```swpatch
osc = RetroOscillatorNode(type = 'triangle', triangleBias = 25%,
    alignment = 'dither', bitDepth = 4, sampleRateDivisor = 4)
pitch -> osc.detune
osc -> destination
osc.start(start)
```

The bundled [`retro.swpatch`](../src/patches/retro.swpatch) uses `QuantizerNode`
on the ADSR gain signal. `envelopeStep` defaults to `1 / 15` and is independent
of oscillator `bitDepth`. The patch exposes the waveforms through its
`oscillatorType` setting. Select
**Retro** in the app's `/patch-testing` view to audition them and change the
settings while holding a note. The waveform display shows the signal before delay.
In the DAW, choose **Retro** under a pitched lane's **Instrument sound source**
to use the same waveforms and controls. The project saves the lane's Retro settings
and uses them for playback and WAV export.

Comparisons involving an audio signal (`<`, `>`, `<=`, `>=`, `==`, and `!=`)
produce a signal whose samples are `0` or `1`. The `%` operator also works at
audio rate and, for both signals and scalars, follows Python's modulo convention
that the remainder has the divisor's sign. `where(condition, consequent,
alternate)` selects between two values at audio rate; all three arguments are
always evaluated and connected, so it does not short-circuit.

The `**` operator performs right-associative exponentiation. When either
operand is an audio signal, SW Patch routes both operands through the existing
`pow` worklet.

Array literals can supply the Web Audio data that cannot be expressed as a
scalar node option. An oscillator's `periodicWave` is a two-element array
containing its real and imaginary Fourier coefficients; SW Patch converts it
with `context.createPeriodicWave()`. A wave shaper's `curve` is a single array
of samples, converted to the `Float32Array` required by Web Audio. Values with
units are converted to their canonical scalar values in both forms.
The `PeriodicWave(real, imaginary, options)` helper provides the same conversion
while supplying the patch's audio context implicitly, including support for the
`disableNormalization` option.

The runtime exposes bundled periodic waves through the `timbres` map and
inharmonic waves through `aperiodicTimbres`. `UnisonOscillator` and
`AperiodicOscillator` are available with an implicit patch audio context.
Subscript lookup uses `Map` keys rather than JavaScript object properties,
so it can safely select one using a configured string. Waves are created only
when first requested from a patch's audio context.

Maps use Python-style literals. Keys are expressions, and numeric quantities are
matched by their canonical numeric value during construction and subscript access.

```swpatch
values = {1: 2, 'foo': 'bar'}
values['foo'] = 'updated'
```

```swpatch
config oscillatorType: string = 'rich'
osc = OscillatorNode(periodicWave = timbres[oscillatorType])
```

```swpatch
config oscillatorType: string = 'piano'
osc = AperiodicOscillator(aperiodicWave = aperiodicTimbres[oscillatorType])
```

```swpatch
osc = OscillatorNode(periodicWave = [[0, 0, 0], [0, 1, 0.5]])
shaper = WaveShaperNode(curve = [-1, -50%, 0, 50%, 1], oversample = '4x')
osc -> shaper -> destination
```

To retain the Fourier coefficients' original amplitude, construct the wave
explicitly:

```swpatch
wave = PeriodicWave([0, 0, 0], [0, 1, 0.5], {'disableNormalization': true})
osc = OscillatorNode(periodicWave = wave)
```

Every patch owns the Web Audio resources that the runtime creates implicitly,
including scalar sources used by expressions such as `signal + 5`. Call
`dispose()` when the patch is no longer needed. Disposal is idempotent; resources
inside an `until` suite are still released earlier when that suite's event fires.
An event listener uses `emitter:event` syntax, keeping the event name distinct
from member access. For example, `until osc:ended:` releases the suite's
resources when `osc` dispatches its `ended` event.

## Effects

A patch with top-level `input` and `output` AudioNode bindings is returned as an
AudioNode-like effect. Other nodes can connect to the patch (which routes into
`input`), while the patch's `connect()` and `disconnect()` methods operate on
`output`.

```swpatch
input = GainNode()
output = GainNode()
delay = DelayNode(maxDelayTime = 2s, delayTime = 250ms)

input -> delay -> output
```

Append a port to either connection endpoint when a connection needs explicit
Web Audio channel routing. For example, `delay:0 -> merger:1` connects output 0
of `delay` to input 1 of `merger`; omitting either suffix selects the default
port for that endpoint.

```ts
const effect = createPatch(source, context) as EffectPatch
synthNode.connect(effect)
effect.connect(context.destination)
```

Pass configuration overrides or extra explicitly allowed patch globals as the
third argument:

```ts
const synth = createPatch(source, context, {
  config: { oscillatorType: 'sine' },
  globals: {/* application-provided functions */},
})
```

## Unison instrument lanes

Select **Unison** in an instrument lane's sound settings. The bundled
`unison.swpatch` supports native sine, triangle, square and sawtooth waves, plus
all bundled periodic timbres. The voice count (1–32, default 5) is fixed lane
configuration. Notes use the usual `@adsr(attack, decay, sustain, release)` envelope.

Spread is a shared audio-rate signal measured in cents, with a default of 20c.
Use `@spread(value)` to set it immediately, or `@ramp` between successive
spread directives to interpolate continuously. Author these in the **lane source**;
rests and barlines define the ramp duration in project beats. For example:

```xenpaper
@adsr(10ms, 200ms, 70%, 300ms)
@ramp @spread(0c)
; @ramp(ease-out) @spread(40c)
; @spread(10c)
```

Ramps affect every sounding note in the lane, including release tails, and
playback resumed during a ramp continues from the interpolated spread. Curves use
the same easing choices as `@gliss`, follow tempo changes, and can be chained.
Overlapping ramps for the same spread signal are rejected during compilation.

When using the patch directly, pass an AudioNode as the `spread` configuration
and automate its output (for example, a ConstantSourceNode's `offset`). It connects
to each note's unison spread AudioParam. The patch owns its oscillators and ADSR
nodes; the caller owns any supplied pitch and spread sources.
