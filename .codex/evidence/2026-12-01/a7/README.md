# A7 sample-rate evidence

Campaign 4, AUD-6. Baseline `1447366d44c04162decc901a9f476c91d0652911`.

Run the same probe from the candidate checkout against both trees.

```sh
baseline=$(mktemp -d)
git archive 1447366 package.json js | tar -x -C "$baseline"
node .codex/evidence/2026-11-30/audio/p4.mjs "$baseline" > /tmp/a7-baseline.json
node .codex/evidence/2026-11-30/audio/p4.mjs > /tmp/a7-candidate.json
```

Both runs average power across three seeded 12-second buffers per colour
and rate. The probe uses Hann-windowed blocks of about 0.34–0.37 s and
integrates power over octave bands from 25 Hz to 12.8 kHz. It also measures
analogue A-weighted power across the available spectrum. The browser
regression checks cross-rate drift with that same weighting, and colour
matching with the response of the existing digital cascade. Those two
measurements have different uses and their absolute levels differ.

Each drift measurement is relative to the 44.1 kHz result from its own
revision. The band column is the maximum absolute drift across the measured
octaves. The 44.1 kHz output levels and bands agree at the probe's precision
except for white, which drops 0.45 dB to stay within the existing ±2 dB
colour-match tolerance. At 48 kHz the white gain changes from 0.5000 to 0.4956.

| Colour | Rate (kHz) | RMS drift (dB) | A-weighted drift (dB) | Largest octave drift (dB) | Highest raw peak | Median generation (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| white | 44.1 | 0.00 → 0.00 | 0.00 → 0.00 | 0.00 → 0.00 | 0.5000 → 0.4750 | 8.39 → 8.43 |
| white | 48 | 0.00 → 0.37 | -0.32 → 0.05 | 0.54 → 0.37 | 0.5000 → 0.4956 | 6.32 → 6.26 |
| white | 96 | 0.00 → 3.38 | -3.13 → 0.25 | 3.64 → 0.26 | 0.5000 → 0.7008 | 12.89 → 12.64 |
| brown | 44.1 | 0.00 → 0.00 | 0.00 → 0.00 | 0.00 → 0.00 | 0.9692 → 0.9692 | 15.53 → 16.27 |
| brown | 48 | 0.01 → 0.01 | 0.31 → 0.00 | 0.40 → 0.36 | 0.9692 → 0.9684 | 6.93 → 6.82 |
| brown | 96 | 0.04 → 0.03 | 2.63 → -0.04 | 3.31 → 0.49 | 0.9692 → 1.0305 | 13.59 → 13.26 |
| pink | 44.1 | 0.00 → 0.00 | 0.00 → 0.00 | 0.00 → 0.00 | 0.8998 → 0.8998 | 21.12 → 19.33 |
| pink | 48 | 0.05 → 0.07 | 0.01 → -0.02 | 0.32 → 0.33 | 0.8998 → 0.9005 | 9.92 → 9.99 |
| pink | 96 | 0.09 → 0.31 | 0.04 → -0.20 | 0.35 → 0.64 | 0.9002 → 0.9435 | 20.50 → 18.95 |
| green | 44.1 | 0.00 → 0.00 | 0.00 → 0.00 | 0.00 → 0.00 | 0.6095 → 0.6095 | 20.53 → 17.89 |
| green | 48 | -0.36 → 0.01 | -0.35 → 0.01 | 0.47 → 0.55 | 0.6288 → 0.6560 | 6.97 → 7.02 |
| green | 96 | -3.29 → 0.09 | -3.33 → 0.05 | 3.50 → 1.06 | 0.4601 → 0.6788 | 15.24 → 14.11 |
| fan | 44.1 | 0.00 → 0.00 | 0.00 → 0.00 | 0.00 → 0.00 | 0.9504 → 0.9504 | 27.48 → 28.36 |
| fan | 48 | 0.01 → 0.05 | 0.03 → -0.02 | 0.31 → 0.32 | 0.9375 → 0.9369 | 11.13 → 11.22 |
| fan | 96 | -0.36 → 0.04 | 0.18 → -0.16 | 0.49 → 1.08 | 0.8767 → 0.9056 | 22.98 → 21.59 |
| rain | 44.1 | 0.00 → 0.00 | 0.00 → 0.00 | 0.00 → 0.00 | 0.6707 → 0.6707 | 20.84 → 21.79 |
| rain | 48 | -0.15 → 0.02 | -0.21 → 0.01 | 0.39 → 0.36 | 0.6407 → 0.6534 | 9.09 → 8.59 |
| rain | 96 | -1.07 → 0.13 | -1.37 → 0.02 | 4.01 → 0.90 | 0.5988 → 0.6864 | 18.17 → 19.51 |

White's total RMS rises because its flat spectrum extends to the higher
Nyquist frequency. Its octave power in the measured range stays within
0.37 dB of the 44.1 kHz reference. The largest remaining octave shifts
are green (+1.06 dB) and fan (−1.08 dB) in the 6.4–12.8 kHz band at
96 kHz. These figures describe signal power and do not establish audibility.

The existing headroom criterion estimates peaks up to 1.15 for the
Gaussian-like colours, with the output shaper downstream. The median
timing covers generator execution with a seeded PRNG after one warm-up
fill (Node 26.14.0 on a Ryzen 9 5900X). It excludes AudioBuffer allocation,
EQ preparation, playback start and device latency. The reused warm-up
scratch grows from 64 KiB at 44.1 kHz to about 139 KiB at 96 kHz. It adds
about 19,300 refiltered samples at 96 kHz compared with the baseline and
keeps the same settling time in seconds. Filter coefficients are computed
once per fill, with the existing inline sample loops.

## Validation

- `npm ci` succeeded using the existing lockfile.
- `npm run check` passed with 51 lifecycle and 93 harness cases, including
  the existing 48 kHz colour-match and A2 pre-shaper checks.
- The native OfflineAudioContext case passed in Chromium and Firefox. All
  six colours retained an exact 12-second loop at 44.1, 48 and 96 kHz.
- `npm run sw:version -- --write` produced `57faa1b0b744`.
- `git diff --check`, ten Pages packaging tests and 42-file Pages artifact
  validation passed.

The probe and browser case cover generated signals and native offline
rendering. Physical output, listening, higher rates and overnight playback
remain outside this evidence.
