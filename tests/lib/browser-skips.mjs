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
  ]),
  webkit: new Map([cdpCase]),
};
