// notes-peers.mjs — the operator's notes kept alike on the operator's nodes (operator 2026-12-04: "peer-sync is just a note
// sync for the egpt-nodes"). A peer: another node whose app limb paired this one as an operator device (there: /<handle> pair
// <this node>, or POST /app/peers/invite; here: /<handle> peers add <url> <code>, or POST /app/peers). Its url and token in
// secrets/app-peers.json; per peer, in state/notes-peers.json: its `now` cursor, and per note the { rev there, hash } both
// sides last held. This node dials out (only one side need be reachable): pull /app/notes?since=, push with the peer's rev,
// an SSE /app/events?notes=1 for prompt sync, a full pass every FULL_MS, a local change pushed after SOON_MS.
// Both sides changed: a version a conflict copy already holds loses; else the later `updated` stays the note and the other
// becomes <id>-conflict-<hash>-<updated>, the same copy wherever it is decided. A tombstone wins over the version it deleted,
// loses to any other. Writes here are by device peer:<name> and agree with that peer, so they go only to the others; notes
// relay through every node's store, so a connected graph of peers is enough.
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { readSecret, writeSecret } from '../secrets.mjs';
import { conflictId, isCopyOf, outboxOf, NOTE_ID_RE, TOMBSTONE_MS } from '../bridges/app-notes.mjs';

export const PEERS_SECRET = 'app-peers.json';
export const FULL_MS = 5 * 60_000;
export const SOON_MS = 1000;
const TIMEOUT_MS = 30_000;
const IDLE_MS = 70_000;        // no byte on a peer's stream this long (it pings every 25 s): reconnect
const BACKOFF_MS = [1000, 60_000];
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const DEL = 'DEL:';

const digest = (n) => createHash('sha256').update(`${n.body}\0${JSON.stringify(outboxOf(n.outbox))}`).digest('hex').slice(0, 16);
// A version's hash; a tombstone's names the version it deleted.
export const hashOf = (n) => `${n.deleted ? DEL : ''}${digest(n)}`;
// Two hashes of one state: any two tombstones are.
const same = (a, b) => a === b || (!!a?.startsWith(DEL) && !!b?.startsWith(DEL));
const later = (a, b) => (a.updated !== b.updated ? a.updated > b.updated : digest(a) > digest(b));
const wellFormed = (r) => NOTE_ID_RE.test(r?.id ?? '') && Number.isInteger(r.rev) && typeof r.body === 'string' && typeof r.deleted === 'boolean'
  && Number.isFinite(r.created) && Number.isFinite(r.updated) && (r.outbox == null || !!outboxOf(r.outbox));
const refusal = (status, message) => Object.assign(new Error(message), { status });
// A peer's base URL: its origin and path, no trailing / or /app.
export const peerBase = (url) => {
  try {
    const u = new URL(String(url ?? '').trim());
    return /^https?:$/.test(u.protocol) && !u.search && !u.hash ? `${u.origin}${u.pathname.replace(/\/+$/, '').replace(/\/app$/, '')}` : null;
  } catch { return null; }
};

