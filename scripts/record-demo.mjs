// Records the quick-start demo GIF used in the README (docs/images/quickstart.gif).
// Needs a running dev stack (docker compose up -d && npm run dev) and Google Chrome.
//   npm i --no-save playwright-core gifenc pngjs
//   node scripts/record-demo.mjs docs/images/quickstart.gif [http://localhost:5173]
import { chromium } from 'playwright-core';
import gifenc from 'gifenc';
const { GIFEncoder, quantize, applyPalette } = gifenc;
import { PNG } from 'pngjs';
import fs from 'node:fs';

const OUT = process.argv[2] ?? 'demo.gif';
const URL = process.argv[3] ?? 'http://localhost:5173';
const W = 1280, H = 860;

const b = await chromium.launch({ channel: 'chrome', headless: true });
const ctx = await b.newContext({ viewport: { width: W, height: H }, colorScheme: 'light' });
await ctx.addInitScript(() => {
  addEventListener('DOMContentLoaded', () => {
    const c = document.createElement('div');
    c.id = '__cursor';
    c.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;width:22px;height:22px;margin:-3px 0 0 -3px;left:-50px;top:-50px;transition:transform .1s';
    c.innerHTML = '<svg width="22" height="22" viewBox="0 0 22 22"><path d="M3 2 L3 18 L7.5 14 L10.5 20.5 L13 19.4 L10 13 L16 13 Z" fill="#111" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/></svg>';
    document.body.appendChild(c);
    const cap = document.createElement('div');
    cap.id = '__caption';
    cap.style.cssText = 'position:fixed;z-index:2147483646;pointer-events:none;left:50%;bottom:26px;transform:translateX(-50%);background:rgba(17,24,39,.92);color:#fff;font:600 20px/1.3 -apple-system,Segoe UI,sans-serif;padding:10px 20px;border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,.25);display:none;white-space:nowrap';
    document.body.appendChild(cap);
    addEventListener('mousemove', e => { c.style.left = e.clientX + 'px'; c.style.top = e.clientY + 'px'; }, true);
    addEventListener('mousedown', () => { c.style.transform = 'scale(.8)'; }, true);
    addEventListener('mouseup', () => { c.style.transform = ''; }, true);
  });
});
const p = await ctx.newPage();

const frames = []; // { png, delay }
let mouse = { x: W / 2, y: H / 2 };
async function snap(delay = 100) {
  frames.push({ buf: await p.screenshot(), delay });
}
async function caption(text) {
  await p.evaluate(t => {
    const el = document.getElementById('__caption');
    el.textContent = t; el.style.display = t ? 'block' : 'none';
  }, text);
}
async function moveTo(loc, steps = 8) {
  const box = await loc.boundingBox();
  if (!box) throw new Error('no box');
  const tx = box.x + Math.min(box.width / 2, 40), ty = box.y + box.height / 2;
  for (let i = 1; i <= steps; i++) {
    const k = i / steps, e = k < .5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
    await p.mouse.move(mouse.x + (tx - mouse.x) * e, mouse.y + (ty - mouse.y) * e);
    await snap(40);
  }
  mouse = { x: tx, y: ty };
}
async function click(loc, settle = 700) {
  await moveTo(loc);
  await p.mouse.down(); await snap(80); await p.mouse.up();
  await p.waitForTimeout(settle);
}

await p.goto(URL);
await p.waitForTimeout(1500);
await p.mouse.move(mouse.x, mouse.y);

await caption('LiteMongo — a lightweight MongoDB client in your browser');
await snap(1800);

await caption('1 · Connect (profiles live only in your browser)');
await click(p.getByRole('button', { name: '▶ Connect' }), 1200);
await snap(900);

await caption('2 · Pick a collection');
await click(p.getByText('policies2', { exact: true }), 1200);
await snap(700);

await caption('3 · Write a filter — MongoDB syntax with autocomplete');
await click(p.locator('.monaco-editor').first(), 300);
await p.keyboard.press('Meta+A');
await p.keyboard.press('Backspace');
for (const ch of '{ status: "ACTIVE" }') {
  await p.keyboard.type(ch);
  if (ch !== ' ') await snap(70);
}
await p.keyboard.press('Escape');
await snap(700);

await caption('4 · Run (Ctrl/⌘ + Enter)');
await click(p.getByRole('button', { name: '▶ Run' }), 1200);
await snap(1500);

await caption('5 · Link a related collection — one batched $in query, no $lookup');
await click(p.locator('button', { hasText: '+ Link' }).first(), 700);
await snap(1400);
await click(p.getByText('policies2._id = claims2.policyId'), 1500);
await snap(1000);

await caption('6 · Switch to the Nested table view');
await click(p.getByRole('button', { name: 'Nested table', exact: true }), 1500);
await snap(1400);
await caption('☰ Details — pick which linked / embedded sections unfold');
await click(p.locator('button', { hasText: 'Details:' }), 700);
await snap(900);
{
  const rows = p.locator('label').filter({ hasText: /L2 ·/ });
  const n = await rows.count();
  for (let i = 0; i < n; i++) {
    const r = rows.nth(i);
    if (/claims2/.test(await r.innerText())) continue;
    const cb = r.locator('input[type=checkbox]').first();
    if (await cb.isChecked()) { await cb.uncheck(); await snap(120); }
  }
  await click(p.locator('button', { hasText: 'sub: off' }).first(), 300);
  await snap(700);
  await p.keyboard.press('Escape');
  await p.mouse.click(700, 250);
  await p.waitForTimeout(400);
}
await caption('7 · Unfold a policy → its claims, fetched with a single $in');
await click(p.locator('tbody tr').first().locator('td').first(), 1000);
await snap(2600);

await caption('8 · Copy as EJSON → paste into another env with ID remapping');
await moveTo(p.getByRole('button', { name: /Copy all as EJSON/ }));
await snap(2200);

await caption('Free & open source  ·  github.com/aczerwonka/litemongo');
await snap(3000);

await b.close();

// Encode GIF (scaled frames stay at viewport size; palette per frame).
const gif = GIFEncoder();
let prev = null;
for (const f of frames) {
  const png = PNG.sync.read(f.buf);
  const data = png.data;
  if (!prev) {
    const palette = quantize(data, 256);
    gif.writeFrame(applyPalette(data, palette), png.width, png.height, { palette, delay: f.delay });
  } else {
    // delta frame: only changed pixels are drawn, the rest is transparent
    const palette = quantize(data, 255);
    while (palette.length < 255) palette.push([0, 0, 0]);
    palette.push([255, 0, 255]);
    const index = applyPalette(data, palette.slice(0, 255));
    for (let i = 0, px = 0; i < data.length; i += 4, px++) {
      if (data[i] === prev[i] && data[i + 1] === prev[i + 1] && data[i + 2] === prev[i + 2]) index[px] = 255;
    }
    gif.writeFrame(index, png.width, png.height, { palette, delay: f.delay, transparent: true, transparentIndex: 255, dispose: 1 });
  }
  prev = data;
}
gif.finish();
fs.writeFileSync(OUT, gif.bytes());
console.log(`${frames.length} frames → ${OUT} (${(fs.statSync(OUT).size / 1e6).toFixed(1)} MB)`);
