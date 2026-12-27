// app.mjs — the app limb (limbs.app): egpt-android's door to this node, API v0.1. Plain HTTP on bind:port under
// /app/ (HTTPS in front at deploy). A paired device (app-devices.mjs, /pair) is the operator: its lines enter
// authorized. One conversation per being, chat id app:<being key>, its folder under conversations/app/. A door (v0.3),
// app:<being key>.<12 hex>, is an alias of one of this node's conversations, held in that conversation's own surface
// bucket by the host (onDoor, doorOf): the app as a client of that chat (v1.3, operator 2026-12-04). It shows the chat as
// its transcript records it, everyone's lines (app-door.mjs: the newest at start, then each record, transcripts.onRecord);
// what the operator writes or uploads there is posted in the chat as the operator (doorSend), and comes back as any line
// of the chat does (a Telegram bot chat's: posted by the bot as "<name>: <text>", which the limb takes as his own line). A door that
// cannot post (doorOf's readOnly: why) says so and takes no line. The real bridge behind the
// port adapter (beeper-port.mjs), as http.mjs is, so replies leave through the one sender path.
//   POST /app/pair {code, device}                    → {token, node: {name, version}}; every other call: Authorization: Bearer <token>
//   GET  /app/status                                 → status()
//                                                    every answer to a paired device carries X-Egpt-Ui: the web UI's version (uiVersionOf)
//                                                    an operator device's also has server: {disk?: {free_bytes, total_bytes} (EGPT_HOME's volume), memory?: {free_bytes, total_bytes},
//                                                    process?: {rss_bytes, heap_used_bytes}, load?: [1m, 5m, 15m] (not on Windows), last_upgrade?: {at, from, to, kind}
//                                                    (commits), update?: {waiting, behind?, to?} (the 6-hourly look at upstream)}; a field the node cannot give is left out; a guest's has no server
//   POST /app/node/restart {confirm: true}           → 202 {restarting: true}: the node's /restart (waits for turns in flight, says going down / back up in its
//                                                    own chats), audited as /restart by this device; 400 without confirm: true; 404 on a node that offers none;
//                                                    an operator device's alone (403), the cookie's write needs X-Egpt-App: 1
//   GET  /app/config                                 → {node, groups, options, pending, auto_restart} (app-config.mjs): config.yaml's catalogued options; a
//                                                    secret or personal one only as set: true|false; pending: the changed keys that wait for a restart
//   PUT  /app/config {path, value | unset: true, was} → {option, pending, auto_restart, applies: now|restart}; 400 not an option or not a value of it;
//                                                    409 no longer `was`; /app/config is an operator device's alone, else 403; 404 on a node that offers none
//                                                    path: a dotted string, or segments for an option of a named entry (GET's lists: agents, engines, profiles)
//   POST /app/config/entries {list, name, type?} · PATCH {path, name, confirm: true} · DELETE {path, confirm: true}
//                                                    → as GET: an engine or a profile added, renamed (its references with it) or removed; 409 still in use
//   GET  /app/chats                                  → [{id, title, being, emoji, last_ts, conversation, surface?, read_only?, in?, last?}]; conversation: null but
//                                                    in a door (surface: its network; title: the conversation's own name); read_only: why a door takes no line;
//                                                    in: the times (epoch ms, oldest first, at most 10) of the newest lines from others, people or beings (not
//                                                    the device's own, an edit, a stream's update, a reaction, work); none, no key. A transcript's time is its
//                                                    minute: a client tells what is new by the time and by how many lines share it
//   POST /app/chats {being}                          → {id, title, being, emoji}: get-or-create
//   POST /app/chats {being, conversation}            → {id, title, being, emoji, conversation, read_only?}: get-or-create that door
//   POST /app/chats {conversation}                   → as {being, conversation}, no being: the door already open on it (the most recently
//                                                    used), else a new one with the conversation's default being, else its first; 404 none on it
//   GET  /app/people?q=<2 characters at least>       → {people: [{contact, name, network, phone?, username?, kind?, conversation?}], unanswered: [network]}: the contacts
//                                                    of every network of the primary account and its chats of that title (app-people.mjs); operator devices only, else 403; 404 on a node
//                                                    with none (its status then has no people: true)
//   POST /app/chats {contact}                        → as a door, being: null: the 1:1 with that contact, started (nothing sent) if there is none, or that chat;
//                                                    operator devices only; 404 no such contact; 502 not opened
//   GET  /app/conversations?being=<handle>           → [{conversation, title, surface, beings, last_ts}]: where the being is resident, newest first
//   GET  /app/conversations                          → the same for every conversation with a being on it (beings: [{handle, emoji}], the default
//                                                    first; last_ts: its transcript's mtime) + chat: the id of the door open on it, or null; + in, as /app/chats, and last
//                                                    ({ who, mine?, text, kind? }: its newest line from a person or a being, app-door.mjs previewOf)
//   GET  /app/search?q=<text>&limit=<n>[&in=<conversation>][&who=<name>|&mine=1]
//                                                    → {results: [{conversation, chat, title, surface, who, mine?, ts, wid?, text, marks: [[from, to]], trunc?}], more, partial, scanned, total, facets}:
//                                                    the messages of those conversations, of the other doors and of the device's app chats (conversation: the chat's id) (the live transcript and its archives) with every word of q (or "the
//                                                    phrase"; case and accents not counted), newest first, limit 20 (at most 100); partial: stopped at its time limit;
//                                                    {cancelled: true} when a newer search of the device took its place; q under 3 characters 400; operator devices only, else 403
//                                                    facets: {chats: [{conversation, title, surface}], people: [{who, mine?}]}, of every match seen, newest first, 12 each;
//                                                    in: that conversation only (an unknown one: no result); who: that speaker's lines only; mine=1: the operator's only
//   GET  /app/chats/<id>/messages?since=<seq>        → {seq, messages: [{seq, id, wid?, from, emoji?, text, ts, edited, done, note?, kind?, work?, reactions?, transcript?}]}; wid: the chat's own id of it, in a door
//   GET  /app/chats/<id>/media?before=<ts>&limit=<n> → [{name, type, mime, ts, msg_id?, url, size?, thumb_url?, from?, caption?}]: the files of the chat folder's media/ (every node's index), newest first;
//                                                    before: epoch ms; limit 60 (at most 200); url: GET /app/files/<id>; thumb_url: the same, an image's;
//                                                    from: the sender's name, caption: the message's first line (≤ 80 chars), as the index line or the chat's log has them. A guest's: only files its own messages carry
//   GET  /app/chats/<id>/links?before=<ts>&limit=<n> → [{url, ts, msg_id, from}]: the http(s) links of the chat's messages, each url once (its newest), newest first
//   GET  /app/chats/<id>/events?since=<seq>          SSE: each message as it is posted, edited, settled, reacted to
//   GET  /app/events?since=<cursor>&node_work=1      SSE across every chat (v0.5): {cursor, chat: {id, title, being, emoji}, message, work_done?, ask?}
//                                                    ask: {chatId, id, choices?}, to an operator device, on a being's /question in a door: what POST /app/pending/<chatId>/<id> takes
//                                                    once per being message, as it settles; the last EVENTS_MAX missed first;
//                                                    no cursor: live only; X-Egpt-Cursor: the highest cursor at open
//                                                    /app/events?chats=1 (an operator device's alone) gives it {chats_changed: now}, no id, when a conversation's
//                                                    last_ts (any surface) moved; the list is re-read then; polled every CHATS_POLL_MS only while such a stream is open
//   GET  /app/work?since=<seq>                       → [{chat: {id, title, being, emoji}, message}]: every chat's work messages, newest first
//   GET  /app/node/work                              → the node's background work (v0.7), every chat and surface: nodeWork.list();
//                                                    pinned: true on a task of a being pinned to one instance (scope:)
//   GET  /app/node/heartbeats                        → every heartbeat the node runs: heartbeats.list()
//   POST /app/node/heartbeats/<id>/pause|resume|run  → that beat after it: heartbeats.act(); 404 no such beat; 409 refused
//   GET|PUT /app/node/heartbeats/<id>/yaml {yaml}    → {yaml} of a beat's own heartbeats/<name>.yaml / the beat after saving it (the loader
//                                                    reloads it; 409 and the file put back when it does not accept it, or the beat is not a file)
//   DELETE /app/node/heartbeats/<id>                 → {deleted}: the file moves to heartbeats/.deleted/, never destroyed
//   GET  /app/node/heartbeats/suggestions            → {templates: [{key, title, yaml}], chats: [{ns, surface, id, title}]}: starting points, and where they can go
//   POST /app/node/heartbeats/new {ns, name, yaml}  → the new beat, created PAUSED in that chat's heartbeats/ (ns: a chats[] entry's)
//   GET /app/node/scripts, …/suggestions, GET|PUT …/<id>/text {text}, DELETE …/<id>, POST …/new {ns, name, text}
//                                                    → the same for a chat's scripts/*.x.md ([{id, name, chat}]; no reload: plain files; delete
//                                                    moves to scripts/.deleted/; new never overwrites; 409 a refused name or an existing file)
//   GET  /app/pending                                → [{chatId, id, what: /msg|@being|/to, title, text, choices?: [names], expiresAt|null}]: the open yes / no
//                                                    questions the node waits on (the ingest asks); an operator device's alone, else 403
//   POST /app/pending/<encodeURIComponent(chatId)>/<id> {answer: yes|no|<n>} → 200: answered as the operator's text reply to that question
//                                                    (the one answerIngest the chat's own reply runs); 410 already answered or expired; 400 no such answer; 403 guest
//                                                    /app/node/* is an operator device's alone (devices.roleOf), else 403;
//                                                    /app/events?node_work=1 gives it {node_work: item} as each task starts or ends;
//                                                    without the flag the stream is v0.5/v0.6's alone (installed apps read every event so)
//   POST /app/chats/<id>/messages {text, id?, note?, reply_to?} → {message}; a repeated id (a retry) gets the first answer. In a door: once
//                                                    posted in the chat (502: not posted; 403 {read_only: true}: a door that cannot)
//                                                    reply_to: the id of a message of that chat, answered as a WhatsApp reply is: the
//                                                    line reaches the spine with replyToId (`[re #<id>]`), and replyToBot/replyToBeing
//                                                    when it is a being's; 404 no such message; in a door it is posted as a real reply
//                                                    to that message in its chat (409: the message has no id there yet)
//   POST /app/chats/<id>/messages/<msgId>/reactions {emoji, on?} → {message}: the person's reaction (on: false takes it off; 400 in
//                                                    a door); a new one is a human reaction to the spine, as on Beeper; in a door, made
//                                                    on its chat as his (502 not reacted: in a Telegram bot chat the bot's one reaction is the beings')
//   POST /app/chats/<id>/files  raw body; Content-Type, X-Filename, X-Caption?, X-Id? (percent-encoded) → {message}; ≤ 50 MB
//                                                    X-Document: 1: in a door, posted as a document (bytes untouched), not as a photo or video
//                                                    X-Batch, X-Batch-Count, X-Batch-Index: one Send of n files, one line to the being
//   GET  /app/files/<file id>                        → the bytes of a message's file, or of the offered APK
//   GET  /app/files/<file id>?view=1                 → an HTML file inline, for the reader's sandboxed frame
//   GET  /app/update?channel=stable|candidate        → {versionName, versionCode, size, file_id} of that channel in apk_dir/latest.json
//                                                    (flat {versionName, versionCode, file}: stable; or {stable, candidate}); no
//                                                    channel: stable; 404: none
//   GET  /app/download[?channel=candidate|stable]    → the APK itself (candidate by default), as an attachment; NO device needed (to install before pairing); 400/404 as update
//   DELETE /app/devices/<encodeURIComponent(name)>   → 204: that device revoked (its token stops, as /devices revoke; the caller's own too); 404 unknown; operator devices only, else 403
//   POST /app/ui/session (bearer only)               → 204, Set-Cookie egpt_app: a session (app-devices.mjs) of that device
//   GET  /app/ui/, /app/ui/<file>                    → the web UI, files of app-ui/ (v0.4: the app's Chats and Status tabs)
//   GET  /app/notes?since=<now>                      → {notes: [{id, created, updated, rev, deleted, title, body, outbox?}], now, replicas?}
//                                                    (v0.9, app-notes.mjs): the notes this node took in after since. replicas: the OTHER
//                                                    nodes sharing the notes folder with this one through Syncthing by configuration, named
//                                                    as each names itself in /app/status `node` (sync.nodes keys; [] when none); absent when notes
//                                                    sync is off or unknown. A phone pushing to this node need not push to those nodes too
//   PUT  /app/notes/<id> {body, base_rev, outbox?}   → {note}; base_rev not its rev: {note: <id>-conflict-<device>-<ts>, conflict: true}
//   DELETE /app/notes/<id> {base_rev}                → {note}, a tombstone; base_rev not its rev: {note, conflict: true}, not deleted
//   POST /app/notes/<id>/files  (X-Filename, raw body, up to MAX_FILE_BYTES) → {note, file: {name, size, mime, path}}: the file kept
//                                                    beside the note (<id>.files/<name>, synced with it), a link to it added to the body
//                                                    as a rev bump; GET /app/notes/<id>/files/<name> serves it; 404 no such note
//                                                    /app/notes is an operator device's alone, else 403; /app/events?notes=1 gives
//                                                    it {notes_changed: now} on each change
//   POST /app/transcribe (X-Filename, raw audio, up to MAX_FILE_BYTES) → {text, error?}: the node's own transcriber (as a voice note's),
//                                                    nothing posted to any chat, no model; text '' when it could not (error says why);
//                                                    501 no transcriber on this node; operator devices only, else 403
//   GET  /app/diary/<YYYY-MM-DD>?tz=<min east of UTC> → [{ts, kind: media|voice|link|note, chat?: {id, title}, msg?: {wid?, ts, who, mine?, text, trunc?}, name?, type?, title?, url?, thumb_url?, from?, caption?, note?}]:
//                                                    that local day's files, links and changed notes (a diary-* note left out), newest first; chat.id: an app chat's, else
//                                                    a conversation's; msg: the message it came in; operator devices only, else 403
//   GET  /app/avatar?conversation=<surface/id>[&person=<name>]&v=<pic> → the conversation's picture, or that of a person in
//                                                    it (a door's message: name, pic) (app-pics.mjs; jpeg, png, webp or gif, 1 MB at
//                                                    most, as its chat app has it); 404 none; operator devices only, else 403. An
//                                                    operator's /app/chats (doors) and /app/conversations give pic: <version key>
//                                                    when one is known, group: true on a group
//   GET  /app/pins                                   → {pins: [key, …]}: the operator's pinned chats (a conversation, else a chat id), in their order
//   PUT  /app/pins {pins: [key, …]}                  → {pins}: the list replaced (app-pins.json in the state dir); 400 not a list of strings; operator devices only, else 403
//   GET  /app/plugins                                → [{name, title, pending: n|null, up}] (v1.4, app-plugins.mjs): the plugins of
//                                                    limbs.app.plugins, each a web of its own on this machine; [] with none
//   POST /app/plugins/<name>/open                    → {url}: /app/p/<name>/<ticket>/, a path the WebView loads; the ticket is good for that
//                                                    plugin alone, 8 h, until the device is revoked; ask for a new one at any time; 404 no such plugin
//   ANY  /app/p/<name>/<ticket>/<path>[?query]       → the plugin's own answer (GET HEAD POST PUT DELETE), passed through; no device
//                                                    auth: the ticket is the credential, cookie and bearer are neither needed nor passed;
//                                                    the page is sandboxed (opaque origin, so relative URLs only, no cookies or storage);
//                                                    404 bad ticket, 401 expired, 502 the plugin is down
//                                                    /app/plugins is an operator device's alone, else 403; with /app/events?plugins=1 an
//                                                    operator gets {plugins_changed: now, name, pending} at open and when a number changes
//   GET  /app/contacts                               → [{kind: being|person, id, name, emoji?, node}] (v1.0): an operator's: every
//                                                    being, then every paired guest (id guest:<key>); a guest's: the operator
//                                                    (id <name>@<node>), then the beings that take it
//   POST /app/chats {person: <contact id>}           → {id, title, being: null, emoji: '', kind: 'dm', person: {id, name}}: the DM
//                                                    operator ↔ guest, app:dm.<guest key>
//   POST /app/phone/notifications [{key, app, app_label, title, text, ts, category}] → 204 (v1.1, app-phone.mjs): each new one
//                                                    (key + ts) a line of app:phone, `📱 <app_label>@[phone].app (HH:MM): <title> — <text>`
//   POST /app/phone/results {id, ok, data | error}   → 204 (body at most PHONE_RESULT_BYTES, 700 KiB); 404: no such request of this device waiting
//                                                    /app/phone is an operator device's alone, else 403; /app/events?phone=1 gives
//                                                    it {phone_request: {id, cap, args, max_result}}, no id, when a being asks its phone
//                                                    /app/events?health=1 (an operator device's alone) gives it {health: {limb, state: down|ok, since, at}}, no id, once
//                                                    when a network of the node (status.health: beeper, telegram, http, mcp) has been down 5 min, and once when it is back
//                                                    (and at open, one per limb as it is now: down if said down, else ok; a down not yet 5 min is left out)
//   GET  /app/folder?conversation=<id>&path=<rel>&sort=newest → {conversation, title, path, entries: [{name, type: dir|file,
//                                                    size, mtime, id?, mime?}]} (v1.2): a folder of a conversation (an app chat,
//                                                    a door, or one of /app/conversations), dirs first, then by name or newest
//                                                    first; dot-entries and all; a file's id: GET /app/files/<id>;
//                                                    title: <node>.<chat>.<being> (kg.an.e), display only
//   GET  /app/folder/file?conversation=<id>&path=<rel> → its bytes, as /app/files/<id> (?view=1 too); /app/folder is an
//                                                    operator device's alone, else 403
//   POST /app/folder/resolve {chat, candidates: [str]} → {found: {<candidate>: {conversation, path, type: dir|file, name,
//                                                    id?, mime?, size?}}} (v1.2): which of up to 40 paths (≤ 300 chars) a message spells
//                                                    are in that chat's folder: relative, ./, a line suffix (:12), absolute (C:\..., /c/...,
//                                                    ~/..., /home/...) if inside it, a bare file name (also in desktop/, files/, media/,
//                                                    handoffs/); `conversation` opens in /app/folder. A door's folder is its conversation's,
//                                                    whatever being it was made with; only a being's own chat, scoped, shows its room
//   /mcp, /mcp/*, /.well-known/oauth-*                the mcp limb's (mcp.mjs, limbs.mcp), served before the device auth; a connector
//                                                    device's token (role connector or visitor) is refused, 403, on every /app/* call
// Guests (v1.0, a device paired by /pair guest <name>): status is {node, version, you, beings: those that take it, operator};
// its chats are its own (app:g.<guest key>.<being key>, a being that takes it) and its DM; 403 on /app/node/*, /app/notes,
// /app/conversations and doors; another chat: 404. Its lines enter authorized: false, sender guest:<key>, its name as typed,
// within limbs.app.rate (a chatbox's rate block, per guest). An operator device sees its own chats, its doors and every DM.
// A DM's lines settle at once: each reaches the other person's /app/events. status, for every device, has you: {name, role}.
// The cookie authenticates every /app/* call as its device's bearer does; a write by cookie needs X-Egpt-App: 1 (CSRF).
// from: the handle of the being that said it (emoji: its emoji), "operator", or a guest's id; ts, last_ts: epoch ms. A being's
// text is its core alone: the app shows who speaks. name: who said a person's line, in a DM, a guest's chat or a door (from: that name).
// A message's file {id, name, size, mime, ready, failed?}: a file of that chat's conversation folder, kept as its path there
// (never shown); ready: false until an upload is saved there, then the message again as an edit; failed: true, again, if
// its save failed (or a restart cut it).
// kind: "work" (v0.6), a background-work status, with work: {state: running|done|ended, items: [{title, state, minutes}]};
// its event says work_done: true once an item of it finished.
// reactions: [{emoji, by}] (by: a being's handle, "operator", or a guest's id), once a message has had one ([] when taken off): the emoji train and
// the steer ack, placed as on Beeper — one per sender, replaced on change; in a door, as the spine places them in its chat
// (onReacted), and the chat's recorded ones. A change is no /app/events notification.
// reply_to: {id, from, text} — the message a line answers (text: its first line, clipped; a file with no words, its name), as
// the panel quotes it in the bubble. A door's original older than the panel: {wid, from, text, ts}; unknown: {id} or {wid}.
// transcript: true — the text is its audio file's transcription (a voice note in a door).
// working: true — a being at work in a door (app-door.mjs): not a message; said again at every read and stream, and it
// leaves with a frame {seq, id, gone: true}.
import { readdir, readFile, writeFile, stat, mkdir, unlink, open, realpath, rm, rename } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { join, basename, extname, relative, isAbsolute, sep } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomBytes, createHash } from 'node:crypto';
import { mentionStatus } from '../auto-mode.mjs';
import { stripInvisible } from '../invisible.mjs';
import { MIME_BY_EXT, mediaKind } from '../media-kind.mjs';
import { confinedFile } from '../spine/reply-actions.mjs';
import { savedEntry, withMediaLines, startVoiceNote } from './limb-intake.mjs';
import { transcribeVoiceNote } from '../incoming-media.mjs';
import { makeSerialByKey } from '../serial-by-key.mjs';
import { createHealthWatch } from './app-health.mjs';
import { json, readBody, sinceOf, openStream, startServer, createRetries, createPanels, windowWait, ID_RE, PING_MS, SPINE_VOICE } from './limb-panel.mjs';
import { SESSION_MS, GUEST_PREFIX, guestKey } from './app-devices.mjs';
import { HTTP_DEFAULTS } from './http.mjs';
import { createAppPlugins, PLUGIN_NAME_RE, PLUGIN_PREFIX } from './app-plugins.mjs';
import { createAppNotes, NOTE_ID_RE, MAX_NOTE_BYTES, outboxOf, filesDirOf } from './app-notes.mjs';
import { mirrorItemsOf, PHONE_KEY, PHONE_CHAT_ID, PHONE_RESULT_BYTES } from './app-phone.mjs';
import { createDoorMirror, previewOf } from './app-door.mjs';
import { operatorHeadOf } from './peer-relay.mjs';
import { createSearch, parseQuery, MIN_CHARS } from './app-search.mjs';
import { reactionAction } from '../dispatch-line.mjs';
import { mediaIndexFile } from '../room-core.mjs';
import { parseMediaIndex } from '../media-save.mjs';

