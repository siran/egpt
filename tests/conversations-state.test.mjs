// tests/conversations-state.test.mjs — pure-logic tests for the
// per-contact YAML registry. No fs IO touched: parse/serialize +
// upsert + migration all run in-memory.

import { describe, it, expect } from 'vitest';
import { mkdtemp, rm, writeFile, readFile, readdir, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join, dirname, basename } from 'node:path';
import * as YAML from 'yaml';
import { EGPT_HOME } from '../src/egpt-home.mjs';
import { setRoomNode, Room } from '../src/room-core.mjs';
import {
  emptyState,
  sanitizeSlug,
  findContactByJid,
  findContactsByName,
  ensureContact,
  conversationPathOf,
  homeDirMsys,
  toMsysPath,
  statsPath,
  statsDir,
  contactStatsPath,
  sanitizeStatKey,
  unsanitizeStatKey,
  sanitizeStatName,
  mergeNameHistory,
  resolveStatFilename,
  appendThreadStat,
  mergeStats,
  mergeThreadIntoStats,
  mergeMemberIntoStats,
  mergeContactIntoStats,
  recordMemberStat,
  recentContacts,
  slugDir,
  slugTranscriptPath,
  rollTranscript,
  stampThreadId,
  seedIdentityLayers,
  skeletonIdentityFiles,
  readIdentityFeed,
  fillCardPlaceholders,
  isPlaceholderSlug,
  patchContact,
  aliasContact,
  dropContact,
  aliasTargetOf,
  getContact,
  recordThread,
  getBeing,
  migrateJsonToYaml,
  parse,
  serialize,
  nowIsoString,
  isoFromMs,
  residentsOf,
  readState,
  writeState,
} from '../src/conversations-state.mjs';
setRoomNode('kg');   // this node's file names (boot sets it from node_name)

const WA = 'whatsapp';
const TG = 'telegram';

describe('emptyState / sanitizeSlug basics', () => {
  it('emptyState() has no contacts', () => {
    expect(emptyState()).toEqual({ contacts: {} });
  });
  it('sanitizeSlug keeps path-friendly chars, substitutes only Windows-illegal ones', () => {
    // accents + spaces + parens + @ + & + ! are all legal on Windows → kept
    expect(sanitizeSlug('Tío Jesús Muestra')).toBe('Tío Jesús Muestra');
    expect(sanitizeSlug('+1 (555) 010-0001')).toBe('+1 (555) 010-0001');
    expect(sanitizeSlug('10000000000011@lid')).toBe('10000000000011@lid');
    expect(sanitizeSlug('  hello world!  ')).toBe('hello world!');   // trimmed, '!' kept
    // Windows-illegal chars (: / \ < > " | ? *) collapse to a single space
    expect(sanitizeSlug('premise-driven: bitcoin & evolution')).toBe('premise-driven bitcoin & evolution');
    expect(sanitizeSlug('a/b\\c:d')).toBe('a b c d');
    expect(sanitizeSlug('')).toBe('');
  });
  it('sanitizeSlug enforces the Windows trailing-dot/space + reserved-name rules', () => {
    expect(sanitizeSlug('weird name.')).toBe('weird name');   // no trailing dot
    expect(sanitizeSlug('CON')).toBe('CON_');                  // reserved device name
    expect(sanitizeSlug('nul')).toBe('nul_');
    expect(sanitizeSlug('...')).toBe('');                      // dots-only → empty
  });
  it('sanitizeSlug is idempotent on an already-clean slug', () => {
    for (const s of ['morgan-2606101622', 'Tío Jesús Muestra', '+1 (555) 010-0001', 'a b c d']) {
      expect(sanitizeSlug(s)).toBe(s);
    }
  });
});

// ── the /fork ALIAS model (operator 2026-10-01): a second chatId pointing at ONE conversation ──
describe('aliasContact / aliasTargetOf / dropContact + the ensureContact alias guard', () => {
  const C = '!chatC';
  const FORK = '!chatFork';
  // C is a real conversation with E holding a thread; FORK is aliased to C (what /fork writes).
  function seeded() {
    let st = ensureContact(emptyState(), WA, C, { pushedName: 'Proyecto X' }).state;
    st = recordThread(st, WA, C, 'thread-1', '2026-10-01T00:00:00Z', 'e');
    const primaryJid = getContact(st, WA, C).jid;
    st = aliasContact(st, WA, FORK, primaryJid);
    return { st, primaryJid };
  }

  it('aliasContact writes a pure { aliasOf } entry; getContact + aliasTargetOf resolve it', () => {
    const { st, primaryJid } = seeded();
    expect(st.contacts[WA][FORK]).toEqual({ aliasOf: primaryJid });   // nothing but aliasOf
    expect(aliasTargetOf(st, WA, FORK)).toBe(primaryJid);
    expect(aliasTargetOf(st, WA, C)).toBe(null);                      // a primary is not an alias
    // both chat ids resolve to the SAME canonical folder + the SAME being thread
    expect(getContact(st, WA, FORK).slug).toBe(getContact(st, WA, C).slug);
    expect(getBeing(st, WA, FORK, 'e').threadId).toBe('thread-1');
  });

  // REPRODUCE-FIRST: a message in the fork group carries the GROUP's own name. Without the guard,
  // ensureContact would apply it to the aliased PRIMARY — renaming/re-slugging the original
  // conversation's folder, flapping it between the two names. The alias must never rename its primary.
  it('a fork-group message resolves to the ORIGINAL and NEVER renames the primary', () => {
    const { st } = seeded();
    const beforeSlug = getContact(st, WA, C).slug;
    const beforeName = st.contacts[WA][getContact(st, WA, C).jid].pushedName;
    // the fork group is seen with ITS OWN title (what the bridge stamps on the group)
    const r = ensureContact(st, WA, FORK, { pushedName: 'egpt fork Proyecto X', slugHint: 'egpt fork Proyecto X' });
    expect(r.renamedFrom).toBe(null);                                 // no rename side-effect
    expect(r.renamedTo).toBe(null);
    const primary = getContact(r.state, WA, C);
    expect(primary.slug).toBe(beforeSlug);                            // folder unchanged
    expect(r.state.contacts[WA][primary.jid].pushedName).toBe(beforeName);   // name unchanged
    expect(r.slug).toBe(beforeSlug);                                  // the fork resolves TO the original
  });

  it('dropContact removes the fork alias (what /end does), leaving the primary intact', () => {
    const { st } = seeded();
    const after = dropContact(st, WA, FORK);
    expect(after.contacts[WA][FORK]).toBeUndefined();
    expect(aliasTargetOf(after, WA, FORK)).toBe(null);
    expect(getContact(after, WA, C).slug).toBeTruthy();               // primary still there
  });
});

describe('ensureContact — surface-aware, new contact, multi-JID merge', () => {
  it('creates a fresh contact under the named surface', () => {
    const s0 = emptyState();
    const jid = '10000000000011@lid';
    const { state, jid: primary, slug, entry, isNew, surface } = ensureContact(s0, WA, jid, {
      pushedName: 'Diego Pruéba (Kilo)',
      slugHint: 'diego',
    });
    expect(isNew).toBe(true);
    expect(surface).toBe(WA);
    expect(primary).toBe(jid);
    // slug follows the TITLE (pushedName), path-safe — accents/spaces/parens kept
    expect(slug).toBe('Diego Pruéba (Kilo)');
    expect(entry.slug).toBe(slug);
    // The per-conversation `personality` key is RETIRED (operator 2026-07-02) — a fresh
    // contact is NOT seeded with one; the identity feed is a property of the agent type.
    expect('personality' in entry).toBe(false);
    // SLIM shape (operator 2026-07-02): lifecycle timestamps live in stats.yaml now, so a
    // fresh entry carries NO firstSeenAt/threadCreatedAt/identityInjectedAt — but DOES carry
    // the relocatable pointer (home_dir + home-relative conversation_path).
    expect('firstSeenAt' in entry).toBe(false);
    expect('threadCreatedAt' in entry).toBe(false);
    expect('identityInjectedAt' in entry).toBe(false);
    expect(entry.home_dir).toBe(homeDirMsys());
    expect(entry.conversation_path).toBe(conversationPathOf(WA, slug));
    expect(entry.pushedName).toBe('Diego Pruéba (Kilo)');
    expect(entry.jids).toBeUndefined();
    expect(state.contacts[WA][jid]).toEqual(entry);
  });

  it('a second JID with matching slugHint becomes an alias within the same surface', () => {
    let s = emptyState();
    const r1 = ensureContact(s, WA, '10000000000011@lid', { pushedName: 'Diego Pruéba (Kilo)', slugHint: 'diego' });
    s = r1.state;
    // same person's 2nd JID, seconds later, carries the same title → alias
    const r2 = ensureContact(s, WA, '15550100006@s.whatsapp.net', { pushedName: 'Diego Pruéba (Kilo)', slugHint: 'diego', firstSeenOf: () => Date.now() });
    expect(r2.slug).toBe(r1.slug);
    expect(r2.jid).toBe(r1.jid);
    expect(r2.isNew).toBe(false);
    expect(r2.state.contacts[WA]['15550100006@s.whatsapp.net']).toEqual({ aliasOf: r1.jid });
  });

  it('same JID under different surfaces is independent', () => {
    let s = emptyState();
    const r1 = ensureContact(s, WA, '100000001', { slugHint: 'an-wa' });
    s = r1.state;
    const r2 = ensureContact(s, TG, '100000001', { slugHint: 'an-tg' });
    expect(r1.slug).not.toBe(r2.slug);
    expect(r2.state.contacts[WA]['100000001'].slug).toBe('an-wa');
    expect(r2.state.contacts[TG]['100000001'].slug).toBe('an-tg');
  });

  it('re-encountering a known JID with a new name re-slugs to the current name (not frozen)', () => {
    let s = emptyState();
    const r1 = ensureContact(s, WA, '10000000000011@lid', { pushedName: '', slugHint: 'diego' });
    s = r1.state;
    const r2 = ensureContact(s, WA, '10000000000011@lid', { pushedName: 'Diego Pruéba (Kilo)' });
    expect(r2.jid).toBe(r1.jid);
    expect(r2.isNew).toBe(false);
    expect(r2.changed).toBe(true);
    expect(r2.entry.pushedName).toBe('Diego Pruéba (Kilo)');
    // slug tracks the current name. A rename does NOT
    // reset the thread (operator ruling: a rename is the SAME conversation under a
    // new name), and there is no FLAT threadId slot to reset either way — creation
    // stopped minting it (2026-07-26); a thread lives in `entry[<being>].threadId`.
    expect(r2.renamedFrom).toBe(r1.slug);
    expect(r2.slug).toBe('Diego Pruéba (Kilo)');
    expect(r2.state.contacts[WA]['10000000000011@lid']).not.toHaveProperty('threadId');
  });

  it('falls back to a `contact` slug when no slugHint or pushedName', () => {
    const s = emptyState();
    const jid = '15550100006@s.whatsapp.net';
    const r = ensureContact(s, WA, jid, {});
    expect(r.slug).toBe('contact');
    expect(r.state.contacts[WA][jid].slug).toBe(r.slug);
  });

  it('aliasOf resolves through findContactByJid', () => {
    let s = emptyState();
    const r1 = ensureContact(s, WA, '10000000000011@lid', { slugHint: 'diego' });
    s = aliasContact(r1.state, WA, '15550100006@s.whatsapp.net', '10000000000011@lid');
    expect(findContactByJid(s, WA, '10000000000011@lid')).toBe(r1.slug);
    expect(findContactByJid(s, WA, '15550100006@s.whatsapp.net')).toBe(r1.slug);
  });

  it('ensureContact accepts a brand-new surface (surfaces are open, no whitelist)', () => {
    const r = ensureContact(emptyState(), 'martian-radio', '1@lid', { slugHint: 'x' });
    expect(r.surface).toBe('martian-radio');
  });

  it('ensureContact rejects a path-unsafe surface', () => {
    expect(() => ensureContact(emptyState(), '../../evil', '1@lid', {}))
      .toThrow(/unsafe surface/);
    expect(() => ensureContact(emptyState(), 'a/b', '1@lid', {}))
      .toThrow(/unsafe surface/);
  });

  it('IGNORES ctx.personality on new contact creation (key retired; signature stays compatible)', () => {
    // Legacy spine callers still PASS ctx.personality — it must be silently ignored, never
    // throw, and never seed a `personality` on the new entry (operator 2026-07-02).
    const r = ensureContact(emptyState(), WA, '10000000000012@lid', {
      pushedName: 'self', slugHint: 'self', personality: 'system',
    });
    expect('personality' in r.entry).toBe(false);
  });

  it('a known title produces a named slug, not a placeholder', () => {
    const r = ensureContact(emptyState(), WA, '!room:beeper.local', { pushedName: 'morgan', slugHint: 'morgan' });
    expect(r.slug).toBe('morgan');
    expect(isPlaceholderSlug(r.slug)).toBe(false);
  });
});

