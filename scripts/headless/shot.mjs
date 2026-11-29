/**
 * One-shot: advance to a given sim time, aim the camera, screenshot.
 * Kept separate from capture.mjs because this is the tight iteration loop.
 *
 *   node scripts/headless/shot.mjs --t 2400 --cam "25046,40,13241,0,-0.05" --out /tmp/a.png
 */
import { connect, evalJs, goto, screenshot } from './cdp.mjs';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };

const t = Number(arg('t', '2400'));
const cam = arg('cam', '');
const out = arg('out', '/tmp/shots/shot.png');
const preset = arg('preset', 'supercell_alley');
mkdirSync(dirname(out), { recursive: true });

const c = await connect();
await c.send('Page.enable'); await c.send('Runtime.enable'); await c.send('Network.enable');
await c.send('Network.setCacheDisabled', { cacheDisabled: true });
await c.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
await goto(c, `http://127.0.0.1:5173/app.html?preset=${preset}`, 12000);

let ready = false;
for (let i = 0; i < 45; i++) {
  ready = await evalJs(c, 'typeof globalThis.__meteolab !== "undefined"');
  if (ready) break;
  await new Promise((r) => setTimeout(r, 1500));
}
if (!ready) { console.error('app never mounted'); c.close(); process.exit(1); }

// Advance in chunks so no single evaluate runs long enough to time out the CDP reply.
for (let done = 0; done < t; done += 300) {
  await evalJs(c, `globalThis.__meteolab.advance(${Math.min(300, t - done)})`, true);
}
const simTime = await evalJs(c, 'Math.round(globalThis.__meteolab.simSeconds())');
const tor = JSON.parse(await evalJs(c, 'JSON.stringify(globalThis.__meteolab.tornadoes())'));

if (cam) {
  const [x, y, z, yaw, pitch] = cam.split(',').map(Number);
  await evalJs(c, `globalThis.__meteolab.setCamera(${x},${y},${z},${yaw},${pitch})`);
}
// Let a few frames render so the temporal accumulation and volumetrics settle.
await new Promise((r) => setTimeout(r, 5000));

const stats = await evalJs(c, `(() => { const cv = document.querySelector('canvas');
  const g = cv.getContext('webgl2') || cv.getContext('webgl');
  const px = new Uint8Array(4*64);
  g.readPixels(cv.width/2-4, cv.height/2-4, 8, 8, g.RGBA, g.UNSIGNED_BYTE, px);
  let s=0; for (const v of px) s+=v;
  return JSON.stringify({ cv: cv.width+'x'+cv.height, centre: Math.round(s/px.length) }); })()`);

await screenshot(c, out);
console.log(JSON.stringify({ simTime, tornadoes: tor.map((x) => ({ w: Math.round(x.windMS), drop: +x.funnelDrop.toFixed(2), r: Math.round(x.radiusM) })), ...JSON.parse(stats), out }));
c.close();
