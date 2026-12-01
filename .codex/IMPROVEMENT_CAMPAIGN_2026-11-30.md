# Improvement campaign: review and preparation (30 November 2026)

## Objective

This is a critical, ambitious review of Complex Noise, written up so the next
agent can turn it into an implementation plan and carry it out with worker
agents. It builds on the uncommitted audit
[`PROJECT_REVIEW_2026-11-13.md`](PROJECT_REVIEW_2026-11-13.md), now committed
alongside this file. Its TECH and READY IDs are kept and re-verified here.

This document proposes work; it does not implement it.

- Nothing under `js/`, `css/`, `index.html`, `tests/` or `scripts/` changed.
- The only additions are this plan and the probe scripts in
  [`evidence/2026-11-30/`](evidence/2026-11-30/README.md).
- Each probe reproduces a finding against `main` at `f023719`.

## Project and expected base

| Item | Value |
| --- | --- |
| Repository | `Blazenetic/complex-noise`, local `/mnt/FastSSD/main/code/active/complex-noise` |
| Reviewed base | `main` at `f023719676538c0ffc17e0e8abb6668a92570ca0` (in sync with origin, no open PRs or issues) |
| Planning branch | `claude/improvement-campaign-plan` (draft PR). Implementation PRs branch from `main`, not from this branch. |

## Authority

- **Granted by the planning request:** review, research, the planning records,
  and opening this draft PR.

### Programme mandate (owner, 30 November 2026)

The owner asked the liaison to run this plan in program mode: "use your best
judgement and ambition … Get this onto main and working well in hosted so I
can use it."

- **Outcome:** the campaign's units land on `main` in waves, and the hosted
  app at <https://blazenetic.github.io/complex-noise/> works well on phone and
  desktop.
- **Authorised:** implementing units; branches, commits, pushes and PRs;
  merging reviewed, green PRs to `main` (the liaison merges, workers do not);
  the Pages deploy change in Q5, which is what "working well in hosted" needs.
- **Decisions:** the liaison accepted the section 1 recommended defaults under
  "best judgement", with two limits. D3 and P4 ("Let the screen sleep") stay
  gated on device evidence. P3 ships only behind a flag, off by default.
- **Still the owner's:** D10 branch protection, D11 branch and worktree
  pruning, and any device-survival claim (section 4).
- **Team:** a Codex squad. The lead is Sol (gpt-6.2-sol, high effort, normal
  service tier) and owns integration. Workers are Sol at medium effort in
  isolated worktrees. Claude (high effort) runs independent review gates on
  the audio, renderer, harness, service worker and deploy units. Sonnet
  (high effort) helpers assist the liaison.
- **Route:** campaign 1 covers waves 0–1, campaign 2 wave 2, campaign 3
  wave 3, and campaign 4 the Chromium-verifiable parts of wave 4 plus Q5.
  Wave 5 follows if time allows.

## Read first

The next agent reads these in order before planning:

1. `AGENTS.md`: especially *The one architectural rule* and *Things that will
   bite you*. Many tempting simplifications listed there were real regressions.
2. `docs/agent-operations.md`: the session bootstrap and validation ladder. Its
   uppercase doc paths are stale; see READY-03.
3. This file, then the evidence README.
4. For audio work, `docs/audio-reliability.md`. For renderer work,
   `docs/still-field-architecture.md` and `docs/info-layer.md`.

## How the review was done

Three Sonnet (high effort) reviewers worked read-only in parallel, one per
area:

- audio engine and sleep features;
- UI, accessibility and PWA;
- Still Field renderer, tests, CI and documentation.

A fourth Sonnet agent researched platform behaviour and comparable products
using public queries only. Opus 5.5 combined the reports and spot-checked the
cited lines. It also re-ran a sample of the probes after making them portable
(`p6`, `tech02b`, `ready01`, `linkcheck`, `dag`) and looked at the phone
screenshots. Opus did not independently re-derive every finding.

How to read the labels:

- **Reproduced:** observed in Chromium (or Firefox where stated) on this
  machine.
- **Inspection:** from reading the code only.
- **Research:** a public source. Platform claims carry confidence levels and
  still need device confirmation.

## Baseline

`npm run check` passes:

| Part | Result |
| --- | --- |
| Lint | clean |
| Lifecycle tests | 11/11 |
| Chromium tests | 45/45 in 16.3 s with 4 workers |
| Wall time | about 21 s |

Despite the green run:

- **Flaky test.** `callouts on screen read different quantities from each
  other` failed in 2 of 20 repeats. It also failed the `main` push for #54
  (run 43222792887). See QA-1.
