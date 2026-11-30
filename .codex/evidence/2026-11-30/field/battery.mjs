import { chromium } from '../../../../node_modules/playwright/index.mjs';
import { startServer } from '../../../../tests/server.mjs';
const ROOT=decodeURIComponent(new URL('../../../../', import.meta.url).pathname).replace(/\/$/, '');
const srv=await startServer(ROOT);
const b=await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});
const ctx=await b.newContext({viewport:{width:390,height:844}}); const page=await ctx.newPage();
await page.addInitScript(()=>{
  window.__c={raf:0,energy:0,style:0,canvasSize:0};
  const r=window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame=cb=>r(t=>{window.__c.raf++;cb(t)});
  const sp=CSSStyleDeclaration.prototype.setProperty;
  CSSStyleDeclaration.prototype.setProperty=function(k,v,p){ if(k==='--still-energy')window.__c.energy++; return sp.call(this,k,v,p)};
});
await page.goto(srv.origin); await page.waitForFunction(()=>window.complexNoiseStill);
async function window10(label,ms=8000){
  await page.evaluate(()=>{window.__c.raf=0;window.__c.energy=0;window.__t0=performance.now();window.__real0=window.complexNoiseStill.getFieldStats();});
  await page.waitForTimeout(ms);
  const o=await page.evaluate(()=>({c:{...window.__c},sec:(performance.now()-window.__t0)/1000,fps:window.complexNoiseStill.getFieldStats().fps}));
  console.log(label.padEnd(34),`rAF/s=${(o.c.raf/o.sec).toFixed(1)}  --still-energy writes/s=${(o.c.energy/o.sec).toFixed(1)}  reported fps=${o.fps.toFixed(1)}`);
}
await window10('paused, field on, visible');
await page.click('#playBtn',{force:true}).catch(async()=>{await page.evaluate(()=>document.querySelector('[id*=play i]')?.click())});
await page.waitForTimeout(1500);
console.log('playing:',await page.evaluate(()=>window.complexNoiseStill.getIsPlaying()));
await window10('playing, visible, 30fps cap');
await page.evaluate(async()=>{(await import('/js/still-field.js')).setStillFieldFps(60)});
await window10('playing, 60 cap');
await page.evaluate(async()=>{(await import('/js/still-field.js')).setStillFieldFps(30)});
await page.evaluate(()=>{Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});document.dispatchEvent(new Event('visibilitychange'))});
await window10('playing, hidden (simulated)',3000);
await page.evaluate(()=>{delete document.visibilityState;document.dispatchEvent(new Event('visibilitychange'))});
await b.close(); await srv.close();
