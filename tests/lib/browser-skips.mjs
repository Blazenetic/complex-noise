// Exact browser case names only. Keep the remaining cases running on each engine.
const cdpCase = ['boot starts dependency requests while the entry module is in flight',
  'Network throttling in this case uses the Chromium-only DevTools Protocol.'];
const offlineSuspendCases = ['brown', 'green', 'white'].map(colour => [
  `EQ steps on ${colour} stay within 0.5 dB of the louder settled pre-shaper peak`,
  'Firefox lacks OfflineAudioContext.suspend(), which schedules the EQ change at an exact render time.',
]);

export const browserSkips = {
  firefox: new Map([
    cdpCase,
    ...offlineSuspendCases,
    ['audio recovery resumes the existing loop after context suspension',
      'FF-1: recovery/timer check quarantined pending A3. Remove this entry and rerun the case on Firefox after A3.'],
  ]),
  webkit: new Map([cdpCase]),
};
