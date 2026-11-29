/**
 * Visual capture harness: loads the app in headless Chromium and saves screenshots.
 *
 * This exists because WebGL bugs are not visible from TypeScript. Shader scope checks prove a
 * program compiles; they cannot tell you that the tornado looks like a grey smear or that the
 * horizon bands. With SwiftShader running the real render path, every visual change below can be
 * checked against an actual frame instead of reasoned about.
 *
 * Usage:
 *   node scripts/headless/capture.mjs                        # default storm, 3 shots
 *   node scripts/headless/capture.mjs --preset supercell_alley --shots 5 --interval 8
 *   node scripts/headless/capture.mjs --out shots --seed-hash
 *
 * Options:
 *   --url <u>        page URL (default http://127.0.0.1:5173/app.html)
 *   --preset <p>     sounding preset, appended as ?preset=
 *   --shots <n>      number of screenshots (default 3)
 *   --interval <s>   seconds between shots (default 10)
 *   --w/--h <px>     viewport (default 1280x720)
 *   --port <n>       DevTools port (default 9222)
 *   --out <dir>      output directory (default /tmp/shots)
 *   --speed <n>      simulation speed multiplier button to press (1/5/12/25/45)
 *   --quiet          do not print console output
 *
 * Prints a JSON summary on the last line: frame stats, canvas size, console errors.
 */
import { connect, evalJs, goto, screenshot } from './cdp.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const flag = (name) => argv.includes(`--${name}`);

const url = arg('url', 'http://127.0.0.1:5173/app.html');
const preset = arg('preset', 'supercell_alley');
const shots = Number(arg('shots', '3'));
const interval = Number(arg('interval', '10'));
const width = Number(arg('w', '1280'));
const height = Number(arg('h', '720'));
const port = Number(arg('port', '9222'));
const outDir = arg('out', '/tmp/shots');
const advance = arg('advance', '');      // sim seconds to fast-forward before shooting
const cam = arg('cam', '');              // "x,y,z,yaw,pitch"
const speed = arg('speed', '');
const quiet = flag('quiet');

mkdirSync(outDir, { recursive: true });

const c = await connect(port);
await c.send('Page.enable');
await c.send('Runtime.enable');
await c.send('Log.enable');
// Vite invalidates its pre-bundled dependency URLs on every restart. Chromium keeps them in its
// HTTP cache, so a reused browser profile serves a 504 "Outdated Optimize Dep" and the app never
// mounts. Disabling the cache for the whole session makes every capture start clean.
await c.send('Network.enable');
await c.send('Network.setCacheDisabled', { cacheDisabled: true });
await c.send('Emulation.setDeviceMetricsOverride', {
  width,
  height,
  deviceScaleFactor: 1,
  mobile: false,
});

const target = `${url}?preset=${encodeURIComponent(preset)}`;
console.log(`navigating to ${target}`);
await goto(c, target, 6000);

