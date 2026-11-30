# A2 round-two audio evidence

PR #72 follow-up, implemented on local branch `codex/a2-pre-shaper-headroom`
directly above `4d9eb58e0868fd00c0d65028936bbc709b673642`. The campaign lead
owns independent review and the PR fast-forward. The comparison uses Chromium
151.0.7922.34 on an AMD Ryzen 9 5900X with Node 26.13.1.

## Settled EQ corners

The product graph rendered 13 seconds at 48 kHz for each combination. The
first channel captures the shaper output and the second taps the transport
output immediately before the shaper. The candidate's second channel is
multiplied by two to report original signal units. Each colour runs in a fresh Chromium process to release offline rendering
buffers between colours. The scan covers seeds 1, 2
and 3, all six colours, three listening volumes and all 26 non-flat
combinations of −12, 0 and +12 dB. Each row below covers 78 renders. EQ is
shown as bass/mid/treble in dB, with the worst seed in parentheses.

| Colour | Volume | Before EQ (seed) | Before peak | Before >1 | After EQ (seed) | After peak | After >1 |
| --- | ---: | --- | ---: | ---: | --- | ---: | ---: |
| brown | 0.22 | +12/+12/+12 (1) | 0.653 | 0 | +12/+12/+12 (1) | 0.653 | 0 |
| brown | 0.5 | +12/0/+12 (3) | 1.009 | 2 | +12/+12/+12 (3) | 0.712 | 0 |
| brown | 1 | +12/0/+12 (3) | 1.037 | 3 | +12/+12/+12 (1) | 0.826 | 0 |
| pink | 0.22 | +12/+12/+12 (2) | 0.659 | 0 | +12/+12/+12 (2) | 0.659 | 0 |
| pink | 0.5 | +12/-12/+12 (3) | 0.872 | 0 | +12/+12/0 (2) | 0.750 | 0 |
| pink | 1 | -12/+12/-12 (2) | 1.015 | 1 | +12/+12/0 (2) | 0.829 | 0 |
| white | 0.22 | +12/-12/+12 (3) | 0.663 | 0 | +12/-12/+12 (3) | 0.531 | 0 |
| white | 0.5 | +12/-12/+12 (3) | 1.383 | 27 | +12/+12/0 (2) | 0.642 | 0 |
| white | 1 | +12/-12/+12 (3) | 1.383 | 43 | -12/+12/0 (3) | 0.714 | 0 |
| green | 0.22 | +12/+12/+12 (3) | 0.376 | 0 | +12/+12/+12 (3) | 0.376 | 0 |
| green | 0.5 | +12/+12/+12 (3) | 0.831 | 0 | +12/+12/0 (3) | 0.741 | 0 |
| green | 1 | 0/+12/-12 (1) | 0.912 | 0 | +12/+12/0 (3) | 0.741 | 0 |
| fan | 0.22 | +12/+12/+12 (1) | 0.663 | 0 | +12/+12/+12 (1) | 0.663 | 0 |
| fan | 0.5 | +12/+12/+12 (3) | 0.816 | 0 | +12/+12/+12 (2) | 0.759 | 0 |
| fan | 1 | 0/+12/+12 (2) | 0.935 | 0 | +12/+12/+12 (1) | 0.854 | 0 |
| rain | 0.22 | +12/+12/+12 (1) | 0.428 | 0 | +12/+12/+12 (1) | 0.428 | 0 |
| rain | 0.5 | +12/+12/0 (1) | 0.854 | 0 | +12/+12/+12 (2) | 0.717 | 0 |
| rain | 1 | +12/-12/+12 (3) | 0.962 | 0 | +12/+12/+12 (2) | 0.717 | 0 |

The highest peak in 1,404 non-flat renders fell from 1.383198 to 0.854103.
Seeded renders with a sample above 1.0 fell from 76 to zero. All 54 separate
flat controls had unity trim on both builds. The brown full-volume control
also exercised the shaper above its knee. The
[full corner table](eq-round2-corners.csv) includes pre-shaper peak,
destination peak and trim for each seed and setting, including the flat
controls.

## Transition bound and mutation control

The focused tests render brown bass, green mid and white treble at 0.5 and 1
using seeds 1, 2 and 3. They test both directions between −12 and +12 dB and
between 0 and +12 dB. The reference is the larger pre-shaper peak from the two
settled EQ renders over the matching slice. On the candidate all 72
transitions stayed within +0.5 dB, with a maximum excess of 0.000 dB.

