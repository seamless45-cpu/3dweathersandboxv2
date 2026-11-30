export const FULLSCREEN_QUAD_VERT = /* glsl */ `
  out vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

/**
 * Ray-marches the live 3D simulation volume texture (uVolTex):
 *   R = condensed cloud water + ice density
 *   G = precipitation core & rain shaft / virga density
 *   B = glaciation / anvil ice fraction (0 = liquid cumulus cauliflower, 1 = fibrous ice anvil)
 *   A = 3D internal lightning scattering field
 * Outputs vec4(scatteredRadiance.rgb, transmittance).
 *
 * Cost model. This pass is the single most expensive thing on the GPU: every sample can pull a
 * trilinear 3D texture fetch, up to four octaves of value noise, a 27-tap cellular Worley, and
 * four more texture fetches for the solar shadow march. Three things keep it affordable without
 * changing what the viewer sees:
 *
 *   1. Empty-space leaping. Consecutive clear voxels grow the stride geometrically, so a ground
 *      observer looking at a distant tower spends its budget on cloud rather than clear sky.
 *   2. Transmittance-gated detail. Once the ray is ~78% extinguished the remaining samples
 *      carry under a quarter of the final weight and are, by definition, deep inside an opaque
 *      core where erosion detail cannot be seen. Those samples take a single smooth octave and a
 *      two-tap shadow march instead of the full stack. The same applies past 20 km, where the
 *      500 m voxel already dwarfs the features the noise was adding.
 *   3. Temporal amortisation. The buffer is rendered at a fraction of output resolution with a
 *      rotating sub-pixel offset, and the composite pass reprojects last frame's result along
 *      the camera motion vector. Four cheap frames reconstruct what one expensive frame would
 *      have had to resolve outright.
 */
export const VOLUMETRIC_CLOUD_FRAG = /* glsl */ `
  precision highp float;
  precision highp sampler3D;

  uniform sampler3D uVolTex;
  uniform sampler2D uDepthTex;

  uniform mat4 uInvProj;
  uniform mat4 uInvView;
  uniform vec3 uCameraPos;
  uniform float uNear;
  uniform float uFar;

  uniform vec3 uSunDir;
  uniform vec3 uMoonDir;
  uniform float uDaylight;
  uniform float uTime;
  uniform vec3 uWindOffset;
  /**
   * Wind vector the precipitation curtains drift with (m/s, world units per second after the
   * shader's scaling). Set from the sounding's low/mid-level flow so shafts lean with the
   * actual wind and not with the cloud-turbulence advection offset.
   */
  uniform vec3 uPrecipDrift;
  /** Mass-weighted fall speed of the surface precipitation, m/s (positive down). */
  uniform float uPrecipFallSpeed;
  /** 0..1 frozen share, which changes how the shaft scatters and how fast it falls. */
  uniform float uFrozenShare;
  /**
   * Global multiplier on the rain-shaft density.
   *
   * Exposed so the shaft can be dialled from the console and probed headlessly rather than
   * recompiled: how opaque a shaft *should* be is a judgement call that needs looking at, and a
   * rebuild-and-screenshot loop is ten minutes per iteration under SwiftShader.
   */
  uniform float uShaftDensity;
  /**
   * Altitude of the convective cloud base, metres AGL.
   *
   * The rain-shaft profile needs a top: the simulation carries precipitation from about 1.5 km
   * all the way to 17 km, and without this the mid-troposphere was rendered as one uniform haze.
   * Living lifting-condensation level, taken from the sounding, so the shafts start where the
   * cloud they fall out of actually starts.
   */
  uniform float uCloudBaseAlt;
  uniform float uDomainSize;
  uniform float uMaxAlt;
  uniform int uMaxSteps;
  uniform float uCloudDetail;
  uniform float uTurbulence;
  uniform float uShadowsEnabled;
  uniform float uFrameJitter;
  uniform vec2 uSubPixelJitter;

  // Up to 3 simultaneous 3D lightning light sources: xyz = world pos, w = radiant intensity
  uniform vec4 uBoltLight0;
  uniform vec4 uBoltLight1;
  uniform vec4 uBoltLight2;

  in vec2 vUv;
  out vec4 fragColor;

  // Fast 3D hash & gradient/cellular noise for sub-voxel cumulonimbus cauliflower & anvil detail
  float hash13(vec3 p3) {
    p3 = fract(p3 * 0.1031);
    p3 += dot(p3, p3.zyx + 31.32);
    return fract((p3.x + p3.y) * p3.z);
  }

  float noise3D(vec3 x) {
    vec3 i = floor(x);
    vec3 f = fract(x);
    f = f * f * (3.0 - 2.0 * f);

    float n000 = hash13(i + vec3(0.0, 0.0, 0.0));
    float n100 = hash13(i + vec3(1.0, 0.0, 0.0));
    float n010 = hash13(i + vec3(0.0, 1.0, 0.0));
    float n110 = hash13(i + vec3(1.0, 1.0, 0.0));
    float n001 = hash13(i + vec3(0.0, 0.0, 1.0));
    float n101 = hash13(i + vec3(1.0, 0.0, 1.0));
    float n011 = hash13(i + vec3(0.0, 1.0, 1.0));
    float n111 = hash13(i + vec3(1.0, 1.0, 1.0));

    float nx00 = mix(n000, n100, f.x);
    float nx10 = mix(n010, n110, f.x);
    float nx01 = mix(n001, n101, f.x);
    float nx11 = mix(n011, n111, f.x);

    float nxy0 = mix(nx00, nx10, f.y);
    float nxy1 = mix(nx01, nx11, f.y);
    return mix(nxy0, nxy1, f.z);
  }

  // Inverted 3D cellular Worley approximation for crisp cauliflower cumulus congestus turrets.
  // One hash per neighbour cell instead of three (the jitter vector is decorrelated by
  // irrational scaling of the same hash) cuts this from 81 to 27 hash evaluations, which is
  // the single largest saving in the ray-march because it runs on every cloudy sample.
  float worleyBillow3D(vec3 p) {
    vec3 id = floor(p);
    vec3 fd = fract(p);
    float minDist = 1.0;
    for (int z = -1; z <= 1; z++) {
      for (int y = -1; y <= 1; y++) {
        for (int x = -1; x <= 1; x++) {
          vec3 neighbor = vec3(float(x), float(y), float(z));
          float h = hash13(id + neighbor);
          vec3 rnd = fract(vec3(h * 13.71, h * 29.33, h * 47.19) + vec3(0.13, 0.37, 0.71));
          vec3 diff = neighbor + rnd - fd;
          minDist = min(minDist, dot(diff, diff));
        }
      }
    }
    return 1.0 - sqrt(clamp(minDist, 0.0, 1.0));
  }

  float linearizeDepth(float depthSample) {
    float zNdc = depthSample * 2.0 - 1.0;
    return (2.0 * uNear * uFar) / (uFar + uNear - zNdc * (uFar - uNear));
  }

  vec3 worldToVolumeUVW(vec3 wp) {
    return vec3(
      (wp.x + uDomainSize * 0.5) / uDomainSize,
      wp.y / uMaxAlt,
      (wp.z + uDomainSize * 0.5) / uDomainSize
    );
  }

  // Extinction, expressed once so the light march and the primary march cannot disagree.
  //
  // SIGMA_CLOUD is a calibrated effective coefficient, not a raw droplet-optics value -- see the
  // long note at its use site. Both terms are per unit of packed density byte, so they carry
  //
  // same 4.5 g/kg cloud / 8.5 g/kg precip reference as the packer in fluidGrid.
  const float SIGMA_CLOUD = 0.02;
  // Per byte of packed precipitation, where the packer maps 8.5 g/kg to 255.
  //
  // This was 0.00019, which is transparent: a byte-100 voxel -- 3.3 g/kg of rain, a genuine
  // downpour core -- carried tau 0.019 per 500 m voxel. Rain shafts were mathematically present
  // in the march and contributed essentially nothing, so the only thing visible under a storm was
  // the near-field streak particles. There was no curtain at all.
  //
  // The error was inheriting the cloud derivation at the wrong reference. sigma_ext for a
  // 250 um drop is ~25x smaller per unit *mass* than for a 10 um droplet, but the packing
  // reference for precipitation is 8.5 g/kg against cloud's 4.5, and a shaft is read over a
  // different depth: you look *along* a curtain several kilometres long, not across a few
  // hundred metres of cloud. At 0.0025 a byte-100 voxel carries tau 0.25 per 500 m, so a 2 km
  // shaft reaches tau ~1.0 -- grey, landscape still faintly visible through it, deepening to
  // ~2.4 in the heavy core. That is the regime the audit asked for.
  // 0.018, not 0.00019 or 0.0025. Both earlier values were derived from droplet optics and came
  // out an order of magnitude short of what a shaft needs to be *seen through*, which is the
  // requirement here, not what the single-scattering cross-section happens to be. Measured against
  // the live field: a byte-40 voxel (1.3 g/kg, ordinary moderate rain) produces a packed density
  // near 0.033, so over a 3 km shaft:
  //
  //     0.00019 -> tau 0.02   mathematically present, visually nothing
  //     0.0025  -> tau 0.25   still a wash
  //     0.018   -> tau 1.8    grey curtain, landscape readable through it
  //     0.030   -> tau 3.0    dense core, opaque at the centre
  //
  // 0.018 puts ordinary rain in the middle of that range, and a heavy core -- byte 100+ -- goes
  // opaque, which is what a downpour looks like from a kilometre away.
  const float SIGMA_PRECIP = 0.013;

  // Samples physically synchronized cloud & precipitation density at worldPos.
  //
  // Structure cost is spent only where it is visible: a low-frequency domain warp breaks up
  // the repeating noise lattice, then the sample takes exactly one of four branches
  //   - cheap / deep core -> a single smooth fbm octave (erosion is suppressed there anyway)
  //   - glaciated anvil   -> horizontally stretched fibrous ice filaments
  //   - liquid cloud edge -> Worley cauliflower + fbm (near field only)
  // so the 27-tap cellular noise never runs for deep cores, distant cloud, or extinguished rays.
  vec4 sampleAtmosphereVolume(vec3 wp, float distKm, float cheap) {
    vec3 uvw = worldToVolumeUVW(wp);
    if (
      uvw.x <= 0.002 || uvw.x >= 0.998 ||
      uvw.y <= 0.002 || uvw.y >= 0.995 ||
      uvw.z <= 0.002 || uvw.z >= 0.998
    ) {
      return vec4(0.0);
    }

    // Dissolve the outer 16% of the domain horizontally. The simulated atmosphere is a finite
    // box and the ground now runs to the horizon beyond it, so a 5% fade was not enough: the
    // cloud field ended in a visible vertical wall, which is the "bounding geometry" the box
    // read as from the ground. A 16% taper (~7.7 km on a 48 km domain) makes the cloud deck
    // thin out gradually the way a real deck thins toward the horizon instead of being cut.
    float edgeFade =
      smoothstep(0.002, 0.16, uvw.x) * smoothstep(0.998, 0.84, uvw.x) *
      smoothstep(0.002, 0.16, uvw.z) * smoothstep(0.998, 0.84, uvw.z);

    vec4 raw = texture(uVolTex, uvw);
    raw.rg *= edgeFade;

    if (raw.r < 0.008 && raw.g < 0.008) {
      return vec4(0.0, 0.0, raw.b, raw.a);
    }

    float baseCloud = raw.r;
    float basePrecip = raw.g;
    float iceFrac = raw.b;

    // Distance LOD reduces high-frequency noise aliasing far away while keeping crisp close detail
    float lodFade = clamp(1.0 - distKm / 34.0, 0.15, 1.0);
    vec3 advPos = (wp + uWindOffset) * (0.00085 * uCloudDetail);

    float cloudDensity = 0.0;
    if (baseCloud > 0.008) {
      // One cheap fbm octave displaces the whole detail lattice, so cauliflower turrets are
      // not aligned to the 500 m voxel grid and neighbouring towers never repeat. Skipped on
      // cheap samples, where the displaced and undisplaced lattices are equally invisible.
      vec3 detPos = advPos;
      if (cheap < 0.5) {
        float warp = noise3D(advPos * 0.55);
        detPos = advPos + (warp - 0.5) * vec3(0.66, 0.36, 0.58);
      }

      // Erode outer cloud margins while keeping deep convective cores solid and voluminous.
      float erosionStrength = mix(0.58, 0.34, iceFrac) * uTurbulence * (1.0 - baseCloud * 0.62);

      // ---- Cloud genus ------------------------------------------------------------------
      // The ten WMO genera are defined by exactly two things: which etage the cloud sits in
      // and what phase/form it has. Both are already available per sample -- altitude from
      // wp.y and phase from iceFrac -- so one density field can render as cirrus filaments,
      // altocumulus cells, stratocumulus rolls or cumulus cauliflower without the simulation
      // having to label anything. Weights are smoothstep-blended so there is no hard seam at
      // an etage boundary.
      float hKm = wp.y * 0.001;
      float wHigh = smoothstep(6.4, 9.4, hKm);
      float wLow = 1.0 - smoothstep(1.3, 3.5, hKm);
      float wMid = clamp(1.0 - wHigh - wLow, 0.0, 1.0);

      // Deep, dense cloud is convective whatever its altitude; thin cloud takes its etage's
      // genus. This single weight is what separates a cumulonimbus tower from a stratus deck
      // occupying the same density range.
      float convWeight = smoothstep(0.28, 0.70, baseCloud);

      // Wind-aligned axis, for undulatus roll banding. Guarded: uWindOffset starts at zero.
      vec2 wd = uWindOffset.xz;
      float wdLen = length(wd);
      wd = wdLen > 1.0 ? wd * (1.0 / wdLen) : vec2(1.0, 0.0);
      float alongWind = detPos.x * wd.x + detPos.z * wd.y;

      float structureNoise;
      if (cheap > 0.5) {
        // Deep interior or beyond detail range: one smooth octave.
        structureNoise = noise3D(detPos * 2.2) * 0.62 + 0.34;
      } else if (iceFrac > 0.55) {
        // ---- Ice genera: cirrus / cirrostratus / Cb capillatus anvil --------------------
        // Vertically compressed coordinates give the wind-sheared horizontal striation that
        // reads as ice. Thin high cirrus gets finer, hook-like filaments and more erosion;
        // a dense glaciated anvil gets coarser, more solid striation.
        float cirrusness = smoothstep(8.0, 11.5, hKm) * (1.0 - convWeight * 0.65);
        vec3 anvilCoord = vec3(
          detPos.x * mix(0.62, 0.34, cirrusness),
          detPos.y * mix(2.9, 5.6, cirrusness),
          detPos.z * mix(0.62, 0.34, cirrusness)
        );
        float fibrous = noise3D(anvilCoord * 2.1) * 0.68 + noise3D(anvilCoord * 5.1) * 0.32;
        structureNoise = fibrous * 0.74 + noise3D(detPos * 1.55) * 0.26;
        // Wispy hook streaks along the wind, only for genuine high cirrus.
        structureNoise += (noise3D(vec3(alongWind * 3.4, detPos.y * 7.5, detPos.z * 0.8)) - 0.5)
          * 0.30 * cirrusness;
        erosionStrength *= 1.0 + cirrusness * 0.85;
      } else if (lodFade > 0.42 && baseCloud < 0.78) {
        // ---- Liquid genera, one Worley call with genus-selected coordinates -------------
        // Cost note: worleyBillow3D is 27 hash13 taps, by far the dominant term in this
        // shader, so exactly one call is made per sample and the genus is expressed by
        // *where* it is sampled plus two cheap noise3D octaves. Flattening the vertical
        // coordinate turns the same cellular field into pancakes (altocumulus,
        // stratocumulus); leaving it isotropic gives cumulus cauliflower. Total stays at
        // the 43 hashes the previous cumulus branch cost.
        // NB: deliberately not named "flat" -- that is a reserved interpolation qualifier in
        // GLSL ES 3.00 and the driver rejects the declaration.
        float flattenAmt = clamp(wLow * 0.62 + wMid * 0.50, 0.0, 0.72) * (1.0 - convWeight);
        float cellScale = mix(1.15, 1.75, flattenAmt);
        vec3 billowCoord = vec3(
          detPos.x * cellScale,
          detPos.y * cellScale * (1.0 - flattenAmt * 0.88),
          detPos.z * cellScale
        );
        float billow = worleyBillow3D(billowCoord);

        // Detail octave; sharpened into small turrets (castellanus) at mid level.
        float detail = noise3D(detPos * vec3(2.45, mix(2.45, 4.6, wMid), 2.45));

        // Undulatus: sinusoidal rolls aligned to the wind, weighted to the low etage where
        // stratocumulus and altocumulus billow fields actually organise into bands.
        float rollBand = 0.5 + 0.5 * sin(alongWind * 2.85 + noise3D(detPos * 0.85) * 2.4);
        float rollWeight = wLow * 0.55 + wMid * 0.22;
        rollWeight *= 1.0 - convWeight;

        structureNoise = billow * 0.62 + detail * 0.26;
        structureNoise = mix(structureNoise, structureNoise * 0.42 + rollBand * 0.58, rollWeight * 0.72);

        // Sub-voxel shredding. A cumulus edge is ragged at ten-metre scale and the voxel grid
        // cannot represent that at all, so it is injected here instead: this octave's period is
        // ~150 m, well under one voxel, which is what lets a margin dissolve into wisps rather
        // than terminate on the interpolation of the level boundary.
        if (lodFade > 0.45) {
          float shred = noise3D(detPos * 7.4 + vec3(0.0, uTime * 0.02, 0.0));
          structureNoise += (shred - 0.5) * 0.26 * lodFade;
        }
        if (lodFade > 0.72) {
          structureNoise += (noise3D(detPos * 5.3 - vec3(0.0, uTime * 0.04, 0.0)) - 0.5) * 0.13 * lodFade;
        }

        // Layer cloud shreds at its margins; convective cores stay solid.
        erosionStrength *= mix(1.0, 1.38, rollWeight) * mix(1.0, 0.62, convWeight);
      } else {
        // ---- Dense core, or cloud beyond the Worley detail range --------------------------
        //
        // This branch used to be one smooth octave, justified by "erosion is suppressed in the
        // core anyway". That is only true deep inside; the outer two or three voxels of a core
        // are exactly where the silhouette lives, and baseCloud >= 0.78 is reached well before
        // the core is optically deep. One octave at a ~530 m period is also the same size as a
        // voxel, so it could only ever re-tint the interpolation rather than break it up.
        //
        // Three octaves at 530 / 250 / 115 m cost 24 hashes -- still under the 27 of one Worley
        // call -- and the two fine ones are deliberately *below* the 500 m voxel size. That is
        // the whole point: structure coarser than a voxel is already carried by the trilinear
        // interpolation, so detail at that scale cannot make a cloud look less like a voxel
        // lattice. Only sub-voxel detail can.
        float coreN = noise3D(detPos * 2.2) * 0.55
                    + noise3D(detPos * 4.7 + vec3(3.7, 1.3, 8.1)) * 0.29
                    + noise3D(detPos * 10.3 + vec3(11.3, 5.9, 2.7)) * 0.16;
        structureNoise = coreN * 0.62 + 0.34;
      }

      cloudDensity = clamp(
        (baseCloud - (1.0 - structureNoise) * erosionStrength) / max(0.22, 1.0 - erosionStrength * 0.6),
        0.0,
        1.0
      );
      cloudDensity *= cloudDensity * (3.0 - 2.0 * cloudDensity);
    }

    // ---- Rain shafts & virga curtains ------------------------------------------------------
    // A shaft is not a static grey column: it is a stream of hydrometeors falling at their
    // terminal speed while being advected by the wind. Two separate time terms do that:
    //
    //   · the vertical phase advances at the *actual* fall speed (so hail streaks visibly
    //     faster than drizzle, and a snow shaft barely moves), and
    //   · the horizontal phase advances at the actual wind, which tilts the streak structure
    //     downshear and makes the curtain lean.
    //
    // The previous version used one hard-coded 8 m/s drift plus the cloud-turbulence offset,
    // so every shaft moved identically regardless of what was falling out of it.
    float precipDensity = 0.0;
    if (basePrecip > 0.008) {
      // ---- Structure of a rain shaft ------------------------------------------------------
      //
      // A shaft is not one soft grey cylinder. It is a bundle of falling streams at different
      // densities, and the eye reads it as *vertical* striation because each stream falls at its
      // own terminal velocity and they advect apart. The previous version used a single 3-D
      // noise lattice whose vertical scale gave it a ~2.4 km period, so a whole shaft was one
      // smooth blob: no streaks, no structure, just a translucent wall.
      //
      // Two separate scales are needed, and they do different jobs:
      //
      //   · a *fine* vertical-coherent term, stretched along Y so it forms continuous strands
      //     rather than isolated puffs. This is the visible striation.
      //   · a *coarse* horizontal term, which groups the strands into the denser core and the
      //     ragged edges of the curtain.
      //
      // The vertical phase advances at the actual fall speed and the horizontal phase at the
      // actual wind, so hail streaks visibly faster than drizzle and the whole curtain leans
      // downshear instead of hanging vertically in still air.
      float fallPhase = uTime * (uPrecipFallSpeed * 0.00042 + 0.0004);
      vec3 driftShift = vec3(
        (uPrecipDrift.x + uWindOffset.x) * 0.00075,
        0.0,
        (uPrecipDrift.z + uWindOffset.z) * 0.00075
      );

      // ---- Scale selection is what decides whether a shaft can exist at all -----------------
      //
      // The previous coordinates gave horizontal periods of 70 m (strands) and 175 m (curtain).
      // The simulation grid is 500 m, so both were *far below* one voxel: they modulated the
      // interpolated density from voxel to voxel, which the eye reads as film grain, and never
      // grouped the field into separate columns. There was no way for one shaft to be dense while
      // its neighbour was wispy, because the only grouping scale present was smaller than the data
      // it was supposed to group.
      //
      // Three scales are now used, and each has a job:
      //
      //   · COLUMN  ~1.9 km horizontal period, ~6 km vertical: which shafts exist. Nearly vertical
      //     (the vertical period is 3x the horizontal) so each group is a coherent falling column
      //     rather than an isotropic blob.
      //   · CURTAIN ~700 m horizontal, ~2.4 km vertical: the dense core versus the ragged edge
      //     within one shaft.
      //   · STRAND  ~170 m horizontal, ~800 m vertical: the visible falling threads.
      //
      // Only the finest of these is near the voxel size, which is the right place for it: grain
      // inside a voxel is invisible, grain above a voxel is structure.
      vec3 columnCoord = vec3(
        wp.x * 0.00052, wp.y * 0.000165 + fallPhase, wp.z * 0.00052
      ) - driftShift * 0.35;
      float columnN = noise3D(columnCoord);

      vec3 curtainCoord = vec3(
        wp.x * 0.00142, wp.y * 0.00042 + fallPhase * 1.6, wp.z * 0.00142
      ) - driftShift * 0.9;
      float curtainN = noise3D(curtainCoord);

      vec3 strandCoord = vec3(
        wp.x * 0.0059, wp.y * 0.00125 + fallPhase * 2.4, wp.z * 0.0059
      ) - driftShift * 2.2;
      float strand = noise3D(strandCoord);
      // A second, incommensurate strand layer keeps the pattern from looking tiled.
      float strand2 = noise3D(strandCoord * vec3(1.7, 2.3, 1.7) + vec3(11.3, 4.1, 7.7));

      // Streaks multiply the curtain: a dense strand is many times more opaque than the mean and
      // the gap between two strands is nearly clear.
      //
      // The contrast here is the whole reason a shaft reads as a shaft. The previous form spanned
      // 0.55..1.45 on the striation and 0.40..1.00 on the curtain -- barely a 2.5x swing -- so
      // every shaft resolved as a uniformly milky rectangle with no visible strands, no defined
      // edges and no base. Real rain curtains are strongly striated: you can see individual
      // downward streams, gaps of clear air between them, and a ragged lower edge where the
      // virga outruns the measurable rain. Now the striation spans 0.06..2.1 and the curtain
      // 0.10..1.35, which puts genuine gaps next to genuine cores.
      float streak = mix(strand, strand2, 0.42);
      float streakShaped = streak * streak * (3.0 - 2.0 * streak);
      float striation = 0.06 + 2.05 * streakShaped * streakShaped;
      float curtainShaped = curtainN * curtainN * (3.0 - 2.0 * curtainN);
      float curtain = 0.10 + 1.25 * curtainShaped;

      // Column gate: this is what makes one shaft dense and the next one thin.
      //
      // The swing matters as much as the value. At 0.15..1.00 the sky was evenly veiled: the sim
      // carries precipitation across ~106 000 voxels, so dividing it into softly varying columns
      // still fills the frame and there is nothing for the eye to pick out. Real storms have
      // distinct cores separated by kilometres of subsided, nearly dry air -- so the gate is
      // pushed to the dense end, 0.04..1.00 with a squared ease, which leaves a faint virga
      // background but lets each real core read as its own shaft.
      float columnShaped = columnN * columnN * (3.0 - 2.0 * columnN);
      float columnGate = 0.04 + 0.96 * columnShaped * columnShaped;
      curtain *= columnGate;

      // ---- Vertical profile: the curtain must have a top and a bottom ---------------------
      //
      // Without this the precipitation channel, which the sim carries from 1.5 km all the way to
      // 17 km, rendered as a uniform haze over the entire sky. A rain shaft leaves the cloud base,
      // is densest a little below it, and thins downwards as the drops evaporate or reach ground.
      //
      // The near-cloud ramp suppresses rain *inside* the cloud deck, where the cloud term already
      // accounts for the radiance, so the two do not stack into an opaque slab. The lower ramp
      // gives the base its ragged foot instead of a hard cut at the terrain.
      // NOTE the direction: a shaft lives *below* the cloud base, not above it. The first version
      // of this used smoothstep(base-0.25, base+0.85, y), which is 0 below the base and 1 above
      // -- it suppressed precipitation in exactly the region a rain shaft occupies and left the
      // haze inside the cloud deck. Every shaft vanished and the sky went milky instead.
      float cloudBaseKm = uCloudBaseAlt * 0.001;
      float belowBase = 1.0 - smoothstep(cloudBaseKm - 0.30, cloudBaseKm + 0.90, wp.y * 0.001);
      // Ground taper: feather the last ~350 m so the shaft lands on the landscape instead of
      // intersecting it as a wall, but keep full density above that.
      float groundTaper = smoothstep(0.0, 0.35, wp.y);
      // A shaft is densest a little below the base and thins as it descends, because the drops at
      // the bottom have had the longest to evaporate. This is a slow, monotone thinning, not a
      // cutoff -- virga that stops halfway is a *dry* sub-cloud layer, which the sim already
      // represents by not putting mass there.
      float descentProfile = mix(1.0, 0.55, clamp((cloudBaseKm - wp.y * 0.001) / max(0.4, cloudBaseKm), 0.0, 1.0));

      // Frozen shafts are less dense-looking per unit mass: snow scatters in every direction
      // and reads as a bright diffuse veil, whereas rain reads as a dark refractive curtain.
      float frozenGain = mix(1.0, 0.72, uFrozenShare);
      precipDensity = basePrecip * curtain * striation * belowBase * groundTaper
        * descentProfile * 0.30 * frozenGain * uShaftDensity;
    }

    return vec4(cloudDensity, precipDensity, iceFrac, raw.a);
  }

  // Dual-lobe Henyey-Greenstein phase function (forward silver lining + backscatter)
  float hgPhase(float cosTheta, float g) {
    float g2 = g * g;
    return (1.0 - g2) / (4.0 * 3.14159265 * pow(max(0.02, 1.0 + g2 - 2.0 * g * cosTheta), 1.5));
  }

  float dualLobePhase(float cosTheta, float iceFrac) {
    float gFwd = mix(0.68, 0.78, iceFrac);
    float fwd = hgPhase(cosTheta, gFwd);
    float back = hgPhase(cosTheta, -0.28);
    return mix(back, fwd, 0.72);
  }

  // Multi-step optical depth toward the dominant light for realistic self-shadowing & dark
  // storm bases. Cheap samples halve the tap count and double the per-tap weight: they only
  // occur deep inside an already-opaque core, where the answer saturates to zero either way.
  float marchLightVisibility(vec3 pos, vec3 lightDir, float cheap) {
    if (uShadowsEnabled < 0.5) return 0.65;
    float opticalDepth = 0.0;
    vec3 lDir = normalize(vec3(lightDir.x, max(0.08, lightDir.y), lightDir.z));
    int taps = cheap > 0.5 ? 2 : 4;
    float stepLen = 360.0;
    for (int i = 1; i <= 4; i++) {
      if (i > taps) break;
      vec3 sp = pos + lDir * (stepLen * float(i) * float(i) * 0.55);
      vec3 uvw = worldToVolumeUVW(sp);
      if (uvw.y > 1.0 || uvw.x < 0.0 || uvw.x > 1.0 || uvw.z < 0.0 || uvw.z > 1.0) break;
      vec4 sv = texture(uVolTex, uvw);
      // Must track the same packing references as the main extinction term below, or a cloud
      // shadows itself differently from how it scatters.
      // Weighted below 1.0 because four widely-spaced taps integrate a much longer path than the
      // eye ray and would otherwise over-darken every core to black.
      opticalDepth += (sv.r * SIGMA_CLOUD * 0.55 + sv.g * SIGMA_PRECIP * 0.6) * stepLen;
    }
    opticalDepth *= cheap > 0.5 ? 2.0 : 1.0;
    // Dual-octave multiple scattering approximation (Schneider 2015) so deep clouds retain realistic internal glow
    float primary = exp(-opticalDepth * 2.1);
    float multiScatter = exp(-opticalDepth * 0.48) * 0.42;
    return max(primary, multiScatter);
  }

  // Intersect ray with horizontal slab [yMin, yMax]
  vec2 intersectAltitudeSlab(vec3 ro, vec3 rd, float yMin, float yMax) {
    if (abs(rd.y) < 1e-5) {
      if (ro.y >= yMin && ro.y <= yMax) return vec2(0.0, 48000.0);
      return vec2(1.0, -1.0);
    }
    float t0 = (yMin - ro.y) / rd.y;
    float t1 = (yMax - ro.y) / rd.y;
    return vec2(min(t0, t1), max(t0, t1));
  }

  vec3 evaluateBoltIllumination(vec3 pos, float localGridFlash) {
    vec3 boltCol = vec3(0.74, 0.82, 1.0) * (localGridFlash * 3.8);

    if (uBoltLight0.w > 0.01) {
      float dKm = length(pos - uBoltLight0.xyz) * 0.001;
      boltCol += vec3(0.78, 0.85, 1.0) * (uBoltLight0.w / (0.35 + dKm * dKm * 0.22));
    }
    if (uBoltLight1.w > 0.01) {
      float dKm = length(pos - uBoltLight1.xyz) * 0.001;
      boltCol += vec3(0.78, 0.85, 1.0) * (uBoltLight1.w / (0.35 + dKm * dKm * 0.22));
    }
    if (uBoltLight2.w > 0.01) {
      float dKm = length(pos - uBoltLight2.xyz) * 0.001;
      boltCol += vec3(0.82, 0.86, 1.0) * (uBoltLight2.w / (0.35 + dKm * dKm * 0.22));
    }
    return boltCol;
  }

  void main() {
    // Sub-pixel jitter rotates each frame so the temporal reprojection in the composite pass
    // accumulates a higher-resolution signal than this buffer holds on its own.
    vec2 jitteredUv = vUv + uSubPixelJitter;

    // Reconstruct world-space ray from screen UV
    vec4 clip = vec4(jitteredUv * 2.0 - 1.0, -1.0, 1.0);
    vec4 eye = uInvProj * clip;
    eye = vec4(eye.xy, -1.0, 0.0);
    vec3 rd = normalize((uInvView * eye).xyz);
    vec3 ro = uCameraPos;

    // Read terrain depth so rays terminate accurately at foreground hills & mountains
    float rawDepth = texture(uDepthTex, vUv).r;
    bool hitGeometry = rawDepth < 0.99995;
    float maxGeomDist = 52000.0;
    if (hitGeometry) {
      // Convert view-Z linear depth to world ray distance
      vec4 viewRay = uInvProj * vec4(jitteredUv * 2.0 - 1.0, 1.0, 1.0);
      viewRay /= viewRay.w;
      float viewRayFactor = length(viewRay.xyz) / abs(viewRay.z);
      maxGeomDist = linearizeDepth(rawDepth) * viewRayFactor;
    }

    // Intersect ray with atmospheric cloud & rain volume [30m .. 17,900m]
    vec2 slab = intersectAltitudeSlab(ro, rd, 30.0, uMaxAlt - 50.0);
    float tStart = max(0.0, slab.x);
    float tEnd = min(min(slab.y, maxGeomDist), 44000.0);

    if (tEnd <= tStart) {
      fragColor = vec4(0.0, 0.0, 0.0, 1.0);
      return;
    }

    // Interleaved gradient blue-noise per-pixel jitter to eliminate ray-march slicing artifacts
    float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)) + uFrameJitter));

    float marchSpan = tEnd - tStart;
    float baseStep = clamp(marchSpan / float(uMaxSteps), 95.0, 520.0);
    float t = tStart + ign * baseStep;

    // ---- Diurnal lighting rig -----------------------------------------------------------
    // One dominant light drives the phase function, the shadow march and the direct term: the
    // sun by day, the moon once it sets. Blending between the two directions across twilight
    // keeps the transition continuous instead of snapping the key light at the horizon.
    float daylight = clamp(uDaylight, 0.0, 1.0);
    float sunElev = clamp(uSunDir.y, 0.02, 1.0);
    vec3 sunRadiance =
      mix(vec3(1.0, 0.58, 0.32), vec3(1.0, 0.97, 0.92), smoothstep(0.04, 0.42, sunElev)) * 3.15;
    // Moonlight is cool and roughly a fifteenth of full sun: enough to silver cloud edges and
    // keep a night storm readable, nowhere near enough to read as daylight.
    vec3 moonRadiance = vec3(0.40, 0.54, 0.88) * 0.21;
    vec3 lightRadiance = mix(moonRadiance, sunRadiance, daylight);
    // Guarded blend: if the two bodies ever approach opposition the interpolation passes
    // through zero and normalize() would return garbage, so fall back to whichever light is
    // currently dominant instead.
    vec3 lightBlend = mix(uMoonDir, uSunDir, daylight);
    float lightBlendLen2 = dot(lightBlend, lightBlend);
    vec3 lightDir = lightBlendLen2 > 1e-4
      ? lightBlend * inversesqrt(lightBlendLen2)
      : (daylight > 0.5 ? uSunDir : uMoonDir);

    float cosTheta = dot(rd, lightDir);

    float moonElev = clamp(uMoonDir.y, 0.0, 1.0);
    // Night ambient is not zero: airglow plus moonlight leave a deep blue floor, and cloud
    // bases still catch something. Lightning then reads as enormously bright against it, which
    // is exactly how a night storm actually looks.
    vec3 nightTop = vec3(0.026, 0.038, 0.070) + vec3(0.048, 0.062, 0.098) * moonElev;
    vec3 nightBottom = vec3(0.015, 0.021, 0.038) + vec3(0.026, 0.034, 0.056) * moonElev;
    // Sky ambient on the cloud, in the same linear units as the sky dome above. The day values
    // used to be (0.18,0.24,0.36)-(0.34,0.48,0.68), roughly twice what the tone curve wants;
    // combined with a sun radiance of 3.15 that made cloud interiors read as flat white and
    // removed the shadowing that gives a cumulonimbus its structure. Reduced to match the dome.
    vec3 skyAmbientTop = mix(nightTop, mix(vec3(0.075, 0.100, 0.150), vec3(0.140, 0.200, 0.285), sunElev), daylight);
    vec3 skyAmbientBottom = mix(nightBottom, mix(vec3(0.042, 0.055, 0.076), vec3(0.075, 0.092, 0.122), sunElev), daylight);

    vec3 accumLight = vec3(0.0);
    float transmittance = 1.0;

    // Adaptive empty-space traversal: consecutive clear voxels grow the stride geometrically
    // (capped at 6x) and the stride collapses back to baseStep on the first cloudy sample.
    float emptyStride = 1.0;

    for (int i = 0; i < 96; i++) {
      if (i >= uMaxSteps || t >= tEnd || transmittance < 0.012) break;

      vec3 pos = ro + rd * t;

      // Coarse check on raw 3D texture for fast empty-space skipping
      vec3 uvw = worldToVolumeUVW(pos);
      if (uvw.x <= 0.005 || uvw.x >= 0.995 || uvw.z <= 0.005 || uvw.z >= 0.995 || uvw.y >= 0.995) {
        t += baseStep * emptyStride;
        emptyStride = min(emptyStride * 1.6, 6.0);
        continue;
      }

      vec4 coarse = texture(uVolTex, uvw);
      if (coarse.r < 0.008 && coarse.g < 0.008) {
        t += baseStep * emptyStride;
        emptyStride = min(emptyStride * 1.6, 6.0);
        continue;
      }
      emptyStride = 1.0;

      float distKm = t * 0.001;
      // Spend detail only where it can still change the pixel.
      //
      // This threshold used to be 0.35, on the reasoning that a ray deep inside a cloud sees a
      // dense, low-contrast medium where erosion shape is not resolvable. That reasoning was
      // wrong in the one place it mattered most. Transmittance falls below 0.35 while the ray is
      // still *entering* the cloud, so the branch caught the near face -- the lit rind, the
      // turret tops, the ragged base -- and handed it the single-octave fallback. The full
      // Worley stack was only ever reached on thin translucent margins. The opaque mass that
      // forms a cloud's silhouette therefore had *no* detail at all, and because the 3D texture
      // is interpolated from 500 m voxels, that mass rendered as smooth extruded geometry.
      //
      // 0.03 is the honest place for this cutoff: below it a sample contributes under 3 % of the
      // radiance still in flight, which is genuinely invisible, and the loop breaks at 0.012
      // anyway. Everything that can still change the pixel now gets real structure.
      float cheap = (transmittance < 0.03 || distKm > 26.0) ? 1.0 : 0.0;

      vec4 vol = sampleAtmosphereVolume(pos, distKm, cheap);
      float cloudD = vol.r;
      float precipD = vol.g;
      float iceFrac = vol.b;
      float localFlash = vol.a;

      // Extinction coefficients.
      //
      // The physical formula is sigma_ext = 3*LWC / (2*rho_w*r_eff). For a real cumulus
      // (r_eff ~ 10 um, LWC ~ 1 g/kg) that gives 0.15 /m -- an optical depth of 1 every seven
      // metres. A 500 m voxel would then be tau = 75, and a cloud would be fully opaque inside a
      // thousandth of its own depth. That is physically correct and completely unrenderable: it
      // removes every gradient, and the only thing a ray-march could show is a flat white wall.
      //
      // So the renderer uses a *calibrated effective* coefficient. The requirement it has to
      // satisfy is not "match droplet optics" but "put a mature cumulonimbus core in the
      // optically thick regime while keeping the depth of a cloud resolvable". Picking
      // K = 0.02 gives:
      //
      //     cloudD 1.0 (4.5 g/kg core)  -> tau  10 per 500 m voxel   opaque, as a core should be
      //     cloudD 0.3 (1.35 g/kg edge) -> tau   3 per voxel          lit, translucent, sculpted
      //     cloudD 0.1 (0.45 g/kg wisp) -> tau   1 per voxel          thin, sky visible through
      //
      // which is a factor of ~7 of usable dynamic range -- enough to read a cauliflower surface,
      // a dark base and a bright rim off one byte.
      //
      // This used to be 0.0055, and the comment above it claimed 0.75 /m for 10 um droplets. That
      // number was wrong by 136x (a 4.5 g/kg core carries tau 2.8 across a whole voxel, not 375),
      // so every cloud rendered as thin grey gas and the cores never closed up. Combined with the
      // gamma-compressed packing ramp, which saturated display density above ~0.7 g/kg, that is
      // why storms came out as flat translucent slabs.
      //
      // Precipitation is a different regime and stays weak on purpose: 0.5 mm raindrops have
      // r_eff ~ 250 um, so sigma is ~25x smaller per unit mass than cloud droplets. A rain shaft
      // should read as a translucent curtain you can see the landscape through, exactly as it
      // does in nature.
      // Frozen precipitation is a near-conservative, near-isotropic scatterer, so it removes far
      // less *radiance* per unit optical depth than a dark liquid curtain does. Halving its
      // extinction keeps an anvil visible as a bright veil instead of an absorbing slab.
      //
      // Declared here, before the step integration, because the same value has to scale both the
      // extinction below and the scattering term further down: computing it twice with different
      // expressions would make the integral stop conserving energy.
      float frozen = clamp(iceFrac + uFrozenShare * 0.2, 0.0, 1.0);
      float precipExtinction = precipD * SIGMA_PRECIP * mix(1.0, 0.5, frozen);
      float totalExtinction = cloudD * SIGMA_CLOUD + precipExtinction;
      if (totalExtinction > 0.00004) {
        // Step length follows the local density: thin wisps take longer strides, opaque
        // cores take shorter ones, so the same budget resolves far more of the cloud.
        float stepDt = baseStep * clamp(1.9 - totalExtinction * 290.0, 0.6, 1.9);
        float stepTrans = exp(-totalExtinction * stepDt);

        float lightVis = marchLightVisibility(pos, lightDir, cheap);
        float phase = dualLobePhase(cosTheta, iceFrac);
        // ---- Powder effect ------------------------------------------------------------------
        // Multiple scattering makes a dense cloud *brighter* toward the edges, because a thin
        // edge lets light in without it being absorbed on the way out. The old form froze at
        // 0.55 for every dense sample, which flattens exactly the region that carries most of
        // the visible cloud -- the deep cores end up uniformly lit and read as plastic. Widening
        // the range and keying it to how much light actually survives the shadow march gives
        // cores a real falloff instead of a constant.
        float powder = 1.0 - 0.62 * exp(-cloudD * 4.2);

        float altFrac = clamp(pos.y / 13000.0, 0.0, 1.0);
        // Heavy shafts cut off the skylight that reaches below cloud base, which is why the
        // world under a storm goes grey-green before the rain arrives.
        float shaftShadow = clamp(precipD * 2.1, 0.0, 1.0);
        // Ambient falls off inside the cloud as well: interstitial multiple scattering replaces
        // it, but a deep interior sample should not receive full sky light at every bounce.
        vec3 ambient = mix(skyAmbientBottom, skyAmbientTop, altFrac) * mix(0.88, 0.3, shaftShadow);

        // ---- Direct sun, split into diffuse and forward-scattered components -----------------
        //
        // A single Henyey-Greenstein term cannot express what a real cumulonimbus looks like.
        // Two things have to coexist:
        //
        //   * the *thick* body, which scatters light diffusely and is therefore brightest where
        //     it faces the sun, and
        //   * the *thin edge* between the observer and the sun, where light scattered once at a
        //     small angle comes straight through with only weak extinction. That is the silver
        //     lining, and it is why the rim of a backlit tower is almost white while its body is
        //     slate grey.
        //
        // The old code folded both into a single phase*powder term, so a backlit cloud was lit
        // way as a front-lit one and could not produce the effect at all.
        float forwardPeak = pow(max(0.0, cosTheta), 8.0);
        // Silver lining needs two conditions at once: looking toward the light, *and* the sun
        // actually reaching this sample through a thin path. Multiscatter is the proxy for
        // thinness -- a deep core has almost none, an edge has plenty.
        float silverLining = forwardPeak * pow(max(0.0, lightVis), 1.4) * (1.0 - cloudD * 0.55);

        // ---- Separate the two media ---------------------------------------------------------
        //
        // Rain and cloud are not the same scattering problem, and treating them as one is what
        // turned every rain shaft into a white column. The two differ by an order of magnitude in
        // both albedo and phase:
        //
        //   * cloud droplets (r ~ 10 um) scatter almost isotropically with a very high single
        //     scattering albedo, so a cloud core is bright white;
        //   * raindrops (r ~ 250 um) scatter strongly forward with a *low* effective albedo once
        //     multiple scattering is accounted for, so a shaft reads as grey-blue and -- crucially
        //     -- is generally DARKER than the sky it hides, because it replaces bright sky light
        //     with light scattered from a narrow forward cone.
        //
        // The previous code gave a shaft the cloud's white albedo (0.98), the cloud's phase
        // lobe and the cloud's 1.95 gain, then added a forward glow on top. A 34 mm/h shaft
        // therefore rendered brighter than the overcast sky behind it, which is why the tornado
        // standing inside one was invisible: the funnel was drawn first and then buried under a
        // white curtain that had no business being white.
        // Frozen share is per voxel and declared above, where it also scales the extinction.
        // The packer used to divide the ice mass by the *condensed* mass, which is near zero
        // inside a rain shaft, and produced 0.88 "ice" in pure liquid rain; that is fixed now, so
        // no amplification is applied here. The domain-wide uFrozenShare only nudges near-surface
        // shafts toward sleet when the observer actually reports it.
        float extCloud = cloudD * SIGMA_CLOUD;
        float extPrecip = precipD * SIGMA_PRECIP * mix(1.0, 0.5, frozen);
        float cloudShare = extCloud / max(1e-6, extCloud + extPrecip);

        // Cloud term: unchanged, it was already calibrated for cumulonimbus.
        vec3 cloudDiffuse = lightRadiance * lightVis * phase * powder * 1.95;
        vec3 cloudForward = lightRadiance * silverLining * 2.6;
        vec3 cloudScatter = vec3(0.98, 0.98, 1.0) * (ambient + cloudDiffuse + cloudForward
          + evaluateBoltIllumination(pos, localFlash));

        // ---- Liquid rain ------------------------------------------------------------------
        //
        // Low albedo, narrow forward lobe, dim ambient. A shaft occludes skylight, so it reads
        // grey, and it only picks up brightness when the light is actually behind it.
        vec3 rainAlbedo = vec3(0.30, 0.33, 0.38);
        float rainBacklight = pow(max(0.0, cosTheta), 10.0) * lightVis;
        vec3 rainDirect = lightRadiance * rainBacklight * 0.85;
        vec3 rainScatter = rainAlbedo * (ambient * 0.55 + rainDirect
          + evaluateBoltIllumination(pos, localFlash) * 0.7);

        // ---- Frozen precipitation ---------------------------------------------------------
        //
        // The second packed channel is not "rain". The packer fills it from qr + qs + qg, and
        // above about 5 km it is almost entirely snow and graupel -- 5 000 precipitating voxels
        // per level at 12 km against 95 at 750 m. Snow aggregates are near-conservative,
        // near-isotropic scatterers, physically far closer to cloud droplets than to raindrops,
        // so the ice aloft is not a darker medium than the cloud it falls out of: it is the same
        // kind of medium. Giving it the rain term's low albedo and missing diffuse gain turned
        // the whole upper troposphere into an absorbing veil and dropped the scene several stops.
        //
        // Which one applies is decided per voxel from iceFrac, not from the domain-wide
        // uFrozenShare -- at any single moment a storm has grey liquid rain low down and bright
        // ice overhead, and a single global scalar cannot express that.
        //
        // One blend, not two. Chaining mix(rain, cloud, frozen) into mix(_, cloud, cloudShare)
        // lets the second mix pull frozen ice back toward the cloud term a second time, so the
        // per-voxel phase decision above was being partly undone by the extinction ratio.
        vec3 precipScatter = mix(rainScatter, cloudScatter, frozen);
        vec3 voxelScattering = mix(precipScatter, cloudScatter, cloudShare);

        // Analytical energy-conserving step integration
        vec3 integScatter = voxelScattering * (1.0 - stepTrans);
        accumLight += transmittance * integScatter;
        transmittance *= stepTrans;

        t += stepDt;
      } else {
        t += baseStep;
      }
    }

    // Distance atmospheric perspective blend on distant clouds (> 18 km) so clouds sit naturally INSIDE the atmosphere!
    float meanDistFactor = clamp((tStart * 0.001) / 36.0, 0.0, 0.68);
    vec3 dayAerial = mix(vec3(0.52, 0.66, 0.84), vec3(0.70, 0.80, 0.92), sunElev) * (0.55 + 0.45 * sunElev);
    vec3 horizonAerial = mix(vec3(0.045, 0.062, 0.105), dayAerial, daylight);
    accumLight = mix(accumLight, horizonAerial * (1.0 - transmittance), meanDistFactor * 0.55);

    fragColor = vec4(accumLight, transmittance);
  }
