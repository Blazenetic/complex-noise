/**
 * The render loop — the only place a frame is defined.
 *
 * One frame is: accept a timestep, advance the two clocks, step the
 * simulation, then paint four stages in a fixed order (trail, links, nodes,
 * info). Everything else in `js/still-field/` is called from here.
 *
 * ## The rules that keep it cheap
 *
 * This runs for eight hours on a phone, so every per-frame cost is an overnight
 * battery cost:
 *
 * - **Frame rate is capped, and the cap is a setting** (30 / 45 / 60). Motion is
 *   integrated from real elapsed time, so the field drifts at exactly the same
 *   rate whichever cap is chosen — including the trail, whose decay is a rate
 *   per second rather than a per-frame alpha.
 * - **The loop stops when the page is hidden.** Requesting frames the browser
 *   will only throttle still wakes the compositor; not asking is free.
 * - **Steady-state paint allocates nothing.** Changing strings use quantised
 *   tables built lazily and grown as needed, and the
 *   trail's alpha rides `globalAlpha` rather than an `rgba()` string for
 *   exactly this reason.
 * - **The timestep is capped** at `MAX_STEP_S`. After a stall or a hidden tab,
 *   integrating the true elapsed time in one go would teleport the field.
 * - **Instrumentation is opt-in.** `performance.now()` between stages, graph
 *   telemetry and the info layer all cost nothing when Stats is off.
 */

import { view, surfaces, applyCanvasVisibility, clearFieldCanvas, clearInfoCanvas } from './view.js';
import { settings } from './settings.js';
import { clock } from './clock.js';
import { telemetry, FPS_SMOOTH, resetTelemetry } from './telemetry.js';
import { population, stepNodes } from './nodes.js';
import { getStillAudioMetrics } from './audio-metrics.js';
import { energy, publishEnergy, ENERGY_SMOOTH } from './energy.js';
import { getIsPlaying } from '../audio.js';
import { drawLinks } from './link-pass.js';
import { drawNodes } from './node-pass.js';
import { beginCalloutFrame, drawCallouts } from './callouts.js';
import { drawEdgeAnnotations, resetEdgeSlots } from './edge-labels.js';
import { layoutCodeTicker, drawCodeTicker, isCodeVisible, forgetCodeTicker } from './code-ticker.js';

/** Longest timestep we will integrate in one go, after a stall or a hidden tab. */
const MAX_STEP_S = 0.1;
const IDLE_FPS = 15;

/**
 * The trail's fill. Opaque black, and constant — see the note in `draw()` for
 * why the decay is carried on `globalAlpha` instead of on this colour.
 */
const TRAIL_FILL = '#000';

let rafId = null;
let lastFrameMs = 0;
let lastDrawMs = 0;
/** Whether info paint failed and is disabled for the rest of the page. */
export let infoFailed = false;

function frame(nowMs) {
  rafId = requestAnimationFrame(frame);

  if (!settings.enabled || settings.intensity <= 0.01) {
    stopLoop();
    applyCanvasVisibility(settings.enabled);
    energy.level = 0;
    publishEnergy(0);
    // Without this the last painted frame would sit frozen on screen, because
    // the residual clear that normally erases it only runs while the loop does.
    clearFieldCanvas();
    clearInfoCanvas();
    return;
  }

  // Frame cap. Keep the fractional remainder against the display's RAF clock:
  // resetting the slot to `nowMs` makes 45 fps on a 60 Hz display become 30.
  // The one-ms tolerance absorbs timestamp jitter. Skip missed slots after a
  // stall rather than rendering a burst to catch up; simulation still uses the
  // actual elapsed time below, never this scheduling clock.
  const frameInterval = 1000 / (settings.idle ? IDLE_FPS : settings.fps);
  const elapsed = nowMs - lastDrawMs;
  if (elapsed < frameInterval - 1) return;

  const dt = Math.min((nowMs - lastFrameMs) / 1000, MAX_STEP_S);
  lastFrameMs = nowMs;
  lastDrawMs += Math.floor((elapsed + 1) / frameInterval) * frameInterval;
  if (dt <= 0) return;
  telemetry.dt = dt;

  // Measured from real elapsed time, not the speed-scaled clock, so the readout
  // reports the frame rate rather than the drift rate.
  const smoothK = 1 - Math.exp(-FPS_SMOOTH * dt);
  telemetry.fps += (1 / dt - telemetry.fps) * smoothK;

  const speed = view.reducedMotion ? settings.speed * 0.35 : settings.speed;
  const adt = dt * speed;   // the animation clock advances at the user's speed
  clock.drift += adt;
  clock.real += dt;

  const instrumented = settings.nerd && !settings.idle;
  const prepareInfo = instrumented && !infoFailed && Boolean(surfaces.infoCtx);
  const workStart = instrumented ? performance.now() : 0;
  update(adt, dt, instrumented, prepareInfo);
  const afterUpdate = instrumented ? performance.now() : 0;
  draw(adt, dt, instrumented, prepareInfo, afterUpdate, smoothK);

  if (instrumented) {
    telemetry.frameMs += (performance.now() - workStart - telemetry.frameMs) * smoothK;
    telemetry.msUpdate += (afterUpdate - workStart - telemetry.msUpdate) * smoothK;
  }
}

