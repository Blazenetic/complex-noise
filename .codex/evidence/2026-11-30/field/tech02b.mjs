import { chromium } from '../../../../node_modules/playwright/index.mjs';
import { startServer } from '../../../../tests/server.mjs';
const srv=await startServer(decodeURIComponent(new URL('../../../../', import.meta.url).pathname).replace(/\/$/, '')); const b=await chromium.launch();
for (const [label,reach] of [['reach 1.6 (radius 2214)',1.6],['reach 1.2 (control)',1.2]]){
 const page=await (await b.newContext({viewport:{width:2560,height:1440}})).newPage(); let errs=0; page.on('pageerror',()=>errs++);
 await page.goto(srv.origin); await page.waitForFunction(()=>window.complexNoiseStill);
 await page.evaluate(async r=>{const m=await import('/js/still-field.js');m.setStillFieldDensity(0.5);m.setStillFieldDepth(1.6);m.setStillFieldReach(r);m.setStillFieldIntensity(1);m.setStillFieldNerd(true);},reach);
 await page.click('#uiChromeMinimise',{force:true}).catch(()=>{});
 await page.waitForTimeout(6000);
 const px=await page.evaluate(()=>{const c=document.getElementById('stillFieldInfo');const d=c.getContext('2d').getImageData(0,0,c.width,c.height).data;let n=0;for(let i=3;i<d.length;i+=4)if(d[i])n++;return n});
 console.log(label,'pageerrors',errs,'info-canvas painted px',px);
 await page.close();
}
await b.close(); await srv.close();
