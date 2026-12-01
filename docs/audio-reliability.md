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

- An unresolved first `play()` could start after `stop()` had returned. Stop
  now cancels the pending start and invalidates late results.
- Repeated `play()` calls regenerated the buffer and restarted the sleep timer.
  They now preserve the source and deadline.
- A visible page could stay silent after a context interruption. Recovery now
  starts on the context state change and resumes the existing loop where
  possible. Returning to the page also checks that the audio clock advances.
- The context now requests the standard `playback` latency hint. Browsers may
  ignore it; it favours power/glitch resistance over musical-instrument latency.
  It is not a promise of fewer dropouts on any particular device.

A colour replacement now prepares and starts a candidate before retiring the
existing source. If buffer allocation, source creation, connection or start
fails, the candidate is disposed, the previous selection is restored and the
gain fades back to the current volume.

The engine publishes the context and analyser only after the complete graph is
connected and the state listener is registered. Setup failure disconnects
partial nodes and closes the context. If the first resume rejects, the complete
graph stays available for the next Play. If initial source or fade setup fails,
the engine also disposes the source.

Invalid saved volume uses the soft default of 0.22. Valid saved levels, including
zero, are restored. Live volume changes clamp finite values to 0–1 and use 0.22
for unusable input.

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

## Recovering an interrupted session

A context state change starts recovery while playback is requested. The engine
also checks on `pageshow`, on return to a visible tab and on Chromium's
document resume event when available. Hidden tabs can continue playing.

Recovery checks the original sleep deadline before resuming, retrying or
accepting a result. Play shows **Starting audio…** after one second and allows
up to ten seconds for a resume. The context can report that it is running
even if its native resume promise remains pending. Background attempts use
a 1.5-second limit. Both paths verify that the audio clock advances. The
quick check keeps healthy starts responsive. Two full 500 ms samples must
confirm a stall before the engine tries one suspend and resume. If the
clock still fails or the context closes, recovery rebuilds with the same
generated buffer, sample rate, volume and EQ. Each confirmed return from
interruption fades in from zero over 200 ms, including on the original context.

Active recovery lasts about a minute. Retry delays are 500 ms, 1 s, 2 s, 4 s
and then 8 s. A page return can bring a scheduled retry forward. One trusted
pointer or activating key can supersede a pending resume. Muting playback
releases the wake lock immediately. Stop cancels all pending work and uses
the normal fade if the context is running.

After the active phase, **Interrupted · press Play to resume** means the
engine is keeping the existing source muted. It can detect native playback on
entering the passive phase, on a state change or on a page return. Each of
these signals can trigger one clock check. When playback returns, the engine
fades in before reporting playback and requesting the wake lock again. Manual
Play also retries the retained session. The original sleep deadline holds
during either recovery path. Stop or deadline expiry ends that session.
Play after expiry starts a new one.

The matched p8 probe uses a simulated interruption and a hung resume in
Chromium. A real alarm, call or Bluetooth route change still needs a device
tryout. [A3 recovery evidence](../.codex/evidence/2026-11-30/audio/p8-recovery.md)

## Output gain and colour changes

The volume slider maps position `x` to linear gain `x³`. Half travel sets
gain to 0.125, about −18 dB relative to full travel. The default gain remains
0.22, shown at 60% travel. Positions below 0.10 produce less than 0.001
gain (−60 dB relative to full travel), effectively silent by design.
The curve has been checked in browser renders. Listening on a physical device
is still unverified. The range rounds the displayed position to its step.
Only an input changes the gain. Programmatic volume getters and
`setVolume(gain)` use linear gain.

The old and new versions share two values. `complexNoise_volume` always holds
the linear gain, so an older version or rollback starts at the saved level.
`complexNoise_volumeCubicV1` holds the corresponding slider position and
marks the migration. Writes from the new version keep both values in step.
An open tab follows a matching pair saved by another current-version tab,
including a deliberate raise, and does not write it back. On load or when an
incoming pair disagrees, the new version keeps the quieter valid gain and
repairs the pair. This handles old-version writes and partial saves. If either value is invalid, the other valid
value supplies the gain. If both are invalid on load, gain defaults to 0.22.
An open tab already running pre-A6 code picks up the shared gain the next
time it loads. The new version listens for changes while it is open.