describe('conversation_path (stored) backfill', () => {
  it('conversationPathOf is home-relative, includes the profile + surface, basename = slug', () => {
    // The stored path now includes the PROFILE dir (operator 2026-07-02: `.egpt-secondary/conversations/…`)
    // and is relative to home_dir — a relocatable pointer. Asserted structurally so it holds
    // whatever EGPT_HOME the suite runs under.
    const p = conversationPathOf(WA, 'diego-2606101647');
    expect(p.endsWith('/conversations/whatsapp/diego-2606101647')).toBe(true);
    expect(p.split('/').pop()).toBe('diego-2606101647');
    expect(p.startsWith('/')).toBe(false);                    // home-relative, not absolute
    expect(/^[A-Za-z]:/.test(p)).toBe(false);                 // …and not a bare drive path
    expect(conversationPathOf(TG, 'jay-2605200416').endsWith('/conversations/telegram/jay-2605200416')).toBe(true);
  });

  it('stores home_dir + a home-relative conversation_path on a fresh contact', () => {
    const r = ensureContact(emptyState(), WA, '!room:beeper.local', { pushedName: 'morgan', slugHint: 'morgan' });
    expect(r.entry.conversation_path).toBe(conversationPathOf(WA, r.slug));
    expect(r.entry.conversation_path).toMatch(/\/conversations\/whatsapp\/morgan$/);
    expect(r.entry.home_dir).toBe(homeDirMsys());
  });

  it('backfills conversation_path on a legacy entry that lacks it (threadCwd is retired — never written)', () => {
    // legacy shape: a started thread but no conversation_path
    const s = { contacts: { [WA]: { '111@s.whatsapp.net': {
      slug: 'Mom', threadId: 'sess-mom', pushedName: 'Mom',
    } } } };
    const r = ensureContact(s, WA, '111@s.whatsapp.net', { pushedName: 'Mom' });
    expect(r.changed).toBe(true);
    expect(r.entry.conversation_path).toBe(conversationPathOf(WA, 'Mom'));
    expect('threadCwd' in r.entry).toBe(false);   // retired 2026-07-02 — no v2 writer
  });

  it('is stable — a second pass with everything already set makes no change', () => {
    const r1 = ensureContact(emptyState(), WA, '!room:beeper.local', { pushedName: 'morgan' });
    const r2 = ensureContact(r1.state, WA, '!room:beeper.local', { pushedName: 'morgan' });
    expect(r2.changed).toBe(false);
  });

  it('a rename updates conversation_path to the new slug', () => {
    const r1 = ensureContact(emptyState(), WA, '10000000000011@lid', { pushedName: '', slugHint: 'diego' });
    const r2 = ensureContact(r1.state, WA, '10000000000011@lid', { pushedName: 'Diego Pruéba' });
    expect(r2.renamedTo).toBeTruthy();
    expect(r2.entry.conversation_path).toBe(conversationPathOf(WA, r2.slug));
    expect('threadCwd' in r2.entry).toBe(false);   // never written by the rename either
  });
});

describe('recentContacts — was the /e browser list (that wizard is retired; function is unused dead code now)', () => {
  const mk = () => {
    let s = emptyState();
    s = ensureContact(s, WA, '1@s', { pushedName: 'Alice' }).state;
    s = ensureContact(s, WA, '2@s', { pushedName: 'Bob' }).state;
    s = ensureContact(s, TG, '3', { pushedName: 'Carol' }).state;
    // an alias must NOT appear as its own row
    s = aliasContact(s, WA, '1b@lid', '1@s');
    return s;
  };

  it('returns primaries newest-first by recencyOf, capped at limit, skipping aliases', () => {
    const s = mk();
    const rank = { 'Alice': 30, 'Bob': 10, 'Carol': 20 };
    const recencyOf = (_surface, _slug, entry) => rank[entry.pushedName] ?? 0;
    const out = recentContacts(s, { limit: 10, recencyOf });
    expect(out.map((r) => r.pushedName)).toEqual(['Alice', 'Carol', 'Bob']);   // 30, 20, 10
    expect(out.every((r) => !r.entry.aliasOf)).toBe(true);
    expect(out).toHaveLength(3);   // alias collapsed into Alice's primary
  });

  it('honors the limit', () => {
    const s = mk();
    const recencyOf = (_s, _sl, e) => ({ Alice: 30, Bob: 10, Carol: 20 })[e.pushedName] ?? 0;
    expect(recentContacts(s, { limit: 2, recencyOf }).map((r) => r.pushedName)).toEqual(['Alice', 'Carol']);
  });

  it('no recencyOf → stable (all 0), still returns primaries', () => {
    expect(recentContacts(mk(), { limit: 10 })).toHaveLength(3);
  });

  it('offset paginates (next page)', () => {
    const s = mk();
    const recencyOf = (_s, _sl, e) => ({ Alice: 30, Bob: 10, Carol: 20 })[e.pushedName] ?? 0;
    expect(recentContacts(s, { limit: 2, offset: 0, recencyOf }).map((r) => r.pushedName)).toEqual(['Alice', 'Carol']);
    expect(recentContacts(s, { limit: 2, offset: 2, recencyOf }).map((r) => r.pushedName)).toEqual(['Bob']);
    expect(recentContacts(s, { limit: 2, offset: 4, recencyOf })).toHaveLength(0);
  });

  it('includes a brand-new surface bucket (surfaces are open, no whitelist)', () => {
    const s = ensureContact(emptyState(), 'googlevoice', '1@gv', { pushedName: 'Gv' }).state;
    expect(recentContacts(s, { limit: 10 }).map((r) => r.surface)).toEqual(['googlevoice']);
  });

  it('skips an unmigrated legacy top-level bucket (a JID key, not a surface)', () => {
    // pre-migration shape: contacts: { '<jid>@lid': {...} } — not surface-nested.
    const s = { contacts: { '111@lid': { slug: 'legacy', pushedName: 'Legacy' } } };
    expect(recentContacts(s, { limit: 10 })).toHaveLength(0);
  });
});

describe('surfaces are open — path-segment safety (no whitelist)', () => {
  it('slugDir accepts a brand-new surface and buckets it under its own name', () => {
    const dir = slugDir('googlevoice', 'someone-2607271200').replace(/\\/g, '/');
    expect(dir).toMatch(/\/conversations\/googlevoice\/someone-2607271200$/);
  });

  it('slugDir throws on a path-unsafe surface and cannot escape EGPT_HOME/conversations/', () => {
    expect(() => slugDir('../../evil', 'x')).toThrow(/unsafe surface/);
    expect(() => slugDir('a/b', 'x')).toThrow(/unsafe surface/);
  });
});

describe('isPlaceholderSlug — placeholder vs real names', () => {
  it('treats contact-<ts> / contact / empty as placeholders', () => {
    expect(isPlaceholderSlug('contact-2606101622')).toBe(true);
    expect(isPlaceholderSlug('contact')).toBe(true);
    expect(isPlaceholderSlug('')).toBe(true);
    expect(isPlaceholderSlug(null)).toBe(true);
  });
  it('treats real names (with or without suffix) as NOT placeholders', () => {
    expect(isPlaceholderSlug('morgan-2606101622')).toBe(false);
    expect(isPlaceholderSlug('le_moi-2605211521')).toBe(false);
    expect(isPlaceholderSlug('morgan')).toBe(false);
    // a base that merely CONTAINS 'contact' is real (only exact 'contact' is the fallback)
    expect(isPlaceholderSlug('contactos-2605211521')).toBe(false);
  });
});

describe('ensureContact — self-heals a placeholder slug when the title resolves', () => {
  // The Morgan bug (operator 2026-06-14): a chat first seen before its Beeper
  // title resolved got slug 'contact'; later the title was known but the
  // slug stayed nameless forever because path-1 only refreshed pushedName.
  const ROOM = '!FakeRoomId0000000020:beeper.local';
  function placeholderState() {
    const r = ensureContact(emptyState(), WA, ROOM, {});   // no name → contact
    expect(r.slug).toBe('contact');
    // pretend a thread was already spawned at the placeholder cwd (persona = nested 'e')
    return { state: recordThread(r.state, WA, ROOM, 'thread-abc', undefined, 'e'), placeholderSlug: r.slug };
  }

  it('renames the slug to the resolved name', () => {
    const { state, placeholderSlug } = placeholderState();
    const r = ensureContact(state, WA, ROOM, { pushedName: 'morgan', slugHint: 'morgan' });
    expect(r.renamedFrom).toBe(placeholderSlug);
    expect(r.renamedTo).toBe('morgan');
    expect(r.slug).toBe('morgan');
    expect(r.changed).toBe(true);
    expect(isPlaceholderSlug(r.slug)).toBe(false);
    // the registry entry moved to the new slug; the nested thread SURVIVES the
    // rename (operator ruling: a rename is the SAME conversation under a new name).
    expect(r.state.contacts[WA][ROOM].slug).toBe('morgan');
    expect(r.state.contacts[WA][ROOM].agents.e.threadId).toBe('thread-abc');
  });

  it('does NOT re-slug a contact that already has a real name', () => {
    let s = ensureContact(emptyState(), WA, '10000000000013@lid', { pushedName: 'le moi', slugHint: 'le moi' }).state;
    const before = s.contacts[WA]['10000000000013@lid'].slug;
    const r = ensureContact(s, WA, '10000000000013@lid', { pushedName: 'le moi', slugHint: 'le moi' });
    expect(r.renamedFrom).toBe(null);
    expect(r.renamedTo).toBe(null);
    expect(r.slug).toBe(before);
  });

  it('leaves a placeholder alone while the name is still unknown', () => {
    const { state, placeholderSlug } = placeholderState();
    const r = ensureContact(state, WA, ROOM, {});   // still no name
    expect(r.renamedFrom).toBe(null);
    expect(r.slug).toBe(placeholderSlug);
    expect(isPlaceholderSlug(r.slug)).toBe(true);
  });

  it('does not collide onto an existing slug', () => {
    // another contact already holds morgan; the placeholder must not steal it
    const { state, placeholderSlug } = placeholderState();
    const withTaken = { ...state, contacts: { ...state.contacts, [WA]: { ...state.contacts[WA], '!other:beeper.local': { slug: 'morgan', personality: 'default' } } } };
    const r = ensureContact(withTaken, WA, ROOM, { pushedName: 'morgan', slugHint: 'morgan' });
    expect(r.renamedFrom).toBe(placeholderSlug);
    expect(r.renamedTo).toBe('morgan-000020');  // collision → the tail of its own id
  });

  it('tracks a RENAME of an already-named contact/group (not frozen)', () => {
    // morgan exists with a real name + a live thread; the contact/group is renamed.
    let s = ensureContact(emptyState(), WA, ROOM, { pushedName: 'morgan' }).state;
    s = recordThread(s, WA, ROOM, 'thread-xyz', undefined, 'e');
    const before = s.contacts[WA][ROOM].slug;            // morgan
    const r = ensureContact(s, WA, ROOM, { pushedName: 'Mauricio' });
    expect(r.renamedFrom).toBe(before);
    expect(r.renamedTo).toBe('Mauricio');
    expect(r.entry.pushedName).toBe('Mauricio');
    expect(r.state.contacts[WA][ROOM].agents.e.threadId).toBe('thread-xyz');   // the being's thread SURVIVES the rename (operator ruling)
  });

  it('no rename when the name is unchanged (anti-flap / idempotent)', () => {
    let s = ensureContact(emptyState(), WA, ROOM, { pushedName: 'Dario Ensayo' }).state;
    const before = s.contacts[WA][ROOM].slug;
    // re-encounter with the same title, plus a lowercase-dash slugHint that must
    // NOT cause a flap (rename is driven off pushedName only)
    const r = ensureContact(s, WA, ROOM, { pushedName: 'Dario Ensayo', slugHint: 'dario-ensayo' });
    expect(r.renamedFrom).toBe(null);
    expect(r.slug).toBe(before);
  });
});

describe('findContactByJid (surface-scoped)', () => {
  it('returns null for unknown JID', () => {
    expect(findContactByJid(emptyState(), WA, '0@lid')).toBe(null);
  });
  it('returns the slug for a JID with a primary entry, scoped to surface', () => {
    const s = {
      contacts: {
        whatsapp: {
          '10000000000011@lid':           { slug: 'diego', personality: 'default' },
          '15550100006@s.whatsapp.net':  { aliasOf: '10000000000011@lid' },
          '1@lid':                        { slug: 'bob', personality: 'default' },
        },
        telegram: {
          '100000001': { slug: 'an-tg', personality: 'system' },
        },
      },
    };
    expect(findContactByJid(s, WA, '10000000000011@lid')).toBe('diego');
    expect(findContactByJid(s, WA, '15550100006@s.whatsapp.net')).toBe('diego');
    expect(findContactByJid(s, WA, '1@lid')).toBe('bob');
    expect(findContactByJid(s, WA, '100000001')).toBe(null);          // TG-only
    expect(findContactByJid(s, TG, '100000001')).toBe('an-tg');
    expect(findContactByJid(s, TG, '10000000000011@lid')).toBe(null); // WA-only
  });
});

