/**
 * In-page canvas capture.
 *
 * Under SwiftShader, CDP's `Page.captureScreenshot` intermittently times out (the GPU command
 * buffer stops responding to a readback while the compositor is mid-present), which costs a whole
 * simulation run each time. Reading the canvas from inside the page avoids that path entirely.
 *
 * The renderer is created without `preserveDrawingBuffer`, so the drawing buffer is discarded at
 * the end of each frame and `toDataURL` would return a blank image from a later task. The fix is
 * to draw and read back in the *same* task: render synchronously, then immediately sample the
 * canvas.
 *
 * Usage from a patch script:
 *
 *   return await globalThis.__capture('name');
 *
 * which writes `<outdir>/<name>.png` through the CDP binding... except that needs a binding, so
 * instead this returns a base64 data URL and the caller decides what to do with it. For our
 * purposes the simplest transport is `Page.navigate`-free: return the data URL string and write it
 * on the Node side.
 */

/** Serialises `renderer.render` + `toDataURL` into one synchronous page-side expression. */
export function captureExpression() {
  return `(() => {
    const L = globalThis.__meteolab;
    const engine = L.debug3d();
    // Re-render immediately before reading: the buffer is not preserved between tasks.
    if (engine.renderNow) engine.renderNow();
    const cv = document.querySelector('canvas');
    return cv.toDataURL('image/png');
  })()`;
}