The analyser reads the filtered noise before the listening volume and transport
envelope. Volume changes use a 20 ms smoothing time constant. The independent
envelope controls start, stop, colour changes and the sleep timer. Fresh Play
fades in over 3 seconds, manual Stop fades out over 0.9 seconds, and interruption
recovery fades in over 0.2 seconds. Each replacement automation starts from an
explicit anchor based on the scheduled gain at the current audio time. Colour
replacement waits for the dip during playback and starts a full 250 ms rise
after generating the new buffer. A failed replacement restores the existing loop.

EQ changes use a 40 ms time constant. Each generator accumulates peak and RMS
from its final samples, counting the loop head on the seam pass. The engine
retains two 4,096-sample windows around the quarter and three-quarter points.
At the first non-flat EQ setting it applies Hann-windowed FFTs using reusable
scratch arrays, then releases the sampled windows. Play at flat EQ skips the
FFTs. Three unconnected EQ filters measure the complex response of the target
cascade. For a flat signal $x$ and cascade
response $H$, the spectrum weighted by $|H - 1|^2$ estimates the RMS of the
EQ contribution $d = (H - 1)x$. The pre-shaper peak estimate is requested
volume × (flat peak + 5.15 × RMS of that contribution). The multiplier allows
for rare peaks, and the estimate includes changes in phase. Volume changes
reuse the estimate. A colour change replaces the model only after the new
source starts successfully. The model requires no per-frame work.

The effective trim ceiling is the greater of 0.8 and the buffer's unfiltered
peak at the requested volume. If the estimate exceeds that ceiling, trim is
the ceiling divided by the estimate. Flat EQ always has exactly unity trim,
so natural peaks reach the shaper at the requested volume. The trim converges
to unity as the EQ returns to flat. With strong boosts, moving the volume
slider higher can leave the output near the same level once it reaches the
headroom ceiling. Strong cuts can also engage trim because the estimate
includes the full change to the waveform. EQ still changes the spectral balance.

When an EQ change needs more attenuation, the listening gain moves towards it
with an 8 ms time constant. Gain recovery uses 120 ms so it follows the
settling filters. The listening gain also pre-scales by 0.5. The final
WaveShaper compensates for that scaling below 0.8 in original signal units
and smoothly approaches ±0.9 across the shoulder, with its input range
extending to ±2 original units. The shaper is always in the graph and uses
no oversampling. At full volume with flat EQ, the largest measured RMS
change across all six colours and seeds 1–3 was 0.00016 dB. The highest
residual relative to the input was −61.27 dB.

### Chromium output measurements

The corner scan renders each of the six colours at volumes 0.22, 0.5 and 1
for all non-flat combinations of −12, 0 and +12 dB, with flat controls at
each volume. It measures the app's pre-shaper signal in original units and
the corresponding destination samples. The transition test compares peaks
in the same buffer slice before the shaper. It covers both directions for
−12 ↔ +12 dB and 0 ↔ +12 dB at volumes 0.5 and 1, using brown bass, green
mid-band and white treble. See the [round-two evidence](../.codex/evidence/2026-11-30/audio/eq-round2.md)
for the seed sets, full corner results, attack mutation and matched transport
and preparation measurements.

Seed 1 stayed at or below 1.0 before the shaper in the non-flat corner scan.
That result is specific to the tested seed. Some seeds reach about 1.10
before the shaper at +12 dB on all three bands. The output stays at or below
0.9 in every case. The regression also checks the output ceiling at full
volume with all three bands boosted for two more seeds per colour.
A natural flat peak can exceed 1.0. The effective trim ceiling preserves
that flat reference as a small EQ change approaches flat. Physical-device
playback and battery cost remain unmeasured.

### Output RMS and trim

These 48 kHz, seed 1 renders compare destination RMS after the first second
with flat EQ at the same volume. Trim reports the gain adjustment independently
of the equaliser's change to the signal. Four of the eight settings at volume
0.5 retained unity trim with the more conservative peak estimate.

