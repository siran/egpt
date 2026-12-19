// resolve-choose.test.mjs — the target of /msg and `send` (conversations-state resolveChoose, choiceLines, choiceRefusal) and the
// number that answers its question (ingest numberOf). Exact = name, slug, "Group/topic" or id, case- and accent-blind, with or
// without the surface qualifier; one exact chat is the target, several or only similar names are choices (at most 9). Generic fixtures only.
import { describe, it, expect } from 'vitest';
import { emptyState, ensureContact, resolveChoose, choiceLines, choiceRefusal, MAX_CHOICES, MSG_SKIP_SURFACES } from '../src/conversations-state.mjs';
import { numberOf } from '../src/spine/ingest.mjs';

const SKIP = { skip: MSG_SKIP_SURFACES };
function world() {
  let st = emptyState();
  const add = (surface, jid, name, slug) => { st = ensureContact(st, surface, jid, { pushedName: name, slugHint: slug ?? name.toLowerCase().replace(/\W+/g, '-') }).state; if (slug) st.contacts[surface][jid].slug = slug; };
  add('whatsapp', '1@g.us', 'Ops', 'ops');
  add('telegram', 'tg:-1000000000901', 'Ops', 'ops');
  add('telegram', 'tg:-1000000000902', 'Ops', 'ops-000002');
  add('telegram', 'tg:-1000000000903', 'José', 'jose');
  add('telegram', 'tg:-1000000000904', 'Joselyn', 'joselyn');
  add('telegram', 'tg:-1000000000905', 'Billing', 'billing');
  add('http', 'http:visitor-1', 'Visitor', 'visitor');
  return st;
}

describe('resolveChoose', () => {
  const st = world();
  it('one exact chat is the target: by name, slug or id, case and accents ignored, qualified or not', () => {
    expect(resolveChoose(st, 'jose', SKIP)).toMatchObject({ jid: 'tg:-1000000000903', surface: 'telegram' });   // name "José" and slug "jose" are one chat
    expect(resolveChoose(st, 'JOSÉ', SKIP).jid).toBe('tg:-1000000000903');
    expect(resolveChoose(st, 'Billing', SKIP).jid).toBe('tg:-1000000000905');
    expect(resolveChoose(st, 'tg:billing', SKIP).jid).toBe('tg:-1000000000905');
    expect(resolveChoose(st, 'telegram:"ops-000002"', SKIP).jid).toBe('tg:-1000000000902');
    expect(resolveChoose(st, 'tg:-1000000000905', SKIP).jid).toBe('tg:-1000000000905');
    expect(resolveChoose(st, '1@g.us', SKIP)).toMatchObject({ jid: '1@g.us', surface: 'whatsapp' });
    expect(resolveChoose(st, 'wa:ops', SKIP).jid).toBe('1@g.us');
  });
  it('the same name on several chats or surfaces: choices, none picked', () => {
    const r = resolveChoose(st, 'ops', SKIP);
    expect(r.choices.map((c) => c.jid)).toEqual(['1@g.us', 'tg:-1000000000901', 'tg:-1000000000902']);
    expect(r.jid).toBeUndefined();
    expect(resolveChoose(st, 'tg:ops', SKIP).choices).toHaveLength(2);   // a qualifier narrows to the surface, not to one chat
  });
  it('a partial name is no exact match: the similar chats are the choices', () => {
    const r = resolveChoose(st, 'jos', SKIP);
    expect(r.choices.map((c) => c.name)).toEqual(['José', 'Joselyn']);
    expect(resolveChoose(st, 'zzz', SKIP).error).toMatch(/^no chat matches "zzz"/);
  });
  it('a chatbox surface and an unseen id', () => {
    expect(resolveChoose(st, 'visitor', SKIP).error).toMatch(/^no chat matches/);
    expect(resolveChoose(st, 'http:visitor', SKIP).error).toMatch(/not \/msg targets/);
    expect(resolveChoose(st, 'tg:-100999', SKIP).error).toMatch(/telegram has no chat with that id/);
  });
  it('accept limits what is OFFERED, never a single exact hit (the caller refuses that by name); `not` is never offered', () => {
    const only = (jid) => jid === 'tg:-1000000000904';
    expect(resolveChoose(st, 'jos', { ...SKIP, accept: only }).choices.map((c) => c.name)).toEqual(['Joselyn']);
    expect(resolveChoose(st, 'jos', { ...SKIP, accept: () => false }).error).toMatch(/^no chat matches/);
    expect(resolveChoose(st, 'jose', { ...SKIP, accept: () => false }).jid).toBe('tg:-1000000000903');
    expect(resolveChoose(st, 'jos', { ...SKIP, not: 'tg:-1000000000903' }).choices.map((c) => c.name)).toEqual(['Joselyn']);
  });
  it('at most MAX_CHOICES, the rest counted', () => {
    let big = emptyState();
    for (let i = 1; i <= 12; i++) big = ensureContact(big, 'telegram', `tg:-${i}`, { pushedName: `Room ${i}`, slugHint: `room-${i}` }).state;
    const r = resolveChoose(big, 'room', SKIP);
    expect(r.choices).toHaveLength(MAX_CHOICES);
    expect(r.more).toBe(3);
    expect(choiceLines(big, r.choices, { more: r.more }).at(-1)).toBe('…and 3 more: name the chat exactly');
  });
});

describe('choiceLines / choiceRefusal', () => {
  const st = world();
  it('name, the slug in brackets when it differs, the surface; paste adds the target — surface:slug when the slug is the chat\'s alone on it, else the id', () => {
    const { choices } = resolveChoose(st, 'ops', { skip: MSG_SKIP_SURFACES });
    expect(choiceLines(st, choices)).toEqual(['1. Ops [ops] (whatsapp)', '2. Ops [ops] (telegram)', '3. Ops [ops-000002] (telegram)']);
    expect(choiceLines(st, resolveChoose(st, 'jos', SKIP).choices, { paste: true })).toEqual([
      '1. José [jose] (telegram) → telegram:jose', '2. Joselyn [joselyn] (telegram) → telegram:joselyn']);
    const dup = world(); dup.contacts.telegram['tg:-1000000000902'].slug = 'ops';
    expect(choiceLines(dup, [{ surface: 'telegram', jid: 'tg:-1000000000902', name: 'Ops' }], { paste: true })[0]).toBe('1. Ops [ops] (telegram) → tg:-1000000000902');
    expect(choiceLines(st, [{ surface: 'telegram', jid: 'tg:-1000000000902', name: 'Ops' }])[0]).toBe('1. Ops [ops-000002] (telegram)');
    expect(choiceRefusal(st, resolveChoose(st, 'ops', SKIP))).toMatch(/^¿which chat\? "ops" names no single chat\. Ask the operator which, then repeat with one of these targets:\n1\. Ops \[ops\] \(whatsapp\) → whatsapp:ops\n2\. Ops \[ops\] \(telegram\) → tg:-1000000000901\n3\. Ops \[ops-000002\] \(telegram\) → telegram:ops-000002$/);
  });
});

describe('numberOf: the answer to a question that lists chats', () => {
  it('a digit within the list, bare or with a dot or paren or a keycap; nothing else', () => {
    expect(['2', ' 2 ', '2.', '2)', '2️⃣'].map((t) => numberOf(t, 3))).toEqual([2, 2, 2, 2, 2]);
    expect(['0', '4', 'yes', 'no', '12', '2 please', ''].map((t) => numberOf(t, 3))).toEqual([null, null, null, null, null, null, null]);
  });
});
