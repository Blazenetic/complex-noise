import {setup,OUT} from './lib.mjs';
const {server,browser}=await setup();
for (const [w,h] of [[390,844],[320,640]]) {
const ctx = await browser.newContext({viewport:{width:w,height:h},hasTouch:true,isMobile:true});
const page = await ctx.newPage();
await page.goto(server.origin); await page.waitForFunction(()=>window.complexNoiseStill);
const r = await page.evaluate(()=>{
  const out={small:[], overflow:null, landmarks:{}, h1:document.querySelectorAll('h1,h2,h3').length};
  const sel='button,input,summary,a,[role=switch],[role=tab]';
  for (const el of document.querySelectorAll(sel)) {
    const b=el.getBoundingClientRect(); if(!b.width) continue;
    const name=(el.id||el.className||el.tagName)+(el.dataset.type?':'+el.dataset.type:'');
    if (b.height<44||b.width<44) out.small.push(`${name} ${Math.round(b.width)}x${Math.round(b.height)}`);
  }
  out.overflow=[document.documentElement.scrollWidth, document.body.scrollWidth, innerWidth];
  out.scrollers={html:getComputedStyle(document.documentElement).overflowY, body:getComputedStyle(document.body).overflowY, bodyH:document.body.scrollHeight, docH:document.documentElement.scrollHeight, client:document.body.clientHeight};
  // smallest font sizes
  const fs={};
  for (const el of document.querySelectorAll('body *')) { if(!el.childNodes.length) continue; const t=[...el.childNodes].some(n=>n.nodeType===3&&n.textContent.trim()); if(!t) continue; const s=parseFloat(getComputedStyle(el).fontSize); const k=s.toFixed(1); fs[k]=(fs[k]||0)+1;}
  out.fontSizes=fs;
  return out;
});
console.log(w, JSON.stringify(r,null,1));
await ctx.close();
}
await browser.close(); await server.close();