export const APP_PREFIX = 'app:';
export const isAppChatId = (id) => String(id ?? '').startsWith(APP_PREFIX);
export const APP_NOTE = '(a note, sent from the app\'s notes screen)';
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const EVENTS_MAX = 200;
export const BATCH_IDLE_MS = 15_000;
export const PLUGINS_POLL_MS = 20_000;
export const CHATS_POLL_MS = 5_000;
const KEY_RE = /^[a-z0-9][a-z0-9_-]*$/;
const REPLY_CLIP = 120;   // a quoted message's first line, as the panel shows it
const DOOR_RE = /^[a-z0-9][a-z0-9_-]*\.[0-9a-f]{12}$/;   // a door's key: <being key>.<12 hex of its conversation>
const GUEST_RE = /^g\.([a-z0-9_-]+)\.([a-z0-9][a-z0-9_-]*)$/;   // a guest's chat with a being: g.<guest key>.<being key>
const DM_RE = /^dm\.([a-z0-9_-]+)$/;                            // a DM: dm.<guest key> (never 12 hex: guestKey)
const PERSON_RE = /^~\.[0-9a-f]{12}$/;                           // a door with no being, the operator's: ~.<12 hex>
const HOUR_MS = 3600_000;
const FILE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const BEAT_ACTIONS = ['pause', 'resume', 'run'];
const CHANNELS = ['stable', 'candidate'];
const MAX_CHARS = 20_000;
const MAX_PINS = 500;
const MIRROR_BYTES = 1024 * 1024;
const IN_MAX = 10, IN_FIRST_BYTES = 4 * 1024, IN_TAIL_BYTES = 32 * 1024;   // a list's `in`: the newest lines from others it names, and how much of a transcript's end is read for them
const SEARCH_PAGE = 20, SEARCH_MAX = 100;
const MESSAGES_DIR = 'app-messages';
const OPERATOR = 'operator';
const COOKIE = 'egpt_app';
const COOKIE_RE = /(?:^|;\s*)egpt_app=([^;\s]+)/;
const UI_DIR = fileURLToPath(new URL('./app-ui/', import.meta.url));
const UI_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const UI_TYPES = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', svg: 'image/svg+xml', png: 'image/png' };
const UI_CSP = "default-src 'self'; connect-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; style-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const FILE_CSP = "default-src 'none'; sandbox";
const UI_META = '<meta name="egpt-ui" content="';   // index.html's, filled by ui() with the version the page then runs
// The reader's frame: still no script and no request; the page's own styles and data: images, framed by the UI alone.
const VIEW_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox; frame-ancestors 'self'";
const FOLDER_IDS_MAX = 10_000;
const MEDIA_PAGE = 60, MEDIA_PAGE_MAX = 200, CAPTION_MAX = 80;   // a media or links page
const COPY_MS = 2000, HIT_TEXT_MAX = 2000;   // the diary: two accounts' stamps of one message apart; the text a jump carries
const RESOLVE_MAX = 40, RESOLVE_LEN = 300;   // POST /app/folder/resolve: candidates answered, and the longest
const BARE_DIRS = ['', 'desktop', 'files', 'media', 'handoffs'];   // where a bare file name is looked for, in a folder

// A chat's key → { being (its key, null in a DM or app:phone), door?, guest? (guest:<key>), dm?, phone? }; null: no app chat's.
const chatKind = (key) => {
  if (key === PHONE_KEY) return { being: null, phone: true };
  if (KEY_RE.test(key)) return { being: key };
  if (DOOR_RE.test(key)) return { being: key.split('.')[0], door: true };
  if (PERSON_RE.test(key)) return { being: null, door: true };
  const g = GUEST_RE.exec(key);
  if (g) return { being: g[2], guest: `${GUEST_PREFIX}${g[1]}` };
  const d = DM_RE.exec(key);
  return d ? { being: null, guest: `${GUEST_PREFIX}${d[1]}`, dm: true } : null;
};
export const appChatOf = (chatId) => (isAppChatId(chatId) ? chatKind(String(chatId).slice(APP_PREFIX.length)) : null);
const keyOfGuest = (id) => id.slice(GUEST_PREFIX.length);
const guestChatKey = (guest, being) => `g.${keyOfGuest(guest)}.${being}`;
export const guestChatId = (guest, being) => `${APP_PREFIX}${guestChatKey(guest, being)}`;
const posInt = (v, d) => (Number.isInteger(v) && v > 0 ? v : d);