describe('patchContact + recordThread (surface-scoped)', () => {
  const baseState = () => ({
    contacts: { whatsapp: {
      'j': { slug: 'diego', personality: 'default', pushedName: 'D' },
    } },
  });
  it('patchContact accepts a JID key', () => {
    const s2 = patchContact(baseState(), WA, 'j', { personality: 'serious' });
    expect(s2.contacts[WA].j.personality).toBe('serious');
    expect(s2.contacts[WA].j.pushedName).toBe('D');
    expect(s2.contacts[WA].j.slug).toBe('diego');
  });
  it('patchContact accepts a slug for back-compat', () => {
    const s2 = patchContact(baseState(), WA, 'diego', { personality: 'joke' });
    expect(s2.contacts[WA].j.personality).toBe('joke');
  });
  it('patchContact resolves through aliasOf to primary', () => {
    const s = { contacts: { whatsapp: {
      'j': { slug: 'diego', personality: 'default' },
      'k': { aliasOf: 'j' },
    } } };
    const s2 = patchContact(s, WA, 'k', { personality: 'silent' });
    expect(s2.contacts[WA].j.personality).toBe('silent');
    expect(s2.contacts[WA].k).toEqual({ aliasOf: 'j' });
  });
  it('patchContact accepts a brand-new surface (surfaces are open, no whitelist)', () => {
    // 'mars' has no entry under it, so the lookup misses and the state passes through
    // unchanged (patchContact's documented no-op-on-miss behavior) — but critically it
    // does NOT throw "unknown surface" the way it used to.
    expect(patchContact(baseState(), 'mars', 'j', {})).toEqual(baseState());
  });
  it('patchContact rejects a path-unsafe surface', () => {
    expect(() => patchContact(baseState(), '../../evil', 'j', {}))
      .toThrow(/unsafe surface/);
    expect(() => patchContact(baseState(), 'a/b', 'j', {}))
      .toThrow(/unsafe surface/);
  });
  it('recordThread sets threadId + ISO timestamp in the being\'s agents block on the primary', () => {
    const s = { contacts: { whatsapp: { 'j': { slug: 'diego', personality: 'default' } } } };
    const s2 = recordThread(s, WA, 'j', 'thr-abc', '2026-05-19T18:34:00.000Z', 'e');
    expect(s2.contacts[WA].j.agents.e.threadId).toBe('thr-abc');
    expect(s2.contacts[WA].j.agents.e.threadCreatedAt).toBe('2026-05-19T18:34:00.000Z');
    expect(s2.contacts[WA].j.agents.e.identityInjectedAt).toBe('2026-05-19T18:34:00.000Z');
    expect(s2.contacts[WA].j.threadId).toBeUndefined();   // NO flat write
    expect(s2.contacts[WA].j.e).toBeUndefined();          // NO pre-phase-1 entry[<being>] write either
  });

  // being-aware recordThread: EVERY being (persona included, operator 2026-07-10) writes into
  // its OWN `agents.<being>` block (phase 1, 2026-08-14) — nothing is written flat, and nothing
  // is written directly on the entry outside agents: any more.
  const nestBase = () => ({ contacts: { whatsapp: { 'j': { slug: 'diego', personality: 'default', pushedName: 'D' } } } });
  it("the persona 'e' writes into agents.e (no flat thread fields, no legacy entry.e)", () => {
    const s = recordThread(nestBase(), WA, 'j', 'thr-e', '2026-05-19T18:34:00.000Z', 'e');
    expect(s.contacts[WA].j.agents.e.threadId).toBe('thr-e');
    expect(s.contacts[WA].j.threadId).toBeUndefined();
    expect(s.contacts[WA].j.e).toBeUndefined();
    expect(s.contacts[WA].j.agents.wren).toBeUndefined();
  });
  it('two beings each write their OWN agents block, side by side', () => {
    let s = recordThread(nestBase(), WA, 'j', 'thr-e', '2026-05-19T18:34:00.000Z', 'e');       // persona
    s = recordThread(s, WA, 'j', 'thr-wren', '2026-05-20T10:00:00.000Z', 'wren');              // wren
    expect(s.contacts[WA].j.agents.e.threadId).toBe('thr-e');                                  // persona intact
    expect(s.contacts[WA].j.agents.wren).toEqual({
      threadId: 'thr-wren', threadCreatedAt: '2026-05-20T10:00:00.000Z', identityInjectedAt: '2026-05-20T10:00:00.000Z',
    });
  });
  it('merges over an existing agents block (a stored mode survives a thread record)', () => {
    const s0 = { contacts: { whatsapp: { 'j': { slug: 'diego', agents: { wren: { mode: 'mention' } } } } } };
    const s = recordThread(s0, WA, 'j', 'thr-wren', '2026-05-20T10:00:00.000Z', 'wren');
    expect(s.contacts[WA].j.agents.wren).toEqual({
      mode: 'mention', threadId: 'thr-wren', threadCreatedAt: '2026-05-20T10:00:00.000Z', identityInjectedAt: '2026-05-20T10:00:00.000Z',
    });
  });
  it('residentsOf lists the sibling after an agents-block thread record', () => {
    let s = recordThread(nestBase(), WA, 'j', 'thr-e', '2026-05-19T18:34:00.000Z', 'e');
    s = recordThread(s, WA, 'j', 'thr-wren', '2026-05-20T10:00:00.000Z', 'wren');
    expect(residentsOf(s.contacts[WA].j)).toEqual(['e', 'wren']);
  });
  it('being-aware recordThread accepts a slug key too', () => {
    const s = recordThread(nestBase(), WA, 'diego', 'thr-wren', '2026-05-20T10:00:00.000Z', 'wren');
    expect(s.contacts[WA].j.agents.wren.threadId).toBe('thr-wren');
  });

  // Regression: root fields (system_thread, etc.) must survive contact
  // mutations. Earlier the rebuild `{ contacts: ... }` was dropping
  // system_thread on every non-system contact dispatch, wiping the
  // shared system-e memory. Caught by Codex review 2026-05-21.
  it('patchContact preserves root state fields (system_thread, etc.)', () => {
    const s = {
      system_thread: { threadId: 'sys-thr-xyz', threadCreatedAt: '2026-05-21T22:00:00.000Z' },
      contacts: { whatsapp: { 'j': { slug: 'diego', personality: 'default' } } },
    };
    const s2 = patchContact(s, WA, 'j', { personality: 'serious' });
    expect(s2.system_thread).toBeDefined();
    expect(s2.system_thread.threadId).toBe('sys-thr-xyz');
  });
  it('ensureContact preserves root state fields', () => {
    const s = {
      system_thread: { threadId: 'sys-thr-zzz' },
      _meta: { somethingElseAtRoot: true },
      contacts: { whatsapp: {} },
    };
    const r = ensureContact(s, WA, '99@lid', { slugHint: 'newguy' });
    expect(r.state.system_thread).toBeDefined();
    expect(r.state.system_thread.threadId).toBe('sys-thr-zzz');
    expect(r.state._meta).toEqual({ somethingElseAtRoot: true });
  });
});

describe('findContactsByName (cross-surface name search)', () => {
  const s = {
    contacts: {
      whatsapp: {
        '1@lid': { slug: 'diego-2605200133', pushedName: 'Diego Pruéba (Kilo)' },
        '2@lid': { aliasOf: '1@lid' },
        '3@lid': { slug: 'jorge-2605200419', pushedName: 'Jorge' },
      },
      telegram: {
        '100000001': { slug: 'an-self-2605211200', pushedName: 'An (TG)', personality: 'system' },
      },
    },
  };
  it('matches across all surfaces by default', () => {
    const r = findContactsByName(s, 'di');
    const slugs = r.map(x => x.slug);
    expect(slugs).toContain('diego-2605200133');
    expect(slugs.length).toBe(1);   // aliases excluded
  });
  it('returns surface in each result', () => {
    const r = findContactsByName(s, 'an');
    expect(r[0].surface).toBe(TG);
  });
  it('respects an explicit surface filter', () => {
    const r = findContactsByName(s, 'an', WA);
    expect(r).toEqual([]);                // no WA contact named 'an'
  });
  it('returns empty for empty / whitespace term', () => {
    expect(findContactsByName(s, '')).toEqual([]);
    expect(findContactsByName(s, '   ')).toEqual([]);
  });
});

describe('residentsOf — resident beings vs flat blocks', () => {
  // No implicit "e" is ever synthesized (operator 2026-07-10) — a caller threads the default
  // key itself. Residency is a POSITIVE test (2026-07-26): a key is a resident because its
  // block carries a BEING FIELD (mode / send_to_egpt / threadId / threadCreatedAt /
  // identityInjectedAt / readonly), not because it is absent from a hand-kept exclusion list.
  // So the dead flat slots need no special-casing at all: a flat scalar like `mode` can never
  // look like a being, and the pre-nested flat `readonly` BLOCK — {agent,type,model,effort,
  // allowed_tools} — carries no being field either. (It is ALSO purged from disk by
  // `_SLIM_DROP` on the entry's next write, see the YAML round-trip test below; that purge is
  // now belt-and-braces rather than the only thing standing between the live registry and a
  // phantom resident.)
  it('a legacy FLAT entry synthesizes no persona, and its dead readonly BLOCK is not a resident', () => {
    const entry = {
      slug: 'fam', pushedName: 'fam', mode: 'on',
      readonly: { brain: 'default', type: 'claude', model: null, effort: null, allowed_tools: 'all', personality: 'default' },
    };
    expect(residentsOf(entry)).toEqual([]);
    // getBeing is name-driven and validates nothing — asking for a being called 'readonly'
    // still resolves that block. residentsOf is what decides the block is not a being.
    expect(getBeing({ contacts: { whatsapp: { '!x': entry } } }, 'whatsapp', '!x', 'readonly').threadId).toBe(null);
  });

  // THE TRAP the positive test must not spring: a resident CREATED but never given a turn
  // carries almost nothing — the registry skeleton's documented block is literally
  // `threadId: null`, and `/agents auto <mode> <handle>` on a fresh chat writes only `mode`.
  // Testing for
  // the KEY (not a truthy value) is what keeps these residents; a predicate that wanted a
  // real thread id would silently drop the conversation from the compactor.
  it('a resident that has never had a turn is still a resident (threadId: null / mode alone)', () => {
    expect(residentsOf({ slug: 'fresh', egpt: { threadId: null } })).toEqual(['egpt']);
    expect(residentsOf({ slug: 'fresh', egpt: { mode: 'auto' } })).toEqual(['egpt']);
    expect(residentsOf({ slug: 'fresh', egpt: { readonly: { agent: 'egpt' } } })).toEqual(['egpt']);
  });
  it('nested being blocks ARE residents, in entry order (no implicit "e" prepended)', () => {
    const entry = { slug: 'fam', e: { mode: 'on' }, dora: { mode: 'on', readonly: { model: 'x' } } };
    expect(residentsOf(entry)).toEqual(['e', 'dora']);
  });

  // Regression (2026-07-26): `guard` is object-valued and was NOT in _FLAT_ENTRY_KEYS, so
  // any conversation carrying the per-conversation loop-breaker override listed a phantom
  // resident named "guard" — the exact trap `readonly` and `agents` are in that set for.
  // Found while documenting the option in config/skeletons/conversations.yaml: the skeleton
  // tells operators to set `guard:`, which armed it.
  it('an entry with a guard / loop_guard override lists no phantom resident', () => {
    const entry = {
      conversation_path: '.egpt/conversations/whatsapp/g-2606291919',
      home_dir: '/c/Users/user',
      posts_back_delay_ms: -1,
      guard: { turns: -1, window: 30 },
      loop_guard: { inbound: { turns: -1, window: 30 } },
      egpt: { mode: 'auto', threadId: 'x' },
    };
    expect(residentsOf(entry)).toEqual(['egpt']);
  });

  // REPRODUCE (2026-07-26) — verbatim from the LIVE registry (a WhatsApp group). Exclusion
  // -by-list cannot answer this: the entry still carries the pre-nested flat `readonly`
  // freeze (purged on WRITE by _SLIM_DROP since 28da494, but every entry written before that
  // still has it on disk), so the excluded-key list reports TWO residents — 'readonly', which
  // is not a being and never was, and the real one. The compactor then builds a target for a
  // resident that does not exist.
  it('the LIVE legacy shape (flat threadId + flat readonly + a nested being) has exactly ONE resident', () => {
    const entry = {
      conversation_path: '.egpt/conversations/whatsapp/some-group-2606291919',
      threadId: null,                                                       // dead flat slot
      readonly: { agent: 'egpt', type: 'ccode', model: 'sonnet', effort: 'high', allowed_tools: ['Read'] },
      home_dir: '/c/Users/user',
      egpt: {                                                               // THE REAL RESIDENT
        readonly: { agent: 'egpt', type: 'ccode', model: 'sonnet', effort: 'high', allowed_tools: ['Read'] },
        threadId: '1ef3663e-6ad9-4e99-a0d3-a2299f40f8fe',
      },
    };
    expect(residentsOf(entry)).toEqual(['egpt']);
  });
});

