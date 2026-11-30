# Evidence probes — 30 November 2026 review

Throwaway Playwright and Node probes written by the 30 November 2026 review
(see [`../../IMPROVEMENT_CAMPAIGN_2026-11-30.md`](../../IMPROVEMENT_CAMPAIGN_2026-11-30.md)).
They are **not** part of the test suite and are not linted. Each one reproduces
a finding against `main` at `f023719` so an implementer can capture a failing
baseline before changing anything, then re-run it to show the change.

Run from the repository root after `npm ci`, for example:

```bash
node .codex/evidence/2026-11-30/audio/p6.mjs      # TECH-04 timer overflow loop
node .codex/evidence/2026-11-30/field/tech02b.mjs  # TECH-02 info layer dies at large radius
node .codex/evidence/2026-11-30/ui/ready01.mjs     # READY-01 first-load focus
node .codex/evidence/2026-11-30/field/linkcheck.mjs  # READY-03 broken Markdown links
```

Each probe starts its own server from `tests/server.mjs` on a free port.
Screenshots from `ui/*.mjs` go to `$OUT_DIR` (default
`/tmp/complex-noise-evidence-ui`). When a finding is fixed, promote the
assertion into `tests/` and leave the probe alone or delete it. Do not grow
these into a second test suite.

| Probe | Finding | Baseline at `f023719` |
| --- | --- | --- |
| `audio/p1.mjs` | TECH-01 | one-shot `createGain` / `createAnalyser` / `createBiquadFilter` / `connect(destination)` faults leave retry stuck or "playing" into an unconnected graph |
| `audio/p2.mjs` | TECH-03 | volume nudge during colour switch: replacement starts at gain 0.23 instead of 0 |
| `audio/p3.mjs` | AUD-2 | main-thread stall in `createBuffer` raises gain at colour onset (0 ms → 0.034, 400 ms → 0.146) |
| `audio/p4.mjs` | AUD-6 | generator RMS drifts with sample rate (green −3 dB at 96 kHz) |
| `audio/p5.mjs` | AUD-5 | offline render: low shelf +12 dB at volume 0.5 clips (peak 1.13–1.34) |
| `audio/p6.mjs` | TECH-04 | stored timer ≥ 596.6 h or API `setTimerHours(Infinity)` → ~250 `setTimeout` re-arms per second |
| `audio/p7.mjs` | AUD-4, TECH-03 | stored volume 22 → 1.0 (full volume); volume nudge truncates start fade |
| `audio/p8.mjs` | AUD-1 | `ctx.suspend()` while visible is never retried; a hung `resume()` wedges `resumePending` |
| `field/tech02.mjs`, `tech02b.mjs` | TECH-02 / FLD-1 | 2560×1440, density 0.5, depth 1.6, reach 1.6: radius 2214, page errors every frame, info canvas paints 0 px |
| `field/battery.mjs` | FLD-F1/F2 | rAF wake-up rate vs drawn frame rate (60 wakes/s at 30 fps cap), hidden-page stop |
| `field/dag.mjs` | — | still-field import graph: acyclic (control) |
| `field/linkcheck.mjs` | READY-03 | 6 broken relative Markdown links |
| `ui/ready01.mjs` | READY-01 | `uiChromeMinimise` focused at load; Tab skips play/colours/volume/timer |
| `ui/contrast.mjs` | UI-4 | token contrast ratios (muted text 3.0–3.8:1, focus ring 1.5–1.8:1) |
| `ui/behav.mjs`, `measure.mjs` | UI-3, UI-5, UI-10 | scroll listener never fires; 7.7 px text; target sizes |
| `ui/load.mjs` | UI-6 | ~10-tier module waterfall under a throttled network |
| `ui/pwa.mjs` | UI-8 | manifest/installability readout |
| `ui/file.mjs` | UI-11 | `file://` guard screenshot |
| `ui/shots.mjs` | visual review | phone/desktop/320 px, both themes, shown/minimised |