| Colour | EQ boost (dB) | Volume | Output RMS vs flat (dB) | Trim (dB) |
| --- | --- | ---: | ---: | ---: |
| brown | Bass +6 | 0.5 | +3.16 | -1.10 |
| brown | Bass +12 | 0.5 | +2.88 | -6.44 |
| brown | Treble +6 | 0.5 | +0.31 | 0.00 |
| brown | Treble +12 | 0.5 | +1.18 | 0.00 |
| brown | Bass +6 | 1.0 | -1.19 | -5.45 |
| brown | Bass +12 | 1.0 | -1.47 | -10.79 |
| brown | Treble +6 | 1.0 | -1.15 | -1.46 |
| brown | Treble +12 | 1.0 | -2.25 | -3.43 |
| white | Bass +6 | 0.5 | +0.11 | 0.00 |
| white | Bass +12 | 0.5 | +0.44 | 0.00 |
| white | Treble +6 | 0.5 | +3.95 | -1.39 |
| white | Treble +12 | 0.5 | +1.97 | -9.03 |
| white | Bass +6 | 1.0 | +0.11 | 0.00 |
| white | Bass +12 | 1.0 | -1.03 | -1.47 |
| white | Treble +6 | 1.0 | -2.07 | -7.42 |
| white | Treble +12 | 1.0 | -4.05 | -15.05 |

## Sleep timer

Duration rounds to the nearest quarter-hour between Off and 10 hours. Stop at
previews the next local occurrence of the selected time up to 12 hours ahead.
If an autumn clock change repeats that time, the next occurrence may be the
second instance. A time beyond 12 hours stays saved and leaves the timer off
until the user picks again. The slider continues to show the saved duration
in Stop at mode. Adjusting the slider switches back to duration mode.

The countdown updates separately from the spoken status. Extend adds 15
minutes to the live deadline and keeps the saved preferences for the next
Play. Only Extend and Off can raise the timer gain. During a fade they
restore the listening level smoothly.

The absolute wall-clock deadline survives interruption and passive recovery.
The engine schedules the fade on the audio clock so an advancing context can
reach silence even if the browser delays JavaScript. The configured fade is
10–300 seconds and defaults to 60 seconds. Its approximate perceptual shape is
remaining fraction raised to the power 1.66. Linear ramps at roughly one-second
intervals combine that curve with the shorter transport envelopes and reach
zero at the projected deadline. Volume and EQ use their own stages.

While armed, the engine publishes remaining time about every 30 seconds. It
checks for expiry on page return and during recovery. A resumed context
recalculates the remaining fade before unmuting. The audio clock normally
reaches zero on its own. At expiry, JavaScript releases the wake lock and
cleans up the source. If a wall-clock jump catches an audible source, the
engine fades it out over 300 ms before suspending the context. A new Play
during that suspension uses a fresh context.
If both clocks stop while the device sleeps, cleanup waits until the browser
delivers a wake event or runs the scheduled callback.

## System media controls

Complex Noise publishes the selected colour and playback state through Media
Session. When a browser forwards system Play, Pause or Stop commands to the
page, they use the same audio engine as the page controls. Pause and Stop end
the current sleep timer.

Lock-screen controls, headset commands and background playback depend on the
browser and operating system. Android Chrome requires a playing media element
to show a notification, and Complex Noise uses Web Audio alone.
[Chrome Media Session guidance](https://developer.chrome.com/blog/media-session)

## Capture useful evidence next time

Open **Lab → Diagnostics** and turn on **Record playback events** before a
session. By default, recording is off. Press **Heard a cutout** when you
notice a gap. The loop position is measured at the button press, so make a
few marks across separate cutouts to see whether they cluster in the current
12-second loop. **Copy report** uses the clipboard or opens selectable text.
**Clear** empties the logs. Clear and recording changes apply across open tabs.
While recording in multiple tabs, each tab captures its own events and the
latest save for each log is restored on reload.

The important-event log holds 1,200 entries, enough for a 12-hour night with
fewer than 100 lifecycle, transport or cutout events per hour. Heartbeats
have a separate 512-entry log and never displace those events. During playback
the app compares the audio and performance clocks every five seconds. It
retains a sample about every five minutes (about 144 in 12 hours) and whenever
the clocks differ by at least 250 ms over a sample or a native underrun counter
changes. Frequent anomalies can shorten the heartbeat history. Heartbeat
writes are batched at most once per minute during ordinary playback, with
pending records flushed when the page is hidden, frozen or leaving. Cutout
marks are saved immediately.

The report stays on the device. When storage is blocked, records stay in
memory for that page session. The app never uploads a report or captures
microphone data. The timestamps can reveal when you were asleep. The log
contains app and audio measurements and no other personal information.

Clock movement measures graph progress. Verifying continuous speaker or
headphone output still needs a listening check.

The console's `getPlaybackDiagnostics()` snapshot continues to show the most
recent 32 transport events from the current page, plus context state, sample
rate and reported latency.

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
