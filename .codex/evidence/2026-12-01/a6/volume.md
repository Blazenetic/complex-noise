# A6 cubic volume validation

Campaign 4 A6 uses the liaison's cubic mapping decision and the inverse cube-root
migration in research Q7. The comparison base is
`1447366d44c04162decc901a9f476c91d0652911`. The delivery branch is
`codex/a6-perceptual-volume`.

## First Play on Chromium

The baseline and candidate used the same live Playwright probe. It seeded the
legacy key, reloaded, captured the native gain nodes, clicked Play and read the
listening gain after the engine published playback. EQ was flat.

| Legacy value | Baseline range | Cubic range | Linear gain in both | Listening AudioParam in both |
| --- | ---: | ---: | ---: | ---: |
| Missing or invalid | 0.22 | 0.60 | 0.22 | 0.10999999940395355 |
| 0 | 0 | 0 | 0 | 0 |
| 0.22 | 0.22 | 0.60 | 0.22 | 0.10999999940395355 |
| 0.5 | 0.50 | 0.79 | 0.5 | 0.25 |
| 1 | 1 | 1 | 1 | 0.5 |

The browser tests drive the live range to 0.50 and verify linear gain 0.125,
its native listening stage and the ARIA position. They also cover repeated
reloads, quota failure during migration and subsequent saves, retry after
storage recovers, and blocked storage.

## EQ and level comparison

The Chromium probe called the existing `renderEqGraph` fixture with brown
noise, seed 1 and a 48 kHz offline context. At each linear gain, the pre-shaper
and output peaks and trim matched exactly between base and candidate.
The largest post-shaper RMS difference was 0.000083 dB.

| Linear gain | EQ low/mid/high (dB) | Pre-shaper peak | Output peak | Trim |
| ---: | --- | ---: | ---: | ---: |
| 0.22 | 0/0/0 | 0.199808 | 0.199808 | 1 |
| 0.125 | +12/+12/+12 | 0.370945 | 0.370945 | 1 |
| 0.5 | +12/0/0 | 0.562680 | 0.562680 | 0.475204 |
| 1 | +12/+12/+12 | 0.823348 | 0.821001 | 0.277450 |

The lifecycle fixture verifies that half slider travel reaches the same
boosted EQ target as the linear API at 0.125. It also verifies that full
travel engages trim with those boosts and that the transport automation
events are identical after the slider and EQ changes.

## Initial local gates

- `npm ci` installed the locked development tools.
- `node --test --test-name-pattern='volume|trim|headroom' tests/audio-lifecycle.mjs`
  passed all 7 selected cases.
- `node tests/run.mjs --filter=volume` and
  `node tests/run.mjs --filter='dragging a slider'` passed all 4 selected cases
  on Chromium and again with `--browser=firefox`.
- `npm run check` passed the cache and lint checks, 52 audio lifecycle tests
  and 94 suite cases under the Chromium selection. Both test runs reported zero
  skips and failures.
- `npm run sw:version -- --write` generated `73129bbf191d` for 40 cached files.
- `python3 -B scripts/test-package-pages.py` passed all 10 cases, and
  `python3 scripts/package-pages.py . <temp>/site` validated 42 Pages files.
- `git diff --check` passed.

The lead owns CI verification and the liaison owns independent review before
acceptance. Device listening was outside this validation, which used native
headless browser audio and deterministic graph fixtures.

## Two-version storage follow-up

The review follow-up is based on `e66f890`. A Playwright fixture served that
pre-A6 build and the candidate under two paths on the same origin. The
candidate saved through the real range input and the legacy build then
played from the shared storage.

| Candidate slider | Legacy first-Play engine gain | Legacy listening AudioParam |
| ---: | ---: | ---: |
| 0.20 | 0.008000000000000002 | 0.004000000189989805 |
| 0 (mute) | 0 | 0 |

Chromium and Firefox both produced these values. In each case the older
tab then wrote 0.6 and the candidate repaired the shared gain to the
quieter value, preserving it on reload. The committed cases also check
a quieter legacy write, a matched update from a new tab, invalid values,
partial saves and idempotent reloads. WebKit's cube root of 0.125 is one
floating-point step below 0.5, so the test checks its numeric equivalence.