// Fast-forward simulated time without rendering every frame. Software rasterisation makes the
// wall-clock route to a mature storm take minutes per shot, so visuals are captured by stepping the
// simulation directly and then rendering a single frame.
if (advance) {
  const secs = Number(advance);
  const before = Date.now();
    // Software rendering makes first paint slow (10s+); poll for the harness hook rather than
  // guessing a wait time.
  for (let i = 0; i < 40; i++) {
    const ready = await evalJs(c, 'typeof globalThis.__meteolab !== "undefined"');
    if (ready) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  // Advance in chunks: a single long evaluate can outlive the CDP reply timeout, and chunking also
  // gives progress output so a slow software-rendered run is visibly making progress.
  const chunk = 300;
  let t = 'no-hook';
  for (let done = 0; done < secs; done += chunk) {
    const n = Math.min(chunk, secs - done);
    t = await evalJs(c, `globalThis.__meteolab ? String(globalThis.__meteolab.advance(${n})) : 'no-hook'`, true);
    if (!quiet) console.log(`  advanced to simTime=${Number(t).toFixed(0)}s (${((Date.now() - before) / 1000).toFixed(1)}s wall)`);
  }
  console.log(`advanced ${secs}s -> simTime=${t}s (${((Date.now() - before) / 1000).toFixed(1)}s wall)`);
}

// Aim the camera at a chosen feature so a screenshot is reproducible.
if (cam) {
  const [x, y, z, yaw, pitch] = cam.split(',').map(Number);
  const ok = await evalJs(c, `(() => { if (!window.__meteolab) return 'no-hook'; window.__meteolab.setCamera(${x},${y},${z},${yaw},${pitch}); return 'ok'; })()`);
  console.log(`camera -> ${cam} (${ok})`);
}

// Press the speed button if asked (the UI exposes them as buttons labelled '12x', ...).
if (speed) {
  await evalJs(
    c,
    `(() => {
      // The toolbar labels read "12\u00d7" (multiplication sign), not "12x".
      const want = '${speed}';
      const b = [...document.querySelectorAll('button')].find(
        (x) => x.textContent.replace(/\s/g, '') === want + '\u00d7'
      );
      if (b) { b.click(); return 'clicked'; }
      return 'not-found';
    })()`
  );
}

const errors = [];
const summary = { preset, shots: [], consoleErrors: [] };

for (let i = 0; i < shots; i++) {
  await new Promise((r) => setTimeout(r, interval * 1000));
  for (const e of c.events.splice(0)) {
    if (e.method === 'Runtime.exceptionThrown') {
      const d = e.params.exceptionDetails;
      errors.push((d.exception?.description ?? d.text ?? '').slice(0, 400));
    }
    if (e.method === 'Runtime.consoleAPICalled' && e.params.type === 'error') {
      errors.push(e.params.args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 400));
    }
    if (e.method === 'Log.entryAdded' && e.params.entry.level === 'error') {
      errors.push(e.params.entry.text.slice(0, 400));
    }
  }

  const stats = await evalJs(
    c,
    `(() => {
      const cv = document.querySelector('canvas');
      const fpsEl = [...document.querySelectorAll('*')].find(e => /^\\d+$/.test(e.textContent.trim()) && e.nextElementSibling && e.nextElementSibling.textContent.trim() === 'FPS');
      const status = document.body.innerText.split('\\n').slice(0, 6).join(' | ');
      // Sample the canvas centre to detect an all-white / all-black failure.
      let sample = null;
      try {
        const g = cv.getContext('webgl2') || cv.getContext('webgl');
        const px = new Uint8Array(4 * 16);
        g.readPixels(cv.width/2, cv.height/2, 4, 4, g.RGBA, g.UNSIGNED_BYTE, px);
        let sum = 0; for (let k = 0; k < px.length; k++) sum += px[k];
        sample = Math.round(sum / px.length);
      } catch (e) { sample = 'n/a'; }
      return { canvas: cv ? cv.width + 'x' + cv.height : 'none', fps: fpsEl ? fpsEl.textContent.trim() : '?', status, centreSample: sample };
    })()`
  );

  const file = `${outDir}/shot-${i}.png`;
  await screenshot(c, file);
  summary.shots.push({ ...stats, file });
  if (!quiet) console.log(`shot ${i}: ${stats.canvas} fps=${stats.fps} centre=${stats.centreSample} -> ${file}`);
}

summary.consoleErrors = [...new Set(errors)].slice(0, 15);
if (summary.consoleErrors.length && !quiet) {
  console.log('\nCONSOLE ERRORS:');
  for (const e of summary.consoleErrors) console.log('  ' + e);
}

writeFileSync(`${outDir}/summary.json`, JSON.stringify(summary, null, 2));
console.log('\n' + JSON.stringify({ canvas: summary.shots[0]?.canvas, errors: summary.consoleErrors.length, out: outDir }));
c.close();
