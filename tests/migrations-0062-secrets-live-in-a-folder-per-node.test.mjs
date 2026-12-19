// 0062 — secrets/<name> moves to secrets/<node_name>/<name>. A fake EGPT_HOME in a temp dir; fake names and values only.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, symlinkSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as mig from '../migrations/0062-secrets-live-in-a-folder-per-node.mjs';
import { runMigrations } from '../setup/migrate.mjs';
import { readSecret } from '../src/secrets.mjs';
import { readRemoteBeings } from '../src/spine/being-link.mjs';

let home;
const S = (...p) => join(home, 'secrets', ...p);
const put = (p, text = 'v') => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); };
const cfg = (text = 'node_name: kg\n') => put(join(home, 'config', 'config.yaml'), text);
const ctx = (over = {}) => ({ id: '0062', egptHome: home, platform: 'win32', container: false, log: () => {}, ...over });
const run = async (over) => { const p = await mig.plan(ctx(over)); if (!p.satisfied) await p.apply(); return p; };
const tree = (dir, rel = '') => readdirSync(join(dir, rel), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? tree(dir, join(rel, e.name)) : [join(rel, e.name).replace(/\\/g, '/')])).sort();
const canLink = (() => { const d = mkdtempSync(join(tmpdir(), 'egpt-lnk-')); try { writeFileSync(join(d, 'a'), 'x'); symlinkSync(join(d, 'a'), join(d, 'b')); return true; } catch { return false; } finally { rmSync(d, { recursive: true, force: true }); } })();

beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'egpt-0062-')); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('0062 — the move', () => {
  it('a file, a subfolder and the page\'s managed/ (with .meta.json and .history/) land under secrets/<node>/, the old ones gone', async () => {
    cfg();
    put(S('telegram-main.token'), 'tg'); put(S('remote-beings', 'x.token'), 'rb'); put(S('github', 'k'), 'gh');
    put(S('managed', 'api'), 'pg'); put(S('managed', '.meta.json'), '{}'); put(S('managed', '.history', 'api', '20261201T000000000Z'), '{}');
    await run();
    expect(tree(S('kg'))).toEqual(['github/k', 'managed/.history/api/20261201T000000000Z', 'managed/.meta.json', 'managed/api', 'remote-beings/x.token', 'telegram-main.token']);
    expect(readdirSync(S())).toEqual(['kg']);
    expect(readFileSync(S('kg', 'remote-beings', 'x.token'), 'utf8')).toBe('rb');
  });

  it('a re-run does nothing, and is satisfied', async () => {
    cfg(); put(S('a.token'), 'A'); put(S('d', 'b'), 'B');
    await run();
    const before = tree(S());
    const p = await mig.plan(ctx());
    expect(p.satisfied).toBe(true);
    expect(tree(S())).toEqual(before);
  });

  it('no secrets folder at all, or an empty one: satisfied, nothing made', async () => {
    cfg();
    expect((await mig.plan(ctx())).satisfied).toBe(true);
    expect(existsSync(S())).toBe(false);
    mkdirSync(S());
    expect((await mig.plan(ctx())).satisfied).toBe(true);
    expect(readdirSync(S())).toEqual([]);
  });

  it('a different file already in the new place REFUSES: nothing is overwritten and nothing moves', async () => {
    cfg(); put(S('a.token'), 'old'); put(S('b.token'), 'B'); put(S('kg', 'a.token'), 'new');
    await expect(mig.plan(ctx())).rejects.toThrow(/0062 refuses: .*different file for: a\.token/);
    expect(readFileSync(S('kg', 'a.token'), 'utf8')).toBe('new');
    expect(existsSync(S('b.token'))).toBe(true);
  });

  it('the same bytes already in the new place: the old copy is just removed', async () => {
    cfg(); put(S('a.token'), 'same'); put(S('kg', 'a.token'), 'same');
    await run();
    expect(tree(S())).toEqual(['kg/a.token']);
  });

  it('a target that appears between the plan and the apply stops it; the old file stays', async () => {
    cfg(); put(S('a.token'), 'A');
    const p = await mig.plan(ctx());
    put(S('kg', 'a.token'), 'appeared');
    await expect(p.apply()).rejects.toThrow(/appeared meanwhile/);
    expect(readFileSync(S('a.token'), 'utf8')).toBe('A');
    expect(readFileSync(S('kg', 'a.token'), 'utf8')).toBe('appeared');
  });

  it('another node\'s folder (a sync.nodes name), Syncthing\'s entries and conflict copies are not touched', async () => {
    cfg('node_name: kg\nsync: { enabled: true, nodes: { kg: null, nu: null } }\n');
    put(S('nu', 'a.token'), 'theirs'); put(S('.stfolder', 'x'), ''); put(S('.stignore'), '*'); put(S('a.sync-conflict-20261201-000000-ABC.token'), 'c');
    put(S('mine.token'), 'M');
    await run();
    expect(tree(S())).toEqual(['.stfolder/x', '.stignore', 'a.sync-conflict-20261201-000000-ABC.token', 'kg/mine.token', 'nu/a.token']);
  });

  it('a node name that is not a safe folder name is cleaned, so Leo Mac is secrets/leo-mac/', async () => {
    cfg('node_name: Leo Mac\n'); put(S('a.token'), 'A');
    await run();
    expect(tree(S())).toEqual(['leo-mac/a.token']);
  });

  it('refuses with something to move and no node_name, a reserved one, or a FILE where the folder goes', async () => {
    put(S('a.token'), 'A');
    cfg('x: 1\n');
    await expect(mig.plan(ctx())).rejects.toThrow(/no node_name/);
    cfg('node_name: managed\n');
    await expect(mig.plan(ctx())).rejects.toThrow(/cleans to "managed"/);
    cfg('node_name: kg\n'); put(S('kg'), 'a file named like the node');
    await expect(mig.plan(ctx())).rejects.toThrow(/secrets\/kg is a file/);
    expect(readFileSync(S('a.token'), 'utf8')).toBe('A');
  });

  it('in a container the names its scripts read at the old path stay; elsewhere they move', async () => {
    cfg(); put(S('ssh', 'authorized_keys'), 'k'); put(S('vnc.password'), 'pw'); put(S('claude-oauth.token'), 'c'); put(S('a.token'), 'A');
    await run({ container: true });
    expect(tree(S())).toEqual(['claude-oauth.token', 'kg/a.token', 'ssh/authorized_keys', 'vnc.password']);
    expect((await mig.plan(ctx({ container: true }))).satisfied).toBe(true);
    await run({ container: false });
    expect(tree(S())).toEqual(['kg/a.token', 'kg/claude-oauth.token', 'kg/ssh/authorized_keys', 'kg/vnc.password']);
  });

  it.skipIf(!canLink)('off Windows a moved top-level file leaves a link at its old path; a folder does not', async () => {
    cfg(); put(S('a.token'), 'A'); put(S('d', 'b'), 'B');
    await run({ platform: 'linux' });
    expect(lstatSync(S('a.token')).isSymbolicLink()).toBe(true);
    expect(readFileSync(S('a.token'), 'utf8')).toBe('A');
    expect(existsSync(S('d'))).toBe(false);
    expect((await mig.plan(ctx({ platform: 'linux' }))).satisfied).toBe(true);
  });
});

