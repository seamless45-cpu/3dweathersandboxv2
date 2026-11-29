/**
 * Minimal Chrome DevTools Protocol driver over raw WebSocket.
 * No dependencies: Node 22 has a built-in WebSocket client.
 */
import { writeFileSync } from 'node:fs';

export async function connect(port = 9222) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const page = list.find((t) => t.type === 'page');
  if (!page) throw new Error('no page target');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  const events = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      const { res, rej } = pending.get(m.id);
      pending.delete(m.id);
      m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
    } else if (m.method) events.push(m);
  };
  const send = (method, params = {}) =>
    new Promise((res, rej) => {
      const mid = ++id;
      pending.set(mid, { res, rej });
      ws.send(JSON.stringify({ id: mid, method, params }));
      const limit = method === 'Runtime.evaluate' ? 600000 : 60000;
      setTimeout(() => { if (pending.has(mid)) { pending.delete(mid); rej(new Error(`timeout ${method}`)); } }, limit);
    });
  return { send, events, close: () => ws.close(), page };
}

export async function evalJs(c, expression, awaitPromise = false) {
  const r = await c.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 800));
  return r.result.value;
}

export async function screenshot(c, path, format = 'png', quality) {
  const r = await c.send('Page.captureScreenshot', { format, ...(quality ? { quality } : {}), captureBeyondViewport: false });
  writeFileSync(path, Buffer.from(r.data, 'base64'));
  return path;
}

export async function goto(c, url, waitMs = 3000) {
  await c.send('Page.enable');
  await c.send('Runtime.enable');
  await c.send('Page.navigate', { url });
  await new Promise((r) => setTimeout(r, waitMs));
}
