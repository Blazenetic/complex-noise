import {setup} from './lib.mjs';
const {server,browser}=await setup();
const ctx = await browser.newContext({viewport:{width:390,height:844}});
const page = await ctx.newPage();
const cdp = await ctx.newCDPSession(page);
await cdp.send('Network.enable');
await cdp.send('Network.emulateNetworkConditions',{offline:false,latency:150,downloadThroughput:200*1024,uploadThroughput:100*1024}); // ~slow 4G-ish
const reqs=[]; page.on('requestfinished',r=>reqs.push(r));
const t0=Date.now();
await page.goto(server.origin); await page.waitForFunction(()=>window.complexNoiseStill,null,{timeout:60000});
console.log('slow-4G-ish ready ms', Date.now()-t0, 'requests', reqs.length);
const timing = await page.evaluate(()=>performance.getEntriesByType('resource').map(e=>({n:e.name.split('/').slice(3).join('/'),s:Math.round(e.startTime),d:Math.round(e.duration),b:e.transferSize})));
const maxStart = Math.max(...timing.map(t=>t.s));
console.log('files',timing.length,'total KB',Math.round(timing.reduce((a,t)=>a+t.b,0)/1024),'last request start ms',maxStart);
// waterfall tiers by start-time clustering
const tiers=[]; timing.sort((a,b)=>a.s-b.s).forEach(t=>{const last=tiers[tiers.length-1]; if(last && t.s-last.s<60) last.items.push(t.n); else tiers.push({s:t.s,items:[t.n]});});
console.log('tiers',tiers.length, tiers.map(t=>t.s+'ms:'+t.items.length).join(' '));
await browser.close(); await server.close();
