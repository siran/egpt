// secrets/<node_name>/: the one path function, the fallback to the old flat folder, the page's managed/ with its history,
// names that are never secrets, and what Syncthing is told to share. Temp dirs only; fake names and values.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { secretPath, secretsDir, secretsNode, readSecret, writeSecret, saveSecret, listSecrets, secretHistory, getSecret, renameSecret, pageDir, homeFile, secretsStignore, nodeFolderOf } from '../src/secrets.mjs';

let home;
const put = (p, text = 'v\n') => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); };
const node = (name = 'kg') => put(join(home, 'config', 'config.yaml'), `node_name: ${name}\n`);
const quiet = { log: () => {} };
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'egpt-sbn-')); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('the one path', () => {
  it('a node\'s own file is secrets/<node_name>/<name>; the page\'s is secrets/<node_name>/managed/<name>', () => {
    node();
    expect(secretPath(home, 'a.token')).toBe(join(home, 'secrets', 'kg', 'a.token'));
    expect(pageDir(home)).toBe(join(home, 'secrets', 'kg', 'managed'));
    writeSecret(home, 'remote-beings/x.token', 'val');
    expect(readFileSync(join(home, 'secrets', 'kg', 'remote-beings', 'x.token'), 'utf8')).toBe('val\n');
  });

  it('no node_name yet (a fresh home, a setup script before the config): the old flat folder, as before', () => {
    expect(secretPath(home, 'a.token')).toBe(join(home, 'secrets', 'a.token'));
    expect(secretsNode(home)).toBeNull();
  });

  it('the node name is cleaned: "Leo Mac" is leo-mac; a name the layout uses (managed) or Windows cannot make (con) is none', () => {
    node('Leo Mac');
    expect(secretsDir(home)).toBe(join(home, 'secrets', 'leo-mac'));
    for (const bad of ['managed', 'con', 'COM1']) { node(bad); writeFileSync(join(home, 'config', 'config.yaml'), `node_name: ${bad}\n# ${bad}\n`); expect(secretsNode(home)).toBeNull(); }
    expect(nodeFolderOf('nu')).toBe('nu');
  });

  it('a renamed node (node_name changed) follows the config at once, and finds nothing in the old name\'s folder: that folder is another node\'s now', () => {
    node('kg'); writeSecret(home, 'a.token', 'one');
    node('kgx'); writeFileSync(join(home, 'config', 'config.yaml'), 'node_name: kgx\n# renamed\n');
    expect(secretPath(home, 'a.token')).toBe(join(home, 'secrets', 'kgx', 'a.token'));
    expect(readSecret(home, 'a.token', quiet)).toMatchObject({ token: null, problem: 'missing' });
    expect(existsSync(join(home, 'secrets', 'kg', 'a.token'))).toBe(true);
  });

  it('a config that stops parsing keeps the last name', () => {
    node('kg'); expect(secretsNode(home)).toBe('kg');
    writeFileSync(join(home, 'config', 'config.yaml'), 'node_name: [unclosed\n  - x: : :\n');
    expect(secretsNode(home)).toBe('kg');
  });
});

describe('reading: new place first, the old flat places until migrated', () => {
  it('order: secrets/<node>/<name>, <node>/managed/<name>, secrets/<name>, secrets/managed/<name>', () => {
    node();
    put(join(home, 'secrets', 'managed', 't'), 'old-managed\n');
    expect(readSecret(home, 't', quiet).token).toBe('old-managed');
    put(join(home, 'secrets', 't'), 'old-flat\n');
    expect(readSecret(home, 't', quiet).token).toBe('old-flat');
    put(join(home, 'secrets', 'kg', 'managed', 't'), 'new-managed\n');
    expect(readSecret(home, 't', quiet).token).toBe('new-managed');
    put(join(home, 'secrets', 'kg', 't'), 'new\n');
    expect(readSecret(home, 't', quiet)).toMatchObject({ token: 'new', path: join(home, 'secrets', 'kg', 't') });
  });

  it('the old place says so once per file, and the new place never says it', () => {
    node(); put(join(home, 'secrets', 't'), 'x\n');
    const lines = [];
    readSecret(home, 't', { log: (l) => lines.push(l) }); readSecret(home, 't', { log: (l) => lines.push(l) });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/\[secrets\] t: read from .*not in .*kg/);
    put(join(home, 'secrets', 'kg', 'u'), 'x\n');
    readSecret(home, 'u', { log: (l) => lines.push(l) });
    expect(lines).toHaveLength(1);
  });

  it('a folder named like the secret is not it: the next place is tried, and with none it is missing, not an error', () => {
    node(); mkdirSync(join(home, 'secrets', 'kg', 'github'), { recursive: true }); put(join(home, 'secrets', 'github'), 'flat\n');
    expect(readSecret(home, 'github', quiet).token).toBe('flat');
    rmSync(join(home, 'secrets', 'github'));
    expect(readSecret(home, 'github', quiet)).toMatchObject({ token: null, problem: 'missing' });
  });

  it('secrets/<node> being a file is a missing secret, not a crash', () => {
    node(); put(join(home, 'secrets', 'kg'), 'a file'); put(join(home, 'secrets', 'a'), 'flat\n');
    expect(readSecret(home, 'a', quiet).token).toBe('flat');
  });

  it('a conflict copy, a Syncthing temp name and a *.tmp-* file are never read as a secret, by name', () => {
    node();
    for (const n of ['a.sync-conflict-20261201-101500-ABCDEFG.token', '~syncthing~a.token.tmp', '.syncthing.a.token.tmp', 'a.token.tmp-123']) {
      put(join(home, 'secrets', 'kg', n), 'x\n');
      expect(readSecret(home, n, quiet)).toMatchObject({ token: null, problem: 'not a secret name' });
    }
  });

  it('a hand-written secrets/… path resolves to the new place when it is there, else stays as written; other paths are untouched', () => {
    node();
    put(join(home, 'secrets', 'remote-beings', 'x.token'), 'o');
    expect(homeFile(home, 'secrets/remote-beings/x.token')).toBe(join(home, 'secrets', 'remote-beings', 'x.token'));
    put(join(home, 'secrets', 'kg', 'remote-beings', 'x.token'), 'n');
    expect(homeFile(home, 'secrets/remote-beings/x.token')).toBe(join(home, 'secrets', 'kg', 'remote-beings', 'x.token'));
    expect(homeFile(home, 'config/other.token')).toBe(join(home, 'config', 'other.token'));
  });
});

