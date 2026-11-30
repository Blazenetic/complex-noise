# W1 cross-browser triage

Base is `aa1a193a2cb5b6680c8b53bb61d55d85b6c83538`. Counts exclude the
separate Node audio lifecycle invocation. The follow-up is rebased onto
`1fa96c3`, which updates Playwright from 1.62.0 to 1.65.1.

| Ubuntu run | Chromium | Firefox | WebKit |
| --- | --- | --- | --- |
| Q4 before the rebase | 83 passed | 75 passed, 5 skipped, 3 failed | 74 passed, 1 skipped, 8 failed, 0 unfinished |
| Q4 rebased PR head | 85 passed | 77 passed, 5 skipped, 3 failed | 51 passed, 1 skipped, 7 failed, 26 unfinished |
| Pinned main | 85 passed | 78 passed, 5 skipped, 2 failed | 68 passed, 1 skipped, 8 failed, 8 unfinished |
| W1 initial head `da3609d` | 84 passed, 1 failed | 80 passed, 5 skipped, 0 failed | 82 passed, 1 skipped, 2 failed, 0 unfinished |
| W1 serial head `86071d3` | 85 passed | 80 passed, 5 skipped, 0 failed | 82 passed, 1 skipped, 2 failed, 0 unfinished |

[Q4 before rebase](https://github.com/Blazenetic/complex-noise/actions/runs/46489446337)
· [Q4 rebased head](https://github.com/Blazenetic/complex-noise/actions/runs/46491695436)
· [Pinned main](https://github.com/Blazenetic/complex-noise/actions/runs/46492348639)
· [W1 initial head](https://github.com/Blazenetic/complex-noise/actions/runs/46494027449)
· [W1 serial head](https://github.com/Blazenetic/complex-noise/actions/runs/46494835448)

| Case | Classification and evidence |
| --- | --- |
| WebKit loading, dependency failure and initialisation throw | Harness interception. Reloading an already visited URL returned Ready under both fault routes and could enable a control while the entry module was supposedly on hold. Each scenario now uses the real HTTP response on a fresh origin and waits for the disabled controls to be attached. The injection also asserts that its anchor exists. |
| WebKit offline boot and playback | Harness network emulation and activation timing. The emulated-offline navigation ended with an internal WebKit error. The fixture now closes the HTTP origin only after an activated worker controls an online navigation. Playback is checked in the newly loaded document. |
| WebKit cached shell with held response | Harness activation timing. The Q4 request reached the held endpoint. The fixture waits for activation before attempting the held URL and verifies that the resulting navigation is controlled. |
| WebKit waiting worker and release coherence | Harness fixture timing, with Ubuntu verification pending. Pinned-main crashed while sampling geometry. Wait for activation and painted viewport geometry and check both tabs, cache ownership, and reload consent as before. |
| Firefox update layout | Harness resize timing. At 521 px, the HUD ended at 340 px while the update button began at 243.82 px and still reported mobile `max-width: 100%`. A render wait passed five local repeats in each engine, but Ubuntu Chromium observed the same stale mobile style. The fixture now waits for the resized geometry to satisfy the same clearance checks within a bounded interval. |
| WebKit info error stack | Engine console rendering difference. The same injected error reached the console with its message and without its stack in WebKit. Read the Error argument's actual stack and verify the exact resulting entry once. |
| WebKit cross-fade and Firefox initial buffer count | Harness timing. WebKit timed out on the Pink click's actionability check; Q4 Firefox counted zero allocations before asynchronous playback setup resolved. Start with a trusted Play click and wait for playback and source-start events. Dispatch subsequent colour choices from their real DOM controls and assert the replacement count and playing status. |
| WebKit HUD deadline and Firefox uptime | Harness timing. WebKit exceeded the case budget; Q4 Firefox still showed the uninitialised uptime marker, and one local repeat had every row uninitialised. Enable Stats and select tabs deterministically, then await actual playback and populated rows. |
| Firefox source title-bar fold | Harness polling. The original async predicate returned a truthy Promise to Playwright's poller, so the test could press before the next folded-layout frame. Import the hit-test function before polling and wait for the moved header with a synchronous predicate. |
| Firefox Night tap | Engine protocol difference in the harness. The native tap used Chromium CDP; use a touch-enabled Playwright context and the browser's native tap. |

The shipped app and service worker retain their pinned bytes. FF-1 remains
skipped pending A3. WebKit on this Arch host fails Playwright's launch
dependency check, so the remote Ubuntu results supply the WebKit gate.

A3 also waits for initial playback in the buffer-count case. Reconcile that
shared change on rebase and rerun Firefox with the A3 recovery case enabled.

On the initial W1 head, Ubuntu WebKit lost its target page in the multi-tab
update and virtual-clock playback idle cases. The serial head passed the
multi-tab case but still reported a target crash in the idle case. The next
fixture uses smaller live canvases, reduced motion and one-second frame
batches while checking the same idle transition, frame rates, HUD, raster,
and preference persistence.

The serial head also timed out waiting for a successful colour allocation
after the injected failure and rollback. The retry now dispatches a click
from the colour button and waits for the replacement source to be reported.
The 3 s retry budget increased to 8 s. Both cases stay enabled. Ubuntu evidence
on the candidate rebased onto Playwright 1.65.1 is pending.