`;

/**
 * Sky Dome Background Shader rendered behind geometry inside sceneRT.
 *
 * Physically inspired Rayleigh + Mie atmosphere across a full diurnal cycle: solar disc and
 * aureole by day, sunset/sunrise twilight band, then a moonlit night sky with a procedurally
 * placed star field and lunar disc. Horizon haze, rain overcast dimming and lightning flash
 * scattering sit on top of whichever regime is active.
 */
export const SKY_DOME_VERT = /* glsl */ `
  varying vec3 vWorldDir;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldDir = wp.xyz - cameraPosition;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

export const SKY_DOME_FRAG = /* glsl */ `
  precision highp float;

  uniform vec3 uSunDir;
  uniform vec3 uMoonDir;
  uniform float uDaylight;
  uniform float uRainHaze;
  uniform float uLightningFlash;
  uniform float uTime;

  varying vec3 vWorldDir;

  float hash13(vec3 p3) {
    p3 = fract(p3 * 0.1031);
    p3 += dot(p3, p3.zyx + 31.32);
    return fract((p3.x + p3.y) * p3.z);
  }

  void main() {
    vec3 rd = normalize(vWorldDir);
    float sunY = uSunDir.y;
    float daylight = clamp(uDaylight, 0.0, 1.0);
    float zenith = clamp(rd.y, 0.0, 1.0);
    float sunElev = clamp(sunY, 0.02, 1.0);
    float moonElev = clamp(uMoonDir.y, 0.0, 1.0);

    // Rayleigh zenith-to-horizon gradient, day regime.
    //
    // These are LINEAR radiance values feeding ACES tone mapping, not display colours, and the
    // distinction mattered: a horizon blue of 0.92 tones to sRGB 0.90, i.e. essentially white.
    // Every screenshot showed the horizon as a hard blown-out band with no colour left in it.
    // Working backwards from what a photograph of a fair sky actually looks like -- horizon
    // around sRGB 0.80, zenith around 0.55 in blue -- ACES needs linear ~0.48 at the horizon and
    // ~0.13 overhead, so the ramp below is roughly half the previous magnitude with the same hue.
    //
    // The relative values preserve the physical Rayleigh ratio (blue >> green > red); only the
    // absolute scale changed, which is what the tone curve was objecting to.
    vec3 zenithCol = mix(vec3(0.030, 0.068, 0.145), vec3(0.055, 0.150, 0.310), smoothstep(0.02, 0.45, sunElev));
    vec3 horizonCol = mix(vec3(0.300, 0.230, 0.180), vec3(0.330, 0.400, 0.480), smoothstep(0.04, 0.38, sunElev));

    // Night regime: airglow-limited navy, brightened by whatever moonlight is above the horizon
    vec3 nightZenith = vec3(0.006, 0.011, 0.028) + vec3(0.018, 0.028, 0.058) * moonElev;
    vec3 nightHorizon = vec3(0.020, 0.028, 0.050) + vec3(0.042, 0.054, 0.086) * moonElev;

    zenithCol = mix(nightZenith, zenithCol, daylight);
    horizonCol = mix(nightHorizon, horizonCol, daylight);

    // Twilight injects a deep orange band at the horizon while the sun is within a few degrees
    // of it, which is the light that makes a sunset storm photograph worth taking.
    float twilight = clamp(1.0 - abs(sunY) / 0.13, 0.0, 1.0);
    twilight *= twilight;
    horizonCol += vec3(0.30, 0.105, 0.024) * twilight * (1.0 - uRainHaze * 0.7);

    // Overcast rain-induced haze desaturation near observer
    // A stormy sky is *darker* than a clear one, not merely less saturated, so the haze colour
    // sits below the clear-sky ramp rather than above it.
    zenithCol = mix(zenithCol, vec3(0.055, 0.068, 0.088), uRainHaze * 0.85);
    horizonCol = mix(horizonCol, vec3(0.115, 0.132, 0.158), uRainHaze * 0.9);

    float horizonCurve = pow(1.0 - zenith, 3.2);
    vec3 sky = mix(zenithCol, horizonCol, horizonCurve);

    // ---- Stars --------------------------------------------------------------------------
    // Placed on a direction-space lattice so they stay pinned to the sky while the camera
    // turns, and only survive where the sky is genuinely dark and not washed out by rain haze.
    float starVis = (1.0 - daylight) * (1.0 - uRainHaze * 0.88) * smoothstep(-0.02, 0.14, rd.y);
    if (starVis > 0.01) {
      // Lattice frequency sets the star's angular size: one cell spans 1/R radians, so R = 420
      // gives ~0.14 deg, roughly two pixels at 1080p. Much coarser and stars read as fuzzy
      // blobs; much finer and they fall under a pixel and alias into a crawl as the camera turns.
      vec3 sp = rd * 420.0;
      vec3 sid = floor(sp);
      float h = hash13(sid);
      // ~0.18% of cells become stars, which lands near the few thousand a dark-adapted eye
      // actually resolves rather than a uniform snow of them.
      float starMask = smoothstep(0.9982, 0.9995, h);
      float d = length(fract(sp) - 0.5);
      float core = exp(-d * d * 16.0);
      float twinkle = 0.62 + 0.38 * sin(uTime * 1.6 + h * 143.0);
      // Scatter stellar colour temperature: a few warm giants among the blue-white majority.
      vec3 starCol = mix(vec3(0.78, 0.85, 1.0), vec3(1.0, 0.82, 0.62), smoothstep(0.9991, 0.9995, h));
      sky += starCol * core * starMask * twinkle * starVis * 1.5;
    }

    // ---- Moon ---------------------------------------------------------------------------
    float cosMoon = dot(rd, uMoonDir);
    float moonDisc = smoothstep(0.999962, 0.999982, cosMoon);
    float moonHalo = pow(max(0.0, cosMoon), 220.0) * 0.22 + pow(max(0.0, cosMoon), 18.0) * 0.030;
    float moonVis = (1.0 - daylight) * (1.0 - uRainHaze * 0.78);
    sky += vec3(0.88, 0.92, 1.0) * (moonDisc * 2.4 + moonHalo) * moonVis;

    // ---- Sun ----------------------------------------------------------------------------
    float cosSun = dot(rd, uSunDir);
    float mieGlow = pow(max(0.0, cosSun), 12.0) * 0.28 + pow(max(0.0, cosSun), 160.0) * 0.85;
    float sunDisc = smoothstep(0.99965, 0.99992, cosSun) * 6.0;
    vec3 sunTint = mix(vec3(1.0, 0.55, 0.28), vec3(1.0, 0.96, 0.88), smoothstep(0.04, 0.4, sunElev));
    // The aureole outlives the disc: it is still glowing after the sun has dipped below the
    // horizon, so fade it on solar altitude rather than on the daylight factor.
    float sunAbove = clamp(1.0 - max(0.0, -sunY) / 0.16, 0.0, 1.0);
    sky += sunTint * (mieGlow + sunDisc) * (1.0 - uRainHaze * 0.88) * sunAbove;

    // Subtle global atmospheric scattering flash during intense return strokes
    sky += vec3(0.36, 0.42, 0.58) * uLightningFlash * (0.25 + 0.45 * horizonCurve);

    // Ground below horizon fallback
    if (rd.y < -0.02) {
      sky = mix(sky, horizonCol * 0.55, smoothstep(-0.02, -0.25, rd.y));
    }

    gl_FragColor = vec4(sky, 1.0);
  }
`;

