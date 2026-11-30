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

EQ changes and their volume trim use a 40 ms time constant. Three unconnected
copies of the EQ filters measure the combined target response. The volume
stage uses the inverse of the sampled peak boost with 1 dB of additional
headroom when the cascade boosts above unity. Flat EQ and cuts-only settings
use unity trim. A final WaveShaper preserves small signals and rounds peaks
above 0.8 towards ±0.9, with oversampling off.

Matched Chromium probes compared A2 with P1 at `fd7fb28`. The transport probes
read the product of the gain stages so the values use the same scale. The
offline probe renders the product graph for 12 seconds at 48 kHz with a fixed
noise seed and measures samples after the first second.

| Probe | P1 | A2 |
| --- | --- | --- |
| p2 — replacement starts during a volume nudge | Gain 0.230 | Gain 0 |
| p3 — first positive post-dip sample at 0, 60, 150 and 400 ms injected stalls | 0.034, 0.079, 0.117, 0.148 | 0.019, 0.019, 0.038, 0.019 |
| p5 — highest destination peak across brown, pink, fan and white at volume 0.5, low shelf +12 dB | 1.213 | 0.272 |
| p5 — same colours and volume, all three bands +12 dB | 1.506 | 0.332 |
| p7 — gain at a volume nudge 150 ms into Play, then about 65 ms later | 0.042 → 0.230 | 0.042 → 0.060 |

The p3 gain samples depend on polling and render timing. The lifecycle test
also verifies the zero anchor and full ramp duration on the audio clock.
The offline browser test checks unity trim at flat EQ and exercises the knee
at full volume. These checks cover Chromium and the model fallback in the
lifecycle fake. Listening and overnight playback on physical devices remain
unverified.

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