describe('YAML parse / serialize round-trip', () => {
  it('round-trips an empty state', () => {
    const s = emptyState();
    expect(parse(serialize(s))).toEqual(s);
  });
  it('round-trips a populated, multi-surface SLIM state (pushedName as comment, slug from path)', () => {
    // The on-disk shape is slim: pushedName rides as the jid-key inline comment, slug is derived
    // from conversation_path's basename, home_dir + conversation_path are stored. In-memory the
    // fields are all present (this is exactly what parse() re-hydrates).
    // A thread lives in the being's `agents.<name>` block (phase 1, operator 2026-08-14) — there
    // is no flat `threadId`, and no `entry[<being>]` block either any more, in the shape a
    // round-trip is stated on.
    const mk = (surface, slug, extra = {}) => ({
      slug,
      conversation_path: conversationPathOf(surface, slug),
      home_dir: homeDirMsys(),
      pushedName: '',
      ...extra,
    });
    const s = {
      system_thread: { threadId: 'sys-1', threadCreatedAt: '2026-05-21T22:00:00.000Z' },
      contacts: {
        whatsapp: {
          '10000000000011@lid': mk(WA, 'diego-2605200133', {
            agents: { egpt: { threadId: 'abc', mode: 'auto' } },
            pushedName: 'Diego Pruéba (Kilo) 😀 "kilo": #1',
          }),
          '15550100006@s.whatsapp.net': { aliasOf: '10000000000011@lid' },
        },
        telegram: {
          '100000001': mk(TG, 'an-self-2605211200', { pushedName: 'An' }),
        },
      },
    };
    expect(parse(serialize(s))).toEqual(s);
    // The comment carries the exact name; the derived slug is the path basename.
    expect(serialize(s)).toContain('# Diego Pruéba (Kilo) 😀 "kilo": #1');
  });

  // Reproduce (2026-07-26, extended phase 1 2026-08-14): the same corpse class as the flat
  // `readonly` below, and the one that made the operator distrust the registry. `_SLIM_DROP`
  // listed `readonly` but not `threadId`, so every entry written before the write was removed
  // from ensureContact kept its dead flat slot. Measured on the live file: 106 primary entries,
  // 92 with `threadId: null`, 14 with a real UUID that NOTHING reads. Phase 1 retires the
  // SECOND corpse class this same bug produced: the pre-phase-1 `entry[<being>]` block itself
  // (e.g. `entry.egpt`) is now equally dead — only `entry.agents.<being>` is read or kept.
  it('serialize purges a legacy flat `threadId`, AND a legacy entry[<being>] block — only agents.<being>.threadId survives', () => {
    const s = {
      contacts: { whatsapp: { j: {
        slug: 'fam-2605200133',
        conversation_path: conversationPathOf(WA, 'fam-2605200133'),
        home_dir: homeDirMsys(),
        pushedName: 'fam',
        threadId: 'DEAD-c0ffee-flat-id',                          // pre-nested corpse: read by nothing
        egpt: { mode: 'auto', threadId: 'DEAD-legacy-nested-id' },  // pre-phase-1 corpse: also read by nothing now
        agents: { egpt: { threadId: 'LIVE-1ef3663e-6ad9' } },      // the id that is actually live
      } } },
    };
    const text = serialize(s);
    expect(text).not.toContain('DEAD-c0ffee-flat-id');            // gone from disk
    expect(text).not.toContain('DEAD-legacy-nested-id');          // gone from disk
    expect((text.match(/threadId:/g) || []).length).toBe(1);      // only the agents.egpt line remains
    const back = parse(text).contacts.whatsapp.j;
    expect('threadId' in back).toBe(false);                       // dropped for good — parse never re-hydrates it
    expect(back.egpt).toBeUndefined();                            // the legacy entry[<being>] block is gone for good too
    expect(back.agents.egpt.threadId).toBe('LIVE-1ef3663e-6ad9');  // the live thread survives untouched
    expect(residentsOf(back)).toEqual(['egpt']);
  });

  // THE ARMED REFRESH MUST SURVIVE THE DISK (operator 2026-09-10). `/agents refresh <handle>`
  // arms an identity re-feed by writing `identityInjectedAt: null` into the being's block, and
  // getBeing distinguishes that EXPLICIT null from a merely absent key — so if serialize or
  // parse dropped null-valued keys the way they drop the legacy corpses above, a refresh would
  // confirm ✅ and then silently never happen. That is precisely the "eGPT may not lie about
  // what it did" failure, so it gets a lock rather than an assumption.
  it('an ARMED refresh (identityInjectedAt: null) survives serialize -> parse as an explicit null, not as an absent key', () => {
    const s = {
      contacts: { whatsapp: { j: {
        slug: 'diego-2605200133',
        conversation_path: conversationPathOf(WA, 'diego-2605200133'),
        home_dir: homeDirMsys(),
        pushedName: 'diego',
        agents: {
          e: { threadId: 'LIVE-thread', identityInjectedAt: null },   // armed by /agents refresh
          d: { threadId: 'OTHER-thread' },                            // never carried the key at all
        },
      } } },
    };
    const back = parse(serialize(s)).contacts.whatsapp.j;
    expect(Object.hasOwn(back.agents.e, 'identityInjectedAt')).toBe(true);
    expect(back.agents.e.identityInjectedAt).toBeNull();
    expect(getBeing(parse(serialize(s)), WA, 'j', 'e').identityRefreshArmed).toBe(true);
    // ...and the sibling that never had the key is NOT armed by its absence
    expect(Object.hasOwn(back.agents.d, 'identityInjectedAt')).toBe(false);
    expect(getBeing(parse(serialize(s)), WA, 'j', 'd').identityRefreshArmed).toBe(false);
  });

  // Reproduce (2026-07-26, extended phase 1 2026-08-14): the third corpse of the same class.
  // MEASURED on the live registry: of 106 entries, 10 carry a flat `mode`, and NOTHING reads
  // it. Phase 1 retires the pre-phase-1 `entry[<being>]` block (e.g. `entry.egpt`) the same way.
  it('serialize purges a legacy flat `mode`, AND a legacy entry[<being>] block — only agents.<being>.mode survives', () => {
    const s = {
      contacts: { whatsapp: { j: {
        slug: 'fam-2605200133',
        conversation_path: conversationPathOf(WA, 'fam-2605200133'),
        home_dir: homeDirMsys(),
        pushedName: 'fam',
        mode: 'mention-direct',                                    // pre-nested corpse: read by nothing
        egpt: { mode: 'off', threadId: 'DEAD-legacy-nested-id' },   // pre-phase-1 corpse: also read by nothing now
        agents: { egpt: { mode: 'auto', threadId: 'LIVE-1ef3663e-6ad9' } },  // the mode that is actually live
      } } },
    };
    const text = serialize(s);
    expect(text).not.toContain('mention-direct');                 // gone from disk
    expect((text.match(/mode:/g) || []).length).toBe(1);          // only the agents.egpt line remains
    const back = parse(text).contacts.whatsapp.j;
    expect('mode' in back).toBe(false);                           // dropped for good — parse never re-hydrates it
    expect(back.egpt).toBeUndefined();                            // the legacy entry[<being>] block is gone for good too
    expect(back.agents.egpt.mode).toBe('auto');                   // the live per-being mode survives
    expect(residentsOf(back)).toEqual(['egpt']);
  });

  it('serialize omits slug + lifecycle keys; parse re-derives them (the slim contract)', () => {
    const s = {
      contacts: { whatsapp: { j: {
        slug: 'diego-2605200133',
        conversation_path: conversationPathOf(WA, 'diego-2605200133'),
        home_dir: homeDirMsys(),
        threadId: 'abc',
        // These MUST NOT reach disk (they live in stats.yaml) — serialize drops them.
        firstSeenAt: '2026-05-20T01:33:00.000Z',
        threadCreatedAt: '2026-05-20T01:34:00.000Z',
        identityInjectedAt: '2026-05-20T01:34:00.000Z',
        pushedName: 'Diego',
      } } },
    };
    const text = serialize(s);
    expect(text).not.toContain('firstSeenAt');
    expect(text).not.toContain('threadCreatedAt');
    expect(text).not.toContain('identityInjectedAt');
    expect(text).not.toMatch(/^\s*slug:/m);      // no slug key on disk
    const back = parse(text).contacts.whatsapp.j;
    expect(back.slug).toBe('diego-2605200133');   // derived from conversation_path basename
    expect(back.pushedName).toBe('Diego');        // recovered from the key comment
    expect('firstSeenAt' in back).toBe(false);    // dropped for good (now a stats.yaml fact)
  });
  // Reproduce (2026-07-26, RETIRED further by phase 1, operator 2026-08-14): 50d7f40 removed
  // the pre-nested flat `readonly` from _FLAT_ENTRY_KEYS, correctly, and _SLIM_DROP purges it
  // from disk on every write. Phase 1 goes further: `readonly` is gone EVERYWHERE, not just at
  // the flat pre-nested slot — nothing ever freezes agent/type/model/effort/allowed_tools per
  // conversation any more, so the pre-phase-1 `entry[<being>].readonly` (one level deeper) is
  // now an equally dead corpse, purged along with the whole legacy `entry[<being>]` block.
  it('serialize purges a legacy flat `readonly` block, AND a legacy entry[<being>].readonly — nothing writes readonly any more', () => {
    const s = {
      contacts: { whatsapp: { j: {
        slug: 'fam-2605200133',
        conversation_path: conversationPathOf(WA, 'fam-2605200133'),
        home_dir: homeDirMsys(),
        pushedName: 'fam',
        // The pre-nested flat freeze — dead data, no reader left.
        readonly: { brain: 'default', type: 'claude', model: null, effort: null, allowed_tools: 'all', personality: 'default' },
        // The pre-phase-1 nested freeze, one level deeper — ALSO dead now: the whole
        // entry.e block is a legacy corpse and is purged along with it.
        e: { mode: 'on', threadId: 'DEAD-abc', readonly: { agent: 'egpt', type: 'ccode', model: 'sonnet', effort: 'high', allowed_tools: ['Read', 'Write'] } },
        // The ONLY surviving shape: agents.<being>, flat, carrying no readonly at all.
        agents: { e: { mode: 'on', threadId: 'LIVE-abc' } },
      } } },
    };
    const text = serialize(s);
    expect(text).not.toContain('readonly');    // dropped everywhere — nothing writes it any more
    expect(text).not.toContain('DEAD-abc');
    const back = parse(text).contacts.whatsapp.j;
    expect('readonly' in back).toBe(false);
    expect(back.e).toBeUndefined();            // the legacy entry[<being>] block is gone for good
    expect(back.agents.e).toEqual({ mode: 'on', threadId: 'LIVE-abc' });
    expect(residentsOf(back)).toEqual(['e']);
  });

  it('parse() of empty / garbage returns emptyState', () => {
    expect(parse('')).toEqual(emptyState());
    expect(parse(null)).toEqual(emptyState());
    expect(parse('   ')).toEqual(emptyState());
  });

  // ── THE COMMENT-SURVIVAL GATE (operator 2026-07-26) ──────────────────────
  // The ruling asked for every entry to carry the full option list COMMENTED OUT,
  // so configuring a conversation is a matter of uncommenting a line. That is only
  // safe if a hand-written comment inside an entry SURVIVES the spine's next write.
  // IT DOES NOT. serialize() does not round-trip the parsed Document — it builds a
  // BRAND-NEW `new YAML.Document(slimState)` from the plain JS object parse() handed
  // back, and a plain JS object carries no comments. The single exception is the
  // pushedName inline comment on the jid KEY, which survives only because parse()
  // explicitly re-hydrates it into `entry.pushedName` and serialize() explicitly
  // re-attaches it as `pair.key.comment`. Everything else is discarded on the first
  // state write (a mode flip, a new thread, a rename — anything).
  //
  // So: seeding a commented option template into registry entries is NOT viable. This
  // test locks that fact where it is decided. If someone makes serialize() a true
  // Document round-trip, this test goes red — read this note before "fixing" it, and
  // then re-open the seeding question, because it becomes possible.
  //
  // (Contrast: the per-conversation FOLDER config, conversations/<surface>/<slug>/
  // config.yaml, IS comment-preserving — Room._setConfigBlock in src/room-core.mjs
  // does parseDocument → setIn → String(doc). Comments are safe THERE, not here.)
  it('hand-written comments inside an entry do NOT survive a parse/serialize cycle (only the jid-key pushedName does)', () => {
    const authored = [
      'contacts:',
      '  whatsapp:',
      '    "10000000000011@lid": # Diego',
      '      conversation_path: .egpt/conversations/whatsapp/diego-2605200133',
      '      home_dir: /c/Users/user',
      '      # --- per-conversation options (uncomment to configure) ---',
      '      # transcribe: false     # default: true',
      '      loop_guard:',
      '        inbound:',
      '          turns: 40           # trailing note on a LIVE key',
      '',
    ].join('\n');

    const after = serialize(parse(authored));

    // the data is intact ...
    expect(parse(after).contacts.whatsapp['10000000000011@lid']).toMatchObject({
      conversation_path: '.egpt/conversations/whatsapp/diego-2605200133',
      home_dir: '/c/Users/user',
      loop_guard: { inbound: { turns: 40 } },
    });
    // ... and every authored comment is gone.
    expect(after).not.toContain('uncomment to configure');
    expect(after).not.toContain('transcribe');            // the commented-out option line, erased
    expect(after).not.toContain('default: true');
    expect(after).not.toContain('trailing note');         // even a note on a live key
    // The ONE comment that lives: pushedName, re-derived by the slim contract.
    expect(after).toContain('# Diego');
  });
});

