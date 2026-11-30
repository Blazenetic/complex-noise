import {setup,OUT} from './lib.mjs';
const {server,browser}=await setup();
// 1. slider tap off-thumb & keep-out on scroll
{
const ctx = await browser.newContext({viewport:{width:390,height:844},hasTouch:true,isMobile:true});
const page = await ctx.newPage();
await page.goto(server.origin); await page.waitForFunction(()=>window.complexNoiseStill);
await page.evaluate(()=>document.activeElement.blur());
const b = await page.locator('#volume').boundingBox();
console.log('volume box',b, 'value', await page.inputValue('#volume'));
for (const dy of [0,8,12,18]) {
  await page.evaluate(()=>{document.getElementById('volume').value=0.22});
  await page.touchscreen.tap(b.x+b.width*0.8, b.y+b.height/2+dy);
  await page.waitForTimeout(100);
  console.log(' tap dy',dy,'->',await page.inputValue('#volume'));
}
// keep-out on body scroll
await page.evaluate(()=>{window.__n=0;const m=document.querySelector('main');const o=m.getBoundingClientRect.bind(m);m.getBoundingClientRect=()=>{window.__n++;return o()}});
await page.evaluate(()=>{document.body.scrollTop=400; window.scrollTo(0,400)});
await page.waitForTimeout(400);
console.log('main rect calls after body scroll', await page.evaluate(()=>window.__n), 'bodyScroll', await page.evaluate(()=>[document.body.scrollTop, scrollY, document.scrollingElement.tagName]));
await ctx.close();
}
// 2. reduced motion computed
{
const ctx = await browser.newContext({viewport:{width:390,height:844},reducedMotion:'reduce'});
const page = await ctx.newPage();
await page.goto(server.origin); await page.waitForFunction(()=>window.complexNoiseStill);
await page.locator('#uiChromeMinimise').evaluate(b=>b.click());
await page.waitForTimeout(300);
console.log('reduced-motion animations in minimised:', await page.evaluate(()=>['.minimised-chrome','.ui-chrome-toggle','#playBtn'].map(s=>{const c=getComputedStyle(document.querySelector(s));return s+': '+c.animationName+' '+c.animationDuration})));
await ctx.close();
}
// 3. 200% text
{
const ctx = await browser.newContext({viewport:{width:390,height:844}});
const page = await ctx.newPage();
await page.goto(server.origin); await page.waitForFunction(()=>window.complexNoiseStill);
await page.addStyleTag({content:'html{font-size:200% !important}'});
await page.waitForTimeout(500);
console.log('200% overflow', await page.evaluate(()=>[document.body.scrollWidth, innerWidth]));
await page.evaluate(()=>document.activeElement.blur());
await page.screenshot({path:OUT+'/phone-dark-200pct.png'});
await ctx.close();
}
// 4. first-load focus ring visible?
{
const ctx = await browser.newContext({viewport:{width:1280,height:800}});
const page = await ctx.newPage();
await page.goto(server.origin); await page.waitForFunction(()=>window.complexNoiseStill);
await page.waitForTimeout(500);
console.log('focus-visible on load:', await page.evaluate(()=>document.activeElement.matches(':focus-visible')+' '+document.activeElement.id));
await page.locator('#uiChromeMinimise').scrollIntoViewIfNeeded();
await page.screenshot({path:OUT+'/desk-dark-firstload-focus.png'});
// keyboard slider
await page.focus('#timer'); await page.keyboard.press('ArrowRight'); await page.keyboard.press('ArrowRight');
console.log('timer after 2x ArrowRight', await page.inputValue('#timer'), await page.textContent('#timerValue'), await page.getAttribute('#timer','aria-valuetext'));
await page.keyboard.press('End'); console.log('End', await page.textContent('#timerValue'));
// play with timer, see status
await page.keyboard.press('Home'); for (let i=0;i<4;i++) await page.keyboard.press('ArrowRight');
await page.click('#playBtn',{force:true}); await page.waitForTimeout(1500);
console.log('status playing w/ timer:', await page.textContent('#status'));
console.log('timer remaining ms', await page.evaluate(()=>complexNoiseStill.getTimerRemainingMs()));
// tab-order sanity: is play button reachable via shift-tab? count tabbables
console.log('tabbables', await page.evaluate(()=>[...document.querySelectorAll('button,input,summary,a[href],[tabindex]')].filter(e=>e.offsetParent!==null||e.getClientRects().length).length));
// header semantics
console.log(await page.evaluate(()=>({h:[...document.querySelectorAll('h1,h2,h3,h4')].length, nav:document.querySelectorAll('nav').length, main:document.querySelectorAll('main').length, title:document.title, lang:document.documentElement.lang, nerdAside: document.getElementById('nerdHud').getAttribute('aria-label'), canvasHidden:true})));
// space key on play button
await ctx.close();
}
await browser.close(); await server.close();