describe('0062 — what keeps working', () => {
  it('a hand-written token_file: secrets/remote-beings/x.token is read before and after, the config text untouched', async () => {
    const secret = 'r'.repeat(40);
    cfg('node_name: kg\nremote_beings:\n  ekg: { being: b, surface: telegram, slug: S, token_file: secrets/remote-beings/x.token }\n');
    put(S('remote-beings', 'x.token'), secret);
    const conf = { remote_beings: { ekg: { being: 'b', surface: 'telegram', slug: 'S', token_file: 'secrets/remote-beings/x.token' } } };
    expect(readRemoteBeings(conf, { home }).map((r) => r.secret)).toEqual([secret]);
    const text = readFileSync(join(home, 'config', 'config.yaml'), 'utf8');
    const p = await run();
    expect(p.changes.join()).toMatch(/token_file keeps its text/);
    expect(readRemoteBeings(conf, { home }).map((r) => r.secret)).toEqual([secret]);
    expect(existsSync(S('remote-beings'))).toBe(false);
    expect(readFileSync(join(home, 'config', 'config.yaml'), 'utf8')).toBe(text);
  });

  it('a node that has not migrated still finds its token, and one that has finds it in the new place', async () => {
    cfg(); put(S('telegram-main.token'), 'tok\n');
    const lines = [];
    const before = readSecret(home, 'telegram-main.token', { log: (l) => lines.push(l) });
    expect(before).toMatchObject({ token: 'tok', path: S('telegram-main.token') });
    expect(lines).toHaveLength(1);
    await run();
    expect(readSecret(home, 'telegram-main.token', { log: (l) => lines.push(l) })).toMatchObject({ token: 'tok', path: S('kg', 'telegram-main.token') });
  });

  it('through the runner: applied, recorded, and a second run changes nothing', async () => {
    cfg(); put(S('a.token'), 'A');
    const dir = join(home, 'only'), file = '0062-secrets-live-in-a-folder-per-node';
    put(join(dir, `${file}.mjs`), `export * from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, '..', 'migrations', `${file}.mjs`)).href)};\n`);
    const run = () => runMigrations({ dir, egptHome: home, elevated: false, platform: 'win32', log: () => {}, ctx: { repo: join(home, 'repo'), container: false } });
    await run();
    expect(tree(S())).toEqual(['kg/a.token']);
    expect(Object.keys(JSON.parse(readFileSync(join(home, 'state', 'migrations-applied.json'), 'utf8')))).toContain('0062-secrets-live-in-a-folder-per-node');
    await run();
    expect(tree(S())).toEqual(['kg/a.token']);
  });
});
