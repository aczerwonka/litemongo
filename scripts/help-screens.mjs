#!/usr/bin/env node
/**
 * Regenerates the screenshots of the in-app help (client/public/help/<id>.jpg,
 * ids from client/src/lib/help.ts) and the short screen recordings of entries
 * marked `video: true` (client/public/help/<id>.webm).
 *
 * Recordings: the page is captured with the DevTools screencast while a fake
 * cursor (arrow + click ripple) shows where the scenario clicks; the frames are
 * then replayed on a canvas in a second tab and encoded by the browser itself
 * (MediaRecorder, WebM / VP9) — no ffmpeg needed.
 *
 * Needs: the dev server (npm run dev → http://localhost:5173) with the seeded
 * local MongoDB (docker compose up), and Google Chrome / Chromium. Drives a
 * headless Chrome over the DevTools protocol with Node's built-in WebSocket,
 * so there is nothing to install. Starts from a fresh browser profile: the dev
 * build's default "Local Docker Dev" connection, no saved links or views.
 *
 *   npm run help:screens                 # all screenshots
 *   npm run help:screens -- links tree   # only ids containing "links" or "tree"
 *
 * Env: HELP_APP_URL (default http://localhost:5173/), CHROME_PATH.
 *   --no-video skips the recordings (screenshots only).
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'client/public/help');
const APP = process.env.HELP_APP_URL ?? 'http://localhost:5173/';
const ONLY = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const RECORD = !process.argv.includes('--no-video');
const WIDTH = 1440;
const HEIGHT = 900;

const CHROME =
  process.env.CHROME_PATH ??
  [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].find((p) => existsSync(p));
if (!CHROME) {
  console.error('Chrome not found: set CHROME_PATH');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- browser

const port = 9300 + Math.floor(Math.random() * 600);
const profile = mkdtempSync(join(tmpdir(), 'litemongo-help-'));
const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    `--window-size=${WIDTH},${HEIGHT}`,
    '--hide-scrollbars',
    // The encoder tab runs timers while the app tab is in front.
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--autoplay-policy=no-user-gesture-required',
    '--no-first-run',
    '--no-default-browser-check',
    'about:blank',
  ],
  { stdio: 'ignore' },
);
const cleanup = () => {
  chrome.kill();
  try {
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // Chrome may still be writing its profile on exit; the OS temp dir cleans it up later.
  }
};
process.on('exit', cleanup);

async function pageSocket() {
  for (let i = 0; i < 50; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((t) => t.type === 'page');
      if (page) return page.webSocketDebuggerUrl;
    } catch {
      /* not up yet */
    }
    await sleep(200);
  }
  throw new Error('Chrome did not start');
}

const ws = new WebSocket(await pageSocket());
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = reject;
});
let nextId = 0;
const pending = new Map();
/** Screencast frames of the clip being recorded (null when not recording). */
let frames = null;
ws.onmessage = (e) => {
  const msg = JSON.parse(e.data);
  if (msg.method === 'Page.screencastFrame') {
    const { data, metadata, sessionId } = msg.params;
    if (frames) frames.push({ data, t: metadata.timestamp, deviceWidth: metadata.deviceWidth });
    send('Page.screencastFrameAck', { sessionId }).catch(() => {});
    return;
  }
  const p = pending.get(msg.id);
  if (!p) return;
  pending.delete(msg.id);
  if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
  else p.resolve(msg.result);
};
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject, method });
    ws.send(JSON.stringify({ id, method, params }));
  });

// ---------------------------------------------------------------- page helpers

/** Run `fn` (a function's source) in the page with `args`; returns its JSON value. */
async function inPage(fn, ...args) {
  const res = await send('Runtime.evaluate', {
    expression: `(${fn})(...${JSON.stringify(args)})`,
    awaitPromise: true,
    returnByValue: true,
  });
  if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
  return res.result.value;
}

/** Centre of the first visible element matching `selector` whose text includes `text` (last match with `last`). */
const findPoint = (selector, text, last) =>
  inPage(
    (selector, text, last) => {
      const visible = (el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
      };
      const all = [...document.querySelectorAll(selector)].filter(
        (el) => visible(el) && (!text || (el.textContent ?? '').replace(/\s+/g, ' ').includes(text) || el.getAttribute('aria-label')?.includes(text)),
      );
      const el = last ? all[all.length - 1] : all[0];
      if (!el) return null;
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    },
    selector,
    text ?? null,
    !!last,
  );

