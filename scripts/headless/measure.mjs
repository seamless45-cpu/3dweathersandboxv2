/**
 * Numeric visual measurement, no screenshot.
 *
 *   node scripts/headless/measure.mjs --t 1500 --tor 0 --dist 1100 --patch /tmp/p1.js ...
 *
 * Screenshots cost minutes under SwiftShader and can hang the GPU readback path. Almost every
 * visual question in this project reduces to a number: "is the funnel darker than the sky?",
 * "how opaque is the rain curtain?". This tool answers those by drawing the canvas into a 2D
 * context *in the same task* as the render (the only way to read a non-preserved drawing buffer)
 * and reporting luminance at chosen screen rows.
 *
 * For each patch it reports, per row:
 *   centre  - mean luminance in a narrow column at screen centre (where the camera aims the vortex)
 *   flank   - mean luminance far left/right at the same row (the unobstructed background)
 *   delta   - flank - centre; positive means the feature is darker than its background
 *
 * A funnel should read as a clear negative or positive delta, not near zero.
 */
import { connect, evalJs, goto } from './cdp.mjs';
import { readFileSync } from 'node:fs';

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
const dist = Number(arg('dist', '1100'));
const height = Number(arg('height', '1.7'));
const preset = arg('preset', 'supercell_alley');
const patches = all('patch');
const rows = (arg('rows', '0.30,0.45,0.60,0.72,0.82') || '').split(',').map(Number);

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
await new Promise((r) => setTimeout(r, 3000));

const probe = `(() => {
  globalThis.__meteolab.renderNow();
  const src = document.querySelector('canvas');
  const cv = document.createElement('canvas');
  cv.width = src.width; cv.height = src.height;
  const ctx = cv.getContext('2d');
  ctx.drawImage(src, 0, 0);
  const rows = ${JSON.stringify(rows)};
  const out = [];
  for (const f of rows) {
    // f is the fraction from the TOP of the frame, which is how a viewer reads an image.
    const y = Math.max(0, Math.min(cv.height - 1, Math.round(cv.height * f)));
    const d = ctx.getImageData(0, y, cv.width, 1).data;
    const lum = (x) => 0.2126 * d[x * 4] + 0.7152 * d[x * 4 + 1] + 0.0722 * d[x * 4 + 2];
    let cSum = 0, cN = 0, fSum = 0, fN = 0;
    for (let x = 0; x < cv.width; x++) {
      const l = lum(x);
      const dx = Math.abs(x - cv.width / 2);
      if (dx < cv.width * 0.045) { cSum += l; cN++; }
      else if (dx > cv.width * 0.34) { fSum += l; fN++; }
    }
    out.push({ row: f, centre: Math.round(cSum / Math.max(1, cN)), flank: Math.round(fSum / Math.max(1, fN)) });
  }
  return JSON.stringify(out);
})()`;

const results = [];
for (let i = 0; i < Math.max(1, patches.length); i++) {
  if (patches[i]) {
    const js = await evalJs(c, `(() => { ${readFileSync(patches[i], 'utf8')} })()`);
    await new Promise((r) => setTimeout(r, 2500));
    results.push({ patch: patches[i], js });
  } else {
    results.push({ patch: null });
  }
  const measured = JSON.parse(await evalJs(c, probe));
  results[results.length - 1].rows = measured.map((m) => ({
    row: m.row,
    centre: m.centre,
    flank: m.flank,
    delta: m.flank - m.centre,
  }));
}

console.log(
  JSON.stringify(
    {
      simTime: Math.round(await evalJs(c, 'globalThis.__meteolab.simSeconds()')),
      target: { w: Math.round(target.windMS), drop: +target.funnelDrop.toFixed(2) },
      results,
    },
    null,
    1,
  ),
);
process.exit(0);
