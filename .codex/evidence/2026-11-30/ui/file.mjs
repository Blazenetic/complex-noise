import {chromium,OUT} from './lib.mjs';
const browser = await chromium.launch();
const page = await browser.newPage({viewport:{width:390,height:844}});
await page.goto(new URL('../../../../index.html', import.meta.url).href);
await page.waitForTimeout(1500);
console.log(await page.textContent('#status'));
const b = await page.locator('#status').boundingBox(); console.log(b);
await page.screenshot({path:OUT+'/phone-file-protocol.png'});
// play button inert, aria
console.log('play disabled?', await page.evaluate(()=>document.getElementById('playBtn').disabled), 'aria-live status role', await page.getAttribute('#status','role'));
await browser.close();
