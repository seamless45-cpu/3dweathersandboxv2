# The pressure projection: what was tried, and why it stays as it is

This note exists so the next person does not spend a day re-deriving it. The projection is the
single largest cost in the simulation (53 % of physics time) and the largest source of reported
"physics is stuttering" complaints, so it attracts optimisation attempts. Several plausible ones do
not work. The measurements that rule them out are below.

## What the solver is

`projectAnelasticVelocity` in `src/sim/fluidGrid.ts` solves

    ∇·( (1/ρ) ∇p ) = ∇·u

on a 96 × 36 × 96 grid at 500 m spacing, over a rectangular box that covers the active storm. It
uses red-black Gauss-Seidel with over-relaxation, warm-started from the previous step's potential,
with the sweep budget chosen from the region's own pre-projection divergence (6 / 12 / 18 sweeps).

## Why the residual is larger than it used to be

The reported `maxDivResidual` is 3.10e-2 s⁻¹ on `supercell_alley`, against 1.48e-2 s⁻¹ in the
earlier baseline. That is **not** a solver regression. The same solver code on weaker presets gives:

| preset | updraft | residual |
|---|---|---|
| `fair_weather_cu` | 5.2 m/s | 1.84e-4 s⁻¹ |
| `pulse_summer` | 28.6 m/s | 1.14e-2 s⁻¹ |
| `supercell_alley` | 42.5 m/s | 3.10e-2 s⁻¹ |

The residual scales monotonically with storm strength. The strong-storm case became strong because
of the `dampR`/`dampG` fix (sedimentation now carries precipitation instead of an advection loss
term), which took surface rain from 9.5 to 71.2 mm/h. A 7.5× stronger storm generates more
divergence per step, and a fixed sweep budget leaves a larger absolute residual. The correct
comparison is residual *per unit of forcing*, and on that the solver is unchanged.

The water-conservation drift is 0.000 % in every case, which is the check that actually matters: the
projection is not leaking mass.

## Attempt 1: multigrid V-cycle (abandoned)

Written as `multigridPoisson.ts`, a full geometric V-cycle with full-weighting restriction,
trilinear prolongation and red-black smoothing. It never converged in the integrated simulation and
was reverted.

Three separate bugs were found and fixed while trying, each of which is a real trap:

1. **Red-black with over-relaxation.** Both colours of a red-black sweep have only opposite-colour
   neighbours, so a *single-colour* half-sweep is a Jacobi step. On this stencil the checkerboard
   mode has Jacobi eigenvalue −1, so `x ← (1−ω)x + ωJ(x)` amplifies it to `1 − 2ω`. At the
   inherited `ω = 1.6` that factor is −2.2 and the smoother diverges. Fix: run both colours per
   iteration at `ω = 1`. Over-relaxation belongs to *lexicographic* SOR, not red-black.
2. **Neumann treated as Dirichlet.** Interior-only loops hold the faces at their initial value,
   which is a Dirichlet solve — a different problem with a different answer. Every neighbour lookup
   must reflect at the face (`i−1 → 0` on the low edge, `i+1 → n−1` on the high edge).
3. **Inter-level operator scaling.** With a unit stencil at every level, the coarse operator spans
   twice the physical distance, so `S_c(Rf) ≈ 4·R(S_f f)`. The restricted right-hand side must be
   multiplied by 4. Getting this backwards does not blow up — it just makes the cycle converge at
   about the rate of plain smoothing, which reads as "multigrid does not help" rather than as a
   units bug.

After all three fixes the isolated solver still under-solved by ~3 orders of magnitude on a
call-site-shaped problem (returned `max|p| = 2.6` where the divergence implied ~5×10³) and the
integrated simulation blew to `maxCFL = 4.3e32`. The likely remaining cause is the mixed
Dirichlet/Neumann treatment where the solved box's faces sit against the `relaxFlowOutside` rim,
which is a genuinely harder problem than the idealised tests. It was abandoned rather than shipped
broken. If revisited, start by testing the coarse-grid correction in isolation against a *measured*
`R(L_f f)` vs `L_c(R f)`, as `scripts/probeMG7.ts` did — that is what localised bug 3.

## Attempt 2: higher over-relaxation (rejected by measurement)

Optimal SOR for a 7-point Laplacian at N = 96 is ω ≈ 1.937, so raising ω from 1.75 looks free.
Measured on `supercell_alley` @ 90 sim-min:

| ω | sweeps | residual | max CFL | p99 |
|---|---|---|---|---|
| 1.75 | 18 | 3.10e-2 | 0.437 | 73.2 ms |
| 1.90 | 18 | 3.22e-2 | 0.437 | 75.3 ms |
| 1.90 | 12 | 3.88e+0 | **16.5** | 75.3 ms |
| 1.94 | 18 | 5.19e+0 | **28.7** | 85.0 ms |

`ω = 1.75` is not conservative — it is at the stability limit of this coupled system, and pushing it
destroys the simulation. The textbook optimum assumes an isolated linear solve; this solver sits
inside a nonlinear advection loop where an over-corrected potential feeds back into the next step's
velocity. Do not raise ω, and do not reduce the sweep budget at high divergence: both row 3 and row 4
show the flow going unstable.

## What the cost actually is

Instrumenting the dynamics step on `supercell_alley`:

| pass | share |
|---|---|
| projection | 53.4 % |
| velocity advection | 40.2 % |
| flow diagnostics | 3.1 % |
| relax outside flow box | 1.8 % |
| buoyancy | 1.5 % |

The p99 spike is not one slow pass — it is region *size*. When the active box grows to cover most of
the grid, the projection does 18 sweeps over ~300k cells. The honest fix, if one is wanted, is a
cheaper solver (multigrid, done properly) or a smaller solved region — not a different sweep count.