describe('migrateJsonToYaml — legacy slug-keyed JSON (pre-surface)', () => {
  it('groups multiple JIDs with the same customName into one contact', () => {
    const json = {
      '10000000000011@lid':         { pushedName: 'Diego Pruéba (Kilo)', customName: 'diego' },
      '15550100006@s.whatsapp.net':{ pushedName: '',                    customName: 'diego' },
      '120363000000000009@g.us':    { pushedName: 'premise-driven: bitcoin & evolution', customName: '' },
    };
    const r = migrateJsonToYaml(json);
    expect(r.migrated).toBe(2);
    expect(r.jids).toBe(3);
    expect(r.state.contacts.diego.jids).toEqual([
      '10000000000011@lid',
      '15550100006@s.whatsapp.net',
    ]);
    expect(r.state.contacts.diego.pushedName).toBe('Diego Pruéba (Kilo)');
    expect(r.state.contacts['premise-driven bitcoin & evolution']).toBeTruthy();
  });
  it('preserves operator customNameSource flag', () => {
    const json = {
      '1@lid': { pushedName: 'X', customName: '', customNameSource: 'pushname' },
    };
    const r = migrateJsonToYaml(json);
    const onlyContact = Object.values(r.state.contacts)[0];
    expect(onlyContact.customNameSource).toBe('pushname');
  });
  it('returns null for non-object input', () => {
    expect(migrateJsonToYaml(null)).toBe(null);
    expect(migrateJsonToYaml('garbage')).toBe(null);
  });
});

describe('stats module + msys path helpers', () => {
  it('toMsysPath renders a Windows path msys-style, leaves posix/UNC alone', () => {
    expect(toMsysPath('C:\\Users\\user')).toBe('/c/Users/user');
    expect(toMsysPath('D:/work/x')).toBe('/d/work/x');
    expect(toMsysPath('/already/posix')).toBe('/already/posix');
  });
  it('homeDirMsys is the msys form of the user home', () => {
    expect(homeDirMsys().startsWith('/')).toBe(true);
    expect(toMsysPath(homeDirMsys())).toBe(homeDirMsys());   // already msys → idempotent
  });
  // contract 13.2
  it('statsPath resolves to the <chatId>.yaml fallback when no name is known (still OUTSIDE the conv dir)', async () => {
    // statsPath is an async RESOLVER now (filenames are human-readable). With no display name and
    // an empty in-memory fs, it falls back to the id-based base <chatId>.yaml — deterministic and
    // off the real fs.
    const noFs = { readdir: async () => [], existsSync: () => false, readFile: async () => { throw new Error('ENOENT'); } };
    expect(await statsPath('whatsapp', '!abc123', { io: noFs })).toBe(join(EGPT_HOME, 'state', 'stats', 'whatsapp', '!abc123.yaml'));
    expect(statsDir('whatsapp')).toBe(join(EGPT_HOME, 'state', 'stats', 'whatsapp'));
    // stats are spine-owned records → they must NOT sit inside the being's writable conv dir.
    expect(await statsPath('whatsapp', 'x-2606', { io: noFs })).not.toContain(slugDir('whatsapp', 'x-2606'));
  });

  it('sanitizeStatKey escapes Windows-illegal chars collision-free, leaves clean ids intact', () => {
    expect(sanitizeStatKey('10000000000011@lid')).toBe('10000000000011@lid');   // @ and digits are legal
    expect(sanitizeStatKey('@anaprueba:beeper.com')).toBe('@anaprueba~3abeeper.com');   // ':' -> ~3a
    // collision-safe: "a:b" and "a b" (which sanitizeSlug would fuse) stay distinct
    expect(sanitizeStatKey('a:b')).not.toBe(sanitizeStatKey('a b'));
    // a literal '~' is escaped FIRST so real input can't forge an escape sequence
    expect(sanitizeStatKey('a~b')).toBe('a~7eb');
    expect(sanitizeStatKey('a~3ab')).not.toBe(sanitizeStatKey('a:b'));   // "a~3ab" ≠ decode of "a:b"
  });

  it('unsanitizeStatKey round-trips sanitizeStatKey for ids with :, ~, /, and clean ids', () => {
    for (const id of ['@anaprueba:beeper.com', 'a~b', 'a/b:c', '10000000000011@lid', 'plainclean']) {
      expect(unsanitizeStatKey(sanitizeStatKey(id))).toBe(id);
    }
  });

  it('contactStatsPath resolves to the sanitized-sender-id fallback when no name is known', async () => {
    const noFs = { readdir: async () => [], existsSync: () => false, readFile: async () => { throw new Error('ENOENT'); } };
    expect(await contactStatsPath('whatsapp', '@anaprueba:beeper.com', { io: noFs }))
      .toBe(join(EGPT_HOME, 'state', 'stats', 'whatsapp', '@anaprueba~3abeeper.com.yaml'));
  });

  it('mergeStats fills absent scalars, unions threads by id, never clobbers', () => {
    const out = mergeStats(
      { name: 'Keep', threads: [{ id: 'a' }] },
      { name: 'Ignore', first_seen: 'FS', threads: [{ id: 'a' }, { id: 'b' }] },
    );
    expect(out.name).toBe('Keep');               // existing scalar wins
    expect(out.first_seen).toBe('FS');            // absent scalar filled
    expect(out.threads.map(t => t.id)).toEqual(['a', 'b']);   // 'a' not duplicated, 'b' appended
  });

  it('mergeThreadIntoStats appends a changed id, no-ops the same latest id', () => {
    const a = mergeThreadIntoStats({ threads: [{ id: 'T1' }] }, { id: 'T2', created: 'c' });
    expect(a.changed).toBe(true);
    expect(a.stats.threads.map(t => t.id)).toEqual(['T1', 'T2']);
    const b = mergeThreadIntoStats({ threads: [{ id: 'T2' }] }, { id: 'T2' });
    expect(b.changed).toBe(false);               // same latest id → no-op (mirror is idempotent)
  });

  it('appendThreadStat writes/updates stats.yaml through the injected io (branch history)', async () => {
    let written = null;
    const io = {
      readFile: async () => YAML.stringify({ name: 'N', threads: [{ id: 'T1', created: 'c1' }] }),
      writeFile: async (p, data) => { written = { p, data }; },
      mkdir: async () => {},
    };
    const dir = await mkdtemp(join(tmpdir(), 'egpt-appendstat-'));
    const wrote = await appendThreadStat('whatsapp', '!chat-2606', { id: 'T2', created: 'c2', identity_injected: 'c2' }, { io, statsDirOf: () => dir });
    expect(wrote).toBe(true);
    expect(written.p).toBe(join(dir, '!chat-2606.yaml'));   // file named <chatId>.yaml, in the injected dir
    const parsed = YAML.parse(written.data);
    expect(parsed.name).toBe('N');                             // existing content preserved
    expect(parsed.threads.map(t => t.id)).toEqual(['T1', 'T2']);   // old id stays, new appends
    expect(parsed.chat_id).toBe('!chat-2606');                 // self-identifying id stamped in the body
    expect(written.data.split('\n')[0]).not.toContain('<');    // honest header, no angle-bracket placeholder
    await rm(dir, { recursive: true, force: true });

    // same latest id → no write at all
    const io2 = { readFile: async () => YAML.stringify({ threads: [{ id: 'T2' }] }), writeFile: async () => { throw new Error('should not write'); }, mkdir: async () => {} };
    expect(await appendThreadStat('whatsapp', 'x-2606', { id: 'T2' }, { io: io2, statsDirOf: () => '/nope' })).toBe(false);
  });

  it('mergeMemberIntoStats increments count + bumps last_seen, no-ops on a falsy senderId', () => {
    const a = mergeMemberIntoStats({}, 'An', 'T1');
    expect(a.members).toEqual({ An: { count: 1, last_seen: 'T1' } });   // nameless write → NO name key
    const b = mergeMemberIntoStats(a, 'An', 'T2');
    expect(b.members.An).toEqual({ count: 2, last_seen: 'T2' });     // count++, last_seen bumped
    const c = mergeMemberIntoStats(b, 'Ron', 'T3');
    expect(c.members.An.count).toBe(2);                              // other members untouched
    expect(c.members.Ron).toEqual({ count: 1, last_seen: 'T3' });
    const same = { members: { An: { count: 5, last_seen: 'x' } } };
    expect(mergeMemberIntoStats(same, '', 'T4')).toBe(same);         // falsy senderId → unchanged (same ref)
    expect(mergeMemberIntoStats(same, null, 'T4')).toBe(same);
  });

  it('mergeMemberIntoStats: senderName sets/refreshes the member name (first in the entry), absent name keeps the prior one', () => {
    const a = mergeMemberIntoStats({}, '@x:beeper.com', 'T1', 'An');
    expect(a.members['@x:beeper.com']).toEqual({ name: 'An', count: 1, last_seen: 'T1' });
    expect(Object.keys(a.members['@x:beeper.com'])[0]).toBe('name');   // display field leads the entry
    const b = mergeMemberIntoStats(a, '@x:beeper.com', 'T2');          // nameless re-observation
    expect(b.members['@x:beeper.com']).toEqual({ name: 'An', count: 2, last_seen: 'T2' });   // prior name kept
    const c = mergeMemberIntoStats(b, '@x:beeper.com', 'T3', 'Andrés');
    expect(c.members['@x:beeper.com'].name).toBe('Andrés');            // present name → refreshed (no former_names per member)
    expect('former_names' in c.members['@x:beeper.com']).toBe(false);
  });

  it('mergeContactIntoStats bumps a flat count/last_seen, sets name only when present', () => {
    const a = mergeContactIntoStats({}, 'T1');
    expect(a).toEqual({ count: 1, last_seen: 'T1' });                    // fresh, no name given
    const b = mergeContactIntoStats(a, 'T2', 'Andy');
    expect(b).toEqual({ count: 2, last_seen: 'T2', name: 'Andy' });      // count++, last_seen bumped, name set
    const c = mergeContactIntoStats(b, 'T3');
    expect(c).toEqual({ count: 3, last_seen: 'T3', name: 'Andy' });      // absent name → prior name kept, never wiped
    const d = mergeContactIntoStats(c, 'T4', 'Andrés');
    expect(d.name).toBe('Andrés');                                       // present name → refreshed
  });

  it('recordMemberStat writes BOTH the per-chat and per-contact files; false (nothing touched) on a falsy senderId', async () => {
    const writes = new Map();
    const io = {
      readFile: async (p) => {
        // per-chat file has prior member content; the per-contact file starts fresh (ENOENT)
        if (String(p).endsWith('!chat-2606.yaml')) return YAML.stringify({ members: { An: { count: 1, last_seen: 'old' } } });
        throw new Error('ENOENT');
      },
      writeFile: async (p, data) => { writes.set(p, data); },
      mkdir: async () => {},
    };
    const dir = await mkdtemp(join(tmpdir(), 'egpt-memberstat-'));
    const wrote = await recordMemberStat('whatsapp', '!chat-2606', 'An', 'NEW', { io, statsDirOf: () => dir, senderName: 'Andy' });
    expect(wrote).toBe(true);                                            // return contract = the CHAT file write
    const chat = YAML.parse(writes.get(join(dir, '!chat-2606.yaml')));
    expect(chat.members.An).toEqual({ name: 'Andy', count: 2, last_seen: 'NEW' });   // counter bumped + senderName onto the member entry
    expect(chat.chat_id).toBe('!chat-2606');                            // self-identifying chat id stamped in the body
    const contact = YAML.parse(writes.get(join(dir, 'Andy.yaml')));      // per-contact file NAMED by the sender push name now
    expect(contact).toEqual({ sender_id: 'An', count: 1, last_seen: 'NEW', name: 'Andy' }); // flat rollup (fresh → 1), name from senderName, real sender id in body
    await rm(dir, { recursive: true, force: true });

    // falsy senderId → NEITHER file touched (throwing io proves it isn't called)
    const io2 = { readFile: async () => { throw new Error('should not read'); }, writeFile: async () => { throw new Error('should not write'); }, mkdir: async () => {} };
    expect(await recordMemberStat('whatsapp', '!chat-2606', '', 'NEW', { io: io2, statsDirOf: () => '/nope' })).toBe(false);
  });

  it('recordMemberStat omits name when the event carries none (never invents one)', async () => {
    const writes = new Map();
    const io = { readFile: async () => { throw new Error('ENOENT'); }, writeFile: async (p, data) => { writes.set(p, data); }, mkdir: async () => {} };
    const dir = await mkdtemp(join(tmpdir(), 'egpt-noname-'));
    await recordMemberStat('whatsapp', '!c', 'sid', 'T', { io, statsDirOf: () => dir });   // no senderName
    const contact = YAML.parse(writes.get(join(dir, 'sid.yaml')));
    expect(contact).toEqual({ sender_id: 'sid', count: 1, last_seen: 'T' });   // no name key at all
    expect('name' in contact).toBe(false);
    await rm(dir, { recursive: true, force: true });
  });

  it('recordMemberStat + appendThreadStat serialize on the same file — neither update is lost', async () => {
    // Both do a read-merge-write on the SAME per-chat file (<chatId>.yaml). The slow
    // read/write gap means an UN-serialized pair would each read {} and clobber the other;
    // serializeStatsWrite chains them so the second reads the first's write. Fire them
    // concurrently at one path.
    const store = new Map();
    const dir = join(tmpdir(), 'egpt-serial-stats');
    const fp = join(dir, 'serial.yaml');   // chatId 'serial' → serial.yaml
    const slow = () => new Promise((r) => setTimeout(r, 8));
    const io = {
      readFile: async (p) => { await slow(); if (!store.has(p)) throw new Error('ENOENT'); return store.get(p); },
      writeFile: async (p, data) => { await slow(); store.set(p, data); },
      mkdir: async () => {},
    };
    await Promise.all([
      recordMemberStat('whatsapp', 'serial', 'An', 'T', { io, statsDirOf: () => dir }),
      appendThreadStat('whatsapp', 'serial', { id: 'TH1', created: 'c' }, { io, statsDirOf: () => dir }),
    ]);
    const parsed = YAML.parse(store.get(fp));
    expect(parsed.members.An).toEqual({ count: 1, last_seen: 'T' });    // member write survived
    expect(parsed.threads.map((t) => t.id)).toEqual(['TH1']);           // thread write survived — no clobber
  });
});