async function mouse(type, x, y, buttons = 0) {
  await send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', buttons, clickCount: 1 });
}

/** Fake cursor shown in recordings: an arrow that glides to the target, and a ripple on click. */
const CURSOR_JS = `(() => {
  if (window.__helpCursor) return;
  const c = document.createElement('div');
  c.style.cssText = 'position:fixed;left:0;top:0;z-index:2147483647;pointer-events:none;display:none;transition:transform .5s cubic-bezier(.4,0,.2,1);filter:drop-shadow(0 1px 2px rgba(0,0,0,.5))';
  c.innerHTML = '<svg width="24" height="24" viewBox="0 0 24 24"><path d="M2 1l7.5 20 2.6-8.2L20.5 10z" fill="#111827" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>';
  document.documentElement.appendChild(c);
  window.__helpCursor = {
    move(x, y) { c.style.display = 'block'; c.style.transform = 'translate(' + (x - 2) + 'px,' + (y - 1) + 'px)'; },
    click(x, y) {
      const r = document.createElement('div');
      r.style.cssText = 'position:fixed;z-index:2147483646;pointer-events:none;left:' + (x - 14) + 'px;top:' + (y - 14) + 'px;width:28px;height:28px;border-radius:50%;border:2px solid #10b981;background:rgba(16,185,129,.3);transition:transform .45s ease-out,opacity .45s ease-out';
      document.documentElement.appendChild(r);
      requestAnimationFrame(() => requestAnimationFrame(() => { r.style.transform = 'scale(1.9)'; r.style.opacity = '0'; }));
      setTimeout(() => r.remove(), 500);
    },
    hide() { c.style.display = 'none'; },
  };
})()`;
let recording = false;
const cursor = (method, x = 0, y = 0) => send('Runtime.evaluate', { expression: `${CURSOR_JS}; window.__helpCursor.${method}(${x}, ${y})` });

/** Real mouse click on an element (so mousedown handlers run too); in recordings the cursor glides there first. */
async function click(selector, text, { last = false, wait = 400, optional = false } = {}) {
  const p = await findPoint(selector, text, last);
  if (!p) {
    if (optional) return false;
    throw new Error(`Not found: ${selector}${text ? ` "${text}"` : ''}`);
  }
  if (recording) {
    await cursor('move', p.x, p.y);
    await sleep(600);
    await cursor('click', p.x, p.y);
  }
  await mouse('mouseMoved', p.x, p.y);
  await mouse('mousePressed', p.x, p.y, 1);
  await mouse('mouseReleased', p.x, p.y);
  await sleep(wait);
  return true;
}
const button = (text, opts) => click('button, [role=menuitem]', text, opts);