/** Advance the simulation: audio in, node state and the spatial grid out. */
function update(adt, dt, collectGraph, prepareInfo) {
  const m = getStillAudioMetrics();
  // Weight overall a little higher so brown/pink still feed the cyan spark
  // ramp; white remains the liveliest, but the gap is smaller.
  const audioBoost = Math.min(1, (0.5 * m.overall + 0.3 * m.mid + 0.2 * m.high) * 1.75);
  telemetry.probeAudio = audioBoost;

  // Smoothed, intensity-scaled energy for the CSS variable the UI reacts to.
  const targetEnergy = m.overall * settings.intensity * (getIsPlaying() ? 1 : 0.06);
  energy.level += (targetEnergy - energy.level) * (1 - Math.exp(-ENERGY_SMOOTH * adt));
  publishEnergy(energy.level);

  // Callout envelopes are per-node but their coefficients are per-frame, so
  // they are computed once here and applied inside the node step.
  if (prepareInfo && settings.callouts) beginCalloutFrame(dt);
  stepNodes(adt, dt, audioBoost, m.overall, collectGraph, prepareInfo && settings.callouts);
}

function draw(adt, dt, instrumented, prepareInfo, tAfterUpdate, smoothK) {
  const ctx = surfaces.fieldCtx;
  const nodes = population.nodes;
  const n = nodes.length;

  // Soft residual clear — leaves a calm trail instead of a hard wipe.
  //
  // `destination-out` subtracts alpha rather than painting the page background
  // over the previous frame. Painting it would work, but only if the fill
  // exactly matched `--bg`, and after a few hundred frames the canvas would be
  // fully opaque — burying the background gradient and the Still Texture
  // underneath it. Subtracting alpha keeps the canvas genuinely transparent, so
  // both still show through, and the theme no longer has to hand this function
  // a matching colour.
  //
  // The decay is a rate per second, not a per-frame constant: the frame cap is
  // a user setting, and a fixed per-frame alpha would quietly halve every trail
  // the moment somebody moved it from 30 to 60.
  //
  // The decay rides `globalAlpha` rather than the fill colour. `destination-out`
  // computes `Da' = Da · (1 − Sa)` and `Sa` is the fill's own alpha multiplied
  // by `globalAlpha`, so the two are arithmetically identical — but a constant
  // fill string is not built, parsed and thrown away thirty times a second.
  ctx.globalCompositeOperation = 'destination-out';
  ctx.globalAlpha = 1 - Math.exp(-settings.trail * dt);
  ctx.fillStyle = TRAIL_FILL;
  ctx.fillRect(0, 0, view.w, view.h);
  ctx.globalCompositeOperation = 'source-over';

  drawLinks(ctx, nodes, n, adt, instrumented, prepareInfo);
  const tAfterLinks = instrumented ? performance.now() : 0;

  drawNodes(ctx, nodes, n);
  const tAfterNodes = instrumented ? performance.now() : 0;

  ctx.globalAlpha = 1;
  ctx.shadowBlur = 0;

  // A failed info canvas stays disabled for this page. Core field painting
  // and the HUD's frame and graph counters continue on subsequent frames.
  if (prepareInfo) {
    try {
      drawInfoLayer(nodes, n, dt);
      surfaces.infoCleared = false;
    } catch (error) {
      infoFailed = true;
      resetEdgeSlots();
      forgetCodeTicker();
      telemetry.calloutFlips = 0;
      telemetry.msInfo = 0;
      // Reset the backing store to discard partial ink and any unbalanced
      // transforms or saves without calling the failing paint context again.
      if (surfaces.info) surfaces.info.width = surfaces.info.width;
      surfaces.infoCleared = true;
      console.error('Still Field info layer disabled:', error);
    }
  }

  if (!prepareInfo || infoFailed) {
    telemetry.labels = 0;
    telemetry.edgeLabels = 0;
    telemetry.edgeSlots = 0;
    telemetry.modesOnScreen = 0;
    // Nothing is laying the listing out any more, so its recorded corner is
    // stale from here on — and its raster is a megabyte held for an overlay
    // that is off. Both self-guard, so calling this every frame is two
    // comparisons.
    forgetCodeTicker();
    clearInfoCanvas();
  }

  if (instrumented) {
    telemetry.msLinks += (tAfterLinks - tAfterUpdate - telemetry.msLinks) * smoothK;
    telemetry.msNodes += (tAfterNodes - tAfterLinks - telemetry.msNodes) * smoothK;
    if (!infoFailed) telemetry.msInfo += (performance.now() - tAfterNodes - telemetry.msInfo) * smoothK;
  }
}

