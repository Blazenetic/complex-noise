import {setup} from './lib.mjs';
const {server,browser}=await setup();
const ctx = await browser.newContext({viewport:{width:390,height:844}});
const page = await ctx.newPage();
await page.goto(server.origin); await page.waitForFunction(()=>window.complexNoiseStill);
const cdp = await ctx.newCDPSession(page);
await cdp.send('Page.enable');
try { console.log('installability', JSON.stringify(await cdp.send('Page.getInstallabilityErrors'))); } catch(e){console.log('err',e.message)}
try { const m = await cdp.send('Page.getAppManifest'); console.log('manifest errors', JSON.stringify(m.errors), 'parsed icons', m.data && m.data.slice(0,300)); } catch(e){console.log('mf err',e.message)}
const sw = await page.evaluate(()=>navigator.serviceWorker? 'api present':'none');
console.log('sw api', sw, 'apple-touch-icon', await page.evaluate(()=>!!document.querySelector('link[rel=apple-touch-icon]')), 'CSP', await page.evaluate(()=>!!document.querySelector('meta[http-equiv=Content-Security-Policy]')));
console.log('inline style attrs', await page.evaluate(()=>document.querySelectorAll('[style]').length));
await browser.close(); await server.close();
