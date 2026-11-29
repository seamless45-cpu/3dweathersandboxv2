# Seeing the renderer: headless Chromium with working WebGL

Shader scope checks prove a program compiles. They cannot tell you that a tornado looks like a grey
smear, that a horizon bands, or that a cloud has no visible core. Visual work needs pictures, and
this environment has no GPU, no display and no general internet access. `scripts/headless/` builds a
browser that can nonetheless run the real render path.

## What is installed and why it is not just `npx playwright install`

Only the npm registry and PyPI are reachable. Playwright and Puppeteer both fetch their browser from
`cdn.playwright.dev` / `storage.googleapis.com`, which are blocked, and there is no `apt` access. So:

1. **Browser binary.** `@sparticuz/chromium` ships an AWS-Lambda build of Chromium *inside* its npm
   tarball (Brotli-compressed, self-extracting).
2. **Missing system libraries.** That build links `libnss3` / `libnspr4` / `libnssutil3`, which are
   not installed. NSS is only used for TLS certificate verification, and a local page never touches
   it — so the binary is linked against generated stub libraries that export every symbol it
   imports, at the exact version nodes it asks for. `setup.sh` regenerates those from the binary's
   own undefined-symbol table, so it survives a Chromium version bump.
3. **Graphics.** No GPU, so rendering goes through ANGLE's SwiftShader software rasteriser. It runs
   this scene at 15-40 fps, which is enough to screenshot but too slow to *wait* for a mature storm.

Verified working: `WebGL 2.0 (OpenGL ES 3.0)`, `ANGLE (Google, Vulkan 1.3.0 (SwiftShader))`,
max texture 8192, `EXT_color_buffer_float` available.

## Usage

```bash
bash scripts/headless/setup.sh                  # once
# launch the browser (leave running):
LD_LIBRARY_PATH=/tmp/stublibs /tmp/chromium --headless=new --no-sandbox \
  --use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader \
  --disable-dev-shm-usage --remote-debugging-port=9222 --user-data-dir=/tmp/cprofile about:blank
npm run dev                                     # in another shell

node scripts/headless/capture.mjs --shots 3 --interval 8                    # inside the storm
node scripts/headless/capture.mjs --advance 2400 --cam "8277,1.7,627,0,0.3"  # at a 40-min storm
```

`--advance` steps the simulation directly through `globalThis.__meteolab.advance()`, which is a
deliberately tiny debug hook in `App.tsx`. It exists because software rendering cannot reach
`T+40:00` by waiting: at ~20 fps and 12x speed that is several wall-clock minutes per screenshot.

`--advance` passes a 600x speed multiplier rather than many small steps. `coordinator.step` clamps
`realDt` to 50 ms and *then* multiplies by speed, so a single call advances 30 s of model time and
an hour of storm costs ~120 steps instead of ~130 000.

## Traps hit while building this

- **Stale Vite dep cache** after `npm i --no-save` (or any lockfile change) serves
  `504 Outdated Optimize Dep` and the app never mounts. Fix: `rm -rf node_modules/.vite`, restart the
  dev server, and warm it with a couple of `curl`s before capturing.
- **Chromium's own HTTP cache** keeps those stale dep URLs across runs even after Vite recovers.
  `capture.mjs` disables the cache for the session.
- **`--screenshot` hangs** on this build; drive it over CDP instead.
- **`--use-gl=swiftshader` is rejected** (`gl=none,angle=none not found`). The working incantation is
  `--use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader`.
- **A single long `Runtime.evaluate`** can outlive the CDP reply timeout. `advance()` is chunked.
