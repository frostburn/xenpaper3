# Chip synthesis for arbitrary tunings

This is an alternative to [PR #376](https://github.com/frostburn/xenpaper3/pull/376),
built from the same base. It explores fixed digital waveform sequences and
clocked volume control while retaining Xenpaper's arbitrary pitch and polyphony.
It is a hybrid instrument, not an emulator of a particular console.

## Audition

In `/patch-testing`, select **Chip**, then use **Play example** with the
**31-EDO scale** or **4:5:6:7 chord**. The scale uses a diatonic selection of
31-EDO steps, and the chord uses exact ratios. Both start at 220 Hz. Chip starts
with zero delay wet level; the computer keyboard retains the test page's
11-EDO mapping. Changing sound settings stops the example, so replay the same
phrase after each change.

Suggested comparisons:

| Idea | Waveform | Pitch | Envelope clock | Volume steps |
| --- | --- | --- | --- | --- |
| Stable pulse lead | Pulse, 25% duty | Exact | 240 Hz | Linear |
| Stepped bass | Stepped triangle | Exact | 64 Hz | Linear |
| Metallic pitched noise | Short noise (93/31) or (127) | Exact | 60 Hz | 2 dB |
| Random timbre | Cycling noise, try different seeds | Exact | 240 Hz | Linear |
| Audible timer constraints | Same waveform as above | Timer grid | Same as above | Same as above |

Keep the output filter and listening level the same when comparing tuning.
The timer pitch readout shows the frequency and cents error for any reference
frequency. Its default effective clock is 111860.8125 Hz; a lower clock makes
timer pitch errors more obvious. Natural relative levels differ across waveforms;
match perceived loudness when comparing their timbre.

In the DAW, choose **Sound & source → Chip** on a pitched instrument lane. All
settings are saved in the project and used for live playback and WAV export.
Existing score envelopes remain in effect. For a punchier comparison, try:

```xenpaper
@adsr(0ms, 120ms, 60%, 40ms)
```

## The architectural difference

| Property | Cycle-aligned Retro (#376) | Chip |
| --- | --- | --- |
| Pitch | Period rounded/dithered to an internal sample grid | Fractional-frequency oscillator; exact by default |
| Waveform resolution | Number of internal samples per period changes with pitch | Fixed phase sequence played faster or slower |
| Playback reconstruction | Linear interpolation after optional undersampling | Native band-limited noise tables, filtered oversampling for live wave shapes |
| Noise | Multilevel random values or seeded 32-bin table | Configurable LFSR sequences or a seeded 32-bin table |
| Envelope | Continuous ADSR followed by amplitude quantization | Independent ticked ADSR and 16-level output |
| Pitch error experiment | Changes with output sample rate and undersampling | Optional virtual timer grid independent of output sample rate |

Increasing a note's pitch still removes harmonics as they approach the playback
bandwidth. The fixed source sequence is preserved; its final audible waveform
cannot retain arbitrarily fast steps above Nyquist.

## Waveforms and reconstruction

- **Pulse:** 12.5%, 25%, 50%, or 75% duty. The phase origin is simplified and
  does not reproduce chip register retrigger behavior. Live duty values round
  to the nearest supported fraction.
- **Triangle:** the NES 32-position, 16-level sequence `15…0, 0…15`, with
  duplicated extrema at the default 50% rise. **Triangle rise** changes the
  fraction of the period spent ascending in 25% increments. The 0% and 100%
  settings give falling and rising sawtooths. Older Chip sawtooth projects
  load as triangles with 100% rise.
- **Phase modulation:** two sine operators use a 10-bit phase address and a
  signed 12-bit amplitude lookup. The modulator shifts the carrier's lookup
  phase by up to one cycle in either direction. Both operators share a
  256-position phase grid. The ordered carrier and modulator
  indices run from 1 to 7, with common factors removed.
- **Short noise (93/31):** a 15-bit XOR LFSR with taps 0 and 6. The default
  seed of 1 gives 93 states. Seeds from 1 to 32767 are accepted, and some give
  31 states.
- **Short noise (127):** a 7-bit XOR LFSR, taps 0 and 1, all-ones seed and
  inverted low-bit output, equivalent to the complemented Game Boy convention.
  Seeds from 1 to 127 choose where playback starts within that sequence.
- **Cycling noise:** 32 held, multilevel values from a seed between 0 and
  4294967295. Each seed selects a repeatable timbre. The default seed is 1.

For all noise modes, the **entire sequence** repeats at the requested note
frequency. This gives each seeded waveform a pitch.
There is no claim that a real chip offers these arbitrary pitches, or that its
noise shift-clock rate is the note's fundamental. These are pitched short
sequences; a long unpitched noise channel is outside this proposal.

For noise playback, the Fourier coefficient for each harmonic is the analytic integral of all held
phase intervals, including their sinc response and half-bin phase offset.
Taking a DFT of the point values alone would describe a different waveform.
`PeriodicWave` uses these coefficients and `OscillatorNode` performs native
band-limited playback without rounding waveform periods to output samples.

The first 2048 harmonics are retained and DC is removed. Very low fundamentals
can therefore lose upper harmonics that would otherwise be within hearing
range. Native band-limiting details can vary between browser engines; it is not
a cycle-accurate DAC reconstruction. No random period dither is used.

Automatic waveform normalization is disabled to preserve relative DAC steps.
DC removal and Fourier overshoot can make the raw oscillators exceed ±1. The
bundled patch applies one fixed gain of 0.5 to all waveforms for headroom;
polyphonic mixes and lane gains can still require ordinary mixing adjustments.

## SW Patch nodes

`ChipOscillatorNode(type = 'pulse', frequency = 440Hz, detune = 0c)` exposes
`frequency`, `detune`, `start()` and `stop()`.
Types are `pulse`, `triangle`, `phase-modulation`, `noise-93`, `noise-127`, and
`cycling-noise`. `modulationRatio = '1:2'` selects a phase modulation timbre.
Pulse, triangle, and phase modulation share a free-running oscillator worklet.
It oversamples fourfold and filters before decimating. `duty`, `triangleRise`, and
`modulationDepth` are audio-rate parameters with defaults 25%, 50%, and 12.5%.
Duty and rise use the nearest available step. Depth is a fraction of a carrier
cycle. These controls can change while a note is sounding.
`seed` is a construction option for the three noise modes. The bundled patch
exposes `noise93Seed`, `noise127Seed`, and `cyclingNoiseSeed` separately. Native
waveforms are cached per audio context by the settings that affect the shape.

```swpatch
osc = ChipOscillatorNode(type = 'phase-modulation', modulationRatio = '2:3')
@(start) osc.modulationDepth = 0%
@(start + 250ms; linear) osc.modulationDepth = 50%
osc.start(start)
```

The bundled patch's optional final `on()` argument is an audio signal that
sets the selected waveform's shape parameter. In the DAW, the lane settings
provide the starting value. Use `@duty`, `@triangleRise`, or `@modulationDepth`
in the lane source to set a new value or ramp between values, for example:

```xenpaper
@ramp @modulationDepth(0%)
; @modulationDepth(50%)
```

`ChipPitchNode(mode = 'exact', clockRate = 111860.8125)` accepts a pitch signal
in cents relative to 440 Hz and outputs the same unit. Exact mode passes it
through. Timer mode computes:

```text
requestedHz = 440 × 2^(detuneCents / 1200)
period = clamp(round(clockRate / requestedHz), 1, 65536)
actualHz = clockRate / period
```

The default effective clock corresponds to the NTSC NES pulse frequency
formula, with an intentionally extended 16-bit period range. The same grid
applies to every waveform for a controlled comparison. It does not impose the
real chip's waveform-specific timers, mute thresholds, or noise rate table.
The grid is independent of 44.1/48/96 kHz playback and also applies during glides.

`ChipEnvelopeNode(attack = 0ms, decay = 120ms, sustain = 50%, release = 40ms,
velocity = 1, rate = 240, curve = 'linear')` is a scheduled source. Connect its
output to a zero-initialized gain parameter, start it alongside the oscillator,
and schedule `gate = 0` for note-off. `stop()` owns final lifetime/cleanup.

The envelope samples its linear ADSR progress on an independent clock and holds
one of 16 levels between ticks. A trigger is an immediate tick. Note-off begins
a release from the current heard level, including during attack; zero release
mutes immediately. `curve = 'db'` gives 2 dB between nonzero levels and an exact
zero level. Velocity is an external nonnegative gain multiplier, including DAW
lane gain above unity. Rate must be between 1 and 2000 Hz.

The 60 Hz choice represents a tracker-like control rate; 64 Hz resembles the
Game Boy envelope base clock and 240 Hz approximates an NES quarter-frame clock.
Neither hardware envelope implements this general ADSR. The logarithmic ladder
is an artistic alternative, not a claim about NES or Game Boy DAC behavior.

The optional output filter uses 40 Hz high-pass and 12 kHz low-pass biquads (the
low-pass is capped at 45% of the context sample rate). Both use a Butterworth
response: Web Audio expresses low/high-pass `Q` in dB, so `Q = -3.0103`.
This is broad output coloration, not an NES mixer or SID filter model. In
particular, there is no nonlinear interaction between voices.

## References

- [NES triangle sequence and timer](https://www.nesdev.org/wiki/APU_Triangle)
- [NES pulse duty patterns and timer](https://www.nesdev.org/wiki/APU_Pulse)
- [NES noise register and 93/31-state short modes](https://www.nesdev.org/wiki/APU_Noise)
- [NES envelope counter](https://www.nesdev.org/wiki/APU_Envelope)
- [Game Boy audio details, DACs and envelope timing](https://gbdev.io/pandocs/Audio_details.html)
- [Pan Docs source](https://github.com/gbdev/pandocs/blob/master/src/Audio_details.md)
- [Web Audio PeriodicWave and oscillator synthesis](https://webaudio.github.io/web-audio-api/#waveform-generation)
- [Web Audio filter coefficients](https://webaudio.github.io/web-audio-api/#filters-characteristics)
- [Band-limited step synthesis](https://www.slack.net/~ant/bl-synth/11.implementation.html)
