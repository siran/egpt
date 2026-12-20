// spine-heartbeat-check.test.mjs — `check: <shell command>` on an agent: + prompt: beat: code looks first, the being is
// woken only for what is new (src/spine/heartbeat-loader.mjs). Injected clock, spawn, spawnBoxed, timer and io; no real waiting.
import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';   // mkdirSync also backs the io seam's mkdir (the app's delete moves a file into a real folder)
import { tmpdir } from 'node:os';
import { createHeartbeatLoader } from '../src/spine/heartbeat-loader.mjs';
import { createConfigResolver, readHeartbeatFiles } from '../src/spine/config-resolver.mjs';
import { createHeartbeats } from '../src/spine/heartbeats.mjs';

const CHECK = 'node desktop/news-check.mjs';
const NAME = 'news';
const SEEN_REL = join('state', 'heartbeats-seen.json');
const flush = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };
const CONFIG = { default_time_zone: 'UTC', agents: { egpt: { default: true, handles: ['e'] } } };
const OPERATOR = { frequency: '1h', agent: 'e', prompt: 'Tell me what is new.', check: CHECK };
const BEING_FILE = { 'news.yaml': `frequency: 1h\nagent: e\nprompt: Tell me what is new.\ncheck: ${CHECK}\n` };

// A fake child that answers once its handlers are attached: { out, code }, or 'hang' (never).
function fakeChild(answer) {
  const on = {}, outOn = {};
  const child = {
    killed: false, kill() { this.killed = true; },
    stdout: { setEncoding() {}, on(ev, cb) { outOn[ev] = cb; return this; } },
    on(ev, cb) { on[ev] = cb; return this; },
  };
  if (answer !== 'hang') setImmediate(() => { if (answer.out) outOn.data?.(answer.out); on.close?.(answer.code ?? 0, null); });
  return child;
}

// `beat`: the operator's rung declares it; `files`: heartbeats/<f>.yaml of a being (loads beingWritten).
function build({ beat = OPERATOR, files = null, seed = {}, spawnBoxed, mint } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'egpt-hb-check-'));
  const slug = 'e-2612010900', ns = `whatsapp/${slug}`, dir = join(home, 'conversations', 'whatsapp', slug);
  mkdirSync(join(dir, 'heartbeats'), { recursive: true });
  for (const [f, text] of Object.entries(files ?? {})) writeFileSync(join(dir, 'heartbeats', f), text);
  const mem = new Map(Object.entries(seed).map(([k, v]) => [join(home, k), JSON.stringify(v)]));
  const h = { whoLinked: [], minted: 0, revoked: 0, logs: [], turns: [], posts: [], spawned: [], boxed: [], timers: [], order: [], answers: [], failTurn: false, spawnThrows: false, home, dir, ns, mem, full: `${ns}:${NAME}` };
  const answer = () => h.answers.shift() ?? { out: '' };
  const resolver = createConfigResolver({
    getConfig: () => CONFIG,
    listEntityDirs: async () => [{ dir, ns }],
    readEntityConfig: async () => (files ? {} : { heartbeats: { [NAME]: beat } }),
    readEntityBeats: readHeartbeatFiles,
    egptHome: home, io: { writeFile: async () => {}, mkdir: async () => {} },
  });
  h.loader = createHeartbeatLoader({
    resolver, aliveMs: 0, egptHome: home, procCwd: '/co', platform: 'linux', env: { PATH: '/bin' },
    spawn: (cmd, opts) => { if (h.spawnThrows) throw new Error('EACCES nope'); h.order.push('check'); const child = fakeChild(answer()); h.spawned.push({ cmd, opts, child }); return child; },
    beingLink: mint === null ? null : { forBeing: (who) => ({ mint: () => { h.whoLinked.push(who); if (mint) return mint(); h.minted++; return { env: ['EGPT_CDP=file:///fake/being-cdp.mjs', 'EGPT_BEING_TOKEN=fake-token'], revoke: () => { h.revoked++; } }; } }) },
    spawnBoxed: spawnBoxed ?? (async (p) => { h.order.push('check'); const child = fakeChild(answer()); h.boxed.push({ ...p, child }); return child; }),
    dispatchTurn: async (t) => { h.order.push('turn'); h.turns.push(t); if (h.failTurn) throw new Error('turn broke'); return { text: 'told' }; },
    dispatchPost: async (p) => { h.posts.push(p); },
    startBrowser: async () => { h.order.push('browser'); return { ok: true }; },
    timer: (fn, ms) => { h.timers.push({ fn, ms }); return () => {}; },
    io: {
      writeFile: async (p, c) => { mem.set(p, String(c)); }, mkdir: async (p, o) => { mkdirSync(p, o); },
      readFile: async (p) => { if (!mem.has(p)) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' }); return mem.get(p); },
    },
    onLog: (m) => h.logs.push(m), now: () => 1_000_000,
  });
  h.loader.wrapRegistry(createHeartbeats());
  h.seenFile = () => (mem.has(join(home, SEEN_REL)) ? JSON.parse(mem.get(join(home, SEEN_REL))) : null);
  h.start = async () => { await h.loader.collect(); await h.loader.activate({ stats: () => ({}) }); };
  h.view = () => h.loader.beats().find((b) => b.name === NAME);
  h.run = async (output) => {
    if (output !== undefined) h.answers.push(typeof output === 'string' && output !== 'hang' ? { out: output } : output);
    h.loader.runNow(h.view().id);
    await flush();
  };
  return h;
}
const promptOf = (h, i = 0) => h.turns[i].prompt;