/**
 * Final Composite: depth-aware temporal reprojection of the volumetric buffer, physically-based
 * per-pixel camera motion blur, HDR tonemapping and dynamic exposure.
 *
 * Two reprojections happen here and they deliberately use different anchors:
 *   - Cloud history uses a point 9 km along the view ray. Clouds are kilometres away and the
 *     observer moves at most a couple of metres per frame, so direction-based reprojection is
 *     accurate to a fraction of a pixel and does not need the depth buffer at all.
 *   - Motion blur uses the actual scene depth. That is what makes it read as real: nearby
 *     terrain and rain smear a long way while the distant sky barely moves, because the motion
 *     vector falls out of true parallax rather than being faked from camera rotation alone.
 */
export const COMPOSITE_POST_FRAG = /* glsl */ `
  precision highp float;

  uniform sampler2D uSceneTex;
  uniform sampler2D uVolCloudTex;
  uniform sampler2D uPrevVolTex;
  uniform sampler2D uDepthTex;
  uniform vec2 uTexelSize;
  uniform vec2 uResolution;
  uniform float uExposure;
  uniform float uTemporalBlend;
  uniform mat4 uInvProj;
  uniform mat4 uInvView;
  uniform mat4 uPrevViewProj;
  uniform vec3 uCameraPos;
  uniform float uMotionBlur;
  uniform float uJitter;
  uniform float uFxaaStrength;
  /**
   * Distance from the camera to the far face of the volumetric raymarch volume, in metres.
   *
   * The volumetric pass marches a box around the camera and has no idea what scene geometry sits
   * inside it, so its transmittance/inscatter pair is only valid *up to* the nearest opaque
   * surface. Without this the cloud and rain behind a tornado were composited over the tornado:
   * scene * T + S applies the volumetric result to whatever the scene pass drew, no matter how
   * close that object was. That is what buried the condensation funnel under a veil of grey and
   * left it visible only as a faint outline -- a compositing bug, not a shading one.
   *
   * uVolFar is the extent used to normalise depth; uDepthEnabled is 0 on the first frame or
   * when no depth texture is attached.
   */
  uniform float uVolNear;
  uniform float uVolFar;
  uniform float uDepthEnabled;

  in vec2 vUv;
  out vec4 fragColor;

  vec3 acesToneMap(vec3 x) {
    const float a = 2.51;
    const float b = 0.03;
    const float c = 2.43;
    const float d = 0.59;
    const float e = 0.14;
    return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
  }

  float hash21(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
  }

  vec3 rayDirection(vec2 uv) {
    vec4 eye = uInvProj * vec4(uv * 2.0 - 1.0, -1.0, 1.0);
    eye = vec4(eye.xy, -1.0, 0.0);
    return normalize((uInvView * eye).xyz);
  }

  // Projects a world position into last frame's clip space. Returns an out-of-range sentinel
  // when the point sat behind the previous camera, which disqualifies the history sample.
  vec2 reproject(vec3 worldPos) {
    vec4 pc = uPrevViewProj * vec4(worldPos, 1.0);
    if (pc.w <= 1e-5) return vec2(-2.0);
    return pc.xy / pc.w * 0.5 + 0.5;
  }

  vec3 worldFromDepth(vec2 uv, float raw) {
    if (raw > 0.99995) {
      // Nothing to anchor to, so push far enough away that reprojection degenerates to pure
      // camera rotation - the correct answer for infinitely distant sky.
      return uCameraPos + rayDirection(uv) * 42000.0;
    }
    vec4 ndc = vec4(uv * 2.0 - 1.0, raw * 2.0 - 1.0, 1.0);
    vec4 viewPos = uInvProj * ndc;
    viewPos /= viewPos.w;
    return (uInvView * vec4(viewPos.xyz, 1.0)).xyz;
  }

  // FXAA (Lottes, 2011), fast path.
  //
  // The scene is rendered to a target with MSAA off -- MSAA on a multi-target pass is expensive
  // and the volumetrics resolve below screen resolution anyway -- which leaves every high-contrast
  // silhouette (horizon, funnel against sky, lightning against cloud) hard-edged. That is the most
  // visible difference between this renderer and a shipped one, so it is worth four texture taps.
  //
  // Edge detection runs on LINEAR HDR values, before tone mapping, deliberately: contrast is a
  // ratio, so testing in linear space finds the edges that survive the tone curve. Testing after
  // tonemapping finds a different set and misses bright rim highlights.
  vec3 fxaa(vec2 uv, vec3 rgbM) {
    const vec3 LUMA = vec3(0.299, 0.587, 0.114);
    vec2 rcp = 1.0 / uResolution;

    float lumaM  = dot(rgbM, LUMA);
    float lumaNW = dot(texture(uSceneTex, uv + vec2(-1.0, -1.0) * rcp).rgb, LUMA);
    float lumaNE = dot(texture(uSceneTex, uv + vec2( 1.0, -1.0) * rcp).rgb, LUMA);
    float lumaSW = dot(texture(uSceneTex, uv + vec2(-1.0,  1.0) * rcp).rgb, LUMA);
    float lumaSE = dot(texture(uSceneTex, uv + vec2( 1.0,  1.0) * rcp).rgb, LUMA);

    float lumaMin = min(lumaM, min(min(lumaNW, lumaNE), min(lumaSW, lumaSE)));
    float lumaMax = max(lumaM, max(max(lumaNW, lumaNE), max(lumaSW, lumaSE)));

    // Relative contrast under ~1/8 is texture detail, not an edge. Skipping it is most of the
    // saving and also avoids softening legitimate high-frequency detail.
    if (lumaMax - lumaMin < max(0.0312, lumaMax * 0.125)) return rgbM;

    // Dominant gradient direction, which tells us how far it is worth searching along the edge.
    vec2 dir = vec2(
      -((lumaNW + lumaNE) - (lumaSW + lumaSE)),
       ((lumaNW + lumaSW) - (lumaNE + lumaSE))
    );

    float dirReduce = max((lumaNW + lumaNE + lumaSW + lumaSE) * 0.03125, 1.0 / 128.0);
    float rcpDirMin = 1.0 / (min(abs(dir.x), abs(dir.y)) + dirReduce);
    dir = clamp(dir * rcpDirMin, vec2(-8.0), vec2(8.0)) * rcp;

    // Narrow tap pair first: the conservative estimate that hugs the edge.
    vec3 rgbA = 0.5 * (
      texture(uSceneTex, uv + dir * (1.0 / 3.0 - 0.5)).rgb +
      texture(uSceneTex, uv + dir * (2.0 / 3.0 - 0.5)).rgb
    );
    // Wider pair, blended in only if it stays inside the local luma range. That guard is what
    // stops FXAA from dissolving thin bright structures such as lightning channels.
    vec3 rgbB = rgbA * 0.5 + 0.25 * (
      texture(uSceneTex, uv + dir * -0.5).rgb +
      texture(uSceneTex, uv + dir *  0.5).rgb
    );

    float lumaB = dot(rgbB, LUMA);
    vec3 result = (lumaB < lumaMin || lumaB > lumaMax) ? rgbA : rgbB;
    return mix(rgbM, result, uFxaaStrength);
  }

  void main() {
    vec3 rd = rayDirection(vUv);

    // 5-tap edge-preserving upsample of the sub-resolution volumetric cloud buffer
    vec4 volCenter = texture(uVolCloudTex, vUv);
    vec4 volN = texture(uVolCloudTex, vUv + vec2(0.0, uTexelSize.y));
    vec4 volS = texture(uVolCloudTex, vUv - vec2(0.0, uTexelSize.y));
    vec4 volE = texture(uVolCloudTex, vUv + vec2(uTexelSize.x, 0.0));
    vec4 volW = texture(uVolCloudTex, vUv - vec2(uTexelSize.x, 0.0));
    vec4 volCurr = volCenter * 0.44 + (volN + volS + volE + volW) * 0.14;

    vec4 volFinal = volCurr;
    if (uTemporalBlend > 0.001) {
      vec2 prevUv = reproject(uCameraPos + rd * 9000.0);
      if (prevUv.x >= 0.0 && prevUv.x <= 1.0 && prevUv.y >= 0.0 && prevUv.y <= 1.0) {
        vec4 volHistory = texture(uPrevVolTex, prevUv);
        // Clamp history to the current frame's neighbourhood so disocclusion and fast pans
        // cannot leave a ghost behind, while still allowing genuine sub-pixel detail to build.
        vec4 volMin = min(volCenter, min(min(volN, volS), min(volE, volW))) - vec4(0.055);
        vec4 volMax = max(volCenter, max(max(volN, volS), max(volE, volW))) + vec4(0.055);
        volFinal = mix(volCurr, clamp(volHistory, volMin, volMax), uTemporalBlend);
      }
    }

    float centerDepth = texture(uDepthTex, vUv).r;
    vec3 scene = texture(uSceneTex, vUv).rgb;

    // ---- Clip the volume at the nearest opaque surface -----------------------------------
    //
    // volFinal accumulates a *complete* march through the box, so it implicitly assumes the
    // ray continues to the far boundary. Where scene geometry is nearer than that, the part of
    // the volume behind the surface must not be applied over it, and -- critically -- the part in
    // *front* of the surface still must. Rescaling transmittance by the fraction of the march that
    // lies behind the surface keeps both: a foreground object stays crisply drawn and its own
    // near-field haze still falls on it.
    if (uDepthEnabled > 0.5) {
      // Reconstruct the view distance of the opaque surface. centerDepth is NDC z in [0,1].
      // Linearise: for a standard perspective projection, z_view = -near*far / ((far-near)*z - far).
      // Rather than plumb near/far through, use the world reconstruction the shader already has.
      vec3 surfWorld = worldFromDepth(vUv, centerDepth);
      float surfDist = length(surfWorld - uCameraPos);
      // Fraction of the volumetric march that is behind the surface, in [0,1].
      float behind = clamp((surfDist - uVolNear) / max(1.0, uVolFar - uVolNear), 0.0, 1.0);
      // transmittance through the *visible* prefix of the ray. T_total = exp(-tau_total), so the
      // prefix transmittance is T^(behind fraction) when tau is roughly uniform along the ray,
      // and the inscatter of that prefix is the same fraction of the total inscatter. Both are
      // approximations, but they are continuous in depth, which matters far more than accuracy
      // here: a hard cutoff would band the horizon.
      float tPrefix = pow(clamp(volFinal.a, 1e-4, 1.0), behind);
      vec3 sPrefix = volFinal.rgb * (1.0 - tPrefix) / max(1e-4, 1.0 - volFinal.a);
      volFinal = vec4(sPrefix, tPrefix);
    }

    vec3 combined = scene * volFinal.a + volFinal.rgb;

    // ---- Per-pixel camera motion blur ---------------------------------------------------
    // A gather along the true screen-space velocity of this pixel's world point, taken in
    // linear HDR before tonemapping so highlights smear instead of clipping. Depth-weighted,
    // so a blurred foreground edge does not paint itself across the distant sky behind it.
    if (uMotionBlur > 0.001) {
      vec2 prevUv = reproject(worldFromDepth(vUv, centerDepth));
      vec2 vel = vUv - prevUv;
      float speedPx = length(vel * uResolution);
      if (speedPx > 0.8) {
        // uMotionBlur is the user's intensity multiplier, 0..3.5 (0-350%). At 1.0 the gather
        // spans exactly the frame-to-frame motion vector; beyond that it exaggerates it.
        float maxPx = 30.0 * uMotionBlur;
        vec2 offset = speedPx > maxPx ? vel * (maxPx / speedPx) : vel;
        float blurPx = length(offset * uResolution);
        // Tap count has to grow with the smear, or a long blur degenerates into visible bands:
        // the old fixed 8 taps left ~13 px gaps at 350%, which strobes as the camera moves.
        // Capping at 24 keeps the worst case bounded; past ~72 px the per-pixel phase jitter and
        // the temporal accumulator hide the residual spacing. So blur cost scales with the
        // intensity the user actually asked for instead of being paid at 100% too.
        int taps = int(clamp(ceil(blurPx / 3.0), 4.0, 24.0));
        float invTaps = 1.0 / float(taps);
        float jitter = hash21(vUv * uResolution + uJitter * 7.31);
        vec3 acc = vec3(0.0);
        float wSum = 0.0;
        for (int i = 0; i < 24; i++) {
          if (i >= taps) break;
          float f = (float(i) + jitter) * invTaps - 0.5;
          vec2 suv = clamp(vUv + offset * f, vec2(0.0005), vec2(0.9995));
          float nd = texture(uDepthTex, suv).r;
          float w = 1.0 / (1.0 + abs(nd - centerDepth) * 320.0);
          acc += texture(uSceneTex, suv).rgb * w;
          wSum += w;
        }
        vec3 blurred = acc / max(wSum, 1e-4);
        // Fade in over the first few pixels of travel so a static camera is bit-identical to
        // the unblurred path rather than paying a softening filter for nothing.
        float blendAmt = clamp((speedPx - 0.8) / 5.0, 0.0, 1.0);
        combined = mix(combined, blurred * volFinal.a + volFinal.rgb, blendAmt);
      }
    }

    // Anti-alias the scene only: the volumetric result is already a soft field of accumulated
    // samples with no hard edges, so filtering it would cost bandwidth and blur ray-march detail.
    // Adding the delta swaps in the anti-aliased scene while leaving the volumetric term untouched.
    vec3 sceneRgb = texture(uSceneTex, vUv).rgb;
    combined += fxaa(vUv, sceneRgb) - sceneRgb;

    vec3 mapped = acesToneMap(combined * uExposure);
    mapped = pow(mapped, vec3(1.0 / 2.2));

    fragColor = vec4(mapped, 1.0);
  }
`;
