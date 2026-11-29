# Why the tornado was invisible

The funnel geometry, its alpha and its colour were all correct long before it became visible. Four
independent bugs each hid it, and fixing any one of them alone changed nothing. They are recorded
here because each one *looks* like the obvious cause, which is why the hunt took so long.

## 1. The funnel did not write depth

`TornadoRenderer`'s funnel material had `depthWrite: false`. The volumetric cloud/rain pass is a
separate full-screen pass that runs afterwards and stops each ray at the depth texture. With no
depth written, rays marched straight through the funnel and composited cloud and rain on top of it.
The funnel was drawn first and then buried.

Fix: `depthWrite: true`, `depthTest: true`. The raymarch now terminates at the funnel, so the funnel
is silhouetted against the cloud base rather than behind a veil of it.

This is the one that matters for anything else added to the scene: **any opaque-ish object that
should occlude weather must write depth**, or the volume pass will paint over it.

## 2. The precipitation shaft was scattering like a cloud

`volumetricSkyShader.ts` gave every voxel the cloud's white albedo (0.98), the cloud's `phase` lobe,
a 1.95 gain and an extra forward glow -- regardless of whether the voxel was cloud or rain. A
34 mm/h shaft therefore rendered *brighter* than the overcast sky behind it, as a white curtain.

Rain and cloud are not the same scattering problem:

| | radius | single-scattering albedo | phase |
|---|---|---|---|
| cloud droplet | ~10 µm | ~1.0 | near-isotropic |
| raindrop | ~250 µm | low once multiply-scattered | strongly forward |

A shaft reads grey-blue and is generally **darker** than the sky it hides. Fix: the two media are
now computed separately and mixed by extinction share (`cloudShare`), so a cell that is 95 % rain
gets the rain term.

## 3. The lightning flash term saturated the funnel to white

```glsl
baseCol += vec3(0.72, 0.80, 1.0) * uLightning * att * 4.2;
att = 1.0 / (1.0 + d * d * 2.2e-8);
```

`uLightning` peaks near 1.2 (`flashIntensity * 2.5`), and that falloff is still 0.92 at two
kilometres. A single distant flash could add ~4.7 radiance -- far past the ACES white point -- so the
tornado went solid white for the duration of every flash.

Fix: inverse-square falloff scaled to a 2200 m reference distance, gain 4.2 -> 1.35, and scaled by
`darkness` so flashes barely affect a daytime scene. Same fix applied to the debris billboards.

Note: `update()` rewrites `uLightning` every frame, so zeroing the uniform from a console patch has
no effect. It has to be fixed in the shader.

## 4. Helical bands used a world-space azimuth

```glsl
float ang = atan(vWorldPos.z, vWorldPos.x);
```

The tornado group sits at the vortex's world position -- tens of kilometres from the origin -- so
the world angle was dominated by the group translation and was nearly constant across the funnel.
The helical bands degenerated into horizontal stripes that did not wrap. Fix: pass the local angle
from the vertex shader as `vLocalAng`.

## Isolation method that worked

Forcing the material to `vec4(0,0,0,1)` and re-measuring is what broke the deadlock. If the object
is forced black and the pixels are still *brighter* than their flanks, the thing you are looking at
is not the object. Two traps found along the way:

* `geometry.setDrawRange(0,0)` does not disable an **instanced** mesh -- use
  `geometry.instanceCount = 0`.
* There are three tornado groups; patch all of them, or you will "prove" the funnel is not the
  culprit by blacking out a tornado that is not in shot.