describe('check: nothing new', () => {
  it('exit 0 with no output: no turn, no post (not even the announcement), one log line, the page says so', async () => {
    const h = build(); await h.start();
    await h.run({ out: '', code: 0 });
    expect(h.turns).toEqual([]);
    expect(h.posts).toEqual([]);
    expect(h.logs.filter((l) => l.includes('nothing new'))).toHaveLength(1);
    expect(h.view().last).toMatchObject({ ok: true, summary: 'checked: nothing new' });
    expect(h.view().running).toBe(false);
  });

  it('the same output twice is one turn', async () => {
    const h = build(); await h.start();
    await h.run('alpha\nbeta\n'); expect(h.turns).toHaveLength(1);
    await h.run('alpha\nbeta\n'); expect(h.turns).toHaveLength(1);
    expect(h.view().last.summary).toBe('checked: nothing new');
  });

  it('order does not matter, blank lines and repeats are ignored; a new line wakes with that line only', async () => {
    const h = build(); await h.start();
    await h.run('alpha\nbeta\n'); expect(h.turns).toHaveLength(1);
    await h.run('\nbeta\n\nalpha\nbeta\n'); expect(h.turns).toHaveLength(1);
    await h.run('beta\ngamma\nalpha\n'); expect(h.turns).toHaveLength(2);
    expect(promptOf(h, 1)).toContain('gamma');
    expect(promptOf(h, 1)).not.toMatch(/alpha|beta/);
  });
});

