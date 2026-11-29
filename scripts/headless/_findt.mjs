import { connect, evalJs, goto } from './cdp.mjs';
const c = await connect();
await c.send('Page.enable'); await c.send('Runtime.enable'); await c.send('Network.enable');
await c.send('Network.setCacheDisabled', { cacheDisabled: true });
await goto(c, 'http://127.0.0.1:5173/app.html?preset=supercell_alley', 4000);
let ready=false;
for (let i=0;i<60;i++){ ready = await evalJs(c,'typeof globalThis.__meteolab!=="undefined"'); if(ready) break; await new Promise(r=>setTimeout(r,1500)); }
if (!ready) { console.log('no hook after 60s'); c.close(); process.exit(1); }
for (let k=0;k<8;k++) { await evalJs(c,"globalThis.__meteolab.advance(300)",true); console.log("  t=", await evalJs(c,"Math.round(globalThis.__meteolab.simSeconds())")); }
console.log(await evalJs(c, `(() => {
  const m = globalThis.__meteolab, t = m.telemetry(), ts = m.tornadoes();
  return JSON.stringify({
    t: Math.round(t.simTimeSec), cells: t.activeCellCount, org: t.organization,
    cover: +t.domainCloudCoverPct.toFixed(1),
    tornadoes: ts.map(x => ({ x: Math.round(x.x), z: Math.round(x.z), wind: Math.round(x.windMS), ef: x.efScale, r: Math.round(x.radiusM), drop: +x.funnelDrop.toFixed(2), phase: x.phase })),
  });
})()`));
c.close();
