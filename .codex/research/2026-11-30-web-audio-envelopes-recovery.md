# Web Audio envelopes, soft ceiling, interruption recovery and fade curves

Research for work units A2 (gain split, anchored ramps, EQ smoothing, soft ceiling), A3 (recovery from suspended or interrupted contexts), A5 (long sleep-timer fade with wall-clock guard) and A6 (perceptual volume curve).

- Compiled: 2026-12-01 (file dated 2026-11-30 as requested). All "accessed" dates are 2026-12-01 unless stated.
- Method: only generic public questions were sent to the search tools. No repository names, code or private details left the machine.
- Confidence labels: **High** = stated in a primary source (spec, MDN, browser bug tracker) that I read. **Medium** = primary source plus my engineering inference, or good secondary sources agreeing. **Low** = single secondary source, old report, or my own reasoning with no source. Where something is my own reasoning, the text says so.
- Where sources conflict or are silent, I have said so rather than smoothed it over.

---

## Summary of recommendations

1. **Never use `.value =` or a bare ramp during automation.** Keep a small JS "shadow model" of each envelope (start time, start value, end time, end value, curve). To interrupt a fade, do `cancelAndHoldAtTime(t)` where it exists (Chrome, Safari). Otherwise (Firefox has no support at all) do `cancelScheduledValues(t)` followed immediately by `setValueAtTime(model.valueAt(t), t)`. Anchor with `setValueAtTime` before every `linearRamp`/`exponentialRamp`, because a ramp starts at the previous event, not at "now". (Q1)
2. **Smooth slider changes with `setTargetAtTime`, no cancel.** Suggested time constants: about 20 ms for volume, 40 ms for EQ gain, 50 ms for EQ frequency. Chain the calls; do not call `cancelScheduledValues` before each one, because cancelling an in-progress `setTarget` can snap the value back. For log-style frequency glides, automate `detune` rather than `frequency`. (Q1, Q2)
3. **Soft ceiling: do static, boost-aware attenuation first, and add a gentle WaveShaper as a safety net.** Compute the worst-case EQ gain from `getFrequencyResponse` on an unconnected "shadow" filter bank (using target values), weight it by the noise's own spectrum, and fold the resulting trim into the volume target. Put one `WaveShaperNode` last, with an identity-below-knee curve (knee 0.8), `oversample = 'none'` (or `'2x'` at most). Noise already spreads its distortion products broadly, so oversampling buys little. (Q3)
4. **Recovery (A3) is a state machine, not a `resume()` call.** Keep a `wantPlaying` flag separate from `ctx.state`. Trigger on `statechange`, `visibilitychange`→visible, `pageshow`, `focus`, and any user gesture. Wrap `resume()` in a timeout race (it can hang or reject), back off 0.5→1→2→4→8 s up to a cap, then show a "tap to resume" prompt whose handler calls `resume()` inside the gesture. After `running`, verify `currentTime` actually advances; if it does not, `suspend()`+`resume()`, then rebuild the context and reuse the `AudioBuffer`. Set `navigator.audioSession.type = 'playback'` where it exists (Safari 16.4+). (Q4)
5. **Do not assume the first `statechange` is `suspended` or that `interrupted` exists.** Chrome skips `suspended` at construction; Firefox has no `interrupted`; Safari has had it since Safari 9. Read `ctx.state`, and treat anything other than `running` as "not playing". (Q4)
6. **Do not use `freeze`/`resume` page events.** They are Chromium-only. Use `visibilitychange` and `pageshow` (`persisted`). On hidden or app-switch there is often no `pagehide`. (Q5)
7. **Sleep fade (A5):** put the fade on `envelopeGain`, schedule it as chained anchored linear segments (about one per second) rather than `setValueCurveAtTime` (Firefox bug 1752775 with cancel). Prefer a curve that is linear in perceived loudness, `g(t) = (1 − t)^1.66`, or an exponential (dB-linear) fade with a floor 45–50 dB below the starting level plus a short final ramp to zero. Run the audio-clock fade and a wall-clock deadline; on every wake event, compare against the deadline and re-anchor. Call `ctx.suspend()` once silent (Firefox keeps a silent running context alive forever). (Q1, Q4, Q6)
8. **Volume curve (A6):** `gain = x³` for a 0–1 slider (about a 50 dB range; 0.5 → −18 dB). Alternative: dB-linear with a −50 dB floor if the UI shows dB. Migrate stored linear volumes with `x = g^(1/3)` so existing users do not get a loudness jump. (Q7)

---

## Q1. AudioParam automation: semantics, pitfalls and the robust interrupt pattern

### Findings

**Spec baseline.** The current W3C Working Draft is Web Audio API 1.1, dated 2026-09-22 (accessed 2026-12-01). The 2021 Recommendation text is compatible for everything below, except that it lacks the `interrupted` state (Q4).

