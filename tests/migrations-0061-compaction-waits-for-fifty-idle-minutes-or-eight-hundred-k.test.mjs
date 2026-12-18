// 0061 - node compaction: idle_after 50m, ratio and critical_ratio 0.80; lower overrides only listed.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as YAML from 'yaml';
import { plan } from '../migrations/0061-compaction-waits-for-fifty-idle-minutes-or-eight-hundred-k.mjs';
import { listMigrations, MIGRATIONS_DIR } from '../setup/migrate.mjs';

let root, egptHome, logs;
const path = (n = 'config.yaml') => join(egptHome, 'config', n);
const ctx = () => ({
  id: '0061', egptHome, platform: 'win32', dryRun: false, log: (l) => logs.push(l),
  backup: (p) => { const b = `${p}.bak-0061-test`; writeFileSync(b, readFileSync(p)); return b; },
});
const put = (text, n = 'config.yaml') => { mkdirSync(join(egptHome, 'config'), { recursive: true }); writeFileSync(path(n), text); };
const read = (n = 'config.yaml') => readFileSync(path(n), 'utf8');
const apply = async () => { const p = await plan(ctx()); await p.apply?.(); return p; };
const NEW = { idle_after: '50m', ratio: 0.8, critical_ratio: 0.8 };

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'egpt-0061-')); egptHome = join(root, '.egpt'); logs = []; });
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('0061 - compaction waits for 50 idle minutes or 800k', () => {
  it('is registered, with a unique number', () => {
    expect(listMigrations(MIGRATIONS_DIR).map((m) => m.id)).toContain('0061-compaction-waits-for-fifty-idle-minutes-or-eight-hundred-k');
  });

  it('block absent: creates it with all three keys', async () => {
    put('node_name: nu\nchrome:\n  idle_minutes: 30\n');
    await apply();
    expect(YAML.parse(read())).toEqual({ node_name: 'nu', chrome: { idle_minutes: 30 }, compaction: NEW });
  });

  for (const [ratio, critical] of [[0.85, 0.9], [0.2, 0.25]]) {
    it(`old values ${ratio}/${critical}: both go to 0.80, other keys and comments stay, CRLF kept`, async () => {
      put(`node_name: kg # mine\r\ncompaction:\r\n  enabled: true\r\n  ratio: ${ratio} # thin\r\n  critical_ratio: ${critical}\r\n  cooling_ms: 600000\r\nother: 1\r\n`);
      await apply();
      const out = read();
      expect(YAML.parse(out)).toEqual({ node_name: 'kg', compaction: { enabled: true, cooling_ms: 600000, ...NEW }, other: 1 });
      expect(out).toContain('node_name: kg # mine');
      expect(out).not.toMatch(/[^\r]\n/);
    });
  }

  it('ratio set, critical_ratio absent: only the missing key is inserted', async () => {
    put('compaction:\n  ratio: 0.2\n');
    await apply();
    expect(YAML.parse(read()).compaction).toEqual(NEW);
  });

  it('flow block: values replaced and missing keys added inside the braces', async () => {
    put('compaction: { enabled: true, ratio: 0.2 }   # mine\nother: 1\n');
    await apply();
    expect(YAML.parse(read())).toEqual({ compaction: { enabled: true, ...NEW }, other: 1 });
    expect(read()).toContain('# mine');
  });

  it('idle_after already set: left alone, whatever the value', async () => {
    put('compaction:\n  idle_after: 2h\n  ratio: 0.3\n');
    await apply();
    expect(YAML.parse(read()).compaction).toEqual({ idle_after: '2h', ratio: 0.8, critical_ratio: 0.8 });
  });

  it('idempotent: a second run is satisfied and changes nothing', async () => {
    put('compaction:\n  ratio: 0.2\n  critical_ratio: 0.25\n');
    await apply();
    const once = read();
    expect((await plan(ctx())).satisfied).toBe(true);
    expect(read()).toBe(once);
  });

  it('overrides below 0.80 are listed, never rewritten; equal or higher ones are not listed', async () => {
    put('compaction:\n  ratio: 0.2\nagents:\n  wren:\n    conversation_defaults:\n      compaction:\n        ratio: 0.5\n');
    const rooms = 'rooms:\n  room/a:\n    agents:\n      e:\n        compaction: { ratio: 0.8, critical_ratio: 0.6 }\n';
    const convs = 'contacts:\n  wa:\n    x:\n      compaction:\n        ratio: "400k"\n';
    put(rooms, 'rooms.yaml'); put(convs, 'conversations.yaml');
    const p = await apply();
    const text = p.changes.join('\n');
    expect(text).toMatch(/config\.yaml: agents\.wren\.conversation_defaults\.compaction\.ratio = 0\.5/);
    expect(text).toMatch(/rooms\.yaml: rooms\.room\/a\.agents\.e\.compaction\.critical_ratio = 0\.6/);
    expect(text).toMatch(/conversations\.yaml: contacts\.wa\.x\.compaction\.ratio = "400k"/);
    expect(text).not.toMatch(/compaction\.ratio = 0\.8/);
    expect(logs.filter((l) => /below 0\.8/.test(l))).toHaveLength(3);
    expect(read('rooms.yaml')).toBe(rooms);
    expect(read('conversations.yaml')).toBe(convs);
    expect(YAML.parse(read()).agents.wren.conversation_defaults.compaction.ratio).toBe(0.5);
  });

  it('refuses a missing config.yaml and a compaction: that is not a mapping', async () => {
    await expect(plan(ctx())).rejects.toThrow(/refuses/);
    put('compaction: 3\n');
    await expect(plan(ctx())).rejects.toThrow(/not a mapping/);
  });
});