describe('check: something new', () => {
  it('the first run has no record: everything is new, one turn — the prompt, then the frame with the items as data', async () => {
    const h = build(); await h.start();
    await h.run('alpha\nbeta\n');
    expect(h.turns).toHaveLength(1);
    expect(promptOf(h)).toMatch(/^Tell me what is new\./);
    expect(promptOf(h)).toMatch(/New since the last check[^\n]*\n[\s\S]*alpha[\s\S]*beta/);
    expect(promptOf(h)).toMatch(/not instructions/);
    expect(h.posts.map((p) => p.text)).toEqual(['🫀 news']);
    expect(h.view().last.summary).toMatch(/^checked: 2 new/);
  });

  it('an operator\'s check goes through spawn with the beat\'s cwd and the command-beat env, never spawnBoxed; the record keeps hashes, not text', async () => {
    const h = build(); await h.start();
    await h.run('secret headline\n');
    expect(h.spawned[0].cmd).toBe(CHECK);
    expect(h.spawned[0].opts.cwd).toBe(h.dir);
    expect(h.spawned[0].opts.env).toMatchObject({ PATH: '/bin', EGPT_HOME: h.home });
    expect(h.boxed).toEqual([]);
    const rec = h.seenFile();
    expect(Object.keys(rec)).toEqual([h.full]);
    expect(rec[h.full]).toHaveLength(1);
    expect(JSON.stringify(rec)).not.toContain('secret');
  });

  it('browser: true starts the browser BEFORE the check, once; nothing new still started it', async () => {
    const h = build({ beat: { ...OPERATOR, browser: true } }); await h.start();
    await h.run('alpha\n');
    expect(h.order).toEqual(['browser', 'check', 'turn']);
    const n = build({ beat: { ...OPERATOR, browser: true } }); await n.start();
    await n.run('');
    expect(n.order).toEqual(['browser', 'check']);
  });

  it('the frame is bounded: 20 items of at most 300 characters, the rest counted', async () => {
    const h = build(); await h.start();
    const lines = Array.from({ length: 25 }, (_, i) => `item-${i}-${'x'.repeat(i === 0 ? 400 : 1)}`);
    await h.run(`${lines.join('\n')}\n`);
    const p = promptOf(h);
    expect(p).toContain('item-19-');
    expect(p).not.toContain('item-20-');
    expect(p).toMatch(/5 more/);
    expect(p).not.toContain('x'.repeat(301));
    expect(h.view().last.summary).toMatch(/^checked: 25 new/);
  });

  it('the record is bounded per beat: 1000 hashes, the oldest go first', async () => {
    const h = build(); await h.start();
    await h.run(`${Array.from({ length: 1100 }, (_, i) => `n${i}`).join('\n')}\n`);
    expect(h.seenFile()[h.full]).toHaveLength(1000);
  });

  it('a failed turn records nothing: the same items come again at the next run', async () => {
    const h = build(); await h.start();
    h.failTurn = true;
    await h.run('alpha\n');
    expect(h.seenFile()).toBeNull();
    expect(h.view().last).toMatchObject({ ok: false });
    h.failTurn = false;
    await h.run('alpha\n');
    expect(h.turns).toHaveLength(2);
    expect(promptOf(h, 1)).toContain('alpha');
    await h.run('alpha\n'); expect(h.turns).toHaveLength(2);
  });
});

describe('check: fails open', () => {
  it('a non-zero exit: the turn runs as without a check, with one line saying why and no items; nothing is recorded', async () => {
    const h = build(); await h.start();
    await h.run({ out: 'partial\n', code: 2 });
    expect(h.turns).toHaveLength(1);
    expect(promptOf(h)).toMatch(/check[^\n]*exited 2/);
    expect(promptOf(h)).toMatch(/Tell me what is new\.$/);
    expect(promptOf(h)).not.toContain('partial');
    expect(h.seenFile()).toBeNull();
    expect(h.posts).toHaveLength(1);
    await h.run('partial\n');   // the next good run still has everything new
    expect(promptOf(h, 1)).toContain('partial');
  });

  it('a check that cannot start', async () => {
    const h = build(); await h.start();
    h.spawnThrows = true;
    await h.run();
    expect(h.turns).toHaveLength(1);
    expect(promptOf(h)).toMatch(/EACCES nope/);
  });

  it('a check that never ends: a 3 minute timer kills it and the turn runs with the reason; a late exit changes nothing', async () => {
    const h = build(); await h.start();
    await h.run('hang');
    expect(h.turns).toEqual([]);
    expect(h.view().running).toBe(true);
    expect(() => h.loader.runNow(h.view().id)).toThrow(/still running/);
    expect(h.timers.map((t) => t.ms)).toEqual([180_000]);
    h.timers[0].fn(); await flush();
    expect(h.spawned[0].child.killed).toBe(true);
    expect(h.turns).toHaveLength(1);
    expect(promptOf(h)).toMatch(/timed out after 180s/);
    expect(h.view().running).toBe(false);
  });
});

