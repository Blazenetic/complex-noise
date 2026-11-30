# Project review and proposed next campaign — 13 November 2026

## Authority, candidate and outcome

The user approved merging PRs #54–#56, then requested a deep project review
with subagents to identify the work required next. This authorises the merges,
read-only audit and planning records. This report proposes work; it does not
accept implementation, further commits, publication, deployment or device work.

Reviewed repository: `Blazenetic/complex-noise`, main
`f023719676538c0ffc17e0e8abb6668a92570ca0`. All three approved PRs are merged:

| PR | Merge commit |
| --- | --- |
| [#54 — EQ persistence](https://github.com/Blazenetic/complex-noise/pull/54) | `ff17ab8c3fbc7f773858be5eff5c843a088b66ae` |
| [#55 — source failure recovery](https://github.com/Blazenetic/complex-noise/pull/55) | `dface5ac5065768aeeb3436eddaa313ee75868de` |
| [#56 — timer status](https://github.com/Blazenetic/complex-noise/pull/56) | `f023719676538c0ffc17e0e8abb6668a92570ca0` |

The player is usable. **DO NOT APPROVE closing reliability work yet:** the audit
found one major recovery defect and several narrower reproducible gaps. These
are pre-existing outside the merged PR scopes, not evidence that those merges
should be reversed. No open PRs or issues were returned by the final `gh`
inventory. No new product changes were made during this review.

## Evidence-backed findings

### TECH-01 / READY-02 — major: partial audio setup prevents recovery

`js/audio.js:224–270` assigns `audioCtx` before its permanent graph is complete;
a retry sees a context and skips construction. Independent Chromium fault
injection reproduced failures after one-time filter/gain creation and permanent
connection exceptions, even after the injected failure was removed. A gain
creation failure also allowed a source to start while `isPlaying` stayed false;
`stop(false)` then failed to dispose that source. A connection failure permitted
a Playing status over an incomplete graph. No-fault playback succeeded.

Smallest coherent PR: prepare the complete graph privately, clean partial
resources on failure, and publish ownership only on success. Define truthful
closed-context handling. Cover allocation and connection failure/retry, partial
source cleanup, cancellation, deadlines and wake locks. Fault injection proves
the conditional failure, not its frequency on physical devices.

### READY-01 — high priority: first load steals focus

`js/app.js:730–735` restores focus when the active element is the body, including
the immediate `uiChrome.subscribe(renderChrome)` callback at boot. Independent
Chromium checks at 320, 390 and 1280 px focused `uiChromeMinimise` on first load;
forward Tab then reached Still Equaliser, bypassing the earlier playback controls.

Smallest PR: transfer focus only on a real hidden-to-visible transition. Prove
fresh load preserves initial focus and forward keyboard access, while repeated
minimise/restore and Escape still move focus to visible controls.

### TECH-02 — minor: valid Field Lab settings exceed label capacity

`js/still-field/edge-labels.js:205` rejects a link radius above 2000 units. At
2560×1440 CSS pixels, density 0.5, depth 1.6, reach 1.6 and intensity 1 produce
radius 2213.739790 and repeated `Edge measurement table ends at 2000 u` errors,
interrupting the remaining info-layer paint. Dimensions off stops further errors;
a matched 1920×1080 viewport remains below the bound without errors.

Smallest PR: reconcile the supported world envelope with a bounded, truthful
text representation and review its allocation budget. Do not remove the guard
or silently clamp real measurements. Exercise combined extrema, resize,
dimensions toggling, continued callout/source paint and retained memory bounds.

### TECH-03 — minor: volume input removes the colour-switch mute point

`js/audio.js:495` cancels the pending switch's gain automation. In independent
Chromium DOM-control checks, white selection followed immediately by volume
0.22→0.23 started the replacement at gain 0.230000004 in 3/3 runs. The matched
no-volume-input control started at gain 0 in 3/3 runs. This permits an abrupt
waveform transition; physical audibility was not measured.

Smallest PR: arbitrate volume and replacement automation. The latest volume
must become the fade-in target while replacement retains its mute point. Cover
volume during the dip, rapid selections, pause/play, failure and expiry.

### READY-03 — minor: operating navigation is stale

`docs/agent-operations.md` and `CONTRIBUTING.md` name uppercase documentation
paths absent on this case-sensitive checkout. `docs/readme.md` calls Phase 5's
handover active. The previous playback handover still described the new PRs as
open before this closeout. Parent source inspection confirmed these cases.

Smallest documentation unit: fix current links and navigation, clearly mark
historical checkpoints, retain their evidence, and validate local Markdown
paths. Keep `.codex/FRESH_SESSION.md` a stable entry point, not a dated status file.

### TECH-04 — lower priority: oversized finite timer values overflow timeouts

`js/audio.js:52` and `:537` enforce a lower bound without the UI's upper bound.
Independent Chromium injection of stored `1e300` produced a 3.6e306 ms deadline
while the slider showed 10, and 22 rearming callbacks in roughly 80 ms. A normal
10-hour setting produced zero callbacks in the same observation. Current controls
cannot produce that stored value. Malformed text, Infinity and negatives fell
back safely in the reviewed cases.

Follow-up: one shared finite range for restored and incoming timer values;
prove invalid values cannot create an immediate timeout-rearming loop.

## Proposed next campaign

Four separate reviewable PRs, preserving sound, defaults and the static
zero-runtime-dependency architecture:

1. Transactional audio graph setup and recoverable retry (TECH-01).
2. First-load keyboard focus, independently parallelisable (READY-01).
3. Supported renderer bounds and bounded measurement representation (TECH-02).
4. Gain-automation ownership during overlapping controls (TECH-03).

Keep audio PRs serial or stacked because they share ownership. Documentation
cleanup is a small accompanying unit; timer input hardening follows the more
reachable failures. Each code PR needs a failing baseline control, focused
behaviour checks, `npm run check`, `git diff --check` and review at the actual
candidate. Renderer memory/performance claims need matched evidence; a passing
unit test of rejection does not prove supported settings stay representable.

This is a proposed plan, not accepted implementation authority. First safe action
for a new implementation task: establish its accepted unit, current base,
checkout ownership and write scope before edits.

## Verification, coverage and limits

- Parent on merged main: `npm run check` PASS, lint, 11/11 lifecycle and 45/45
  Chromium tests, browser run 15.2 s. `git diff --check` PASS. Main was clean,
  synced and at zero upstream divergence before these planning records.
- Sol 6.1/high reviewer: complete browser/lifecycle suite source read, targeted
  Chromium fault/control experiments above, hidden-loop checks and import DAG
  check (`cycles: []`). Rejected resume recovered after pause/play once rejection
  was removed. No duplicate full-suite run or matched performance profile.
- Terra 6.1/high researcher: first-load focus, one-time graph setup failure,
  bounded viewport checks, focused immersion and interactive-control tests;
  both browser selections 1/1, lifecycle suite 11/11 on each invocation.
- Parent independently inspected the owner paths, subscriptions, bound guard,
  gain cancellation, timer parsing and stale links. Fault experiment receipts
  above are independent reviewer reports, not separately rerun parent tests.
- This was a bounded audit, not exhaustive correctness or accessibility proof.
  The name/height control test does not establish width, contrast or screen-reader
  behaviour. Chromium's autoplay override does not prove real-browser gesture
  policy compatibility.
- Physical Android/iOS playback, pinch zoom, interruptions, lock/background,
  sleep deadlines and overnight output need a recorded device/OS/browser/output
  route. The brown cutout investigation remains unresolved. No battery or
  physical-audibility improvement is claimed.
- Cold-start offline support is a separate product/cache-update decision. The
  existing documented limitation alone does not justify adding a service worker.

## Handover and Git state

Repository: `/mnt/FastSSD/main/code/active/complex-noise`, main at `f023719`.
Only `.codex/PROJECT_REVIEW_2026-11-13.md` and the playback handover are written
by this review/planning closeout. Final state: **intentionally uncommitted with
handover**; source, tests and runtime assets remain at the validated merge.
No workers or PR watches remain active. Existing worktrees are preserved.
Commit/push/publication of these planning records and implementation of the
proposed units require authority for those actions.