describe('human-readable stats filenames (resolveStatFilename + name history)', () => {
  const norm = (p) => String(p).replace(/\\/g, '/');
  const DIR = '/stats/whatsapp';
  // A Map-backed fs with the FULL io surface resolveStatFilename needs (readFile/writeFile/
  // mkdir/readdir/existsSync/rename). Keys normalized to forward slashes so node's join
  // (backslashes on Windows) still hits them — same trick as port-stats-location.test.mjs.
  function memIo(seed = {}) {
    const files = new Map(Object.entries(seed).map(([k, v]) => [norm(k), v]));
    const io = {
      readFile: async (p) => { const k = norm(p); if (!files.has(k)) { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; } return files.get(k); },
      writeFile: async (p, d) => { files.set(norm(p), d); },
      mkdir: async () => {},
      rename: async (from, to) => { const f = norm(from), t = norm(to); if (files.has(f)) { files.set(t, files.get(f)); files.delete(f); } },
      existsSync: (p) => files.has(norm(p)),
      readdir: async (dir) => {
        const prefix = norm(dir).replace(/\/$/, '') + '/';
        const out = new Set();
        for (const k of files.keys()) { if (k.startsWith(prefix)) { const rest = k.slice(prefix.length); if (!rest.includes('/')) out.add(rest); } }
        return [...out];
      },
    };
    return { files, io };
  }
  const chatBody = (id, extra = {}) => YAML.stringify({ chat_id: id, ...extra });
  const has = (files, base) => files.has(`${DIR}/${base}`);
  const get = (files, base) => YAML.parse(files.get(`${DIR}/${base}`));

  // 1. sanitizer
  it('sanitizeStatName strips Windows-illegal chars, caps ~120 at a WORD BOUNDARY, empty/unknown → \'\' (id fallback)', () => {
    expect(sanitizeStatName('a/b:c*d?')).toBe('a b c d');          // illegal → space, collapsed, trimmed
    expect(sanitizeStatName('  Jorge Medina  ')).toBe('Jorge Medina');
    // real group names stay WHOLE now (the old 40 cap cut this one mid-word: '…esclavos del p')
    expect(sanitizeStatName('SPOILER ALERT Todos somos esclavos del placer'))
      .toBe('SPOILER ALERT Todos somos esclavos del placer');
    expect(sanitizeStatName('x'.repeat(60))).toBe('x'.repeat(60));  // fits the 120 cap → untouched
    // >120 with spaces → cut at the last word boundary at/before the cap, never mid-word
    const words = Array(30).fill('lorem ipsum').join(' ');          // 329 chars of 5-char words
    const capped = sanitizeStatName(words);
    expect(capped.length).toBeLessThanOrEqual(120);
    expect(words.startsWith(capped + ' ')).toBe(true);              // ends exactly at a word boundary
    // a single spaceless token longer than the cap falls back to a hard cut at 120
    expect(sanitizeStatName('y'.repeat(150))).toBe('y'.repeat(120));
    expect(sanitizeStatName('')).toBe('');                        // empty → caller falls back to the id base
    expect(sanitizeStatName(null)).toBe('');
    expect(sanitizeStatName(':::')).toBe('');                     // all-illegal → empty
  });

  // 2. known name creates <name>.yaml (no id suffix in the common case)
  it('a known-name resolve for a brand-new entity targets <name>.yaml (no id suffix)', async () => {
    const { io } = memIo();
    const r = await resolveStatFilename({ dir: DIR, idField: 'chat_id', id: '!x', name: 'Jorge Medina', io, rename: true });
    expect(norm(r.path)).toBe(`${DIR}/Jorge Medina.yaml`);
    expect(r.isNew).toBe(true);
    expect(r.renamedFrom).toBe(null);
  });

  // 3. name change → RENAME, data preserved, ONE former_names entry with the OLD name
  it('a chat name change RENAMES the file, preserves data, appends ONE former_names entry', async () => {
    const { files, io } = memIo();
    await recordMemberStat('whatsapp', '!c', '@s', 'T1', { io, statsDirOf: () => DIR, chatName: 'Old' });
    expect(has(files, 'Old.yaml')).toBe(true);
    await recordMemberStat('whatsapp', '!c', '@s', 'T2', { io, statsDirOf: () => DIR, chatName: 'New' });
    expect(has(files, 'Old.yaml')).toBe(false);                  // old basename gone from disk
    expect(has(files, 'New.yaml')).toBe(true);
    const doc = get(files, 'New.yaml');
    expect(doc.chat_id).toBe('!c');
    expect(doc.name).toBe('New');
    expect(doc.former_names).toEqual([{ name: 'Old', until: 'T2' }]);  // exactly one, the outgoing name
    expect(doc.members['@s']).toEqual({ count: 2, last_seen: 'T2' });  // prior data preserved + bumped
  });

  // 4. same-name rewrite → NO new former_names entry, no spurious rename
  it('re-observing the SAME chat name adds no former_names entry and does not rename', async () => {
    const { files, io } = memIo();
    await recordMemberStat('whatsapp', '!c', '@s', 'T1', { io, statsDirOf: () => DIR, chatName: 'Same' });
    await recordMemberStat('whatsapp', '!c', '@s', 'T2', { io, statsDirOf: () => DIR, chatName: 'Same' });
    const doc = get(files, 'Same.yaml');
    expect('former_names' in doc).toBe(false);                   // steady-state observation must not grow history
    expect(doc.members['@s'].count).toBe(2);
    expect([...files.keys()].filter((k) => k.endsWith('.yaml') && k.includes('/whatsapp/') && !k.includes('@s'))).toEqual([`${DIR}/Same.yaml`]);
  });

  // 5. A→B→A → two entries (A then B)
  it('mergeNameHistory A→B→A yields exactly two former_names entries (A then B)', () => {
    let s = { name: 'A' };
    s = { ...s, ...mergeNameHistory(s, 'B', 't1') };
    s = { ...s, ...mergeNameHistory(s, 'A', 't2') };
    expect(s.name).toBe('A');
    expect(s.former_names).toEqual([{ name: 'A', until: 't1' }, { name: 'B', until: 't2' }]);
  });

  // 6. cap ~20, oldest dropped on overflow
  it('mergeNameHistory caps former_names at 20, dropping the oldest', () => {
    let s = { name: 'n0' };
    for (let i = 1; i <= 25; i++) s = { ...s, ...mergeNameHistory(s, `n${i}`, `t${i}`) };
    expect(s.name).toBe('n25');
    expect(s.former_names.length).toBe(20);
    expect(s.former_names[0].name).toBe('n5');                   // n0..n4 dropped
    expect(s.former_names[19].name).toBe('n24');
  });

  // 7. reader resolution finds the file by body id regardless of basename
  it('resolve (read-only) finds the entity by body id even under a stale/manual basename', async () => {
    const { io } = memIo({ [`${DIR}/STALE.yaml`]: chatBody('!c', { name: 'Whatever', members: {} }) });
    const r = await resolveStatFilename({ dir: DIR, idField: 'chat_id', id: '!c', name: 'Whatever', io, rename: false });
    expect(norm(r.path)).toBe(`${DIR}/STALE.yaml`);             // located by body id, NOT renamed (read-only)
    expect(r.isNew).toBe(false);
    expect(r.renamedFrom).toBe(null);
  });

  // 8. same-name COLLISION → second entity disambiguated, no cross-contamination
  it('a same-name collision disambiguates the second entity with <name>-<id>.yaml, no data merged', async () => {
    const { files, io } = memIo({ [`${DIR}/Dupe.yaml`]: chatBody('!first', { members: { a: { count: 1 } } }) });
    const r = await resolveStatFilename({ dir: DIR, idField: 'chat_id', id: '!second', name: 'Dupe', io, rename: true });
    expect(norm(r.path)).toBe(`${DIR}/Dupe-!second.yaml`);
    expect(r.isNew).toBe(true);
    await io.writeFile(r.path, chatBody('!second', { members: { b: { count: 9 } } }));
    expect(get(files, 'Dupe.yaml')).toEqual({ chat_id: '!first', members: { a: { count: 1 } } });          // untouched
    expect(get(files, 'Dupe-!second.yaml')).toEqual({ chat_id: '!second', members: { b: { count: 9 } } });  // own body
  });

  // 9. stale-name rescan → rename to canonical, preserving data
  it('resolve renames a file living under a stale basename to its canonical name, preserving data', async () => {
    const { files, io } = memIo({ [`${DIR}/!old.yaml`]: chatBody('!old', { name: 'Nice', members: { a: { count: 3 } } }) });
    const r = await resolveStatFilename({ dir: DIR, idField: 'chat_id', id: '!old', name: 'Nice', io, rename: true });
    expect(norm(r.path)).toBe(`${DIR}/Nice.yaml`);
    expect(norm(r.renamedFrom)).toBe(`${DIR}/!old.yaml`);
    expect(has(files, '!old.yaml')).toBe(false);                // moved
    expect(get(files, 'Nice.yaml').members).toEqual({ a: { count: 3 } });   // data rode along
  });

  // 10. nameless-caller trap: never demote an already nicely-named file toward the id fallback
  it('a NAMELESS resolve locates a nicely-named file WITHOUT demoting it to the id base', async () => {
    const { files, io } = memIo({ [`${DIR}/Nice.yaml`]: chatBody('!x', { name: 'Nice', members: {} }) });
    const r = await resolveStatFilename({ dir: DIR, idField: 'chat_id', id: '!x', name: undefined, io, rename: true });
    expect(norm(r.path)).toBe(`${DIR}/Nice.yaml`);              // NOT demoted to !x.yaml
    expect(r.renamedFrom).toBe(null);
    expect(has(files, '!x.yaml')).toBe(false);
  });

  it('appendThreadStat (nameless) appends to an already-nicely-named chat file, never demoting it', async () => {
    const { files, io } = memIo({ [`${DIR}/Nice.yaml`]: chatBody('!x', { name: 'Nice', threads: [{ id: 'T1' }] }) });
    const wrote = await appendThreadStat('whatsapp', '!x', { id: 'T2', created: 'c2' }, { io, statsDirOf: () => DIR });
    expect(wrote).toBe(true);
    expect(has(files, '!x.yaml')).toBe(false);                  // NOT demoted to the id-only base
    const nice = get(files, 'Nice.yaml');
    expect(nice.threads.map((t) => t.id)).toEqual(['T1', 'T2']);  // appended in place under the human name
    expect(nice.name).toBe('Nice');                            // body name untouched by the nameless caller
  });
});

