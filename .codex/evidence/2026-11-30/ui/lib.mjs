import { chromium } from '../../../../node_modules/playwright/index.mjs';
import { startServer } from '../../../../tests/server.mjs';
export const ROOT=decodeURIComponent(new URL('../../../../', import.meta.url).pathname).replace(/\/$/, '');
export const OUT=(process.env.OUT_DIR || '/tmp/complex-noise-evidence-ui');
export async function setup(){
  const server = await startServer(ROOT);
  const browser = await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});
  return {server, browser};
}
export {chromium};