- **Firefox.** The suite runs unmodified in Firefox 1538 and gets 44/45. The
  failure is `audio recovery resumes the existing loop` ("recovery must not
  extend the sleep timer"); the cause is not yet diagnosed. A filtered Firefox
  repeat run also hung for more than 10 minutes.
- **WebKit** cannot launch on this Arch host because system libraries are
  missing. It would need to run in CI.
- **Renderer cost** (profile `desktop-default-all`, 1440×900, every overlay on):
  - JS per frame: median 0.58 ms, p95 0.71 ms. The info stage is about 70% of
    that.
  - About 29.5 fps.
  - Heap: +198 KB after GC.
  - JS is therefore not where the battery goes. Raster and compositing of the
    two full-viewport canvases is, and that was not measured here.

## Executive summary

The engineering culture is unusually strong: the invariants, tests and docs
around overnight correctness are deliberate. The gaps are in four places.

1. **Playback survival on real phones is unproven.** There is no
   `navigator.audioSession`, no Media Session, no `<audio>` element and no
   service worker. The research found these matter on both platforms:
   - On iOS, Web Audio defaults to "ambient" audio, which the silent switch and
     screen lock can stop.
   - On Android Chrome, Web Audio alone does not reliably get media focus or
     a lock-screen notification.

   The app currently works around this by keeping the screen on all night with
   a wake lock while the canvas renders at 30 fps. That is the battery cost the
   project says it wants to avoid. This is the most valuable track, and it
   needs device evidence. See section 4.
2. **Recovery and state robustness.** Five defects are reproduced:
   - a partially built audio graph never recovers (TECH-01);
   - an interruption without a visibility change never self-heals (AUD-1);
   - volume changes destroy fades (TECH-03, AUD-2, AUD-3);
   - out-of-range stored values give full volume or a 250 Hz timer loop
     (AUD-4, TECH-04);
   - one paint-path throw blanks the whole info layer on large screens
     (TECH-02 and FLD-1).

   None of these needs a redesign. All of them need tests that a green suite
   currently cannot fail. See QA-2: the harness ignores page errors.
3. **A sleep-first experience.** The first thing a fresh phone sees is a
   "PROCEDURAL FIELD / NOMINAL" stats card above the product name. Minimised
   mode keeps the HUD, the callouts and a 24-line source listing on screen.
   Further problems:
   - first load steals keyboard focus;
   - the sleep timer cannot do 15 minutes, never counts down, and cuts in
     0.9 s although the README promises a gentle fade-out;
   - several text tokens fail WCAG contrast;
   - the app has no true dark or "screen off" mode.
4. **Repository and delivery hygiene.**
   - Pages deploys every push to `main` from the branch root, publishing
     `tests/`, `.codex/` and 36 MB of screenshots, in parallel with CI.
   - `main` has no branch protection.
   - A cancelled run on `main` contradicts the CI comment that it is never
     cancelled.
   - Lint has coverage holes, and `eslint` is an unbounded `>=9` range.
   - 13 stale worktrees and 48 unmerged remote branches remain.
   - `AGENTS.md` (about 600 lines) needs an index more than it needs
     trimming.

---

## 1. Decisions for the owner

The planner should put these to the owner first. Each has a recommended
default, so work can proceed if the owner accepts the defaults. Units blocked
by a decision are marked in section 3.

| # | Decision | Recommended default | Blocks |
| --- | --- | --- | --- |
| D1 | Stats, callouts and the source listing are on for fresh profiles. Keep that? | **Off for fresh profiles.** Keep every persisted choice; a "Show the lab" control stays one tap away. It is the project's identity, but not the right first screen at 3 a.m. Tests that assume HUD-on must opt in explicitly. | U6 |
| D2 | Hide the HUD and source listing automatically while the interface is minimised? | **Yes.** Callouts stay governed by their own chip. | U6 |
| D3 | Wake-lock policy. Today the screen is held on for the whole session. | **Keep the default, and add "Let the screen sleep"** once P2/P3 show audio survives a locked screen on target devices. Night mode (U8) dims instead of sleeping. | P4, U8 |
| D4 | Add a service worker for cold-start offline? | **Yes.** Hand-versioned cache, network-first HTML, cache-first modules, no `skipWaiting` without a user "Reload to update" prompt, and a CI check that the precache list matches the files. This does not add a build step. | P5 |
| D5 | Route output through a `MediaStreamAudioDestinationNode` → `<audio>` bridge? | **Experiment behind a flag**, with an Android/iOS device matrix, before it becomes the default. | P3 |
| D6 | Persist a bounded, local-only diagnostics ring buffer and a "heard a cutout" stamp? Today's docs say diagnostics are never persisted. | **Yes, opt-in, never transmitted,** with copy-to-clipboard for bug reports. | A4 |
| D7 | Perceptual volume curve? | **Yes:** `gain = v²`, migrating stored values by `sqrt` so existing users keep today's loudness. | A6 |
| D8 | Timer redesign | **Yes:** presets (15/30/45/60/90 min, 8 h, Off), finer steps, a clock-time "stop at 06:30", a configurable fade-out (default 60 s, range 10 s–5 min) and an inline countdown. Keep the default as Off. | A5, U7 |
| D9 | Deploy Pages through Actions after CI passes, with a trimmed artifact (no `tests/`, `.codex/`, `node_modules`; optimised screenshots)? | **Yes.** | Q5 |
| D10 | Turn on branch protection for `main`, with the `CI` check required. | **Yes** (an owner action in GitHub settings). | — |
| D11 | Prune stale worktrees and the merged remote branches? | **The owner reviews the list in section 6.** Several sit on unmerged branches that predate a history rewrite. | — |
| D12 | Firefox/WebKit CI: blocking or advisory? | **Advisory first** (non-blocking matrix job with a skip list), then blocking once stable. | Q4 |
| D13 | Icon art (raster 192/512, maskable, 180 Apple touch icon) | Keep the current mark and render PNGs from the SVG. The owner confirms the art. | U5 |
| D14 | Safety and claims copy | **Add a one-time, dismissible note:** keep the volume low, keep the speaker away from the sleeper, at least 2 m from an infant's cot, not a medical device. Avoid claiming that noise improves sleep. | U6 |
| D15 | Defer to a later campaign? | Mixing or layering colours, stereo decorrelation, AudioWorklet, alarm/wake-up: **defer.** | — |

---

## 2. Findings register

Severity runs critical > high > medium > low. Size is the worker effort:
S ≤ ½ day, M ≈ 1–2 days, L > 2 days. The Unit column maps to section 3.

### Audio engine and playback

| ID | Sev | Finding | Evidence | Unit |
| --- | --- | --- | --- | --- |
| TECH-01 | high | `js/audio.js:230` publishes `audioCtx` before the graph (235–268) is complete, so a retry skips construction. A one-shot `createGain` or `createAnalyser` fault leaves "Audio unavailable" with a `TypeError` at `:372`. A `createBiquadFilter` fault leaves "Could not start audio". A `connect(destination)` fault gives **"Brown noise playing" into an unconnected graph**. A `createGain` fault also starts and orphans a source that `stop()` never disposes, because it returns early at `:392`. | Reproduced, `audio/p1.mjs` | A1 |
| TECH-04 | medium | `audio.js:52` and `:537` have no upper bound. Stored ≥ 596.6 h, or API `setTimerHours(Infinity)` (where `parseFloat(Infinity)` stays Infinity), wraps `setTimeout` past 2³¹−1 ms. The result is about 250 re-arms a second, with status text like "timer 1e+300h" while the slider shows 10. | Reproduced, `audio/p6.mjs` | A1 |
| AUD-4 | medium | A stored volume out of range clamps instead of falling back to the default (`audio.js:51`). A stored 22 becomes **full volume**. | Reproduced, `audio/p7.mjs` | A1 |
| TECH-03 | medium | `setVolume` calls `cancelScheduledValues` (`audio.js:495`). A volume change during a colour switch starts the replacement at gain 0.23 instead of 0. | Reproduced, `audio/p2.mjs` | A2 |
| AUD-3 | medium | The same cancel truncates the start fade-in: a nudge 150 ms after play jumps 0.036 → 0.23 in about 50 ms. It would also break any future long timer fade. | Reproduced, `audio/p7.mjs` | A2 |
| AUD-2 | medium | The colour-switch success path ramps without an anchor (`audio.js:476–479`), so generation time eats the fade-in. Gain at onset is 0.034 with no stall, 0.10 with a 150 ms stall and 0.146 with a 400 ms stall. The failure branch already anchors. | Reproduced, `audio/p3.mjs` | A2 |
| AUD-1 | high | Recovery from an interruption runs only on `visibilitychange`. When an alarm, call or route change suspends the context while the screen is on, the context stays suspended. The UI says Playing and the wake lock holds the screen lit over silence. A `resume()` that never settles leaves `resumePending` true for ever. | Reproduced, `audio/p8.mjs` | A3 |
| AUD-5 | medium | The EQ has no headroom management. Low shelf +12 dB at volume 0.5 clips: peak 1.13 for brown, 1.34 for pink and fan. `setEqBand` writes `.value` directly, which steps the coefficients during a drag (`audio.js:509`). | Reproduced, `audio/p5.mjs`; the stepping is from inspection | A2 |
| AUD-6 | low | Level and character drift with sample rate: green is −3 dB at 96 kHz, rain −1 dB. Brown and pink poles are fixed per sample. | Reproduced, `audio/p4.mjs` | A7 |
| AUD-7 | low | Diagnostics are reachable only through a console `import()`. They do not record visibility, pagehide, freeze, device changes or underruns. This is the practical blocker for the brown cutout investigation. | Inspection | A4 |
| AUD-8 | low | The README promises a "gentle fade-out" for the timer, but `FADE_TIME` is 0.9 s. | Inspection | A5 |
| FF-1 | medium | Firefox fails `audio recovery resumes the existing loop` on "recovery must not extend the sleep timer". A filtered Firefox repeat run hung. The cause is undiagnosed; it could be a real timer/recovery bug outside Chromium. | Reproduced (Firefox) | A3 |

### UI, accessibility and PWA

| ID | Sev | Finding | Evidence | Unit |
| --- | --- | --- | --- | --- |
| READY-01 | high | `js/app.js:733–734`: the synchronous first `renderChrome` focuses `uiChromeMinimise` at boot. The first eight Tabs then reach the Stats/EQ/Lab controls, skipping play, colours, volume and timer. Hiding the chrome with focus anywhere other than the Minimise button strands focus on `<body>`. | Reproduced, `ui/ready01.mjs` | U1 |
| UI-9 | low | There are no headings (the logo is a `div`). The play button changes `aria-label` **and** sets `aria-pressed`, so it reads "Pause noise, pressed". There are two `role=status` regions, and the timer's `aria-label` overrides its visible label. | Reproduced | U1 |
| UI-2 | medium | `prefers-reduced-motion` does not stop the 2.8 s scale-and-flash entrance of the minimised cluster: `styles.css:1678` and `:1727` out-specify the reduce block at `:1856`. | Reproduced | U2 |
| UI-4 | medium | Contrast: `--text-muted` is 3.8:1 on dark and 3.0–3.3:1 on bone, and it is used for the **status line**. Bone `--purple-bright` text is about 3.2:1, the bone pressed-chip text 2.5:1, the focus ring 1.5–1.8:1, and slider tracks 1.7:1. | Computed, `ui/contrast.mjs` | U2 |
| UI-5 | medium | 30 text nodes are 7.7 px and 80 are 9.3 px on a phone; Lab hints and chips are 10–11 px. | Reproduced, `ui/measure.mjs` | U2 |
| UI-10 | low | Footer links are 16–19 px tall and range inputs 6 px. `user-select: none` on `html, body` blocks copying status and HUD values. | Reproduced (Chromium only) | U2 |
| UI-3 | medium | `html` and `body` are both `height: 100%; overflow-y: auto`, so `body` scrolls and `window` `scroll` never fires (`app.js:962`). Keep-outs go stale after scrolling. The nested scroller probably also stops iOS collapsing its URL bar (inferred). | Reproduced, `ui/behav.mjs` | U3 |
| UI-12 | low | An invisible page still scrolls under immersion. Fixing UI-3 resolves it. | Inspection | U3 |
| UI-6 | medium | The HTML ships "Ready" with an enabled Play button. Handlers attach only after about 32 module requests across about 10 serial tiers (about 2.5 s at 150 ms RTT). A tap before that silently does nothing. | Reproduced, `ui/load.mjs` | U4 |
| UI-11 | low | The `file://` guard works but uses developer copy and leaves Play enabled. | Reproduced, `ui/file.mjs` | U4 |
| UI-7 | medium | Timer: the first stop is 30 min with 0.5 h steps. There is no countdown; the remaining time exists only on the debug object. Status reads "timer 2h" while the control says "2 h", and `aria-valuetext` says "1.5 h". | Reproduced | A5, U7 |
| UI-8 | medium | PWA identity: the only icon is a 192 px SVG data URI with combined `"any maskable"`. There is no `apple-touch-icon`, `id`, `scope` or `shortcuts`. `orientation: "portrait"` excludes a phone on a bedside stand. `black-translucent` gives white status text over bone. | Reproduced and inferred, `ui/pwa.mjs` | U5 |
| UI-1 | medium | Not calm by default: the HUD, callouts, edge labels and source listing are on for new users and survive minimise. The HUD uses jargon ("nominal / loaded / strained") and 7.7 px captions. | Reproduced; screenshots in the PR | U6 (D1, D2) |

### Renderer, tests, CI and documentation

| ID | Sev | Finding | Evidence | Unit |
| --- | --- | --- | --- | --- |
| TECH-02 / FLD-2 | high | `edge-labels.js:205` asserts the table bound **inside paint**. At 2560×1440 with density 0.5, depth 1.6, reach 1.6 and intensity 1, the radius is 2214 and the paint throws every frame: 122 page errors, and the info canvas paints **0 px**, so callouts and the source listing are lost too. Valid settings reach 2566 at 3440×1440, 3321 at 4K and 4427 at 5K. | Reproduced, `field/tech02b.mjs` | R1 |
| FLD-1 | high | `loop.js` `frame()` has no containment, so any throw in a paint stage kills all downstream info paint for every frame. | Inspection, plus TECH-02 | R1 |
| FLD-3 | low | `view.js` `sizeCanvas` reassigns `canvas.width`/`height` on every debounced resize, even when unchanged. This wipes the trail, and `nodes.js:298–311` zeroes every link envelope on any height change, so a phone's address-bar nudges reset the lattice. | Inspection | R2 |
| FLD-4 | low | No DPR-change observer (zoom, or moving to another monitor). | Inspection | R2 |
| QA-1 | medium | The flaky callout-variety test: `Math.random` seeding plus a fixed 12 × 700 ms sampling loop. | Reproduced, 2/20; also failed in CI | Q1 |
| QA-2 | medium | The harness does not fail a test that logged page errors; only 3 tests check `page.errors`. This is how TECH-02 survived 45 green tests. A global assertion costs nothing: 45/45 still passed when it was trialled. | Reproduced | Q1 |
| QA-4 | medium | No per-test timeout and no `timeout-minutes` in `ci.yml`, so a hang costs 6 h of CI. | Inspection, plus the Firefox hang | Q1 |
| QA-5 | low–med | The concurrency group cancelled a `main` push run (43222829257) despite the comment; GitHub replaces pending runs in a group. Key `main` runs by `github.sha`. | Reproduced (CI history) | Q1 |
| QA-6 | low | Lint holes: `scripts/` gets no rules, and `no-dupe-keys`, `no-duplicate-case`, `no-fallthrough`, `no-unreachable` and others are not enabled (none are violated today). `"eslint": ">=9"` resolves to 10.8.0. There is no `engines` field; CI uses Node 22 while local is 24. | Reproduced | Q1 |
| QA-3 | medium | Untested invariants: the loop stops when hidden, `prefers-reduced-motion`, the resize rescale and link-clear, the DPR cap, `MAX_GLOW_NODES`, and intensity ≤ 0.01 stopping the loop. | Inspection | R3 |
| READY-03 | low | Six broken relative links: `CONTRIBUTING.md:16, 17, 20`, `docs/handover/STILL_FIELD_PHASE_3_HANDOVER.md:10, 285` and `…PHASE_5_HANDOVER.md:10`. Stale uppercase paths in prose: `docs/agent-operations.md:37–44, 69–70`, `scripts/capture-screenshots.mjs:9, 12, 283` and two handovers. `docs/readme.md:40` calls Phase 5 "Active", and Phases 6–7 are not indexed. | Reproduced, `field/linkcheck.mjs` | Q2 |
| QA-7 | low | AGENTS.md drift: the localStorage list has 11 of 23 keys; it says "Three rules" and then lists four; the layout omits `scripts/`, `tests/server.mjs`, `tests/audio-lifecycle.mjs`, the profiler and `.agents/`. | Inspection | Q2 |
| QA-8 | medium | Delivery: Pages is branch-based from `/`, deploys on every push in parallel with CI (it can publish a red commit), and serves `tests/`, `.codex/`, `.agents/` and 36 MB of screenshots. `main` is unprotected. Actions are pinned by tag (`cache@v4` while v6 exists); there is no Dependabot. | Reproduced (repo settings and runs) | Q5 (D9, D10) |

The prior audit's READY-02 is the same defect as TECH-01. Its TECH-02 is
wider than first reported: the whole info layer stops painting, not just the
edge labels.

---

## 3. Work units, waves and ownership

The guiding constraint is **file ownership**. `js/audio.js`, `js/app.js`,
`css/styles.css`, `index.html` and `tests/run.mjs` are hotspots. Two workers
must never hold the same hotspot in the same wave. Splitting `tests/run.mjs`
(Q3) early is what makes later waves parallel.

Every unit is one PR from `main`, unless it is explicitly stacked.

### Wave 0: make the gate honest (parallel, start now)

**Q1: harness and CI honesty**

- **Covers:** QA-2, QA-1, QA-4, QA-5, QA-6.
- **Owns:** `tests/run.mjs` (harness core only), `.github/workflows/ci.yml`,
  `eslint.config.js`, `package.json`.
- **Changes:**
  - `runOne` fails any test whose `page.errors` is non-empty, unless the test
    opts out. The intentional-failure tests opt out.
  - Per-test timeout of 60 s.
  - `timeout-minutes: 15` in CI.
  - On `main`, the concurrency group becomes `ci-${{ github.sha }}`.
  - The callout-variety test changes to `until(labels >= 4, 20000)`, and
    renderer tests get a seedable `Math.random` through `addInitScript`.
  - Add the listed ESLint rules by hand (`@eslint/js` is not installed; do not
    add it silently) and a `scripts/**/*.mjs` block.
  - Pin `eslint` to `^10` and add `"engines": {"node": ">=22"}`.
- **Accept when:**
  - `npm test -- --filter=callouts --repeat=50` has 0 failures.
  - A deliberately injected `throw` in a paint stage fails the suite.
  - `npm run check` passes.
- **Size:** M.

**Q2: documentation navigation (docs only, skips CI)**

- **Covers:** READY-03, QA-7.
- **Owns:** `*.md` outside `.codex/`.
- **Changes:**
  - Fix the six links and the stale uppercase paths, including the comment
    strings in `scripts/capture-screenshots.mjs`. Touching that file makes the
    change count as code, so the full CI suite runs on this PR; that is fine.
  - Mark the historical handovers as historical, and index Phases 6–7.
  - Replace the AGENTS.md localStorage list with a pointer to `STORAGE_KEYS`.
  - Fix "Three rules".
  - Add a ~20-line "bite index" at the top of AGENTS.md, keyed by area. **Do
    not shorten the bite entries themselves** (QA-F3).
- **Accept when:** `field/linkcheck.mjs` reports 0 broken links and
  `git diff --check` is clean.
- **Size:** S.
- **Follow-up:** once Q1 has merged, wire the link checker into
  `npm run lint` as `scripts/check-links.mjs`.

**Q3: split `tests/run.mjs` (stacked on Q1)**

- **Changes:** a mechanical move with no behaviour change.
  - `tests/lib/` holds the server, `until`, `clickPlay` and the worker pool.
  - `tests/cases/{audio,ui,field,hud,storage,unit}.mjs` hold the cases.
  - The `unit:` tests run under `node --test` without a browser where they can.
  - `--filter`, `--repeat`, `--list` and the test names stay identical.
- **Accept when:** `npm run test:list` output is identical before and after
  (diff it), and `npm run check` passes.
- **Size:** M.
- **Why it matters:** it lets each later worker own one cases file.

### Wave 1: correctness (parallel; one hotspot each)

**A1: transactional audio setup and input normalisation**

- **Covers:** TECH-01, TECH-04, AUD-4.
- **Owns:** `js/audio.js`, `js/constants.js`, `tests/audio-lifecycle.mjs`,
  `tests/cases/audio.mjs`.
- **Changes:**
  - Build the graph into locals and publish it only on success.
  - In the `catch`, disconnect, then close the partial context.
  - Attach `statechange` before publishing.
  - Do not discard a good graph when only `resume()` rejects.
  - Treat `closed` as "rebuild".
  - Clean up a source started by a failed attempt.
  - Add `TIMER_MAX_HOURS = 10` (matching `index.html`) and one
    `normaliseTimerHours()`: finite, clamped to 0–10, snapped to the slider
    step. Use it for both restore and setter. Clamp `armTimer` to 2³¹−1 ms as a
    backstop.
  - A volume outside 0–1 falls back to the default; it is not clamped.
- **Tests:**
  - Extend `FakeContext` fail modes with `createGain`, `createAnalyser`,
    `createBiquadFilter` and `connect(destination)`, each followed by a
    successful retry with no leaked source or context.
  - The timer cases from `audio/p6.mjs`, including the API `Infinity` case.
  - The volume cases from `audio/p7.mjs`.
- **Accept when:** the probes `p1`, `p6` and `p7` show the fixed behaviour,
  and `npm run check` passes.
- **Size:** M.

**R1: renderer containment and unbounded measurement tables**

- **Covers:** TECH-02, FLD-1.
- **Owns:** `js/still-field/edge-labels.js`, `js/still-field/loop.js`,
  `tests/cases/field.mjs`.
- **Changes:**
  - Never throw in paint. Size the distance and radius tables from
    `ceil(world.linkRadius)`, growing them in bands (the same high-water
    pattern AGENTS.md documents for link buffers), and rebuild only on growth.
  - Keep `assertEdgeMeasurementBound` as a pure, tested function, or remove it
    together with its unit test at `tests/run.mjs:802`, with a stated reason.
  - Wrap the info-layer stage so a throw disables only that stage, logs once
    and leaves the field painting.
- **Tests:**
  - The `tech02b` scenario paints a non-zero info canvas with no page errors.
  - An injected throw still paints nodes and logs exactly one error.
  - Retained table bytes are reported in the HUD's Buffers row (AGENTS.md
    requires scratch surfaces to be reported).
