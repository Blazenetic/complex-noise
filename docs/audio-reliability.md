# Audio reliability investigation

## What this change addresses

The reported symptom is an occasional brief cutout during long **brown-noise**
sessions. White noise is separately perceived as too sharp. The brown generator
and its character are unchanged. This patch does **not** claim to reproduce or
fix the reported hours-long device symptom.

The engine loops one native `AudioBufferSourceNode`; it does not refill audio
from a JavaScript timer. Brown's filter state is already carried across the
12-second wrap. A long animation frame alone therefore does not establish the
cause of an audible gap.

Confirmed lifecycle gaps corrected here:

- An unresolved first `play()` could start after `stop()` had returned. A
  request generation now invalidates that stale start.
- Repeated `play()` calls regenerated the buffer and restarted the sleep timer.
  They now preserve the source and deadline.
- Context suspension/interruption was not reflected in status. State changes
  now update status; returning to a visible page attempts to resume the same
  source after checking the sleep deadline. Rejected resumes remain retryable
  through pause/play. This cannot override browser or OS restrictions.
- The context now requests the standard `playback` latency hint. Browsers may
  ignore it; it favours power/glitch resistance over musical-instrument latency.
  It is not a promise of fewer dropouts on any particular device.

A colour replacement now prepares and starts a candidate before retiring the
existing source. If buffer allocation, source creation, connection or start
fails, the candidate is disposed, the previous selection is restored and the
gain fades back to the current volume.

The engine publishes the context and analyser only after the complete graph is
connected and the state listener is registered. Setup failure disconnects
partial nodes and closes the context. A rejected resume keeps the complete
graph available for the next play. Retrying a closed graph during an active
session keeps the original sleep deadline. If that deadline passes while the
replacement starts, playback stays stopped. If the attempt fails, its deadline
is cleared so the next Play starts a new session. If initial source or fade
setup fails, the engine also disposes the source.

Sleep timer inputs are rounded to the nearest half-hour within 0–10 hours.
Missing or non-finite values use the off setting. The engine keeps the absolute
deadline and caps each scheduled delay at the browser's signed 32-bit limit,
including after a backward clock adjustment. Invalid saved volume uses the
soft default of 0.22. Valid saved levels, including zero, are restored. Live
volume changes clamp finite values to 0–1 and use 0.22 for unusable input.

## Evidence and limits

`npm run test:audio` runs deterministic fake-context lifecycle tests. These prove
graph rollback, retries and transport ordering. `npm test` runs these first,
then the Chromium suite, which checks timer and volume restoration, exercises
context suspend/resume and renders three 12-second brown and white loops at
44.1, 48 and 96 kHz with an `OfflineAudioContext`, comparing every output
sample with the expected loop.
Offline rendering verifies samples and native loop scheduling, not Bluetooth,
speaker output, locked-phone playback or eight-hour reliability.

A separate seeded numerical investigation generated 24 brown and 24 white
12-second buffers across those sample rates. No exact-zero run appeared. The
minimum measured 128-sample RMS was 0.0436 for brown and 0.2351 for white; wrap
steps remained below the maximum internal adjacent-sample steps. This bounded
sample set rules out neither all random sequences nor device interruptions.
Brown can exceed ±1 before master gain (maximum 1.087 in that set).
The output stages below reserve headroom for EQ boosts and catch remaining peaks.

## Output gain and colour changes

The analyser reads the filtered noise before the listening volume and transport
envelope. Volume changes use a 20 ms smoothing time constant. The independent
envelope controls start, stop and colour changes. Each ramp starts from an
explicit anchor, using the envelope's value on the audio clock when a fade is
interrupted. Colour replacement waits for the dip during playback and starts a
full 250 ms rise after generating the new buffer. A failed replacement restores
the existing loop.

EQ changes use a 40 ms time constant. Each generated buffer is scanned for
peak and RMS. Four evenly spaced, Hann-windowed 4,096-sample FFTs estimate its
power spectrum using reusable scratch arrays. Three unconnected EQ filters
measure the target cascade. Weighting the squared magnitudes by the buffer
spectrum gives the estimated EQ-adjusted RMS. Multiply this by the measured
peak-to-RMS ratio and the requested volume to predict the output peak. Volume
changes reuse the EQ-adjusted level. A colour change replaces the model only
when the new source starts successfully. The model requires no per-frame work.

Trim is unity under the effective knee. Above it, trim is the knee divided by
the predicted peak. The effective knee is the greater of 0.8 and the
buffer's unfiltered peak at the requested volume. This exception lets trim
approach unity continuously at flat EQ, including at full volume. At 48 kHz,
seeds 1–3 produced flat peaks of 0.969, 0.872 and 0.822 for brown, 0.900,
0.885 and 0.856 for pink, and 0.937, 0.830 and 0.868 for fan. White, green
and rain peaked at or below 0.500, 0.609 and 0.637 respectively.

