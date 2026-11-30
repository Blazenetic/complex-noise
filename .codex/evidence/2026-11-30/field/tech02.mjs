import { chromium } from '../../../../node_modules/playwright/index.mjs';
import { startServer } from '../../../../tests/server.mjs';
const ROOT=decodeURIComponent(new URL('../../../../', import.meta.url).pathname).replace(/\/$/, '');
// pure maths sweep
function radius(w,h,density,depth,reach,intensity){
  const minScale=1/(1+depth); const ww=w/minScale, hh=h/minScale;
  const area=(w*h)/(minScale*minScale);
  const base=Math.min(44,Math.max(26,Math.floor(area/30000)));
  const count=Math.min(150,Math.max(14,Math.round(base*density)));
  return Math.sqrt(ww*hh/count)*(0.8+intensity*0.5)*reach;
}
const vps=[[390,844],[1440,900],[1920,1080],[2560,1440],[3440,1440],[3840,2160],[5120,2880]];
for(const [w,h] of vps){
  // worst case: density .5 min? count low => radius high. depth 1.6, reach 1.6, intensity 1
  console.log(w+'x'+h,'worst r=',radius(w,h,0.5,1.6,1.6,1).toFixed(0),' default r=',radius(w,h,1,0.75,1,0.7).toFixed(0),
   ' density1 depth1.6 reach1.6 I1 =',radius(w,h,1,1.6,1.6,1).toFixed(0));
}
const srv=await startServer(ROOT); const b=await chromium.launch();
const ctx=await b.newContext({viewport:{width:2560,height:1440}}); const page=await ctx.newPage();
const errs=[]; page.on('pageerror',e=>errs.push(e.message)); page.on('console',m=>{if(m.type()==='error')errs.push('console:'+m.text())});
await page.goto(srv.origin); await page.waitForFunction(()=>window.complexNoiseStill);
const r=await page.evaluate(async()=>{const m=await import('/js/still-field.js');
 m.setStillFieldDensity(0.5);m.setStillFieldDepth(1.6);m.setStillFieldReach(1.6);m.setStillFieldIntensity(1);return 1;});
await page.waitForTimeout(3000);
console.log('errors',errs.length, errs[0]);
const s=await page.evaluate(()=>{const st=window.complexNoiseStill.getFieldStats();return {fps:st.fps, radius:st.linkRadius??null, keys:Object.keys(st).slice(0,40)}});
console.log(JSON.stringify(s));
// is callouts/code still painted? check by reading stats
const st=await page.evaluate(()=>window.complexNoiseStill.getFieldStats());
console.log('labels',st.labels, 'edgeLabels',st.edgeLabels, JSON.stringify(st).slice(0,600));
await b.close(); await srv.close();