- **Size:** S–M.

**U1: focus and semantics**

- **Covers:** READY-01, UI-9.
- **Owns:** `js/app.js` (the `renderChrome` area only), the `index.html`
  header and play button, and `tests/cases/ui.mjs`.
- **Changes:**
  - Track `prevHidden`. Move focus only on a real hidden→visible transition,
    and rescue focus from anywhere inside `main` on hide.
  - Make the logo an `h1` and add `h2` group headings.
  - Pick one play-button pattern: a stable label with `aria-pressed`, or a
    changing label without it.
- **Accept when:**
  - A fresh load has `activeElement === body` and the first Tab reaches Play.
  - Minimise/restore and Escape still move focus.
  - The existing immersion focus tests pass.
- **Size:** S.

**U2: CSS-only accessibility**

- **Covers:** UI-2, UI-4, UI-5, UI-10.
- **Owns:** `css/styles.css` only.
- **Changes:**
  - Repeat the specific selectors inside the reduce-motion block.
  - Raise `--text-muted` (dark ≈ `#8A8A98`, bone ≈ `#5C5C66`; verify the
    ratios).
  - Use a darker bone `--purple-bright`.
  - Make the focus ring solid, 2 px, ≥ 3:1, with an offset.
  - Set an 11–12 px floor for readable text.
  - Add hit areas for the footer links and ranges.
  - Drop `user-select: none` from `body` text.
