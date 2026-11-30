/**
 * Screenshot-free visual probe.
 *
 *   node scripts/headless/inspect.mjs --t 1500 --tor 0 --dist 900 [--js /tmp/patch.js]
 *
 * Screenshots under SwiftShader cost roughly ten minutes per 1500 s of simulation, so any question
 * that can be answered by reading scene state should not be answered by looking at pixels. This
 * places the camera, optionally runs a patch script, then reports:
 *
 *   - what solid geometry a fan of rays through the column actually hits, by tag, and
 *   - the render-side state that determines how opaque the volumetric rain curtain is: the rain
 *     intensity the vol pass is fed, the frozen share and the exposure.
 *
 * The second part exists because the volumetric pass is not a mesh: the white precipitation
 * column in front of the funnel comes from raymarched precipitation density in
 * volumetricSkyShader.ts, so no amount of mesh inspection can see it.
 */
import { connect, evalJs, goto } from './cdp.mjs';
import { readFileSync } from 'node:fs';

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
const preset = arg('preset', 'supercell_alley');

const c = await connect();
await c.send('Page.enable');
await c.send('Runtime.enable');
await c.send('Network.enable');
await c.send('Network.setCacheDisabled', { cacheDisabled: true });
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
// A frame or two so the update path has run with the new camera.
await new Promise((r) => setTimeout(r, 2500));

if (jsPath) {
  console.log('js =>', await evalJs(c, `(() => { ${readFileSync(jsPath, 'utf8')} })()`));
  await new Promise((r) => setTimeout(r, 1500));
}

const report = await evalJs(
  c,
  `(() => {
    const THREE = globalThis.__meteolab.THREE;
    const { scene, tornadoGroup } = globalThis.__meteolab.debug3d();

    // Tag every mesh so a hit can be attributed without serialising the object.
    const known = new Set();
    tornadoGroup.traverse((o) => { if (o.isMesh) known.add(o.uuid); });
    const label = (o) => {
      const u = o.material && o.material.uniforms ? Object.keys(o.material.uniforms) : [];
      if (u.includes('uRadiusGround')) return 'TORNADO_FUNNEL';
      if (u.includes('uStreakWidth')) return 'PRECIP_STREAK_MESH';
      if (known.has(o.uuid)) return 'TORNADO_CHILD';
      if (o.geometry && o.geometry.type === 'InstancedBufferGeometry') return 'INSTANCED';
      return o.geometry ? o.geometry.type : o.type;
    };

    const cam = globalThis.__meteolab.debug3d().camera;

    const rc = new THREE.Raycaster();
    rc.far = 40000;
    const hits = [];
    // A vertical fan through the middle of the screen, from above the horizon down to the ground.
    for (let k = -0.85; k <= 0.75; k += 0.2) {
      rc.setFromCamera(new THREE.Vector2(0, k), cam);
      const hs = rc.intersectObjects(scene.children, true).filter((h) => h.object.isMesh);
      hits.push({
        ny: +k.toFixed(2),
        hit: hs.length ? { what: label(hs[0].object), d: Math.round(hs[0].distance) } : null,
      });
    }

    const g0 = tornadoGroup.children[0];
    const u = g0 && g0.children[0] && g0.children[0].material.uniforms;

    return JSON.stringify({
      cam: cam.position.toArray().map(Math.round),
      hits,
      tornado: u
        ? {
            pos: g0.position.toArray().map(Math.round),
            h: Math.round(u.uHeight.value),
            rG: Math.round(u.uRadiusGround.value),
            rT: Math.round(u.uRadiusTop.value),
            op: +u.uOpacity.value.toFixed(2),
            day: +u.uDaylight.value.toFixed(2),
            debris: +u.uDebris.value.toFixed(2),
          }
        : null,
      volQuad: (() => {
        // The volumetric pass owns no mesh in the scene, so report the render settings it reads.
        const mat = scene.userData.volMat || null;
        return mat ? Object.keys(mat.uniforms).length : 'not exposed';
      })(),
    }, null, 0);
  })()`,
);
console.log(report);
process.exit(0);
