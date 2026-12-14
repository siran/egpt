// `#mmdd-hhmmss` message ids (src/msg-id.mjs): format, collisions, persistence, the old numeric ids,
// the envelope, and the actions that resolve a display id back to the platform message.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMsgIdMap, stampOf, isDisplayId } from '../src/msg-id.mjs';
import { createIdentity } from '../src/spine/identity.mjs';
import { createReplyActions } from '../src/spine/reply-actions.mjs';
import { bodyForMessageId } from '../src/transcript-log.mjs';

const TZ = 'America/Caracas';   // -04:00
const T = Date.UTC(2026, 11, 14, 18, 18, 35, 700);   // 14:18:35 in Caracas
const dirs = [];
const tmpFile = () => { const d = mkdtempSync(join(tmpdir(), 'egpt-msgid-')); dirs.push(d); return join(d, 'msg-ids.jsonl'); };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe('display id format', () => {
  it('is mmdd-hhmmss in the configured zone, UTC when unset', () => {
    expect(stampOf(T, TZ)).toBe('1214-141835');
    expect(stampOf(T)).toBe('1214-181835');
    expect(isDisplayId('1214-141835b')).toBe(true);
    expect(isDisplayId('130637')).toBe(false);
  });
  it('same second in one chat: b, c, … in arrival order', () => {
    const m = createMsgIdMap({ timeZone: TZ });
    expect(['a1', 'a2', 'a3'].map((p) => m.assign('!c', p, T))).toEqual(['1214-141835', '1214-141835b', '1214-141835c']);
    expect(m.assign('!c', 'a2', T + 5000)).toBe('1214-141835b');   // idempotent per platform id
    expect(m.assign('!other', 'x', T)).toBe('1214-141835');          // another chat has its own namespace
  });
  it('ear and mouth copies (different chat ids, same origin timestamp) get the same id', () => {
    const m = createMsgIdMap({ timeZone: TZ });
    expect(m.assign('!ear:b', '97872', T)).toBe(m.assign('!mouth:b', '55', T));
  });
});

describe('resolution + persistence', () => {
  it('maps back to the platform id; an old numeric id passes through; an unknown display id is null', () => {
    const m = createMsgIdMap({ timeZone: TZ });
    m.assign('!c', '97872', T);
    expect(m.resolve('!c', '#1214-141835')).toBe('97872');
    expect(m.resolve('!c', '130637')).toBe('130637');
    expect(m.resolve('!c', '1214-999999')).toBeNull();
    expect(m.resolve('!elsewhere', '1214-141835')).toBeNull();
  });
  it('survives a restart, suffixes included', () => {
    const file = tmpFile();
    const a = createMsgIdMap({ file, timeZone: TZ });
    a.assign('!c', 'p1', T); a.assign('!c', 'p2', T);
    const b = createMsgIdMap({ file, timeZone: TZ });
    expect(b.resolve('!c', '1214-141835b')).toBe('p2');
    expect(b.displayOf('!c', 'p1')).toBe('1214-141835');
    expect(b.assign('!c', 'p3', T)).toBe('1214-141835c');   // the next one continues, never reuses
  });
});

describe('the envelope', () => {
  const id = createIdentity({ now: () => T, timeZone: TZ });
  const base = { chatId: '!c', chatName: 'grupo', chatType: 'group', network: 'whatsapp', userId: 'u', senderName: 'An', ts: T };
  it('shows the display id and the display id of the quoted message', () => {
    const ev = id.build({ body: 'hola', from: { ...base, msgKey: '97872', displayId: '1214-141835', replyToId: '97800', replyToDisplayId: '1214-140000' } });
    expect(ev.line).toBe('An@[grupo].wa (14:18) #1214-141835: [re #1214-140000] hola');
    expect(ev.msgId).toBe('97872');   // platform calls keep the platform id
  });
  it('without a display id the numeric id is shown as before (old messages, bridges without the map)', () => {
    const ev = id.build({ body: 'hola', from: { ...base, msgKey: '97872', replyToId: '97800' } });
    expect(ev.line).toBe('An@[grupo].wa (14:18) #97872: [re #97800] hola');
  });
  it('a quoted message is found in the transcript by its display id or by the old numeric one', () => {
    const doc = 'An@[g].wa (14:00) #1214-140000: nuevo\n\nAn@[g].wa (09:00) #130637: viejo\n';
    expect(bodyForMessageId(doc, ['1214-140000', '97800'])).toBe('nuevo');
    expect(bodyForMessageId(doc, [null, '130637'])).toBe('viejo');
  });
});

describe('actions resolve the display id to the platform message', () => {
  const EV = { chatId: '!room:beeper.local', surface: 'whatsapp', chatName: 'Bea' };
  const mk = () => {
    const calls = { react: [], send: [], edit: [] };
    const bridge = {
      calls,
      react: (chat, id, emoji) => { calls.react.push({ chat, id, emoji }); return true; },
      send: (chat, text, opts) => { calls.send.push({ chat, text, opts }); return { ok: true }; },
      editOwn: (chat, id, text) => { calls.edit.push({ chat, id, text }); return true; },
      wasSentByUs: () => true,
      beingAccount: true,
    };
    const msgIds = createMsgIdMap({ timeZone: TZ });
    msgIds.assign(EV.chatId, '97872', T);
    const logs = [];
    const a = createReplyActions({ bridge, bodyEmojiOf: () => '🐶', labelOf: () => 'egpt', resolveMsgId: (c, i) => msgIds.resolve(c, i), onLog: (m) => logs.push(m) });
    const run = (text) => a.execute(a.parse(text, EV).run, [], EV, { being: 'e' });
    return { bridge, run, logs };
  };
  it('/react and /reply and /edit on the new id reach the platform id', async () => {
    const { bridge, run } = mk();
    await run('/react #1214-141835 🔥');
    await run('/reply #1214-141835 hola');
    await run('/edit #1214-141835 corregido');
    expect(bridge.calls.react).toEqual([{ chat: EV.chatId, id: '97872', emoji: '🔥' }]);
    expect(bridge.calls.send[0].opts.replyTo).toBe('97872');
    expect(bridge.calls.edit[0].id).toBe('97872');
  });
  it('an old numeric id still resolves (passes through) during the transition', async () => {
    const { bridge, run } = mk();
    await run('/react #130637 👍');
    expect(bridge.calls.react).toEqual([{ chat: EV.chatId, id: '130637', emoji: '👍' }]);
  });
  it('the stage-direction record keeps the id the being used', async () => {
    const { run } = mk();
    const ev = EV;
    const a = createReplyActions({ bridge: { react: () => true, beingAccount: true, wasSentByUs: () => false }, bodyEmojiOf: () => null, labelOf: () => 'e', resolveMsgId: () => '97872', onLog: () => {} });
    const { ran } = await a.execute(a.parse('/react #1214-141835 🔥', ev).run, [], ev, { being: 'e' });
    expect(ran[0].targetId).toBe('1214-141835');
    void run;
  });
  it('an unknown display id is dropped, never sent to the platform', async () => {
    const { bridge, run, logs } = mk();
    await run('/react #1214-999999 🔥');
    expect(bridge.calls.react).toEqual([]);
    expect(logs.some((l) => /not a message this chat knows/.test(l))).toBe(true);
  });
});