- **Tests:** a token-contrast unit test that parses `styles.css` (Node only),
  and a `reducedMotion` Playwright check expecting `animationName: none`.
- **Visual check:** inspect phone and desktop screenshots in both themes.
- **Size:** S–M.

**Q2** continues in parallel if it has not finished yet.

### Wave 2: envelopes, scroll, load and early platform wins

**A2: gain envelope split (serial after A1)**

- **Covers:** TECH-03, AUD-2, AUD-3, AUD-5.
- **Owns:** `js/audio.js` and its tests.
- **Changes:**
  - Split the output into `volumeGain` (user volume only) and `envelopeGain`
    (start fade, stop fade, colour dip, future timer fade). `setVolume` never
    touches envelope automation.
  - Anchor every ramp with `setValueAtTime(current, now)`.
  - Ramp EQ changes with `setTargetAtTime` (about 20 ms).
  - Add a soft ceiling: a `WaveShaper` that is identity below about 0.8, or
    boost-aware attenuation. Do **not** use `DynamicsCompressorNode`.
  - The analyser stays before the gain stages (AGENTS.md).
- **Tests:**
  - Per-node ramp records in the lifecycle fake (the `ramps.at(-1)` assertions
    at `audio-lifecycle.mjs:204` and `:282` change).
  - The `p2`, `p3` and `p7` scenarios.
  - An offline render peak below 1.0 at EQ +12 and volume 0.5.
  - The A-weighted level-match tests unchanged.
