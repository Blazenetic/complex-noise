# A3 interruption recovery evidence

Campaign 3 A3 covers AUD-1 and FF-1. The baseline is `c769f491` on `main`.
The implementation branch is `codex/a3-interruption-recovery`.

## Matched Chromium probe

Run `node .codex/evidence/2026-11-30/audio/p8.mjs`. Set
`AUDIO_PROBE_ROOT` to an extracted baseline checkout to serve the baseline
from the same probe and browser. Both runs used the locked Playwright
Chromium 151.0.7922.34 in headless mode at 390 × 844.

| Observation | Baseline | A3 |
| --- | --- | --- |
| State 3 s after visible-page suspension | Suspended | Running |
| Status | Audio interrupted · pause and play to retry | Brown noise playing |
| Calls in the hung-resume scenario | 1 | 2 |
| State after the hung-resume observation | Suspended | Running |
| Source starts throughout both scenarios | 1 | 1 |

The second scenario installs a hung first resume before suspending, then sends
two visibility hints 100 ms apart. A3 coalesces the hints and retries after
the first attempt times out. The probe uses `AudioContext.suspend()` and a
promise that never settles. It observes browser state and source starts.

A separate Chromium check held the original context's `currentTime` getter
constant and dispatched `pageshow`. The old context closed and the replacement
clock advanced to 0.512 s. Both native source starts used the same
`AudioBuffer` object.

## Firefox FF-1

The original filtered test failed in Playwright Firefox 153.0. An instrumented
baseline run sampled `isPlaying: false`, `status: Ready` and 0 ms remaining
after the click. The trace showed `context-created` 5 ms before that sample and
the sole `source-start` 11 ms after it. The later sample read 3,599,948 ms.
The first Play was still waiting for the native context when the test took its
baseline. The timer armed at first source start.

The regression now waits for initial playback, requires a positive countdown
and bounds the absolute deadline using wall-clock reads around each sample.
These bounds accommodate browser clock granularity around the read and still
detect a reset to a full duration after recovery.

Before Q4 added browser selection, both focused recovery cases passed five
repeats in Chromium and five in Firefox. That historical Firefox run used an
extracted checkout with Firefox selected locally and the Chromium launch flags
removed. Use the Q4 command below for current runs.

## Review follow-up

The matched p8 run used the reviewed head `ab1123a` and the follow-up rebased
on `aa1a193`. Both candidates returned to running after visible suspension
and a hung resume, with two resume calls in the hung case and one source
start throughout. The Chromium probe observes the context and app state.

The lifecycle suite also checks a hung Play after Pause, a suspect running
context, two clock observations before a suspend/resume attempt, and a 200 ms
anchored fade on return. It advances a fake wall clock through a 20 s
interruption, the active retry budget, passive expiry and an explicit Stop.
A closed-context Play retry preserves the same buffer and original deadline
even after a failed rebuild. Passive recovery keeps the graph muted and releases
the wake lock. Its next resume check follows a native state change.

The Firefox quarantine was removed. With Q4 on main, use
`BROWSER=firefox node tests/run.mjs --filter=recovery --repeat=5`. Both audio
recovery cases passed all five repeats with four workers. The existing storage
case selected by the same filter also passed five repeats.

## Overdue retry and wake lock

The next follow-up rebases onto `2e288f5`. The new lifecycle regression
advances only the wall clock by 61 s, then delivers the native running event
before the overdue backoff callback. The prior code left playback stopped.
The follow-up confirms a moving clock, preserves the deadline and ramps the
same source from zero over 200 ms. A separate regression delivers a wake lock
after interruption and verifies release until playback is confirmed again.

The matched p8 result still shows one source start and two resume calls in
the hung-resume case. W1's WebKit run used the pre-A3 timer assertion, which
could capture a zero countdown before initial Play completed. On A3's
round-two head, both cases passed in Ubuntu WebKit with the updated assertion.
The cases remain enabled on all three engines.

## Slow user-initiated Play

Ubuntu Firefox on `fe027ce` had 76 passes, four skips and seven failures.
Several cases reported a resume timeout on initial Play. Main had 81 passes,
five skips and zero failures. Ubuntu WebKit on `fe027ce` had 86 passes, one
skip and zero failures.

Explicit Play now shows a starting status after one second and gives the
native device up to ten seconds to report running. Background retries keep
the 1.5-second budget. Lifecycle tests exercise a three-second promise
resolution, a running event after four seconds with a hung promise, and an
audio clock that starts after the first full check. All three use the
original context and the normal start fade. The first two also verify that
the wake lock is requested only after playback starts.

The recovery browser fixtures keep Still Field enabled, as on main.

## Acceptance boundary

Deterministic lifecycle tests cover cancellation, expiry, bounded retries,
wake-lock release and same-buffer rebuild with current gain and EQ. Browser
checks cover simulated interruptions and a trusted recovery gesture. Real
alarm, call, Bluetooth route changes and overnight playback remain device
acceptance work. Independent Claude review belongs to the liaison.