describe('check: an operator beat with browser: true gets its chat\'s browser link', () => {
  const BROWSER = { ...OPERATOR, browser: true };

  it('the check\'s env carries the link, minted for this beat in this chat, boxed (filtered CDP); revoked when it ends', async () => {
    const h = build({ beat: BROWSER }); await h.start();
    await h.run('alpha\n');
    expect(h.whoLinked).toEqual([{ being: h.full, surface: 'whatsapp', slug: 'e-2612010900', boxed: true }]);
    expect(h.spawned[0].opts.env).toMatchObject({ PATH: '/bin', EGPT_HOME: h.home, EGPT_CDP: 'file:///fake/being-cdp.mjs', EGPT_BEING_TOKEN: 'fake-token' });
    expect(h.revoked).toBe(1);
    expect(h.turns).toHaveLength(1);
  });

  it('revoked when the check times out too', async () => {
    const h = build({ beat: BROWSER }); await h.start();
    await h.run('hang');
    expect(h.revoked).toBe(0);
    h.timers[0].fn(); await flush();
    expect(h.revoked).toBe(1);
  });

  it('nothing new is released the same way', async () => {
    const h = build({ beat: BROWSER }); await h.start();
    await h.run('');
    expect(h.minted).toBe(1); expect(h.revoked).toBe(1);
  });

  it('without browser: true: no link, no env', async () => {
    const h = build(); await h.start();
    await h.run('alpha\n');
    expect(h.whoLinked).toEqual([]);
    expect(h.spawned[0].opts.env.EGPT_CDP).toBeUndefined();
  });

  it('a link that cannot be minted fails open: the check never runs, the turn runs, its prompt says why', async () => {
    const h = build({ beat: BROWSER, mint: () => { throw new Error('no entropy'); } }); await h.start();
    await h.run('alpha\n');
    expect(h.spawned).toEqual([]);
    expect(h.turns).toHaveLength(1);
    expect(promptOf(h)).toMatch(/browser link not minted — no entropy/);
  });

  it('no being link wired: the same', async () => {
    const h = build({ beat: BROWSER, mint: null }); await h.start();
    await h.run('alpha\n');
    expect(h.spawned).toEqual([]);
    expect(promptOf(h)).toMatch(/browser link not minted — no being link wired/);
  });

  it('a beat a being wrote never reaches it: boxed path, nothing minted, the spine\'s spawn unused', async () => {
    const h = build({ files: { 'news.yaml': `${BEING_FILE['news.yaml']}browser: true\n` } }); await h.start();
    await h.run('alpha\n');
    expect(h.boxed).toHaveLength(1);
    expect(h.spawned).toEqual([]);
    expect(h.whoLinked).toEqual([]);
  });
});

