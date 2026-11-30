import { run } from './harness.mjs';
const res = await run(async page => page.evaluate(async () => {
  const { generateNoiseBuffer } = await import('/js/noise.js');
  const out = [];
  const cases = [
    ['default eq0 vol.22', 0,0,0, .22], ['low+12 vol.22',12,0,0,.22], ['low+12 vol.30',12,0,0,.30],['low+12 vol.5',12,0,0,.5],['all+12 vol.22',12,12,12,.22],['all+12 vol.30',12,12,12,.30],['eq0 vol1',0,0,0,1],
  ];
  for (const type of ['brown','pink','fan','white']) for (const [name,l,m,h,v] of cases) {
    const ctx = new OfflineAudioContext(1, 48000*6, 48000);
    const random = Math.random;
    let seed = 1;
    Math.random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
    let buf;
    try {
      buf = generateNoiseBuffer(ctx, type);
    } finally {
      Math.random = random;
    }
    const s = ctx.createBufferSource(); s.buffer = buf; s.loop = true;
    const f1 = ctx.createBiquadFilter(); f1.type='lowshelf'; f1.frequency.value=220; f1.gain.value=l;
    const f2 = ctx.createBiquadFilter(); f2.type='peaking'; f2.frequency.value=1000; f2.Q.value=.85; f2.gain.value=m;
    const f3 = ctx.createBiquadFilter(); f3.type='highshelf'; f3.frequency.value=3500; f3.gain.value=h;
    const g = ctx.createGain(); g.gain.value = v;
    s.connect(f1); f1.connect(f2); f2.connect(f3); f3.connect(g); g.connect(ctx.destination); s.start();
    const r = (await ctx.startRendering()).getChannelData(0);
    let pk=0, ss=0; for (const x of r){pk=Math.max(pk,Math.abs(x)); ss+=x*x;}
    out.push(`${type} ${name}: peak ${pk.toFixed(2)} rmsdB ${(10*Math.log10(ss/r.length)).toFixed(1)}${pk>1?'  CLIPS':''}`);
  }
  return out;
}));
console.log(res.join('\n'));