export function createNotesPeers({
  home,                       // EGPT_HOME: secrets/app-peers.json
  statePath,                  // state/notes-peers.json
  devices,                    // this node's app devices (app-devices.mjs): invite's code; a peer that dials here is one
  nodeName = () => '',
  publicUrl = () => null,     // this node's app URL, as /pair names it
  fetch: fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  log = () => {},
  soonMs = SOON_MS,
  fullMs = FULL_MS,
} = {}) {
  const peers = new Map();    // name → { name, url, token, since, pushed, entries: Map id → [rev, hash], status, last_sync, last_error, stream }
  let store = null, stopped = false, full = null, unwatch = null;
  // id → Map(hash → [updated, rev here]): the versions (as `hashOf`, with the `updated` they carry, at the rev this node held them) this
  // node has held, the last SEEN_MAX. A peer's note that is one of them, while the note here has moved on since (a higher rev),
  // is an earlier version of what is here (the peer is behind), not a change made there meanwhile.
  const seen = new Map();
  const SEEN_MAX = 8;
  const remember = (n) => {
    const m = seen.get(n.id) ?? new Map();
    m.delete(hashOf(n));
    m.set(hashOf(n), [n.updated, n.rev]);
    while (m.size > SEEN_MAX) m.delete(m.keys().next().value);
    seen.set(n.id, m);
  };
  const behind = (r, l) => { const h = seen.get(r.id)?.get(hashOf(r)); return !!h && h[0] === r.updated && l.rev > h[1]; };
  const device = (P) => `peer:${P.name}`;
  const view = (P) => ({ name: P.name, url: P.url, status: P.status, last_sync: P.last_sync, last_error: P.last_error });

  function readPeers() {
    const s = readSecret(home, PEERS_SECRET);
    if (!s.token) { if (s.problem !== 'missing') log(`secrets/${PEERS_SECRET}: ${s.problem} — no peers`); return {}; }
    try { return JSON.parse(s.token) ?? {}; } catch { log(`secrets/${PEERS_SECRET}: not JSON — no peers`); return {}; }
  }
  const writePeers = () => writeSecret(home, PEERS_SECRET, JSON.stringify(Object.fromEntries([...peers.values()].map((P) => [P.name, { url: P.url, token: P.token }]))));
  async function saveState() {
    const doc = Object.fromEntries([...peers.values()].map((P) => [P.name, {
      since: P.since, pushed: P.pushed, status: P.status, last_sync: P.last_sync, last_error: P.last_error, entries: Object.fromEntries(P.entries),
    }]));
    doc._seen = Object.fromEntries([...seen].map(([id, m]) => [id, Object.fromEntries(m)]));   // not a peer name (NAME_RE)
    await mkdir(dirname(statePath), { recursive: true });
    await writeFile(`${statePath}.tmp`, JSON.stringify(doc), 'utf8');
    await rename(`${statePath}.tmp`, statePath);
  }
  const fresh = (name, url, token, s = {}) => ({
    name, url, token, since: Number(s.since) || 0, pushed: Number(s.pushed) || 0, entries: new Map(Object.entries(s.entries ?? {})),
    status: s.status ?? 'pending', last_sync: s.last_sync ?? null, last_error: s.last_error ?? null, stream: null,
  });

  async function call(P, method, path, body) {
    const res = await fetchImpl(`${P.url}/app/${path}`, {
      method, headers: { Authorization: `Bearer ${P.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();
    if (res.status === 404 && method === 'DELETE' && /no such note/.test(text)) return null;
    if (!res.ok) throw refusal(res.status, `${method} /app/${path.split('?')[0]}: ${res.status} ${text.slice(0, 120)}`);
    return JSON.parse(text);
  }

  // One pass with a peer: its changes in, then what it lacks out. true: it changed meanwhile, pass again.
  async function pass(P) {
    const pulled = await call(P, 'GET', `notes?since=${P.since}`);
    const remote = (pulled.notes ?? []).filter((r) => wellFormed(r) || (log(`${P.name}: a malformed note skipped`), false));
    const { notes: mine, now: lnow } = await store.list(0);
    const local = new Map(mine.map((n) => [n.id, n]));
    const agree = (id, there) => P.entries.set(id, [there.rev, hashOf(there)]);
    const copied = (id, v) => [...local.values(), ...remote].some((c) => !c.deleted && isCopyOf(c.id, id) && digest(c) === digest(v));
    let again = false, refused = [];
    // The peer's version r here (over l, or new).
    const take = async (r, l) => {
      const res = await store.put(r.id, { body: r.body, base: l?.rev ?? 0, outbox: outboxOf(r.outbox), replica: { created: r.created, updated: r.updated, deleted: r.deleted } }, device(P));
      if (res.conflict) { again = true; return; }   // changed here meanwhile
      local.set(r.id, res.note);
      agree(r.id, r);
    };
    // This node's version n there, on the peer's rev base.
    const give = async (n, base) => {
      const res = n.deleted ? await call(P, 'DELETE', `notes/${n.id}`, { base_rev: base })
        : await call(P, 'PUT', `notes/${n.id}`, { body: n.body, base_rev: base, outbox: n.outbox ?? null, replica: true, created: n.created, updated: n.updated });
      if (res === null) { P.entries.delete(n.id); return; }   // a tombstone of a note it no longer has
      if (res.conflict) { refused.push(res.note); return; }  // not the rev it has: its version, decided on below
      agree(n.id, res.note);
    };
    // Both changed: one stays the note, the other a copy. One of them a tombstone: it wins over the version it deleted.
    const settle = async (l, r) => {
      if (l.deleted || r.deleted) {
        const dead = l.deleted ? l : r, live = l.deleted ? r : l;
        return (digest(dead) === digest(live)) === l.deleted ? give(l, r.rev) : take(r, l);
      }
      const lc = copied(l.id, l), rc = copied(l.id, r);
      const keep = lc !== rc ? rc : later(l, r);
      const lose = keep ? r : l;
      if (!copied(l.id, lose)) {
        const id = conflictId(l.id, digest(lose).slice(0, 8), lose.updated);
        const res = await store.put(id, { body: lose.body, base: 0, outbox: outboxOf(lose.outbox), replica: { created: lose.created, updated: lose.updated } }, device(P));
        local.set(id, res.note);
        log(`${l.id}: changed here and on ${P.name} — one version kept as ${id}`);
      }
      return keep ? give(l, r.rev) : take(r, l);
    };
    // The peer's version r against this node's.
    const decide = async (r) => {
      const e = P.entries.get(r.id), rh = hashOf(r), l = local.get(r.id);
      if (!l) return !r.deleted || now() - r.updated < TOMBSTONE_MS ? take(r, null) : null;
      const lh = hashOf(l);
      if (same(lh, rh)) agree(r.id, r);
      else if (same(e?.[1], lh)) await take(r, l);
      else if (!l.deleted && !r.deleted && behind(r, l)) await give(l, r.rev);   // the peer is at a version this node held before: behind, not edited
      else await settle(l, r);
    };
    const pulledIds = new Set();
    for (const r of remote) {
      const e = P.entries.get(r.id);
      if (e && e[0] === r.rev && same(e[1], hashOf(r))) continue;
      pulledIds.add(r.id);
      await decide(r);
    }
    for (const n of [...local.values()]) {
      const e = P.entries.get(n.id);
      if (pulledIds.has(n.id) || same(e?.[1], hashOf(n)) || (n.deleted && !e)) continue;
      await give(n, e?.[0] ?? 0);
    }
    for (const n of local.values()) remember(n);
    const second = refused.filter(wellFormed);
    refused = [];
    for (const r of second) await decide(r);
    if (refused.length) again = true;
    for (const id of P.entries.keys()) if (!local.has(id)) P.entries.delete(id);
    if (!again) P.since = pulled.now;   // else what changed meanwhile is pulled again
    P.pushed = lnow;
    return again;
  }

  // Whether a local change since the last pass is one the peer lacks.
  async function due(P) {
    const { notes, now: n } = await store.list(P.pushed);
    if (notes.some((x) => { const e = P.entries.get(x.id); return e ? !same(e[1], hashOf(x)) : !x.deleted; })) return true;
    P.pushed = n;
    return false;
  }

  async function run(P) {
    try {
      const again = await pass(P);
      Object.assign(P, { status: 'ok', last_sync: now(), last_error: null });
      if (again) kick(P.name);
    } catch (e) {
      const why = e?.status ? e.message : `not reachable — ${e?.cause?.code ?? e?.message ?? e}`;
      if (why !== P.last_error) log(`${P.name}: ${why}`);
      Object.assign(P, { status: e?.status === 401 || e?.status === 403 ? 'rejected' : 'offline', last_error: why });
    }
    await saveState().catch((e) => log(`${statePath}: not saved — ${e?.message ?? e}`));
  }

  // One pass at a time across the peers, each wanted once per burst; local: check every peer for what it lacks.
  const want = new Set();
  let timer = null, running = null, localDirty = false;
  function kick(name = null) {
    if (stopped || !store) return;
    if (name) want.add(name); else localDirty = true;
    if (!timer) { timer = setTimeout(drain, soonMs); timer.unref?.(); }
  }
  function drain() {
    timer = null;
    if (running) return;
    running = (async () => {
      while (!stopped && (want.size || localDirty)) {
        if (localDirty) { localDirty = false; for (const P of peers.values()) if (!want.has(P.name) && await due(P).catch(() => true)) want.add(P.name); }
        const [name] = want;
        if (name == null) continue;
        want.delete(name);
        if (peers.has(name)) await run(peers.get(name));
      }
    })().catch((e) => log(`sync: ${e?.message ?? e}`)).finally(() => { running = null; });
  }

  // The peer's /app/events?notes=1: each {notes_changed} a pass; (re)opened, a pass; closed, again after a backoff.
  async function listen(P) {
    let wait = BACKOFF_MS[0];
    while (!stopped && peers.get(P.name) === P) {
      const ac = new AbortController();
      let idle = null;
      const bump = () => { clearTimeout(idle); idle = setTimeout(() => ac.abort(), IDLE_MS); idle.unref?.(); };
      P.stream = ac;
      try {
        bump();
        const res = await fetchImpl(`${P.url}/app/events?notes=1`, { headers: { Authorization: `Bearer ${P.token}`, Accept: 'text/event-stream' }, signal: ac.signal });
        if (!res.ok) throw refusal(res.status, `events: ${res.status}`);
        wait = BACKOFF_MS[0];
        kick(P.name);
        const reader = res.body.getReader(), dec = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          bump();
          buf += dec.decode(value, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop();
          if (lines.some((l) => l.startsWith('data:') && l.includes('"notes_changed"'))) kick(P.name);
        }
      } catch { /* closed, refused or unreachable: again after the backoff */ }
      finally { clearTimeout(idle); P.stream = null; }
      if (stopped || peers.get(P.name) !== P) return;
      await new Promise((r) => { P.wake = r; setTimeout(r, wait).unref?.(); });
      wait = Math.min(wait * 2, BACKOFF_MS[1]);
    }
  }
  const start = (P) => { listen(P); kick(P.name); };
  const halt = (P) => { P.stream?.abort(); P.wake?.(); };

  // The notes store (app-notes.mjs) once the app limb loaded it: the peers start.
  async function attach(s) {
    store = s;
    let saved = {};
    try { saved = JSON.parse(await readFile(statePath, 'utf8')); } catch (e) { if (e?.code !== 'ENOENT') log(`${statePath} unreadable — every peer from the start`); }
    for (const [name, p] of Object.entries(readPeers())) {
      if (NAME_RE.test(name) && peerBase(p?.url) && typeof p?.token === 'string') peers.set(name, fresh(name, peerBase(p.url), p.token, saved[name]));
    }
    for (const [id, m] of Object.entries(saved._seen ?? {})) if (NOTE_ID_RE.test(id)) seen.set(id, new Map(Object.entries(m).filter(([, h]) => Array.isArray(h) && h.every(Number.isFinite))));
    for (const n of (await store.list(0)).notes) remember(n);
    unwatch = store.watch((_, notes = []) => { for (const n of notes) remember(n); kick(); });
    full = setInterval(() => { for (const name of peers.keys()) kick(name); }, fullMs);
    full.unref?.();
    for (const P of peers.values()) start(P);
    if (peers.size) log(`${peers.size} peer(s): ${[...peers.keys()].join(', ')}`);
  }

  // A one-time operator code for the node that will dial here (as /<handle> pair <name>): { code, url, node }.
  function invite(name = '') {
    const { code } = devices.issue(String(name ?? ''));
    return { code, url: publicUrl(), node: nodeName() };
  }

  // Trades `code` at the node at `url` for its token: { peer }; throws { status, message }.
  async function add(url, code) {
    const base = peerBase(url), own = nodeName();
    if (!base) throw refusal(400, 'url: the other node\'s address, https://…');
    if (!/^\d{8}$/.test(String(code ?? '').trim())) throw refusal(400, 'code: the 8 digits its pair (or invite) gave');
    if (!store) throw refusal(503, 'this node keeps no notes (limbs.app)');
    let res;
    try {
      res = await fetchImpl(`${base}/app/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: String(code).trim(), device: own }), signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (e) { throw refusal(502, `${base} is not reachable from ${own} — ${e?.cause?.code ?? e?.message ?? e}`); }
    const doc = await res.json().catch(() => null);
    if (res.status === 401) throw refusal(400, 'the code was refused there (wrong, used or expired): ask for a new one');
    if (!res.ok || typeof doc?.token !== 'string') throw refusal(502, `${base}/app/pair answered ${res.status}`);
    const name = String(doc.node?.name ?? '');
    if (!NAME_RE.test(name)) throw refusal(502, `${base} names no node`);
    if (doc.role !== 'operator') throw refusal(400, `that code is a guest's: on ${name}, pair ${own} (an operator code)`);
    if (name.toLowerCase() === own.toLowerCase()) throw refusal(400, 'that is this node');
    if (devices.list().some((d) => d.device.toLowerCase() === name.toLowerCase())) {
      throw refusal(409, `${name} already syncs with ${own} (it is paired here as device "${name}"): one direction is enough. On ${name}, revoke device "${own}"`);
    }
    const old = peers.get(name);
    if (old) halt(old);
    const P = fresh(name, base, doc.token, old && old.url === base ? { since: old.since, pushed: old.pushed, entries: Object.fromEntries(old.entries) } : {});
    peers.set(name, P);
    writePeers();
    await saveState();
    log(`peer ${name} (${base}) added${old ? ', in place of the one of that name' : ''}`);
    start(P);
    return { peer: { name: P.name, url: P.url, status: P.status } };
  }

  async function remove(name) {
    const P = [...peers.values()].find((x) => x.name.toLowerCase() === String(name ?? '').trim().toLowerCase());
    if (!P) return null;
    peers.delete(P.name);
    halt(P);
    want.delete(P.name);
    writePeers();
    await saveState();
    log(`peer ${P.name} removed`);
    return P.name;
  }

  return {
    attach, invite, add, remove,
    list: () => [...peers.values()].map(view),
    // Settles once a running pass is done.
    stop: async () => {
      stopped = true;
      clearTimeout(timer);
      clearInterval(full);
      unwatch?.();
      for (const P of peers.values()) halt(P);
      await running;
    },
    kick,
  };
}