// THE TRANSCRIPT ROLL (operator 2026-07-25: "there must be a new transcript if thread-id
// changes"). The retiring thread keeps its own file under transcripts/<thread_id>.md and
// transcript.md restarts empty. Runs entirely on an injected in-memory fs — no profile touched.
describe('rollTranscript — a changed thread starts a new transcript', () => {
  const SURFACE = 'whatsapp', SLUG = 'roll-fixture';
  const src = slugTranscriptPath(SURFACE, SLUG);
  const now = () => Date.UTC(2026, 11, 12, 15, 30);   // archives are stamped with the roll's time: this node's (kg) zone, UTC here
  const archive = (n = null) => join(slugDir(SURFACE, SLUG), 'transcripts', `transcript.kg.2612121530${n ? `-${n}` : ''}.md`);
  const TEXT = ['---', 'name: Roll', 'chat_id: !room:beeper.com', 'surface: whatsapp', 'slug: roll-fixture',
    'thread_id: THREAD-A', 'persona: egpt', 'notes:', '---', '', 'hola', '', '[@e (14:05)]: hey', '', ''].join('\n');

  // path → text. rename MOVES the entry, so "byte-identical" is observable, not assumed.
  // readdir returns the IMMEDIATE children of a dir (keys one level below it) so rollTranscript's
  // side-room-alias enumeration stays fully in-memory; separators normalized so it holds on both OSes.
  const fakeFs = (files) => ({ files, io: {
    mkdir: async () => {},
    readFile: async (p) => { if (!(p in files)) { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; } return files[p]; },
    writeFile: async (p, d) => { files[p] = d; },
    rename: async (a, b) => { files[b] = files[a]; delete files[a]; },
    readdir: async (dir) => {
      const nd = (p) => p.replace(/\\/g, '/');
      const prefix = nd(dir).replace(/\/$/, '') + '/';
      const out = new Set();
      for (const k of Object.keys(files)) { const nk = nd(k); if (nk.startsWith(prefix)) { const rest = nk.slice(prefix.length); if (rest && !rest.includes('/')) out.add(rest); } }
      return [...out];
    },
  } });

  // contract 5.3
  it('moves transcript.md to transcripts/<thread_id>.md byte-identical, leaving a fresh one in its place', async () => {
    const fs = fakeFs({ [src]: TEXT });
    expect(await rollTranscript(SURFACE, SLUG, { io: fs.io, now })).toBe(archive());
    expect(fs.files[archive()]).toBe(TEXT);   // every byte, front matter included
    // The replacement carries the conversation's IDENTITY forward (who this transcript is
    // with) and drops only the retired thread — it is the same conversation, a new thread.
    // It cannot be left for the next append to write: the very next append is the fresh
    // turn's REPLY line, which writes no front matter, so a rename-only roll would leave
    // transcript.md un-stamped forever and it could never roll again.
    expect(fs.files[src]).toBe(['---', 'name: Roll', 'chat_id: !room:beeper.com', 'surface: whatsapp',
      'slug: roll-fixture', 'persona: egpt', 'notes:', '---', '', ''].join('\n'));
  });

  // THE GUARD (why it exists): if a turn throws before recordThread stores the new session, the
  // NEXT turn is fresh again. By then transcript.md is the NEW thread's — un-stamped. Rolling it
  // would shred the transcript that was just started, so an un-stamped file is a no-op.
  it('front matter with NO thread_id → no roll, nothing moved, nothing lost', async () => {
    const noId = ['---', 'name: Roll', 'surface: whatsapp', 'notes:', '---', '', 'hola', ''].join('\n');
    const fs = fakeFs({ [src]: noId });
    expect(await rollTranscript(SURFACE, SLUG, { io: fs.io, now })).toBe(null);
    expect(Object.keys(fs.files)).toEqual([src]);
    expect(fs.files[src]).toBe(noId);
  });

  it('no front matter at all / no transcript.md → no roll', async () => {
    const bare = fakeFs({ [src]: 'just turns, no block\n' });
    expect(await rollTranscript(SURFACE, SLUG, { io: bare.io })).toBe(null);
    expect(bare.files[src]).toBe('just turns, no block\n');
    const empty = fakeFs({});
    expect(await rollTranscript(SURFACE, SLUG, { io: empty.io })).toBe(null);
    expect(Object.keys(empty.files)).toEqual([]);
  });

  it('NEVER clobbers an existing archive — a taken name gets the next suffix', async () => {
    const fs = fakeFs({ [src]: TEXT, [archive()]: 'AN OLDER ARCHIVE' });
    expect(await rollTranscript(SURFACE, SLUG, { io: fs.io, now })).toBe(archive(2));
    expect(fs.files[archive()]).toBe('AN OLDER ARCHIVE');
    expect(fs.files[archive(2)]).toBe(TEXT);
  });

  it('is non-fatal: an fs failure returns null instead of throwing (a turn must not die for an archive)', async () => {
    const io = { mkdir: async () => {}, readFile: async () => TEXT, rename: async () => { throw new Error('EPERM'); } };
    expect(await rollTranscript(SURFACE, SLUG, { io })).toBe(null);
  });

  // REPRODUCE-FIRST (operator 2026-10-03, /join side-rooms): a /join side-room keeps its OWN
  // per-surface log transcript-<key>.md beside transcript.md in the SAME shared folder
  // (Room.transcriptPathFor). Those alias logs share the conversation's ONE thread, so a changed
  // thread must retire them too — before this change they were left behind. Each is archived beside
  // the main file as <thread_id>--<key>.md and reset the same way, keyed off the MAIN file's
  // thread_id (the alias logs here carry no front matter of their own). FAILS on the pre-change
  // mover (the alias archives never appear and the sources are untouched).
  it('ALSO rolls every side-room transcript-<key>.md alias log, keyed off the SAME thread_id', async () => {
    const room = Room.forChat(SURFACE, SLUG);
    const aliasA = room.transcriptPathFor('side-room-x');        // baseDir/transcript-side-room-x.md
    const aliasB = room.transcriptPathFor('otra-sala');          // baseDir/transcript-otra-sala.md
    const A_TEXT = ['[@e (10:00)]: side room hello', '', ''].join('\n');   // no front matter of its own
    const B_TEXT = ['[@e (11:00)]: hola otra sala', '', ''].join('\n');
    const fs = fakeFs({ [src]: TEXT, [aliasA]: A_TEXT, [aliasB]: B_TEXT });

    // the MAIN roll is byte-identical to today — same dest, same return value, same reset in place.
    expect(await rollTranscript(SURFACE, SLUG, { io: fs.io, now })).toBe(archive());
    expect(fs.files[archive()]).toBe(TEXT);
    expect(fs.files[src]).toBe(['---', 'name: Roll', 'chat_id: !room:beeper.com', 'surface: whatsapp',
      'slug: roll-fixture', 'persona: egpt', 'notes:', '---', '', ''].join('\n'));

    // EVERY alias log is archived beside the main file as <thread_id>--<key>.md, byte-identical,
    // and its source reset in place (old body gone), the same stamped shape the main reset uses.
    const aliasArchive = (key) => join(slugDir(SURFACE, SLUG), 'transcripts', `transcript-${key}.kg.2612121530.md`);
    const RESET = ['---', 'notes:', '---', '', ''].join('\n');   // renderFrontMatter({ thread_id: null })
    expect(fs.files[aliasArchive('side-room-x')]).toBe(A_TEXT);
    expect(fs.files[aliasArchive('otra-sala')]).toBe(B_TEXT);
    expect(fs.files[aliasA]).toBe(RESET);
    expect(fs.files[aliasB]).toBe(RESET);
    expect(fs.files[aliasA]).not.toContain('side room hello');
    expect(fs.files[aliasB]).not.toContain('hola otra sala');
  });

  // REGRESSION: with NO alias logs present, rollTranscript is exactly what it was — same dest,
  // same return value, the main reset in place, and NOTHING else created in the folder.
  it('with no alias logs present, behaves exactly as today — nothing extra touched', async () => {
    const fs = fakeFs({ [src]: TEXT });
    expect(await rollTranscript(SURFACE, SLUG, { io: fs.io, now })).toBe(archive());
    expect(fs.files[archive()]).toBe(TEXT);
    expect(fs.files[src]).toBe(['---', 'name: Roll', 'chat_id: !room:beeper.com', 'surface: whatsapp',
      'slug: roll-fixture', 'persona: egpt', 'notes:', '---', '', ''].join('\n'));
    expect(Object.keys(fs.files).sort()).toEqual([archive(), src].sort());   // no stray files
  });
});