When an EQ change needs more attenuation, the listening gain moves towards
it with an 8 ms time constant. Gain recovery uses 120 ms so it follows the
settling filters. The final WaveShaper preserves small signals and rounds
peaks from 0.8 to 1.0 towards ±0.9. Its input clamps beyond ±1. EQ can change
the shape of a noise distribution, so its original crest factor predicts
peaks approximately. In the seeded renders, white treble +12 reached 1.273
before the shaper at both tested volumes and 0.900 at the destination.

### Chromium output measurements

The product graph rendered a 12-second seeded buffer at 48 kHz. RMS compares
destination samples after the first second against flat EQ at the same
volume and seed. Trim reports the controller's independent gain contribution.
All eight settings in the table used 0 dB trim at the default 0.22 volume.

| Colour | EQ boost (dB) | Volume | Output RMS vs flat (dB) | Trim (dB) |
| --- | --- | ---: | ---: | ---: |
| Brown | Bass +6 | 0.5 | +4.25 | 0.00 |
| Brown | Bass +12 | 0.5 | +4.56 | -4.75 |
| Brown | Treble +6 | 0.5 | +0.31 | 0.00 |
| Brown | Treble +12 | 0.5 | +1.18 | 0.00 |
| Brown | Bass +6 | 1.0 | +0.11 | -4.14 |
| Brown | Bass +12 | 1.0 | +0.21 | -9.10 |
| Brown | Treble +6 | 1.0 | -0.01 | -0.32 |
| Brown | Treble +12 | 1.0 | -0.02 | -1.20 |
| White | Bass +6 | 0.5 | +0.11 | 0.00 |
| White | Bass +12 | 0.5 | +0.44 | 0.00 |
| White | Treble +6 | 0.5 | +5.34 | 0.00 |
| White | Treble +12 | 0.5 | +10.02 | -0.87 |
| White | Bass +6 | 1.0 | +0.11 | 0.00 |
| White | Bass +12 | 1.0 | +0.44 | 0.00 |
| White | Treble +6 | 1.0 | +4.07 | -1.24 |
| White | Treble +12 | 1.0 | +4.00 | -6.89 |

The EQ-step test renders flat, boosted, and both transition directions from
the same buffer seed and compares the same post-change slice. It covers
brown bass and white treble at +12 dB, volumes 0.5 and 1, and three seeds.
The greatest destination peak excess across 24 changes was +1.99 dB on the
reviewed build (`632017b`) and 0.00 dB on the follow-up. The test allows
+0.5 dB relative to the louder settled peak.

The matched transport probes measured the product of the listening and
envelope gains. Both builds reached zero at source start in p2, including
during a volume nudge. The p3 runs exercised the same dip and anchored rise
with 0, 60, 150 and 400 ms injected preparation stalls. P7 covered a volume
nudge during fade-in and the stored-volume fallbacks. Two p2 preparation
measurements from buffer allocation to source start were 6.2 and 14.3 ms
before, and 16.7 and 19.0 ms after. A separate 36-render offline run measured
8.4 ms median for Play before and 16.0 ms after. These are local Chromium
timings. Physical-device playback and battery cost remain unmeasured.

## Capture useful evidence next time

After a cutout, while the same page remains open, an engineer can inspect:

```js
(await import('./js/audio.js')).getPlaybackDiagnostics()
```

This returns context state, sample rate, reported latency and the last 32
transport/context events. It is local-only, never persisted or sent, and contains
no microphone recording. A `running` context is **not** proof that the physical
output was continuous. Reloading clears the event history.

For a useful comparison, record browser/version, operating system, speaker/wired/
Bluetooth output, screen locked/unlocked, colour, volume, EQ, Still Field setting,
timer and approximate cutout time. Test the same brown settings with Still Field
on/off and with speaker versus Bluetooth, changing one thing at a time. Check
whether the interruption repeats every 12 seconds (a buffer-local clue) or is
irregular. Never restart playback automatically after an expired sleep timer.

## White sharpness and next experiments

White has equal energy per hertz, so it has much more upper-frequency content
than brown. Sharpness is not proof of a defective waveform. Try the existing
High EQ at −3 dB first; that is reversible and preserves the white option. An
optional softened-white preset or high-cut control deserves level-matched blind
listening on actual headphones/speakers before adoption. Do not silently change
the beloved brown sound or raise loudness to compensate.

An AudioWorklet experiment could avoid the audible repetition of a short stored
sequence, but is not automatically a cure for OS audio interruptions. Compare
CPU/battery cost and real device captures before replacing the simple native
loop. Device output capture and an overnight Android/iOS acceptance run remain
necessary before claiming the cutout resolved.

References: [AudioContext latencyHint](https://developer.mozilla.org/en-US/docs/Web/API/AudioContext/AudioContext),
[context states and interruptions](https://developer.mozilla.org/en-US/docs/Web/API/BaseAudioContext/state),
[native buffer looping](https://developer.mozilla.org/en-US/docs/Web/API/AudioBufferSourceNode/loop).