A temporary archive copy of the candidate replaced
`trim < eqTrim ? TRIM_ATTACK_S : timeConstant` with `timeConstant` in
`updateListeningGain`. The focused Chromium command exited 1, failing all
three registered cases. The probe found 23 of 72 transitions above +0.5 dB,
with a worst excess of +8.318 dB for white treble 0 → +12 dB at volume 1,
seed 3. The temporary copy was restored after the probe. The
[raw probe output](eq-round2-probe-output.txt) includes all transition deltas
and the failing test diagnostics.

## Play preparation and matched transport

Play preparation is the interval from entering `createBuffer()` to entering
`AudioBufferSourceNode.start()`. Each build used 36 matching offline
preparations at 48 kHz. Each colour used seeds 1–3 at flat EQ and volume 0.22,
then again with all bands at +12 dB and volume 1.

| Build | Median overall | Median flat | Median +12 dB |
| --- | ---: | ---: | ---: |
| Earlier A2 `632017b` | 10.90 ms | 12.25 ms | 10.30 ms |
| Round-one head `4d9eb58` | 18.45 ms | 19.45 ms | 17.70 ms |
| Round-two candidate | 17.50 ms | 18.70 ms | 16.55 ms |

The earlier investigation measured roughly 8 and 16 ms for the first two
builds. These measurements describe this host. The candidate retains a
preparation cost above the earlier A2 build. The intermediate round-two
model with four FFT windows measured 20.60 ms median. Using two windows
reduced preparation time in this run and met the corner and transition gates.

On the P5-based integration, deferring the FFT until EQ is non-flat reduced
median flat-EQ Play preparation from 19.45 to 14.50 ms. Overall median fell
from 18.70 to 15.20 ms. This comparison alternated the eager and deferred
versions three times, with 108 preparations per version. The measured
preparation time remains above the roughly 8 ms target.

- **p2.** Replacement started at zero transport output with and without a
  volume nudge on both builds. Settled effective gains were 0.22 and 0.23.
- **p3.** Both builds dipped and recovered after the injected 0, 60, 150 and
  400 ms preparation stalls. The deterministic lifecycle test verifies the
  exact 250 ms anchor-to-end ramp.
- **p5.** The seeded raw-filter control produced identical reports, including
  peaks above 1.0 with strong boosts. The corner scan exercises the product
  trim and shaper.
- **p7.** A nudge during initial fade-in preserved the ramp on both builds.
  Invalid stored values resolved to 0.22 and a stored zero remained zero.

Transport probes p2, p3 and p7 divide out the shaper input pre-scale when
reporting effective gain. The [raw output](eq-round2-probe-output.txt)
contains measurements from both builds. The
[buffer comparison](buffer-equivalence.mjs) verified 54 byte-identical
buffers at 44.1, 48 and 96 kHz and checked in-loop peak and RMS against a
reference scan. The seeded checks cover Chromium's audio graph. Other engines,
random sequences and physical playback remain outside the measured set.

## Local verification

`npm ci` completed. `npm run check` passed ESLint, all 30 lifecycle tests
and all 74 Chromium and Node runner cases. The focused corner and transition
cases also passed on the candidate. The staged change passed
`git diff --cached --check`.

## Reproduce

From the candidate checkout, install the locked development dependencies
with `npm ci`. The matched baseline uses a clean archive of the pinned
commit and the current browser instrumentation. The baseline scale is 1.

```sh
probes=.codex/evidence/2026-11-30/audio
base=$(mktemp -d)
legacy=$(mktemp -d)
git archive 4d9eb58 | tar -x -C "$base"
git archive 632017b | tar -x -C "$legacy"
cp tests/cases/audio.mjs "$base/tests/cases/audio.mjs"
cp tests/cases/audio.mjs "$legacy/tests/cases/audio.mjs"

npm run check
git diff --check
node tests/run.mjs --filter='EQ steps'
node "$probes/buffer-equivalence.mjs" "$base"
node "$probes/eq-round2.mjs" steps
node "$probes/eq-round2.mjs" corners
AUDIO_PROBE_ROOT="$base" AUDIO_PROBE_SCALE=1 node "$probes/eq-round2.mjs" corners
for root in "$legacy" "$base"; do
  AUDIO_PROBE_ROOT="$root" AUDIO_PROBE_SCALE=1 node "$probes/eq-round2.mjs" timing
done
node "$probes/eq-round2.mjs" timing
for probe in p2 p3 p5 p7; do
  AUDIO_PROBE_ROOT="$base" AUDIO_PROBE_SCALE=1 node "$probes/$probe.mjs"
  node "$probes/$probe.mjs"
done
```

The candidate corner and step probes exit 0. The baseline corner probe exits
1 because its non-flat peaks exceed the threshold. To reproduce the mutation
check, make the single substitution described above in a disposable copy,
then run `node tests/run.mjs --filter='EQ steps'` with the candidate's
dependencies available.
