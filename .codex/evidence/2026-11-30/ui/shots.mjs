import {setup,OUT} from './lib.mjs';
const {server,browser}=await setup();
const sizes=[[390,844,'phone'],[1280,800,'desk'],[320,640,'w320']];
for (const [w,h,name] of sizes) for (const theme of ['dark','bone']) {
  const ctx = await browser.newContext({viewport:{width:w,height:h}, deviceScaleFactor: name==='desk'?1:2, hasTouch:name!=='desk', isMobile:name!=='desk'});
  const page = await ctx.newPage();
  const errs=[]; page.on('pageerror',e=>errs.push(String(e))); page.on('console',m=>{if(m.type()==='error')errs.push(m.text())});
  await page.goto(server.origin);
  await page.waitForFunction(()=>window.complexNoiseStill);
  await page.locator(`.theme-seg[data-theme="${theme}"]`).evaluate(b=>b.click());
  await page.evaluate(()=>document.activeElement.blur());
  await page.waitForTimeout(3500);
  await page.screenshot({path:`${OUT}/${name}-${theme}-visible-idle.png`});
  await page.screenshot({path:`${OUT}/${name}-${theme}-visible-full.png`, fullPage:true});
  await page.locator('#playBtn').evaluate(b=>b.click());
  await page.waitForTimeout(6000);
  await page.screenshot({path:`${OUT}/${name}-${theme}-visible-playing.png`});
  await page.locator('#uiChromeMinimise').evaluate(b=>b.click());
  await page.waitForTimeout(3500);
  await page.screenshot({path:`${OUT}/${name}-${theme}-minimised.png`});
  console.log(name,theme,'errors',errs);
  await ctx.close();
}
await browser.close(); await server.close();
