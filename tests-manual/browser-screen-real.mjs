// tests-manual/browser-screen-real.mjs — the browser screen against a REAL, THROWAWAY Chrome (never a profile under ~/.egpt/chrome):
//   node tests-manual/browser-screen-real.mjs [path to chrome]
// Starts Chrome with a temporary --user-data-dir (deleted at the end) over --remote-debugging-pipe, as the spine's pool holds it,
// puts the hub and a WebSocket in front of it and drives it as the phone's page does: frames, a tap on a button at a known place,
// a drag, typed text and keys, the address bar, tabs. Asserts what the PAGE inside Chrome saw. Exits 1 on any failure.
// DPR=1.5 node …  runs Chrome at a device scale factor of 1.5 (the mapping must not care).
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { createPipeChannel, createCdpClient, createChannelTransport } from '../src/tools/cdp.mjs';
import { createScreenHub } from '../src/bridges/browser-screen.mjs';
import { json } from '../src/bridges/limb-panel.mjs';

const CHROME = process.argv[2] || ['C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync);
if (!CHROME) { console.error('no chrome found'); process.exit(2); }
const DPR = process.env.DPR || '1';
const dir = mkdtempSync(join(tmpdir(), 'egpt-screen-real-'));
let failed = 0;
const ok = (cond, what, extra = '') => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${what}${extra ? ` — ${extra}` : ''}`); if (!cond) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 6000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) return null; await sleep(60); } };

const PAGE = `<!doctype html><meta name=viewport content="width=device-width"><title>t</title><body style="margin:0;height:3000px">
<button id=b style="position:absolute;left:310px;top:140px;width:120px;height:60px">go</button>
<input id=i style="position:absolute;left:40px;top:260px;width:300px;height:36px">
<script>
window.log = [];
b.onclick = (e) => log.push('click ' + e.clientX + ',' + e.clientY);
i.onkeydown = (e) => log.push('key ' + e.key);
</script>`;
const site = createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(req.url.startsWith('/two') ? '<title>two</title>second tab' : PAGE); });
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${site.address().port}`;

// Chrome, held as the daemon holds a group's: fd3 → Chrome, fd4 ← Chrome.
const chrome = spawn(CHROME, [`--user-data-dir=${dir}`, '--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check', '--disable-extensions', `--force-device-scale-factor=${DPR}`, '--window-size=900,700', '--window-position=60,60', `${base}/`], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
const channel = createPipeChannel({ writable: chrome.stdio[3], readable: chrome.stdio[4] });
const client = createCdpClient(createChannelTransport(channel));
const evalIn = async (expr, id) => { const tabs = await client.listTabs(); return client.evaluate(id ?? (tabs.find((t) => t.url.startsWith(base)) ?? tabs[0]).id, expr); };

const audits = [];
const hub = createScreenHub({ json, audit: (a) => audits.push(a), log: () => {}, idleMinutes: () => 30 });
hub.attach({ clientOf: async () => ({ client }) });
const server = createServer((req, res) => { const u = new URL(req.url, 'http://x'); hub.serve(req, res, u, u.pathname.slice('/screen/'.length).split('/')).catch(() => res.end()); });
server.on('upgrade', (req, sock, head) => hub.upgrade(req, sock, head, new URL(req.url, 'http://x').pathname.slice('/screen/'.length).split('/')));
await new Promise((r) => server.listen(0, '127.0.0.1', r));

try {
  await until(async () => (await client.listTabs()).some((t) => t.url.startsWith(base)));
  const { token } = hub.open({ group: 'real', appUrl: 'https://x.example' });
  const claim = await fetch(`http://127.0.0.1:${server.address().port}/screen/${token}/claim`, { method: 'POST', redirect: 'manual' });
  const cookie = claim.headers.get('set-cookie').split(';')[0];
  const got = [];
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/screen/${token}/ws`, { headers: { cookie } });
  ws.on('message', (d, bin) => got.push(bin ? { bin: true, data: Buffer.from(d) } : JSON.parse(String(d))));
  await new Promise((r, j) => { ws.on('open', r); ws.on('error', j); });
  const send = (m) => ws.send(JSON.stringify(m));
  const frames = await until(() => got.filter((g) => g.bin).length >= 1 && got.filter((g) => g.bin));
  ok(!!frames, 'a frame arrives');
  const jpeg = frames?.[0]?.data;
  ok(jpeg?.[0] === 0xff && jpeg?.[1] === 0xd8, 'it is a jpeg', `${jpeg?.length} bytes`);
  const meta = got.find((g) => g.t === 'frame');
  console.log('     frame meta', JSON.stringify(meta), 'dpr', await evalIn('devicePixelRatio'), 'viewport', await evalIn('innerWidth+"x"+innerHeight'));

  // the fraction of the picture a CSS point is at: the page's viewport is what the picture shows
  const vp = await evalIn('({w: innerWidth, h: innerHeight})');
  const at = (x, y) => ({ fx: x / vp.w, fy: y / vp.h });
  const clicks = async () => evalIn('log.filter(l => l.startsWith("click")).length');

  send({ t: 'tap', ...at(370, 170) });   // the button's centre
  ok(await until(async () => (await clicks()) === 1), 'a tap clicks the button under it');
  const lastClick = await evalIn('log.filter(l => l.startsWith("click")).pop()');
  const [cx, cy] = lastClick.replace('click ', '').split(',').map(Number);
  ok(Math.abs(cx - 370) <= 1 && Math.abs(cy - 170) <= 1, 'at the CSS point tapped', `clicked at ${cx},${cy}, wanted 370,170 (dpr ${DPR})`);
  send({ t: 'tap', ...at(20, 20) });
  await sleep(300);
  ok((await clicks()) === 1, 'a tap beside the button does not click it');

  send({ t: 'tap', ...at(100, 278) });   // the input
  await sleep(200);
  ok(await evalIn('document.activeElement.id') === 'i', 'a tap focuses the input');
  send({ t: 'text', text: 'hola mundo' });
  ok(await until(async () => (await evalIn('i.value')) === 'hola mundo'), 'typed text is inserted', await evalIn('i.value'));
  send({ t: 'key', key: 'Backspace' });
  ok(await until(async () => (await evalIn('i.value')) === 'hola mund'), 'Backspace deletes');
  send({ t: 'key', key: 'Enter' });
  ok(await until(async () => (await evalIn('log.includes("key Enter")'))), 'Enter reaches the page');
  send({ t: 'key', key: 'ArrowLeft' });
  ok(await until(async () => (await evalIn('log.includes("key ArrowLeft")'))), 'ArrowLeft reaches the page');

  send({ t: 'wheel', fx: 0.5, fy: 0.5, fdx: 0, fdy: 0.5 });
  const sy = await until(async () => (await evalIn('scrollY')) > 0 && evalIn('scrollY'));
  ok(sy && Math.abs(sy - Math.round(vp.h * 0.5)) <= 2, 'a drag scrolls the page by that fraction of the screen', `scrollY ${sy}, wanted ${Math.round(vp.h * 0.5)}`);

  send({ t: 'nav', url: `${base}/two` });
  ok(await until(async () => (await evalIn('document.title')) === 'two'), 'the address bar navigates');
  send({ t: 'back' });
  ok(await until(async () => (await evalIn('document.title')) === 't'), 'back goes back');
  send({ t: 'forward' });
  ok(await until(async () => (await evalIn('document.title')) === 'two'), 'forward goes forward');
  send({ t: 'nav', url: 'javascript:document.title="hacked"' });
  await sleep(300);
  ok((await evalIn('document.title')) === 'two', 'a javascript: address is refused');

  send({ t: 'newtab' });
  const tabs = await until(async () => got.filter((g) => g.t === 'tabs').find((g) => g.tabs.length === 2));
  ok(!!tabs, 'a new tab shows in the tab list', JSON.stringify(tabs?.tabs?.map((t) => t.url)));
  const first = tabs?.tabs?.find((t) => t.url.startsWith(base));
  const before = got.filter((g) => g.bin).length;
  if (first) send({ t: 'tab', id: first.id });
  ok(await until(() => got.filter((g) => g.bin).length > before + 0 && got.some((g) => g.t === 'tab' && g.id === first?.id)), 'switching tabs keeps frames flowing');

  ws.close();
  await sleep(300);

  // THE PAGE ITSELF: a second throwaway Chrome (its own temp profile) opens the link as a phone would — Open, then the picture on its
  // canvas, then a real mouse click on that canvas must click the button in the first Chrome.
  const vdir = mkdtempSync(join(tmpdir(), 'egpt-screen-real-viewer-'));
  const viewer = spawn(CHROME, [`--user-data-dir=${vdir}`, '--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--window-size=420,820', '--window-position=980,60', 'about:blank'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  try {
    const vclient = createCdpClient(createChannelTransport(createPipeChannel({ writable: viewer.stdio[3], readable: viewer.stdio[4] })));
    const vtab = (await until(async () => (await vclient.listTabs())[0]))?.id;
    const veval = (e) => vclient.evaluate(vtab, e);
    if (first) await client.activateTarget(first.id);   // the page under test is the one in front, back on its button page
    await evalIn(`location.href = '${base}/'`);
    await until(async () => (await evalIn('document.title')) === 't');
    const { token: t2 } = hub.open({ group: 'real', appUrl: 'https://x.example' });
    const s2 = await vclient.openTab(`http://127.0.0.1:${server.address().port}/screen/${t2}/`);
    await until(async () => (await vclient.listTabs()).some((t) => t.url.includes(t2)));
    const page = (await vclient.listTabs()).find((t) => t.url.includes(t2)).id;
    const pe = (e) => vclient.evaluate(page, e);
    ok(await until(async () => /Open/.test(await pe('document.body.innerText'))), 'the page first shows an Open button');
    await pe('document.forms[0].submit()');
    ok(await until(async () => (await pe('!!document.getElementById("view")'))), 'after Open the page itself loads (cookie accepted, script not blocked by its CSP)');
    ok(await until(async () => (await pe('document.getElementById("view").width')) > 100), 'the canvas gets the picture');
    const lit = await pe('(() => { const c = document.getElementById("view"); const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 0; i < d.length; i += 400) if (d[i] + d[i + 1] + d[i + 2] > 0) n++; return n; })()');
    ok(lit > 50, 'and it is not blank', `${lit} lit samples`);
    await sleep(600);
    await vclient.activateTarget(page);
    const r = await pe('(() => { const c = document.getElementById("view"); const b = c.getBoundingClientRect(); return { l: b.left, t: b.top, w: b.width, h: b.height, vw: innerWidth, vh: innerHeight }; })()');
    const before = await clicks();
    await vclient.dispatchClick(page, r.l + (370 / vp.w) * r.w, r.t + (170 / vp.h) * r.h);
    ok(await until(async () => (await clicks()) === before + 1), 'a click on the page\'s canvas clicks that spot in the real browser', `canvas ${Math.round(r.w)}x${Math.round(r.h)} in a ${r.vw}x${r.vh} window`);
    await vclient.dispatchClick(page, r.l + (100 / vp.w) * r.w, r.t + (278 / vp.h) * r.h);   // focus the input through the picture
    await sleep(400);
    await pe('document.getElementById("kbbtn").click()');
    await pe('document.getElementById("txt").value = "desde el telefono"; document.getElementById("send").click()');
    ok(await until(async () => String(await evalIn('i.value')).includes('desde el telefono')), 'the keyboard row types into the field focused through the picture', String(await evalIn('i.value')));
    await pe('document.getElementById("tabsbtn").click()');
    ok(await until(async () => (await pe('document.querySelectorAll("#tabs .tab").length')) >= 2), 'the tab list is shown');
  } finally {
    try { viewer.kill(); } catch { /* gone */ }
    await sleep(800);
    try { rmSync(vdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 }); } catch (e) { console.log('temp viewer profile left at', vdir, e.message); }
  }
  hub.close('real', 'test over');
  ok(audits.map((a) => a.action).join() === 'opened,claimed,closed,opened,claimed,closed', 'audit: opened, claimed, closed (twice)', JSON.stringify(audits.map((a) => a.action)));
} catch (e) {
  console.error('ERROR', e);
  failed++;
} finally {
  hub.stop();
  server.close(); site.close();
  try { chrome.kill(); } catch { /* gone */ }
  await sleep(1000);
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 }); } catch (e) { console.log('temp profile left at', dir, e.message); }
}
console.log(failed ? `${failed} FAILED` : 'all ok');
process.exit(failed ? 1 : 0);