describe('the secrets page: managed/ with its history, in the node\'s folder', () => {
  it('save, change and rename keep the values, .meta.json and .history/ under secrets/<node>/managed/ and list only real names', () => {
    node();
    let t = Date.parse('2026-12-19T10:00:00Z');
    const o = { now: () => (t += 1000), platform: 'win32', icacls: () => {} };
    saveSecret(home, 'k', 'v1', 'ana', o); saveSecret(home, 'k', 'v2', 'bo', o); saveSecret(home, 'k', 'v3', 'bo', { ...o, from: 'k' });
    renameSecret(home, 'k', 'k2', o);
    const m = join(home, 'secrets', 'kg', 'managed');
    expect(readFileSync(join(m, 'k2'), 'utf8')).toBe('v3\n');
    expect(existsSync(join(m, '.meta.json'))).toBe(true);
    expect(secretHistory(home, 'k2').map((h) => h.replaced_by)).toEqual(['bo', 'bo']);
    put(join(m, 'k2.sync-conflict-20261201-101500-ABCDEFG'), 'x\n'); put(join(m, 'z.tmp-9'), 'x\n');
    expect(listSecrets(home).map((s) => s.name)).toEqual(['k2']);
    expect(getSecret(home, 'k2.sync-conflict-20261201-101500-ABCDEFG')).toBeNull();
    expect(readdirSync(join(home, 'secrets'))).toEqual(['kg']);
  });

  it('a node file with the same name keeps the page from taking it, as before', () => {
    node(); put(join(home, 'secrets', 'kg', 'shell.token'), 'x\n');
    expect(() => saveSecret(home, 'shell.token', 'v', 'ana', { platform: 'win32', icacls: () => {} })).toThrow(/node's own files/);
  });

  it('the page\'s old managed folder is read by readSecret until it is moved', () => {
    node(); put(join(home, 'secrets', 'managed', 'gh'), 'tok\n');
    expect(readSecret(home, 'gh', quiet).token).toBe('tok');
  });
});

describe('what Syncthing shares of secrets/', () => {
  it('only each node\'s own folder; never a conflict copy or temp file; nothing else at the top (flat files, managed/, ssh/ stay out)', () => {
    const text = secretsStignore(['kg', 'nu', 'managed']);
    const lines = text.split('\n').filter((l) => l && !l.startsWith('//'));
    expect(lines).toEqual(['*.sync-conflict-*', '*.tmp-*', '.egpt-tmp-*', '!/kg', '!/kg/**', '!/nu', '!/nu/**', '*']);
  });
});

describe('POSIX modes of what egpt writes', () => {
  it.skipIf(process.platform === 'win32')('writeSecret: secrets/ and the node\'s folder 0700, the file 0600', async () => {
    const { statSync } = await import('node:fs');
    node(); writeSecret(home, 'a.token', 'v');
    expect(statSync(join(home, 'secrets')).mode & 0o777).toBe(0o700);
    expect(statSync(join(home, 'secrets', 'kg')).mode & 0o777).toBe(0o700);
    expect(statSync(join(home, 'secrets', 'kg', 'a.token')).mode & 0o777).toBe(0o600);
  });
});