- `cancelScheduledValues(t)` removes all events with time ≥ t. The spec warns that "any active automations whose automation event time is less than cancelTime are also cancelled, and such cancellations may cause discontinuities because the original value (from before such automation) is restored immediately." Chrome and Safari fixed the in-progress `setValueCurveAtTime` case (Chrome 83, Safari 14.1). **Firefox still does not cancel in-progress curve events** (Bugzilla 1752775, confirmed open in the MDN BCD issue of 2026-02-12 and closed into BCD on 2026-03-05). The failure mode in Firefox is that a later `setValueAtTime` throws "Can't add events during a curve event".
- `cancelAndHoldAtTime(t)` also removes events at or after t, then holds "the automation value that would have happened at cancelTime". For a ramp in progress, the spec rewrites the ramp to end at t with its mid-ramp value. For a `setTarget` in progress, it inserts an implicit `setValueAtTime(valueAt(t), t)`. That is exactly the "stop a fade without a jump" primitive. If `t` is before `currentTime` it is clamped to `currentTime`.
- **Support in 2026:** Chrome 57+, Safari 14.1+ (iOS 14.5+). **Firefox: none.** The MDN BCD points to Bugzilla 1308431. The caniuse page (page dated 2026-03-05, usage data Oct 2026) lists Firefox 2–164, desktop and Android, as unsupported. Treat it as absent in Firefox for the foreseeable future. Feature-detect with `typeof param.cancelAndHoldAtTime === 'function'`.
- **A ramp starts at the previous event, not at "now".** MDN: "The change starts at the time specified for the previous event." The spec: with no previous event, `linearRampToValueAtTime` behaves as if `setValueAtTime(currentValue, currentTime)` had been called at call time. With a stale previous event (for example a `setValueAtTime(1, 0)` from ten minutes ago) the ramp starts at that old event, so the value is already part-way down at the moment you call. A 2014 GitHub issue (WebAudio #341) records Chrome and Firefox jumping instantly at the end of a ramp when no anchor was set. Always call `setValueAtTime(v, t0)` immediately before a ramp.
- **After a `setTarget` event**, the spec makes a following ramp continuous: the ramp "effectively replaces" the setTarget and starts from its current value. After a `setValueCurveAtTime` the spec inserts an implicit `setValueAtTime` at the curve's end.
- **`exponentialRampToValueAtTime`:** the target must be non-zero (`RangeError` if zero). The spec says an exponential ramp to 0 is not possible and recommends `setTargetAtTime` with a suitable time constant instead. MDN: it "does not work if the current value or the target value is 0". So a "fade to silence" needs either a floor (for example 0.001, −60 dB) followed by `setValueAtTime(0, end)` or a short linear tail, or a different curve.
- **`setTargetAtTime(target, start, τ)`:** first-order exponential approach, value = target + (V0 − target)·e^(−(t−start)/τ). It never reaches the target; 63.2 % at 1τ, 95 % at 3τ, 99.3 % at 5τ (MDN table). If `start` ≤ `currentTime` it begins immediately. A new `setTarget` event ends the previous automation at its own start time and continues from the previous curve's value (the spec defines V0 as the value at T0), which is why chaining many calls is safe.
- **Reading `.value`:**
  - Spec 1.1: the getter returns the `[[current value]]` slot, updated per render quantum; setting `.value` is defined as `setValueAtTime(value, currentTime)` (this was changed from "ignored during automation" via WebAudio issue #1296 in 2017). Older Chrome behaviour was that `.value` writes were silently ignored during automation (a 2014 comment in WebAudio #128), and `setTargetAtTime` restarted from the written value.
  - MDN: `.value` is "the parameter's value as of the audio rendering engine's most recent render quantum", so it lags the true audio position by up to 128 frames (about 2.7 ms at 48 kHz) plus any output buffering.
  - Chrome historically did not update `.value` for `setValueAtTime`/ramp events in a Stack Overflow report of 2020-12 ("works in Firefox"). I did not find a current confirmation either way.
  - There is a **spec internal inconsistency**: `cancelScheduledValues` says the original value is "restored immediately", whereas "Computation of Value" says that when events are removed, the intrinsic value "will remain unchanged and stay at its previous value". Do not depend on either; always follow a cancel with an explicit `setValueAtTime`.

### Robust pattern to interrupt a fade without a jump

Keep the model in JS (it is also needed to re-anchor after interruptions, Q4/Q6):

```js
// model: { t0, v0, t1, v1, shape }  valueAt(t) is pure JS, e.g. the Q6 curve
function interruptFade(ctx, param, model, lead = 0.03) {
  const t = ctx.currentTime + lead;           // small lead so the anchor is not "in the past"
  const v = model.valueAt(t);
  if (typeof param.cancelAndHoldAtTime === 'function') {
    param.cancelAndHoldAtTime(t);             // Chrome, Safari
    param.setValueAtTime(v, t);               // belt and braces: harmless if the hold is exact
  } else {
    param.cancelScheduledValues(t);           // Firefox
    param.setValueAtTime(v, t);               // deterministic whichever spec reading the engine follows
  }
  return { t, v };
}
```

Then start the new automation from `{t, v}` with `linearRampToValueAtTime` or `setTargetAtTime`.

Notes on why this is safe:
- A small lead (20–30 ms) keeps the anchor ahead of the render thread, which can run ahead of `currentTime` on mobile (my inference; no source quantifies the offset). Because the model is evaluated at the same `t`, the anchor and the held value agree.
- For a minutes-long fade the slope is tiny. A 5-minute 1→0 linear fade moves about 0.0033 per second, so even 100 ms of render-ahead error is a step of roughly −70 dBFS. For a 10 s fade the step is about −40 dBFS. Both are inaudible on noise.
- Avoid `setValueCurveAtTime` for fades. Firefox cannot cancel it, and in all engines an event added during a curve throws. Chained linear segments avoid both problems.

### Recommendation for this app
- Create a tiny `Envelope` helper (shadow model + `anchor()`, `rampTo()`, `interrupt()`, `valueAt()`). Use it for `envelopeGain` (fades) and, with `setTarget`, for `volumeGain`.
- Never write `.value =` after construction. Set initial values with `setValueAtTime(v, 0)`.
- Treat `cancelAndHoldAtTime` as an optimisation, not a dependency.

**Confidence:** High on the spec semantics and Firefox gaps. Medium on exact `.value` lag and on cross-engine behaviour of cancel mid-ramp. Low on render-ahead magnitude.

### Sources (accessed 2026-12-01)
- W3C Web Audio API 1.1 WD, 2026-09-22: https://www.w3.org/TR/webaudio-1.1
- W3C Web Audio API REC, 2021-06-17: https://www.w3.org/TR/2021/REC-webaudio-20210617/
- MDN AudioParam, `cancelAndHoldAtTime`, `cancelScheduledValues`, `setTargetAtTime`, `linearRampToValueAtTime`, `value`: https://developer.mozilla.org/en-US/docs/Web/API/AudioParam (and per-method pages)
- MDN browser-compat-data `api/AudioParam.json` (Firefox `cancelAndHoldAtTime` false, impl bug 1308431; `cancelScheduledValues` Firefox partial, bug 1752775): https://raw.githubusercontent.com/mdn/browser-compat-data/main/api/AudioParam.json
- caniuse `mdn-api_audioparam_cancelandholdattime` (page dated 2026-03-05): https://caniuse.com/mdn-api_audioparam_cancelandholdattime
- BCD issue 29029 (Firefox does not cancel in-progress curve events), 2026-02-12: https://github.com/mdn/browser-compat-data/issues/29029
- WebAudio #341 (ramp without anchor), 2014-06-23: https://github.com/WebAudio/web-audio-api/issues/341
- WebAudio #128 and #1296 (`.value` during automation), 2013/2017: https://github.com/WebAudio/web-audio-api/issues/128 and https://github.com/WebAudio/web-audio-api/issues/1296
- Stack Overflow, "How do I correctly cancel a currently changing AudioParam", 2016: https://stackoverflow.com/questions/34694580/

---

## Q2. Smoothing `BiquadFilterNode` gain and frequency during a slider drag

### Findings
- **Parameters are a-rate.** The spec says "all attributes of the BiquadFilterNode are a-rate AudioParams". `frequency` and `detune` combine as `computedFrequency = frequency · 2^(detune/1200)`. `automationRate` can be set to `'k-rate'` on these params. WebKit's WPT test `k-rate-biquad` landed in 2020-09 (changeset 267153).
- **WebKit implementation (source read).** In `BiquadDSPKernel`, when the params have sample-accurate values and are a-rate, the kernel computes the coefficients per frame (up to 128 sets per render quantum). If all values in the quantum are identical it computes one set. Otherwise it uses one set per quantum. `Biquad::process` runs a Direct Form I filter with double-precision state when sample-accurate. So automating via `setTargetAtTime` in Safari (and Chromium, which shares this heritage) gives per-sample coefficient interpolation, which is what removes zipper noise. Cost is paid only while values differ (a `setTarget` curve converges to float32 equality after roughly 16 time constants, so the extra work ends about 0.5–1 s after the drag stops; my estimate).
- **Firefox implementation:** not verified. The spec requires a-rate behaviour, but I did not read Gecko's code. Treat per-sample smoothness in Firefox as likely rather than confirmed.
- **Instability:** Chromium bug 41316627 (opened 2017, console warning added 2019-06) shows a biquad going to NaN and then silence when `detune` was driven −3600→+3600 cents in 1 ms at 200 Hz. The Chromium engineer's note says a-rate time-varying filters can be unstable and fixed filters are stable. The spec ended up saying that managing unstable filters is the developer's responsibility (WebAudio issue 1841, PR 1847, 2019). Our case (slow `setTarget` of ±12 dB gain, optional centre-frequency moves over tens of milliseconds, three filters) is far from that regime. The risk grows with fast, large frequency jumps on resonant types.
- **Time constants.** MDN suggests choosing τ as one third of the desired settling time (3τ ≈ 95 %). A 2025-11 blog (low authority) suggests 1–5 ms for audio-rate modulation and 5–20 ms for UI. A DSP-forum discussion (KVR, 2023-03) makes two relevant points: smoothing a UI parameter is an up-sampling job best done with a low-pass or linear interpolation; and direct-form filters "do not modulate particularly well" (a state-storage issue, not precision). Direct Form I with double state, as in WebKit's code, is the more forgiving structure (my DSP knowledge, not sourced here).
- **Frequency in Hz versus octaves.** `setTargetAtTime` on `frequency` approaches exponentially in Hz, which is lopsided for big moves. Automating `detune` (cents) instead, with `frequency` fixed at the base value, gives motion that is exponential in frequency, i.e. perceptually even (derived from the spec formula above).

### Recommendation for this app
- Gain: `param.setTargetAtTime(targetDb, ctx.currentTime, 0.04)` per input event, no cancel. That is 95 % in 120 ms. Volume: τ = 0.02 (95 % in 60 ms). Frequency or `detune`: τ = 0.05.
- Do not cancel before each `setTarget`. The spec lets the new `setTarget` take over the current value, and cancelling an in-progress one can snap it back (Q1). If you want to cap timeline growth, rate-limit `input` handling to about 30–60 Hz and do an occasional idle-time `cancelAndHoldAtTime` where it exists.
- Clamp EQ values at the API (gain ±12 dB, frequency within 20 Hz to 0.45·sampleRate) and never automate faster than about 20 ms.
- If the context is not `running` when a slider moves, apply the final value immediately with `setValueAtTime` (a `setTarget` would otherwise sit on a stalled clock and replay on resume).
- Add a defensive NaN check in development: run an `AnalyserNode` check and log if the output is all zero while the source is active.

**Confidence:** High that the a-rate per-sample path exists in WebKit and is the spec model. Medium for Chromium (same heritage, not read). Low-to-medium for Firefox. The recommended time constants are engineering defaults (medium), to be confirmed by ear.

### Sources (accessed 2026-12-01)
- W3C Web Audio API 1.1 WD (BiquadFilterNode a-rate, detune formula): https://www.w3.org/TR/webaudio-1.1
- WebKit `Biquad.cpp` (main): https://raw.githubusercontent.com/WebKit/WebKit/main/Source/WebCore/platform/audio/Biquad.cpp
- OpenJFX copy of WebKit `BiquadDSPKernel.cpp` (a-rate coefficient path): https://github.com/openjdk/jfx/blob/master/modules/javafx.web/src/main/native/Source/WebCore/Modules/webaudio/BiquadDSPKernel.cpp
- WebKit changeset 267153, 2020-09-16 (k-rate biquad tests): https://trac.webkit.org/changeset/267153/webkit
- Chromium issue 41316627 (biquad stuck in bad state; comments 2017–2019): https://issues.chromium.org/issues/41316627
- MDN `AudioParam.setTargetAtTime`: https://developer.mozilla.org/en-US/docs/Web/API/AudioParam/setTargetAtTime
- KVR "General method for smooth parameter changes", 2023-03: https://www.kvraudio.com/forum/viewtopic.php?start=15&t=290762
- SynthEngineer, "Building Modular Synths in the Browser with Web Audio", 2025-11-27 (low authority): https://synthengineer.com/blog/web-audio-modular-js

---

## Q3. Soft ceiling without a compressor

### Findings

**Facts about `WaveShaperNode`.**
- The curve is a `Float32Array` mapping input −1…+1; the middle element is applied to 0, intermediate values are linearly interpolated, and inputs below −1 or above +1 are treated as −1 and +1, so they **hard-clamp to the end values** (MDN). The WebKit kernel confirms this: input is clamped to ±1 and the table is interpolated linearly. The array is copied when assigned.
- `oversample` is `'none' | '2x' | '4x'`. WebKit's kernel runs up/down-sampling stages around the curve and reports their latency (`latencyTime()`), and `requiresTailProcessing()` always returns true (the node keeps running when the input is silent). MDN says oversampling "leads to better results by avoiding some aliasing" but gives no cost figures. I did not find published numbers for filter length or CPU. The resamplers are FIR filters, so they add a small amount of latency and a gentle band-limit near Nyquist.
- A symmetric curve that passes through 0 avoids DC offset; an odd-length curve makes the middle point exact (Signalsmith, and the MDN note on the middle element).

**Curve design (my derivation).** To be identity below a knee `k` and smooth above, with zero slope at the clamp point so that the hard clamp at ±1 introduces no extra corner:

```
y(x) = x                                      for |x| ≤ k
y(x) = sgn(x)·[ k + (|x|−k) − (|x|−k)² / (2(1−k)) ]   for k < |x| ≤ 1
```

It is continuous with slope 1 at the knee and slope 0 at |x| = 1, and the ceiling is (1+k)/2. With k = 0.8 the output ceiling is 0.9 (about −0.9 dBFS). Use an odd-length table (for example 2049 points) so the linear region is exact and the knee is well resolved. A `tanh` knee, `y = k + (1−k)·tanh((x−k)/(1−k))`, never reaches its asymptote, so with a ±1 clamp it has a slope corner at the end; scale the signal by 0.5 before the shaper and 2 after if you want to use it.

**Aliasing for this source.** A soft clipper generates harmonics. For a pure tone those fold back as inharmonic spikes unless oversampled (the standard argument; for example the Aalto paper on oversampling for nonlinear waveshaping, 2019). Our source is broadband noise, which already fills the spectrum. A memoryless nonlinearity on a near-Gaussian input produces the input scaled plus an uncorrelated distortion component (Bussgang's theorem, my DSP knowledge, not fetched). Aliased distortion of noise is therefore just a slightly different spectral shape of noise, not discrete tones. Combined with a knee at 0.8 (acting only on rare peaks), oversampling gives almost nothing audible. Recommendation: `'none'`; `'2x'` as the maximum if testing on a real device shows otherwise.

**Static, boost-aware attenuation (alternative or complement).**
- Gain-staging practice from audio engineering is consistent: lower the signal before an EQ boost rather than clip after it. ProSoundWeb (2025-02-20): keep peaks "a few dB below clipping in each stage, even if you apply a boost in an equalizer". Yamaha Synth "Audio 101" (2020-12-04): each EQ band is its own gain stage; "cutting is better than boosting"; leave about 15 dB headroom. A listening-lab guide (2026-09-04, secondary) cites Roon's headroom management: lower the preamp by at least the largest boost, then test. Biamp suggests 12 dB extra reduction from the peak-indicator point.
- For a continuous broadband source, no dynamic processor is needed when the spectrum and the EQ are both known: the level at the output is a deterministic function of EQ state. A limiter or clipper is then only a safety net.
- **Computing the boost.** `BiquadFilterNode.getFrequencyResponse(freqHz, mag, phase)` returns the response using the node's current parameter values (my understanding of the spec; I did not re-read that clause). To use target values during smoothing, keep an unconnected "shadow" copy of the three filters with the target settings and query those. Multiply the three magnitude arrays across a log-spaced grid (say 256 points from 20 Hz to Nyquist).
- **Worst case is too pessimistic.** The maximum |H| is the gain for a full-scale sinusoid at one frequency. For noise, the peak depends on band power, so weight |H|² by the buffer's own power spectrum (computed once from the 12 s buffer), take the square root for an RMS gain, and multiply the buffer's peak-to-RMS ratio (measured once; typically around 4 for Gaussian-like noise at the 4σ level, which is my general knowledge) to estimate the peak. A conservative variant is `trim = min(1, 0.9 / (peakEstimate · max(volume curve)))`.
- **Exact option.** The buffer is only 12 s and loops. An `OfflineAudioContext` can render two loops through the target EQ and measure the true peak of the second loop in tens of milliseconds on desktop (mobile cost unmeasured). Debounce this after the slider stops, and use the analytic estimate while dragging. This gives a hard guarantee for the loop at that setting.

**Which do engineers recommend?** I found no source that addresses "continuous broadband noise generators" directly. The general pro-audio guidance is: gain-stage first (static attenuation / headroom), and use a limiter or saturator only for residual peaks. For noise sources specifically the above Bussgang reasoning says a soft clipper is much less objectionable than on tonal material, which supports using it as the last line of defence.

### Recommendation for this app
Graph (A2):

```
source → EQ (lowshelf → peaking → highshelf) → analyser → volumeGain → envelopeGain → shaper → destination
```

- Fold the static trim into `volumeGain`: target = `volumeCurve(x) · trim(EQ target)`, applied with `setTargetAtTime` using the same time constant as the EQ (about 40 ms) so the two move together. Add 1 dB of margin for the small mismatch between the two exponentials. When boosts increase, apply the trim change first (or use a slightly shorter τ for the trim).
- Put the `WaveShaperNode` **last** (after both gains) so the ceiling is relative to full scale, not to an internal level. Placing it before `volumeGain` would distort at low volumes for no reason. Knee 0.8, ceiling 0.9, `oversample = 'none'`.
- If measured peaks can exceed 1.0 at the shaper input, pre-scale: gain 0.5 before and 2 after, with the curve domain representing ±2. Otherwise the clamp makes the ceiling hard beyond ±1.
- Test case to automate: +12 dB low shelf and +12 dB high shelf at volume 0.5, 12 s buffer, expect no sample above 0.9 at the destination (measure via `OfflineAudioContext`).

**Confidence:** High on `WaveShaperNode` facts (MDN, WebKit source) and on the general gain-staging guidance. Medium on the recommended structure (my reasoning). Low-to-medium on peak/RMS numbers and on the claim that oversampling is unnecessary. Both need a listening and measurement check on real hardware.

### Sources (accessed 2026-12-01)
- MDN `WaveShaperNode`, `.curve`, `.oversample`: https://developer.mozilla.org/en-US/docs/Web/API/WaveShaperNode
- WebKit `WaveShaperDSPKernel.cpp` (via OpenJFX mirror; clamping, interpolation, latency, tail processing): https://github.com/openjdk/jfx/blob/master/modules/javafx.web/src/main/native/Source/WebCore/Modules/webaudio/WaveShaperDSPKernel.cpp
- Signalsmith Audio, "Warmer waveshapers": https://signalsmith-audio.co.uk/writing/2022/warm-distortion
- Aalto University, "Oversampling for Nonlinear Waveshaping: Choosing the Right Filters", 2019-05-31: https://aaltodoc.aalto.fi/server/api/core/bitstreams/5ba98d43-a250-43c3-84e4-854834a10db2/content
- ProSoundWeb, "Setting Sound System And Mixing Console Gain Staging", 2025-02-20: https://www.prosoundweb.com/setting-sound-system-and-mixing-console-gain-staging
- Yamaha Synth, "Audio 101: Gain Staging", 2020-12-04: https://yamahasynth.com/learn/news/audio-101-gain-staging
- Biamp, "Proper Gain Structure", 2023-08-25: https://audia-help.biamp.com/AUDIA/Proper_Gain_Structure.htm
- Nine-Band Listening Lab, "How to Use EQ Without Clipping", 2026-09-04 (secondary): https://ninebandbrewing.com/use-eq-without-clipping

---

## Q4. AudioContext states, interruptions and recovery

### Findings

**States and support.**
- `suspended`, `running`, `closed` are in the 2021 Recommendation. **`interrupted` is in Web Audio 1.1** (WD 2026-09-22), described as "cannot process audio until the interruption ends". The spec has a "Handling an interruption" section: the user agent queues a control message to interrupt, sets state to `interrupted`, and fires `statechange`; a context that was `suspended` when interrupted does **not** fire `statechange` ("for privacy reasons... e.g. when a phone call comes in or when the screen gets locked").
- MDN BCD (fetched 2026-11-28): `state: interrupted` is **Safari/iOS 9+**, **Chrome 136+** (Edge, Opera, Samsung and WebView mirror Chromium), **Firefox: not supported**. Unprefixed `AudioContext` is Safari 14.1+. The Chromium "Intent to Prototype" and a W3C TAG review request (2025-03-17) describe the Chrome work (Microsoft-led); WebKit stated support for the goal (WebKit standards-positions #410, 2024-10-04). The Chrome triggers are described as exclusive-audio access by another app, lid close, and the Audio Session API; I did not find a list of what actually triggers it in shipping Chrome (open question).
- MDN `state` page (last modified 2025-07-24): if `suspend()` is called while interrupted the state goes to `suspended`; if `resume()` is called on a `suspended` context during an interruption the state goes to `interrupted`; an interruption while `suspended` does not change the state. It also gives an iOS Safari example: if `state === 'interrupted'`, call `resume()` from the play handler (a user gesture).
- **`resume()` in the spec** (1.1): rejects with `InvalidStateError` if the document is not fully active or the context is `closed`. If the context is `suspended` and the control-thread state is `interrupted`, it sets state to `interrupted`, fires `statechange`, and **rejects with `InvalidStateError`**. The Chromium intent notes the interoperability risk: a rejected `resume()` can look like `closed` to code that does not know about `interrupted`, so "check the AudioContext state" and do not trust the promise alone.

**WebKit behaviour (read from WebKit's own layout test and bug reports).**
- WebKit test `audiocontext-state-interrupted.html` encodes these rules: (1) `resume()` while interrupted can stay pending and resolves after the interruption ends if the system flags it as "may resume playing"; (2) `resume()` while interrupted with no restrictions ends the interruption and resolves; (3) a running context that is interrupted does **not** return to `running` by itself when the interruption ends unless the system says it may resume: it lands in `suspended`; (4) `resume()` during an interruption that does not permit playback leaves the context `suspended` afterwards. So after Siri, alarms or calls the context may come back as `running` (automatic) or `suspended` (needs another `resume()`), depending on the system's resume hint.
- Bug reports (all WebKit, dated): `resume()` "does not work" on an interrupted iOS 17 context (273511, 2024-04-30, status NEW); iOS 17.5.1 regression, fix reported as `suspend()`+`resume()` on `visibilitychange` (276016, 2024-06-28; comment 2024-07-26); the context reads `running`, `currentTime` stops, silent, `suspend()`+`resume()` restores it (276687, 2024-07-16); a PWA stays silent after `resume()` in roughly one in ten returns (291892, 2025-04-22); `resume()` never settles after the browser is suspended to the background (281566, 2024-10-16); permanently muted after an incoming call in WKWebView (243727, 2022).
- **Gesture requirement.** A GitHub issue against a conferencing SDK (2026-06-30; iOS 18.7 and 26, Safari 26.6) reports that calling `AudioContext.resume()` on the interrupted state without a user gesture was "rejected by iOS with InvalidStateError". A Howler.js issue (2022-01-31, iOS 15) reports `resume()` failing with "InvalidStateError: Failed to start the audio device" while Siri is active. A 2026-02-26 blog says `resume()` "normally needs a user gesture on iOS" for recovery, so do it from a tap handler. These are secondary and partly old; none is a spec statement. Conclusion: the safest model is that **a `resume()` outside a gesture may succeed (after an auto-resumable interruption) but must not be relied on.**
- **`statechange` on iOS interruptions.** A 2017 SoundJS issue reports `webkitAudioContext.state` stuck on `interrupted` after a call, and that `blur`, `focus`, `pageshow` and `visibilitychange` were not fired when a call began or ended on iOS 10. That is old, but it fits the design: `statechange` is the only reliable notice. I found no primary source specifically for Bluetooth route changes; the spec has a separate `sinkchange` event for `setSinkId`, which is not an OS route notification.
- **Audio Session API (Safari 16.4+).** `navigator.audioSession.type` accepts `auto`, `playback`, `transient`, `transient-solo`, `ambient`, `play-and-record`. Under `auto`, an `AudioContext` defaults to `ambient`. WebKit staff (bug 237322, resolved CONFIGURATION CHANGED; comment 2024-09-25) say that ambient is muted by the iOS silent switch and the fix is `navigator.audioSession.type = 'playback'`. Another WebKit comment (bug 198277, 2022-02-08) says ambient audio is blocked once the app is no longer foreground. MDN says that when the session's state becomes `interrupted`, the browser automatically suspends the page's `AudioContext`s and resumes them when the state returns to `active`, and that `audioSession.state` has a `statechange` event. This may make recovery more automatic when the type is `playback`, but I could not find a primary statement that confirms it for Web Audio on a real device.

**Firefox differences (verified against Bugzilla).**
- No `interrupted` state. `statechange` and `resume()` otherwise follow the spec.
- Chromium non-compliance: new contexts skip `suspended` and go straight to `running` when allowed to start (Chromium 40140417, open since 2020; comment 2025-11-08 from a Mozilla engineer notes sites are starting to depend on it, citing Firefox Bug 1995366; comment 2025-12-12 says WPT `constructor-allowed-to-start` still fails only in Chromium). An older report on the same issue shows Chromium dispatching `suspended` twice in one suspend/resume sequence. So **write the `statechange` handler idempotently and read `ctx.state`.**
- Firefox history that may still matter for old versions: `resume()` promise left hanging in some paths (Bug 1604941, fixed Firefox 73); a suspended context resuming on a devtools breakpoint or `alert()` without `statechange` (Bugs 1375562 and 1816270, fixed in Firefox 68 and by Firefox 110 respectively).
- Firefox never releases the audio device for a running-but-silent `AudioContext`: Bug 1821102 / 1771179 (comment dated 2026-11-09 and "8 days ago" triage) shows that on macOS it holds a "prevent idle sleep" power assertion for as long as the context runs, silent or not; `suspend()` or `close()` releases it. **After a fade ends, call `ctx.suspend()`.**
- Timers: both Firefox and Chrome throttle background-tab timers (MDN Page Visibility: throttling after 30 s in Firefox, 10 s in Chrome; budget regenerates 10 ms/s) but exempt tabs playing audio. The Chrome blog adds that the exemption lasts only a few seconds after audio stops and that silent streams do not count. So when audio is silent or the context is suspended, assume the deadline timer may be late.
- Firefox Android: an audio-focus interruption (incoming call) currently pauses media elements (Bug 2060978, 2026-08-08). I did not find the Web Audio behaviour.

**Recommended recovery state machine (my design, from the above).**

```
wantPlaying: boolean (user intent, set by the Play button, cleared by Stop or the timer)
state of ctx.state: running | suspended | interrupted | closed

triggers: ctx 'statechange', document 'visibilitychange' (visible), window 'pageshow',
          window 'focus', first 'pointerdown'/'keydown' while recovery is pending

onTrigger():
  if !wantPlaying: return
  if ctx.state === 'running': verifyAdvancing(); return
  if ctx.state === 'closed': rebuild(); return
  tryResume()                       // single in-flight guard

tryResume():                        // backoff 0, 0.5, 1, 2, 4, 8 s, cap about 15 s, max about 8 tries
  race( ctx.resume(), timeout(1500) )  // the promise may hang or reject; never await it alone
  then recheck ctx.state; if still not running, schedule the next try
  after the last try: show "Tap to resume"; its handler calls ctx.resume() synchronously inside the gesture

verifyAdvancing():                  // Safari can say 'running' with currentTime stuck and silence
  sample ctx.currentTime now and after about 500 ms (wall clock); if it did not advance:
     suspend() then resume(); if still stuck, rebuild()

rebuild():                          // close old ctx, new AudioContext, same graph, reuse the same AudioBuffer
```

- On returning to `running`, ramp `envelopeGain` from 0 to its model value over 150–300 ms to hide the device-restart click (my suggestion).
- Do not call `suspend()` on `hidden` for this app (the user wants sound to continue); only recover.
- Keep slider and sleep-timer UI working while not running (Q2, Q6): apply final values directly and re-anchor on `running`.

### Recommendation for this app
Implement the state machine above as a small `AudioRecovery` module with injectable clock/timers so it can be tested in the existing node/browser tests with a fake context (statechange sequences from WebKit's test are a good script: interrupt, `resume()` pending, end without "may resume" → `suspended`). Set `navigator.audioSession.type = 'playback'` before the first `resume()` when the property exists (also fixes the silent-switch mute).

**Confidence:** High on spec text, support table and Firefox bugs. Medium on WebKit semantics (derived from its test file and bug reports, no device run). Low on whether a gesture is always needed after alarm, call, Siri and Bluetooth events; this must be tested on real devices (see open questions).

### Sources (accessed 2026-12-01)
- W3C Web Audio API 1.1 WD, 2026-09-22 (`AudioContextState`, `resume()`, §2.7 interruptions): https://www.w3.org/TR/webaudio-1.1
- MDN `BaseAudioContext.state`: https://developer.mozilla.org/en-US/docs/Web/API/BaseAudioContext/state
- MDN BCD `api/BaseAudioContext.json` (interrupted: Chrome 136, Safari 9, Firefox no), acquired 2026-11-28: https://raw.githubusercontent.com/mdn/browser-compat-data/main/api/BaseAudioContext.json
- Chromium blink-dev "Intent to Prototype: AudioContext Interrupted State": https://groups.google.com/a/chromium.org/g/blink-dev/c/GgSvU1BZZRU
- Microsoft Edge explainer: https://microsoftedge.github.io/MSEdgeExplainers/AudioContextInterruptedState/explainer.html
- W3C TAG design review #1069, 2025-03-17: https://lists.w3.org/Archives/Public/public-webapps-github/2025Mar/0325.html
- WebKit standards-positions #410, 2024-10-04: https://github.com/WebKit/standards-positions/issues/410
- WebKit layout test `audiocontext-state-interrupted.html`: https://github.com/WebKit/webkit/blob/main/LayoutTests/webaudio/audiocontext-state-interrupted.html
- WebKit bugs 273511, 276016, 276687, 281566, 291892, 243727, 231105, 237322, 198277: https://bugs.webkit.org/show_bug.cgi?id=273511 (and equivalents)
- Amazon Chime SDK issue #3238, 2026-06-30: https://github.com/aws/amazon-chime-sdk-js/issues/3238
- Howler.js issue #1559 (Siri), 2022-01-31: https://github.com/goldfire/howler.js/issues/1559
- SoundJS issue #264 (2017): https://github.com/CreateJS/SoundJS/issues/264
- Cotorano blog on iOS recovery, 2026-02-26 (secondary): https://bgm.cotorano.com/blog/ios-safari-audio-after-returning-to-app
- MDN Audio Session API and `AudioSession.state`: https://developer.mozilla.org/en-US/docs/Web/API/Audio_Session_API
- Chromium issue 40140417 (initial `suspended` skipped): https://issues.chromium.org/issues/40140417
- Mozilla Bugs 1604941, 1375562, 1816270, 1821102, 2060978: https://bugzilla.mozilla.org/show_bug.cgi?id=1821102 (and equivalents)
- MDN Page Visibility API (background throttling): https://developer.mozilla.org/en-US/docs/Web/API/Page_Visibility_API
- Chrome Developers, "Optimising an application for background": https://developer.chrome.com/blog/background_tabs

---

## Q5. Page lifecycle events and AudioContext suspension

### Findings
- `visibilitychange` fires on tab switch, minimise, navigation, close, and on mobile when switching apps; the transition to `hidden` is "the last event that's reliably observable by the page" (MDN). `pagehide` "is not reliably fired by browsers, especially on mobile". For example it does not fire at all if the user switches app and later kills the browser.
- **Observed ordering (a recent test write-up, Chrome 156 and Firefox 159, verified October 2026):** navigating away: `beforeunload`, `pagehide (persisted)`, `visibilitychange (hidden)`. Switching tabs and back: only `visibilitychange` hidden then visible. bfcache restore: Chrome fires `resume`, `visibilitychange (visible)`, `pageshow (persisted:true)`; Firefox fires the same without `resume`. Chrome also fires `freeze` after `pagehide` when the page is cached. This is a secondary source (an individual study site), consistent with the Chrome documentation.
- **`freeze` and `resume` (WICG Page Lifecycle):** Chromium only (Chrome 68+, Edge 79+); Firefox and Safari do not support them (Chrome docs; web.dev bfcache article, 2023-05-25; the October 2026 write-up says Firefox 159 has neither). In a frozen state timers and fetch callbacks do not run.
- **Mobile behaviour on iOS:** the SoundJS report (2017) and the WebKit bugs above suggest `visibilitychange` is the only dependable page event on iOS; Safari's behaviour on screen lock is that JavaScript does not run while locked (a Stack Overflow answer, low authority).
- **Relationship to AudioContext suspension:** none is guaranteed by the platform specs. Behaviour is per engine: Safari (macOS and iOS) may suspend or interrupt contexts when the page is hidden or the screen locks (WebKit 231105, fixed for macOS Safari in 2022-03; iOS follow-up 237878; bugs 276016 and 276687 describe the recovery trick of `suspend()`+`resume()` on `visibilitychange`). Chrome and Firefox generally keep audio running in hidden tabs when audible.
- I did not find whether a page with a live `AudioContext` is bfcache-eligible in Chrome or Safari (open question).

### Recommendation for this app
- Use `visibilitychange` (visible) and `pageshow` (any, check `persisted`) as recovery triggers, together with `focus` and `statechange`. Treat `pagehide` and `freeze`/`resume` as optional hints only. If you use `resume`/`freeze`, feature-detect (`'onfreeze' in document`).
- On `visibilitychange`→`hidden`, optionally stamp the wall-clock time for the sleep timer; do **not** suspend the context.
- On any wake trigger, run the A5 deadline check first, then recovery.

**Confidence:** High on `visibilitychange`/`pagehide` semantics and Chromium-only `freeze`/`resume`. Medium on observed event order (one secondary test). Low on iOS-specific event behaviour (old reports).

### Sources (accessed 2026-12-01)
- MDN Page Visibility API and `visibilitychange`, `pagehide`, `pageshow`: https://developer.mozilla.org/en-US/docs/Web/API/Document/visibilitychange_event
- Chrome for Developers, Page Lifecycle API: https://developer.chrome.com/docs/web-platform/page-lifecycle-api
- web.dev back/forward cache (2023-05-25): https://web.dev/articles/bfcache
- WICG Page Lifecycle: https://wicg.github.io/page-lifecycle and https://github.com/WICG/page-lifecycle
- "Which page lifecycle events can you rely on" (verified October 2026; secondary): https://learn.sachinmaurya.com/browser/navigation/page-lifecycle-events
- blink-dev intent "Update visibilityState before firing pagehide", 2020-09-22: https://groups.google.com/a/chromium.org/g/blink-dev/c/R7h6InVXzcI

---

## Q6. Long fades for sleep timers (1–5 minutes): curve shape and practice

### Findings
- **Why not linear amplitude.** A linear amplitude ramp 1→0 loses only −0.9 dB in the first 10 %, −6 dB at 50 %, −20 dB at 90 % and −40 dB at 99 %. Most of the audible change is crammed into the last tenth, which is the opposite of a gentle sleep fade. Miller Puckette's *Theory and Technique of Electronic Music* makes the same point for fade-ins: a linear ramp is mostly imperceptible then abrupt, a pure exponential (linear in dB) spends too long in the inaudible region, and "a scale in between" (his example is a quartic) is what works.
- **Linear in dB (exponential gain).** Sound engineers call this the natural-sounding fade because it mimics natural decay (Audacity manual, Sage Audio, Live365, an academic fade-shape paper, 2018). Its weakness is the floor: if the ramp ends at −60 dB relative to the starting level, then once the level falls below the room's noise floor the listener hears silence long before the end, so the "fade" feels shorter than configured. A fade from a typical quiet level (already tens of dB below full scale) to −60 dB relative is wasteful.
- **Linear in perceived loudness (my derivation, medium-low confidence).** Loudness roughly doubles per +10 dB (Stevens-style), so `N ∝ amplitude^0.6`. Setting loudness to fall linearly from 1 to 0 gives `g(t) = (1 − t)^(1/0.6) ≈ (1 − t)^1.66`: −10 dB at the midpoint (half as loud), reaches exact zero at t = 1 with zero slope, and needs no floor or special-casing of zero. It is close to a "quadratic ease-out" and sits between linear and dB-linear. The 0.6 exponent follows from the "perceived loudness ≈ 2^(dB/10)" approximation quoted by FrequencyDetector (secondary). The law fails near hearing threshold and varies with level and spectrum, so treat it as a good default, not a truth.
- **Practice in sleep apps and related material (secondary, anecdotal):** a Flutter tutorial (2026-11-17) fades over the last minute with a periodic timer; an F-Droid noise app (Sleep Noise) fades through the final minute because an abrupt stop wakes light sleepers; Lull's guide (undated) says "a slow, gradual fade over several minutes" is not noticed, whereas an abrupt end is a contrast event; a white-noise app repo documents a fade over the second half of the timer, up to 20 minutes, and slider squared; Roon fades "whenever possible". A 2026 smart-pillow design study (ACM TEI, 2026-03-07; small workshop) records participants asking for a gradual shutdown, one suggesting a user-set fade such as half an hour, another suggesting not going to absolute silence but to low noise. A browser sleep-timer write-up (2026-11-19) bakes the fade into the asset (logarithmic with a decibel taper) specifically so no JavaScript has to run at the deadline on iOS, and a React Native write-up (2026-07-14) notes wall-clock `setInterval` fades drift and cannot run when the screen is locked. None of these is a controlled study; the "abrupt stop wakes you" claim is plausible but I found no strong evidence for it.
- **Implementation gotchas that follow from Q1/Q4:** `AudioContext.currentTime` stops when the context is suspended or interrupted, so an audio-clock fade stalls (Q4). `setValueCurveAtTime` is awkward to cancel in Firefox (Q1). Exponential ramps cannot target zero (Q1).

### Recommendation for this app (A5)
- Keep the fade on `envelopeGain`. Precompute breakpoints at 1 s spacing for a fade of length D (D from 10 s to 300 s), so at most about 300 events: `g_i = f(i/D)`. Schedule `setValueAtTime(g_0, t0)` then `linearRampToValueAtTime(g_i, t0 + i)` per step, finishing with `setValueAtTime(0, t0 + D)`.
- Default curve `f(u) = (1 − u)^1.66`. Provide the dB-linear alternative `f(u) = 10^((−48·u)/20)` for `u < 0.97`, then a linear tail to zero over the last 3 %. Choose by ear (open question). Do not make the shape user-configurable at first.
- Add a short slow-start easing so the first seconds are essentially flat (for example multiply the exponent argument by `smoothstep(u)`), or let the fade start with an anchored plateau.
- Audio-thread ending: after the last ramp, also call `source.stop(t0 + D + 0.1)` or leave the source running and set `envelopeGain` to 0. The silent end then needs no JS. When JS next runs (any wake trigger), call `ctx.suspend()` to release the device (Firefox keeps a silent running context alive; Q4).
- **Wall-clock guard:** store `deadlineWall = Date.now() + remainingMs` at scheduling time. On every wake trigger, on `statechange` and from a coarse timer (every 1–5 s), compute `now = Date.now()`. If `now ≥ deadlineWall`: end quickly (200–500 ms ramp to 0 from the model value, then suspend). If the fade should have started but the audio clock stalled: re-anchor by computing `u = 1 − (deadlineWall − now)/D_ms`, set the envelope to `f(u)` (with `interrupt()` from Q1) and schedule the remaining segments. Use `Date.now()` for the deadline because `performance.now()` may not advance during device sleep on some platforms (unverified; see open questions). Beware that a user changing the system clock moves `Date.now()`; clamp implausible jumps (for example more than D + 10 min) and prefer failing silent.
- Do not rely on `setTimeout` for the deadline while the screen is locked or the context is suspended: timers are throttled (Q4) and on iOS JS may not run at all (Q5). Because the audio clock does the ending whenever the context is running, the timer only needs to catch the stalled-clock case.

**Confidence:** High on the engineering constraints (spec/MDN). Medium on "linear amplitude is a poor fade shape" (agreement across sources). Low-to-medium on the specific `(1 − t)^1.66` curve and the 48 dB floor; they need a listening test at real sleep volumes.

### Sources (accessed 2026-12-01)
- Puckette, *Theory and Technique of Electronic Music*, "Linear and Curved Amplitude Shapes": https://msp.ucsd.edu/techniques/latest/book-html/node60.html
- Audacity manual, "Fade and Crossfade": https://manual.audacityteam.org/man/fade_and_crossfade.html
- Fade-out shape paper, 2018-10-04: https://bibliotekanauki.pl/articles/117878.pdf
- Sage Audio, "How to create fades during mastering": https://www.sageaudio.com/articles/how-to-create-fades-during-mastering
- FrequencyDetector, "Volume Percentage Calculator" (Stevens-style 2^(dB/10) approximation): https://frequencydetector.com/volume-percentage-calculator
- Flutter sleep-sounds tutorial, 2026-11-17: https://dev.to/uzairxdev/build-a-sleep-sounds-app-in-flutter-4l9
- Sleep Noise on F-Droid: https://uniqx.gitlab.io/fdroid-website/en/packages/com.jjrapps.sleepnoise
- Lull guide, "Sleep timer that fades out" (undated, marketing): https://lull-app-seven.vercel.app/guides/sleep-timer-fade-out
- White-noise app health notes (repository doc): https://github.com/johnpranoy7/white-noise/blob/main/docs/HEALTH.md
- ACM TEI 2026 smart pillow study, 2026-03-07: https://dl.acm.org/doi/10.1145/3731459.3773310
- Browser sleep timer baked into AAC, 2026-11-19: https://dev.to/hushbell/a-browser-sleep-timer-with-the-fade-baked-into-aac-25ei
- React Native sleep timer write-up, 2026-07-14: https://rorklab.net/en/articles/rork-dev/rork-sleep-timer-audio-fade-playback-position-driven
- Roon sleep timer help: https://help.roonlabs.com/portal/en/kb/articles/sleep-timer

---

## Q7. Perceptual volume slider: x², x³ or dB mapping

### Findings
| Mapping | 0.1 | 0.25 | 0.5 | 0.75 | 1.0 | Notes |
|---|---|---|---|---|---|---|
| linear | −20 dB | −12 dB | −6 dB | −2.5 dB | 0 | too front-loaded (all the action is near the bottom) |
| x² | −40 dB | −24 dB | −12 dB | −5 dB | 0 | cheap; used in at least one sleep-noise app (squared before the gain); about a 40 dB-per-decade slider |
| x³ | −60 dB | −36 dB | −18 dB | −7.5 dB | 0 | approximates a 50 dB exponential per Dr Lex's table; RobotPlanet recommends `x³ · 3.162` |
| x⁴ | −80 dB | −48 dB | −24 dB | −10 dB | 0 | approximates a 60 dB exponential (Dr Lex) |
| dB-linear, −50 dB floor | −45 | −37.5 | −25 | −12.5 | 0 | even steps; needs a special case for 0 |

(Values computed by me from the formulas.)

- Dr Lex (programming volume controls): perceived loudness is logarithmic; a slider should be exponential with an assumed usable range of 50–60 dB for consumer gear (30 dB(A) quiet to about 90 dB(A)); `y = a·exp(b·x)` with a = 1/1000, b = 6.908 for 60 dB; x³ approximates the 50 dB curve and x⁴ the 60 dB one; add a roll-off so 0 means true silence; keyboard or button steps should be 1–3 dB.
- RobotPlanet: amplitude = position³ (times 3.162 if you want +10 dB headroom).
- Discord's open-source `perceptual` library uses a dB-linear mapping with a default 50 dB range (50 % → about −25 dB; 0.5 → amplitude 0.056) and a separate boost range.
- Microsoft's Win32 "audio-tapered volume controls" documentation: each slider step should change perceived loudness by about the same amount; perceived loudness varies roughly linearly with log power.
- Rule of thumb for what "half as loud" means is about −10 dB (FrequencyDetector, Stevens-style); so 0.5 on x² (−12 dB) is about "half", on x³ (−18 dB) about "a third", on dB-linear 50 dB (−25 dB) about "a fifth". Which feels right depends on the speaker's absolute level, which a web app cannot know.

### Recommendation for this app (A6)
- Use `gain = x³` as the default mapping. It needs no special case at 0, is trivial to invert, is a documented approximation of a 50 dB exponential, and matches the common practice cited above.
- If the UI will show decibel values or you want perfectly even steps, use dB-linear with a floor of −50 dB and a short linear roll-off to zero below about 3 % of travel.
- Because this is a quiet-listening app, check that the bottom 10 % (−60 dB or below with x³) is not a dead zone on real speakers; if it is, raise the floor (dB-linear at −45 dB) or use x² for the bottom range.
- Migrate stored volumes (which are currently linear gains `g`): `x = g^(1/3)` so loudness is preserved on first load. For example a stored 0.5 becomes 0.794, not 0.5.
- Keep the fade (A5) on `envelopeGain`, so the volume curve and fade curve compose independently: output gain = `volumeCurve(x) · trim · envelope`.
- Drive volume with `setTargetAtTime` (τ = 20 ms) as in Q2.

**Confidence:** High that linear is wrong and that x³-ish exponentials are standard. Medium on the exact exponent for this app (depends on playback hardware).

### Sources (accessed 2026-12-01)
- Dr Lex, "Programming Volume Controls": https://www.dr-lex.be/info-stuff/volumecontrols.html
- RobotPlanet, "Audio User Interface Design": https://www.robotplanet.dk/audio/audio_gui_design
- Discord `perceptual` (README, 2021-10-22): https://github.com/discord/perceptual
- Microsoft Learn, "Audio-Tapered Volume Controls": https://learn.microsoft.com/en-us/windows/win32/coreaudio/audio-tapered-volume-controls
- FrequencyDetector volume calculator: https://frequencydetector.com/volume-percentage-calculator
- David Cordero, "Logarithmic Volume Control", 2021-10-18: https://dcordero.me/posts/logarithmic_volume_control.html

---

## Open questions needing a real device

Run these on at least one iPhone (note iOS version; ideally an older and a current one, Safari tab and a home-screen app), one Android phone (Chrome and Firefox), and desktop Chrome, Firefox and Safari. Log `ctx.state`, `ctx.currentTime`, every `statechange` with a timestamp, whether `resume()` resolved, rejected or hung (and after how long), and whether sound was actually audible.

1. **iOS interruptions, one by one:** alarm firing and dismissed, alarm snoozed, incoming call declined, call answered and ended, Siri invoked, Bluetooth headset connected and disconnected mid-play, wired headphones unplugged, screen lock then unlock. For each: the `statechange` sequence, the final state (`running` or `suspended`), and whether `resume()` succeeds **without** a user gesture.
2. Does setting `navigator.audioSession.type = 'playback'` change any of the above (auto-recovery, the silent-switch behaviour, `interrupted` vs `suspended` outcomes)? Does `audioSession.state` fire `statechange` alongside the context's `interrupted`?
3. How often does "state says `running`, `currentTime` stuck or silent" occur (WebKit 276687, 276016, 291892), and does `suspend()`+`resume()` cure it without a gesture? Does it need a context rebuild?
4. Safari tab versus installed home-screen app differences in all of the above.
5. Does the screen-on-but-backgrounded case matter (user opens another app while the screen stays on)? What does the context do? Is JS timer throttling severe enough to delay the wall-clock guard?
6. Chrome 136+: what actually produces `interrupted` on Android (phone call, audio focus) and on desktop (Windows exclusive-mode apps, lid close)? Does `resume()` reject while the interruption is live?
7. Firefox desktop and Android: does the context follow a default-device change (Bluetooth connect/disconnect) and fire `statechange`? Does `resume()` settle promptly after a call on Android?
8. In-flight `cancelScheduledValues`: on each engine, does the value jump back or hold? How far does `.value` lag the audible position? Does `cancelAndHoldAtTime` followed by `setValueAtTime` behave identically to the fallback?
9. Biquad smoothing: audibility of steps on fast full-range slider sweeps with and without `setTargetAtTime`; CPU on an older iPhone during a drag (per-sample coefficient updates ×3 filters); any NaN/silence after extreme sweeps; Firefox's internal filter structure and per-sample behaviour.
10. Measured peaks: true post-EQ peak of the generated 12 s buffer at +12 dB low shelf, +12 dB high shelf, and both, with and without trim; effect of `oversample` `'none'`/`'2x'` on CPU and the top-octave response; any audible difference with the shaper in circuit.
11. Fade listening test at real sleep volumes for 10 s, 60 s and 5 min: linear, `(1 − t)^1.66`, and dB-linear with a floor of −45 dB. Is the end perceived as an abrupt event? Does the dB-linear floor feel like "silence arrives early"?
12. `performance.now()` versus `Date.now()` across screen lock and device sleep on iOS and Android (does either skip?), and how late a `setTimeout` fires with the screen locked and a suspended or interrupted context.
13. Does a page with a running or suspended `AudioContext` enter the bfcache in Chrome and Safari, and what does `pageshow` with `persisted: true` look like for the context?
14. Reusing an `AudioBuffer` in a new `AudioContext` after a rebuild (same and different sample rates), including the time to rebuild on a slow phone.
