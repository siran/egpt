// secret-command.test.mjs — /<handle> secret [name] and /<handle> secret confirm (a no-op) (the secrets page).
// Operator-only (the same gate every command uses); the reply is the link, only in the chat it was typed in, nothing
// secret in it. Link: limbs.app.public_url, else limbs.http.public_url, else a tunnel (fake here). The session
// opens when its browser presses Open; `secret confirm` is only answered (no longer needed).
import { describe, it, expect, vi } from 'vitest';

vi.hoisted(() => {
  const tmp = process.env.TEMP || process.env.TMP || process.env.TMPDIR || '/tmp';
  process.env.EGPT_HOME = `${tmp}/egpt-secret-command-home`;
});

import { createCommands } from '../src/spine/commands.mjs';
import { createSecretSessions, createSecretLink } from '../src/bridges/http-secrets.mjs';
import { COMMANDS } from '../src/interpreter.mjs';

const OPERATOR = '@an:beeper.com';
const NOW = Date.UTC(2026, 10, 25, 10, 0, 0);
const cfg = (http, app) => ({ networks: { whatsapp: { chat_ids: ['!self'], allowed_users: [OPERATOR, '@bo:beeper.com'] } }, agents: { edu: {} }, ...(http || app ? { limbs: { ...(http ? { http } : {}), ...(app ? { app } : {}) } } : {}) });
const msg = (body, over = {}) => ({ surface: 'whatsapp', node: 'wa', chatId: '!grp', chatName: 'C', ts: 1, kind: 'text', raw: { chatType: 'group' }, senderId: '@x:beeper.com', senderName: 'X', msgId: 'm1', isSender: false, authorized: false, body, ...over });
const op = (body, over = {}) => msg(body, { senderId: OPERATOR, senderName: 'An', authorized: true, ...over });

function harness({ http = undefined, httpLimb = false, wired = true, tunnelFails = false, app = undefined, appLimb = false } = {}) {
  const sent = [], opened = [], closed = [];
  const door = { port: null, async start() { this.port = 40123; return this.port; }, stop: async () => {} };
  const tunnel = {
    open: async (key) => { if (tunnelFails) throw new Error('cloudflared gave no tunnel URL'); opened.push(key); return { url: 'https://quick-abc.trycloudflare.com' }; },
    close: (key) => { closed.push(key); },
  };
  let link = null;
  const sessions = createSecretSessions({ now: () => NOW, onEnd: (s, n) => link?.ended(s, n) });
  link = createSecretLink({ sessions, door, tunnel, httpLimb: () => httpLimb, appLimb: () => appLimb });
  // The registry the group's folder is looked up in: the chats these tests type in have a conversation folder (a topic of !grp shares its slug).
  const state = { contacts: { whatsapp: { '!grp': { slug: 'grp' }, '!other': { slug: 'other' }, '!self': { slug: 'self' } }, http: { '!grp': { slug: 'grp' } }, telegram: { '!tg': { slug: 'tg' }, '!tg/7': { slug: 'tg', parent_chat: '!tg', transcript: 'topic-7' } } } };
  const cmds = createCommands({ loadState: async () => state, getConfig: () => cfg(http, app), send: async (chatId, text) => sent.push({ chatId, text }), exit: () => {}, logTranscript: async () => true, ...(wired ? { secretLink: link } : {}) });
  const run = async (ev) => { const e = cmds.commandOf(ev) ?? ev; return { gate: await cmds.isCommand(e), out: await cmds.run(e) }; };
  // The "browser" claims the page (what POST /claim does, short of the cookie).
  const claimed = (token) => { const s = sessions.check(token); s.claim = Buffer.from('c'); return s; };
  return { cmds, state, sent, sessions, run, opened, closed, claimed, tokenOf: () => /\/secret\/([A-Za-z0-9_-]{43})/.exec(sent.at(-1).text)[1] };
}
const linkOf = (h) => /https:\/\/\S+/.exec(h.sent.at(-1).text)[0];