- **Size:** M.

**U3: one scroller (serial after U2)**

- **Covers:** UI-3, UI-12.
- **Owns:** `css/styles.css` and one line of `js/app.js`.
- **Changes:** let the document scroll. Remove `overflow` and
  `height: 100%` from `body` and keep `min-height: 100dvh`. Stop the hidden
  page scrolling in immersion.
- **Tests:** a keep-out remeasure occurs after scrolling, with no layout shift
  in immersion.
- **Size:** S.

**U4: load honesty (serial after U1)**

- **Covers:** UI-6, UI-11.
- **Owns:** `index.html` and the boot block of `js/app.js`.
- **Changes:**
  - Ship Play `disabled` with "Loading…", and enable it in `boot()` after
    binding.
  - Add `<link rel="modulepreload">` for the import graph.
  - Add a test that fails when a module under `js/` is missing from the
    preload list. This keeps "no build step" honest.
  - Tighten the `file://` guard copy, disable Play there, and also catch module
    load failures.
- **Tests:** a throttled-network check that the module requests run in
  parallel.
- **Size:** S–M.

**P1: `navigator.audioSession.type = 'playback'`**

- **Owns:** the `play()` path in `js/audio.js`. Coordinate with A2: either
  stack on it, or land first as a 5-line PR.
- **Changes:** feature-detect, and set the type before `resume()`.
- **Research:** MDN and WebKit document this as the way for Web Audio to play
  through the silent switch and be treated as media. WebKit bug 261554 (fixed
  2024-03) covers suspension in the background with `playback`. Standalone-PWA
  regressions on iOS 26 exist (WebKit 291892, 295518).
- **Accept when:** no behaviour change in Chromium (the API is absent), plus an
  iPhone check on the device matrix in section 4.
- **Size:** S.

**R2: resize and DPR**

- **Covers:** FLD-3, FLD-4.
- **Owns:** `js/still-field/view.js`, `js/still-field/nodes.js` (the resize
  path) and `tests/cases/field.mjs`.
- **Changes:**
  - Skip the backing-store reallocation when the pixel size is unchanged.
  - Clear links only on an aspect change.
  - Observe DPR changes through `matchMedia`.
- **Size:** S.

### Wave 3: sleep features

**A3: interruption recovery and lifecycle hooks (after A2)**

