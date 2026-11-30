import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const { generateNoiseBuffer } = await import(pathToFileURL(resolve(process.argv[2], 'js/noise.js')));
const { generateMeasuredNoiseBuffer } = await import('../../../../js/noise.js');
const random = Math.random;
function seeded(seed, fn) {
  Math.random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  try {
    return fn();
  } finally {
    Math.random = random;
  }
}

let count = 0;
for (const type of ['brown', 'pink', 'white', 'green', 'fan', 'rain']) {
  for (const sampleRate of [44100, 48000, 96000]) for (const seed of [1, 2, 3]) {
    const context = {
      sampleRate,
      createBuffer(_channels, length) {
        const data = new Float32Array(length);
        return { getChannelData: () => data };
      },
    };
    const before = seeded(seed, () => generateNoiseBuffer(context, type).getChannelData(0));
    const { buffer, peak, rms } = seeded(seed, () => generateMeasuredNoiseBuffer(context, type));
    const after = buffer.getChannelData(0);
    assert.deepEqual(Buffer.from(after.buffer), Buffer.from(before.buffer), `${type}/${sampleRate}/${seed}`);
    let measuredPeak = 0;
    let squares = 0;
    for (const sample of after) {
      measuredPeak = Math.max(measuredPeak, Math.abs(sample));
      squares += sample * sample;
    }
    assert.equal(peak, measuredPeak);
    assert.ok(Math.abs(rms - Math.sqrt(squares / after.length)) < 1e-12);
    count++;
  }
}
console.log(`${count} byte-identical buffers with matching peak and RMS`);
