# Platform playback, PWA and Pages research

Research date: 2026-12-01 (file named for the 2026-11-30 task). All "accessed" dates below are 2026-12-01 unless stated; a few fetched pages report an earlier cache date.

Scope: a no-build, client-side noise app (Web Audio `AudioBufferSourceNode` loop → biquad EQ → gain → analyser) served from a GitHub Pages project subpath. Questions cover `navigator.audioSession`, Media Session, a `MediaStreamAudioDestinationNode` → `<audio>` bridge, a service worker, a Pages Actions deployment, and wake lock / locked-screen behaviour.

Method note: only generic public questions went to the search tool. Nothing about this repository was sent. I preferred primary sources (W3C, MDN, WebKit Bugzilla, Chrome developer docs, GitHub Docs, the actions' own release pages). Where only blogs or issue threads were available I say so and lower the confidence.

---

## Summary of key answers

1. **`navigator.audioSession.type = 'playback'`**: ships in Safari/iOS (MDN and caniuse say 16.4; WebKit engineers say "iOS 17" in bug comments, so treat **17+** as the dependable floor). It is **not in Chrome, Edge or Samsung Internet** (caniuse shows no Chrome support through 160) and is only just in Firefox 163. The default `auto` type makes an `AudioContext` **ambient**, which the iOS silent switch mutes. Setting `playback` fixes that. Feature-detect, set it **before** `resume()` or first sound, and do it from the Play gesture rather than at page load. A page-load set is harmless for sound, but `playback` is exclusive and pauses other apps' audio.
2. **Media Session with Web Audio only**: **Android Chrome shows no notification or lock-screen control** without an `HTMLMediaElement` that is actually playing (at least 5 s long, not volume 0). **iOS Safari** does attach Now Playing to an `AudioContext`, but WebKit only handles play/pause natively and never calls `setActionHandler` callbacks for it. The reliable cross-platform pattern is a real `<audio>` element that is genuinely playing.
3. **`MediaStreamAudioDestinationNode` → `<audio>.srcObject` bridge**: workable but not proven. Evidence is thin, mixed and mostly old. Known risks: silence while `play()` resolves (WebKit 173863, and a WebKitGTK bug in 2026), pitch/distortion bugs when the context's own destination is idle (Chromium 40160849), and no evidence that Android Chrome shows a media notification for MediaStream sources. It must stay behind a flag and be device-tested.
4. **Service worker on a project subpath**: put `sw.js` in the app's directory (not the origin root), register it with a relative URL, and the default scope is already correct. Use network-first for navigations, cache-first for versioned static files, and a manual "reload to update" flow with `SKIP_WAITING` sent by message. Because Pages sends `max-age=600` and you cannot change it, **precache with `cache: 'reload'`** and version the cache name per deploy (inject the commit SHA in CI).
5. **Pages via Actions**: current majors are `actions/configure-pages@v6`, `actions/upload-pages-artifact@v5`, `actions/deploy-pages@v5` (all Node 24). For "deploy only after CI passes", the simplest and safest option is **one workflow with a `deploy` job that `needs:` the CI jobs**. `workflow_run` works but needs a `conclusion == 'success'` check, a branch/event guard, and an explicit checkout of `workflow_run.head_sha`. Switch the source with `PUT /repos/{owner}/{repo}/pages` and `build_type=workflow`.
6. **Wake lock and locked screen**: Screen Wake Lock is Baseline 2025 (Chrome 84, Safari 16.4, Firefox 126). On iOS it works in Home Screen apps from **18.4**. Locks drop whenever the page is hidden, and a locked screen is hidden by definition, so wake lock does not help audio continue. For locked-screen audio, Android Chrome needs a playing media element; **Web Audio alone is throttled or muted after the screen turns off**. iOS Web Audio is "ambient" unless `playback` is set. Behaviour on a locked iPhone is **still unreliable** and needs a real device.

**Top recommendations for this app**

- Add a feature-detected `setAudioSessionPlayback()` call inside the Play handler, before `ctx.resume()`. Restore `auto` on stop only if the app wants other audio to resume.
- Add a hidden, looping, genuinely playing `<audio>` element (a generated WAV of at least 5 s, volume above 0, not zero) wired to Media Session, as the default Android keep-alive. Keep the `MediaStreamAudioDestinationNode` bridge behind a flag as an experiment.
- Set Media Session handlers for `play`, `pause` and `stop`, and set `playbackState` explicitly.
- Ship the service worker at the app directory path with network-first navigation, cache-first static files, and a user-confirmed update. Never call `skipWaiting()` automatically.
- Move deployment to a single workflow: CI jobs → `deploy` job with `needs`, `pages: write` and `id-token: write` on the deploy job only, and a trimmed artifact directory.
- Treat iOS Home Screen background audio as **unverified** until tested on a real device.

---

## 1. `navigator.audioSession.type = 'playback'`

### Findings

**Support (2026).**
- Safari and Safari on iOS: MDN browser-compat-data and caniuse list support from **16.4**. caniuse shows Safari up to 27.3/TP and iOS up to 27.2 as supported (caniuse updated 2026-03-05).
- WebKit staff comments in bugs say "Since iOS 17, you can set the audio session type" (bug 237322 comment 6, 2024-09-25), and an engineer asked a reporter to try it in bug 251532 (2023-11). **Sources disagree on 16.4 vs 17.** The API object exists in 16.4; behaviour was clearly working by iOS 17.
- Chrome, Edge, Opera, Samsung Internet, Chrome for Android: **not supported** (caniuse, Chrome up to 160; MDN BCD `chrome: false`).
- Firefox: "preview" in BCD; caniuse lists **163** as supported.
- Spec: W3C Audio Session Working Draft (13 Nov 2024), editors from Apple and Mozilla. MDN marks it **experimental**, not Baseline.
- Treat it as **progressive enhancement**; no non-Apple browser needs it for the silent-switch fix.

**Types and the default.** MDN's `auto` rule: an `AudioContext` defaults to **ambient**, an `HTMLMediaElement` to **playback**, a microphone track to **play-and-record**. With only Web Audio, the page is ambient. WebKit's own engineers describe Web Audio as "Ambient audio from the system's perspective, and ambient audio is blocked by the system once the app producing it is no longer foreground" (bug 198277 comment 71, 2022). The spec says `playback` is an *exclusive* type: it should not mix with other playback audio and may pause other audio.

**Silent switch.** Ambient audio is muted by the ringer/silent switch; media elements are not. Bug 237322 ("webaudio api is muted when the iOS ringer is muted") is RESOLVED "CONFIGURATION CHANGED" with the fix `navigator.audioSession.type = 'playback'`. Bug 251532 comments confirm `playback` (or `play-and-record`) fixed it for one reporter. Independent write-ups in 2026 agree (a GitHub issue closed 2026-10-26 with a tested iPhone result; an ADR in another project; a blog dated 2026-08-04). These are secondary but consistent.

**Timing.**
- Set `type` **before** the context starts making sound, i.e. before `resume()` or the first `start()`. The MDN example sets it just before `play()`; the real-world fix in a closed 2026 issue set it "right before the app makes a sound". Another project sets it before creating the `AudioContext`. The spec describes the type as a property of the page's session and does not require a user gesture to set it, but I found no authoritative statement either way. **Confidence: medium.**
- The `AudioContext` still needs a user gesture to start or resume on iOS. The audio session setting does not replace that.
- It is a synchronous property assignment; there is no promise. Read `navigator.audioSession.state` (`active`, `interrupted`, `inactive`) and listen to `statechange` if you want to react to interruptions such as phone calls.

**Known regressions and bugs in Home Screen web apps** (WebKit Bugzilla, read in November 2026):
- **291892** (NEW): Web Audio `AudioContext` silent after a Home Screen app returns from background, even after `resume()`. On iOS 26 (public), commenters reported that Web Audio only worked on the **first run** of a Home Screen app, with `resume()` never settling. One commenter on **2025-11-19 reported it fixed in iOS 26.2 beta 3**; the bug is still open and I found no Apple confirmation.
- **295518** (NEW, critical, iOS 26): `<audio>` fails to play on reopening a Home Screen app; `play()` resolves with no sound. Comment 9 (2025-10-16) says it continues in iOS 26 and 26.1 beta 2; no later status. A duplicate (300990) covers video.
- **261554** (RESOLVED FIXED): `AudioContext` suspended in background even with `playback` set; the 17.x regression was reported fixed by iOS 17.5.
- **261858** (NEW): in standalone Home Screen apps on iOS 16/17, the next track does not start after the previous ends in the background, and lock-screen controls stop responding. A 2026-10-18 blog describes WebKit closing the audio session at natural end of playback and iOS refusing to reopen it from the background (secondary source, not Apple documentation).
- **323104** (NEW, 2026-09-01, iOS 18.7 and iOS 27 beta 7): a tab can reach a state where all audio is silent while every API reports success. Triggered in that report by tearing down a `ManagedMediaSource`. Not obviously relevant to this app but shows why "context says running" is not proof of sound.
- **326286** (NEW, 2026-10): iOS 26.2→27 crackle when a microphone with echo cancellation is open. Not relevant unless the app ever captures the microphone.

**Downsides of setting it at page load.**
- `playback` is exclusive: starting audio interrupts other apps' music or podcasts and WebKit maps it to `AVAudioSessionCategoryPlayback`, which does not resume them afterwards (blog dated 2026-08-04, secondary).
- Setting it at load means a user who only opens the app to read or look at settings might lose their music. One 2026 project deliberately sets nothing on open for exactly this reason.
- For a sleep-noise app this exclusivity is arguably wanted at Play time, but not at load.
- Unsupported browsers: the assignment must be guarded; assigning to a missing object throws.

### Recommendation for this app

- Add a small helper (feature detect, try/catch) and call it from the **Play click handler, immediately before `ctx.resume()`**:
  ```js
  function setPlaybackSession() {
    try {
      if ('audioSession' in navigator) navigator.audioSession.type = 'playback';
    } catch { /* ignore */ }
  }
  ```
- Do **not** set it at page load. On Stop (and after a fade-out finishes), set it back to `'auto'` so other apps' audio is not held back by an idle page. If the product owner prefers "sleep timer ends, leave the phone quiet and the session claimed", record that as a decision.
- Do not rely on it for background or lock-screen continuity; it fixes the silent switch and affects focus, but WebKit bugs above show Home Screen behaviour is separate.
- Log `audioSession.state` in the diagnostics panel (if one exists) to help device testing.

**Confidence:** high for the silent-switch fix and Safari support; medium for exact first-version (16.4 vs 17) and for "no gesture needed to set it"; low for Home Screen bug status in iOS 26.2+/27.

### Sources (accessed 2026-12-01)
- MDN `AudioSession.type`: https://developer.mozilla.org/en-US/docs/Web/API/AudioSession/type
- MDN Audio Session API (auto selection, states): https://developer.mozilla.org/en-US/docs/Web/API/Audio_Session_API
- W3C Audio Session WD, 13 Nov 2024: https://www.w3.org/TR/audio-session
- caniuse (data 2026-03-05): https://caniuse.com/mdn-api_audiosession_type
- MDN BCD JSON: https://raw.githubusercontent.com/mdn/browser-compat-data/main/api/AudioSession.json
- WebKit 237322: https://bugs.webkit.org/show_bug.cgi?id=237322
- WebKit 251532: https://bugs.webkit.org/show_bug.cgi?id=251532
- WebKit 198277: https://bugs.webkit.org/show_bug.cgi?id=198277
- WebKit 261554: https://bugs.webkit.org/show_bug.cgi?id=261554
- WebKit 261858: https://bugs.webkit.org/show_bug.cgi?id=261858
- WebKit 291892: https://bugs.webkit.org/show_bug.cgi?id=291892
- WebKit 295518: https://bugs.webkit.org/show_bug.cgi?id=295518
- WebKit 323104: https://bugs.webkit.org/show_bug.cgi?id=323104
- Secondary: https://blog.lans.cloud/ios-silent-switch-web-audio (2026-08-04); https://github.com/AndiMb/scoreview/issues/23 (2026-10-24); https://amsyn.org/articles/iphone-music-pwa-lock-screen-playback (2026-10-18)

---

## 2. Media Session with Web Audio only

### Findings

**Android Chrome.**
- Chrome's own developer docs: "There is no notification for audio from the Web Audio API unless it is played back via an audio element" (Chrome 45 blog, 2015) and "As the Web Audio API doesn't request Android Audio Focus for historical reasons, the only way to make it work with the Media Session API is to hook up an `<audio>` element" (Chrome media-session blog). Those pages are old, but a **2026-11-08 field report** (Chrome 156, Android 16) confirms the behaviour: Web Audio alone gives no notification, no `dumpsys media_session` entry, and the page is throttled/frozen after the screen turns off, with `AudioHardening background playback would be muted ... level: partial` logged.
- A silent looping element fixes that in the same report: Chrome showed the notification with the page's own Media Session metadata and controls, and playback continued with the screen off for several minutes.
- Constraints for the element: duration **at least 5 s** (Chrome requests "full" audio focus only then; web.dev), volume must not be 0 (a 2025-12-17 note says that from Chrome 143 `volume = 0` counts as "not playing" and drops the notification), and audio must be non-silent enough not to be treated as silent (the field report used ±1 amplitude at 8 kHz). Treat that last detail as a single report. **Confidence: medium.**
- Media Session calls only affect the notification when made from the same frame as the media element.
- The user must trigger `audio.play()` with a gesture on Android Chrome (autoplay is blocked for audible media).
- Side effect: a playing element holds **full audio focus**, so other apps' audio pauses (acceptable for a sleep app, but a behaviour change).

**iOS Safari.**
- The W3C spec says the guessed playback state considers media elements first, and "other information SHOULD also be considered, such as WebAudio".
- A third-party doc that read WebKit source says an `AudioContext` does take part in Now Playing and merges `navigator.mediaSession` metadata, but `AudioContext::didReceiveRemoteControlCommand()` only handles **play and pause**, **natively**, by suspending/resuming the graph, and **never calls `setActionHandler` callbacks**. Previous, next and seek are no-ops. Only a real `HTMLMediaElement` dispatches every remote command to handlers (source: boppa.app docs; secondary, but specific, and plausible given the bugs). **Confidence: medium.**
- Practical effect: with Web Audio only, a lock-screen pause might suspend the audio graph without the page knowing, so UI state drifts. With an element, handlers run and the page stays in control.
- iOS also ignores Media Session handlers registered **before** the element is "Now Playing" and falls back to ±10 s skip buttons if previous/next are missing (2026-10-18 blog, secondary). For a noise app, register `play`, `pause`, `stop` after `play()` has resolved.
- Home Screen app caveat: bug 261858 and the iOS 26 element bugs above.

**Minimal reliable pattern (both platforms).**
1. On the Play click: set audio session type (Q1), create/resume `AudioContext`, start the buffer source, then `await keepAliveAudio.play()`.
2. `keepAliveAudio` is an `<audio loop>` with a generated WAV (≥ 5 s, tiny but non-zero amplitude, `volume` ≥ about 0.01), created as a `Blob` URL so there is no extra file. Keep it playing for as long as noise is playing; pause when the noise stops.
3. After `play()` resolves, set `navigator.mediaSession.metadata` and handlers, then `playbackState = 'playing'`.
4. Stop: `pause()` the element, set `playbackState = 'paused'` (or `'none'` once the session is over), and optionally set `audio.src = ''` to dismiss the Android notification (Chrome documents `audio.src = ''` as the way to dismiss).

**Handlers that matter.**
- `play`, `pause`: required for the notification buttons and Bluetooth/headset keys.
- `stop`: supported by Chrome and Safari; use it for "end session" (tear down audio and cancel timer). Register it, but do not depend on it appearing as a button; Android shows play/pause only unless more actions exist.
- Do **not** register `previoustrack`/`nexttrack`/`seekto` unless the app has a meaning for them. On iOS, unregistered actions fall back to skip buttons, so consider registering `null`-safe no-ops only if the skip icons look wrong on a real device.
- Handlers must drive the **Web Audio graph** (and the element), not only the element. Ideally one function `setPlaying(bool)` owns both and sets `playbackState`.

**`playbackState`.** Per Chrome docs, set `playing`/`paused` explicitly because the browser may guess wrongly when media is loading or seeking, and to keep UI in sync with the notification. Because the element is the signal Chrome observes, set `playbackState` to match the **noise** state, not necessarily the keep-alive element's.

### Recommendation for this app
Treat the hidden `<audio>` element as the default keep-alive on Android and iOS, even without the MediaStream bridge. It carries Media Session, the Android foreground-service behaviour and (probably) the iOS Now Playing handlers. Keep the generated tone below audibility, and do not use `muted` or `volume = 0`. Wire one `setPlaying()` through everything.

**Confidence:** high that Web Audio alone yields no Android notification (Chrome docs plus 2026 field report); medium for the iOS split in handler dispatch; medium for the exact minimum amplitude/volume.

### Sources (accessed 2026-12-01)
- Chrome blog, media notifications (2015): https://developer.chrome.com/blog/media-notifications
- Chrome blog, Media Session: https://developer.chrome.com/blog/media-session
- web.dev Media Session: https://web.dev/articles/media-session
- W3C Media Session (2026-06-05 draft): https://www.w3.org/TR/mediasession
- MDN `MediaSession`: https://developer.mozilla.org/en-US/docs/Web/API/MediaSession
- 2026-11-08 Android 16 / Chrome 156 field report: https://github.com/bookorbit/bookorbit/issues/2124
- Japanese tips page with a 2025-12-17 addendum on Chrome 143 and `volume = 0`: https://www.pg-fl.jp/program/tips/mediasession.htm
- iOS `AudioContext` remote-command handling (secondary): https://boppa.app/docs/media-sources/playback/ios
- iOS handler fallback (secondary): https://amsyn.org/articles/iphone-music-pwa-lock-screen-playback
- Stack Overflow, Web Audio and Media Session (2018): https://stackoverflow.com/questions/52226454/

---

## 3. `MediaStreamAudioDestinationNode` → `<audio>.srcObject` bridge

### Findings

**What it is.** The node has one input, no outputs, and exposes a `MediaStream` with one audio track (MDN). Connecting it to an `<audio>` element's `srcObject` lets the element, not the context destination, produce the sound.

**Why people do it.** To get media-element treatment (Media Session, Android notification/foreground service, iOS background handling) for Web Audio output. One commercial noise site is cited in a 2026 WebKitGTK bug as routing its whole mix this way "so that media keys and MediaSession work". A Stack Overflow answer (about 2021-22, from the author of an ambient-sound site) claims on iOS this "tricks Safari into thinking it's a live stream" so it keeps playing in the background.

**Evidence against or for caution.**
- **WebKit 231105** (macOS/iOS, fixed 2022 for macOS; iOS split to 237878): a commenter on iOS 15.1.1 reported that routing Web Audio through `MediaStreamDestination` to an `<audio>` element did **not** avoid the background kill: the Web Audio side of the pipeline was suspended anyway. That conflicts with the later Stack Overflow claim. Different iOS versions, so **sources disagree and neither is current**.
- **WebKit 173863** (NEW since 2017): sound from `createMediaStreamDestination` cannot be heard from an `<audio>` element; `play()` succeeds. A 2025-02 comment says it may no longer reproduce on Safari 18.3 and that a missing `resume()` can cause it.
- **WebKit 325697** (2026-09-29, WebKitGTK 2.52/2.54 on Linux): `play()` resolves, element reports playing, but only silence reaches the audio server. Not iOS, but shows the path is fragile in WebKit ports.
- **Chromium 40160849** (open, migrated from crbug 1157478): random pitch shifts and distortion when output is routed through `MediaStreamDestination` to an element **while the context's own destination outputs silence**. Workarounds given: keep something flowing to the context destination, avoid disconnecting the node, add tiny DC or very-low-amplitude noise so graph processing never stops. Commenters mention Bluetooth, and forcing a fixed `AudioContext` sample rate stopped the pitch glitch on iOS in one report (Jan 2025).
- **Web Audio issue 2293**: Chromium and Firefox differed on whether the element's `currentTime` advances for a destination stream; Firefox's behaviour is correct per the media-capture spec. This matters if code depends on `currentTime`.
- **Android Chrome notification for MediaStream sources**: the only direct evidence I found says it **did not appear in Chrome 71** (2019 tips page), and a 2026 issue reporter says they "haven't verified" it. **No current evidence either way. Treat as unknown.**
- **Double output**: if the same graph also connects to `ctx.destination`, you hear it twice (or phase-comb if slightly offset). Connect the final node to **either** the destination **or** the stream destination, not both. For the analyser, connect it as a side branch only.
- **Latency/sample rate**: the stream path adds buffering and a second clock domain (AudioContext → MediaStream → element). A WebKit engineer noted in 2021 that going through a `MediaStreamAudioDestinationNode` "adds quite a bit of extra work by UA plus additional buffering/latency". This does not matter for a steady noise loop, but fade-outs and sleep-timer ramps may be coarser and `linearRampToValueAtTime` was reported unstable on iOS and some Androids in background (single comment, Jan 2025; low confidence).
- **Background suspension**: the same Chromium thread reports random audio saturation/distortion after some time or after phone calls on mobile (anecdotal).
- **Play gesture**: `audio.play()` on a stream-backed element still needs a user gesture on Android Chrome and iOS, so call it inside the Play click, in the same turn as `ctx.resume()`. If `play()` rejects with `NotAllowedError`, show a "tap to start" state; do not retry silently. Chrome's blog confirms the requirement for `audio.play()` (pointerup/click/touchend).

### Recommendation for this app
- Keep the bridge **off by default behind the flag**. Default path: Web Audio to `ctx.destination` plus a hidden playing `<audio>` keep-alive (Q2).
- When the flag is on: one output only (`gain → analyser branch`, `gain → streamDest`), nothing to `ctx.destination`; set the `AudioContext` `sampleRate` explicitly if tests show pitch drift; keep a near-silent oscillator or DC to the destination only if Chromium's pitch bug shows up.
- Add a runtime self-check: after 2 s, read the analyser RMS and the element's `currentTime`/`paused`; if the element is playing but RMS is zero, fall back to the direct path. (WebKit 323104 shows "API says playing" is not proof.)
- Log which path is active so a device tester can report it.

**Confidence:** medium-low. Few current primary sources; the claims that matter (iOS background, Android notification) are unresolved.

### Sources (accessed 2026-12-01)
- MDN `MediaStreamAudioDestinationNode`: https://developer.mozilla.org/en-US/docs/Web/API/MediaStreamAudioDestinationNode
- WebKit 231105: https://bugs.webkit.org/show_bug.cgi?id=231105
- WebKit 173863: https://bugs.webkit.org/show_bug.cgi?id=173863
- WebKit 325697: https://bugs.webkit.org/show_bug.cgi?id=325697
- Chromium 40160849: https://issues.chromium.org/issues/40160849
- Web Audio issue 2293: https://github.com/WebAudio/web-audio-api/issues/2293
- Web Audio issue 1722 (iOS 11): https://github.com/WebAudio/web-audio-api/issues/1722
- iOS lock-screen thread quoting the "live stream" claim (secondary, 2026-05): https://github.com/cboin1996/songbirdweb/issues/16
- Chrome blog Media Session (gesture note): https://developer.chrome.com/blog/media-session

---

## 4. Service worker on a GitHub Pages project subpath

### Findings

**Scope and registration.**
- Default scope is the directory of the script URL; a worker cannot control a wider path than its own directory unless the response carries `Service-Worker-Allowed` (MDN, web.dev, Chrome Workbox docs). **GitHub Pages cannot set custom headers**, so you cannot widen scope.
- For a project site at `/<repo>/`, put `sw.js` at `/<repo>/sw.js` (the app root) and register with a **relative** URL: `navigator.serviceWorker.register('./sw.js')`. Default scope becomes `/<repo>/`, which is exactly the app. Do not hard-code `/sw.js` (that is the user-site origin root and would 404 or point at another site).
- Scope matching is string-prefix. Use a trailing slash if you pass `scope`. A user-site (`<user>.github.io`) root worker would share an origin with any other project sites under the same account; an app-directory scope avoids stepping on them. Caches and storage are still per-origin, so **use a cache name prefix unique to this app** to avoid collisions with sibling project sites on the same `github.io` origin.
- Service workers need HTTPS; Pages provides it.

**Update checks.**
- The browser checks on navigation within scope, and (with push/sync) if 24 hours have passed. Chrome 68+ and others ignore HTTP cache headers for the **main worker script** by default (`updateViaCache: 'imports'`), so `max-age=600` does not delay worker updates. Imported scripts via `importScripts()` do obey it; set `updateViaCache: 'none'` if you import anything.
- A worker is "updated" if the script is byte-different. **Without a build step you have no hashed filenames, so put a version constant in `sw.js` and have CI rewrite it per deploy** (for example replace a `__BUILD_ID__` token with the commit SHA before the artifact is uploaded). Otherwise a content change that does not touch `sw.js` never triggers an update.

**Cache versioning without a build step.**
- Name the cache `appname-<BUILD_ID>`. In `install`, precache the file list; in `activate`, delete every cache with the app prefix that is not the current one.
- Generate the file list in CI (a `find`/`ls` over the trimmed artifact directory) and inject it as well, so the list cannot drift from what ships. That also keeps dev-only files out of the offline cache.
- **Bypass the HTTP cache when precaching**: use `new Request(url, { cache: 'reload' })`. Pages' `Cache-Control: max-age=600` (confirmed by GitHub Support, repeated in 2026 articles; cannot be changed) means a plain `fetch` in `install` can return a 10-minute-old file from the HTTP cache, giving a new `sw.js` with old assets. This is a documented risk (web.dev: "Service worker caching and HTTP caching"; a 2026 guide recommends `cache: 'reload'`).

**Strategies.**
- **Navigations**: network-first with cache fallback (so a new `index.html` is picked up, and the app still opens offline). Match `request.mode === 'navigate'`. Cache a normalised key (the app's index URL) so `?utm=...` or a trailing difference does not miss. Optionally enable navigation preload to hide worker start-up delay (Chrome, Firefox 99+, Safari 15.4+).
- **Static assets** (same-origin JS, CSS, icons, and the generated audio if any): cache-first from the **versioned** cache, which `install` filled. Because the cache name changes with each deploy, cache-first is safe.
- **Everything else** (other origins, non-GET): do not intercept.

**Safe update flow without `skipWaiting`.**
1. New worker installs and waits (old worker keeps controlling open tabs).
2. Page detects `registration.waiting` (also on `updatefound` → `statechange` to `installed` while `navigator.serviceWorker.controller` is set) and shows a small "Update available — reload" control. Never reload while audio is playing without asking: a sleep session must not be interrupted.
3. User accepts → page posts `{type:'SKIP_WAITING'}` to `registration.waiting`; worker handles it with `self.skipWaiting()`.
4. Page listens for `controllerchange` once (guard against loops) and then reloads.
5. `clients.claim()` in `activate` is optional; skip it unless first-load control matters.
- Do not call `skipWaiting()` in `install`. MDN, Workbox and several 2026 guides warn that it activates a new worker under a page still running old JS.

**Pitfalls.**
- **Stale ES module graphs**: native `import` URLs are cached by URL. Cache-first on unversioned module URLs pins old modules even after `index.html` updates. Because the whole set is precached and the cache name changes per deploy, all modules update together **only if** the new `index.html` is served together with the new cache. If an old page (controlled by the old worker) runs while the new worker is waiting, it keeps using the old cache's modules, which is correct. The dangerous case is mixing: new `index.html` from the network with modules from the old cache. Avoid by (a) navigation being network-first **and** (b) the worker answering module requests from the cache that matches the **worker's own build id**, which is true if you only ever read from the one current cache. Also, only precache the exact module list from CI. Do not "fall through" to a different cache's copy.
- **Opaque responses**: cross-origin `no-cors` responses cache as opaque (status 0, size padded, can use large quota). This app is same-origin, so avoid caching third-party fonts or CDN scripts; if one ever appears, serve it first-party. Always check `response.ok` (and `response.type === 'basic'`) before `cache.put`.
- **Partial/range responses**: `cache.addAll` with `206` responses fails; if the keep-alive audio is ever a real file (not a Blob URL), a Range request needs special handling in the worker. A generated Blob URL avoids this entirely.
- **`addAll` is all-or-nothing**: one 404 aborts install, so no user gets the update. Build the list from the real artifact.
- **Pages `max-age=600`**: even with a perfect worker, the HTTP cache can serve a 10-minute-old `index.html` to a *network-first* fetch. Use `fetch(request, { cache: 'no-cache' })` (revalidate) for navigations inside the worker.
- **Kill switch**: keep a way to ship a `sw.js` that unregisters and clears caches if something goes wrong; with no server-side header control that is the only recovery.
- **iOS**: Home Screen apps keep a separate storage/worker context from Safari; evicted after long disuse (WebKit's 7-day rule applies to script-writable storage for non-installed sites; installed web apps are exempt, but verify on device).
- `scope` and `start_url` in the manifest, and the `<base>`/relative URL handling, must all be under `/<repo>/`.

### Recommendation for this app
- Put `sw.js` beside `index.html`; register with `./sw.js` and `{ updateViaCache: 'none' }` (or the default) after `load`.
- CI step: replace `__BUILD_ID__` with the commit SHA and generate the precache list from the trimmed artifact directory.
- Navigation: network-first (`cache: 'no-cache'`, short timeout, cached `index.html` fallback). Static: cache-first from the current versioned cache only. Install: `cache: 'reload'` requests, no `skipWaiting`.
- UI: a non-modal "Update available" prompt that **waits for the user and never interrupts playback**; apply on the next stop or by tap.
- Add a test that every module reachable from `index.html` appears in the precache list.

**Confidence:** high on scope/registration/update flow (MDN, web.dev, Chrome docs); high on `max-age=600` (GitHub Support statement via a 2018 answer, repeated in 2026 sources); medium on the exact module-graph risk analysis (my reasoning from the primitives, not a single authoritative source).

### Sources (accessed 2026-12-01)
- MDN Using Service Workers: https://developer.mozilla.org/en-US/docs/Web/API/Service_Worker_API/Using_Service_Workers
- web.dev service worker lifecycle: https://web.dev/articles/service-worker-lifecycle
- web.dev service worker caching and HTTP caching: https://web.dev/articles/service-worker-caching-and-http-caching
- Chrome Workbox lifecycle: https://developer.chrome.com/docs/workbox/service-worker-lifecycle
- Chrome Workbox deployment expectations: https://developer.chrome.com/docs/workbox/service-worker-deployment
- Chrome Workbox update handling (SKIP_WAITING message): https://developer.chrome.com/docs/workbox/handling-service-worker-updates
- OpenPWA registration and scope (2026-06-26): https://openpwa.net/reference/service-worker/registration-scope
- Guide recommending `cache: 'reload'` in precache and flagging all-or-nothing `addAll`: https://completefrontend.com/system-design/learn/service-worker-caching
- Pages `max-age=600`, GitHub Support quote (2018): https://webapps.stackexchange.com/questions/119286/ ; 2026 confirmations: https://duofine.com/blog/github-pages-cloudflare-caching and https://devops-daily.com/guides/introduction-to-cicd/06-deployment-strategies-and-environments

---

## 5. GitHub Pages via Actions

### Findings

**Current action versions** (release pages read 2026-11-27 to 2026-11-29):

| Action | Latest | Notes |
|---|---|---|
| `actions/configure-pages` | **v6.0.0** (25 Mar 2026) | Node 24. v5.0.0 was Mar 2024. Only needed for generators that need base-path metadata; a plain static artifact does not need it, though it does enable Pages if not enabled and exposes `base_url`. |
| `actions/upload-pages-artifact` | **v5.0.0** (10 Apr 2026) | Adds `include-hidden-files` input; builds on `upload-artifact@v7`. **Since v4 (Aug 2025) dotfiles are excluded by default.** |
| `actions/deploy-pages` | **v5.0.1** (1 Sep 2026); v5.0.0 on 25 Mar 2026 | Node 24. v4 needed `actions: read`; v4+ pairs with `upload-pages-artifact@v3+`. |
| `actions/checkout` | v7 (June 2026) per 2026 articles | GitHub Docs examples still show `@v6`; I did not read the checkout release page. |

GitHub Docs pages still show `configure-pages@v5`, `upload-pages-artifact@v4`, `deploy-pages@v4` in their examples, so **the docs lag the releases**. Real 2026 workflows use `configure-pages@v6`, `upload-pages-artifact@v5`, `deploy-pages@v5`. Pin by full SHA for supply-chain safety (several 2026 workflows do, with the tag in a comment).

**Required job settings** (GitHub Docs + the action README):
- The deploy job needs `pages: write` and `id-token: write` (OIDC) at minimum; build jobs need only `contents: read`.
- `needs:` must reference the job that uploaded the artifact, or deploy "continuously searches for an artifact that hasn't been created".
- Environment: `github-pages` (created automatically; GitHub recommends restricting deployments to the default branch). Set `url: ${{ steps.deployment.outputs.page_url }}`.
- Concurrency: `group: pages`, `cancel-in-progress: false` to queue rather than fail on overlapping deployments (a 2026 tutorial reports the "in progress deployment" error otherwise).
- The artifact is a gzip of a single tar, under 10 GB, with no symlinks or hard links (GitHub Docs).

**"Trimmed artifact".** Upload only a dedicated directory (for example `_site/` populated by `cp -r` of `index.html`, `js/`, `css/`, `icons/`, `sw.js`, `manifest.webmanifest`), not `path: .`. Reasons: no tests, docs, `.github`, `.codex`, or research files on the public site; no accidental dotfiles (and v4+ excludes them anyway, so a `.nojekyll` would be dropped; with an Actions artifact, Jekyll processing does not run, so `.nojekyll` is unnecessary); smaller precache list for the service worker (Q4).

**Deploy only after CI passes.**

*Option A (recommended): one workflow, `needs`.*
```yaml
on:
  push: { branches: [main] }
  pull_request:
  workflow_dispatch:
permissions: { contents: read }
concurrency: { group: pages, cancel-in-progress: false }
jobs:
  ci:       # existing test/lint jobs
    runs-on: ubuntu-latest
    steps: [ ... ]
  package:
    needs: ci
    if: github.event_name != 'pull_request'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@<sha> # v7
      - run: ./scripts/build-site.sh   # copies files into _site, injects BUILD_ID
      - uses: actions/upload-pages-artifact@<sha> # v5
        with: { path: _site }
  deploy:
    needs: package
    if: github.ref == 'refs/heads/main' && github.event_name != 'pull_request'
    runs-on: ubuntu-latest
    permissions: { pages: write, id-token: write }
    environment:
      name: github-pages
      url: ${{ steps.deployment.outputs.page_url }}
    steps:
      - id: deployment
        uses: actions/deploy-pages@<sha> # v5
```
Advantages: same `GITHUB_SHA` throughout (what CI tested is what is built and deployed), no cross-workflow trust boundary, no `workflow_run` pitfalls, and `needs` fails closed when CI fails. Downside: a CI change means editing one larger workflow, and re-running deploy alone means re-running the chain (acceptable).

*Option B: `workflow_run` after a separate CI workflow.* Works, but:
- The event fires on **every completion** (success, failure, cancelled). GitHub Docs: "A workflow run is triggered regardless of the conclusion of the previous workflow." Add `if: github.event.workflow_run.conclusion == 'success'`. A 2026-11-02 write-up describes a production incident from omitting this.
- For `workflow_run`, `GITHUB_SHA` and `GITHUB_REF` are the **last commit on the default branch**, not the commit CI tested. A plain checkout can deploy a newer, untested commit. Check out `ref: ${{ github.event.workflow_run.head_sha }}` explicitly (or use the SHA the gate job validated), and abort if it is no longer the branch tip if you want strict ordering.
- Filter with `branches: [main]` and check `github.event.workflow_run.event == 'push'` and `head_repository.full_name == github.repository`, so a fork pull request cannot trigger a deploy.
- `workflow_run` is a **privileged trigger**: it can access secrets and write tokens even if the triggering run could not (GitHub Docs; GitHub Security Lab). Never check out or execute pull-request code, and treat artifacts from the triggering run as untrusted data. `actions/checkout@v7` (June 2026) refuses fork PR checkouts in `workflow_run` unless you opt in, per a 2026 article (secondary; I did not read the checkout release notes).
- The workflow file must exist on the default branch for the trigger to fire.
- Runs triggered by `GITHUB_TOKEN` events do not start other workflows, so a CI run started by another workflow's token will not trigger it (a 2026 workflow comments on this).

**Environment and protection.** GitHub creates `github-pages` on first use and (when switching via the UI/API) restricts deployment to the default branch. Keep that rule so only runs on `main` can deploy; optionally add required reviewers.

**Switching the Pages source (REST).**
- Endpoint: `PUT /repos/{owner}/{repo}/pages` (API version header `X-GitHub-Api-Version: 2026-03-10` appears in the current docs). Body parameter `build_type`: `"workflow"` or `"legacy"`. Success is **204 No Content**; errors 400/409/422. Needs repository admin (or "manage GitHub Pages settings") and, for classic PATs, the `repo` scope.
- `gh api -X PUT repos/OWNER/REPO/pages -f build_type=workflow` is the command to run (needs a token with admin on the repo). Verify afterwards with `gh api repos/OWNER/REPO/pages --jq '.build_type, .html_url'`; expect `workflow`.
- If no Pages site exists yet, `POST /repos/{owner}/{repo}/pages` with `build_type: workflow` creates one (201). For a site already on a branch, use `PUT`.
- The docs say `source` "must include the branch name and path" for updates, but `build_type` alone is what the 2026 tutorials use. If the call returns 422, resend with the current `source` object. **This detail was not verified against a live repository.**
- Order of operations to avoid downtime: merge the workflow first, let it run on `main` once, then flip the source (or flip and immediately run `workflow_dispatch`). The branch-built site stays live until the first Actions deployment replaces it. Do not leave both configured as competing publishers.
- This is an outward-facing repository setting change; it should be confirmed by the owner before running.

### Recommendation for this app
- Use **Option A** (single workflow, `package` + `deploy` after `ci` via `needs`), with a `_site/` trimmed artifact, SHA-pinned `actions/upload-pages-artifact` (v5) and `actions/deploy-pages` (v5). Skip `configure-pages` unless something needs its outputs.
- Give only the `deploy` job `pages: write` and `id-token: write`.
- Add a post-deploy smoke test that fetches `…/sw.js?x=$RANDOM` and checks the injected build id (Pages caches for 10 minutes, so use a unique query string for each retry).
- Run the `gh api -X PUT … build_type=workflow` switch only after the first green workflow run, and only with the owner's go-ahead.

**Confidence:** high on action versions (read from release pages), permissions and `needs`, and on `workflow_run` semantics (GitHub Docs); medium-high on the REST call (docs read, not executed); medium on checkout v7 behaviour (secondary).

### Sources (accessed 2026-12-01)
- deploy-pages releases: https://github.com/actions/deploy-pages/releases and README https://github.com/actions/deploy-pages
- upload-pages-artifact releases: https://github.com/actions/upload-pages-artifact/releases
- configure-pages releases: https://github.com/actions/configure-pages/releases
- GitHub Docs, custom workflows for Pages: https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages
- GitHub Docs, publishing source: https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site
- GitHub Docs, REST Pages (version 2026-03-10): https://docs.github.com/en/rest/pages/pages
- GitHub Docs, events that trigger workflows (`workflow_run`): https://docs.github.com/en/actions/writing-workflows/choosing-when-your-workflow-runs/events-that-trigger-workflows
- GitHub Docs, secure use: https://docs.github.com/en/actions/reference/security/secure-use
- GitHub Security Lab, new patterns (workflow_run risks, 2025-01-16): https://securitylab.github.com/resources/github-actions-new-patterns-and-mitigations
- Worked examples (secondary): https://dev.to/sergey_shinder_ab2d943365/our-deploy-workflow-waited-for-ci-to-finish-and-never-asked-whether-it-had-passed-13da (2026-11-02); https://github.com/nobuddyorg/CollectionBuddy/blob/main/.github/workflows/pages-deploy.yml; https://spareilleux.github.io/learn/github-actions/08-pages; https://danielcosenza.com/posts/devops-github-actions-workflow-run-untrusted-artifacts (2026-10-18)

---

## 6. Screen Wake Lock and Web Audio on a locked screen

### Findings

**Screen Wake Lock.**
- Baseline 2025 (MDN). Chrome/Edge 84, Chrome for Android 84, Samsung Internet 14, Firefox 126, Safari 16.4 (caniuse; MDN).
- **iOS Home Screen web apps**: did not work from 16.4 until **iOS/iPadOS 18.4** (WebKit 254545; Apple release notes cited in the bug; progressivewebapps.com, 2026-09-25). On 16.4 to 18.3 `request()` resolved but the screen still dimmed, with no reliable feature test. A comment claiming an iOS 26.1 regression was retracted by its author the same day (browser-detection issue), so I treat 18.4+ as working.
- The spec: locks are released whenever the document becomes hidden, and are **not re-acquired automatically**; `request()` rejects if the page is hidden, not fully active, blocked by policy, or the OS refuses (battery saver). Re-request on `visibilitychange` when playback is still wanted.
- The spec also says a lock "MUST NOT be applicable after the screen is manually switched off". So **wake lock cannot keep the screen on after the user presses the power button**, and it does nothing for audio.

**Web Audio with the screen off.**
- **Android Chrome**: with Web Audio only, Chrome is treated as a background app once the screen turns off. A November 2026 field report (Chrome 156, Android 16, installed PWA): buffered audio ran about a minute, then stopped, the page lost network in standby, and logcat showed `AudioHardening background playback would be muted … level: partial`. A playing `<audio>` element prevented all of that (see Q2). Older reports (howler.js #1253, cited in a 2026-10-24 write-up) say Web Audio loops stopped after the screen went dark while HTML audio kept playing. Manufacturer battery managers (Samsung, Xiaomi etc.) add further kills; the usual user-side fix is "Unrestricted" battery for the browser (secondary sources). **Confidence: medium-high.**
- **iOS Safari tab**: `AudioContext` is suspended when the page goes to the background on iOS (WebKit 231105 comment 21: "On iOS, AudioContext gets suspended when going in the background, whether playing audio or not. In that case, AudioContext can be restarted by calling resume"). `resume()` needs the page to be allowed to autoplay.
- **iOS with `audioSession.type = 'playback'`**: WebKit staff said it "should help for silent mode at least. We need to do more work for the background case" (bug 251532, 2023-11), and bug 261554 shows `playback` plus background suspension was a tracked regression, fixed by iOS 17.5. Whether Web Audio now keeps playing on a locked iPhone is **not established by any primary source I found**. A 2026-06 library issue says iOS Safari "does not allow WebAudio to … continue in the background/lock screen" (maintainer statement, not Apple).
- **iOS Home Screen app**: media-element audio in standalone apps got background support in iOS 15.4 (bug 198277 comments 73–74), and Web Audio there is the weakest path (bug 291892 and bug 295518 above). `visibilitychange` → `resume()` recovery is the common advice (Howler thread cited in 291892), but 291892 says it does not always work.
- Heuristic for freezing: Chrome tries not to freeze or discard tabs that are playing audio (Chrome "heuristics for freezing & discarding"), but this applies to a tab that is *audibly playing via Chrome's audio stack*; a context that was suspended or silent loses that protection (Chromium issue 41398788 describes contexts never suspended showing as "playing fake audio"). **Confidence: low-medium.**

### Recommendation for this app
- Offer wake lock only as an **optional "keep screen on while playing"** toggle (default off for a sleep app: users usually want the screen to turn off). Acquire it on Play, release on Stop, re-acquire on `visibilitychange` if still playing and enabled, and show its state. Feature-detect and expect rejection.
- Do not treat wake lock as a way to keep audio alive. The audio keep-alive is the playing `<audio>` element (Q2) plus, on iOS, `audioSession.type = 'playback'` (Q1).
- On `visibilitychange` to visible (and on `audioSession` `statechange`), if the user expects playback and `ctx.state !== 'running'`, call `ctx.resume()` inside a try/catch and show a "Tap to resume" control if it does not settle. Add a timeout, because `resume()` can hang on iOS Home Screen (291892).
- Document, in the UI help text, that locked-screen playback on iPhone Home Screen apps depends on the iOS version.

**Confidence:** high on wake lock behaviour; medium-high on Android Web Audio; **low** on iOS locked-screen Web Audio and Home Screen behaviour.

### Sources (accessed 2026-12-01)
- MDN Screen Wake Lock API: https://developer.mozilla.org/en-US/docs/Web/API/Screen_Wake_Lock_API
- W3C Screen Wake Lock (2026-11-11 draft): https://www.w3.org/TR/screen-wake-lock
- caniuse wake lock: https://caniuse.com/wake-lock
- WebKit 254545: https://bugs.webkit.org/show_bug.cgi?id=254545
- progressivewebapps.com, media and system APIs (2026-09-25): https://progressivewebapps.com/capabilities/media-and-system
- OpenPWA wake lock (2026-06-26 / compatibility 2026-09-03): https://openpwa.net/reference/capabilities/wake-lock
- WebKit 231105, 251532, 261554, 198277, 291892, 295518 (links in Q1/Q3)
- Android field report: https://github.com/bookorbit/bookorbit/issues/2124
- Timer-app write-up on Web Audio vs `<audio>` with screen off (2026-10-24): https://github.com/Estaed/Sthenos/blob/main/reports/2026-10-24-rest-alert-screen-off.md
- Chromium 41398788: https://issues.chromium.org/issues/41398788
- Android-side explanation (secondary): https://www.veilsleep.app/android-audio-stops-playing

---

## Where sources disagree

- **First Safari version for `audioSession`**: MDN/caniuse say 16.4; WebKit engineers say iOS 17. Use 17 as the safe floor; feature detection makes the difference moot.
- **Whether routing through `MediaStreamAudioDestinationNode` keeps iOS Web Audio alive in the background**: a 2021 WebKit comment (iOS 15.1) says no; a later Stack Overflow answer says yes. Neither is recent. Unresolved.
- **Whether Android Chrome shows a notification for MediaStream-backed elements**: one 2019 page says no (Chrome 71); one 2026 reporter has not tested; no primary source. Unresolved.
- **Home Screen audio on iOS 26.x**: bug 291892 comments claim a fix in iOS 26.2 beta 3; bug 295518 is still NEW and was reported broken in 26.1. No Apple statement.
- **Docs vs releases for Actions versions**: GitHub Docs examples use `@v4/@v5`; release pages show `@v5/@v6`.

## Open questions needing a real device

1. **iPhone, Safari tab, iOS 17/18/26/27**: with `audioSession.type = 'playback'` set in the Play handler, does noise play with the silent switch on? Does it continue after the screen locks, and for how long (5 min, 30 min, 8 h)?
2. **iPhone, Home Screen app, current iOS**: after force-quit and relaunch, does `ctx.resume()` settle and produce sound (bugs 291892, 295518)? After backgrounding for 10+ minutes? Does the lock-screen pause/play reach the page's handlers when the keep-alive `<audio>` is playing vs when only Web Audio is?
3. **iPhone**: with the `<audio>` keep-alive, does a sleep-timer fade-out and end behave (no next-track fallback buttons, no "stuck" Now Playing after Stop)? Does `audio.src = ''` clear Now Playing?
4. **iPhone**: with the MediaStream bridge on, does audio survive screen lock, and does Media Session show correct state? Any pitch change or distortion after 10 min, a phone call or a Bluetooth route change?
5. **Android Chrome (Pixel and Samsung, Android 14–16)**: does the keep-alive `<audio>` produce the notification and lock-screen control, and does noise continue with the screen off for 8 h with default battery settings (and with Samsung/Xiaomi "optimised" battery)? Does `volume` of 0.01 or a very quiet tone still count as playing (Chrome 143+ rule)?
6. **Android Chrome**: with the MediaStream bridge, is a media notification shown at all? Is the element treated as playing with the screen off?
7. **Android**: does a notification pause (via Media Session `pause`) correctly stop both the element and the Web Audio graph, and does `playbackState` stay in sync after a headset button press?
8. **Audio focus side effects**: how do phone calls, alarms and other apps' playback interact with `playback` on iOS and with the element's full audio focus on Android (does the noise resume after a call, or should it?).
9. **Wake lock**: iPhone Home Screen 18.4+ and Android; does the toggle hold across a phone call, and is it rejected in battery saver?
10. **Service worker on iOS Home Screen**: after an install, offline launch works? After a deploy, does the "Update available" prompt appear, and does `controllerchange` reload leave audio state sane? Is anything evicted after a week unused?
11. **Pages cache**: after a deploy, how long until `sw.js` and `index.html` update on a phone (verify that `cache: 'reload'` and `no-cache` avoid the 10-minute window)?
12. **REST switch**: confirm that `gh api -X PUT repos/OWNER/REPO/pages -f build_type=workflow` returns 204 on the real repository without needing `source`, and that the first Actions deploy replaces the branch site without downtime.