- **Covers:** AUD-1, FF-1.
- **Owns:** `js/audio.js` and its tests.
- **Changes:**
  - On `statechange` to `suspended` or `interrupted` while playing, call
    `checkTimerDeadline()` **first** (an expired timer wins), then retry
    `resume()` with bounded backoff.
  - Add a one-shot `pointerdown`/`keydown` resume.
  - Give `resumePending` a generation counter or timeout.
  - Listen for `pageshow`, `freeze` and `resume`.
  - If recovery fails after N tries: set a truthful status ("Tap to resume
    noise"), release the wake lock and set `isPlaying` to false. Do not hold
    the screen lit over silence.
  - Diagnose and fix the Firefox failure (FF-1) here.
- **Tests:** lifecycle cases for auto-resume, expired-timer precedence and a
  hung resume followed by a retry; one Chromium test using `ctx.suspend()`.
- **Size:** M.

**A4: field diagnostics (D6; parallel with A3 only if A4 stays out of
`audio.js`, otherwise serial)**

- **Covers:** AUD-7, AUD-F1.
- **Changes:**
  - Feature-detect `AudioContext.playbackStats` (underruns).
  - A 5 s heartbeat comparing `currentTime` with `performance.now()`.
  - Lifecycle events and a "heard a cutout" stamp recorded modulo the source
    start (a 12 s periodicity would implicate the loop).
  - A bounded ring buffer in localStorage through `storage.js`, with
    copy-to-clipboard from a "Diagnostics" disclosure.
  - Optional A/B flag: a 25–30 Hz high-pass on brown, to test the hypothesis
    that excursion limiters or Bluetooth DSP duck on subsonic energy (ranked
    second-likeliest cause).
- **Size:** M.
- **Note:** update `docs/audio-reliability.md` in the same change.

**A5 and U7: the timer people expect (D8; A5 after A2, U7 after U1/U4)**

- **Engine (A5):**
  - A configurable fade-out, scheduled on the audio clock **and** guarded by
    the wall-clock `timerEndsAt`, which stays the source of truth. Never
    auto-restart.
  - A remaining-time field published in state about every 30 s.
  - "Extend +15 min".
  - "Stop at HH:MM" through `Date`.
  - A sub-30-minute step.
  - Separate start/stop fade constants (start about 3 s).
- **UI (U7):**
  - Preset chips that call `audio.setTimerHours`.
  - An "ends 02:14 · 1 h 12 m left" line rendered from published state.
  - One h/min formatter, shared by status text and `aria-valuetext`.
- **Fixes:** AUD-8 (README claim) and UI-7.
- **Tests:** the existing sleep-timer tests must still pass unchanged in
  spirit; read AGENTS.md on `timerEndsAt` before touching anything.
- **Size:** M + M.

**U6: calm defaults and first-run (D1, D2, D14; after U1–U4)**

- **Owns:** `js/constants.js` defaults, `js/app.js`, `index.html`,
  `css/styles.css` and the test assumptions.
- **Changes:**
  - Stats off for fresh profiles.
  - Auto-hide the HUD and listing in immersion.
  - A primary card (play, colours, volume, timer presets), with "Look" and
    "Lab" collapsed.
  - The one-time safety note.
  - Plain-language HUD health words.
- **Tests:** update the HUD-on assumptions to opt in explicitly. Visual review
  on phone and desktop.
- **Size:** M–L.

**U5: PWA identity and CSP (D13; independent; owns `manifest.json`,
`icons/`, the `<head>` of `index.html`)**

- **Changes:**
  - Raster icons at 192, 512 and 512-maskable, plus an `apple-touch-icon` at
    180 and an SVG; separate `any` and `maskable` entries.
  - Add `id`, `scope`, `categories` and `shortcuts` ("Play brown").
  - Drop `orientation`.
  - Use a theme-appropriate iOS status bar.
  - Add a CSP `<meta>`: `default-src 'self'; img-src 'self' data:;
    style-src 'self' 'unsafe-inline'; script-src 'self' 'sha256-<boot guard>';
    base-uri 'none'; form-action 'none'; manifest-src 'self'`.
  - Add a test that fails on a `securitypolicyviolation`.
- **Accept when:** `Page.getAppManifest` reports no errors and the icons
  resolve.
- **Size:** S–M.

**R3: renderer invariant tests (after Q3)**

- **Covers:** QA-3.
- **Changes:** stub rAF the way the frame-cap test does, and cover every item
  listed in QA-3.
- **Size:** M.

### Wave 4: overnight survival on real phones (needs devices; experimental first)

**P2: Media Session**

- **Changes:** metadata (title from the colour), and play, pause and stop
  handlers that call `audio.play()` and `audio.stop()`. The UI keeps rendering
  from `subscribe`, which preserves the one architectural rule. Set
  `playbackState` from state.
- **Size:** S.
- **Value:** lock-screen and headset controls. It is **not** a keep-alive by
  itself.

**P3: media-element output bridge (D5; behind a flag)**

- **Changes:**
  - `MediaStreamAudioDestinationNode` → a hidden `<audio>.srcObject`.
  - Disconnect `ctx.destination` so there is exactly one sink. Two sinks give
    comb filtering.
  - Call `el.play()` synchronously in the gesture, before the first `await`.
  - Handle a rejected `play()`.
  - Never use `createMediaElementSource`.
- **Alternative to A/B:** pre-render the 12 s loop to a WAV blob and play it
  through a native `<audio loop>`. The research ranks this the most robust on
  Android: an Android 17 / Chrome 155 report shows JS-driven restarts failing
  while locked, while native `loop` worked. It loses live EQ, which would have
  to be baked in at render time.
- **Size:** L.
- **Accept when:** the device matrix in section 4 passes overnight. No
  claim of "survives a locked screen" is made from Chromium.

**P4: "Let the screen sleep" (D3; after P2/P3 evidence)**

- **Changes:** a wake-lock policy setting, and a watchdog that compares
  `currentTime` progress on return and says so honestly if playback stalled.
- **Size:** S.

**P5: service worker (D4)**

- **Changes:**
  - `sw.js` at the root, registered as `./sw.js`, so the scope is the
    `/complex-noise/` subpath on Pages.
  - A versioned cache name bumped by hand.
  - Network-first navigations; cache-first `js/` and `css/`.
  - No `skipWaiting` without a user prompt, so a tab never runs a mixed
    module set.
  - Clean up old caches on `activate`.
  - `navigator.storage.persist()` when installed.
- **Tests:**
  - A CI check that the precache list equals the files under `js/` and `css/`
    plus `index.html`.
  - Offline reload in Playwright (`context.setOffline(true)`).
- **Size:** M.
- **Dependency:** coordinate with Q5 (the trimmed deploy).

**U8 and R4: night mode and idle policy (D3)**

- **U8:** a third chrome state: black background, field and HUD off, a single
  dim pause pill. Optionally an amber/low-brightness token scale (UI-F8).
- **R4:** after N minutes without input while playing, drop the field to
  15 fps and skip the info layer. Restore on input. Never change persisted
  settings. `dt` integration already makes this cap-independent.
- **Evidence:** measure with the profiler at matched settings and, ideally,
  device battery drain. FLD-F2 (a timer-assisted scheduler to stop 60 wakes a
  second at a 30 fps cap) is speculative; prototype it only with
  `PROFILE_ROOT` before and after.
- **Size:** M + M.

### Wave 5: structure and delivery (after feature churn settles)

**Q4: cross-browser CI (D12)**

- **Changes:** a `BROWSER` environment variable in the harness, and Firefox and
  WebKit matrix jobs as non-blocking, with a skip list. Cache the browsers per
  Playwright version.
- **Note:** most phone users are on WebKit, so this is high value.
- **Size:** M.

**Q5: Pages via Actions after CI (D9, D10)**

- **Changes:**
  - Use the same `ci.yml` run to package and deploy the tested `main` commit
    after CI succeeds. The trimmed artifact contains the app and hosted
    architecture map.
  - Dropped the screenshot re-encode step (QA-F4). The Pages artifact omits
    the documentation screenshots.
  - Pin actions by SHA and add Dependabot for actions and npm.
  - Switching the Pages source is an owner action.
- **Size:** M.

**U9: decompose `app.js` (UI-F5)**

- **Changes:** `js/ui/{dom,hud-view,lab-view,chrome-view}.js`, each exporting
  `bind(els)` and `render(state)`. Only `app.js` imports them and wires
  `subscribe`, so there is still one DOM-writing *layer*.
- **Guard:** ESLint `no-restricted-globals: document` outside `app.js` and
  `js/ui/`.
- **Size:** L. Do it last; it is the largest conflict risk.

**U10: CSS hygiene (UI-F6)**

- **Changes:** font-size and focus tokens, grouped breakpoints, a dead-selector
  check, and token-only `[data-glass="ultra"]` overrides.
- **Size:** M.

**A6 and A7: volume curve and sample rate (D7)**

- **A6:** a `v²` curve with `sqrt` migration of stored values.
- **A7:** derive the generator poles from `fs`, or normalise the level per
  rate. Keep the A-weighted level-match tests.
- **Size:** S–M each.

### Ownership and conflict matrix

| Hotspot | W0 | W1 | W2 | W3 | W4 | W5 |
| --- | --- | --- | --- | --- | --- | --- |
| `js/audio.js` | — | A1 | A2 → P1 | A3 → A5 (A4 if it touches it) | P2 → P3 → P4 | A6, A7 |
| `js/app.js` | — | U1 | U4, U3 (1 line) | U7 → U6 | P4 UI, U8 | U9 |
| `css/styles.css` | — | U2 | U3 | U6 | U8 | U10 |
| `index.html` | — | U1 (header) | U4 | U5 (head) ∥ U6 (body) | — | — |
| `js/still-field/*` | — | R1 | R2 | R3 (tests) | R4 | — |
| `tests/run.mjs` → `tests/cases/*` | Q1 → Q3 | per-area cases file | same | same | same | Q4 |
| CI, lint, package | Q1 | — | — | — | — | Q4, Q5 |

`→` means serial within the wave, and `∥` means safe in parallel because the
edits are disjoint.

A sensible first parallel batch, with at most three workers at a time:

1. Q1, Q2 and U2 together.
2. Then A1, R1 and U1 (on Q3 once it has merged).

---

## 4. Device evidence that Chromium cannot supply

Nobody may claim overnight survival, cutout cures or battery wins without
this. Record the device, OS, browser, install mode (tab vs Home Screen),
output route (speaker, wired, Bluetooth), power state (charging, battery,
saver) and screen state (on via wake lock, locked).

| Scenario | Android Chrome tab | Android installed | iOS Safari tab | iOS Home Screen |
| --- | --- | --- | --- | --- |
| Baseline, screen on (wake lock), 8 h | | | | |
| Screen locked, unplugged, 1 h, then 8 h | | | | |
| + P1 `audioSession=playback` | n/a | n/a | | |
| + P2 Media Session controls visible? | | | | |
| + P3 bridge (live graph) | | | | |
| + P3 alt (rendered WAV `<audio loop>`) | | | | |
| Silent switch on | n/a | n/a | | |
| Alarm or call interruption, then recovery (A3) | | | | |
| Headphones unplugged mid-session (AUD-F6) | | | | |
| Brown cutout reproduction with A4 diagnostics | | | | |

Research context. Verify the bug IDs before quoting them externally; the
summaries came through a research tool.

**Android**

- Chrome documents that Web Audio alone does not take audio focus. Media
  notifications follow HTML media.
- crbug 40779448: Web Audio stopped 10–15 s after screen-off on battery on one
  device.
- A November 2026 report of an Android PWA using Web Audio says it went silent
  about 1 minute after screen-off even with Media Session handlers.
- crbug 578297822: on Android 17 / Chrome 155, `<audio>` failed on JS-driven
  restarts while locked, while native `loop` survived.

**iOS**

- `audioSession.type = 'playback'` is the documented path.
- WebKit 291892: a standalone PWA's Web Audio goes silent after it returns
  from the background. Reportedly fixed in a 26.2 beta.
- WebKit 295518: an iOS 26 PWA `<audio>` regression, fixed in Safari 26.2.
- WebKit 323022: setting `playback` at page load prevented a background media
  freeze (0/7 failures against 7/8).
- WebKit 323104: in a Safari tab, all audio can die silently while the APIs
  report success.
- Screen Wake Lock has worked in Home Screen apps since iOS 18.4.

**Rule:** a resolved `play()` or a `state === 'running'` is never proof of
sound.

## 5. Product direction beyond fixes

A benchmark of well-regarded sleep apps (myNoise, Noisli, A Soft Murmur, White
Noise Lite, Dark Noise, BetterSleep, Rain Rain) shows these are table stakes:

- a clock-time timer;
- a configurable long fade-out;
- saved mixes or favourites;
- a true-black screen mode;
- lock-screen controls;
- offline use.

Complex Noise has none of them yet. Units A5/U7, U8, P2 and P5 cover them.

Two possible differentiators:

- **Presets** ("my brown, EQ'd"): a small `storage.js` feature (S–M).
- **Hearing-calibrated EQ:** myNoise-style calibration on the existing
  biquads (M).

Mixing colours (layers with per-layer gain) is the most-praised feature
elsewhere. It wants A2's gain restructure first; schedule it for a later
campaign (D15).

Evidence on noise and sleep is weak and mixed:

- Riedy 2021 found very-low-certainty evidence.
- A 2026 *Sleep* study reported shorter REM with continuous pink noise at
  40–50 dBA. This is a single study, cited by the research agent; verify it
  before relying on it.
- AAP 2014 measured infant sleep machines above 85 dBA at maximum.

The copy should therefore stay honest ("some people find it masks noise"),
and D14's safety note is cheap and right.

## 6. Repository housekeeping (owner action, no code)

- **Worktrees:** 13 extra worktrees, about 600 MB, all clean. Six are on
  unmerged branches, three on merged branches and four detached. Some share no
  merge base with `main`. Run `git worktree list` and check each one before
  removing it.
- **Remote branches:** 58 in total; 10 merged into `origin/main`. `git branch
  -r --merged origin/main` lists the safe-to-delete set.
- **Pack size:** the 73 MB pack is mostly screenshot PNGs.

## 7. Worker brief template

Every worker brief should contain:

```text
Unit: <ID and title from .codex/IMPROVEMENT_CAMPAIGN_2026-11-30.md section 3>
Base: origin/main at <sha>; branch codex/<unit-slug> (or the stack parent)
Owns (may edit): <exact paths>; must not edit anything else
Read first: AGENTS.md (whole bite list for the area), the unit text, the
  matching evidence probe(s)
Before editing: run the probe(s) and record the failing baseline output
Do: <changes>
Do not: add runtime dependencies or a build step; write the DOM outside app.js;
  replace timerEndsAt with a bare setTimeout; per-frame allocations; second
  graph scans; change defaults without the matching test
Tests to add or change: <list>
Gate: focused tests → npm run check → git diff --check → probe re-run →
  visual check if UI changed → matched profile if perf claimed
Report: diff summary, exact gate output, probe before/after, anything skipped
  and why, remaining risks
```

## Current gate

- Review and planning are complete. This file, the evidence probes and the
  previously uncommitted 13 November records are committed on
  `claude/improvement-campaign-plan` as a **draft PR**.
- No product code has changed. The probes are not wired into any gate. The
  planning branch was not re-run through `npm run check`, because it changes
  no runtime or test file.

## Next safe action

Superseded by the programme mandate above: the defaults are accepted, and
campaign 1 (Q1, Q2 and U2, then Q3, A1, R1 and U1) starts once this PR merges.
The original steps were:

1. Put section 1's decisions to the owner, or confirm the recommended
   defaults.
2. Write the implementation plan: confirm the waves, pick the first batch (Q1,
   Q2 and U2 are decision-free and conflict-free), and dispatch workers with
   the section 7 template.
3. Re-verify `main` before dispatch. If it has moved, re-run the affected
   probes.

## Hard stops

- No runtime dependency or build step without the owner raising it in a PR
  (AGENTS.md).
- No merge, deploy, Pages-source change, branch protection change or branch or
  worktree deletion without explicit owner authority.
- No claim of device survival, cutout cure or battery improvement without
  section 4 evidence.
- Never send repository content or user data to outside services. Public
  research questions only (see the global data rules).

## Final Git state

`claude/improvement-campaign-plan` from `main` at `f023719`. It adds:

- `.codex/IMPROVEMENT_CAMPAIGN_2026-11-30.md`;
- `.codex/evidence/2026-11-30/**`;
- `.codex/PROJECT_REVIEW_2026-11-13.md`, plus the matching
  `.codex/PLAYBACK_CONFIDENCE_HANDOVER.md` pointer update. Both were the
  owner's uncommitted planning records; they are committed unchanged.

## External actions requiring fresh approval

Merging this or any later PR; switching Pages to Actions deployment; branch
protection; pruning branches or worktrees; any device-test publication.

## Programme progress (liaison record)

The [programme plan #57](https://github.com/Blazenetic/complex-noise/pull/57)
and the [interim record #68](https://github.com/Blazenetic/complex-noise/pull/68)
are on `main`. Forge records the first three campaigns under
`cmp_0904a61cdfbe4fb7`, `cmp_fe835523596a4513` and `cmp_5bda6ab4b39745bb`,
respectively.

| Unit | PR | Status |
| --- | --- | --- |
| A1 Transactional audio setup and input normalisation | [#63](https://github.com/Blazenetic/complex-noise/pull/63) | Merged |
| A2 Volume gain, envelopes and EQ headroom | [#72](https://github.com/Blazenetic/complex-noise/pull/72) | Merged |
| A3 Interruption recovery and lifecycle hooks | [#78](https://github.com/Blazenetic/complex-noise/pull/78) | Merged |
| A4 Opt-in playback diagnostics | [#83](https://github.com/Blazenetic/complex-noise/pull/83) | Merged |
| A5 Sleep timer engine and fade | [#82](https://github.com/Blazenetic/complex-noise/pull/82) | Merged with U7 |
| A6 Cubic volume curve and migration | [#84](https://github.com/Blazenetic/complex-noise/pull/84) | Merged |
| A7 Sample-rate sound matching | [#85](https://github.com/Blazenetic/complex-noise/pull/85) | Merged |
| P1 Playback audio session | [#69](https://github.com/Blazenetic/complex-noise/pull/69) | Merged |
| P2 Media Session metadata and actions | [#80](https://github.com/Blazenetic/complex-noise/pull/80) | Merged |
| P3 Media-element bridge experiment | — | Device-gated |
| P4 Let the screen sleep | — | Device-gated |
| P5 Offline service worker and prompted updates | [#74](https://github.com/Blazenetic/complex-noise/pull/74) | Merged |
| Q1 Harness error reporting and CI limits | [#59](https://github.com/Blazenetic/complex-noise/pull/59) | Merged |
| Q2 Documentation navigation | [#58](https://github.com/Blazenetic/complex-noise/pull/58) | Merged |
| Q3 Browser and Node test split | [#61](https://github.com/Blazenetic/complex-noise/pull/61) | Merged |
| Q4 Cross-browser CI | [#77](https://github.com/Blazenetic/complex-noise/pull/77) | Merged with Firefox and WebKit advisory |
| Q5 Tested GitHub Pages artifact | [#73](https://github.com/Blazenetic/complex-noise/pull/73) | Merged and deployed |
| R1 Info layer containment and edge measurement tables | [#64](https://github.com/Blazenetic/complex-noise/pull/64) | Merged |
| R2 Canvas resize and device-pixel ratio | [#66](https://github.com/Blazenetic/complex-noise/pull/66) | Merged |
| R3 Renderer invariant tests | [#70](https://github.com/Blazenetic/complex-noise/pull/70) | Merged |
| R4 Playback idle policy | [#79](https://github.com/Blazenetic/complex-noise/pull/79) | Merged with U8 |
| U1 Keyboard focus and playback semantics | [#62](https://github.com/Blazenetic/complex-noise/pull/62) | Merged |
| U2 Contrast, readable text and reduced motion | [#60](https://github.com/Blazenetic/complex-noise/pull/60) | Merged |
| U3 One document scroller | [#67](https://github.com/Blazenetic/complex-noise/pull/67) | Merged |
| U4 Honest loading state and module preloads | [#65](https://github.com/Blazenetic/complex-noise/pull/65) | Merged |
| U5 PWA identity, icons and content security policy | [#71](https://github.com/Blazenetic/complex-noise/pull/71) | Merged |
| U6 Calm defaults and first run | [#75](https://github.com/Blazenetic/complex-noise/pull/75) | Merged with polish in [#82](https://github.com/Blazenetic/complex-noise/pull/82) |
| U7 Sleep timer controls and countdown | [#82](https://github.com/Blazenetic/complex-noise/pull/82) | Merged with A5 |
| U8 Night mode | [#79](https://github.com/Blazenetic/complex-noise/pull/79) | Merged with R4 |
| U9 `app.js` decomposition | — | Deferred |
| U10 CSS tokens, breakpoints and selector check | [#86](https://github.com/Blazenetic/complex-noise/pull/86) | Merged |
| W1 Cross-browser triage and Stats fixture follow-up | [#81](https://github.com/Blazenetic/complex-noise/pull/81), [#87](https://github.com/Blazenetic/complex-noise/pull/87) | Both merged |

### Decisions reflected in the implementation

- A2 uses independent listening volume and transport gains, colour-aware
  headroom and a final soft ceiling. The envelope model supports browsers
  without `cancelAndHoldAtTime`.
- A6 uses `x³`, with cube-root migration to preserve the saved gain. It keeps
  the legacy gain in sync for rollback, follows complete current-version
  changes across tabs and repairs inconsistent pairs to the quieter gain.
- Q5 packages and deploys in the CI workflow after Chromium passes. The Pages
  source was switched to GitHub Actions.
- P5 starts from its cached shell when available and prompts before reloading
  an update. CI verifies a content-derived cache version and the packaged
  precache inventory. The app remains build-free.

### Open device gates and deferred work

| Item | Remaining evidence or decision |
| --- | --- |
| P3 Media-element bridge | Compare the live graph bridge with the pre-rendered WAV `<audio loop>` variant. Keep the experiment behind a flag, off by default. Any locked-screen claim requires the relevant overnight device results. |
| P4 Let the screen sleep | Keep the wake-lock policy until P2/P3 and the device runs demonstrate playback with the screen locked. |
| [Section 4 device matrix](#4-device-evidence-that-chromium-cannot-supply) | Record audible output on Android Chrome and iOS Safari, in browser and installed modes, including locked-screen sessions and interruptions. Overnight survival, the reported cutout, and device battery impact remain unverified. |
| U9 `app.js` decomposition | Deferred for a separate refactor that preserves the existing state subscriptions and DOM-writing boundary. |

[Platform research](research/) informs the device experiments. The browser
suite measures app behaviour. The device matrix must verify audible output.

### D12 Firefox and WebKit advisory results

Q4 leaves Firefox and WebKit advisory. The earlier WebKit failure on
`1447366` was in the retained edge-table Stats fixture. W1 made the fixture
set its view state before checking the rendered row. The liaison restarted
the five-run count at the U10 merge `835714a`. [Earlier run](https://github.com/Blazenetic/complex-noise/actions/runs/46537306261) · [W1 follow-up](https://github.com/Blazenetic/complex-noise/pull/87)

| Main commit | Firefox passed / skipped / failed | WebKit passed / skipped / failed | Run |
| --- | ---: | ---: | --- |
| `835714a` U10 | 88 / 4 / 0 | 91 / 1 / 0 | [CI](https://github.com/Blazenetic/complex-noise/actions/runs/46539576500) |
| `e66f890` A4 | 91 / 4 / 0 | 94 / 1 / 0 | [CI](https://github.com/Blazenetic/complex-noise/actions/runs/46540823037) |
| `3ce035e` A7 | 93 / 4 / 0 | 96 / 1 / 0 | [CI](https://github.com/Blazenetic/complex-noise/actions/runs/46543458698) |
| `bf854c8` A6 | 98 / 4 / 0 | 101 / 1 / 0 | [CI](https://github.com/Blazenetic/complex-noise/actions/runs/46544399179) |

The streak stands at four of five qualifying main runs, with zero failures. The
[browser skip list](../tests/lib/browser-skips.mjs) records why those tests
are skipped. A docs-only skip supplies no browser evidence. Promoting the
advisory jobs requires five consecutive qualifying runs and the liaison's
decision.
