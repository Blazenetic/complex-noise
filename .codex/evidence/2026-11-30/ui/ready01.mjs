import {setup,OUT} from './lib.mjs';
const {server,browser}=await setup();
for (const [w,h] of [[390,844],[1280,800]]) {
  const ctx = await browser.newContext({viewport:{width:w,height:h}});
  const page = await ctx.newPage();
  await page.goto(server.origin);
  await page.waitForFunction(()=>window.complexNoiseStill);
  console.log(w, 'active at load:', await page.evaluate(()=>document.activeElement.id||document.activeElement.tagName));
  const order=[];
  for (let i=0;i<8;i++){ await page.keyboard.press('Tab'); order.push(await page.evaluate(()=>{const e=document.activeElement;return (e.id||e.className||e.tagName)+(e.dataset&&e.dataset.type?':'+e.dataset.type:'')})); }
  console.log(' tab order:', order.join(' > '));
  await ctx.close();
}
await browser.close(); await server.close();