describe('/<handle> secret', () => {
  it('without public_url: a tunnel link to the page, in the chat it was typed in, bound to who asked; 15 minutes', async () => {
    const h = harness();
    expect((await h.run(op('/edu secret'))).gate).toBe(true);
    expect(h.opened).toEqual(['secrets']);
    const m = /^https:\/\/quick-abc\.trycloudflare\.com\/secret\/([A-Za-z0-9_-]{43})$/.exec(linkOf(h));
    expect(m).toBeTruthy();
    expect(h.sessions.check(m[1])).toMatchObject({ who: 'An', operator: OPERATOR, chatId: '!grp', expires: NOW + 15 * 60_000, confirmed: false });
    expect(h.sent.at(-1).text).toContain('10:15 UTC');
    expect(h.sent.at(-1).text).not.toMatch(/secret confirm/);   // nothing to confirm in chat any more
    expect(h.sent.at(-1).text).toMatch(/press Open/);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].chatId).toBe('!grp');
  });

  it('with a name the link opens on that secret', async () => {
    const h = harness();
    await h.run(op('/edu secret bot.token'));
    expect(linkOf(h)).toMatch(/^https:\/\/quick-abc\.trycloudflare\.com\/secret\/[A-Za-z0-9_-]{43}\?name=bot\.token$/);
  });

  it('limbs.http.public_url set (and the http limb on): the site link under ayde.path, no tunnel', async () => {
    const h = harness({ http: { port: 1, public_url: 'https://example.org/', ayde: { path: '/team' } }, httpLimb: true });
    await h.run(op('/edu secret bot.token'));
    expect(linkOf(h)).toMatch(/^https:\/\/example\.org\/team\/secret\/[A-Za-z0-9_-]{43}\?name=bot\.token$/);
    expect(h.opened).toEqual([]);
    const d = harness({ http: { port: 1, public_url: 'https://example.org' }, httpLimb: true });
    await d.run(op('/edu secret'));
    expect(linkOf(d)).toMatch(/^https:\/\/example\.org\/ayde\/secret\//);
  });

  it('limbs.app.public_url set: <app url>/secret/<token>, no tunnel, via app_public_url; it beats limbs.http.public_url', async () => {
    const h = harness({ app: { port: 8710, public_url: 'https://kg.example.org:8443/' }, appLimb: true });
    await h.run(op('/edu secret bot.token'));
    expect(linkOf(h)).toMatch(/^https:\/\/kg\.example\.org:8443\/secret\/[A-Za-z0-9_-]{43}\?name=bot\.token$/);
    expect(h.opened).toEqual([]);
    const both = harness({ app: { port: 8710, public_url: 'https://app.example.org' }, appLimb: true, http: { port: 1, public_url: 'https://example.org' }, httpLimb: true });
    await both.run(op('/edu secret'));
    expect(linkOf(both)).toMatch(/^https:\/\/app\.example\.org\/secret\//);
    const httpOnly = harness({ app: { port: 8710 }, appLimb: true, http: { port: 1, public_url: 'https://example.org' }, httpLimb: true });   // an app limb without public_url: next in order
    await httpOnly.run(op('/edu secret'));
    expect(linkOf(httpOnly)).toMatch(/^https:\/\/example\.org\/ayde\/secret\//);
    const none = harness({ app: { port: 8710 }, appLimb: true });   // neither: the tunnel
    await none.run(op('/edu secret'));
    expect(linkOf(none)).toMatch(/^https:\/\/quick-abc\.trycloudflare\.com\/secret\//);
    expect(none.opened).toEqual(['secrets']);
  });

  it('limbs.app.public_url without a running app limb says so, opens no session and no tunnel', async () => {
    const h = harness({ app: { public_url: 'https://kg.example.org' }, appLimb: false });
    await h.run(op('/edu secret'));
    expect(h.sent.at(-1).text).toMatch(/limbs\.app\.public_url is set but the app limb is not running/);
    expect(h.opened).toEqual([]);
    expect(h.sessions.count()).toBe(0);
  });

  it('public_url without an http limb says so, opens no session and no tunnel', async () => {
    const h = harness({ http: { public_url: 'https://example.org' }, httpLimb: false });
    await h.run(op('/edu secret'));
    expect(h.sent.at(-1).text).toMatch(/public_url is set but this node has no http limb/);
    expect(h.opened).toEqual([]);
    expect(h.sessions.count()).toBe(0);
  });

  it('a tunnel that does not come up: the error is said, the session is dropped', async () => {
    const h = harness({ tunnelFails: true });
    await h.run(op('/edu secret'));
    expect(h.sent.at(-1).text).toMatch(/no link: cloudflared gave no tunnel URL/);
    expect(h.sessions.count()).toBe(0);
  });

  it('public by default: a non-operator gets a link for /secret and /secret <name>, bound to them', async () => {
    const h = harness();
    expect((await h.run(msg('/edu secret'))).gate).toBe(true);
    expect(h.sessions.check(h.tokenOf())).toMatchObject({ who: 'X', operator: '@x:beeper.com' });
    await h.run(msg('/edu secret team.key'));
    expect(linkOf(h)).toMatch(/\?name=team\.key$/);
  });

  it('public_commands without secret: a non-operator is refused (not a command, no session), the operator still works', async () => {
    const h = harness();
    const c = createCommands({ loadState: async () => h.state, getConfig: () => ({ ...cfg(), public_commands: ['split'] }), send: async (chatId, text) => h.sent.push({ chatId, text }), exit: () => {}, logTranscript: async () => true, secretLink: createSecretLink({ sessions: h.sessions, door: { start: async () => 1 }, tunnel: { open: async () => ({ url: 'https://t.trycloudflare.com' }), close() {} } }) });
    expect(await c.isCommand(c.commandOf(msg('/edu secret')))).toBe(false);
    expect(h.sessions.count()).toBe(0);
    expect(await c.isCommand(c.commandOf(op('/edu secret')))).toBe(true);
    await c.run(c.commandOf(op('/edu secret')));
    expect(h.sessions.count()).toBe(1);
  });

  it('never from a website chatbox: an http-surface non-operator is refused, no session; the operator and other public senders are not', async () => {
    const h = harness();
    for (const body of ['/edu secret', '/edu secret team']) {
      await h.run(msg(body, { surface: 'http' }));
      expect(h.sent.at(-1).text).toMatch(/not available here/);
    }
    expect(h.sessions.count()).toBe(0);
    await h.run(op('/edu secret', { surface: 'http' }));
    await h.run(msg('/edu secret'));
    expect(h.sessions.count()).toBe(2);
  });

  it('a stranger\'s `secret confirm` changes nobody\'s session', async () => {
    const h = harness();
    const c = createCommands({ getConfig: () => ({ ...cfg(), public_commands: ['secret'] }), send: async (chatId, text) => h.sent.push({ chatId, text }), exit: () => {}, logTranscript: async () => true, secretLink: createSecretLink({ sessions: h.sessions, door: { start: async () => 1 }, tunnel: { open: async () => ({ url: 'https://t.trycloudflare.com' }), close() {} } }) });
    h.sent.length = 0;
    await h.run(op('/edu secret'));
    const tok = h.tokenOf();
    await c.run(c.commandOf(msg('/edu secret confirm 12345678')));
    expect(h.sessions.check(tok).confirmed).toBe(false);   // a confirm never activates anything
  });

  it('a bad name is a usage line, no session; the command is in the help menu', async () => {
    const h = harness();
    await h.run(op('/edu secret ../x'));
    expect(h.sent.at(-1).text).toMatch(/^usage: \/edu secret \[name\]/);
    expect(h.sessions.count()).toBe(0);
    expect(COMMANDS.some((c) => c.cmd === '/secret' && c.usage === '/<handle> secret [name]')).toBe(true);
  });
});

describe('/<handle> secret confirm <code>: no longer needed, answered harmlessly', () => {
  it('says so, changes nothing, opens nothing, from anyone', async () => {
    const h = harness();
    await h.run(op('/edu secret'));
    const token = h.tokenOf();
    h.claimed(token);
    const before = h.sessions.count();
    for (const e of [op('/edu secret confirm 12345678'), op('/edu secret confirm'), op('/edu secret confirm 1', { chatId: '!other' })]) {
      await h.run(e);
      expect(h.sent.at(-1).text).toMatch(/nothing to confirm any more/);
    }
    expect(h.sessions.count()).toBe(before);
    expect(h.sessions.check(token).confirmed).toBe(false);   // only the browser's claim opens a session
    expect(h.opened).toEqual(['secrets']);   // and it started no tunnel of its own
  });
});

describe('/<handle> secret: the scope is the chat\'s group, `secret node` the operator\'s', () => {
  it('a plain /secret opens the group scope from the chat it was typed in; the browser decides nothing', async () => {
    const h = harness();
    await h.run(msg('/edu secret'));   // a non-operator member of the group
    expect(h.sent.at(-1).text).toMatch(/^secrets of this group:/);
    expect(h.sessions.check(h.tokenOf())).toMatchObject({ chatId: '!grp', scope: { surface: 'whatsapp', chatId: '!grp', title: 'C' } });
    await h.run(op('/edu secret'));   // the operator in the same group: still the group's
    expect(h.sessions.check(h.tokenOf()).scope).toMatchObject({ chatId: '!grp' });
    await h.run(op('/edu secret', { chatId: '!other', chatName: 'Other' }));
    expect(h.sessions.check(h.tokenOf()).scope).toMatchObject({ chatId: '!other', title: 'Other' });
  });

  it('a Telegram topic keeps the topic\'s own chat id; its folder is its group\'s (same slug in the registry)', async () => {
    const h = harness();
    await h.run(msg('/edu secret', { surface: 'telegram', chatId: '!tg/7', chatName: 'Topic 7' }));
    expect(h.sessions.check(h.tokenOf()).scope).toMatchObject({ surface: 'telegram', chatId: '!tg/7' });
    expect(h.state.contacts.telegram['!tg/7'].slug).toBe(h.state.contacts.telegram['!tg'].slug);
  });

  it('`secret node [name]` is the operator\'s: it opens the node scope; a member is refused and no session opens; a name "node.token" is just a name', async () => {
    const h = harness();
    await h.run(msg('/edu secret node'));
    expect(h.sent.at(-1).text).toMatch(/operator only/);
    await h.run(msg('/edu secret node bot.token'));
    expect(h.sessions.count()).toBe(0);
    await h.run(op('/edu secret node'));
    expect(h.sent.at(-1).text).toMatch(/^secrets of the node \(operator only\):/);
    expect(h.sessions.check(h.tokenOf()).scope).toBeNull();
    await h.run(op('/edu secret node bot.token'));
    expect(linkOf(h)).toMatch(/\?name=bot\.token$/);
    await h.run(msg('/edu secret node.token'));
    expect(linkOf(h)).toMatch(/\?name=node\.token$/);
    expect(h.sessions.check(h.tokenOf()).scope).toMatchObject({ chatId: '!grp' });
  });

  it('a chat with no conversation folder gets no session (nowhere to keep its secrets); the operator\'s node scope does not need one', async () => {
    const h = harness();
    await h.run(msg('/edu secret', { chatId: '!nowhere' }));
    expect(h.sent.at(-1).text).toMatch(/no conversation folder/);
    expect(h.sessions.count()).toBe(0);
    await h.run(op('/edu secret node', { chatId: '!nowhere' }));
    expect(h.sessions.count()).toBe(1);
  });
});