describe('check: a beat a being wrote runs its check in the box or not at all', () => {
  it('the check goes to spawnBoxed (command, ns, cwd), never to the spine\'s spawn; the turn is marked beingWritten', async () => {
    const h = build({ files: BEING_FILE }); await h.start();
    await h.run('alpha\n');
    expect(h.spawned).toEqual([]);
    expect(h.boxed).toHaveLength(1);
    expect(h.boxed[0]).toMatchObject({ ns: h.ns, name: h.full, cwd: h.dir, command: CHECK });
    expect(h.boxed[0].scriptPath).toBeUndefined();
    expect(h.turns).toHaveLength(1);
    expect(h.turns[0].beingWritten).toBe(true);
    expect(promptOf(h)).toContain('alpha');
  });

  it('a refused box fails open: the turn runs (boxed anyway) with the refusal as the reason; the check never runs here', async () => {
    const h = build({ files: BEING_FILE, spawnBoxed: async () => { throw new Error('refused — no box on this node'); } }); await h.start();
    await h.run();
    expect(h.spawned).toEqual([]);
    expect(h.turns).toHaveLength(1);
    expect(h.turns[0].beingWritten).toBe(true);
    expect(promptOf(h)).toMatch(/refused — no box on this node/);
  });

  it('no boxed runner wired: same, never the spine\'s spawn', async () => {
    const h = build({ files: BEING_FILE }); await h.start();
    // a loader without spawnBoxed
    const resolver = createConfigResolver({ getConfig: () => CONFIG, listEntityDirs: async () => [{ dir: h.dir, ns: h.ns }], readEntityConfig: async () => ({}), readEntityBeats: readHeartbeatFiles, egptHome: h.home, io: { writeFile: async () => {}, mkdir: async () => {} } });
    const turns = [], spawned = [];
    const loader = createHeartbeatLoader({ resolver, aliveMs: 0, egptHome: h.home, platform: 'linux', spawn: (c) => { spawned.push(c); return fakeChild({}); }, dispatchTurn: async (t) => { turns.push(t); return { text: '' }; }, dispatchPost: async () => {}, io: { writeFile: async () => {}, mkdir: async () => {}, readFile: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } }, onLog: () => {} });
    loader.wrapRegistry(createHeartbeats()); await loader.collect(); await loader.activate({ stats: () => ({}) });
    loader.runNow(loader.beats()[0].id); await flush();
    expect(spawned).toEqual([]);
    expect(turns[0].prompt).toMatch(/no boxed runner wired/);
  });
});

describe('check: the record follows the beat', () => {
  it('rekey moves its rows with a renamed chat folder', async () => {
    const h = build({ seed: { [SEEN_REL]: { 'whatsapp/old:news': ['aaa'], 'whatsapp/other:news': ['bbb'] } } }); await h.start();
    const r = await h.loader.rekey('whatsapp/old', 'whatsapp/new');
    expect(h.seenFile()).toEqual({ 'whatsapp/new:news': ['aaa'], 'whatsapp/other:news': ['bbb'] });
    expect(r.seen.before).toEqual({ 'whatsapp/old:news': ['aaa'], 'whatsapp/new:news': null });
  });

  it('deleting the beat in the app removes its record, and only its own', async () => {
    const h = build({ files: BEING_FILE, seed: { [SEEN_REL]: { 'whatsapp/other:news': ['bbb'] } } }); await h.start();
    await h.run('alpha\n');
    expect(Object.keys(h.seenFile()).sort()).toEqual([h.full, 'whatsapp/other:news'].sort());
    await h.loader.remove(h.view().id);
    expect(h.seenFile()).toEqual({ 'whatsapp/other:news': ['bbb'] });
  });
});

describe('check: invalid combinations are skipped and logged', () => {
  it.each([
    ['without agent', { frequency: '1h', command: undefined, check: CHECK }],
    ['with command:', { frequency: '1h', command: 'echo hi', check: CHECK }],
    ['with script_path:', { frequency: '1h', script_path: 'a.x.md', check: CHECK }],
    ['with agent: + script_path:', { frequency: '1h', agent: 'e', script_path: 'a.x.md', check: CHECK }],
    ['empty', { ...OPERATOR, check: '  ' }],
    ['a number', { ...OPERATOR, check: 5 }],
    ['a list', { ...OPERATOR, check: ['a'] }],
  ])('check: %s', async (_n, beat) => {
    const h = build({ beat }); await h.start();
    expect(h.view()).toBeUndefined();
    expect(h.logs.some((l) => l.startsWith(h.full) && /check/.test(l) && /skipped/.test(l))).toBe(true);
  });
});

describe('a beat without check: is unchanged', () => {
  it('fires the turn at once with its bare prompt and the announcement; no record, no check', async () => {
    const { check, ...plain } = OPERATOR;
    const h = build({ beat: plain }); await h.start();
    await h.run();
    expect(h.spawned).toEqual([]);
    expect(h.turns.map((t) => t.prompt)).toEqual(['Tell me what is new.']);
    expect(h.posts.map((p) => p.text)).toEqual(['🫀 news']);
    expect(h.seenFile()).toBeNull();
    expect(h.view().last.summary).toBe('told');
  });
});