/**
 * The info layer, on its own canvas, cleared outright every frame.
 *
 * Order matters. The listing claims its corner before anything else is placed,
 * so callouts and dimensions can treat it as one more region to stay out of —
 * and it is painted last so it sits on top of the field's own lines.
 */
function drawInfoLayer(nodes, n, dt) {
  const ctx = surfaces.infoCtx;
  if (!ctx) return;

  ctx.clearRect(0, 0, view.w, view.h);
  ctx.shadowBlur = 0;
  ctx.lineCap = 'butt';
  ctx.lineJoin = 'miter';

  layoutCodeTicker();
  // `drawEdgeAnnotations` is the only thing that recounts held slots, so every
  // path that skips it has to say so. Leaving the last count standing is how
  // the HUD ends up reporting "0 shown · 6 slots held" over a field that is
  // holding nothing at all.
  if (!settings.edges) telemetry.edgeSlots = 0;
  telemetry.edgeLabels = settings.edges ? drawEdgeAnnotations(ctx, dt) : 0;
  telemetry.labels = settings.callouts ? drawCallouts(ctx, nodes, n) : 0;
  if (!settings.callouts) telemetry.modesOnScreen = 0;
  if (isCodeVisible()) drawCodeTicker(ctx, dt);

  ctx.globalAlpha = 1;
  ctx.setTransform(view.dpr, 0, 0, view.dpr, 0, 0);
}

// ----------------------------------------------------------
// Loop control
// ----------------------------------------------------------

export function stopLoop() {
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
  resetTelemetry();
  // The one place every way of stopping converges: the field switched off, the
  // intensity dragged to zero, or the page hidden. A locked phone should not be
  // holding a 1.7 MiB transcript raster for the rest of the night.
  forgetCodeTicker();
}

export function startLoop() {
  if (rafId) return;
  if (!settings.enabled || settings.night) return;
  if (document.visibilityState === 'hidden') return;
  // Reset the clock so the first step after a pause is a normal one rather than
  // however long the app sat idle.
  lastFrameMs = performance.now();
  lastDrawMs = lastFrameMs - 1000 / (settings.idle ? IDLE_FPS : settings.fps);
  rafId = requestAnimationFrame(frame);
}

/**
 * Stop drawing entirely while the page is hidden. A backgrounded tab still runs
 * throttled animation frames, and on a phone that is a locked screen quietly
 * spending battery for eight hours.
 */
export function handleVisibilityChange() {
  if (document.visibilityState === 'hidden') {
    stopLoop();
  } else if (settings.enabled) {
    startLoop();
  }
}
