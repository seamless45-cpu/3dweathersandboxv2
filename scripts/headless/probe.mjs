/**
 * Headless probe: same startup and capture path as shot.mjs, but runs an arbitrary script in the
 * page just before the screenshot.
 *
 *   node scripts/headless/probe.mjs --t 1500 --tor 0 --dist 900 --js /tmp/patch.js --out /tmp/a.png
 *
 * Why this exists: ad-hoc CDP scripts that skip shot.mjs's setup (Page/Runtime/Network enable,
 * cache disabled, device-metrics override) intermittently hang on captureScreenshot under
 * SwiftShader, which wastes entire iteration cycles. Screenshots are expensive here -- roughly ten
 * minutes per run at 1500 s of simulation -- so the debugging path has to be reliable.
 *
 * The `--js` file is evaluated in the page as a bare expression or statement list, and whatever it
 * returns is printed. It runs AFTER the camera is placed and BEFORE the settle delay, so anything
 * it patches is visible in the capture.
 */
import { connect, evalJs, goto, screenshot } from './cdp.mjs';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};

const t = Number(arg('t', '1500'));
const tor = Number(arg('tor', '0'));
const dist = Number(arg('dist', '900'));
const height = Number(arg('height', '1.7'));
const jsPath = arg('js', '');
const out = arg('out', '/tmp/shots/probe.png');
const preset = arg('preset', 'supercell_alley');
mkdirSync(dirname(out), { recursive: true });

const c = await connect();
await c.send('Page.enable');
await c.send('Runtime.enable');
await c.send('Network.enable');
await c.send('Network.setCacheDisabled', { cacheDisabled: true });
await c.send('Emulation.setDeviceMetricsOverride', {
  width: 1280,
  height: 720,
  deviceScaleFactor: 1,
  mobile: false,
});
await goto(c, `http://127.0.0.1:5173/app.html?preset=${preset}`, 12000);

let ready = false;
for (let i = 0; i < 45; i++) {
  ready = await evalJs(c, 'typeof globalThis.__meteolab !== "undefined"');
  if (ready) break;
  await new Promise((r) => setTimeout(r, 1500));
}
if (!ready) {
  console.error('app never mounted');
  process.exit(1);
}

for (let done = 0; done < t; done += 300) {
  await evalJs(c, `globalThis.__meteolab.advance(${Math.min(300, t - done)})`, true);
}

const torList = JSON.parse(await evalJs(c, 'JSON.stringify(globalThis.__meteolab.tornadoes())'));
if (!torList.length) {
  console.error('no tornadoes formed; nothing to frame');
  process.exit(1);
}
const target = torList[Math.min(tor, torList.length - 1)];
await evalJs(
  c,
  `globalThis.__meteolab.setCamera(${target.x},${height},${target.z + dist},0,${Math.atan2(
    (target.cloudBaseM ?? 1000) * 0.45 - height,
    dist,
  )})`,
);
await new Promise((r) => setTimeout(r, 2500));

if (jsPath) {
  const src = readFileSync(jsPath, 'utf8');
  const result = await evalJs(c, `(() => { ${src} })()`);
  console.log('js =>', result);
  // Give the patched material time to recompile and the frame to settle.
  await new Promise((r) => setTimeout(r, 4000));
} else {
  await new Promise((r) => setTimeout(r, 4000));
}

const stats = await evalJs(c, `(() => {
  const cv = document.querySelector('canvas');
  const g = cv.getContext('webgl2') || cv.getContext('webgl');
  const px = new Uint8Array(4 * 64);
  g.readPixels(cv.width / 2 - 4, cv.height / 2 - 4, 8, 8, g.RGBA, g.UNSIGNED_BYTE, px);
  let s = 0;
  for (const v of px) s += v;
  return JSON.stringify({ cv: cv.width + 'x' + cv.height, centre: Math.round(s / px.length) });
})()`);

await screenshot(c, out);
console.log(
  JSON.stringify({
    simTime: Math.round(await evalJs(c, 'globalThis.__meteolab.simSeconds()')),
    target: {
      w: Math.round(target.windMS),
      drop: +target.funnelDrop.toFixed(2),
      x: Math.round(target.x),
      z: Math.round(target.z),
    },
    ...JSON.parse(stats),
    out,
  }),
);
