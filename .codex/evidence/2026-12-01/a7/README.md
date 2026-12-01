# A7 sample-rate evidence

Campaign 4, AUD-6. Baseline `835714a023940d35ce91608907672c99d81ab0f6`.

Run the same probe from the candidate checkout against both trees.

```sh
baseline=$(mktemp -d)
git archive 835714a package.json js | tar -x -C "$baseline"
node .codex/evidence/2026-11-30/audio/p4.mjs "$baseline" > /tmp/a7-baseline.json
node .codex/evidence/2026-11-30/audio/p4.mjs > /tmp/a7-candidate.json
```

The probe uses seeds 1, 42 and 20261130, with 12-second buffers at 44.1, 48
and 96 kHz. It integrates Hann-windowed power in octave bands from 25 Hz
to 12.8 kHz and reports analogue A-weighted power. The browser also checks
colour matching with the app's existing digital weighting.

All six 48 kHz buffers matched the baseline byte for byte for each of the
three seeds. The 44.1 kHz column compares the candidate with the old build
at the same rate. The 96 kHz drift columns compare with 48 kHz in the same
build. The largest absolute A-weighted drift at 96 kHz fell from 2.98 dB to
0.19 dB.

| Colour | 44.1 kHz change, A-weighted | 96 kHz drift, A-weighted before → after | 96 kHz largest octave drift after | 96 kHz raw peak after |
| --- | ---: | ---: | ---: | ---: |
| Brown | +0.31 dB | +2.32 → -0.04 dB | 0.46 dB | 1.0278 |
| Pink | +0.03 dB | +0.03 → -0.18 dB | 0.56 dB | 0.9397 |
| White | -0.37 dB | -2.82 → +0.19 dB | 0.46 dB | 0.7071 |
| Green | -0.37 dB | -2.98 → +0.03 dB | 0.84 dB | 0.6507 |
| Fan | +0.04 dB | +0.15 → -0.13 dB | 0.91 dB | 0.9027 |
| Rain | -0.21 dB | -1.16 → +0.01 dB | 0.70 dB | 0.6730 |

White keeps its original 0.5 gain at 48 kHz and caps raw gain at about
0.7071 from 96 kHz upward. Its in-band density can fall above 96 kHz.
The Kellet near-Nyquist terms remain tied to the digital band edge.
At 96 kHz, raw RMS rose about 0.18 dB for pink and 0.36 dB for fan against
the old build at that rate. Relative to the new 48 kHz reference, pink is
+0.23 dB and fan is −0.01 dB in raw RMS, with A-weighted shifts of −0.18
and −0.13 dB respectively.

The brown seed set includes a raw peak above 1.0 at 96 kHz. It reaches the
existing output shaper with unity trim at flat EQ. The generator timing
includes the fill and seam pass, excluding audio graph setup. An
interleaved Node benchmark, with six warm-up fills per build and rate,
measured brown at 7.03 → 7.14 ms at 48 kHz and 13.26 → 13.47 ms at
96 kHz. The 48 kHz brown fill preserves the original rounding path;
other rates use a multiply-only recurrence. Scratch
grows from 64 KiB at 48 kHz to 128 KiB at 96 kHz and is reused. This probe
and the browser regressions measure generated signals and native offline
rendering. Physical-device listening and overnight output are unverified.
