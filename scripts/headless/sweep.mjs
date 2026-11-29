/**
 * Multi-shot sweep in a single session.
 *
 *   node scripts/headless/sweep.mjs --t 1500 --tor 0 --dist 900 \
 *     --patch /tmp/p1.js --patch /tmp/p2.js --out /tmp/shots/sweep
 *
 * Under SwiftShader a 1500 s advance costs about ten minutes but each extra screenshot costs
 * only a couple of minutes, so comparing N variants in one session is roughly N times cheaper
 * than running N sessions. Each `--patch` is evaluated in order and shot as `<out>N.png`.
 */
import { connect, evalJs, goto } from './cdp.mjs';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const all = (n) => {
  const out = [];
  argv.forEach((v, i) => {
    if (v === `--${n}` && argv[i + 1]) out.push(argv[i + 1]);
  });
  return out;
};

const t = Number(arg('t', '1500'));
const tor = Number(arg('tor', '0'));
const dist = Number(arg('dist', '900'));
const height = Number(arg('height', '1.7'));
const outBase = arg('out', '/tmp/shots/sweep');
const preset = arg('preset', 'supercell_alley');
const patches = all('patch');
mkdirSync(outBase.replace(/\/[^/]*$/, '') || '/tmp/shots', { recursive: true });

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
  console.error('no tornadoes formed');
  process.exit(1);
}
const target = torList[Math.min(tor, torList.length - 1)];
const pitch = Math.atan2((target.cloudBaseM ?? 1000) * 0.45 - height, dist);
await evalJs(c, `globalThis.__meteolab.setCamera(${target.x},${height},${target.z + dist},0,${pitch})`);
await new Promise((r) => setTimeout(r, 4000));

const results = [];
for (let i = 0; i < Math.max(1, patches.length); i++) {
  if (patches[i]) {
    const res = await evalJs(c, `(() => { ${readFileSync(patches[i], 'utf8')} })()`);
    results.push({ i, js: res });
    console.log('js =>', res);
    // Material changes need a recompile plus a few frames to settle.
    await new Promise((r) => setTimeout(r, 5000));
  }
  const out = `${outBase}${i}.png`;
  // Read the pixels from inside the page rather than through Page.captureScreenshot, which
  // intermittently stalls on the GPU readback path under SwiftShader.
  const dataUrl = await evalJs(c, `(() => {
    globalThis.__meteolab.renderNow();
    return document.querySelector('canvas').toDataURL('image/png');
  })()`);
  writeFileSync(out, Buffer.from(String(dataUrl).split(',')[1], 'base64'));
  results[results.length - 1].out = out;
  console.log(`shot ${i} -> ${out}`);
}

// Report a crude vertical luma profile down the column, which is what "is the funnel visible"
// actually means: the funnel should darken the column relative to the sky either side of it.
const profile = await evalJs(
  c,
  `(() => {
    const cv = document.querySelector('canvas');
    const g = cv.getContext('webgl2') || cv.getContext('webgl');
    const W = cv.width, H = cv.height;
    const rows = [0.45, 0.55, 0.65, 0.75, 0.85];
    const out = [];
    for (const f of rows) {
      const y = Math.round(H * (1 - f));
      const px = new Uint8Array(4 * W);
      g.readPixels(0, y, W, 1, g.RGBA, g.UNSIGNED_BYTE, px);
      let centre = 0, n1 = 0, edge = 0, n2 = 0;
      for (let x = 0; x < W; x++) {
        const l = (px[x * 4] + px[x * 4 + 1] + px[x * 4 + 2]) / 3;
        if (Math.abs(x - W / 2) < W * 0.06) { centre += l; n1++; }
        else if (Math.abs(x - W / 2) > W * 0.3) { edge += l; n2++; }
      }
      out.push({ f, centre: Math.round(centre / n1), edge: Math.round(edge / n2) });
    }
    return JSON.stringify(out);
  })()`,
);

console.log(JSON.stringify({ simTime: Math.round(await evalJs(c, 'globalThis.__meteolab.simSeconds()')), target: {
  w: Math.round(target.windMS), drop: +target.funnelDrop.toFixed(2) }, results, profile: JSON.parse(profile) }, null, 0));
process.exit(0);
