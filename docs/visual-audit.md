# Visual audit: what a screenshot found that the checks did not

Every defect in this document compiled cleanly, passed the GLSL parser, had all its uniforms bound,
and passed `tsc`. None of them was visible without looking at a rendered frame. They are recorded
here so the next visual pass starts from what is known rather than re-deriving it.

## Fixed in this pass

| symptom | cause |
|---|---|
| Whole storm a flat translucent grey slab, no core or turret | packing ramp was gamma 0.72, which compresses the top of the density range; 42 % of cloudy voxels packed below byte 46 and a 2.4 g/kg core only reached byte 151 |
| Cores never closed up; cloud read as gas | extinction 0.0055 /m, with a comment claiming 0.75 for 10 µm droplets — the comment contradicted its own number by 136x |
| Rain as opaque white blocks | alpha was independent of apparent size, so a 7.7 cm hailstone at 5 m painted hundreds of solid pixels |
| Tornado invisible while HUD said "TORNADO mature" | visible funnel radius was `coreR * 0.34` where `coreR` is the *mesocyclone* RMW (~360 m), giving a 270 m wide x 140 m tall disc; and the dust whirl was gated on the condensation drop fraction, which needs ~40 m/s, so every EF0 drew nothing |
| Hard blown-out band at the horizon | sky ramp authored as display colours but fed to ACES; horizon blue 0.92 tones to sRGB 0.90 |
| Overcast sky brighter than clear sky | haze colour sat above the clear-sky ramp |
| Cloud interiors washed to flat white | cloud sky ambient used the same too-bright scale against a sun radiance of 3.15 |
| Ground a field of dark swords on a flat plane | 15 000 blades over a 170 m patch is 0.5/m2 against 1000-5000 in a real meadow, and each blade was 62 cm — a 120 px spike at 3 m |
| Meadow rendered silver-grey | `GRASS_FRAG` wrote sRGB-ish values straight out, then the composite applied ACES + 1/2.2 gamma, double-encoding a green of 0.42 up to 0.68 |

## Still open

- **Vegetation ignores the storm shadow.** The blades use `uAmbientDim` but are not darkened by the
  cloud above them, so they stay bright while the ground goes dark.
- **Tornado intensity plateaus at EF0 (w ≈ 16-19 m/s).** `targetV = (11 + 84·strengthFrac^1.25) ×
  stretchFactor × coreBoost` with `strengthFrac ≈ 0.35` and `stretchFactor` pinned at its 0.35
  floor lands around 19 m/s and never climbs, across every tornado in a 40-minute supercell. A
  funnel that never gets past 20 % descent is *physically right* for that wind, so the renderer is
  now honest about it — but the intensity model itself probably under-represents real supercells.
- **Rainshafts now read as curtains, but only when sunlit.** `SIGMA_PRECIP` was raised from
  0.00019 to 0.013 and the noise scales were moved above and below the 500 m voxel. Shafts have a
  base, striation and separable cores. What is still missing is directional response: a shaft does
  not visibly brighten when the sun comes out behind it, because the forward-scatter lobe is applied
  as a fixed power of `cosTheta` rather than against an actual light direction through the
  curtain.
- **`advance()` in the debug hook** passes speed 600 to reach useful sim times quickly; physics
  results match the bench at speed 12, but it is a debug path, not a shipping one.

## Recently fixed

- **Clouds formed fixed, extruded-looking structures.** The detail branch was gated on
  `transmittance < 0.35`, which excluded the opaque near face — the part that forms the silhouette
  — and the fallback octave had a period equal to one voxel. See
  [rainshafts-and-cloud-structure.md](rainshafts-and-cloud-structure.md).
- **No visible rain shafts.** Four causes: sub-voxel noise scales, 2.5x contrast, an inverted
  vertical profile, and extinction an order of magnitude too low. Same document.
- **Whole scene darkened under a storm.** `iceFrac` was computed as a ratio over *cloud*
  condensate, which is near zero inside a rain shaft, so pure liquid rain read as 88 % ice and was
  rendered as opaque cloud. Same document.

- **Tornado was invisible.** Four independent causes -- missing depth write, rain scattering like
  cloud, an over-bright lightning term, and world-space helical banding. See
  [funnel-visibility.md](funnel-visibility.md) for the analysis and the traps hit while chasing it.
- **Aerial camera framing.** `setCamera` was silently discarded when the controller sat in orbit
  mode, so every diagnostic capture framed the wrong place.
- **Shaft density control.** `uShaftDensity` scales the precipitation curtain, exposed through
  `debug3d().volMat` for A/B capture.

## How to check

See `docs/headless-rendering.md`. The short version:

```bash
bash scripts/headless/setup.sh
LD_LIBRARY_PATH=/tmp/stublibs /tmp/chromium --headless=new --no-sandbox \
  --use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader \
  --disable-dev-shm-usage --remote-debugging-port=9222 --user-data-dir=/tmp/cprofile about:blank &
npm run dev &
node scripts/headless/shot.mjs --t 2400 --cam "25046,1.7,13441,0,0.04" --out /tmp/a.png
```

Kill the browser before running `runSimBench.mjs`: it competes for CPU and inflates p99 from
~70 ms to ~111 ms without changing any physics result.
