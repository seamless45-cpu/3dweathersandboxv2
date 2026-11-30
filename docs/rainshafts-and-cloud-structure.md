# Rain shafts and cloud structure

Two long-standing visual defects, both traced to the same underlying mistake: **the renderer was
applying detail at the wrong scale for the data it had.**

## The constraint that governs everything here

The simulation grid is 96 × 36 × 96 over a 48 km × 18 km domain. That is a **500 m voxel** in every
direction. A convective tower is 2–6 voxels across; a rain shaft is 1–3 km wide, so 2–6 voxels. Any
structure finer than about 1 km therefore cannot come from the simulation, and structure *coarser*
than 500 m is already carried by the trilinear interpolation of the voxel grid.

The consequence for the shader is stark: **detail coarser than ~500 m just re-tints the voxel
lattice, and detail finer than ~500 m is invisible.** Only the band at roughly one voxel and below,
applied as *erosion*, can break up the lattice silhouette.

## 1. Clouds looked like extruded geometry

`sampleAtmosphereVolume` gated its expensive Worley cauliflower branch on:

```glsl
float cheap = (transmittance < 0.35 || distKm > 20.0) ? 1.0 : 0.0;
```

The reasoning in the comment was that a ray deep inside a cloud sees a dense, low-contrast medium
where erosion shape is not resolvable. But transmittance crosses 0.35 while the ray is still
**entering** the cloud — so the branch caught the near face: the lit rind, the turret tops, the
ragged base. The full Worley stack was only reached on thin translucent margins. The opaque mass
that actually forms the silhouette got the single-octave fallback, and that fallback had a period of
~530 m — the same size as a voxel.

Fixes:

* Cutoff moved to 0.03 (below that a sample contributes under 3 % of remaining radiance, and the
  loop breaks at 0.012 anyway).
* The dense-core branch now uses three octaves at 530 / 250 / 115 m. The two fine ones are
  deliberately *below* the voxel size — that is the only scale that can break up an interpolated
  lattice.
* The liquid branch gained a shredding octave at ~150 m period, weighted to near-field samples.

## 2. There were no visible rain shafts

Four separate faults:

**The scales were below the voxel.** Shaft noise had horizontal periods of 70 m and 175 m — far
under one 500 m voxel. They modulated density from voxel to voxel, which reads as film grain, and
never grouped the field into separable columns. There was no way for one shaft to be dense while its
neighbour was wispy. Replaced with three scales, each with a job:

| scale | horizontal period | vertical period | job |
|---|---|---|---|
| column | ~1.9 km | ~6 km | which shafts exist |
| curtain | ~700 m | ~2.4 km | dense core vs ragged edge |
| strand | ~170 m | ~800 m | the falling threads |

**Contrast was far too low.** Striation spanned 0.55–1.45 and curtain 0.40–1.00, a 2.5× swing, so
every shaft resolved as a uniform milky rectangle. Now 0.06–2.1 and 0.10–1.35.

**The vertical profile was inverted.** The profile used `smoothstep(base − 0.25, base + 0.85, y)`,
which is 0 *below* the base and 1 above — it suppressed precipitation in exactly the region a rain
shaft occupies and left haze inside the cloud deck. Every shaft vanished and the sky went milky.
It now falls off below the base, with a ~350 m ground taper and a slow thinning with descent.

**Extinction was an order of magnitude too low.** At 0.00019 a byte-40 voxel carried τ = 0.02
across a 3 km shaft: mathematically present, visually nothing. Measured against the live field:

| SIGMA_PRECIP | τ over 3 km | reads as |
|---|---|---|
| 0.00019 | 0.02 | invisible |
| 0.0025 | 0.25 | a wash |
| **0.013** | **1.3** | **grey curtain, landscape readable through it** |
| 0.030 | 3.0 | opaque core |

## 3. The precipitation channel is not "rain"

The packer fills channel G from `qr + qs + qg`. Above about 5 km it is almost entirely snow and
graupel — 5 096 precipitating voxels per level at 12 km against 95 at 750 m. Treating all of it as
grey absorbing rain turned the entire upper troposphere into an absorbing veil and dropped the scene
several stops. The medium is now chosen per voxel: near-conservative bright scattering for ice,
low-albedo grey for liquid, and half extinction for frozen.

## 4. `iceFrac` was meaningless inside a rain shaft — *this was the real darkening bug*

The packer computed:

```ts
const condensedForPhase = totCond + qsVal;
const iceFrac = (qiVal + qsVal * 0.9) / condensedForPhase;
```

In a rain shaft `totCond ≈ 0`, because the rain has already fallen out of the cloud that made it.
That is a ratio of two near-zero numbers. Measured on a live storm, voxels at 1750 m with **no cloud
at all** averaged `iceFrac` 0.88. Since the shader trusts this byte to decide grey-rain versus
bright-ice, almost every shaft was drawn as bright opaque *cloud*. Including the precipitating
categories in both parts of the ratio fixes it and makes the value stable regardless of how little
suspended condensate is left.

## Debugging notes

* **The app mounting is not the same as the module being valid.** Vite served a 183-byte transform
  stub for `volumetricSkyShader.ts` after a syntax error, and the page failed with *"does not
  provide an export named COMPOSITE_POST_FRAG"* while the source was fine. Always check
  `curl -s .../src/render/volumetricSkyShader.ts | wc -c` is ~160 KB before believing a render
  result, and clear `node_modules/.vite` plus restart after any shader syntax error.
* A backtick inside a GLSL comment terminates the template literal. This has now happened six
  times; `scripts/validateShaders.mjs` catches it, `tsc` catches it, and it still gets written.
* `debug3d().grid` exposes the packed volume texture. Reading the per-level histograms is what
  distinguished "the sim produced no rain" (false — 106 000 precip voxels) from "the shader does not
  render the rain the sim produced" (true).