// THE CAPABILITIES REFRESHER (operator 2026-07-26: "all skeleton files are copied on refresh
// thread"). Copy-if-missing alone meant an edited room template — 10-actions.md learning /ask —
// could never reach a conversation whose identity.d was seeded once, long ago. A refresh (the
// brainpool's fresh branch: a thread being instanced) re-copies; an ordinary turn does not.
// Runs on an injected io whose readFile always HITS, i.e. every layer is already seeded.
describe('seedIdentityLayers — a refresh re-copies the room template layers', () => {
  const SURFACE = 'whatsapp', SLUG = 'seed-fixture';
  const seeded = () => {
    const wrote = {};
    return { wrote, io: {
      mkdir: async () => {},
      readFile: async () => 'AN OLD COPY',        // the folder already holds a (stale) copy of every layer
      writeFile: async (p, d) => { wrote[p] = d; },
    } };
  };

  it('an ordinary turn rewrites a copy that differs from the card (the room follows the card)', async () => {
    const s = seeded();
    const wrote = await seedIdentityLayers(Room.forChat(SURFACE, SLUG), 'egpt', { io: s.io });
    expect(wrote).toContain('10-actions.md');
    expect(Object.entries(s.wrote).find(([p]) => p.endsWith('10-actions.md'))[1]).not.toBe('AN OLD COPY');
  });

  it('an ordinary turn leaves an identical copy alone: nothing written, nothing returned', async () => {
    const s = seeded();
    await seedIdentityLayers(Room.forChat(SURFACE, SLUG), 'egpt', { io: s.io });   // learn the card bytes
    const disk = { ...s.wrote };
    const io = { mkdir: async () => {}, readFile: async (p) => disk[p], writeFile: async (p, d) => { s.wrote['AGAIN:' + p] = d; } };
    expect(await seedIdentityLayers(Room.forChat(SURFACE, SLUG), 'egpt', { io })).toEqual([]);
    expect(Object.keys(s.wrote).filter((k) => k.startsWith('AGAIN:'))).toEqual([]);
  });

  it('a refresh overwrites them with the template\'s current bytes', async () => {
    const s = seeded();
    const wrote = await seedIdentityLayers(Room.forChat(SURFACE, SLUG), 'egpt', { io: s.io, overwrite: true });
    expect(wrote).toContain('10-actions.md');     // the actions card — the one that went stale live
    const actions = Object.entries(s.wrote).find(([p]) => p.endsWith('10-actions.md'))[1];
    expect(actions).not.toBe('AN OLD COPY');
    expect(actions.trim()).not.toBe('');
  });

  // The room follows the card, but the copy it replaces is kept, and a room can opt a card out.
  const norm = (p) => String(p).replace(/\\/g, '/');
  const withFiles = (disk) => {
    const wrote = {};
    return { wrote, io: {
      mkdir: async () => {},
      stat: async (p) => { if (norm(p) in disk) return {}; throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
      readFile: async (p) => { if (norm(p) in disk) return disk[norm(p)]; throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
      writeFile: async (p, d) => { wrote[norm(p)] = d; },
    } };
  };
  const dirOf = () => norm(Room.forChat(SURFACE, SLUG).directivesDir);
  const bakOf = () => norm(Room.forChat(SURFACE, SLUG).baseDir()) + '/local/directives.bak';   // node-only backups

  it('replacing a differing copy writes a backup of the old bytes to local/directives.bak/<file>.<timestamp>', async () => {
    const s = withFiles({ [`${dirOf()}/10-actions.md`]: 'MY EDIT' });
    await seedIdentityLayers(Room.forChat(SURFACE, SLUG), 'egpt', { io: s.io });
    const bak = Object.entries(s.wrote).filter(([p]) => p.startsWith(`${bakOf()}/10-actions.md.`));
    expect(bak).toHaveLength(1);
    expect(bak[0][1]).toBe('MY EDIT');
    expect(s.wrote[`${dirOf()}/10-actions.md`]).not.toBe('MY EDIT');
  });

  it('a missing copy and an identical copy write no backup; a refresh over a differing copy does', async () => {
    const fresh = withFiles({});
    await seedIdentityLayers(Room.forChat(SURFACE, SLUG), 'egpt', { io: fresh.io });
    expect(Object.keys(fresh.wrote).filter((p) => p.includes('directives.bak/'))).toEqual([]);
    const same = withFiles({ ...fresh.wrote });
    await seedIdentityLayers(Room.forChat(SURFACE, SLUG), 'egpt', { io: same.io, overwrite: true });
    expect(Object.keys(same.wrote).filter((p) => p.includes('directives.bak/'))).toEqual([]);
    const differs = withFiles({ [`${dirOf()}/40-rules.md`]: 'OLD RULES' });
    await seedIdentityLayers(Room.forChat(SURFACE, SLUG), 'egpt', { io: differs.io, overwrite: true });
    expect(Object.keys(differs.wrote).filter((p) => p.includes('/local/directives.bak/40-rules.md.'))).toHaveLength(1);
  });

  it('a <file>.local beside a card opts it out: never overwritten, no backup, not even by overwrite; the others still follow', async () => {
    for (const overwrite of [false, true]) {
      const s = withFiles({ [`${dirOf()}/10-actions.md`]: 'MY ACTIONS', [`${dirOf()}/10-actions.md.local`]: '' });
      const wrote = await seedIdentityLayers(Room.forChat(SURFACE, SLUG), 'egpt', { io: s.io, overwrite });
      expect(wrote).not.toContain('10-actions.md');
      expect(Object.keys(s.wrote).filter((p) => p.includes('10-actions.md'))).toEqual([]);
      expect(wrote).toContain('40-rules.md');
    }
  });
});

// THE SPLIT (operator 2026-09-10, verbatim): "models get fed their identity in the beginning
// and on compaction, but the file is not placed in identity.d. that folder needs to change
// name. directives/ ?"
//
//   FED in context  — the WHOLE ordered layer set, personality in the 00-identity slot
//                     included. Unchanged: that is readIdentityFeed's job.
//   WRITTEN to disk — only the SHARED layers (10-actions / 30-pointers / 40-rules), into
//                     <conv>/directives/. The identity was NEVER written there in practice
//                     (it is fed, and re-fed on compaction), so a file claiming to be "who I
//                     am here" was a copy nothing kept current.
//
// Because the only per-agent layer is gone from disk, directives/ stays ONE folder per
// conversation — no per-agent subfolders (considered and rejected on exactly those grounds).
// NO MIGRATION: an existing conversation keeps its identity.d/ untouched; new and reset ones
// get directives/.
const SHIPPED_ROOM = join(dirname(fileURLToPath(import.meta.url)), '..', 'config', 'skeletons', 'room');
// A config that RESOLVES every {{…}} the room template uses, so the feed lock below compares
// WHOLE cards instead of silently dropping their unresolved lines (fillCardPlaceholders
// deletes a line whose placeholder this node has not configured).
const FEED_CFG = {
  agent_name: 'Fixture', node_name: 'kg',
  chrome: { bin: 'C:/fixture/chrome.exe', profile_dir: 'C:/fixture/profile' },
};

describe('directives/ — the shared layers are FILED, the identity is only FED', () => {
  const SURFACE = 'whatsapp', SLUG = 'directives-fixture';
  // Nothing seeded yet: every readFile MISSES, so copy-if-missing writes every layer it means to.
  const fresh = () => {
    const wrote = {};
    return { wrote, io: {
      mkdir: async () => {},
      readFile: async () => { throw new Error('ENOENT'); },
      writeFile: async (p, d) => { wrote[p] = d; },
    } };
  };

  it('a fresh seed writes into <conv>/directives/ — the folder is no longer identity.d/', async () => {
    const s = fresh();
    const room = Room.forChat(SURFACE, SLUG);
    expect((await seedIdentityLayers(room, 'egpt', { io: s.io })).length).toBeGreaterThan(0);
    const dirs = [...new Set(Object.keys(s.wrote).map((p) => dirname(p)))];
    expect(dirs).toEqual([join(room.baseDir(), 'directives')]);
    expect(room.directivesDir).toBe(join(room.baseDir(), 'directives'));
  });

  it('it writes EXACTLY the shared layers — no identity file lands on disk', async () => {
    const s = fresh();
    const wrote = await seedIdentityLayers(Room.forChat(SURFACE, SLUG), 'egpt', { io: s.io });
    // DERIVED, not hand-kept: skeletonIdentityFiles is what /rooms delete calls "just the
    // skeleton", and it must name the same set the seeder actually writes.
    expect(new Set(wrote)).toEqual(await skeletonIdentityFiles('egpt'));
    expect(wrote).toContain('10-actions.md');
    expect(wrote).toContain('30-pointers.md');
    expect(wrote).toContain('40-rules.md');
    expect(wrote).not.toContain('00-identity.md');
    expect(Object.keys(s.wrote).map((p) => basename(p))).not.toContain('00-identity.md');
  });

  // THE OTHER HALF, and the lock that the split changed nothing about the feed: the
  // in-context bundle is still EVERY numbered layer, in numeric order, personality first.
  it('the FEED is unchanged — every layer in numeric order, the personality still leading', async () => {
    const names = (await readdir(SHIPPED_ROOM))
      .filter((n) => /^\d+-.+\.md$/i.test(n))
      .sort((a, b) => (parseInt(a, 10) - parseInt(b, 10)) || a.localeCompare(b));
    expect(names[0]).toBe('00-identity.md');           // the personality slot still LEADS the feed
    const bodies = await Promise.all(names.map((n) => readFile(join(SHIPPED_ROOM, n), 'utf8')));
    const expected = fillCardPlaceholders(bodies.map((t) => t.trim()).filter(Boolean).join('\n\n'), FEED_CFG);
    const feed = await readIdentityFeed('egpt', FEED_CFG);
    expect(feed).toBe(expected);
    // …and the personality's own text really is in there, at the FRONT of the bundle.
    expect(feed.startsWith(fillCardPlaceholders(bodies[0], FEED_CFG).trim())).toBe(true);
  });
});

// THE STAMP — the write side of the roll's key (operator 2026-07-26: "the key of a
// conversation, group, thread is always the static information. in beeper we have the
// chat-id, for agents the thread-id"). The ingestion append knows only the chat id; the
// thread id exists only once a session is minted, so the ONE place that records a new
// session (brainpool → recordThread) stamps it here.
describe('stampThreadId — the transcript names the thread it belongs to', () => {
  const SURFACE = 'whatsapp', SLUG = 'stamp-fixture';
  const src = slugTranscriptPath(SURFACE, SLUG);
  const HEAD = ['---', 'name: Stamp', 'chat_id: !room:beeper.com', 'surface: whatsapp', 'slug: stamp-fixture',
    'persona: egpt', 'notes:', '---', ''].join('\n');
  const BODY = ['', 'hola', '', '[@egpt (14:05)]: hey', '', ''].join('\n');

  const fakeFs = (files) => ({ files, io: {
    readFile: async (p) => { if (!(p in files)) { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; } return files[p]; },
    writeFile: async (p, d) => { files[p] = d; },
  } });

  it('fills the thread slot in the EXISTING block — every other field and every turn survives', async () => {
    const fs = fakeFs({ [src]: HEAD + BODY });
    expect(await stampThreadId(SURFACE, SLUG, 'THREAD-B', { io: fs.io })).toBe(true);
    const out = fs.files[src];
    expect(out).toContain('chat_id: !room:beeper.com');   // the chat id is NOT displaced
    expect(out).toContain('thread_id: THREAD-B');
    expect(out).toContain('name: Stamp');
    expect(out).toContain('hola');
    expect(out).toContain('[@egpt (14:05)]: hey');
  });

  it('no transcript yet → the block is born naming its thread (so the file can roll later)', async () => {
    const fs = fakeFs({});
    expect(await stampThreadId(SURFACE, SLUG, 'THREAD-B', { io: fs.io })).toBe(true);
    expect(fs.files[src]).toBe(['---', 'thread_id: THREAD-B', 'notes:', '---', '', ''].join('\n'));
  });

  it('re-stamping the SAME id rewrites nothing (a transcript rewrite races the appenders)', async () => {
    const fs = fakeFs({ [src]: ['---', 'thread_id: THREAD-B', 'notes:', '---', '', 'hola', ''].join('\n') });
    const before = fs.files[src];
    expect(await stampThreadId(SURFACE, SLUG, 'THREAD-B', { io: fs.io })).toBe(false);
    expect(fs.files[src]).toBe(before);
  });

  it('is non-fatal: a write failure returns false instead of throwing (a turn must not die for a stamp)', async () => {
    const io = { readFile: async () => HEAD + BODY, writeFile: async () => { throw new Error('EPERM'); } };
    expect(await stampThreadId(SURFACE, SLUG, 'THREAD-B', { io })).toBe(false);
  });
});

describe('ISO time helpers', () => {
  it('nowIsoString produces parseable ISO 8601', () => {
    const s = nowIsoString();
    expect(typeof s).toBe('string');
    expect(Number.isNaN(Date.parse(s))).toBe(false);
  });
  it('isoFromMs converts numbers to ISO', () => {
    expect(isoFromMs(0)).toBe('1970-01-01T00:00:00.000Z');
    expect(isoFromMs(1779216717520)).toBe(new Date(1779216717520).toISOString());
    expect(isoFromMs('not-a-number')).toBe(null);
    expect(isoFromMs(NaN)).toBe(null);
  });
});

// ── readState / writeState: WHICH registry file backs a surface ─────────────────────────
// THE routing decision lives at this IO boundary and nowhere else (src/rooms-file.mjs): a
// `room` entry's per-being `agents:` block is persisted into config/rooms.yaml, an `agent`
// entry's into config/agents.yaml (operator 2026-09-01 — a globally pinned being needs one
// conversation of its own, and wren is not a room), and conversations.yaml serializes
// NEITHER. Both halves are locked here: the room half is what every live room depends on.
const withTempProfile = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'egpt-registry-'));
  try {
    await fn({
      dir,
      conv: join(dir, 'config', 'conversations.yaml'),
      rooms: join(dir, 'config', 'rooms.yaml'),
      agents: join(dir, 'config', 'agents.yaml'),
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
};
const entry = (slug, agents) => ({ slug, agents });
const stateOf = (contacts) => ({ ...emptyState(), contacts });

describe('readState/writeState — rooms.yaml and agents.yaml back their own surface', () => {
  it('an agent/<name> block round-trips through config/agents.yaml, absent from conversations.yaml', async () => {
    await withTempProfile(async (p) => {
      await writeState(p.conv, stateOf({ agent: { wren: entry('wren', { wren: { threadId: 'w-1', access_level: 'all' } }) } }));
      expect(YAML.parse(await readFile(p.agents, 'utf8')).agents['agent/wren'].agents.wren)
        .toEqual({ threadId: 'w-1', access_level: 'all' });
      const convText = await readFile(p.conv, 'utf8');
      expect(convText).not.toContain('w-1');
      expect(YAML.parse(convText).contacts.agent.wren.agents).toBeUndefined();
      expect(existsSync(p.rooms)).toBe(false);                       // nothing crossed over
      const back = await readState(p.conv);
      expect(back.contacts.agent.wren.agents.wren.threadId).toBe('w-1');
      expect(back.contacts.agent.wren.agents.wren.access_level).toBe('all');
    });
  });

  it('a room/<slug> block still round-trips through config/rooms.yaml, untouched', async () => {
    await withTempProfile(async (p) => {
      await writeState(p.conv, stateOf({ room: { 'dj-son': entry('dj-son', { egpt: { threadId: 'r-1' } }) } }));
      expect(YAML.parse(await readFile(p.rooms, 'utf8')).rooms['room/dj-son'].agents.egpt)
        .toEqual({ threadId: 'r-1' });
      const convText = await readFile(p.conv, 'utf8');
      expect(convText).not.toContain('r-1');
      expect(YAML.parse(convText).contacts.room['dj-son'].agents).toBeUndefined();
      expect(existsSync(p.agents)).toBe(false);                      // a room never creates agents.yaml
      const back = await readState(p.conv);
      expect(back.contacts.room['dj-son'].agents.egpt.threadId).toBe('r-1');
    });
  });

  it('the two files do not cross — one write, two surfaces, neither row in the other file', async () => {
    await withTempProfile(async (p) => {
      await writeState(p.conv, stateOf({
        room:  { 'dj-son': entry('dj-son', { egpt: { threadId: 'r-1' } }) },
        agent: { wren:     entry('wren',   { wren: { threadId: 'w-1' } }) },
      }));
      const rooms = YAML.parse(await readFile(p.rooms, 'utf8')).rooms;
      const agents = YAML.parse(await readFile(p.agents, 'utf8')).agents;
      expect(Object.keys(rooms)).toEqual(['room/dj-son']);
      expect(Object.keys(agents)).toEqual(['agent/wren']);
      const back = await readState(p.conv);
      expect(back.contacts.room['dj-son'].agents.egpt.threadId).toBe('r-1');
      expect(back.contacts.agent.wren.agents.wren.threadId).toBe('w-1');
    });
  });

  it("an operator's comments and unrelated rows in agents.yaml survive a single-block edit", async () => {
    await withTempProfile(async (p) => {
      await mkdir(dirname(p.agents), { recursive: true });
      await writeFile(p.agents, [
        '# operator notes — hands off',
        'agents:',
        '  agent/wren:',
        '    access_level: all',
        '  agent/lyra:',
        '    agents:',
        '      lyra:',
        '        threadId: lyra-thread',
        '',
      ].join('\n'), 'utf8');
      await writeState(p.conv, stateOf({ agent: { wren: entry('wren', { wren: { threadId: 'w-2' } }) } }));
      const text = await readFile(p.agents, 'utf8');
      expect(text).toContain('# operator notes — hands off');
      const parsed = YAML.parse(text).agents;
      expect(parsed['agent/lyra'].agents.lyra.threadId).toBe('lyra-thread');   // unrelated row intact
      expect(parsed['agent/wren'].access_level).toBe('all');                   // sibling key intact
      expect(parsed['agent/wren'].agents.wren.threadId).toBe('w-2');
    });
  });

  it('read-through migration: an agent entry whose block is still in conversations.yaml keeps its thread', async () => {
    await withTempProfile(async (p) => {
      await mkdir(dirname(p.conv), { recursive: true });
      await writeFile(p.conv, [
        'contacts:',
        '  agent:',
        '    wren:',
        '      conversation_path: .egpt/agents/wren',
        '      home_dir: /c/Users/user',
        '      agents:',
        '        wren:',
        '          threadId: legacy-thread',
        '',
      ].join('\n'), 'utf8');
      expect(existsSync(p.agents)).toBe(false);                                 // fresh profile: no agents.yaml
      const back = await readState(p.conv);                                     // …and that is not an error
      expect(back.contacts.agent.wren.agents.wren.threadId).toBe('legacy-thread');
    });
  });

  it('a state with no agent bucket never creates agents.yaml', async () => {
    await withTempProfile(async (p) => {
      await writeState(p.conv, stateOf({ whatsapp: { '123': entry('diego', { egpt: { threadId: 'wa-1' } }) } }));
      expect(existsSync(p.agents)).toBe(false);
      expect(existsSync(p.rooms)).toBe(false);
      expect(await readFile(p.conv, 'utf8')).toContain('wa-1');                 // transport surfaces stay put
    });
  });
});