async function key(keyName, { modifiers = 0, wait = 300 } = {}) {
  const codes = { Escape: 27, Enter: 13, ArrowDown: 40, ArrowUp: 38, ArrowRight: 39, ArrowLeft: 37, Tab: 9 };
  const base = { key: keyName, code: keyName, windowsVirtualKeyCode: codes[keyName] ?? 0, modifiers };
  await send('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  await sleep(wait);
}

/** Smoothly scroll the tree so that row `id` is in view, then wait. */
async function scrollToRow(id, wait = 1200, block = 'center') {
  await inPage(
    (id, block) => document.querySelector(`[data-tree-row="${CSS.escape(id)}"]`)?.scrollIntoView({ block, behavior: 'smooth' }),
    id,
    block,
  );
  await sleep(wait);
}

/** Type text into the focused field (letter by letter while recording, so it is visible). */
async function typeText(text) {
  if (!recording) {
    await send('Input.insertText', { text });
    return;
  }
  for (const ch of text) {
    await send('Input.insertText', { text: ch });
    await sleep(55);
  }
}

/** Close whatever popup / dialog is open. */
async function escape() {
  await key('Escape');
  await key('Escape');
}

/** Set the text of the Monaco model whose path ends with `suffix`. */
const setEditor = (suffix, text) =>
  inPage(
    (suffix, text) => {
      const model = window.monaco?.editor.getModels().find((m) => m.uri.path.endsWith(suffix));
      if (!model) return false;
      model.setValue(text);
      return true;
    },
    suffix,
    text,
  );

/** Union of the bounding boxes of every visible element matching the selectors (in order of preference). */
const rectOf = (selectors, { lastOnly = false } = {}) =>
  inPage(
    (selectors, lastOnly) => {
      const rects = [];
      for (const sel of selectors) {
        let els = [...document.querySelectorAll(sel)].filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        if (lastOnly) els = els.slice(-1);
        for (const el of els) rects.push(el.getBoundingClientRect());
      }
      if (!rects.length) return null;
      const x = Math.min(...rects.map((r) => r.left));
      const y = Math.min(...rects.map((r) => r.top));
      return { x, y, right: Math.max(...rects.map((r) => r.right)), bottom: Math.max(...rects.map((r) => r.bottom)) };
    },
    selectors,
    lastOnly,
  );

const wanted = (id) => ONLY.length === 0 || ONLY.some((w) => id.includes(w));
const done = [];
const failed = [];

/** Screenshot of a region: selectors (union) or a fixed box, with padding, capped at maxHeight. */
async function shot(id, target, { pad = 10, maxHeight = 760, lastOnly = false } = {}) {
  if (!wanted(id)) return;
  const r = Array.isArray(target) ? await rectOf(target, { lastOnly }) : target;
  if (!r) {
    failed.push(`${id}: nothing to capture`);
    return;
  }
  const x = Math.max(0, r.x - pad);
  const y = Math.max(0, r.y - pad);
  const width = Math.min(WIDTH, r.right + pad) - x;
  const height = Math.min(Math.min(HEIGHT, r.bottom + pad) - y, maxHeight);
  const { data } = await send('Page.captureScreenshot', { format: 'jpeg', quality: 82, clip: { x, y, width, height, scale: 1 } });
  writeFileSync(join(OUT, `${id}.jpg`), Buffer.from(data, 'base64'));
  done.push(id);
  console.log(`✓ ${id}`);
}

/** Run one step (every step runs: later ones build on earlier ones; `shot` skips unwanted ids). */
async function step(id, fn) {
  try {
    await fn();
  } catch (err) {
    failed.push(`${id}: ${err.message}`);
    console.log(`✗ ${id}: ${err.message}`);
    await escape().catch(() => {});
  }
}

// ---------------------------------------------------------------- recordings

const clips = [];

/**
 * Record `fn` as clip `id` (entries with video: true). The crop is the union of
 * `target` (selectors) before and after the scenario, so popups it opens fit.
 * Without recording (filtered out, --no-video) `fn` still runs: later steps build on it.
 */
async function record(id, target, fn, { pad = 10, maxHeight = 760, lastOnly = false } = {}) {
  if (!RECORD || !wanted(id)) return fn();
  const before = await rectOf(target, { lastOnly });
  frames = [];
  recording = true;
  await send('Page.startScreencast', { format: 'jpeg', quality: 85, everyNthFrame: 1 });
  try {
    await sleep(700);
    await fn();
    await cursor('hide');
    await sleep(1500);
  } finally {
    recording = false;
    await send('Page.stopScreencast');
  }
  const after = await rectOf(target, { lastOnly });
  const rs = [before, after].filter(Boolean);
  if (!rs.length || frames.length < 2) {
    failed.push(`${id}: nothing recorded`);
    frames = null;
    return;
  }
  const x = Math.max(0, Math.min(...rs.map((r) => r.x)) - pad);
  const y = Math.max(0, Math.min(...rs.map((r) => r.y)) - pad);
  const right = Math.min(WIDTH, Math.max(...rs.map((r) => r.right)) + pad);
  const bottom = Math.min(HEIGHT, Math.max(...rs.map((r) => r.bottom)) + pad, y + maxHeight);
  clips.push({ id, frames, crop: { x, y, width: right - x, height: bottom - y } });
  frames = null;
  console.log(`● ${id} (${clips.at(-1).frames.length} frames)`);
}

/** Encode the recorded clips to WebM in a second tab (canvas + MediaRecorder). */
async function encodeClips() {
  if (!clips.length) return;
  const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
  const enc = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    enc.onopen = resolve;
    enc.onerror = reject;
  });
  let n = 0;
  const waiting = new Map();
  enc.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    const p = waiting.get(msg.id);
    if (!p) return;
    waiting.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error.message));
    else if (msg.result?.exceptionDetails) p.reject(new Error(msg.result.exceptionDetails.exception?.description ?? 'encoder error'));
    else p.resolve(msg.result?.result?.value);
  };
  const run = (fn, ...args) =>
    new Promise((resolve, reject) => {
      const id = ++n;
      waiting.set(id, { resolve, reject });
      enc.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression: `(${fn})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true } }));
    });

  for (const clip of clips) {
    const { crop } = clip;
    // Output: crop at up to 1.5× CSS pixels, at most 1600 px wide (even sizes for the codec).
    const k = Math.min(1.5, 1600 / crop.width);
    const W = Math.round((crop.width * k) / 2) * 2;
    const H = Math.round((crop.height * k) / 2) * 2;
    await run(
      (W, H) => {
        const canvas = document.createElement('canvas');
        canvas.width = W;
        canvas.height = H;
        document.body.replaceChildren(canvas);
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, W, H);
        const mime = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m));
        const rec = new MediaRecorder(canvas.captureStream(30), { mimeType: mime, videoBitsPerSecond: 1_400_000 });
        const chunks = [];
        rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
        rec.start(500);
        window.__enc = { canvas, ctx, rec, chunks, mime, last: null };
      },
      W,
      H,
    );
    for (let i = 0; i < clip.frames.length; i++) {
      const f = clip.frames[i];
      const next = clip.frames[i + 1];
      // Real time between frames, long pauses (network, settling) shortened; the last frame holds.
      const hold = next ? Math.min(Math.max((next.t - f.t) * 1000, 16), 1200) : 1800;
      await run(
        async (data, crop, deviceWidth, hold) => {
          const { canvas, ctx } = window.__enc;
          const img = new Image();
          img.src = `data:image/jpeg;base64,${data}`;
          await img.decode();
          const s = img.naturalWidth / deviceWidth;
          const draw = () => ctx.drawImage(img, crop.x * s, crop.y * s, crop.width * s, crop.height * s, 0, 0, canvas.width, canvas.height);
          draw();
          // Keep the stream fed while holding a frame.
          const end = performance.now() + hold;
          while (performance.now() < end) {
            await new Promise((r) => setTimeout(r, Math.min(100, end - performance.now())));
            draw();
          }
        },
        f.data,
        crop,
        f.deviceWidth,
        hold,
      );
    }
    const b64 = await run(async () => {
      const { rec, chunks, mime } = window.__enc;
      await new Promise((r) => {
        rec.onstop = r;
        rec.stop();
      });
      const blob = new Blob(chunks, { type: mime });
      return await new Promise((r) => {
        const fr = new FileReader();
        fr.onload = () => r(String(fr.result).split(',')[1]);
        fr.readAsDataURL(blob);
      });
    });
    const buf = Buffer.from(b64, 'base64');
    writeFileSync(join(OUT, `${clip.id}.webm`), buf);
    done.push(`${clip.id}.webm`);
    console.log(`✓ ${clip.id}.webm (${(buf.length / 1024).toFixed(0)} KB)`);
  }
  enc.close();
}

// ---------------------------------------------------------------- scenario

mkdirSync(OUT, { recursive: true });
await send('Page.enable');
await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', { width: WIDTH, height: HEIGHT, deviceScaleFactor: 2, mobile: false });
await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
await send('Page.addScriptToEvaluateOnNewDocument', { source: `window.addEventListener('DOMContentLoaded', () => ${CURSOR_JS})` });
await send('Page.navigate', { url: APP });
await sleep(2500);

const results = ['[data-help=results-bar]', '[data-help=results]'];

await step('setup', async () => {
  await button('▶ Connect', { optional: true, wait: 1500 });
});

await step('new-tab', async () => {
  await click('input[aria-label="Collection to open"]', null, { wait: 200 });
  await send('Input.insertText', { text: 'pol' });
  await sleep(500);
  await shot('new-tab', ['main'], { pad: 0, maxHeight: 520 });
  await click('[role=listbox] button', 'policies2', { wait: 1200 });
});

await step('connections', () => shot('connections', { x: 0, y: 0, right: 1100, bottom: 330 }, { pad: 0 }));

await step('query', async () => {
  await setEditor('filter.json', '{ status: "ACTIVE" }');
  await setEditor('sort.json', '{ issueDate: -1 }');
  await sleep(300);
  await shot('query', ['[data-help=query-bar]', '[data-help=query-editors]']);
  await button('▶ Run', { wait: 1500 });
});

await step('links-setup', () =>
  record(
    'links',
    ['[data-help=query-bar]', '[aria-label=Relations]', '[data-help=results-bar]'],
    async () => {
      await button('+ Link', { wait: 700 });
      await button('policies2._id', { wait: 1500 });
      await button('+ Link', { wait: 700 });
      await button('contractors._id', { wait: 1800 });
    },
    { maxHeight: 420 },
  ),
);

await step('links', async () => {
  await button('+ Link');
  await shot('links', ['[aria-label=Relations]', '[role=dialog]']);
  await escape();
});

await step('saved-views', async () => {
  await button('★ Save view');
  await shot('saved-views', ['[data-help=query-bar]', '[role=dialog]']);
  await escape();
});

await step('view-table', async () => {
  await button('Table', { wait: 800 });
  await shot('view-table', results, { maxHeight: 520 });
});

await step('columns', async () => {
  await click('button[aria-haspopup=dialog]', '⚙');
  await shot('columns', ['[data-help=results] thead', '[role=dialog]']);
  await escape();
});

await step('distinct', async () => {
  await click('button[aria-label="Distinct values of status"]', null, { wait: 800 });
  await shot('distinct', ['[data-help=results] thead', '[aria-label="Distinct values of status"][role=dialog]']);
  await escape();
  await click('[data-help=results-bar]', null, { wait: 200 });
});

await step('view-master-detail', async () => {
  await record(
    'view-master-detail',
    results,
    async () => {
      await button('Master-detail', { wait: 1200 });
      await click('[data-help=results] tr[data-row="0"] td:nth-child(2)', null, { wait: 900, optional: true });
      for (let i = 0; i < 3; i++) await key('ArrowDown', { wait: 900 });
      await key(']', { wait: 1000 });
      await key(']', { wait: 1000 });
    },
    { maxHeight: 700 },
  );
  await shot('view-master-detail', results, { maxHeight: 700 });
});

await step('view-nested', async () => {
  await record(
    'view-nested',
    results,
    async () => {
      await button('Nested table', { wait: 1200 });
      // Unfold the first policy: its sections appear as chips.
      await click('[data-help=results] tr[data-row="0"] td:nth-child(2)', null, { wait: 1200 });
      // Linked collections (green ⛓) start open: close them to make room…
      await click('button[aria-pressed][title^="Close linked collection claims2"]', null, { wait: 1000, optional: true });
      await click('button[aria-pressed][title^="Close linked collection contractors"]', null, { wait: 1000, optional: true });
      // …open arrays inside the document…
      await click('button[aria-pressed]', 'contractors[]', { wait: 1400, optional: true });
      await click('button[aria-pressed]', 'covers[]', { wait: 1400, optional: true });
      await click('button[aria-pressed]', 'covers[]', { wait: 900, optional: true });
      // …and a linked collection again.
      await click('button[aria-pressed][title^="Open linked collection claims2"]', null, { wait: 1400, optional: true });
      // A second row opens with the same sections.
      await click('[data-help=results] tr[data-row="1"] td:nth-child(2)', null, { wait: 1400, optional: true });
    },
    { maxHeight: 700 },
  );
  await click('[data-help=results] tr[data-row="1"] td:nth-child(2)', null, { wait: 600, optional: true });
  await shot('view-nested', results, { maxHeight: 700 });
});

await step('view-tree', async () => {
  await record(
    'view-tree',
    results,
    async () => {
      await button('Tree', { wait: 1200 });
      // Keep documents in step, matching list items by role, then unfold the first policy's contractors.
      await click('[aria-label="Unfold in every document"] input[type=checkbox]', null, { wait: 600 });
      await click('[aria-label="Unfold in every document"] button[aria-haspopup=dialog]', null, { wait: 700 });
      await button('role', { wait: 600, optional: true });
      await escape();
      // Unfold by path: the POLICYHOLDER contractor in every policy.
      await button('⌖ Unfold by path', { wait: 600 });
      await click('input[aria-label="Path to unfold"]', null, { wait: 300 });
      await typeText('contractors.role = POLICYHOLDER');
      await sleep(500);
      await click('[aria-label="Unfold by path"] button[type=submit]', null, { wait: 1500 });
    },
    { maxHeight: 760 },
  );
  await shot('view-tree', results, { maxHeight: 760 });
});

await step('tree-unfold', async () => {
  await record(
    'tree-unfold',
    results,
    async () => {
      // Start clean: drop the kept path, fold everything; "Unfold the same in every document" is still on.
      await click('button[aria-label^="Remove contractors"]', null, { wait: 700, optional: true });
      await button('Fold all', { wait: 900 });
      // Unfold in the first document only — the same opens in every document…
      await click('[data-tree-row="r0"]', null, { wait: 1000 });
      await click('[data-tree-row="r0.covers"]', null, { wait: 1200 });
      await click('[data-tree-row="r0.covers.[0]"]', null, { wait: 1200 });
      // …as scrolling to the next documents shows.
      await scrollToRow('r1.covers', 1800);
      await scrollToRow('r2.covers', 1800);
      // Fold it in the first document: it folds everywhere.
      await scrollToRow('r0', 1000, 'start');
      await click('[data-tree-row="r0.covers"]', null, { wait: 1000 });
      await scrollToRow('r1', 1600, 'start');
    },
    { maxHeight: 760 },
  );
  await click('[data-tree-row="r0.covers"]', null, { wait: 800, optional: true });
  await shot('tree-unfold', results, { maxHeight: 760 });
});

await step('indexes', async () => {
  await button('⚿ Indexes', { wait: 1500 });
  await shot('indexes', ['aside[aria-label^="Indexes"]'], { pad: 0, maxHeight: 520 });
  await click('aside[aria-label^="Indexes"] button', '✕', { optional: true });
  await escape();
});

await step('values', async () => {
  await button('⌕ Values', { wait: 3000 });
  await shot('values', ['aside[aria-label^="Value suggestions"]'], { pad: 0, maxHeight: 640 });
  await click('aside[aria-label^="Value suggestions"] button[aria-label=Close]', null, { optional: true });
});

await step('schema', async () => {
  await button('☰ Schema', { wait: 1500 });
  await shot('schema', ['[role=dialog]'], { lastOnly: true });
  await record(
    'schema',
    ['[role=dialog]'],
    async () => {
      // Code dictionary of status: write what a code means.
      await click('button[aria-label="Code meanings of status"]', null, { wait: 1000 });
      await click('input[aria-label^="Meaning of "]', null, { wait: 300 });
      await inPage(() => document.activeElement?.select?.());
      await typeText('Policy in force, premium paid');
      await key('Tab', { wait: 900 });
      // This connection's own schema of the collection.
      await click('[aria-label="Schema scope"] button', 'Connection', { wait: 1000 });
      await button('Own schema for', { wait: 1400 });
      await click('[aria-label="Schema scope"] button', 'Global', { wait: 1400 });
    },
    { lastOnly: true },
  );
  await escape();
});

await step('edit-delete', async () => {
  await button('Table', { wait: 800 });
  await click('[data-help=results] input[aria-label="Select row"]');
  await button('✎ Edit', { wait: 1500 });
  await shot('edit-delete', ['[role=dialog]'], { lastOnly: true });
  await escape();
});

await step('copy-paste', async () => {
  await button('⇣ Paste…', { wait: 800 });
  await shot('copy-paste', ['[role=dialog]'], { lastOnly: true });
  await escape();
});

await step('config', async () => {
  await button('Workspace config', { wait: 1200 });
  await shot('config', ['[role=dialog]'], { lastOnly: true });
  await escape();
});

await step('script', async () => {
  await click('[aria-label="Query mode"] button', 'Script', { wait: 1000 });
  await setEditor('script.js', "// Active policies with their claims\nconst policies = db.policies2.find({ status: 'ACTIVE' }).limit(5).toArray();\nconst ids = policies.map((p) => p._id);\ndb.claims2.find({ policyId: { $in: ids } }).toArray();");
  await button('▶ Run', { wait: 2500 });
  await shot('script', ['main'], { pad: 0, maxHeight: 640 });
});

await step('recipe', async () => {
  await click('[aria-label="Query mode"] button', 'Recipe', { wait: 1200 });
  await button('▶ Run', { wait: 2500, optional: true });
  await shot('recipe', ['main'], { pad: 0, maxHeight: 700 });
  await click('[aria-label="Query mode"] button', 'Query', { wait: 600 });
});

await step('docker-scan', async () => {
  await click('button[aria-label="Add connection"]', null, { wait: 800 });
  await button('Scan local Docker', { wait: 5000, optional: true });
  await shot('docker-scan', ['[role=dialog]'], { lastOnly: true });
  await escape();
});

await step('encode', encodeClips);

console.log(`\n${done.length} file(s) in ${OUT}`);
if (failed.length) {
  console.log(`Failed:\n  ${failed.join('\n  ')}`);
  process.exitCode = 1;
}
ws.close();
process.exit();
