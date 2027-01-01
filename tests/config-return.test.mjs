// config-return.test.mjs — a saved text the node does not start with is taken back (src/spine/config-return.mjs): the
// rule on files in a temp folder, and one real boot() that refuses the saved config and goes on with the earlier one.
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const _HOME = vi.hoisted(() => {
  const dir = `${process.env.TEMP || process.env.TMP || process.env.TMPDIR || '/tmp'}/egpt-config-return-home`;
  process.env.EGPT_HOME = dir;
  return dir;
});
import { createConfigReturn, textHash } from '../src/spine/config-return.mjs';

const GOOD = 'node_name: kg\nagents: {}\n', NEW = 'node_name: kg\nagents: {}\ntheme: dark\n';
let dir, file, conv, lines;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'egpt-config-return-'));
  file = join(dir, 'config.yaml'); conv = join(dir, 'conversations.yaml'); lines = [];
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const start = () => {
  const r = createConfigReturn({ files: { config: file, conversations: conv }, stateFile: join(dir, 'state', 'config-edit.json'), now: () => Date.UTC(2020, 0, 1), log: (m) => lines.push(m) });
  r.start();
  return r;
};
// A save as app-config does it: the old kept, the mark, the new in place.
const save = (text = NEW, { name = 'config', proven = true } = {}) => {
  const at = name === 'config' ? file : conv, backup = `${at}.bak-app-20200101T000000`;
  writeFileSync(backup, readFileSync(at, 'utf8'));
  createConfigReturn({ files: { config: file, conversations: conv }, stateFile: join(dir, 'state', 'config-edit.json') }).saving(name, { backup, hash: textHash(text), proven });
  writeFileSync(at, text);
};
const now = (at = file) => readFileSync(at, 'utf8');
const rejected = () => readdirSync(dir).filter((f) => f.includes('.rejected-'));

describe('the start after a text save', () => {
  beforeEach(() => writeFileSync(file, GOOD));

  it('a healthy start keeps the file and drops the mark', () => {
    save();
    start().healthy();
    for (let i = 0; i < 4; i++) start();
    expect(now()).toBe(NEW);
    expect(rejected()).toEqual([]);
  });

  it('one interrupted start changes nothing: the next one, healthy, keeps the file', () => {
    save();
    start();
    const second = start();
    expect([now(), second.back]).toEqual([NEW, []]);
    second.healthy();
    start(); start(); start();
    expect(now()).toBe(NEW);
  });

  it('after two starts that never got there, the third puts the earlier file back and keeps the saved one', () => {
    save();
    start(); start();
    const third = start();
    expect(now()).toBe(GOOD);
    expect(rejected()).toHaveLength(1);
    expect(now(join(dir, rejected()[0]))).toBe(NEW);
    expect(third.back).toEqual([{ file: 'config.yaml', kept: rejected()[0] }]);
    expect(third.returned('config')).toMatchObject({ kept: rejected()[0] });
    expect(lines.join('\n')).toContain('the earlier version is back');
    expect(start().back).toEqual([]);
  });

  it('a file boot refuses goes back in the same start', () => {
    save();
    const r = start();
    expect(r.trying('config')).toBe(true);
    expect(r.refused('config')).toBe(true);
    expect(now()).toBe(GOOD);
    expect(r.refused('config')).toBe(false);
  });

  it('a file changed by hand since is never touched', () => {
    save();
    start(); start();
    writeFileSync(file, 'by: hand\n');
    const r = start();
    expect([now(), r.trying('config'), rejected()]).toEqual(['by: hand\n', false, []]);
  });

  it('over changes no start has run, the return is to the file the node last started with', () => {
    start().healthy();
    writeFileSync(file, 'node_name: unproven\n');
    save(NEW, { proven: false });
    start(); start(); start();
    expect(now()).toBe(GOOD);
  });

  it('conversations.yaml the same, and a save made while the node runs is not cleared by this run\'s healthy', () => {
    writeFileSync(conv, 'contacts: {}\n');
    const running = start();
    save('contacts: { a: {} }\n', { name: 'conversations' });
    running.healthy();
    start(); start(); start();
    expect(now(conv)).toBe('contacts: {}\n');
  });

  it('a missing backup is said and the mark dropped; a state file cut short is no mark', () => {
    save();
    rmSync(`${file}.bak-app-20200101T000000`);
    start(); start(); start();
    expect(now()).toBe(NEW);
    expect(lines.join('\n')).toContain('could not put the earlier version back');
    writeFileSync(join(dir, 'state', 'config-edit.json'), '{"fil');
    expect(start().back).toEqual([]);
  });
});

describe('boot()', () => {
  afterAll(() => { delete process.env.EGPT_HOME; rmSync(_HOME, { recursive: true, force: true }); });

  it('a saved config it refuses is taken back before the node goes on, and the start ends healthy', async () => {
    const { boot } = await import('../src/spine/boot.mjs');
    const config = join(_HOME, 'config', 'config.yaml'), state = join(_HOME, 'state', 'config-edit.json');
    mkdirSync(join(_HOME, 'config'), { recursive: true });
    mkdirSync(join(_HOME, 'state'), { recursive: true });
    const good = 'node_name: kg\nagents:\n  egpt: { configuration: egpt, handles: [e] }\n', bad = 'node_name: kg\n';
    writeFileSync(`${config}.bak-app-20200101T000000`, good);
    writeFileSync(config, bad);
    writeFileSync(state, JSON.stringify({ files: { config: { backup: `${config}.bak-app-20200101T000000`, hash: textHash(bad), tries: 0 } } }));
    const said = [];
    vi.stubEnv('BEEPER_ACCESS_TOKEN', '');
    const app = await boot({ startBridge: async () => ({ async send() { return { ok: true }; }, startStreamMessage: () => ({ update() {}, async finish() {} }), stop() {} }), cliHost: null, ingest: false, tickMs: 0, log: { line: (m) => said.push(m) } });
    try {
      expect(app.cfg.agents.egpt.configuration).toBe('egpt');
      expect(readFileSync(config, 'utf8')).toBe(good);
      expect(readFileSync(`${config}.good`, 'utf8')).toBe(good);
      expect(existsSync(state) && JSON.parse(readFileSync(state, 'utf8')).files).toEqual({});
      expect(said.join('\n')).toContain('the earlier version is back');
    } finally { await app.stop(); vi.unstubAllEnvs(); }
  });
});
