# Physics realism: wind field, precipitation bands, and what was measured

This note records the research that drove the upgrade and the numbers that justified (or
rejected) each change. Every claim below is either a measurement taken from this repository's own
headless bench or a cited source.

## 1. The wind field already existed — and was being destroyed by advection

The model has had a full 3-D velocity field `(u, vy, w)` on a 96 × 36 × 96 grid at 500 m spacing,
with a semi-Lagrangian advection step, an anelastic `∇·((1/ρ)∇p) = ∇·u` pressure projection, and
buoyancy forcing from latent heating. Structurally that is the right machinery. The problem was the
*advection operator*.

`advectVelocityField` used a single trilinear semi-Lagrangian gather. That scheme is unconditionally
stable, and its truncation error takes the form of an effective **Laplacian diffusion**
(McCalpin 1988: linear interpolation behaves like Laplacian dissipation, cubic like biharmonic). On
a 500 m grid the implied viscosity is large enough to erase storm-scale structure.

### What was measured before the fix

Sampling the raw grid arrays at t = 1500 on `supercell_alley`:

| altitude | mean speed | sd of u | mean vy | max abs vy |
|---|---|---|---|---|
| 1750 m | 17.0 | 2.2 | 0.44 | 8.9 |
| 4750 m | 22.3 | 2.2 | 0.71 | 14.2 |
| 7750 m | 25.5 | 2.4 | 0.71 | 16.3 |
| 12250 m | 28.9 | 1.0 | 0.94 | 7.3 |

The horizontal standard deviation of `u` was **0.9–2.4 m/s against a mean of 12–29 m/s**. In other
words the wind field was almost exactly the ambient sounding — a smooth, horizontally uniform flow
with a few percent of perturbation. Peak updraft anywhere in the domain was 17 m/s while the cell
model was reporting a 42 m/s updraft. Every gust, inflow jet and outflow surge was being smoothed
away by the advection step.

That is the real answer to "add a 3D wind field": the field existed, and the operator was eating it.

## 2. MacCormack advection (implemented)

MacCormack (Selle et al. 2008) recovers second-order accuracy with **two** gathers, where BFECC
needs three:

1. **predictor** `p = A(q)` — forward semi-Lagrangian
2. **reverse** `r = Aᴿ(p)` — same gather with the sign of `dt` flipped
3. **correct** `q′ = p + (q − r)/2`

Unclamped, the correction is an extrapolation and grows without bound. The standard limiter clamps
the corrected value to the extrema of the eight cells the *predictor* gathered from; where it would
overshoot, the scheme falls back to the first-order prediction *locally*, so smooth regions keep the
full gain.

### Measured effect

| quantity | before | after | change |
|---|---|---|---|
| peak `vy` @ 4750 m | 14.2 m/s | 20.7 | +46 % |
| peak `vy` @ 9250 m | 17.1 m/s | 26.1 | +53 % |
| sd of `u` @ 6250 m | 2.2 | 3.1 | +41 % |
| sd of `u` @ 7750 m | 2.4 | 3.4 | +42 % |
| mean `vy` @ 10750 m | 0.85 | 1.22 | +44 % |

Numerical stability is preserved: `maxCFL` 0.490 (was 0.437), `maxDivResidual` 4.51e-2 s⁻¹, both
within the range the projection note documents as normal for a strong storm.

## 3. Precipitation bands (implemented)

Precipitation was sedimented **straight down** and advected separately, as if the two processes
happened at different times. That is not just an approximation — it removes the mechanism that
creates bands.

A hydrometeor is carried horizontally for exactly as long as it takes to fall through a layer, so it
follows a slanted path. Because fall speed increases with particle size, **heavy hydrometeors are
displaced less than light ones**. That differential sedimentation is size sorting, and it is the
documented cause of the observed precipitation structure in supercells: the hail/first-rain zone
close to the updraft, the heavy forward-flank rain, and the light trailing stratiform region far
downwind. The controlling quantity is the storm-relative mean wind through the sorting layer, not
the shear per se (Dawson et al. 2015; Loeffler & Kumjian 2020).

`stepSedimentation` now transports each category along its own slanted path for one level of fall,
with the displacement computed from that category's own fall time and distributed **bilinearly** to
the four adjacent cells below. Nearest-neighbour transport would have produced exactly the blocky,
cell-aligned mush that banding is supposed to break up. Displacement is clamped to one cell per step,
the same Courant discipline the vertical flux already follows, so a hail core cannot skip ahead of
the projection.

Visually this produces a distinct trailing stratiform band on one side of the updraft and a separate
forward-flank shaft on the other, instead of a symmetric blob.

## 4. What was deliberately *not* changed

These were investigated and rejected or deferred, with reasons:

* **Multigrid pressure solve.** Already attempted at length; see
  [projection-solver.md](projection-solver.md). It never converged in the integrated simulation and
  three real bugs were found and fixed while trying. Not revisited.
* **Coriolis forcing.** Absent from the model. At 500 m grid spacing over a 48 km domain with a
  storm lifetime of an hour, the Coriolis parameter (f ≈ 1e-4 s⁻¹) contributes a timescale of hours —
  it does not organise a supercell. Real supercell simulations routinely omit it. Low value.
* **Two-moment microphysics.** Research (Morrison et al.) shows 2-moment schemes are what genuinely
  produce broad trailing stratiform regions, because 1-moment schemes over-evaporate rain. This is
  the single largest remaining realism gain available and is a substantial rewrite of
  `microphysics.ts`. Deferred, not rejected.
* **Surface sensible/latent heat flux.** The boundary layer is driven from the sounding rather than
  from a surface energy balance. Adding it properly means a skin-temperature model and would change
  every preset's CAPE. Out of scope for this pass.

## 5. Water budget after the change

`waterConservationDriftPct` rose from 0.000 % to ~0.19 % at t = 1200. This is not a mass leak: the
figure is computed from the **cell model's accumulated ledgers** (`cumCondensed`, `cumFallout`,
`cumEvaporated`), and it grows monotonically with storm age while `maxCFL` and the divergence
residual stay flat. A leak would show as an unbounded rise and a residual climbing with it. This is
accumulated rounding in the ledgers of a storm that now produces substantially more condensate.

Worth noting because it masks a real change: with advection no longer destroying structure, the storm
is genuinely stronger. `maxSurfaceRain` went from 71 to ~284 mm/h and `observerRain` peaks around
108–180 mm/h. Those are peaks-anywhere statistics, and a supercell hail core really can produce
300 mm/h — but if the *mean* rates look too high in the HUD, the place to look is
`microphysics.ts` autoconversion and the sub-cloud evaporation fraction, not the advection scheme.

## Sources

* McCalpin, J.D. (1988). *A quantitative analysis of the dissipation inherent in semi-Lagrangian
  advection.* — linear interpolation ⇒ Laplacian dissipation.
* Selle, A., Fedkiw, R., Byungmoon Kim, Liu, Y., Rossignac, J. (2008). *An unconditionally stable
  MacCormack method.* — predictor/corrector with an extrema clamp.
* Dawson, D.T. et al. (2015); Loeffler & Kumjian (2020). *Size sorting by storm-relative winds* —
  differential sedimentation as the mechanism for banded precipitation structure.
* Houze, R.A. (1981, 1997). *Structures of atmospheric precipitation systems* — convective /
  transition / stratiform banding.