const mimeOf = (name) => MIME_BY_EXT[extname(name).slice(1).toLowerCase()] ?? 'application/octet-stream';
const disposition = (name, how = 'attachment') => `${how}; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
// A header's percent-encoded text ('+' a space, as URLEncoder writes it): '' when absent, null when it does not decode.
const headerText = (req, k) => { try { return stripInvisible(decodeURIComponent(String(req.headers[k] ?? '').replace(/\+/g, ' '))); } catch { return null; } };
const refusal = (status, error, more = {}) => Object.assign(new Error(error), { status, more });
// X-Batch, X-Batch-Count, X-Batch-Index: { id, count, index }; none: null; malformed: false.
function batchHeaders(req) {
  const id = req.headers['x-batch'];
  if (id == null) return null;
  const count = Number(req.headers['x-batch-count']), index = Number(req.headers['x-batch-index']);
  return typeof id === 'string' && ID_RE.test(id) && Number.isInteger(count) && Number.isInteger(index) && index >= 0 && index < count ? { id, count, index } : false;
}

// `path` inside `dir` (confinedFile: no escape, links followed), a regular file: { abs, rel, size, mtimeMs } or { why }.
async function inDir(dir, path) {
  const f = confinedFile(dir, path);
  if (!f.ok) return { why: f.reason };
  const st = await stat(f.path).catch(() => null);
  return st?.isFile() ? { abs: f.path, rel: relative(dir, f.path), size: st.size, mtimeMs: st.mtimeMs } : { why: `${basename(f.path)} is not a file` };
}

// `path` in a conversation's folder ('' or '.': the folder itself), as inDir confines it, links followed: { abs, rel (with '/'), st } or { why }.
async function inFolder(dir, path) {
  const p = String(path ?? '');
  const f = p === '' || p === '.' ? { ok: true, path: dir } : confinedFile(dir, p);
  if (!f.ok) return { why: f.reason };
  const real = await realpath(f.path).catch(() => null);
  const st = real ? await stat(real).catch(() => null) : null;
  if (!st) return { why: `"${p}" not found` };
  const rel = relative(dir, f.path);
  return { abs: f.path, rel: rel.split(sep).join('/'), st };
}

// A path as a message spells it, as a folder can take it: the line suffix off, \ as /, ~/ the home, /c/ a drive (Windows); null: none.
function spelled(c) {
  let p = String(c).trim().replace(/\\/g, '/').replace(/(?<=.):\d+(?::\d+)?$/, '');
  if (p.startsWith('~/')) p = `${homedir().replace(/\\/g, '/')}${p.slice(1)}`;
  if (process.platform === 'win32') p = p.replace(/^\/([A-Za-z])(?=\/)/, '$1:');
  return p.replace(/\/+$/, '') || null;
}

// The first `n` bytes of a file.
async function head(path, n) {
  const fh = await open(path);
  try { const { buffer, bytesRead } = await fh.read(Buffer.alloc(n), 0, n, 0); return buffer.subarray(0, bytesRead); }
  finally { await fh.close(); }
}

// The request body into `path`: its size, or null over `max` (declared or streamed), the rest read off and dropped.
const bodyToFile = (req, path, max) => new Promise((resolve, reject) => {
  let size = 0, over = Number(req.headers['content-length']) > max, failed = null;
  const out = over ? null : createWriteStream(path);
  out?.on('error', (e) => { failed ??= e; req.resume(); });
  req.on('data', (b) => {
    if (over || failed) return;
    size += b.length;
    if (size > max) { over = true; out.destroy(); return; }
    if (!out.write(b)) { req.pause(); out.once('drain', () => req.resume()); }
  });
  req.on('end', () => {
    if (over || failed) { out?.destroy(); return failed ? reject(failed) : resolve(null); }
    out.end();
    out.once('close', () => (failed ? reject(failed) : resolve(size)));
  });
  req.on('error', (e) => { out?.destroy(); reject(e); });
  req.on('close', () => { if (!req.complete) { out?.destroy(); reject(new Error('upload cut short')); } });
});

// The web UI's version: a hash of the names and contents of the files ui() serves; null with none. Read once, at the
// limb's start: they change on an upgrade, which restarts the node.
async function uiVersionOf(dir) {
  const hash = createHash('sha256');
  let files = 0;
  for (const name of (await readdir(dir).catch(() => [])).sort()) {
    const body = UI_FILE_RE.test(name) && UI_TYPES[extname(name).slice(1)] ? await readFile(join(dir, name)).catch(() => null) : null;
    if (body) { hash.update(`${name}\0${body.length}\0`).update(body); files++; }
  }
  return files ? hash.digest('base64url').slice(0, 16) : null;
}

export async function startAppBridge({
  bind = '127.0.0.1',
  port,
  stateDir = null,
  msgIds = null,              // src/msg-id.mjs: the `#mmdd-hhmmss` display ids; null = platform ids shown
  devices,                    // createAppDevices (app-devices.mjs)
  node = () => ({}),          // () → { name, version }
  status = async () => ({}),  // () → GET /app/status's body, an operator's
  restart = null,             // async (device) → asks the node's /restart (the spine's one lifecycle exit); null: POST /app/node/restart is 404
  config = null,              // app-config.mjs createAppConfig: { read(), write(body, device) }; null: /app/config 404
  beingOf = () => null,       // (handle or key) → { key, handle, name, emoji } of a being on this node, or null
  signsOf = undefined,        // (being key or name) → the visible signs that close its posts, outermost first: not in a list's line
  beingsFor = async () => [], // (guest id | null) → [{ key, handle, name, emoji }]: the beings that take that guest; null: every one
  people = null,              // app-people.mjs createAppPeople: { search(q), start(contact) → conversation | null }; null: /app/people 404
  botName = () => null,       // () → the name this node's Telegram bot shows under, or null
  pics = null,                // app-pics.mjs createAppPics: a conversation's picture; null: no `pic`, /app/avatar 404
  onChat = async () => {},    // ({ chatId, chatName, being }), awaited by POST /app/chats: the conversation, that being resident
  conversations = async () => [],   // (being key, or null: every being) → [{ conversation, title, surface, beings, last_ts, transcript (its path) }] a door may open, newest first
  onDoor = async () => null,  // ({ chatId, being, conversation }) → the door, made if new: { surface, conversation, title }; null: no such conversation
  doorOf = async () => null,  // (chatId) → that door's { surface, conversation, title, transcript (its path), readOnly (why it takes no line, or null) } now, or null: its alias is gone
  transcripts = null,         // { read: async (path) → its text or null, onRecord: (fn({ path, entry } | { path, being, streaming })),
                              //   stat: async (path) → { size, mtimeMs } or null, bytes: async (path, from) → its bytes from there (a Buffer) or null }: the transcript service's
  onAskFiled = null,          // (fn(ask)): each open question the node files (boot: the ingest asks' add), so a /question's event can wait for it
  askWaitMs = 5000,           // how long such an event waits for its question before it goes without `ask`
  onReacted = null,           // (fn({ chatId, msgId, being, emoji, remove, account })): each reaction the spine places or takes off (sender.mjs makeOutbound)
  doorSend = null,            // async ({ chatId, text, file, document, replyTo }) → { id }: a door's line (file: a path, text its caption; replyTo: the chat's id of the message it answers) posted in its chat as the operator; throws
  doorReact = null,           // async ({ chatId, msgId, emoji, on }): the operator's reaction on a door's message, in its chat (msgId: the chat's own id of it); throws
  toOgg = null,               // async (input, output): any audio as Opus/ogg, for a voice note a door posts; null: posted as it came
  timeZone = null,            // the transcript's clock (default_time_zone): a door's lines' times
  folderOf = async () => null,   // (chatId) → its conversation folder (absolute), or null
  ownTranscript = async () => null,   // (chatId) → the transcript of an app chat that is no door (its path), or null
  roomOf = async () => null,     // (chat) → { surface, slug, dir } of its being's room when the being is scoped (agent/<name>), else null; the folder view of that being's own chat (not a door) shows it
  conversationFolder = async () => null,   // (a conversation of /app/conversations) → { dir, title }, or null
  nodeWork = null,            // { list: async () → [item], onChange: (fn(item)) }: the node's background work (v0.7)
  pending = async () => [],   // () → the live open questions: [{ chatId, id, what, title, text, choices?, expiresAt }]
  answerPending = async () => 'gone',   // (chatId, id, answer: 'yes'|'no'|n) → 'ok' | 'gone' (no such live question) | 'bad' (not an answer to it)
  heartbeats = null,          // { list: async () → [beat], act: async (id, pause|resume|run, device) → beat or null; throws { refused };
                              //   source(id) → {yaml}|null, save(id, yaml, device) → beat|null, remove(id, device) → {deleted}|null,
                              //   suggestions() → {templates, chats}, create({ns, name, yaml}, device) → beat|null }
  scripts = null,             // { list, source(id) → {text}|null, save(id, text), remove(id), suggestions(), create({ns, name, text}) }: a chat's scripts/*.x.md, the same shape
  apkDir = null,              // limbs.app.apk_dir: latest.json beside the APK it names
  notesDir = null,            // EGPT_HOME/notes: the operator's notes (app-notes.mjs); null: /app/notes 404
  notesReplicas = () => null, // () → names of the other nodes sharing the notes folder (syncthing.mjs notesReplicas), or null: no `replicas`
  plugins = null,             // limbs.app.plugins { <name>: { title, url, pending?, token: () → the token or null } } (app-plugins.mjs); null: none
  pluginFetch = fetch,        // seam: the plugins' HTTP
  pluginTimers = { set: setTimeout, clear: clearTimeout },   // seam: the plugins' poll
  health = null,              // () → { limb: 'ok'|'down' }: the node's networks (status().health); told over ?health=1 (app-health.mjs)
  phone = null,               // createAppPhone (app-phone.mjs): the operator's phone (v1.1); null: /app/phone 404
  operatorName = OPERATOR,    // limbs.app.operator_name: the sender name the operator's lines enter under
  rate = null,                // limbs.app.rate: a guest's, as a chatbox's { messages, minutes, turns_per_identity_per_hour }
  uiDir = UI_DIR,             // the web UI's files
  secretsPage = null,         // the secrets page (http-secrets.mjs createSecretsPage, base '/'): (req, res, url, [token, …]) → handled?; /secret/… is served before, and without, the device auth: its own auth is the session token + the chat's code. Falsy return: not served here (404)
  mcpPage = null,             // the mcp limb's door (mcp.mjs): { serves(pathname) → is it its path?, serve(req, res, url) }; served before the device auth, its own is the connector's token. null: those paths are 404
  screenPage = null,          // a desktop node's browser screen (browser-screen.mjs createScreenHub): /screen/<token>/… is served before the device auth too (its own: the token + the owner cookie); .serve(req, res, url, [token, …]), .upgrade(req, socket, head, [token, …]) for its WebSocket, .enabled(): limbs.app.public_url is set
  onMedia = null,             // the host's save of an incoming file (media.mjs), as every limb's: meta → the saved path
  transcribe = null,          // the node's transcriber, resolveTranscriptionService(chatId) its verdict for a chat, transcribeCfg its config: a voice note's transcription, as every limb's (limb-intake startVoiceNote)
  transcribeCfg = null,
  outboundFor = null,         // boot's one placement of a reaction, as the other limbs': the 🎧 on a voice note while it is transcribed
  resolveTranscriptionService = async () => ({ enabled: false, postsBack: false }),
  postsBackDelayMs = 0,
  mediaDir = join(tmpdir(), 'egpt-app'),   // an upload until it is saved
  batchIdleMs = BATCH_IDLE_MS,   // a batch's wait for its next file
  batchTimers = { set: setTimeout, clear: clearTimeout },   // seam: the batch's idle timer
  wakeWords,
  addressWithoutAt = true,
  onIncoming,
  onLog: log = () => {},
  now = () => Date.now(),
} = {}) {
  const keyOf = (chatId) => (isAppChatId(chatId) ? String(chatId).slice(APP_PREFIX.length) : null);
  const handleOf = (key) => beingOf(key)?.handle ?? key;
  const titleOf = (key) => beingOf(key)?.name || handleOf(key);
  const emojiOf = (key) => beingOf(key)?.emoji ?? '';
  // A conversation's name: a door's, its conversation's own; a guest's `<being handle>.<guest key>`,
  // a DM's `dm.<guest key>`; else the being's.
  const nameOf = (chat, door) => (door ? door.title
    : chat.dm ? `dm.${keyOfGuest(chat.guest)}` : chat.guest ? `${handleOf(chat.being)}.${keyOfGuest(chat.guest)}` : titleOf(chat.being));
  // A conversation's folder as the operator names it: <node>.<chat>.<being> (kg.an.e), lowercased, spaces folded; no single
  // being: <node>.<chat>. A being's own chat's chat is app.
  const dotted = (...parts) => [node().name, ...parts].filter(Boolean).map((p) => String(p).trim().toLowerCase().replace(/\s+/g, '-')).join('.');
  const folderTitle = (chat, door) => (door ? dotted(door.title, handleOf(chat.being))
    : chat.dm ? dotted('dm', keyOfGuest(chat.guest)) : dotted(chat.guest ? keyOfGuest(chat.guest) : 'app', handleOf(chat.being)));
  const operator = String(operatorName ?? '').trim() || OPERATOR;
  const operatorId = () => `${guestKey(operator) || OPERATOR}@${node().name ?? ''}`.toLowerCase();
  const guestName = (id) => devices.guests?.().find((g) => g.id === id)?.name ?? keyOfGuest(id);
  // The person a device is: the operator, or a guest (id null: a guest device with no person, which sees nothing).
  const whoOf = (device) => (devices.roleOf(device) === 'operator' ? { role: 'operator', id: OPERATOR, name: operator, device } : { role: 'guest', id: null, name: null, ...devices.personOf?.(device) });
  const sees = (who, chat) => (who.role === 'operator' ? !chat.guest || !!chat.dm : who.id != null && chat.guest === who.id);
  const reachable = async (who) => (who.role === 'operator' ? beingsFor(null) : who.id ? beingsFor(who.id) : []);
  // A chat as a device lists it: a DM named for the other person.
  const cardFor = (chat, door, who) => {
    if (!chat.dm) return { id: chat.chatId, title: chat.guest ? titleOf(chat.being) : nameOf(chat, door), being: handleOf(chat.being), emoji: emojiOf(chat.being), ...(door?.readOnly ? { read_only: door.readOnly } : {}) };
    const person = who.role === 'operator' ? { id: chat.guest, name: guestName(chat.guest) } : { id: operatorId(), name: operator };
    return { id: chat.chatId, title: person.name, being: null, emoji: '', kind: 'dm', person };
  };
  // The message a line answers, as its quote: who said it and its first line; its id alone if it has left the log.
  // m.reply: its id in the panel; m.replyWid (a door's transcript line): the chat's id; m.quote: that one when the panel has not got it.
  const quoted = (m, chat) => {
    const t = m.reply ? chat.log.find((x) => x.id === m.reply) : chat.log.findLast((x) => x.wid === m.replyWid);
    const of = t ?? m.quote;
    if (!of) return m.reply ? { id: m.reply } : { wid: m.replyWid };
    const by = of.from === 'being' ? (of.being ?? chat.being) : null;
    const first = String(of.text || of.file?.name || '').trim().split('\n')[0];
    return { ...(t ? { id: t.id } : { wid: m.replyWid, ts: of.ts }), from: by ? handleOf(by) : of.from, text: first.length > REPLY_CLIP ? `${first.slice(0, REPLY_CLIP).trimEnd()}…` : first };
  };
  // A being's message: the being that said it (the persona its send named), else the chat's.
  const view = (m, chat) => {
    const by = m.from === 'being' ? (m.being ?? chat.being) : null;
    return {
      seq: m.seq, id: m.id, from: by ? handleOf(by) : m.from, ...(by ? { emoji: emojiOf(by) } : {}), ...(m.name ? { name: m.name } : {}), text: m.text, ts: m.ts, edited: !!m.edited, done: m.done,
      ...(m.wid != null ? { wid: String(m.wid) } : {}),
      ...(m.note ? { note: true } : {}),
      ...(m.reply || m.replyWid ? { reply_to: quoted(m, chat) } : {}),
      ...(!by && m.name && chat.conversation ? pics?.person(chat.conversation, m.name) : {}),
      ...(m.file ? { file: { id: m.file.id, name: m.file.name, size: m.file.size, mime: m.file.mime, ready: m.file.path != null, ...(m.file.failed ? { failed: true } : {}) } } : {}),
      ...(m.kind === 'work' ? { kind: 'work', work: m.work } : {}),
      ...(m.working ? { working: true } : {}),
      ...(m.transcript ? { transcript: true } : {}),
      ...(m.reactions ? { reactions: [...new Map(m.reactions.map((r) => [`${r.emoji} ${r.by}`, { emoji: r.emoji, by: handleOf(r.by) }])).values()] } : {}),
    };
  };
  const newFileId = () => randomBytes(16).toString('base64url');
  const lastTs = (chat) => chat.log.findLast((m) => !m.working)?.ts ?? 0;
  const inChat = async (chat, path) => inDir(await folderOf(chat.chatId), path);
  const messagesDir = stateDir ? join(stateDir, MESSAGES_DIR) : null;
  // A DM's every line settles, so each reaches the other person's /app/events.
  const panels = createPanels({ dir: messagesDir, now, log, view, onSettled: settled, settles: (chat, m) => m.from === 'being' || !!chat.dm });
  const chats = new Map();   // a chat's key (chatKind) → its panel
  const chatOf = (chatId) => chats.get(keyOf(chatId)) ?? null;
  const openChat = (key, said) => panels.open(key, said, { chatId: `${APP_PREFIX}${key}`, ...chatKind(key) });
  for (const f of messagesDir ? await readdir(messagesDir).catch(() => []) : []) {
    const key = f.replace(/\.json$/, '');
    if (key === f || !chatKind(key)) continue;
    const said = await panels.readLog(key);
    for (const m of said ?? []) if (m.file && m.file.path == null && m.from !== 'being') m.file.failed = true;   // its save was cut
    if (said) chats.set(key, openChat(key, said));
  }
  // A door's conversation now (and its name, kept for getChatName; its transcript, the records it shows), or null: gone.
  // A being's own chat: null.
  const doorNow = async (chat) => {
    if (!chat.door) return null;
    const door = await doorOf(chat.chatId);
    if (door) { chat.title = nameOf(chat, door); chat.path = door.transcript ?? null; chat.to = door.to ?? null; chat.conversation = door.conversation; }
    return door;
  };
  // A door's panel: seeded from its conversation's transcript at start and when made, then each record of that file, in
  // order; its reads wait for them.
  const mirror = createDoorMirror({ panels, beingOf, operator, botName, node, mimeOf, fileAt: (chat, path) => inChat(chat, path), signsOf, timeZone, now,
    platformIdOf: (chat, id) => (chat.to ? msgIds?.resolve(chat.to, id) ?? null : null),
    mediaNames: async (chat) => { const dir = await folderOf(chat.chatId); return dir ? readdir(join(dir, 'media')).catch(() => []) : []; },
    mediaIndex: async (chat) => { const dir = await folderOf(chat.chatId); return dir ? readFile(join(dir, 'media', mediaIndexFile()), 'utf8').catch(() => '') : ''; } });
  const inMirror = (chat, fn) => (chat.mirroring = (chat.mirroring ?? Promise.resolve()).then(fn).catch((e) => log(`${chat.chatId}: ${e?.message ?? e}`)));
  const atWork = new Map();   // transcript path → its open turns: id → { being, state, ahead }
  // A turn's record: kept by path, so a door made mid-turn shows it too.
  const turned = ({ path, being, turn: { id, state, ahead } }) => {
    const open = atWork.get(path) ?? new Map(), was = open.get(id);
    if (state === 'done') open.delete(id); else open.set(id, { being, state, ahead });
    if (open.size) atWork.set(path, open); else atWork.delete(path);
    return { open: [...open.values()], ended: state === 'done' && was?.state === 'working' ? was : null };
  };
  const openDoor = (chat) => inMirror(chat, async () => {
    const door = await doorNow(chat);
    if (!door?.transcript || !transcripts) return;
    await mirror.seed(chat, await transcripts.read(door.transcript));
    mirror.working(chat, [...(atWork.get(chat.path)?.values() ?? [])]);
    chat.seeded = true;
  });
  for (const chat of chats.values()) if (chat.door) openDoor(chat);
  // `in` and `last` of a conversation: its transcript's lines from others, and its newest line. Read once at its end, then
  // only what was added, kept by size and mtime; a half-written line waits for its end.
  const heard = new Map();     // transcript path → { size, mtimeMs, read: bytes taken in, ts: the newest IN_MAX, last }
  const hearing = new Map();   // transcript path → the read now under way
  async function heardIn(path) {
    const st = await transcripts?.stat?.(path);
    if (!st) return [];
    const was = heard.get(path);
    if (was && was.size === st.size && was.mtimeMs === st.mtimeMs) return was.ts;
    const more = was && st.size > was.size && st.size - was.read <= IN_TAIL_BYTES;
    // Anew: a small end of it first, which says enough for most chats; a list of hundreds is read at once.
    let got = null;
    for (const tail of more ? [0] : [IN_FIRST_BYTES, IN_TAIL_BYTES]) {
      const from = more ? was.read : Math.max(0, st.size - tail);
      const buf = await transcripts.bytes(path, from);
      if (!buf) return was?.ts ?? [];
      const skip = more || !from ? 0 : (buf.indexOf('\n\n') + 2 || buf.length);   // the half line the tail starts in
      const end = buf.subarray(skip).lastIndexOf('\n\n');
      const whole = end < 0 ? Buffer.alloc(0) : buf.subarray(skip, skip + end + 2);
      got = { ...mirror.read(whole.toString('utf8'), st.mtimeMs), read: from + skip + whole.length };
      if (!from || (got.ts.length >= IN_MAX && got.last)) break;
    }
    const ts = [...(more ? was.ts : []), ...got.ts].slice(-IN_MAX);
    heard.set(path, { size: st.size, mtimeMs: st.mtimeMs, read: got.read, ts, last: got.last ?? (more ? was.last : null) });
    return ts;
  }
  const inOf = (path) => {
    if (!path) return [];
    let p = hearing.get(path);
    if (!p) hearing.set(path, p = heardIn(path).catch((e) => { log(`in ${path}: ${e?.message ?? e}`); return heard.get(path)?.ts ?? []; }).finally(() => hearing.delete(path)));
    return p;
  };
  // GET /app/search: one at a time per device (a new one ends the last), ended too when the client leaves.
  const search = transcripts && createSearch({ transcripts, visible: mirror.visible });
  const searching = new Map();   // device → its AbortController
  // Every chat of the list: /app/conversations, a door on none of them, and the app's own chats.
  async function searched(who) {
    const list = [...await conversations(null)], listed = new Set(list.map((c) => c.conversation));
    for (const chat of chats.values()) {
      const conversation = chat.door ? chat.conversation : chat.chatId;
      if (!conversation || listed.has(conversation) || !sees(who, chat)) continue;
      const transcript = chat.door ? chat.path : await ownTranscript(chat.chatId);
      if (!transcript) continue;
      listed.add(conversation);
      list.push({ conversation, title: chat.door ? chat.title : cardFor(chat, null, who).title, surface: chat.door ? conversation.split('/')[0] : 'app', last_ts: lastTs(chat), transcript });
    }
    return list;
  }
  // An app chat's messages have no wid: a result there is found by its text.
  const inApp = ({ wid, ...x }) => ({ ...x, chat: x.conversation });
  async function searchCall(res, device, url) {
    const q = url.searchParams.get('q') ?? '', asked = Number(url.searchParams.get('limit'));
    if (!parseQuery(q)) return json(res, 400, { error: `q: ${MIN_CHARS} characters at least` });
    const ctl = new AbortController();
    searching.get(device)?.abort();
    searching.set(device, ctl);
    res.on('close', () => ctl.abort());
    try {
      const open = await openDoors();
      const r = await search.run({ q, conversations: await searched(whoOf(device)), limit: Number.isInteger(asked) && asked > 0 ? Math.min(asked, SEARCH_MAX) : SEARCH_PAGE, signal: ctl.signal,
        within: url.searchParams.get('in'), who: url.searchParams.get('who'), mine: url.searchParams.get('mine') === '1' });
      if (r.cancelled) return res.writableEnded || res.destroyed ? null : json(res, 200, r);
      return json(res, 200, { ...r, results: r.results.map((x) => (isAppChatId(x.conversation) ? inApp(x) : { ...x, chat: open.get(x.conversation)?.chat.chatId ?? null })) });
    } finally { if (searching.get(device) === ctl) searching.delete(device); }
  }
  const withIn = (ts) => (ts.length ? { in: ts } : {});
  const withLast = (last) => (last ? { last } : {});
  // `last` of a conversation, from what inOf just took in.
  const lastOf = (path) => withLast(heard.get(path)?.last);
  // `last` of an app chat with no transcript of its own: its log's newest line.
  const lastSaid = (chat, who) => {
    for (let i = chat.log.length - 1; i >= 0; i--) {
      const m = chat.log[i];
      if (m.kind === 'work' || m.note) continue;
      const by = m.from === 'being' ? (m.being ?? chat.being) : null;
      const mine = m.from === who.id;
      const file = m.file?.name ?? null;
      const last = previewOf({ who: by ? titleOf(by) : m.name ?? (m.from === 'operator' ? operator : m.from), mine, text: m.text, path: file });
      if (last) return last;
    }
    return null;
  };
  transcripts?.onRecord((r) => {
    const turns = r.turn ? turned(r) : null;
    for (const chat of chats.values()) {
      if (chat.door) inMirror(chat, () => (chat.path !== r.path ? null : turns ? mirror.working(chat, turns.open, turns.ended) : r.entry != null ? mirror.entry(chat, r.entry) : mirror.stream(chat, r.being, r.streaming)));
    }
  });
  // The spine names the line by the platform's id; the record, and so the door's message, by the id shown (msg-id.mjs).
  onReacted?.((r) => {
    for (const chat of chats.values()) if (chat.door && chat.to === r.chatId) inMirror(chat, () => mirror.reacted(chat, { ...r, msgId: msgIds?.displayOf(r.chatId, r.msgId) ?? r.msgId }));
  });
  const operatorOnly = (device) => devices.roleOf(device) === 'operator';
  const posted = createRetries();
  const streams = new Map();   // device → its open SSE responses: a revoke ends them
  devices.onRevoke((device) => { for (const res of streams.get(device) ?? []) res.end(); streams.delete(device); pluginsApi.revoke(device); });
  const hold = (device, res) => {
    const own = streams.get(device) ?? new Set();
    streams.set(device, own.add(res));
    res.on('close', () => own.delete(res));
  };
  // GET /app/events: a stream { res, last } takes only an event past its last cursor, and its backlog and the live
  // events go through one queue, so none repeats or comes out of order.
  const feeds = new Set();
  const healthWatch = createHealthWatch({ now });
  let feeding = Promise.resolve();
  const inFeed = (fn) => { feeding = feeding.then(fn).catch((e) => log(`events: ${e?.message ?? e}`)); };
  // The chat as an event names it to `who`, or null: a door whose alias is gone.
  const cardOf = async (chat, who) => {
    const door = await doorNow(chat);
    return chat.door && !door ? null : cardFor(chat, door, who);
  };
  const workDone = (m) => m.kind === 'work' && (m.work?.state !== 'running' || (m.work.items ?? []).some((x) => x.state !== 'running'));
  const feed = (s, cursor, chat, message, ask = null) => {
    if (cursor <= s.last) return;
    s.last = cursor;
    s.sent++;
    panels.put(s.res, `id: ${cursor}\ndata: ${JSON.stringify({ cursor, chat, message, ...(workDone(message) ? { work_done: true } : {}), ...(ask ? { ask } : {}) })}\n\n`);
  };
  const askWaiters = new Set();
  onAskFiled?.(() => { for (const w of askWaiters) w(); });
  // A being's message in a door that is an open /question (its text is the question's, the newest of equal ones): what
  // POST /app/pending/<chatId>/<id> takes, else null.
  const askOf = async (chat, m) => {
    if (!chat.door || !chat.to || m.from !== 'being') return null;
    const q = (await pending()).findLast((p) => p.what === '/question' && p.chatId === chat.to && String(p.text ?? '').trim() === m.text.trim());
    return q ? { chatId: q.chatId, id: q.id, ...(q.choices ? { choices: q.choices } : {}) } : null;
  };
  // A node work item (v0.7): to an operator's streams opened with ?node_work=1, in the one queue; no id, so a resume stays
  // on the messages' cursor.
  nodeWork?.onChange((item) => inFeed(() => {
    for (const s of feeds) if (s.nodeWork) { s.sent++; panels.put(s.res, `data: ${JSON.stringify({ node_work: item })}\n\n`); }
  }));
  // A notes change (v0.9): {notes_changed: now} to an operator's streams opened with ?notes=1, likewise with no id.
  const notesHeard = new Set();   // the node's own listeners (port.notes.onChange), told with the feeds
  const notes = notesDir ? createAppNotes({
    dir: notesDir, indexPath: stateDir ? join(stateDir, 'app-notes.json') : null, now, log: (m) => log(`notes: ${m}`),
    onChange: (n) => { for (const f of notesHeard) try { f(n); } catch (e) { log(`notes: listener — ${e?.message ?? e}`); } inFeed(() => { for (const s of feeds) if (s.notes) { s.sent++; panels.put(s.res, `data: ${JSON.stringify({ notes_changed: n })}\n\n`); } }) },
  }) : null;
  await notes?.load().catch((e) => log(`notes: not loaded — ${e?.message ?? e}`));
  // The plugins (v1.4): their pending numbers are polled, one look for all the streams opened with ?plugins=1, only while one is open.
  const pluginsApi = createAppPlugins({ plugins: plugins ?? {}, isOperator: operatorOnly, fetch: pluginFetch, now, log: (m) => log(`plugins: ${m}`) });
  const pluginsWatching = () => [...feeds].some((s) => s.plugins);
  let pluginsLast = new Map(), pluginsTimer = null, pluginsBusy = Promise.resolve();
  const pluginsStopTimer = () => { pluginTimers.clear(pluginsTimer); pluginsTimer = null; };
  const pluginsLook = () => {
    pluginsBusy = pluginsBusy.then(async () => {
      if (!pluginsWatching()) { pluginsLast = new Map(); return; }
      const now_ = await pluginsApi.pendings();
      inFeed(() => {
        for (const s of feeds) {
          if (!s.plugins) continue;
          const first = !s.pluginsSeen;
          s.pluginsSeen = true;
          for (const [name, n] of now_) {
            if (n === null || (!first && pluginsLast.get(name) === n)) continue;
            s.sent++;
            panels.put(s.res, `data: ${JSON.stringify({ plugins_changed: now(), name, pending: n })}\n\n`);
          }
        }
        for (const [name, n] of now_) if (n !== null) pluginsLast.set(name, n);
      });
      if (!pluginsTimer && pluginsWatching() && !stopped) pluginsTimer = pluginTimers.set(() => { pluginsTimer = null; pluginsLook(); }, PLUGINS_POLL_MS);
    }).catch((e) => log(`plugins: ${e?.message ?? e}`));
    return pluginsBusy;
  };
  // The conversations' last_ts (every surface, so a WhatsApp line too): one look for all the streams opened with ?chats=1, only while one is open.
  const chatsWatching = () => [...feeds].some((s) => s.chats);
  const sayChats = () => inFeed(() => { for (const s of feeds) if (s.chats) { s.sent++; panels.put(s.res, `data: ${JSON.stringify({ chats_changed: now() })}\n\n`); } });
  const picsOff = pics?.onChange(sayChats);   // a picture learned: the lists are read again
  const picOf = (conversation) => pics?.info(conversation) ?? {};
  let chatsSig = null, chatsTimer = null, chatsBusy = Promise.resolve();
  const chatsReset = () => { pluginTimers.clear(chatsTimer); chatsTimer = null; chatsSig = null; };
  const chatsLook = () => {
    chatsBusy = chatsBusy.then(async () => {
      if (!chatsWatching()) return chatsReset();
      // …and the chats with a person, which /app/conversations does not list.
      const persons = await Promise.all([...chats.values()].filter((c) => c.door && !c.being && c.path).map(async (c) => [c.key, (await transcripts?.stat?.(c.path))?.mtimeMs ?? 0]));
      const sig = JSON.stringify([(await conversations(null)).map((c) => [c.conversation, c.last_ts ?? 0]), persons]);
      const changed = chatsSig !== null && sig !== chatsSig;
      chatsSig = sig;
      if (changed) sayChats();
      if (!chatsTimer && chatsWatching() && !stopped) chatsTimer = pluginTimers.set(() => { chatsTimer = null; chatsLook(); }, CHATS_POLL_MS);
    }).catch((e) => log(`chats: ${e?.message ?? e}`));
    return chatsBusy;
  };
  const stopNotesWatch = notes?.watch() ?? (() => {});   // a replica another node's Syncthing wrote reaches the devices
  // A /question's message is recorded before boot files its ask: wait (askWaitMs) for the filing, no polling.
  const askFiled = (chat, m) => new Promise((resolve) => {
    const done = (ask) => { clearTimeout(timer); askWaiters.delete(look); resolve(ask); };
    const look = () => askOf(chat, m).then((ask) => ask && done(ask), () => {});
    const timer = setTimeout(() => { log(`${chat.chatId}: a /question's ask was not filed within ${askWaitMs} ms — its event goes without ask`); done(null); }, askWaitMs);
    timer.unref?.();
    askWaiters.add(look);
    look();
  });
  // To every stream whose device sees the chat, but its own person's line.
  function settled(chat, m) {
    const cursor = m.settled, message = view(m, chat);
    inFeed(async () => {
      const to = [...feeds].filter((s) => sees(s.who, chat) && m.from !== s.who.id);
      if (!to.length) return;
      const door = await doorNow(chat);
      const ask = !chat.door || door ? await askOf(chat, m).catch(() => null) ?? (m.question ? await askFiled(chat, m) : null) : null;
      if (!chat.door || door) for (const s of to) feed(s, cursor, cardFor(chat, door, s.who), message, s.who.role === 'operator' ? ask : null);
    });
  }
  const deliver = (body, from) => {
    try { return Promise.resolve(onIncoming?.(body, from)).catch((e) => log(`onIncoming threw — ${e?.message ?? e}`)); }
    catch (e) { log(`onIncoming threw — ${e?.message ?? e}`); }
  };
  // A chat's lines reach the spine in the order they came: a file's once it is saved.
  const inOrder = (chat, fn) => { chat.intake = (chat.intake ?? Promise.resolve()).then(fn).catch((e) => log(`${chat.chatId}: ${e?.message ?? e}`)); };
  // A person's line as it enters the spine (m: its panel message): the operator's authorized (earned: the bearer token of
  // a paired operator device), a guest's not, under its id. A DM's addresses no being: one wakes when named at its start.
  // A door's never enters here: it is posted in its chat (doorSend).
  const lineOf = (chat, who, text, m) => {
    const st = mentionStatus(text, wakeWords, { addressWithoutAt });
    return {
      chatId: chat.chatId, chatName: nameOf(chat, null), chatType: 'private', network: 'app',
      userId: who.id, appDevice: who.device, senderName: who.name, firstName: who.name,
      isSender: false, authorized: who.role === 'operator',
      atEStart: st.atEStart, atEAnywhere: st.atEAnywhere,
      replyToBot: !chat.dm, replyToBeing: chat.being, isReaction: false, isTranscriptFromVoice: false,
      msgKey: m.id, displayId: msgIds?.assign(chat.chatId, m.id, m.ts) ?? null, msgTs: m.ts,
      ...(chat.dm ? { lineMode: 'mention-direct' } : {}),
    };
  };
  // A line that answers `target`, as a WhatsApp reply does: replyToId, and the being's when it is a being's message.
  const replyOf = (chat, target) => {
    const ofBeing = !chat.dm && target.from === 'being';
    return { replyToId: target.id, replyToDisplayId: msgIds?.assign(chat.chatId, target.id, target.ts) ?? null, ...(ofBeing ? { replyToBot: true, replyToBeing: target.being ?? chat.being } : {}) };
  };
  // A guest's line now (0), or the seconds until one more fits (limbs.app.rate, per guest); the operator's: 0.
  const limits = { messages: posInt(rate?.messages, HTTP_DEFAULTS.rateMessages), ms: posInt(rate?.minutes, HTTP_DEFAULTS.rateMinutes) * 60_000, turns: posInt(rate?.turns_per_identity_per_hour, 0) };
  const spent = new Map();   // guest id → { posts, turns }: its lines' times within each window
  const guestWait = (who, n) => {
    if (who.role === 'operator') return 0;
    const s = spent.get(who.id) ?? { posts: [], turns: [] };
    const a = windowWait(s.posts, limits.messages, limits.ms, n);
    const b = limits.turns ? windowWait(s.turns, limits.turns, HOUR_MS, n) : { kept: [], wait: 0 };
    const wait = Math.max(a.wait, b.wait);
    spent.set(who.id, wait ? { posts: a.kept, turns: b.kept } : { posts: [...a.kept, n], turns: limits.turns ? [...b.kept, n] : [] });
    if (wait) log(`${who.id}: a line refused — over limbs.app.rate (${wait}s)`);
    return wait;
  };
  const tooMany = (res, wait) => json(res, 429, { error: 'too many messages', retry_after_s: wait }, { 'Retry-After': String(wait) });
  // A person's line on the panel: its id as from; its name too in a DM or a guest's chat.
  const byline = (chat, who) => (chat.dm || chat.guest ? { name: who.name } : {});
  const bodyOf = async (req, res, limit, max = { max_chars: MAX_CHARS }) => {
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) { json(res, 415, { error: 'send application/json' }); return null; }
    const raw = await readBody(req, limit);
    if (raw == null) { json(res, 413, { error: 'too long', ...max }); return null; }
    try { return JSON.parse(raw) ?? {}; } catch { json(res, 400, { error: 'not JSON' }); return null; }
  };

  async function pair(req, res) {
    const body = await bodyOf(req, res, 4096);
    if (!body) return;
    const r = devices.pair({ code: body.code, device: body.device });
    if (!r) { log('a pairing code refused'); return json(res, 401, { error: 'invalid or expired code' }); }
    return json(res, 200, { token: r.token, node: node(), role: r.role, name: r.person ?? operator });
  }

  // Get-or-make a chat by its key: its conversation (onChat), then its panel.
  async function ensureChat(key) {
    const kind = chatKind(key), chatId = `${APP_PREFIX}${key}`;
    await onChat({ chatId, chatName: nameOf(kind, null), being: kind.being });
    let chat = chats.get(key);
    if (!chat) {
      chat = openChat(key, []);
      chats.set(key, chat);
      panels.saveLog(chat);
      log(`new chat ${chatId}`);
    }
    return chat;
  }

  // A being's own chat; a guest's, with a being that takes it (another: 404, as status does not list it); or a DM.
  async function newChat(req, res, who) {
    const body = await bodyOf(req, res, 4096);
    if (!body) return;
    if (body.person != null) return newDm(res, who, String(body.person).trim().toLowerCase());
    if (body.contact != null) return who.role !== 'operator' ? json(res, 403, { error: 'operator devices only' }) : newContact(res, who, String(body.contact));
    if (body.conversation != null && body.being == null) return who.role !== 'operator' ? json(res, 403, { error: 'operator devices only' }) : doorOnConversation(res, String(body.conversation));
    const b = beingOf(String(body.being ?? '').trim());
    const guest = who.role !== 'operator';
    if (!b || (guest && !(await reachable(who)).some((x) => x.key === b.key))) return json(res, 404, { error: 'no such being on this node' });
    if (!KEY_RE.test(b.key) || b.key === PHONE_KEY) return json(res, 400, { error: `being '${b.key}' cannot have an app chat` });
    if (body.conversation != null) return guest ? json(res, 403, { error: 'operator devices only' }) : newDoor(res, b, String(body.conversation));
    const chat = await ensureChat(guest ? guestChatKey(who.id, b.key) : b.key);
    return json(res, 200, cardFor(chat, null, who));
  }

  // The DM of the operator and a paired guest: the operator names the guest, a guest the operator.
  async function newDm(res, who, person) {
    const guest = who.role === 'operator' ? devices.guests?.().find((g) => g.id === person)?.id : person === operatorId() ? who.id : null;
    if (!guest) return json(res, 404, { error: 'no such person on this node' });
    const chat = await ensureChat(`dm.${keyOfGuest(guest)}`);
    return json(res, 200, cardFor(chat, null, who));
  }

  // The chat with a contact: the door already open on their conversation, else one with no being.
  async function newContact(res, who, contact) {
    if (!people) return json(res, 404, { error: 'not found' });
    let conversation;
    try { conversation = await people.start(contact); }
    catch (e) { log(`contact: not opened — ${e?.message ?? e}`); return json(res, e.status ?? 502, { error: `not opened: ${e?.message ?? e}` }); }
    if (!conversation) return json(res, 404, { error: 'no such contact on this node' });
    const open = (await openDoors()).get(conversation)?.chat;
    return open ? openedDoor(res, open) : newDoor(res, null, conversation);
  }
  async function openedDoor(res, chat) {
    const door = await doorNow(chat);
    return json(res, 200, { ...cardFor(chat, door, { role: 'operator' }), conversation: door.conversation });
  }

  // A door: its id fixed by the being (none: the operator's chat with a person) and the conversation, so asking again gets the same one.
  async function newDoor(res, b, conversation) {
    const key = `${b?.key ?? '~'}.${createHash('sha256').update(conversation).digest('hex').slice(0, 12)}`;
    const chatId = `${APP_PREFIX}${key}`;
    const door = await onDoor({ chatId, being: b?.key ?? null, conversation });
    if (!door) return json(res, 404, { error: `no such conversation for ${b?.handle ?? 'a person'} on this node` });
    let chat = chats.get(key);
    if (!chat) {
      chat = openChat(key, []);
      chats.set(key, chat);
      panels.saveLog(chat);
      log(`new door ${chatId} → ${door.conversation}`);
    }
    if (!chat.seeded) await openDoor(chat);
    chat.title = nameOf(chat, door);
    return json(res, 200, { id: chatId, title: chat.title, being: b?.handle ?? null, emoji: b?.emoji ?? '', conversation: door.conversation, ...(door.readOnly ? { read_only: door.readOnly } : {}) });
  }

  // The door open on each conversation now: the most recently used (its last line; the first made on a tie).
  async function openDoors() {
    const at = new Map();
    for (const c of chats.values()) {
      const door = c.door ? await doorNow(c) : null;
      const last = c.log.at(-1)?.ts ?? 0;
      if (door && !(at.get(door.conversation)?.last >= last)) at.set(door.conversation, { chat: c, last });
    }
    return at;
  }

  // A conversation with no being named: its open door, else one with its default (first listed) being.
  async function doorOnConversation(res, conversation) {
    const open = (await openDoors()).get(conversation)?.chat;
    if (open && !open.being) return openedDoor(res, open);
    const handle = open ? handleOf(open.being) : (await conversations(null)).find((c) => c.conversation === conversation)?.beings?.[0]?.handle;
    const b = beingOf(handle ?? '');
    return b ? newDoor(res, b, conversation) : json(res, 404, { error: 'no being on that conversation on this node' });
  }

  async function listChats(res, who) {
    const out = [];
    for (const c of chats.values()) {
      if (!sees(who, c)) continue;
      const door = await doorNow(c);
      if (c.door && !door) continue;
      const ins = door ? await inOf(door.transcript) : c.log.filter((m) => m.from !== who.id && m.kind !== 'work').map((m) => m.ts).slice(-IN_MAX);
      out.push({ ...cardFor(c, door, who), last_ts: lastTs(c), conversation: door?.conversation ?? null, ...(door ? { surface: door.surface, ...(who.role === 'operator' ? picOf(door.conversation) : {}) } : {}), ...withIn(ins), ...(door ? lastOf(door.transcript) : withLast(lastSaid(c, who))) });
    }
    pics?.refresh(out.filter((c) => c.conversation).map((c) => c.conversation));   // not waited for
    return json(res, 200, out);
  }

  async function listWork(res, after, who) {
    const out = [];
    for (const chat of chats.values()) {
      const work = sees(who, chat) ? chat.log.filter((m) => m.kind === 'work' && m.seq > after) : [];
      const card = work.length ? await cardOf(chat, who) : null;
      if (card) for (const m of work) out.push({ chat: card, message: view(m, chat) });
    }
    return json(res, 200, out.sort((a, b) => b.message.seq - a.message.seq));
  }

  // GET /app/status: the operator's, as the spine assembles it; a guest's, its name, the beings that take it, the operator's name.
  async function statusOf(who) {
    if (who.role === 'operator') return { ...(await status()), ...(people ? { people: true } : {}), you: { name: operator, role: 'operator' } };
    const { name, version } = node();
    const beings = (await reachable(who)).map(({ handle, emoji, name: n }) => ({ handle, emoji, name: n }));
    return { node: name, version, you: { name: who.name, role: who.role }, beings, operator: { name: operator } };
  }

  // GET /app/contacts: an operator's beings, then the paired guests; a guest's operator, then the beings that take it.
  async function contactsOf(who) {
    const at = node().name;
    const beings = (await reachable(who)).map((b) => ({ kind: 'being', id: b.handle, name: b.name, emoji: b.emoji ?? '', node: at }));
    if (who.role !== 'operator') return [{ kind: 'person', id: operatorId(), name: operator, node: at }, ...beings];
    return [...beings, ...(devices.guests?.() ?? []).map((g) => ({ kind: 'person', id: g.id, name: g.name, node: at }))];
  }

  // A person's line: on the panel, delivered to the chat's being. A note reaches the being marked as one. A door's: posted
  // in its chat (a note as any line).
  async function post(chat, door, who, device, req, res) {
    if (door?.readOnly || (door && !doorSend)) return readOnly(res, door);
    const body = await bodyOf(req, res, MAX_CHARS * 4 + 1024);
    if (!body) return;
    const text = stripInvisible(String(body.text ?? ''));
    if (!text.trim()) return json(res, 400, { error: 'empty message' });
    if ([...text].length > MAX_CHARS) return json(res, 413, { error: 'too long', max_chars: MAX_CHARS });
    const key = typeof body.id === 'string' && ID_RE.test(body.id) ? `${chat.key} ${body.id}` : null;
    const again = key && posted.get(key);
    if (again) return json(res, 200, await again);
    const replyId = body.reply_to == null ? null : String(body.reply_to);
    const target = replyId != null ? chat.log.find((x) => x.id === replyId && x.kind !== 'work' && !x.working) : null;
    if (replyId != null && !target) return json(res, 404, { error: 'unknown message' });
    const n = now(), note = body.note === true;
    const wait = guestWait(who, n);
    if (wait) return tooMany(res, wait);
    if (door) {
      const reply = viaDoor(chat, { text, ...(target ? { replyTo: target } : {}) });
      if (key) posted.keep(key, reply, n);
      return answer(res, reply);
    }
    const m = panels.append(chat, who.id, text, true, { ...(note ? { note: true } : {}), ...(target ? { reply: target.id } : {}), ...byline(chat, who) });
    log(`incoming [${chat.chatId}] ${device}${note ? ' (note)' : ''}${target ? ` ↩#${target.id}` : ''}: ${JSON.stringify(text.slice(0, 60))}`);
    const line = { ...lineOf(chat, who, text, m), ...(target ? replyOf(chat, target) : {}) };
    inOrder(chat, () => { deliver(note ? `${APP_NOTE} ${text}` : text, line); });
    const reply = Promise.resolve({ message: view(m, chat) });
    if (key) posted.keep(key, reply, n);
    return json(res, 200, await reply);
  }

  // A person's reaction to a message of the chat: on the panel (one per person, replaced on change), and a new one reaches
  // the spine as a human reaction does on Beeper (reactionAction, isReaction: the chat's mode decides). Taking it off is
  // the panel's alone. A door's: made on its real chat as the operator's own (doorReact), and shown as he is there (his name).
  async function react(chat, door, who, req, res, msgId) {
    if (door && (door.readOnly || !doorReact)) { req.resume(); return readOnly(res, door); }
    const body = await bodyOf(req, res, 1024);
    if (!body) return;
    const emoji = typeof body.emoji === 'string' ? body.emoji.trim() : '';
    if (!emoji || emoji.length > 32 || !/[\p{Extended_Pictographic}\p{Regional_Indicator}]/u.test(emoji) || typeof (body.on ?? true) !== 'boolean') return json(res, 400, { error: '{emoji: one emoji, on?: boolean}' });
    const m = chat.log.find((x) => x.id === msgId);
    if (!m || m.kind === 'work' || m.working) return json(res, 404, { error: 'unknown message' });
    const on = body.on ?? true;
    if (door) {
      if (m.wid == null) return json(res, 409, { error: 'that message has no id in its chat yet' });
      try { await doorReact({ chatId: chat.chatId, msgId: m.wid, emoji, on }); }
      catch (e) { log(`${chat.chatId}: reaction not made — ${e?.message ?? e}`); return json(res, 502, { error: `not reacted: ${e?.message ?? e}` }); }
      log(`reaction [${chat.chatId}] ${on ? '' : 'off '}${emoji} → #${m.wid}`);
      setReaction(chat.chatId, m.id, emoji, on, operator);
      return json(res, 200, { message: view(m, chat) });
    }
    const fresh = on && m.reactions?.find((r) => r.by === who.id)?.emoji !== emoji;
    const wait = fresh ? guestWait(who, now()) : 0;
    if (wait) return tooMany(res, wait);
    setReaction(chat.chatId, m.id, emoji, on, who.id);
    if (fresh) {
      const ofBeing = !chat.dm && m.from === 'being';
      const from = { ...lineOf(chat, who, '', m), isReaction: true, replyToBot: ofBeing, replyToBeing: ofBeing ? (m.being ?? chat.being) : null, msgKey: m.id, msgTs: now() };
      log(`reaction [${chat.chatId}] ${emoji} → #${m.id}`);
      inOrder(chat, () => { deliver(reactionAction({ emoji, targetId: msgIds?.assign(chat.chatId, m.id, m.ts) ?? m.id, snippet: m.text }), from); });
    }
    return json(res, 200, { message: view(m, chat) });
  }

  const answer = async (res, reply) => {
    try { return json(res, 200, await reply); }
    catch (e) { if (!e.status) throw e; return json(res, e.status, { error: e.message, ...e.more }); }
  };
  const readOnly = (res, door) => json(res, 403, { error: door.readOnly ?? 'this door cannot post', read_only: true });
  // An answer to a message the chat has no id for, as one line: a being's handle first (so it is woken), the answer, then
  // the text quoted, its own mentions defused so that nobody else is.
  const QUOTED_MAX = 200;
  function quotedInline(of, text) {
    const handle = of.from === 'being' && !text.startsWith('/') ? handleOf(of.being) : null;
    const said = String(of.text || of.file?.name || '').replace(/\s+/g, ' ').trim().replaceAll('@', '＠');
    const quote = said.length > QUOTED_MAX ? `${said.slice(0, QUOTED_MAX - 1).trimEnd()}…` : said;
    return `${handle ? `@${handle} ` : ''}${text}${quote ? `\n\n> ${quote}` : ''}`;
  }
  // A door's line or file, posted in its chat as the operator (doorSend), then on the panel: as the chat's record of it
  // if that came first (its id), else the operator's line the record will settle (app-door.mjs entry). file: { path, name,
  // size, mime }, text its caption.
  async function viaDoor(chat, { text: typed, file = null, replyTo = null }) {
    await chat.mirroring;
    let r;
    try { r = await doorSend({ chatId: chat.chatId, text: typed, file: file?.path ?? null, ...(file?.document ? { document: true } : {}), ...(replyTo ? { replyTo: replyTo.wid ?? null, unquoted: quotedInline(replyTo, typed) } : {}) }); }
    catch (e) { log(`${chat.chatId}: not posted — ${e?.message ?? e}`); throw refusal(502, `not posted: ${e?.message ?? e}`); }
    const wid = r?.id != null ? String(r.id) : null;
    const text = r?.text ?? typed;   // the line as posted: with the quote in it when the chat could not be told which message
    log(`posted [${chat.chatId}]${wid ? ` #${wid}` : ''}: ${file ? `file ${JSON.stringify(file.name)}` : JSON.stringify(text.slice(0, 60))}`);
    const m = (wid && chat.log.findLast((x) => x.wid === wid))
      || panels.append(chat, OPERATOR, text, true, { sent: true, ...(replyTo && r?.text == null ? { reply: replyTo.id } : {}), ...(wid ? { wid } : {}), ...(file ? { file: { id: newFileId(), name: file.name, size: file.size, mime: file.mime, path: null } } : {}) });
    return { message: view(m, chat) };
  }

  // A person's file: on disk, on the panel, answered. Then saved under media/ by the host's onMedia, as every limb's,
  // and delivered as its media line after the caption.
  async function upload(chat, door, who, device, req, res) {
    if (door?.readOnly || (door && !doorSend)) { req.resume(); return readOnly(res, door); }
    const name = headerText(req, 'x-filename')?.split(/[\\/]/).pop().trim();
    if (!name || name === '.' || name === '..') return json(res, 400, { error: 'X-Filename: the percent-encoded file name' });
    const caption = headerText(req, 'x-caption');
    if (caption == null) return json(res, 400, { error: 'X-Caption: percent-encoded text' });
    if ([...caption].length > MAX_CHARS) return json(res, 413, { error: 'caption too long', max_chars: MAX_CHARS });
    const batch = batchHeaders(req);
    if (batch === false) return json(res, 400, { error: 'X-Batch: a client id, X-Batch-Count: n, X-Batch-Index: 0 to n-1' });
    const xid = req.headers['x-id'];
    const key = typeof xid === 'string' && ID_RE.test(xid) ? `${chat.key} ${xid}` : null;
    const again = key && posted.get(key);
    if (again) { req.resume(); return json(res, 200, await again); }
    const wait = guestWait(who, now());
    if (wait) { req.resume(); return tooMany(res, wait); }
    const voice = headerText(req, 'x-voice') === '1';
    const reply = door ? throughDoor(chat, req, name, caption, voice, headerText(req, 'x-document') === '1') : receive(chat, who, device, req, name, caption, batch, voice);
    if (key) posted.keep(key, reply, now());
    return answer(res, reply);
  }

  // A file in a door: kept under its own name until it is posted, one message each (a batch's too), then dropped. The
  // chat's record of it (its media saved by the limb that hears it) gives the message its file.
  // A voice note (X-Voice: 1) is posted as an Opus/ogg audio file when the node can convert it (toOgg), an ogg too (a phone's
  // own may start at a page WhatsApp refuses), else as it came.
  async function throughDoor(chat, req, name, caption, voice = false, document = false) {
    const dir = join(mediaDir, `${now()}-${randomBytes(6).toString('hex')}`);
    let path = join(dir, name.replace(/[<>:"|?*\x00-\x1f]/g, '_'));
    try {
      await mkdir(dir, { recursive: true });
      let size = await bodyToFile(req, path, MAX_FILE_BYTES);
      if (size == null) throw refusal(413, 'file too large', { max_bytes: MAX_FILE_BYTES });
      let mime = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() || mimeOf(name);
      if (voice && toOgg) {
        const ogg = join(dir, 'ogg', `${basename(path, extname(path))}.ogg`);   // its own folder: the input may have the same name
        try { await mkdir(join(dir, 'ogg')); await toOgg(path, ogg); path = ogg; name = basename(ogg); mime = 'audio/ogg'; size = (await stat(ogg)).size; }
        catch (e) { log(`${chat.chatId}: voice note not converted to ogg (${e?.message ?? e}) — posted as it came`); }
      }
      return await viaDoor(chat, { text: caption, file: { path, name, size, mime, document } });
    } finally { await rm(dir, { recursive: true, force: true }).catch(() => {}); }
  }

  // One Send of several files: held, then one line to the being, their captions and media lines in index order, once
  // all n are saved, or once none has been on its way for batchIdleMs. busy: its files arriving or being saved.
  const batches = new Map();   // `<chat key> <X-Batch>` → { count, busy, got: index → { m, who, caption, saved }, timer }
  function batchOf(chat, { id, count }) {
    const k = `${chat.key} ${id}`;
    let b = batches.get(k);
    if (b) return b;
    b = { count, busy: 0, got: new Map(), timer: null };
    batches.set(k, b);
    const flush = () => {
      if (batches.get(k) !== b || b.busy) return;
      batches.delete(k);
      batchTimers.clear(b.timer);
      const got = [...b.got].sort(([x], [y]) => x - y).map(([, g]) => g);
      const saved = got.filter((g) => g.saved);
      if (got.length < b.count) log(`${chat.chatId}: batch ${id}: ${got.length} of ${b.count} file(s) came — the being is told of those`);
      if (!saved.length) return;
      const caption = got.map((g) => g.caption).filter((c) => c.trim()).join('\n\n');
      deliver(withMediaLines(caption, saved.map((g) => g.saved)), lineOf(chat, saved[0].who, caption, saved[0].m));
    };
    b.start = () => { b.busy++; batchTimers.clear(b.timer); };
    b.settle = (index, g) => {
      b.busy--;
      if (g) b.got.set(index, g);
      if (b.got.size >= b.count) return flush();
      if (b.busy) return;
      b.timer = batchTimers.set(() => inOrder(chat, flush), batchIdleMs);
      b.timer.unref?.();
    };
    b.stop = () => batchTimers.clear(b.timer);
    return b;
  }

  async function receive(chat, who, device, req, name, caption, batch, voice = false) {
    const tmp = join(mediaDir, `${now()}-${randomBytes(6).toString('hex')}`);
    const drop = () => unlink(tmp).catch(() => {});
    const b = batch ? batchOf(chat, batch) : null;
    b?.start();
    let size;
    try {
      await mkdir(mediaDir, { recursive: true });
      size = await bodyToFile(req, tmp, MAX_FILE_BYTES);
      if (size == null) throw refusal(413, 'file too large', { max_bytes: MAX_FILE_BYTES });
    } catch (e) { await drop(); b?.settle(); throw e; }
    const mime = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() || mimeOf(name);
    const kind = mediaKind(mime, extname(name).slice(1));
    const m = panels.append(chat, who.id, caption, true, { file: { id: newFileId(), name, size, mime, path: null }, ...byline(chat, who) });
    if (voice && kind === 'audio' && transcribe) {
      log(`incoming [${chat.chatId}] ${device}: voice note ${JSON.stringify(name)} (${size} bytes)`);
      inOrder(chat, () => hear(chat, who, m, { tmp, name, mime, caption, drop }));
      return { message: view(m, chat) };
    }
    log(`incoming [${chat.chatId}] ${device}: file ${JSON.stringify(name)} (${size} bytes)${batch ? ` ${batch.index + 1}/${batch.count} of batch ${batch.id}` : ''}`);
    inOrder(chat, async () => {
      let saved = null;
      try {
        const r = await onMedia?.({
          chatID: chat.chatId, chatName: nameOf(chat, null), chatType: 'private', network: 'app', msgId: m.id, senderName: who.name,
          isSender: false, ts: m.ts, kind, mime, fileName: name, caption: caption.trim() ? caption : null, isVoiceNote: false, backlog: false, localPath: tmp,
        });
        const entry = r ? savedEntry(r, { kind, localPath: tmp, fileName: name }) : null;
        const f = entry ? await inChat(chat, entry.savedPath) : { why: 'the host saved nothing' };
        if (f.why) { log(`${chat.chatId}: ${name} not saved (${f.why}) — the being is not told`); return; }
        m.file.path = f.rel;
        panels.changed(chat, m);
        saved = entry;
        if (!b) deliver(withMediaLines(caption, [saved]), lineOf(chat, who, caption, m));
      } finally {
        await drop();
        if (!saved) { m.file.failed = true; panels.changed(chat, m); }
        b?.settle(batch.index, { m, who, caption, saved });
      }
    });
    return { message: view(m, chat) };
  }

  // A voice note (X-Voice: 1) as a WhatsApp one is: its arrival line now, then the transcription through the node's own
  // (limb-intake startVoiceNote) as its second line, the audio saved with it as its caption. No 👂 echo: the panel shows it.
  const transcribing = makeSerialByKey();
  async function hear(chat, who, m, { tmp, name, mime, caption, drop }) {
    const meta = {
      chatID: chat.chatId, chatName: nameOf(chat, null), chatType: 'private', network: 'app', msgId: m.id, senderName: who.name,
      isSender: false, ts: m.ts, kind: 'audio', mime, fileName: name, isVoiceNote: true, backlog: false,
    };
    const save = async (body, heard) => {
      const r = await onMedia?.({ ...meta, caption: heard, localPath: tmp });
      const entry = r ? savedEntry(r, { kind: 'audio', localPath: tmp, fileName: name, inText: true }) : null;
      const f = entry ? await inChat(chat, entry.savedPath) : { why: 'the host saved nothing' };
      if (f.why) { log(`${chat.chatId}: ${name} not saved (${f.why})`); m.file.failed = true; } else m.file.path = f.rel;
      panels.changed(chat, m);
      return entry ? withMediaLines(body, [entry]) : body;
    };
    let pending = null;
    try {
      const svc = await resolveTranscriptionService(chat.chatId);
      const started = await startVoiceNote({
        path: tmp, chatId: chat.chatId, title: nameOf(chat, null), msgId: m.id, tsMs: m.ts, author: who.name, operatorSent: () => who.role === 'operator',
        svc, echoPlan: () => ({ rank: 0, winner: false }), echoMaxAgeMs: 0, echoTimeoutMs: 0, postsBackDelayMs, audioCfg: transcribeCfg ?? {},
        transcribe, outboundFor: chat.being ? outboundFor : null, reply: async () => {}, serial: transcribing, onLog: log, onlyHere: true,
      });
      pending = started.pending;
      const text = pending ? started.text : await save(started.text, null);
      const from = {
        ...lineOf(chat, who, text, m), isTranscriptFromVoice: !pending,
        ...(pending ? { voiceLine: 'arrival', voicePath: tmp, voiceMedia: { ...meta, localPath: tmp }, voiceListening: started.listening } : {}),
      };
      deliver(text, from);
      if (!pending) return;
      pending.then(async ({ body, caption: heard }) => {
        if (heard) { m.text = heard; m.transcript = true; }
        const line = await save(body, heard);
        const st = mentionStatus(line, wakeWords, { addressWithoutAt });
        inOrder(chat, () => { deliver(line, { ...from, isTranscriptFromVoice: true, voiceLine: 'outcome', atEStart: st.atEStart, atEAnywhere: st.atEAnywhere }); });
      }).catch((e) => log(`${chat.chatId}: voice note outcome — ${e?.message ?? e}`)).finally(drop);
    } catch (e) {
      m.file.failed = true;
      panels.changed(chat, m);
      throw e;
    } finally { if (!pending) await drop(); }
  }

  // POST /app/transcribe: the audio to a temp file, the node's transcriber over it (serialised with the voice notes'), the text back.
  async function transcribeCall(req, res, device) {
    if (req.method !== 'POST') { req.resume(); return json(res, 405, { error: 'method not allowed' }); }
    if (!transcribe) { req.resume(); return json(res, 501, { error: 'no transcriber on this node' }); }
    const tmp = join(mediaDir, `${now()}-${randomBytes(6).toString('hex')}.tr`);
    try {
      await mkdir(mediaDir, { recursive: true });
      const size = await bodyToFile(req, tmp, MAX_FILE_BYTES);
      if (size == null) return json(res, 413, { error: 'file too large', max_bytes: MAX_FILE_BYTES });
      log(`transcribe: ${device} sent ${size} bytes`);
      const meta = {};
      const text = await transcribing('whisper', () => transcribeVoiceNote({ localPath: tmp, transcribe, audioCfg: transcribeCfg ?? {}, onLog: log, meta }));
      return json(res, 200, text ? { text } : { text: '', error: meta.error ?? 'no transcription' });
    } finally { await unlink(tmp).catch(() => {}); }
  }

  // A message's file, in the folder of a chat `who` sees; a file an operator's folder listing named; else the offered APK.
  // { abs, size, name, mime } or null.
  async function fileById(id, who) {
    for (const chat of chats.values()) {
      const file = sees(who, chat) ? chat.log.find((m) => m.file?.id === id)?.file : null;
      if (!file) continue;
      const f = file.path != null ? await inChat(chat, file.path) : { why: 'not saved' };
      if (f.why) { log(`file ${id}: ${f.why}`); return null; }
      return { ...f, name: file.name, mime: file.mime };
    }
    const listed = who.role === 'operator' ? folderFiles.get(id) : null;
    if (listed) {
      const at = await folderAt(listed.conversation, listed.path, who);
      return at.f?.st.isFile() ? folderFileOf(at.f) : null;
    }
    for (const channel of CHANNELS) {
      const u = await offered(channel);
      if (u?.file_id === id) return u;
    }
    return null;
  }

  async function sendFile(id, res, view, who) {
    const f = FILE_ID_RE.test(id) ? await fileById(id, who) : null;
    if (!f) return json(res, 404, { error: 'no such file' });
    return serveFile(f, res, view, `file ${id}`);
  }

  // ?view=1 on an HTML file: inline, as UTF-8 unless its first 1024 bytes declare a charset; on a PDF: inline (the browser's viewer,
  // which a sandbox CSP would stop). Any other: an attachment.
  async function serveFile(f, res, view, what) {
    const html = view && (/\.html?$/i.test(f.name) || /^text\/html\b/i.test(f.mime));
    const type = html ? (/<meta[^>]+charset/i.test((await head(f.abs, 1024)).toString('latin1')) ? 'text/html' : 'text/html; charset=utf-8') : f.mime;
    const pdf = view && f.mime === 'application/pdf';
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': f.size, 'Content-Disposition': disposition(f.name, html || pdf ? 'inline' : 'attachment'), 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': html ? VIEW_CSP : pdf ? "default-src 'none'" : FILE_CSP });
    await pipeline(createReadStream(f.abs), res).catch((e) => { if (e?.code !== 'ERR_STREAM_PREMATURE_CLOSE') log(`${what}: ${e?.message ?? e}`); });
  }

  // A conversation's folder (v1.2), by its id: an app chat or door `who` sees, or a conversation of /app/conversations
  // (the host's). A door's is its conversation's own; a being's own chat, scoped (agent/<name>), is its room. { id, dir, title } or null.
  async function folderFor(id, who) {
    if (!isAppChatId(id)) {
      const c = await conversationFolder(id);
      return c?.dir ? { id, dir: c.dir, title: dotted(c.title) } : null;
    }
    const chat = chatOf(id);
    const door = chat && sees(who, chat) ? await doorNow(chat) : null;
    if (!chat || !sees(who, chat) || (chat.door && !door)) return null;
    const room = chat.being && !chat.door ? await roomOf(chat) : null;
    if (room?.dir) return { id, dir: room.dir, title: dotted(room.surface, room.slug) };
    const dir = await folderOf(id);
    return dir ? { id, dir, title: folderTitle(chat, door) } : null;
  }
  // GET media|links (?before=<ts>&limit=<n>): see the header. Same visibility as /messages: the caller got here through sees().
  const pageOf = (url) => ({ before: Number(url.searchParams.get('before')) || Infinity, limit: Math.min(MEDIA_PAGE_MAX, Math.max(1, Number(url.searchParams.get('limit')) || MEDIA_PAGE)) });
  async function mediaCall(chat, who, url, res) {
    const { before, limit } = pageOf(url);
    const conv = await folderFor(chat.chatId, who);
    const entries = conv ? await mediaEntries(conv.dir) : [];
    const sent = new Map(chat.log.filter((m) => m.file?.path != null).map((m) => [basename(m.file.path), m.file.id]));
    const items = [];
    for (const e of entries.filter((x) => x.ts < before).sort((a, b) => b.ts - a.ts || b.name.localeCompare(a.name))) {
      if (items.length >= limit) break;
      const st = who.role === 'operator' ? (await inFolder(conv.dir, `media/${e.name}`)).st : null;
      const id = who.role === 'operator' ? (st?.isFile() ? folderFileId(conv.id, `media/${e.name}`) : null) : sent.get(e.name);
      if (!id) continue;
      const url = mediaUrl(id), mime = mimeOf(e.name);
      items.push({ name: e.name, type: e.kind, mime, ts: e.ts, ...(e.msgId ? { msg_id: e.msgId } : {}), url, ...(/^image\//.test(mime) ? { thumb_url: url } : {}), ...(st ? { size: st.size } : {}), ...labelsOf(e, chat) });
    }
    return json(res, 200, items);
  }
  const LINK_RE = /https?:\/\/[^\s<>"'`]+/gi;
  // The chat's links with a message in [from, before): url → its newest line.
  function linksIn(chat, before, from = -Infinity) {
    const found = new Map();
    for (const m of panels.since(chat, 0).messages) {
      if (m.kind === 'work' || m.working || m.ts >= before || m.ts < from || typeof m.text !== 'string') continue;
      for (const raw of m.text.match(LINK_RE) ?? []) {
        const u = raw.replace(/[.,;:!?)\]}]+$/, '');
        if (!/^https?:\/\/[^/.]+\./i.test(u) || (found.get(u)?.ts ?? -1) >= m.ts) continue;
        found.set(u, { url: u, ts: m.ts, msg_id: m.id, from: m.from });
      }
    }
    return found;
  }
  function linksCall(chat, url, res) {
    const { before, limit } = pageOf(url);
    return json(res, 200, [...linksIn(chat, before).values()].sort((a, b) => b.ts - a.ts).slice(0, limit));
  }
  // The files of a conversation folder's media indexes (every node's), as mediaCall merges them: [entry] by name.
  async function mediaEntries(dir) {
    const entries = new Map();
    for (const n of (await readdir(join(dir, 'media')).catch(() => [])).filter((x) => /^index(\.[^.]+)?\.md$/.test(x))) {
      for (const e of parseMediaIndex(await readFile(join(dir, 'media', n), 'utf8').catch(() => ''))) if (!entries.has(e.name)) entries.set(e.name, e);
    }
    return oneCopy([...entries.values()]);
  }
  // One entry per message: an account that hears it again (the node's bot) files the same bytes, a moment apart, under its
  // own sender's name. The operator's own copy is kept.
  function oneCopy(entries) {
    const rank = (e) => (e.from.toLowerCase() === operator.toLowerCase() ? 0 : operatorHeadOf({ operator_name: operator }, e.caption) == null ? 1 : 2);
    const kept = new Map(), out = [];
    for (const e of entries.sort((a, b) => rank(a) - rank(b))) {
      const same = /-(image|video|audio|document|voice)-([^-]+\.\w+)$/.exec(e.name)?.[0];
      const times = kept.get(same) ?? [];
      if (same && times.some((ts) => Math.abs(ts - e.ts) <= COPY_MS)) continue;
      if (same) kept.set(same, [...times, e.ts]);
      out.push(e);
    }
    return out;
  }
  // A media entry's `from` and `caption` (first line, clipped): its index line's, else its message's in the chat's log (by id or wid).
  function labelsOf(e, chat) {
    const m = (!e.from || !e.caption) && e.msgId != null && chat ? chat.log.find((x) => x.kind !== 'work' && (x.id === e.msgId || x.wid === e.msgId)) : null;
    const sender = e.from || (typeof m?.from === 'string' ? m.from : '');
    const first = String(e.caption || m?.text || '').split('\n').map((x) => x.trim().replace(/\s+/g, ' ')).find(Boolean) ?? '';
    const said = mirror.worded(sender, first);
    const from = said.who;
    const line = said.being && said.text ? `${from}: ${said.text}` : said.text;
    const caption = line.length > CAPTION_MAX ? `${line.slice(0, CAPTION_MAX - 1)}…` : line;
    return { ...(from ? { from } : {}), ...(caption ? { caption } : {}) };
  }
  const mediaUrl = (id) => `/app/files/${encodeURIComponent(id)}`;
  // GET /app/diary/<YYYY-MM-DD>?tz=<minutes east of UTC>: the day's timeline, newest first (operator devices only): files of the
  // folders the app lists (chats with a message that day or a transcript touched since its start, and /app/conversations'), links in
  // those chats' messages, notes changed that day (the diary notes themselves left out).
  async function diaryCall(req, res, who, day, url) {
    if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' });
    const dm = /^(\d{4})-(\d\d)-(\d\d)$/.exec(day ?? '');
    const tz = url.searchParams.has('tz') ? Number(url.searchParams.get('tz')) : 0;
    if (!dm || !Number.isInteger(tz) || Math.abs(tz) > 14 * 60) return json(res, 400, { error: 'a day YYYY-MM-DD, tz: minutes east of UTC' });
    const from = Date.UTC(+dm[1], +dm[2] - 1, +dm[3]) - tz * 60_000, to = from + 86_400_000;
    if (new Date(from + tz * 60_000).toISOString().slice(0, 10) !== day) return json(res, 400, { error: 'not a date' });
    const out = [], dirs = new Set();
    // What a tap needs to show the message, as a search result: m, the chat's own copy of it, when it holds one.
    const msgOf = (m, wid, ts, sender, words) => {
      const said = mirror.worded(sender, words);
      const text = String(m ? m.text : said.text);
      const by = m ? (m.name ?? m.being ?? m.from) : said.who, mine = m ? m.from === 'operator' : said.mine;
      const id = m?.wid ?? wid;
      return { ...(id != null ? { wid: String(id) } : {}), ts: m?.ts ?? ts, who: by, ...(mine ? { mine } : {}), text: text.slice(0, HIT_TEXT_MAX), ...(text.length > HIT_TEXT_MAX ? { trunc: true } : {}) };
    };
    // at: the chat's id on its platform, which the display ids are kept by.
    const folder = async (id, title, chat = null, at = null) => {
      const conv = await folderFor(id, who);
      if (!conv || dirs.has(conv.dir)) return;
      dirs.add(conv.dir);
      for (const e of await mediaEntries(conv.dir)) {
        if (e.ts < from || e.ts >= to) continue;
        const f = (await inFolder(conv.dir, `media/${e.name}`)).st?.isFile();
        if (!f) continue;
        const url = mediaUrl(folderFileId(conv.id, `media/${e.name}`));
        const wid = e.msgId == null ? null : msgIds ? msgIds.displayOf(at, e.msgId) : e.msgId;
        const m = chat?.log.find((x) => x.kind !== 'work' && ((x.file?.path != null && basename(x.file.path) === e.name) || (wid != null && x.wid === wid)));
        out.push({ ts: e.ts, kind: e.kind === 'audio' ? 'voice' : 'media', chat: { id, title }, msg: msgOf(m, wid, e.ts, e.from, e.caption), name: e.name, type: e.kind, url, ...(/^image\//.test(mimeOf(e.name)) ? { thumb_url: url } : {}), ...labelsOf(e, chat) });
      }
    };
    for (const c of chats.values()) {
      if (!sees(who, c)) continue;
      const door = await doorNow(c);
      if (c.door && !door) continue;
      const title = cardFor(c, door, who).title;
      for (const l of linksIn(c, to, from).values()) {
        const m = c.log.find((x) => x.id === l.msg_id);
        out.push({ ts: l.ts, kind: 'link', chat: { id: c.chatId, title }, msg: msgOf(m, null, l.ts, String(l.from), ''), title: l.url, url: l.url });
      }
      if ((c.log.at(-1)?.ts ?? 0) >= from) await folder(c.chatId, title, c, c.to);
    }
    for (const c of await conversations(null)) if ((c.last_ts ?? 0) >= from) await folder(c.conversation, c.title, null, c.conversation.slice(c.conversation.indexOf('/') + 1));
    if (notes) {
      for (const n of (await notes.list(0)).notes) {
        if (!n.deleted && !n.id.startsWith('diary-') && n.updated >= from && n.updated < to) out.push({ ts: n.updated, kind: 'note', title: n.title || n.id, note: n.id });
      }
    }
    return json(res, 200, out.sort((a, b) => b.ts - a.ts));
  }
  // A path in a conversation's folder: { conv, f (inFolder's) } or { error }.
  async function folderAt(id, path, who) {
    const conv = id ? await folderFor(id, who) : null;
    if (!conv) return { error: 'no such conversation' };
    const f = await inFolder(conv.dir, path);
    if (f.why) { log(`folder ${id}: ${f.why}`); return { error: 'no such file or folder in this conversation' }; }
    return { conv, f };
  }
  // POST /app/folder/resolve {chat, candidates}: each candidate a message spells as a path, found in that chat's folder (a bare
  // file name also in desktop/, files/, media/, handoffs/); { found: { <candidate>: { conversation, path, type, name, id, mime,
  // size } } } for those that are there.
  async function resolveCall(req, res, who) {
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
    const body = await bodyOf(req, res, 64 * 1024);
    if (!body) return;
    if (!Array.isArray(body.candidates) || body.candidates.some((c) => typeof c !== 'string')) return json(res, 400, { error: 'candidates: a list of strings' });
    const conv = typeof body.chat === 'string' ? await folderFor(body.chat, who) : null;
    if (!conv) return json(res, 404, { error: 'no such conversation' });
    const found = {};
    for (const c of body.candidates.slice(0, RESOLVE_MAX)) {
      const p = c.length <= RESOLVE_LEN ? spelled(c) : null;
      if (!p) continue;
      const bare = !p.includes('/');
      for (const q of bare ? BARE_DIRS.map((d) => (d ? `${d}/${p}` : p)) : [p]) {
        const at = await inFolder(conv.dir, q);
        if (!at.st || at.rel === '' || (bare ? !at.st.isFile() : !at.st.isFile() && !at.st.isDirectory())) continue;
        const name = basename(at.abs);
        found[c] = at.st.isDirectory() ? { conversation: conv.id, path: at.rel, type: 'dir', name }
          : { conversation: conv.id, path: at.rel, type: 'file', id: folderFileId(conv.id, at.rel), name, mime: mimeOf(name), size: at.st.size };
        break;
      }
    }
    return json(res, 200, { found });
  }
  const folderFileOf = (f) => ({ abs: f.abs, size: f.st.size, name: basename(f.abs), mime: mimeOf(f.abs) });
  // A listed file's id, fixed by its conversation and path: GET /app/files/<id> serves it (the app's own download).
  const folderFiles = new Map();   // id → { conversation, path }, the last FOLDER_IDS_MAX listed
  function folderFileId(conversation, path) {
    const id = createHash('sha256').update(`${conversation}\n${path}`).digest('base64url').slice(0, 22);
    folderFiles.delete(id);
    folderFiles.set(id, { conversation, path });
    if (folderFiles.size > FOLDER_IDS_MAX) folderFiles.delete(folderFiles.keys().next().value);
    return id;
  }

  // /app/folder (v1.2): a directory's entries, or a file's bytes. serve() lets only an operator device in.
  async function folderCall(req, res, url, who, what, more) {
    if (what === 'resolve' && !more) return resolveCall(req, res, who);
    if (more || (what && what !== 'file')) return json(res, 404, { error: 'not found' });
    if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' });
    const at = await folderAt(url.searchParams.get('conversation'), url.searchParams.get('path'), who);
    if (at.error) return json(res, 404, { error: at.error });
    const { conv, f } = at;
    if (what === 'file') return f.st.isFile() ? serveFile(folderFileOf(f), res, url.searchParams.get('view') === '1', `folder ${conv.id}`) : json(res, 400, { error: 'not a file' });
    if (!f.st.isDirectory()) return json(res, 400, { error: 'not a folder' });
    const names = await readdir(f.abs);
    const found = await Promise.all(names.map(async (name) => [name, await inFolder(conv.dir, f.rel ? `${f.rel}/${name}` : name)]));
    const entries = found.filter(([, e]) => e.st?.isFile() || e.st?.isDirectory()).map(([name, { rel, st }]) => (st.isDirectory()
      ? { name, type: 'dir', size: null, mtime: Math.round(st.mtimeMs) }
      : { name, type: 'file', size: st.size, mtime: Math.round(st.mtimeMs), id: folderFileId(conv.id, rel), mime: mimeOf(name) }));
    const newest = url.searchParams.get('sort') === 'newest';
    entries.sort((a, b) => (a.type === b.type ? 0 : a.type === 'dir' ? -1 : 1) || (newest ? b.mtime - a.mtime : 0) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
    return json(res, 200, { conversation: conv.id, title: conv.title, path: f.rel, entries });
  }

  // A channel of apk_dir/latest.json, {versionName, versionCode, file} (flat: stable; or under stable / candidate): the APK
  // it names beside it, its id fixed by path, size and time; or null.
  async function offered(channel) {
    if (!apkDir) return null;
    const at = join(apkDir, 'latest.json');
    let doc;
    try { doc = JSON.parse(await readFile(at, 'utf8')); }
    catch (e) { if (e?.code !== 'ENOENT') log(`${at} unreadable — ${e?.message ?? e}`); return null; }
    const j = doc && typeof doc === 'object' && ('stable' in doc || 'candidate' in doc) ? doc[channel] : channel === 'stable' ? doc : null;
    if (j == null) return null;
    const file = typeof j?.file === 'string' ? j.file : '';
    const f = file && !isAbsolute(file) ? await inDir(apkDir, file) : { why: 'its file must name the APK beside it' };
    const why = f.why ?? (!Number.isInteger(j.versionCode) || typeof j.versionName !== 'string' ? 'versionName (text) and versionCode (an integer) are required' : null);
    if (why) { log(`${at}: ${channel}: ${why} — no update offered`); return null; }
    const fileId = createHash('sha256').update(`${f.abs}\n${f.size}\n${f.mtimeMs}`).digest('base64url').slice(0, 22);
    return { ...f, name: basename(f.abs), mime: mimeOf(f.abs), versionName: j.versionName, versionCode: j.versionCode, file_id: fileId };
  }

  async function update(res, channel) {
    if (!CHANNELS.includes(channel)) return json(res, 400, { error: `channel: ${CHANNELS.join(' or ')}` });
    const u = await offered(channel);
    if (!u) return json(res, 404, { error: 'no update offered' });
    return json(res, 200, { versionName: u.versionName, versionCode: u.versionCode, size: u.size, file_id: u.file_id });
  }

  // The spine's voice reply (SPINE_VOICE), a temp file: saved under the chat's media/ by the host's onMedia, as its other
  // audio is, then sent from there as a reply to the text it speaks.
  async function keepVoice(chat, path, { persona = null, replyTo = null }) {
    const id = String(panels.nextTick()), name = basename(path);
    const r = await onMedia?.({
      chatID: chat.chatId, chatName: nameOf(chat, null), chatType: 'private', network: 'app', msgId: id, senderName: titleOf(persona ?? chat.being),
      isSender: true, ts: now(), kind: 'audio', mime: mimeOf(name), fileName: name, caption: null, isVoiceNote: true, backlog: false, localPath: path,
    });
    if (!r) { log(`media for ${chat.chatId}: the voice reply was not saved`); return { why: `${name}: not saved` }; }
    const f = await fileOf(chat, savedEntry(r, { kind: 'audio', localPath: path }).savedPath);
    return f.file ? { ...f, own: { id, ...(replyTo != null ? { reply: String(replyTo) } : {}) } } : f;
  }

  // A being's file (/media): one of its chat's folder, under a new id.
  async function fileOf(chat, path, opts = {}) {
    if (opts[SPINE_VOICE]) return keepVoice(chat, path, opts);
    const f = await inChat(chat, path);
    if (f.why) { log(`media for ${chat.chatId}: ${f.why}`); return { why: `${basename(String(path))}: not a file of this conversation's folder` }; }
    return { file: { id: newFileId(), name: basename(f.abs), size: f.size, mime: mimeOf(f.abs), path: f.rel } };
  }

  // The port's react/unreact/ownReactions: the chat's being is the sender. Each change is the message again, as an edit.
  const messageOf = (chatId, msgId) => { const chat = chatOf(chatId); const m = chat?.log.find((x) => x.id === String(msgId)); return m ? { chat, m } : null; };
  function setReaction(chatId, msgId, emoji, on, sender = null) {
    const at = messageOf(chatId, msgId), key = String(emoji ?? '');
    if (!at || !key) return false;
    const { chat, m } = at;
    const by = sender ?? chat.being;
    const was = m.reactions?.find((r) => r.by === by)?.emoji;
    if (on ? was === key : was !== key) return true;
    m.reactions = [...(m.reactions ?? []).filter((r) => r.by !== by), ...(on ? [{ emoji: key, by }] : [])];
    panels.changed(chat, m);
    return true;
  }

  // POST ui/session by bearer: the device's cookie. GET ui/ and ui/<file>: app-ui/'s files, revalidated each time (ETag).
  async function ui(req, res, device, byBearer, name, deeper) {
    if (name === 'session' && !deeper) {
      if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
      if (!byBearer) return json(res, 401, { error: 'a session is opened with the bearer token' }, { 'WWW-Authenticate': 'Bearer' });
      res.writeHead(204, { 'Set-Cookie': `${COOKIE}=${devices.openSession(device)}; Path=/app; Secure; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}`, 'Cache-Control': 'no-store' });
      log(`device "${device}" opened a UI session`);
      return res.end();
    }
    if (name == null) { res.writeHead(308, { Location: 'ui/' }); return res.end(); }
    if (deeper) return json(res, 404, { error: 'not found' });
    if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' });
    const file = name || 'index.html';
    const type = UI_TYPES[extname(file).slice(1)];
    const f = type && UI_FILE_RE.test(file) ? await inDir(uiDir, file) : null;
    if (!f || f.why) return json(res, 404, { error: 'not found' });
    let body = await readFile(f.abs);
    if (file === 'index.html' && uiVersion) body = Buffer.from(body.toString('utf8').replace(`${UI_META}"`, `${UI_META}${uiVersion}"`));
    const etag = `"${createHash('sha256').update(body).digest('base64url').slice(0, 27)}"`;
    const headers = { ETag: etag, 'Cache-Control': 'no-cache', 'Content-Security-Policy': UI_CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
    if (String(req.headers['if-none-match'] ?? '').split(',').some((t) => t.trim().replace(/^W\//, '') === etag)) { res.writeHead(304, headers); return res.end(); }
    res.writeHead(200, { ...headers, 'Content-Type': type, 'Content-Length': body.length });
    res.end(body);
  }

  function events(chat, device, req, res, url) {
    panels.stream(res, chat, sinceOf(req, url));
    hold(device, res);
  }

  // The settled messages past the cursor of every chat the device sees, not its own person's (the last EVENTS_MAX), then
  // each as it settles. No cursor: live only. X-Egpt-Cursor: the highest cursor at open, for an app that has none yet.
  function allEvents(device, req, res, url) {
    const who = whoOf(device), mine = [...chats.values()].filter((chat) => sees(who, chat));
    let top = 0;
    for (const chat of mine) for (const m of chat.log) if (m.settled > top) top = m.settled;
    const resume = req.headers['last-event-id'] != null || url.searchParams.has('since');
    const op = operatorOnly(device);
    const after = resume ? sinceOf(req, url) : top, opened = now();
    const s = { res, who, last: after, sent: 0, nodeWork: op && url.searchParams.get('node_work') === '1', notes: op && url.searchParams.get('notes') === '1', plugins: op && pluginsApi.names().length > 0 && url.searchParams.get('plugins') === '1', pluginsSeen: false, phone: op && !!phone && url.searchParams.get('phone') === '1', health: op && !!health && url.searchParams.get('health') === '1', chats: op && url.searchParams.get('chats') === '1' };
    let open = true;
    openStream(res, { 'X-Egpt-Cursor': String(top) });
    hold(device, res);
    log(`events: ${device} opened (cursor ${after}, resume ${resume ? 'yes' : 'no'}${s.phone ? ', phone' : ''})`);
    res.on('close', () => {
      open = false;
      feeds.delete(s);
      s.unphone?.();
      if (s.plugins && !pluginsWatching()) { pluginsStopTimer(); pluginsLast = new Map(); }
      if (s.chats && !chatsWatching()) chatsReset();
      log(`events: ${device} closed after ${Math.round((now() - opened) / 1000)}s, ${s.sent} sent`);
    });
    inFeed(async () => {
      const missed = mine.flatMap((chat) => chat.log.filter((m) => m.settled > after && m.from !== who.id).map((m) => ({ chat, m })))
        .sort((a, b) => a.m.settled - b.m.settled).slice(-EVENTS_MAX);
      const cards = new Map();
      for (const { chat } of missed) if (!cards.has(chat)) cards.set(chat, await cardOf(chat, who));
      for (const { chat, m } of missed) if (cards.get(chat)) feed(s, m.settled, cards.get(chat), view(m, chat));
      if (!open || res.writableEnded) return;
      feeds.add(s);
      // A phone request (v1.1): in the one queue, with no id, like {node_work}.
      if (s.plugins) pluginsLook();
      if (s.chats) chatsLook();
      // A network said down or back: every limb as it is now, so a stream opening late, or after a restart, is not behind.
      if (s.health) for (const h of healthWatch.snapshot(health())) { s.sent++; panels.put(s.res, `data: ${JSON.stringify({ health: h })}\n\n`); }
      if (s.phone) s.unphone = phone.connect(device, (r) => inFeed(() => { if (feeds.has(s)) { s.sent++; panels.put(s.res, `data: ${JSON.stringify({ phone_request: r })}\n\n`); } }));
    });
  }

  // /app/pending: the node's open questions, answered by the same path as a reply in the chat.
  async function pendingCall(req, res, id, action, more) {
    if (id == null) return req.method === 'GET' ? json(res, 200, await pending()) : json(res, 405, { error: 'method not allowed' });
    if (!action || more.length || req.method !== 'POST') { req.resume(); return json(res, action && !more.length ? 405 : 404, { error: action && !more.length ? 'method not allowed' : 'not found' }); }
    const body = await bodyOf(req, res, 4096, {});
    if (body == null) return;
    const answer = body.answer;
    if (!(answer === 'yes' || answer === 'no' || Number.isInteger(answer) && answer > 0)) return json(res, 400, { error: 'answer: yes, no or a number' });
    let chatId;
    try { chatId = decodeURIComponent(id); } catch { return json(res, 400, { error: 'bad chat id' }); }
    const r = await answerPending(chatId, decodeURIComponent(action), answer);
    return r === 'ok' ? json(res, 200, { ok: true }) : r === 'bad' ? json(res, 400, { error: 'not an answer to that question' }) : json(res, 410, { error: 'already answered or expired' });
  }
  // /app/config: config.yaml's options. serve() lets only an operator device in.
  async function configCall(req, res, device, entries) {
    const { method } = req;
    if (!(entries ? ['POST', 'PATCH', 'DELETE'] : ['GET', 'PUT']).includes(method)) { req.resume(); return json(res, 405, { error: 'method not allowed' }); }
    const body = method === 'GET' ? null : await bodyOf(req, res, 65536, {});
    if (method !== 'GET' && !body) return;
    try { return json(res, 200, entries ? await config.entry(method, body, device) : method === 'PUT' ? await config.write(body, device) : await config.read()); }
    catch (e) {
      if (!e?.refused) log(`config: ${e?.code ?? e?.name ?? 'failed'}`);
      return json(res, e?.refused ? e.status : 500, { error: e?.refused ? e.message : 'config.yaml not read or written' });
    }
  }

  // /app/node/*: the node's own work and heartbeats (v0.7). serve() lets only an operator device in.
  async function nodeCall(req, res, device, [what, id, action, ...more]) {
    const one = id == null;
    if (what === 'restart' && one && restart) {
      if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
      const body = await bodyOf(req, res, 1024);
      if (!body) return;
      if (body.confirm !== true) return json(res, 400, { error: 'send {confirm: true} to restart the node' });
      json(res, 202, { restarting: true });   // answered first: the node leaves after its drain
      restart(device).catch((e) => log(`restart: ${e?.message ?? e}`));
      return;
    }
    if (what === 'work' && one) return req.method === 'GET' ? json(res, 200, await nodeWork?.list() ?? []) : json(res, 405, { error: 'method not allowed' });
    // the two kinds of file the operator edits here: its service, the body's field (and the sub-path) of the text, its name
    const files = what === 'heartbeats' ? { svc: heartbeats, field: 'yaml', noun: 'heartbeat' } : what === 'scripts' ? { svc: scripts, field: 'text', noun: 'script' } : null;
    if (files && one) return req.method === 'GET' ? json(res, 200, await files.svc?.list() ?? []) : json(res, 405, { error: 'method not allowed' });
    if (files && id === 'suggestions' && !action) return req.method === 'GET' ? json(res, 200, await files.svc?.suggestions() ?? { templates: [], chats: [] }) : json(res, 405, { error: 'method not allowed' });
    if (files && id && (id === 'new' ? !action : action === files.field || !action) && !more.length && files.svc) {
      const { svc, field, noun } = files;
      const verbs = id === 'new' ? ['POST'] : action ? ['GET', 'PUT'] : ['DELETE'];
      if (!verbs.includes(req.method)) { req.resume(); return json(res, 405, { error: 'method not allowed' }); }
      let body = null;
      if (req.method === 'PUT' || id === 'new') {
        body = await bodyOf(req, res, 65536, { max_chars: 16384 });
        if (!body) return;
        if (typeof body[field] !== 'string' || (id === 'new' && (typeof body.name !== 'string' || !body.ns))) return json(res, 400, { error: `${field}: the ${noun}'s text` + (id === 'new' ? '; name; ns: a suggestions chat\'s' : '') });
      }
      try {
        const r = id === 'new' ? await svc.create({ ns: body.ns, name: body.name, [field]: body[field] }, device)
          : req.method === 'GET' ? await svc.source(id) : req.method === 'PUT' ? await svc.save(id, body[field], device) : await svc.remove(id, device);
        return r ? json(res, 200, r) : json(res, 404, { error: id === 'new' ? 'no such chat' : `no such ${noun}` });
      } catch (e) {
        if (!e?.refused) throw e;
        return json(res, 409, { error: e.message });
      }
    }
    if (what !== 'heartbeats' || !id || !BEAT_ACTIONS.includes(action) || more.length) return json(res, 404, { error: 'not found' });
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
    try {
      const beat = await heartbeats?.act(id, action, device);
      return beat ? json(res, 200, beat) : json(res, 404, { error: 'no such heartbeat' });
    } catch (e) {
      if (!e?.refused) throw e;
      return json(res, 409, { error: e.message });
    }
  }

  // /app/notes (v0.9): the store's (app-notes.mjs). serve() lets only an operator device in.
  // A file for a note (POST …/files, GET …/files/<name>): in the notes folder beside the note, so it syncs with it; the upload's own
  // checks and limit (X-Filename, MAX_FILE_BYTES, bodyToFile), then a markdown link appended to the note.
  async function noteFile(req, res, device, id, name) {
    const dir = join(notesDir, filesDirOf(id));
    if (req.method === 'GET' && name) {
      const clean = basename(name);
      const st = clean === name ? await stat(join(dir, clean)).catch(() => null) : null;
      if (!st?.isFile()) return json(res, 404, { error: 'no such file' });
      return serveFile({ abs: join(dir, clean), size: st.size, name: clean, mime: mimeOf(clean) }, res, false, `note file ${id}/${clean}`);
    }
    if (req.method !== 'POST' || name) { req.resume(); return json(res, 405, { error: 'method not allowed' }); }
    const given = headerText(req, 'x-filename')?.split(/[\\/]/).pop().trim();
    if (!given || given === '.' || given === '..') { req.resume(); return json(res, 400, { error: 'X-Filename: the percent-encoded file name' }); }
    const cur = (await notes.list(0)).notes.find((n) => n.id === id);
    if (!cur || cur.deleted) { req.resume(); return json(res, 404, { error: 'no such note' }); }
    let file = given.replace(/[<>:"|?*\x00-\x1f]/g, '_'), path = join(dir, file), n = 1;
    while (await stat(path).then(() => true, () => false)) {
      const ext = extname(given);
      file = `${basename(given, ext)}-${++n}${ext}`.replace(/[<>:"|?*\x00-\x1f]/g, '_');
      path = join(dir, file);
    }
    const tmp = join(dir, `.${randomBytes(6).toString('hex')}.tmp`);
    try {
      await mkdir(dir, { recursive: true });
      const size = await bodyToFile(req, tmp, MAX_FILE_BYTES);
      if (size == null) { await unlink(tmp).catch(() => {}); return json(res, 413, { error: 'file too large', max_bytes: MAX_FILE_BYTES }); }
      await rename(tmp, path);
      const mime = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() || mimeOf(file);
      const link = `(${filesDirOf(id)}/${encodeURIComponent(file)})`;
      const r = await notes.append(id, `${mediaKind(mime, extname(file).slice(1)) === 'image' ? '!' : ''}[${file.replace(/[\[\]]/g, '')}]${link}`, device);
      if (!r) return json(res, 404, { error: 'no such note' });
      log(`note ${id}: file ${JSON.stringify(file)} (${size} bytes) by ${device}`);
      return json(res, 200, { ...r, file: { name: file, size, mime, path: `${filesDirOf(id)}/${file}` } });
    } catch (e) { await unlink(tmp).catch(() => {}); throw e; }
  }

  async function notesCall(req, res, device, url, id, action, more) {
    if (!notes) return json(res, 404, { error: 'not found' });
    if (action != null) {
      if (!id || !NOTE_ID_RE.test(id) || action !== 'files' || more.length > 1) return json(res, 404, { error: 'not found' });
      let name = more[0];
      try { name = name == null ? name : decodeURIComponent(name); } catch { return json(res, 404, { error: 'no such file' }); }
      return noteFile(req, res, device, id, name);
    }
    if (!id) return req.method === 'GET' ? json(res, 200, { ...await notes.list(Number(url.searchParams.get('since')) || 0), ...(notesReplicas() ? { replicas: notesReplicas() } : {}) }) : json(res, 405, { error: 'method not allowed' });
    if (!NOTE_ID_RE.test(id)) return json(res, 400, { error: 'a note id: 8 to 64 of A-Z a-z 0-9 _ -' });
    if (req.method !== 'PUT' && req.method !== 'DELETE') return json(res, 405, { error: 'method not allowed' });
    const body = await bodyOf(req, res, MAX_NOTE_BYTES * 6 + 4096, { max_bytes: MAX_NOTE_BYTES });
    if (!body) return;
    const base = body.base_rev ?? 0;
    if (!Number.isInteger(base) || base < 0) return json(res, 400, { error: 'base_rev: the rev the change was made on (0: a new note)' });
    if (req.method === 'DELETE') {
      const r = await notes.remove(id, base, device);
      return r ? json(res, 200, r) : json(res, 404, { error: 'no such note' });
    }
    if (typeof body.body !== 'string') return json(res, 400, { error: 'body: the note\'s markdown' });
    if (Buffer.byteLength(body.body) > MAX_NOTE_BYTES) return json(res, 413, { error: 'note too large', max_bytes: MAX_NOTE_BYTES });
    if (body.outbox != null && !outboxOf(body.outbox)) return json(res, 400, { error: 'outbox: {node, chat, sent_ts}' });
    return json(res, 200, await notes.put(id, { body: body.body, base, outbox: body.outbox === undefined ? undefined : outboxOf(body.outbox) }, device));
  }

  // GET /app/avatar: under its own version key the phone may keep it for good.
  async function avatarCall(res, url) {
    const pic = await pics.read(url.searchParams.get('conversation') ?? '', url.searchParams.get('person'));
    if (!pic) return json(res, 404, { error: 'no picture' });
    res.writeHead(200, { 'Content-Type': pic.type, 'Content-Length': pic.bytes.length, 'Cache-Control': url.searchParams.get('v') === pic.version ? 'private, max-age=31536000, immutable' : 'no-store',
      'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': FILE_CSP });
    res.end(pic.bytes);
  }

  // /app/pins: the operator's pinned chats, one ordered list in the state dir (atomic write). serve() lets only an operator device in.
  const pinsFile = stateDir ? join(stateDir, 'app-pins.json') : null;
  let pinsWrite = Promise.resolve();
  async function pinsCall(req, res, device) {
    if (req.method === 'GET') {
      const pins = await readFile(pinsFile, 'utf8').then((t) => JSON.parse(t).pins, () => []);
      return json(res, 200, { pins: Array.isArray(pins) ? pins : [] });
    }
    if (req.method !== 'PUT') { req.resume(); return json(res, 405, { error: 'method not allowed' }); }
    const b = await bodyOf(req, res, 256 * 1024);
    if (!b) return;
    const pins = b.pins;
    if (!Array.isArray(pins) || pins.length > MAX_PINS || pins.some((k) => typeof k !== 'string' || !k || k.length > 500)) return json(res, 400, { error: `pins: a list of up to ${MAX_PINS} chat keys` });
    const kept = [...new Set(pins)];
    pinsWrite = pinsWrite.then(async () => {
      await mkdir(stateDir, { recursive: true });
      await writeFile(`${pinsFile}.tmp`, JSON.stringify({ pins: kept }), 'utf8');
      await rename(`${pinsFile}.tmp`, pinsFile);
    });
    try { await pinsWrite; } catch (e) { pinsWrite = Promise.resolve(); log(`pins: not saved — ${e?.message ?? e}`); return json(res, 500, { error: 'pins not saved' }); }
    log(`pins: ${kept.length} by ${device}`);
    return json(res, 200, { pins: kept });
  }

  // /app/plugins (v1.4): the list and a ticket to open one. serve() lets only an operator device in.
  async function pluginsCall(req, res, device, name, action, more) {
    if (name == null) return req.method === 'GET' ? json(res, 200, await pluginsApi.list()) : json(res, 405, { error: 'method not allowed' });
    if (action !== 'open' || more.length) return json(res, 404, { error: 'not found' });
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
    const path = PLUGIN_NAME_RE.test(name) ? pluginsApi.open(name, device) : null;
    return path ? json(res, 200, { url: path }) : json(res, 404, { error: 'no such plugin' });
  }

  // /app/phone (v1.1): the phone's notifications, entered in app:phone in the order they came; its answers to requests.
  // serve() lets only an operator device in. A notification's text reaches the transcript alone, never the log.
  const phoneChat = { chatId: PHONE_CHAT_ID };
  let phoneReady = null;
  const phoneLine = (n) => ({
    chatId: PHONE_CHAT_ID, chatName: PHONE_KEY, chatType: 'private', network: 'app',
    userId: `${PHONE_KEY}:${n.app}`, senderName: `📱 ${n.app_label}`, firstName: `📱 ${n.app_label}`,
    isSender: false, authorized: false, atEStart: false, atEAnywhere: false, replyToBot: false, replyToBeing: null,
    isReaction: false, isTranscriptFromVoice: false, msgKey: null, msgTs: n.ts, ts: n.ts,
  });
  async function phoneCall(req, res, device, what, more) {
    if (!phone || more || !['notifications', 'results'].includes(what)) return json(res, 404, { error: 'not found' });
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
    const done = () => { res.writeHead(204, { 'Cache-Control': 'no-store' }); res.end(); };
    if (what === 'results') {
      const body = await bodyOf(req, res, PHONE_RESULT_BYTES, { max_bytes: PHONE_RESULT_BYTES });
      if (!body) return;
      if (typeof body.id !== 'string' || typeof body.ok !== 'boolean' || (!body.ok && typeof body.error !== 'string')) return json(res, 400, { error: '{id, ok: true, data} or {id, ok: false, error}' });
      if (!phone.result(device, body)) return json(res, 404, { error: 'no such request waiting for this device (answered or expired)' });
      log(`phone: ${device} answered ${body.id} (${body.ok ? 'ok' : 'error'})`);
      return done();
    }
    const body = await bodyOf(req, res, MIRROR_BYTES, { max_bytes: MIRROR_BYTES });
    if (!body) return;
    const got = mirrorItemsOf(body, now());
    if (got.error) return json(res, got.status, { error: got.error });
    const fresh = phone.mirror(got.items);
    log(`phone: ${device} mirrored ${fresh.length} new of ${body.length} notification(s)`);
    if (fresh.length) {
      inOrder(phoneChat, async () => {
        await (phoneReady ??= onChat({ chatId: PHONE_CHAT_ID, chatName: PHONE_KEY, being: null }).catch((e) => { phoneReady = null; throw e; }));
        for (const n of fresh) deliver([n.title, n.text].filter(Boolean).join(' — '), phoneLine(n));
      });
    }
    return done();
  }

  async function serve(req, res) {
    const url = new URL(req.url, 'http://app');
    if (secretsPage && url.pathname.startsWith('/secret/')) {   // BEFORE the device auth, on purpose: the page has its own (session token, claim cookie, the code typed in chat)
      if (secretsPage.enabled?.() !== false) return secretsPage(req, res, url, url.pathname.slice('/secret/'.length).split('/'));
      return json(res, 404, { error: 'not found' });
    }
    if (mcpPage?.serves(url.pathname)) return mcpPage.serve(req, res, url);
    if (screenPage && url.pathname.startsWith('/screen/')) {   // likewise BEFORE the device auth: the token in the link, then the owner cookie of the first browser to open it
      if (screenPage.enabled?.() !== false) return screenPage.serve(req, res, url, url.pathname.slice('/screen/'.length).split('/'));
      return json(res, 404, { error: 'not found' });
    }
    if (req.url.startsWith(PLUGIN_PREFIX)) return pluginsApi.serve(req, res);   // BEFORE the device auth, on purpose: its ticket is its credential
    if (!url.pathname.startsWith('/app/')) return json(res, 404, { error: 'not found' });
    const [what, id, action, ...more] = url.pathname.slice(5).split('/');
    const route = `${req.method} ${what}`;
    if (what === 'pair') return route === 'POST pair' ? pair(req, res) : json(res, 405, { error: 'method not allowed' });
    if (what === 'download') {   // public, BEFORE the device auth on purpose: only the app binary, which holds no secrets (using it still needs pairing)
      if (route !== 'GET download' || id != null) return json(res, 405, { error: 'method not allowed' });
      const channel = url.searchParams.get('channel') ?? 'candidate';
      if (!CHANNELS.includes(channel)) return json(res, 400, { error: `channel: ${CHANNELS.join(' or ')}` });
      const f = await offered(channel);
      return f ? serveFile(f, res, false, `download ${channel}`) : json(res, 404, { error: 'no update offered' });
    }
    const bearer = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ''))?.[1];
    const cookie = bearer == null ? COOKIE_RE.exec(String(req.headers.cookie ?? ''))?.[1] : null;
    const device = bearer != null ? devices.auth(bearer) : devices.session(cookie);
    if (!device) return json(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
    if (!['operator', 'guest'].includes(devices.roleOf(device))) return json(res, 403, { error: 'a connector token works on /mcp only' });
    if (cookie && req.method !== 'GET' && req.headers['x-egpt-app'] !== '1') return json(res, 403, { error: 'a write with the cookie needs the header X-Egpt-App: 1' });
    if (uiVersion) res.setHeader('X-Egpt-Ui', uiVersion);
    const who = whoOf(device);
    if (what === 'ui') return ui(req, res, device, bearer != null, id, action != null);
    if (what === 'node') return operatorOnly(device) ? nodeCall(req, res, device, [id, action, ...more]) : json(res, 403, { error: 'operator devices only' });
    if (what === 'config' && (id == null || id === 'entries') && action == null && config) return operatorOnly(device) ? configCall(req, res, device, id != null) : json(res, 403, { error: 'operator devices only' });
    if (what === 'pending') return operatorOnly(device) ? pendingCall(req, res, id, action, more) : json(res, 403, { error: 'operator devices only' });
    if (what === 'notes') return operatorOnly(device) ? notesCall(req, res, device, url, id, action, more) : json(res, 403, { error: 'operator devices only' });
    if (what === 'diary' && id && action == null) return operatorOnly(device) ? diaryCall(req, res, who, id, url) : json(res, 403, { error: 'operator devices only' });
    if (what === 'transcribe') return operatorOnly(device) ? transcribeCall(req, res, device) : json(res, 403, { error: 'operator devices only' });
    if (what === 'pins') return operatorOnly(device) ? (pinsFile ? pinsCall(req, res, device) : json(res, 404, { error: 'no state dir' })) : json(res, 403, { error: 'operator devices only' });
    if (what === 'plugins') return operatorOnly(device) ? pluginsCall(req, res, device, id, action, more) : json(res, 403, { error: 'operator devices only' });
    if (what === 'phone') return operatorOnly(device) ? phoneCall(req, res, device, id, action != null) : json(res, 403, { error: 'operator devices only' });
    if (what === 'folder') return operatorOnly(device) ? folderCall(req, res, url, who, id, action != null) : json(res, 403, { error: 'operator devices only' });
    if (what === 'devices' && id != null && action == null) {
      if (!operatorOnly(device)) return json(res, 403, { error: 'operator devices only' });
      if (req.method !== 'DELETE') return json(res, 405, { error: 'method not allowed' });
      let name;
      try { name = decodeURIComponent(id); } catch { return json(res, 404, { error: 'no such device' }); }
      if (!devices.revoke(name)) return json(res, 404, { error: 'no such device' });
      res.writeHead(204); return res.end();
    }
    if (what === 'devices' && id == null) {   // the phones paired with this node (name, role, when last used): an operator device's, read only
      if (!operatorOnly(device)) return json(res, 403, { error: 'operator devices only' });
      if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' });
      return json(res, 200, devices.list().filter((d) => ['operator', 'guest'].includes(d.role)).map(({ device: name, role, person, created, last_seen }) => ({ device: name, role, ...(person ? { person } : {}), created, last_seen, ...(name === device ? { this: true } : {}) })));
    }
    if (what === 'status' && id == null) return route === 'GET status' ? json(res, 200, await statusOf(who)) : json(res, 405, { error: 'method not allowed' });
    if (what === 'contacts' && id == null) return route === 'GET contacts' ? json(res, 200, await contactsOf(who)) : json(res, 405, { error: 'method not allowed' });
    if (what === 'update' && id == null) return route === 'GET update' ? update(res, url.searchParams.get('channel') ?? 'stable') : json(res, 405, { error: 'method not allowed' });
    if (what === 'events' && id == null) return route === 'GET events' ? allEvents(device, req, res, url) : json(res, 405, { error: 'method not allowed' });
    if (what === 'work' && id == null) return route === 'GET work' ? listWork(res, sinceOf(req, url), who) : json(res, 405, { error: 'method not allowed' });
    if (what === 'files' && id && action == null) return route === 'GET files' ? sendFile(id, res, url.searchParams.get('view') === '1', who) : json(res, 405, { error: 'method not allowed' });
    if (what === 'search' && id == null && search) {
      if (route !== 'GET search') return json(res, 405, { error: 'method not allowed' });
      return who.role === 'operator' ? searchCall(res, device, url) : json(res, 403, { error: 'operator devices only' });
    }
    if (what === 'people' && id == null && people) {
      if (route !== 'GET people') return json(res, 405, { error: 'method not allowed' });
      if (who.role !== 'operator') return json(res, 403, { error: 'operator devices only' });
      const q = String(url.searchParams.get('q') ?? '').trim();
      if ([...q].length < 2) return json(res, 400, { error: 'q: 2 characters at least' });
      try { return json(res, 200, await people.search(q)); }
      catch (e) { log(`people: ${e?.message ?? e}`); return json(res, 502, { error: `not searched: ${e?.message ?? e}` }); }
    }
    if (what === 'avatar' && id == null && pics) {
      if (route !== 'GET avatar') return json(res, 405, { error: 'method not allowed' });
      return who.role === 'operator' ? avatarCall(res, url) : json(res, 403, { error: 'operator devices only' });
    }
    if (what === 'conversations' && id == null) {
      if (route !== 'GET conversations') return json(res, 405, { error: 'method not allowed' });
      if (who.role !== 'operator') return json(res, 403, { error: 'operator devices only' });
      if (!url.searchParams.has('being')) {
        const open = await openDoors(), all = await conversations(null);
        pics?.refresh(all.map((c) => c.conversation));   // not waited for
        return json(res, 200, await Promise.all(all.map(async ({ transcript, ...c }) => ({ ...c, ...picOf(c.conversation), chat: open.get(c.conversation)?.chat.chatId ?? null, ...(await inOf(transcript).then((ts) => ({ ...withIn(ts), ...lastOf(transcript) }))) }))));
      }
      const b = beingOf(String(url.searchParams.get('being') ?? '').trim());
      return b ? json(res, 200, (await conversations(b.key)).map(({ transcript, ...c }) => ({ ...c, ...picOf(c.conversation) }))) : json(res, 404, { error: 'no such being on this node' });
    }
    const reacting = action === 'messages' && more.length === 2 && more[1] === 'reactions';
    if (what !== 'chats' || (more.length && !reacting)) return json(res, 404, { error: 'not found' });
    if (id == null || id === '') {
      if (route === 'GET chats') return listChats(res, who);
      if (route === 'POST chats') return newChat(req, res, who);
      return json(res, 405, { error: 'method not allowed' });
    }
    let chatId;
    try { chatId = decodeURIComponent(id); } catch { return json(res, 404, { error: 'unknown chat' }); }
    const chat = chatOf(chatId);
    const door = chat && sees(who, chat) && await doorNow(chat);
    if (!chat || !sees(who, chat) || (chat.door && !door)) return json(res, 404, { error: 'unknown chat' });
    if (chat.door) await chat.mirroring;
    if (reacting) {
      if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
      try { return react(chat, door, who, req, res, decodeURIComponent(more[0])); } catch { return json(res, 404, { error: 'unknown message' }); }
    }
    const call = `${req.method} ${action}`;
    if (call === 'POST messages') return post(chat, door, who, device, req, res);
    if (call === 'GET messages') {
      if (door) await pics?.people(door.conversation);   // the node's own file; Beeper and the bot are not waited for
      return json(res, 200, panels.since(chat, sinceOf(req, url)));
    }
    if (call === 'GET media') return mediaCall(chat, who, url, res);
    if (call === 'GET links') return linksCall(chat, url, res);
    if (call === 'GET events') return events(chat, device, req, res, url);
    if (call === 'POST files') return upload(chat, door, who, device, req, res);
    const known = ['messages', 'events', 'files', 'media', 'links'].includes(action);
    return json(res, known ? 405 : 404, { error: known ? 'method not allowed' : 'not found' });
  }

  const uiVersion = await uiVersionOf(uiDir);
  let stopped = false;
  const { server, ready: startupReady, alive } = startServer({ bind, port, serve, log, listening: () => `listening on http://${bind}:${port}/app/ — ${chats.size} chat(s)` });
  server.on('upgrade', (req, socket, head) => {   // only the browser screen's WebSocket; anything else is refused
    const url = new URL(req.url, 'http://app');
    if (screenPage && url.pathname.startsWith('/screen/') && screenPage.enabled?.() !== false) return screenPage.upgrade(req, socket, head, url.pathname.slice('/screen/'.length).split('/'));
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  });
  await startupReady;
  // The keepalive comment on every open stream; the global feed's goes through its queue, behind any event already queued.
  const keepalive = () => {
    panels.ping(chats.values());
    // A network down or back: looked at on this keepalive, only while a ?health=1 stream is open; no id, like {node_work}.
    if (health && [...feeds].some((s) => s.health)) {
      const said = healthWatch.observe(health());
      if (said.length) inFeed(() => { for (const s of feeds) if (s.health) for (const h of said) { s.sent++; panels.put(s.res, `data: ${JSON.stringify({ health: h })}\n\n`); } });
    }
    inFeed(() => { for (const s of feeds) panels.put(s.res, ': ping\n\n'); });
  };
  const ping = setInterval(() => {
    keepalive();
    const n = now();
    posted.prune(n);
    for (const [id, s] of spent) if (n - Math.max(0, ...s.posts, ...s.turns) >= Math.max(limits.ms, HOUR_MS)) spent.delete(id);
  }, PING_MS);
  ping.unref?.();

  return {
    startupReady,
    visibleOnly: true,   // read by the port (beeper-port.mjs): the app gets no invisible frame
    // The node's own use of the notes: the store's list and edit (app-notes.mjs), and onChange(fn): told when a note changed; returns the stop.
    notes: notes ? { list: notes.list, edit: notes.edit, onChange: (fn) => { notesHeard.add(fn); return () => notesHeard.delete(fn); } } : null,
    ping: keepalive,     // seam: a test's in-order barrier on its open streams
    bare: true,          // …nor a stamp or signature layers: the app shows the being itself
    ...panels.outbound(chatOf, 'no such app chat', { fileOf }),
    getChatName: (chatId) => { const c = chatOf(chatId); return !c ? null : c.door ? (c.title ?? null) : nameOf(c, null); },
    sendReaction: (chatId, msgId, emoji) => setReaction(chatId, msgId, emoji, true),
    removeReaction: (chatId, msgId, emoji) => setReaction(chatId, msgId, emoji, false),
    ownReactions: (chatId, msgId) => { const at = messageOf(chatId, msgId); return at ? (at.m.reactions ?? []).filter((r) => r.by === at.chat.being).map((r) => r.emoji) : null; },
    isAlive: () => alive() && !stopped,
    // Settles once the message logs are written.
    stop: () => {
      if (stopped) return panels.saved();
      stopped = true;
      clearInterval(ping);
      stopNotesWatch();
      picsOff?.();
      pluginsStopTimer();
      chatsReset();
      for (const b of batches.values()) b.stop();
      for (const chat of chats.values()) { for (const res of chat.subs) res.end(); chat.subs.clear(); }
      for (const s of feeds) s.res.end();
      feeds.clear();
      server.close();
      server.closeAllConnections?.();
      return panels.saved();
    },
  };
}
