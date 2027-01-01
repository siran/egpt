// app.mjs — the app limb (limbs.app): egpt-android's door to this node. Plain HTTP on bind:port under
// /app/ (HTTPS in front at deploy). A paired device (app-devices.mjs, /pair) is the operator: its lines enter
// authorized. One conversation per being, chat id app:<being key>, its folder under conversations/app/. A door,
// app:<being key>.<12 hex>, is an alias of one of this node's conversations, held in that conversation's own surface
// bucket by the host (onDoor, doorOf): the app as a client of that chat. It shows the chat as
// its transcript records it, everyone's lines (app-door.mjs: the newest at start, then each record, transcripts.onRecord);
// what the operator writes or uploads there is posted in the chat as the operator (doorSend), and comes back as any line
// of the chat does (a Telegram bot chat's: posted by the bot as "<name>: <text>", which the limb takes as the operator's own line). A door that
// cannot post (doorOf's readOnly: why) says so and takes no line. The real bridge behind the
// port adapter (beeper-port.mjs), as http.mjs is, so replies leave through the one sender path.
//   GET  /app/chats/<id>/history                     → older than the panel, from the transcripts (historyCall)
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
//   GET  /app/config/file?name=config|conversations  → {name, text, hash, backups: [{id, at}], returned, pending?, auto_restart?}: the whole file, each secret
//                                                    as <hidden xxxxxx>; one that does not parse: text null, broken: {error, line}; &version=<id>: that backup
//   PUT  /app/config/file {name, text, hash}         → as GET: checked, then saved, a kept marker giving its own value back; 400 {error, line?}; 409
//                                                    {error, text, hash} of the file now; returned: {at, kept} once the node took a save back
//   POST /app/config/file/restore {name, id, hash}   → as PUT: that backup, checked, the present one kept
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
//   GET  /app/events?since=<cursor>&node_work=1      SSE across every chat: {cursor, chat: {id, title, being, emoji}, message, work_done?, ask?}
//                                                    ask: {chatId, id, choices?}, to an operator device, on a being's /question in a door: what POST /app/pending/<chatId>/<id> takes
//                                                    once per being message, as it settles; the last EVENTS_MAX missed first;
//                                                    no cursor: live only; X-Egpt-Cursor: the highest cursor at open
//                                                    /app/events?chats=1 (an operator device's alone) gives it {chats_changed: now}, no id, when a conversation's
//                                                    last_ts (any surface) moved; the list is re-read then; polled every CHATS_POLL_MS only while such a stream is open
//   GET  /app/work?since=<seq>                       → [{chat: {id, title, being, emoji}, message}]: every chat's work messages, newest first
//   GET  /app/node/work                              → the node's background work, every chat and surface: nodeWork.list();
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
//                                                    every file answer (files, folder/file, note files, download): GET or HEAD, one Range (206/416), ETag, private Cache-Control (app-file.mjs)
//   GET  /app/update?channel=stable|candidate        → {versionName, versionCode, size, file_id} of that channel in apk_dir/latest.json
//                                                    (flat {versionName, versionCode, file}: stable; or {stable, candidate}); no
//                                                    channel: stable; 404: none
//   GET  /app/download[?channel=candidate|stable]    → the APK itself (candidate by default), as an attachment; NO device needed (to install before pairing); 400/404 as update
//   DELETE /app/devices/<encodeURIComponent(name)>   → 204: that device revoked (its token stops, as /devices revoke; the caller's own too); 404 unknown; operator devices only, else 403
//   POST /app/ui/session (bearer only)               → 204, Set-Cookie egpt_app: a session (app-devices.mjs) of that device
//   GET  /app/ui/, /app/ui/<file>                    → the web UI, files of app-ui/ (the app's Chats and Status tabs)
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
//   GET  /app/diary/<YYYY-MM>?zone=<IANA zone>        → {month, days: [YYYY-MM-DD, …]}: ascending, the local days of the month (by the zone's rules)
//                                                    whose timeline is not empty; 400 bad month, unknown or no zone; operator devices only, else 403
//   GET  /app/avatar?conversation=<surface/id>[&person=<name>]&v=<pic> → the conversation's picture, or that of a person in
//                                                    it (a door's message: name, pic) (app-pics.mjs; jpeg, png, webp or gif, 1 MB at
//                                                    most, as its chat app has it); 404 none; operator devices only, else 403. An
//                                                    operator's /app/chats (doors) and /app/conversations give pic: <version key>
//                                                    when one is known, group: true on a group
//   GET  /app/pins                                   → {pins: [key, …]}: the operator's pinned chats (a conversation, else a chat id), in their order
//   PUT  /app/pins {pins: [key, …]}                  → {pins}: the list replaced (app-pins.json in the state dir); 400 not a list of strings; operator devices only, else 403
//   GET  /app/seen                                   → {seen: {key: [ts, n]}}: how far the operator has read, shared by their devices (app-seen.json);
//                                                    key: a conversation, else a chat id ("<node> <key>": another node's); n: the lines seen at ts
//   POST /app/seen {seen?, undo?}                    → {seen}: each mark merged forward only; undo {key: mark}: that mark taken back to what it was,
//                                                    if this device set it and it still stands; 400 malformed; 413 over SEEN_BYTES; operator devices only, else 403.
//                                                    /app/events?seen=1 gives an operator {seen_changed: {marks, chats: [ids now read further]}}, no id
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
//   GET  /app/contacts                               → [{kind: being|person, id, name, emoji?, node}]: an operator's: every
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
//                                                    size, mtime, id?, mime?}]}: a folder of a conversation (an app chat,
//                                                    a door, or one of /app/conversations), dirs first, then by name or newest
//                                                    first; dot-entries and all; a file's id: GET /app/files/<id>;
//                                                    title: <node>.<chat>.<being> (kg.an.e), display only
//   GET  /app/folder/file?conversation=<id>&path=<rel> → its bytes, as /app/files/<id> (?view=1 too); /app/folder is an
//                                                    operator device's alone, else 403
//   POST /app/folder/resolve {chat, candidates: [str]} → {found: {<candidate>: {conversation, path, type: dir|file, name,
//                                                    id?, mime?, size?}}}: which of up to 40 paths (≤ 300 chars) a message spells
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
// kind: "work", a background-work status, with work: {state: running|done|ended, items: [{title, state, minutes}]};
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
import { createWriteStream } from 'node:fs';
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
import { sendAppFile } from './app-file.mjs';
import { operatorHeadOf } from './peer-relay.mjs';
import { createSearch, parseQuery, MIN_CHARS } from './app-search.mjs';
import { createHistory } from './app-history.mjs';
import { findHit } from './app-ui/match.js';
import { reactionAction } from '../dispatch-line.mjs';
import { mediaIndexFile } from '../room-core.mjs';
import { parseMediaIndex, INDEX_CAPTION_MAX } from '../media-save.mjs';
import { replaceFile } from '../tools/replace-file.mjs';

export const APP_PREFIX = 'app:';
export const isAppChatId = (id) => String(id ?? '').startsWith(APP_PREFIX);
export const APP_NOTE = '(a note, sent from the app\'s notes screen)';
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const EVENTS_MAX = 200;
export const BATCH_IDLE_MS = 15_000;
export const PLUGINS_POLL_MS = 20_000;
export const CHATS_POLL_MS = 5_000;
const KEY_RE = /^[a-z0-9][a-z0-9_-]*$/;
const REPLY_CLIP = 120;
const DOOR_RE = /^[a-z0-9][a-z0-9_-]*\.[0-9a-f]{12}$/;   // <being key>.<12 hex of its conversation>
const GUEST_RE = /^g\.([a-z0-9_-]+)\.([a-z0-9][a-z0-9_-]*)$/;   // g.<guest key>.<being key>
const DM_RE = /^dm\.([a-z0-9_-]+)$/;                            // never 12 hex: guestKey
const CONFIG_TEXT_BYTES = 4 * 1024 * 1024;   // a whole conversations.yaml as JSON
const PERSON_RE = /^~\.[0-9a-f]{12}$/;                           // a door with no being, the operator's
const HOUR_MS = 3600_000;
const FILE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const BEAT_ACTIONS = ['pause', 'resume', 'run'];
const CHANNELS = ['stable', 'candidate'];
const MAX_CHARS = 20_000;
const MAX_PINS = 500;
const MAX_SEEN = 5000, SEEN_BYTES = 1024 * 1024;
const isMarks = (o) => o != null && typeof o === 'object' && !Array.isArray(o) && Object.entries(o).every(([k, m]) => k && k.length <= 500 && Array.isArray(m) && m.length === 2 && m.every((n) => Number.isFinite(n) && n >= 0));
const MIRROR_BYTES = 1024 * 1024;
const IN_MAX = 10, IN_FIRST_BYTES = 4 * 1024, IN_TAIL_BYTES = 32 * 1024;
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
const UI_META = '<meta name="egpt-ui" content="';   // ui() fills it with the version the page runs
// The reader's frame: no script, no request.
const VIEW_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox; frame-ancestors 'self'";
const FOLDER_IDS_MAX = 10_000;
const OLDER_KEPT = 5000;
const MEDIA_PAGE = 60, MEDIA_PAGE_MAX = 200, CAPTION_MAX = 80;
const COPY_MS = 2000, HIT_TEXT_MAX = 2000;   // two accounts' stamps of one message can differ by this much
const FOLDERS_AT_ONCE = 16;   // media listings read together
const RESOLVE_MAX = 40, RESOLVE_LEN = 300;
const BARE_DIRS = ['', 'desktop', 'files', 'media', 'handoffs'];   // where a bare file name is looked for

// A chat's key → { being, door?, guest?, dm?, phone? }; null: no app chat's.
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
// '' when absent, null when it does not decode ('+' is a space, as URLEncoder writes it).
const reads = (req) => req.method === 'GET' || req.method === 'HEAD';
const headerText = (req, k) => { try { return stripInvisible(decodeURIComponent(String(req.headers[k] ?? '').replace(/\+/g, ' '))); } catch { return null; } };
const refusal = (status, error, more = {}) => Object.assign(new Error(error), { status, more });
// null when the headers are absent, false when malformed.
function batchHeaders(req) {
  const id = req.headers['x-batch'];
  if (id == null) return null;
  const count = Number(req.headers['x-batch-count']), index = Number(req.headers['x-batch-index']);
  return typeof id === 'string' && ID_RE.test(id) && Number.isInteger(count) && Number.isInteger(index) && index >= 0 && index < count ? { id, count, index } : false;
}

// { abs, rel, size, mtimeMs } or { why }; confined to `dir`, links followed.
async function inDir(dir, path) {
  const f = confinedFile(dir, path);
  if (!f.ok) return { why: f.reason };
  const st = await stat(f.path).catch(() => null);
  return st?.isFile() ? { abs: f.path, rel: relative(dir, f.path), size: st.size, mtimeMs: st.mtimeMs } : { why: `${basename(f.path)} is not a file` };
}

// inDir for a conversation's folder ('' or '.': the folder itself): { abs, rel, st } or { why }.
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

// A path as a message spells it (line suffix, \, ~/, /c/) made one a folder can take; null: none.
function spelled(c) {
  let p = String(c).trim().replace(/\\/g, '/').replace(/(?<=.):\d+(?::\d+)?$/, '');
  if (p.startsWith('~/')) p = `${homedir().replace(/\\/g, '/')}${p.slice(1)}`;
  if (process.platform === 'win32') p = p.replace(/^\/([A-Za-z])(?=\/)/, '$1:');
  return p.replace(/\/+$/, '') || null;
}

async function head(path, n) {
  const fh = await open(path);
  try { const { buffer, bytesRead } = await fh.read(Buffer.alloc(n), 0, n, 0); return buffer.subarray(0, bytesRead); }
  finally { await fh.close(); }
}

// The size written, or null over `max`, the rest of the body read off and dropped.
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

// Read once at start: the files change only on an upgrade, which restarts the node.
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
  msgIds = null,              // null: platform ids shown
  devices,
  node = () => ({}),
  status = async () => ({}),  // an operator's /app/status body
  restart = null,             // async (device) → asks the node's /restart (the spine's one lifecycle exit); null: POST /app/node/restart is 404
  config = null,              // app-config.mjs createAppConfig: { read(), write(body, device) }; null: /app/config 404
  beingOf = () => null,       // → { key, handle, name, emoji } or null
  signsOf = undefined,        // (being key or name) → the visible signs that close its posts, outermost first: not in a list's line
  beingsFor = async () => [], // null: every being
  people = null,              // app-people.mjs createAppPeople: { search(q), start(contact) → conversation | null }; null: /app/people 404
  botName = () => null,
  pics = null,                // app-pics.mjs createAppPics: a conversation's picture; null: no `pic`, /app/avatar 404
  onChat = async () => {},    // awaited by POST /app/chats; makes that being resident
  conversations = async () => [],   // (being key, or null: every being) → [{ conversation, title, surface, beings, last_ts, transcript (its path), dir? (its folder) }] a door may open, newest first
  onDoor = async () => null,  // ({ chatId, being, conversation }) → the door, made if new: { surface, conversation, title }; null: no such conversation
  doorOf = async () => null,  // (chatId) → that door's { surface, conversation, title, transcript (its path), readOnly (why it takes no line, or null) } now, or null: its alias is gone
  transcripts = null,         // { read: async (path) → its text or null, onRecord: (fn({ path, entry } | { path, being, streaming })),
                              //   stat: async (path) → { size, mtimeMs } or null, bytes: async (path, from) → its bytes from there (a Buffer) or null }: the transcript service's
  onAskFiled = null,          // (fn(ask)): each open question the node files (boot: the ingest asks' add), so a /question's event can wait for it
  askWaitMs = 5000,
  onReacted = null,           // (fn({ chatId, msgId, being, emoji, remove, account })): each reaction the spine places or takes off (sender.mjs makeOutbound)
  doorBatch = null,           // async (chatId, { id, count }) → { done(posted) }: one file of a door batch is coming (batches.mjs)
  doorSend = null,            // async ({ chatId, text, file, document, replyTo }) → { id }: a door's line (file: a path, text its caption; replyTo: the chat's id of the message it answers) posted in its chat as the operator; throws
  doorReact = null,           // async ({ chatId, msgId, emoji, on }): the operator's reaction on a door's message, in its chat (msgId: the chat's own id of it); throws
  toOgg = null,               // null: a voice note is posted as it came
  timeZone = null,            // the transcript's clock (default_time_zone): a door's lines' times
  folderOf = async () => null,   // (chatId) → its conversation folder (absolute), or null
  ownTranscript = async () => null,   // (chatId) → the transcript of an app chat that is no door (its path), or null
  roomOf = async () => null,     // (chat) → { surface, slug, dir } of its being's room when the being is scoped (agent/<name>), else null; the folder view of that being's own chat (not a door) shows it
  conversationFolder = async () => null,   // (a conversation of /app/conversations) → { dir, title }, or null
  nodeWork = null,            // { list: async () → [item], onChange: (fn(item)) }: the node's background work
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
  pluginFetch = fetch,
  pluginTimers = { set: setTimeout, clear: clearTimeout },
  health = null,              // () → { limb: 'ok'|'down' }: the node's networks (status().health); told over ?health=1 (app-health.mjs)
  phone = null,               // createAppPhone (app-phone.mjs): the operator's phone; null: /app/phone 404
  operatorName = OPERATOR,    // limbs.app.operator_name: the sender name the operator's lines enter under
  rate = null,                // limbs.app.rate: a guest's, as a chatbox's { messages, minutes, turns_per_identity_per_hour }
  uiDir = UI_DIR,
  secretsPage = null,         // the secrets page (http-secrets.mjs createSecretsPage, base '/'): (req, res, url, [token, …]) → handled?; /secret/… is served before, and without, the device auth: its own auth is the session token + the chat's code. Falsy return: not served here (404)
  mcpPage = null,             // the mcp limb's door (mcp.mjs): { serves(pathname) → is it its path?, serve(req, res, url) }; served before the device auth, its own is the connector's token. null: those paths are 404
  screenPage = null,          // a desktop node's browser screen (browser-screen.mjs createScreenHub): /screen/<token>/… is served before the device auth too (its own: the token + the owner cookie); .serve(req, res, url, [token, …]), .upgrade(req, socket, head, [token, …]) for its WebSocket, .enabled(): limbs.app.public_url is set
  onMedia = null,             // the host's save of an incoming file (media.mjs), as every limb's: meta → the saved path
  transcribe = null,          // the node's transcriber, resolveTranscriptionService(chatId) its verdict for a chat, transcribeCfg its config: a voice note's transcription, as every limb's (limb-intake startVoiceNote)
  transcribeCfg = null,
  outboundFor = null,         // boot's one placement of a reaction, as the other limbs': the 🎧 on a voice note while it is transcribed
  resolveTranscriptionService = async () => ({ enabled: false, postsBack: false }),
  postsBackDelayMs = 0,
  mediaDir = join(tmpdir(), 'egpt-app'),
  batchIdleMs = BATCH_IDLE_MS,
  batchTimers = { set: setTimeout, clear: clearTimeout },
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
  const nameOf = (chat, door) => (door ? door.title
    : chat.dm ? `dm.${keyOfGuest(chat.guest)}` : chat.guest ? `${handleOf(chat.being)}.${keyOfGuest(chat.guest)}` : titleOf(chat.being));
  // <node>.<chat>.<being> (kg.an.e); a being's own chat's <chat> is app.
  const dotted = (...parts) => [node().name, ...parts].filter(Boolean).map((p) => String(p).trim().toLowerCase().replace(/\s+/g, '-')).join('.');
  const folderTitle = (chat, door) => (door ? dotted(door.title, handleOf(chat.being))
    : chat.dm ? dotted('dm', keyOfGuest(chat.guest)) : dotted(chat.guest ? keyOfGuest(chat.guest) : 'app', handleOf(chat.being)));
  const operator = String(operatorName ?? '').trim() || OPERATOR;
  const operatorId = () => `${guestKey(operator) || OPERATOR}@${node().name ?? ''}`.toLowerCase();
  const guestName = (id) => devices.guests?.().find((g) => g.id === id)?.name ?? keyOfGuest(id);
  // A guest device with no person has id null and sees nothing.
  const whoOf = (device) => (devices.roleOf(device) === 'operator' ? { role: 'operator', id: OPERATOR, name: operator, device } : { role: 'guest', id: null, name: null, ...devices.personOf?.(device) });
  const sees = (who, chat) => (who.role === 'operator' ? !chat.guest || !!chat.dm : who.id != null && chat.guest === who.id);
  const reachable = async (who) => (who.role === 'operator' ? beingsFor(null) : who.id ? beingsFor(who.id) : []);
  const cardFor = (chat, door, who) => {
    if (!chat.dm) return { id: chat.chatId, title: chat.guest ? titleOf(chat.being) : nameOf(chat, door), being: handleOf(chat.being), emoji: emojiOf(chat.being), ...(door?.readOnly ? { read_only: door.readOnly } : {}) };
    const person = who.role === 'operator' ? { id: chat.guest, name: guestName(chat.guest) } : { id: operatorId(), name: operator };
    return { id: chat.chatId, title: person.name, being: null, emoji: '', kind: 'dm', person };
  };
  // m.reply: the quoted message's panel id; m.replyWid: the chat's own id; m.quote: used when the panel lacks it.
  const quoted = (m, chat) => {
    const t = m.reply ? chat.log.find((x) => x.id === m.reply) : chat.log.findLast((x) => x.wid === m.replyWid);
    const of = t ?? m.quote;
    if (!of) return m.reply ? { id: m.reply } : { wid: m.replyWid };
    const by = of.from === 'being' ? (of.being ?? chat.being) : null;
    const first = String(of.text || of.file?.name || '').trim().split('\n')[0];
    return { ...(t ? { id: t.id } : { wid: m.replyWid, ts: of.ts }), from: by ? handleOf(by) : of.from, text: first.length > REPLY_CLIP ? `${first.slice(0, REPLY_CLIP).trimEnd()}…` : first };
  };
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
  // A DM settles every line, so each reaches the other person's /app/events.
  const panels = createPanels({ dir: messagesDir, now, log, view, onSettled: settled, settles: (chat, m) => m.from === 'being' || !!chat.dm });
  const chats = new Map();
  const chatOf = (chatId) => chats.get(keyOf(chatId)) ?? null;
  const openChat = (key, said) => panels.open(key, said, { chatId: `${APP_PREFIX}${key}`, ...chatKind(key) });
  for (const f of messagesDir ? await readdir(messagesDir).catch(() => []) : []) {
    const key = f.replace(/\.json$/, '');
    if (key === f || !chatKind(key)) continue;
    const said = await panels.readLog(key);
    for (const m of said ?? []) if (m.file && m.file.path == null && m.from !== 'being') m.file.failed = true;   // its save was cut
    if (said) chats.set(key, openChat(key, said));
  }
  // null: gone, or a being's own chat. Updates chat from the door.
  const doorNow = async (chat) => {
    if (!chat.door) return null;
    const door = await doorOf(chat.chatId);
    if (door) { chat.title = nameOf(chat, door); chat.path = door.transcript ?? null; chat.to = door.to ?? null; chat.conversation = door.conversation; }
    return door;
  };
  // asked: a history request's own; every voice note it passes looks in the media folder, read once.
  const once = (chat, what, read) => { if (!chat.asked) return read(); if (!chat.asked.has(what)) chat.asked.set(what, read()); return chat.asked.get(what); };
  // Door reads wait for the panel's seeding from the transcript.
  const mirror = createDoorMirror({ panels, beingOf, operator, botName, node, mimeOf, fileAt: (chat, path) => inChat(chat, path), signsOf, timeZone, now,
    platformIdOf: (chat, id) => (chat.to ? msgIds?.resolve(chat.to, id) ?? null : null),
    mediaNames: (chat) => once(chat, 'names', async () => { const dir = await folderOf(chat.chatId); return dir ? readdir(join(dir, 'media')).catch(() => []) : []; }),
    mediaIndex: (chat) => once(chat, 'index', async () => { const dir = await folderOf(chat.chatId); return dir ? readFile(join(dir, 'media', mediaIndexFile()), 'utf8').catch(() => '') : ''; }) });
  const inMirror = (chat, fn) => (chat.mirroring = (chat.mirroring ?? Promise.resolve()).then(fn).catch((e) => log(`${chat.chatId}: ${e?.message ?? e}`)));
  const atWork = new Map();   // transcript path → open turns
  // Kept by path, so a door made mid-turn shows the turn too.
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
  // Each transcript's end is read once, then only what was added; a half-written line waits.
  const heard = new Map();
  const hearing = new Map();
  async function heardIn(path) {
    const st = await transcripts?.stat?.(path);
    if (!st) return [];
    const was = heard.get(path);
    if (was && was.size === st.size && was.mtimeMs === st.mtimeMs) return was.ts;
    const more = was && st.size > was.size && st.size - was.read <= IN_TAIL_BYTES;
    // A small tail first: enough for most chats.
    let got = null;
    for (const tail of more ? [0] : [IN_FIRST_BYTES, IN_TAIL_BYTES]) {
      const from = more ? was.read : Math.max(0, st.size - tail);
      const buf = await transcripts.bytes(path, from);
      if (!buf) return was?.ts ?? [];
      const skip = more || !from ? 0 : (buf.indexOf('\n\n') + 2 || buf.length);   // drop the half line the tail starts in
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
  // One search per device: a new one ends the last.
  const search = transcripts && createSearch({ transcripts, visible: mirror.visible });
  // What the panel no longer holds, read from the transcripts (app-history.mjs); never put on the panel's log or seq.
  const history = transcripts?.stat && createHistory({ transcripts, mirror, timeZone });
  const older = new Map(), olderFiles = new Map();   // the last served: `${chat key} ${message id}` and file id
  const keepOlder = (map, k, v) => { map.delete(k); map.set(k, v); if (map.size > OLDER_KEPT) map.delete(map.keys().next().value); };
  const savedName = (m) => (m.file?.path != null ? basename(m.file.path) : null);
  async function historyOf(chat, door) {
    const path = door ? door.transcript : await ownTranscript(chat.chatId);
    return path && history ? history.open(path, { key: chat.key, chatId: chat.chatId, to: chat.to, placed: chat.placed, asked: new Map() }) : null;
  }
  const serveOlder = (chat, messages) => messages.map((m) => {
    keepOlder(older, `${chat.key} ${m.id}`, m);
    if (m.file) keepOlder(olderFiles, m.file.id, { chat, file: m.file });
    return view(m, chat);
  });
  // A message of the chat by the page's id: the panel's, else one served from the transcripts (read again after a restart).
  async function heldMessage(chat, door, id) {
    const had = chat.log.find((x) => x.id === id) ?? older.get(`${chat.key} ${id}`);
    if (had || !/^w/.test(id)) return had ?? null;
    const m = await (await historyOf(chat, door))?.byId(id);
    if (m) serveOlder(chat, [m]);
    return m ?? null;
  }
  // GET chats/<id>/history: ?before=<cursor> or nothing: a page older than upto; ?after=<cursor>: on from there, up to
  // upto; ?at=<hit>: a window on that message. upto and at: { id?, wid?, ts, mine?, text?, file? }, upto the oldest the page holds.
  async function historyCall(chat, door, url, res) {
    const hit = (name) => { try { const g = JSON.parse(url.searchParams.get(name)); return g && typeof g === 'object' ? g : null; } catch { return null; } };
    const at = hit('at'), upto = hit('upto'), before = url.searchParams.get('before'), after = url.searchParams.get('after');
    if (at) {
      const said = chat.log.filter((m) => m.kind !== 'work' && !m.working);
      const here = said.find((m) => m.id === at.id) ?? findHit(said, at, savedName);
      if (here) return json(res, 200, { target: here.id, messages: [] });
    }
    const past = await historyOf(chat, door);
    const q = { upto, saved: savedName };
    const got = !past ? { messages: [] }
      : at ? await past.around({ ...q, at }) ?? { messages: [] }
        : after != null ? await past.newer({ ...q, cursor: after }) : await past.older({ ...q, cursor: before });
    return json(res, 200, { ...got, messages: serveOlder(chat, got.messages) });
  }
  const searching = new Map();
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
  // An app chat's messages have no wid: a result is found by its text.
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
  const lastOf = (path) => withLast(heard.get(path)?.last);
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
  // The spine gives the platform's id; door messages are keyed by the shown one (msg-id.mjs).
  onReacted?.((r) => {
    for (const chat of chats.values()) if (chat.door && chat.to === r.chatId) inMirror(chat, () => mirror.reacted(chat, { ...r, msgId: msgIds?.displayOf(r.chatId, r.msgId) ?? r.msgId }));
  });
  const operatorOnly = (device) => devices.roleOf(device) === 'operator';
  const posted = createRetries();
  const streams = new Map();   // a revoke ends them
  devices.onRevoke((device) => { for (const res of streams.get(device) ?? []) res.end(); streams.delete(device); pluginsApi.revoke(device); });
  const hold = (device, res) => {
    const own = streams.get(device) ?? new Set();
    streams.set(device, own.add(res));
    res.on('close', () => own.delete(res));
  };
  // Backlog and live events share one queue, so none repeats or arrives out of order.
  const feeds = new Set();
  const healthWatch = createHealthWatch({ now });
  let feeding = Promise.resolve();
  const inFeed = (fn) => { feeding = feeding.then(fn).catch((e) => log(`events: ${e?.message ?? e}`)); };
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
  // The open /question a being's door message is (matched by text), or null.
  const askOf = async (chat, m) => {
    if (!chat.door || !chat.to || m.from !== 'being') return null;
    const q = (await pending()).findLast((p) => p.what === '/question' && p.chatId === chat.to && String(p.text ?? '').trim() === m.text.trim());
    return q ? { chatId: q.chatId, id: q.id, ...(q.choices ? { choices: q.choices } : {}) } : null;
  };
  // No id on these events, so a resume stays on the messages' cursor.
  nodeWork?.onChange((item) => inFeed(() => {
    for (const s of feeds) if (s.nodeWork) { s.sent++; panels.put(s.res, `data: ${JSON.stringify({ node_work: item })}\n\n`); }
  }));
  const notesHeard = new Set();
  const notes = notesDir ? createAppNotes({
    dir: notesDir, indexPath: stateDir ? join(stateDir, 'app-notes.json') : null, now, log: (m) => log(`notes: ${m}`),
    onChange: (n) => { for (const f of notesHeard) try { f(n); } catch (e) { log(`notes: listener — ${e?.message ?? e}`); } inFeed(() => { for (const s of feeds) if (s.notes) { s.sent++; panels.put(s.res, `data: ${JSON.stringify({ notes_changed: n })}\n\n`); } }) },
  }) : null;
  await notes?.load().catch((e) => log(`notes: not loaded — ${e?.message ?? e}`));
  // Polled only while a ?plugins=1 stream is open.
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
  // Polled only while a ?chats=1 stream is open.
  const chatsWatching = () => [...feeds].some((s) => s.chats);
  const sayChats = () => inFeed(() => { for (const s of feeds) if (s.chats) { s.sent++; panels.put(s.res, `data: ${JSON.stringify({ chats_changed: now() })}\n\n`); } });
  const picsOff = pics?.onChange(sayChats);
  const picOf = (conversation) => pics?.info(conversation) ?? {};
  let chatsSig = null, chatsTimer = null, chatsBusy = Promise.resolve();
  const chatsReset = () => { pluginTimers.clear(chatsTimer); chatsTimer = null; chatsSig = null; };
  const chatsLook = () => {
    chatsBusy = chatsBusy.then(async () => {
      if (!chatsWatching()) return chatsReset();
      // /app/conversations does not list chats with a person.
      const persons = await Promise.all([...chats.values()].filter((c) => c.door && !c.being && c.path).map(async (c) => [c.key, (await transcripts?.stat?.(c.path))?.mtimeMs ?? 0]));
      const sig = JSON.stringify([(await conversations(null)).map((c) => [c.conversation, c.last_ts ?? 0]), persons]);
      const changed = chatsSig !== null && sig !== chatsSig;
      chatsSig = sig;
      if (changed) sayChats();
      if (!chatsTimer && chatsWatching() && !stopped) chatsTimer = pluginTimers.set(() => { chatsTimer = null; chatsLook(); }, CHATS_POLL_MS);
    }).catch((e) => log(`chats: ${e?.message ?? e}`));
    return chatsBusy;
  };
  const stopNotesWatch = notes?.watch() ?? (() => {});
  // A /question's message is recorded before boot files its ask.
  const askFiled = (chat, m) => new Promise((resolve) => {
    const done = (ask) => { clearTimeout(timer); askWaiters.delete(look); resolve(ask); };
    const look = () => askOf(chat, m).then((ask) => ask && done(ask), () => {});
    const timer = setTimeout(() => { log(`${chat.chatId}: a /question's ask was not filed within ${askWaitMs} ms — its event goes without ask`); done(null); }, askWaitMs);
    timer.unref?.();
    askWaiters.add(look);
    look();
  });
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
  // Lines reach the spine in arrival order, a file's once saved.
  const inOrder = (chat, fn) => { chat.intake = (chat.intake ?? Promise.resolve()).then(fn).catch((e) => log(`${chat.chatId}: ${e?.message ?? e}`)); };
  // The operator's lines are authorized (a paired device's token), a guest's are not. A DM addresses no being. A
  // door's never enter here (doorSend).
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
  // The panel quotes its own by id; an older one is carried whole.
  const answering = (chat, t) => (chat.log.includes(t) ? { reply: t.id } : { reply: t.id, quote: mirror.quoteOf(t), ...(t.wid != null ? { replyWid: t.wid } : {}) });
  const replyOf = (chat, target) => {
    const ofBeing = !chat.dm && target.from === 'being';
    return { replyToId: target.wid ?? target.id, replyToDisplayId: target.wid ?? msgIds?.assign(chat.chatId, target.id, target.ts) ?? null, ...(ofBeing ? { replyToBot: true, replyToBeing: target.being ?? chat.being } : {}) };
  };
  // 0, or the seconds until a guest's next line fits.
  const limits = { messages: posInt(rate?.messages, HTTP_DEFAULTS.rateMessages), ms: posInt(rate?.minutes, HTTP_DEFAULTS.rateMinutes) * 60_000, turns: posInt(rate?.turns_per_identity_per_hour, 0) };
  const spent = new Map();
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

  // A guest's being must be one that takes it, else 404.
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

  async function newDm(res, who, person) {
    const guest = who.role === 'operator' ? devices.guests?.().find((g) => g.id === person)?.id : person === operatorId() ? who.id : null;
    if (!guest) return json(res, 404, { error: 'no such person on this node' });
    const chat = await ensureChat(`dm.${keyOfGuest(guest)}`);
    return json(res, 200, cardFor(chat, null, who));
  }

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

  // The door's id is fixed by being and conversation, so asking again gets the same one.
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

  // Per conversation, the most recently used door (the first made on a tie).
  async function openDoors() {
    const at = new Map();
    for (const c of chats.values()) {
      const door = c.door ? await doorNow(c) : null;
      const last = c.log.at(-1)?.ts ?? 0;
      if (door && !(at.get(door.conversation)?.last >= last)) at.set(door.conversation, { chat: c, last });
    }
    return at;
  }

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
    pics?.refresh(out.filter((c) => c.conversation).map((c) => c.conversation));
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

  async function statusOf(who) {
    if (who.role === 'operator') return { ...(await status()), ...(people ? { people: true } : {}), you: { name: operator, role: 'operator' } };
    const { name, version } = node();
    const beings = (await reachable(who)).map(({ handle, emoji, name: n }) => ({ handle, emoji, name: n }));
    return { node: name, version, you: { name: who.name, role: who.role }, beings, operator: { name: operator } };
  }

  async function contactsOf(who) {
    const at = node().name;
    const beings = (await reachable(who)).map((b) => ({ kind: 'being', id: b.handle, name: b.name, emoji: b.emoji ?? '', node: at }));
    if (who.role !== 'operator') return [{ kind: 'person', id: operatorId(), name: operator, node: at }, ...beings];
    return [...beings, ...(devices.guests?.() ?? []).map((g) => ({ kind: 'person', id: g.id, name: g.name, node: at }))];
  }

  // A door's line is posted in its chat, a note as any line.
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
    const target = replyId != null ? await heldMessage(chat, door, replyId) : null;
    if (replyId != null && (!target || target.kind === 'work' || target.working)) return json(res, 404, { error: 'unknown message' });
    const n = now(), note = body.note === true;
    const wait = guestWait(who, n);
    if (wait) return tooMany(res, wait);
    if (door) {
      const reply = viaDoor(chat, { text, ...(target ? { replyTo: target } : {}) });
      if (key) posted.keep(key, reply, n);
      return answer(res, reply);
    }
    const m = panels.append(chat, who.id, text, true, { ...(note ? { note: true } : {}), ...(target ? answering(chat, target) : {}), ...byline(chat, who) });
    log(`incoming [${chat.chatId}] ${device}${note ? ' (note)' : ''}${target ? ` ↩#${target.id}` : ''}: ${JSON.stringify(text.slice(0, 60))}`);
    const line = { ...lineOf(chat, who, text, m), ...(target ? replyOf(chat, target) : {}) };
    inOrder(chat, () => { deliver(note ? `${APP_NOTE} ${text}` : text, line); });
    const reply = Promise.resolve({ message: view(m, chat) });
    if (key) posted.keep(key, reply, n);
    return json(res, 200, await reply);
  }

  // A new reaction reaches the spine as a human one; taking it off changes only the panel. A door's is made on the
  // real chat.
  async function react(chat, door, who, req, res, msgId) {
    if (door && (door.readOnly || !doorReact)) { req.resume(); return readOnly(res, door); }
    const body = await bodyOf(req, res, 1024);
    if (!body) return;
    const emoji = typeof body.emoji === 'string' ? body.emoji.trim() : '';
    if (!emoji || emoji.length > 32 || !/[\p{Extended_Pictographic}\p{Regional_Indicator}]/u.test(emoji) || typeof (body.on ?? true) !== 'boolean') return json(res, 400, { error: '{emoji: one emoji, on?: boolean}' });
    const m = await heldMessage(chat, door, msgId);
    if (!m || m.kind === 'work' || m.working) return json(res, 404, { error: 'unknown message' });
    const on = body.on ?? true;
    if (door) {
      if (m.wid == null) return json(res, 409, { error: 'that message has no id in its chat yet' });
      try { await doorReact({ chatId: chat.chatId, msgId: m.wid, emoji, on }); }
      catch (e) {
        log(`${chat.chatId}: reaction not made — ${e?.message ?? e}`);
        return e.readOnly ? readOnly(res, { readOnly: e.message }) : json(res, 502, { error: `not reacted: ${e?.message ?? e}` });
      }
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
      inOrder(chat, () => { deliver(reactionAction({ emoji, targetId: m.wid ?? msgIds?.assign(chat.chatId, m.id, m.ts) ?? m.id, snippet: m.text }), from); });
    }
    return json(res, 200, { message: view(m, chat) });
  }

  const answer = async (res, reply) => {
    try { return json(res, 200, await reply); }
    catch (e) { if (!e.status) throw e; return json(res, e.status, { error: e.message, ...e.more }); }
  };
  const readOnly = (res, door) => json(res, 403, { error: door.readOnly ?? 'this door cannot post', read_only: true });
  // For a message with no id in the chat: the being's handle first so it wakes, the quote's mentions defused.
  const QUOTED_MAX = 200;
  function quotedInline(of, text) {
    const handle = of.from === 'being' && !text.startsWith('/') ? handleOf(of.being) : null;
    const said = String(of.text || of.file?.name || '').replace(/\s+/g, ' ').trim().replaceAll('@', '＠');
    const quote = said.length > QUOTED_MAX ? `${said.slice(0, QUOTED_MAX - 1).trimEnd()}…` : said;
    return `${handle ? `@${handle} ` : ''}${text}${quote ? `\n\n> ${quote}` : ''}`;
  }
  // Posted in the chat first; the panel takes the chat's record if it came first, else a line the record settles.
  async function viaDoor(chat, { text: typed, file = null, replyTo = null }) {
    await chat.mirroring;
    let r;
    try { r = await doorSend({ chatId: chat.chatId, text: typed, file: file?.path ?? null, ...(file?.document ? { document: true } : {}), ...(replyTo ? { replyTo: replyTo.wid ?? null, unquoted: quotedInline(replyTo, typed) } : {}) }); }
    catch (e) {
      log(`${chat.chatId}: not posted — ${e?.message ?? e}`);
      throw e.readOnly ? refusal(403, e.message, { read_only: true }) : refusal(502, `not posted: ${e?.message ?? e}`);
    }
    const wid = r?.id != null ? String(r.id) : null;
    const text = r?.text ?? typed;   // carries the quote when the chat could not be told which message
    log(`posted [${chat.chatId}]${wid ? ` #${wid}` : ''}: ${file ? `file ${JSON.stringify(file.name)}` : JSON.stringify(text.slice(0, 60))}`);
    const m = (wid && chat.log.findLast((x) => x.wid === wid))
      || panels.append(chat, OPERATOR, text, true, { sent: true, ...(replyTo && r?.text == null ? answering(chat, replyTo) : {}), ...(wid ? { wid } : {}), ...(file ? { file: { id: newFileId(), name: file.name, size: file.size, mime: file.mime, path: null } } : {}) });
    return { message: view(m, chat) };
  }

  // Answered once on disk; saved (onMedia) and delivered after.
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
    const reply = door ? throughDoor(chat, req, name, caption, voice, headerText(req, 'x-document') === '1', batch) : receive(chat, who, device, req, name, caption, batch, voice);
    if (key) posted.keep(key, reply, now());
    return answer(res, reply);
  }

  // Posted under its own name, one message each, then dropped. A voice note goes as Opus/ogg, even an ogg: a
  // phone's may start at a page WhatsApp refuses.
  async function throughDoor(chat, req, name, caption, voice = false, document = false, batch = null) {
    // A Send's files go one message each; the being's turn waits for all of them.
    const part = batch && !voice ? await doorBatch?.(chat.chatId, batch)?.catch((e) => { log(`${chat.chatId}: batch ${batch.id} not announced — ${e?.message ?? e}`); return null; }) : null;
    let posted = false;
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
      const r = await viaDoor(chat, { text: caption, file: { path, name, size, mime, document } });
      posted = true;
      return r;
    } finally {
      part?.done(posted);
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  // A Send of several files is one line to the being, in index order, once all are saved or batchIdleMs passes idle.
  const batches = new Map();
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
        await drop();   // gone before anyone hears of the file
        if (!b) deliver(withMediaLines(caption, [saved]), lineOf(chat, who, caption, m));
      } finally {
        await drop();
        if (!saved) { m.file.failed = true; panels.changed(chat, m); }
        b?.settle(batch.index, { m, who, caption, saved });
      }
    });
    return { message: view(m, chat) };
  }

  // No 👂 echo: the panel shows the transcription.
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

  // A file `who` may see, or the offered APK; null otherwise.
  async function fileById(id, who) {
    for (const chat of chats.values()) {
      const file = sees(who, chat) ? chat.log.find((m) => m.file?.id === id)?.file : null;
      if (!file) continue;
      const f = file.path != null ? await inChat(chat, file.path) : { why: 'not saved' };
      if (f.why) { log(`file ${id}: ${f.why}`); return null; }
      return { ...f, name: file.name, mime: file.mime, kept: /^(audio|video|image)\//.test(file.mime ?? '') };
    }
    const past = olderFiles.get(id);
    if (past && sees(who, past.chat)) {
      const f = await inChat(past.chat, past.file.path);
      return f.why ? null : { ...f, name: past.file.name, mime: past.file.mime, kept: /^(audio|video|image)\//.test(past.file.mime ?? '') };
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

  async function sendFile(id, req, res, view, who) {
    const f = FILE_ID_RE.test(id) ? await fileById(id, who) : null;
    if (!f) return json(res, 404, { error: 'no such file' });
    return serveFile(f, req, res, view, `file ${id}`);
  }

  // A PDF goes inline without the sandbox CSP, which would stop the browser's viewer.
  async function serveFile(f, req, res, view, what) {
    const html = view && (/\.html?$/i.test(f.name) || /^text\/html\b/i.test(f.mime));
    const type = html ? (/<meta[^>]+charset/i.test((await head(f.abs, 1024)).toString('latin1')) ? 'text/html' : 'text/html; charset=utf-8') : f.mime;
    const pdf = view && f.mime === 'application/pdf';
    const headers = { 'Content-Type': type, 'Content-Disposition': disposition(f.name, html || pdf ? 'inline' : 'attachment'), 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': html ? VIEW_CSP : pdf ? "default-src 'none'" : FILE_CSP };
    try { if (!await sendAppFile(req, res, f, headers)) return json(res, 404, { error: 'no such file' }); }
    catch (e) { log(`${what}: ${e?.message ?? e}`); res.destroy(); }
  }

  // { id, dir, title } or null; a scoped being's own chat shows its room.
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
  // dayOf: an address is one entry per day.
  function linksIn(chat, before, from = -Infinity, dayOf = () => 0) {
    const found = new Map();
    for (const m of chat.log) {
      if (m.kind === 'work' || m.working || m.ts >= before || m.ts < from || typeof m.text !== 'string') continue;
      for (const raw of m.text.match(LINK_RE) ?? []) {
        const u = raw.replace(/[.,;:!?)\]}]+$/, ''), key = `${dayOf(m.ts)} ${u}`;
        if (!/^https?:\/\/[^/.]+\./i.test(u) || (found.get(key)?.ts ?? -1) >= m.ts) continue;
        found.set(key, { url: u, ts: m.ts, msg_id: m.id, from: m.from === 'being' ? handleOf(m.being ?? chat.being) : m.from });
      }
    }
    return found;
  }
  function linksCall(chat, url, res) {
    const { before, limit } = pageOf(url);
    return json(res, 200, [...linksIn(chat, before).values()].sort((a, b) => b.ts - a.ts).slice(0, limit));
  }
  // Kept per folder while its index files stay as they were; their names while the folder does.
  const indexed = new Map();
  async function mediaEntries(dir) {
    const media = join(dir, 'media');
    const at = await stat(media).catch(() => null);
    if (!at) return [];
    const was = indexed.get(dir);
    const names = was?.mtimeMs === at.mtimeMs ? was.names : (await readdir(media).catch(() => [])).filter((x) => /^index(\.[^.]+)?\.md$/.test(x));
    const stats = await Promise.all(names.map((n) => stat(join(media, n)).catch(() => null)));
    const key = stats.map((st, i) => `${names[i]} ${st?.mtimeMs} ${st?.size}`).join('\n');
    if (was?.key === key) { was.mtimeMs = at.mtimeMs; was.names = names; return was.entries; }
    const entries = new Map();
    for (const n of names) {
      for (const e of parseMediaIndex(await readFile(join(media, n), 'utf8').catch(() => ''))) if (!entries.has(e.name)) entries.set(e.name, e);
    }
    const out = oneCopy([...entries.values()]);
    indexed.set(dir, { mtimeMs: at.mtimeMs, names, key, entries: out });
    return out;
  }
  // The same bytes filed twice (another account heard them): the operator's copy is kept.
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
  // What the timeline holds in [from, to), for a day and for a month: take(ts, make, there) per thing; there() false:
  // not listed. dayOf(ts): a folder counts on a thing's day only if touched on that day or later.
  async function gather(who, from, to, dayOf, take) {
    const msgOf = (m, wid, ts, sender, words) => {
      const said = mirror.worded(sender, words);
      const text = String(m ? m.text : said.text);
      const by = m ? (m.name ?? m.being ?? m.from) : said.who, mine = m ? m.from === 'operator' : said.mine;
      const id = m?.wid ?? wid;
      // An index caption is flattened and cut (media-save.mjs): matched by its start.
      const cut = text.length > HIT_TEXT_MAX || (!m && String(words ?? '').length >= INDEX_CAPTION_MAX);
      return { ...(id != null ? { wid: String(id) } : {}), ts: m?.ts ?? ts, who: by, ...(mine ? { mine } : {}), text: text.slice(0, HIT_TEXT_MAX), ...(cut ? { trunc: true } : {}) };
    };
    const folders = new Map();   // dir → the first that has it, and when any last did
    // at: the chat's platform id, which display ids are keyed by. dir: the folder, when the list of conversations says it.
    const folder = async (id, title, last, chat = null, at = null, dir = null) => {
      if (last < from) return;
      const conv = dir ? { id, dir } : await folderFor(id, who);
      if (!conv) return;
      const had = folders.get(conv.dir);
      if (had) had.last = Math.max(had.last, last);
      else folders.set(conv.dir, { conv, title, last, chat, at });
    };
    for (const c of chats.values()) {
      if (!sees(who, c)) continue;
      const door = await doorNow(c);
      if (c.door && !door) continue;
      const title = cardFor(c, door, who).title;
      for (const l of linksIn(c, to, from, dayOf).values()) {
        await take(l.ts, () => ({ ts: l.ts, kind: 'link', chat: { id: c.chatId, title }, msg: msgOf(c.log.find((x) => x.id === l.msg_id), null, l.ts, String(l.from), ''), title: l.url, url: l.url }));
      }
      await folder(c.chatId, title, c.log.at(-1)?.ts ?? 0, c, c.to);
    }
    for (const c of await conversations(null)) await folder(c.conversation, c.title, c.last_ts ?? 0, null, c.conversation.slice(c.conversation.indexOf('/') + 1), c.dir);
    const all = [...folders.values()], listed = [];
    for (let i = 0; i < all.length; i += FOLDERS_AT_ONCE) listed.push(...await Promise.all(all.slice(i, i + FOLDERS_AT_ONCE).map((f) => mediaEntries(f.conv.dir))));
    for (const [i, { conv, title, last, chat, at }] of all.entries()) {
      for (const e of listed[i]) {
        if (e.ts < from || e.ts >= to || dayOf(e.ts) > dayOf(last)) continue;
        await take(e.ts, () => {
          const url = mediaUrl(folderFileId(conv.id, `media/${e.name}`));
          const wid = e.msgId == null ? null : msgIds ? msgIds.displayOf(at, e.msgId) : e.msgId;
          const m = chat?.log.find((x) => x.kind !== 'work' && ((x.file?.path != null && basename(x.file.path) === e.name) || (wid != null && x.wid === wid)));
          return { ts: e.ts, kind: e.kind === 'audio' ? 'voice' : 'media', chat: { id: conv.id, title }, msg: { ...msgOf(m, wid, e.ts, e.from, e.caption), file: e.name }, name: e.name, type: e.kind, url, ...(/^image\//.test(mimeOf(e.name)) ? { thumb_url: url } : {}), ...labelsOf(e, chat) };
        }, async () => (await inFolder(conv.dir, `media/${e.name}`)).st?.isFile());
      }
    }
    if (notes) {
      for (const n of (await notes.list(0)).notes) {
        if (!n.deleted && !n.id.startsWith('diary-') && n.updated >= from && n.updated < to) await take(n.updated, () => ({ ts: n.updated, kind: 'note', title: n.title || n.id, note: n.id }));
      }
    }
  }
  // Day i of the month is [bounds[i], bounds[i + 1]), by the zone's own rules; null: no such month or zone.
  function monthBounds(month, zone) {
    const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
    if (!m || !zone) return null;
    let format;
    try { format = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }); } catch { return null; }
    const days = new Date(Date.UTC(+m[1], +m[2], 0)).getUTCDate();
    return Array.from({ length: days + 1 }, (_, i) => {
      const at = Date.UTC(+m[1], +m[2] - 1, i + 1), date = new Date(at).toISOString().slice(0, 10);
      let lo = (at - 2 * 86_400_000) / 60_000, hi = (at + 2 * 86_400_000) / 60_000;   // the first minute of that date
      while (hi - lo > 1) { const mid = Math.floor((lo + hi) / 2); if (format.format(mid * 60_000) < date) lo = mid; else hi = mid; }
      return hi * 60_000;
    });
  }
  async function monthCall(res, who, month, zone) {
    const bounds = monthBounds(month, zone);
    if (!bounds) return json(res, 400, { error: 'a month YYYY-MM, zone: an IANA time zone' });
    const dayOf = (ts) => bounds.findLastIndex((b) => b <= ts);
    const found = new Set();
    await gather(who, bounds[0], bounds.at(-1), dayOf, async (ts, make, there) => {
      const day = dayOf(ts);
      if (!found.has(day) && (!there || await there())) found.add(day);
    });
    return json(res, 200, { month, days: [...found].sort((a, b) => a - b).map((i) => `${month}-${String(i + 1).padStart(2, '0')}`) });
  }
  async function diaryCall(req, res, who, day, url) {
    if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' });
    if (/^\d{4}-\d\d$/.test(day)) return monthCall(res, who, day, url.searchParams.get('zone'));
    const dm = /^(\d{4})-(\d\d)-(\d\d)$/.exec(day ?? '');
    const tz = url.searchParams.has('tz') ? Number(url.searchParams.get('tz')) : 0;
    if (!dm || !Number.isInteger(tz) || Math.abs(tz) > 14 * 60) return json(res, 400, { error: 'a day YYYY-MM-DD, tz: minutes east of UTC' });
    const from = Date.UTC(+dm[1], +dm[2] - 1, +dm[3]) - tz * 60_000, to = from + 86_400_000;
    if (new Date(from + tz * 60_000).toISOString().slice(0, 10) !== day) return json(res, 400, { error: 'not a date' });
    const out = [];
    await gather(who, from, to, () => 0, async (ts, make, there) => { if (!there || await there()) out.push(make()); });
    return json(res, 200, out.sort((a, b) => b.ts - a.ts));
  }
  async function folderAt(id, path, who) {
    const conv = id ? await folderFor(id, who) : null;
    if (!conv) return { error: 'no such conversation' };
    const f = await inFolder(conv.dir, path);
    if (f.why) { log(`folder ${id}: ${f.why}`); return { error: 'no such file or folder in this conversation' }; }
    return { conv, f };
  }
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
  const folderFiles = new Map();   // the last FOLDER_IDS_MAX listed
  function folderFileId(conversation, path) {
    const id = createHash('sha256').update(`${conversation}\n${path}`).digest('base64url').slice(0, 22);
    folderFiles.delete(id);
    folderFiles.set(id, { conversation, path });
    if (folderFiles.size > FOLDER_IDS_MAX) folderFiles.delete(folderFiles.keys().next().value);
    return id;
  }

  // serve() lets only an operator device in (as for config, node, notes, plugins and phone).
  async function folderCall(req, res, url, who, what, more) {
    if (what === 'resolve' && !more) return resolveCall(req, res, who);
    if (more || (what && what !== 'file')) return json(res, 404, { error: 'not found' });
    if (!reads(req)) return json(res, 405, { error: 'method not allowed' });
    const at = await folderAt(url.searchParams.get('conversation'), url.searchParams.get('path'), who);
    if (at.error) return json(res, 404, { error: at.error });
    const { conv, f } = at;
    if (what === 'file') return f.st.isFile() ? serveFile(folderFileOf(f), req, res, url.searchParams.get('view') === '1', `folder ${conv.id}`) : json(res, 400, { error: 'not a file' });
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

  async function fileOf(chat, path, opts = {}) {
    if (opts[SPINE_VOICE]) return keepVoice(chat, path, opts);
    const f = await inChat(chat, path);
    if (f.why) { log(`media for ${chat.chatId}: ${f.why}`); return { why: `${basename(String(path))}: not a file of this conversation's folder` }; }
    return { file: { id: newFileId(), name: basename(f.abs), size: f.size, mime: mimeOf(f.abs), path: f.rel } };
  }

  // A reaction change is the message again, as an edit.
  const messageOf = (chatId, msgId) => { const chat = chatOf(chatId); const m = chat && (chat.log.find((x) => x.id === String(msgId)) ?? older.get(`${chat.key} ${msgId}`)); return m ? { chat, m } : null; };
  function setReaction(chatId, msgId, emoji, on, sender = null) {
    const at = messageOf(chatId, msgId), key = String(emoji ?? '');
    if (!at || !key) return false;
    const { chat, m } = at;
    const by = sender ?? chat.being;
    const was = m.reactions?.find((r) => r.by === by)?.emoji;
    if (on ? was === key : was !== key) return true;
    m.reactions = [...(m.reactions ?? []).filter((r) => r.by !== by), ...(on ? [{ emoji: key, by }] : [])];
    if (chat.log.includes(m)) panels.changed(chat, m);
    return true;
  }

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

  // Backlog past the cursor, then live; no cursor: live only.
  function allEvents(device, req, res, url) {
    const who = whoOf(device), mine = [...chats.values()].filter((chat) => sees(who, chat));
    let top = 0;
    for (const chat of mine) for (const m of chat.log) if (m.settled > top) top = m.settled;
    const resume = req.headers['last-event-id'] != null || url.searchParams.has('since');
    const op = operatorOnly(device);
    const after = resume ? sinceOf(req, url) : top, opened = now();
    const s = { res, who, last: after, sent: 0, nodeWork: op && url.searchParams.get('node_work') === '1', notes: op && url.searchParams.get('notes') === '1', plugins: op && pluginsApi.names().length > 0 && url.searchParams.get('plugins') === '1', pluginsSeen: false, phone: op && !!phone && url.searchParams.get('phone') === '1', health: op && !!health && url.searchParams.get('health') === '1', chats: op && url.searchParams.get('chats') === '1', seen: op && url.searchParams.get('seen') === '1' };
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
      if (s.plugins) pluginsLook();
      if (s.chats) chatsLook();
      // Current state, so a late or reopened stream is not behind.
      if (s.health) for (const h of healthWatch.snapshot(health())) { s.sent++; panels.put(s.res, `data: ${JSON.stringify({ health: h })}\n\n`); }
      if (s.phone) s.unphone = phone.connect(device, (r) => inFeed(() => { if (feeds.has(s)) { s.sent++; panels.put(s.res, `data: ${JSON.stringify({ phone_request: r })}\n\n`); } }));
    });
  }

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
  // /app/config/file: config.yaml and conversations.yaml as text (app-config.mjs).
  async function configFileCall(req, res, device, url, restore) {
    const { method } = req;
    if (!(restore ? ['POST'] : ['GET', 'PUT']).includes(method)) { req.resume(); return json(res, 405, { error: 'method not allowed' }); }
    const body = method === 'GET' ? null : await bodyOf(req, res, CONFIG_TEXT_BYTES, {});
    if (method !== 'GET' && !body) return;
    try {
      return json(res, 200, restore ? await config.restore(body, device) : method === 'PUT' ? await config.save(body, device)
        : await config.file(url.searchParams.get('name'), url.searchParams.get('version')));
    } catch (e) {
      if (!e?.refused) log(`config: ${e?.code ?? e?.name ?? 'failed'}`);
      return json(res, e?.refused ? e.status : 500, e?.refused ? { error: e.message, ...(e.line ? { line: e.line } : {}), ...e.more } : { error: 'the file was not read or written' });
    }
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

  // A note's file is kept beside it, so it syncs with it.
  async function noteFile(req, res, device, id, name) {
    const dir = join(notesDir, filesDirOf(id));
    if (reads(req) && name) {
      const clean = basename(name);
      const st = clean === name ? await stat(join(dir, clean)).catch(() => null) : null;
      if (!st?.isFile()) return json(res, 404, { error: 'no such file' });
      return serveFile({ abs: join(dir, clean), size: st.size, name: clean, mime: mimeOf(clean) }, req, res, false, `note file ${id}/${clean}`);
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

  // The URL carries the version, so the phone may keep it.
  async function avatarCall(res, url) {
    const pic = await pics.read(url.searchParams.get('conversation') ?? '', url.searchParams.get('person'));
    if (!pic) return json(res, 404, { error: 'no picture' });
    res.writeHead(200, { 'Content-Type': pic.type, 'Content-Length': pic.bytes.length, 'Cache-Control': url.searchParams.get('v') === pic.version ? 'private, max-age=31536000, immutable' : 'no-store',
      'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': FILE_CSP });
    res.end(pic.bytes);
  }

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
      await replaceFile(`${pinsFile}.tmp`, pinsFile);
    });
    try { await pinsWrite; } catch (e) { pinsWrite = Promise.resolve(); log(`pins: not saved — ${e?.message ?? e}`); return json(res, 500, { error: 'pins not saved' }); }
    log(`pins: ${kept.length} by ${device}`);
    return json(res, 200, { pins: kept });
  }

  const seenFile = stateDir ? join(stateDir, 'app-seen.json') : null;
  let seenWrite = Promise.resolve();
  const seenBy = new Map();   // key → the device that last moved it, and from where: what an undo takes back
  const readSeen = () => readFile(seenFile, 'utf8').then((t) => new Map(Object.entries(JSON.parse(t).seen)), () => new Map());
  async function seenCall(req, res, device) {
    if (req.method === 'GET') return json(res, 200, { seen: Object.fromEntries(await readSeen()) });
    if (req.method !== 'POST') { req.resume(); return json(res, 405, { error: 'method not allowed' }); }
    const b = await bodyOf(req, res, SEEN_BYTES, { max_bytes: SEEN_BYTES });
    if (!b) return;
    const { seen: marks = {}, undo = {} } = b;
    if (!isMarks(marks) || !isMarks(undo)) return json(res, 400, { error: 'seen, undo: {key: [ts, n]}' });
    const merged = seenWrite.then(() => mergeSeen(marks, undo, device));
    seenWrite = merged.catch(() => {});
    let r;
    try { r = await merged; } catch (e) { log(`seen: not saved — ${e?.message ?? e}`); return json(res, 500, { error: 'seen not saved' }); }
    if (r.moved.size) {
      log(`seen: ${r.moved.size} by ${device}`);
      saySeen(r.moved, r.read);
    }
    return json(res, 200, { seen: Object.fromEntries(r.seen) });
  }
  async function mergeSeen(marks, undo, device) {
    const seen = await readSeen(), moved = new Map(), read = new Set(), added = [];
    for (const [key, mark] of Object.entries(undo)) {
      const by = seenBy.get(key);
      if (by?.device !== device || String(seen.get(key)) !== String(mark)) continue;
      seen.set(key, by.was);
      moved.set(key, by.was);
      seenBy.delete(key);
    }
    for (const [key, [ts, n]] of Object.entries(marks)) {
      const was = seen.get(key);
      if (was && (ts < was[0] || (ts === was[0] && n <= was[1]))) {
        if (ts === was[0] && n === was[1] && seenBy.get(key)?.device !== device) seenBy.delete(key);   // read elsewhere too: no undo
        continue;
      }
      if (!was) added.push(key);
      seen.set(key, [ts, n]);
      moved.set(key, [ts, n]);
      read.add(key);
      seenBy.set(key, { device, was: was ?? [0, 0] });
    }
    if (seen.size > MAX_SEEN) await pruneSeen(seen, added);
    if (moved.size) {
      await mkdir(stateDir, { recursive: true });
      await writeFile(`${seenFile}.tmp`, JSON.stringify({ seen: Object.fromEntries(seen) }), 'utf8');
      await replaceFile(`${seenFile}.tmp`, seenFile);
    }
    return { seen, moved, read };
  }
  // Only a chat that is gone loses its mark (dropping any other would make it unread); still full, new ones are not kept.
  // Another node's ("<node> <key>") cannot be told apart from a gone one: kept.
  async function pruneSeen(seen, added) {
    const here = new Set([...(await conversations(null)).map((c) => c.conversation), ...(await openDoors()).keys(), ...[...chats.values()].map((c) => c.chatId)]);
    for (const key of seen.keys()) if (!key.includes(' ') && !here.has(key)) seen.delete(key);
    for (const key of added.reverse()) if (seen.size > MAX_SEEN) seen.delete(key);
  }
  // chats: this node's chat ids read further (an undo's are not among them), for an app to clear what it shows of them.
  function saySeen(moved, read) {
    inFeed(async () => {
      const to = [...feeds].filter((s) => s.seen);
      if (!to.length) return;
      const ids = [];
      for (const c of chats.values()) if (read.has(c.door ? (await doorNow(c))?.conversation : c.chatId)) ids.push(c.chatId);
      const data = `data: ${JSON.stringify({ seen_changed: { marks: Object.fromEntries(moved), chats: ids } })}\n\n`;
      for (const s of to) { s.sent++; panels.put(s.res, data); }
    });
  }

  async function pluginsCall(req, res, device, name, action, more) {
    if (name == null) return req.method === 'GET' ? json(res, 200, await pluginsApi.list()) : json(res, 405, { error: 'method not allowed' });
    if (action !== 'open' || more.length) return json(res, 404, { error: 'not found' });
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
    const path = PLUGIN_NAME_RE.test(name) ? pluginsApi.open(name, device) : null;
    return path ? json(res, 200, { url: path }) : json(res, 404, { error: 'no such plugin' });
  }

  // A notification's text reaches the transcript only, never the log.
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
      if (!reads(req) || id != null) return json(res, 405, { error: 'method not allowed' });
      const channel = url.searchParams.get('channel') ?? 'candidate';
      if (!CHANNELS.includes(channel)) return json(res, 400, { error: `channel: ${CHANNELS.join(' or ')}` });
      const f = await offered(channel);
      return f ? serveFile(f, req, res, false, `download ${channel}`) : json(res, 404, { error: 'no update offered' });
    }
    const bearer = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ''))?.[1];
    const cookie = bearer == null ? COOKIE_RE.exec(String(req.headers.cookie ?? ''))?.[1] : null;
    const device = bearer != null ? devices.auth(bearer) : devices.session(cookie);
    if (!device) return json(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
    if (!['operator', 'guest'].includes(devices.roleOf(device))) return json(res, 403, { error: 'a connector token works on /mcp only' });
    if (cookie && !reads(req) && req.headers['x-egpt-app'] !== '1') return json(res, 403, { error: 'a write with the cookie needs the header X-Egpt-App: 1' });
    if (uiVersion) res.setHeader('X-Egpt-Ui', uiVersion);
    const who = whoOf(device);
    if (what === 'ui') return ui(req, res, device, bearer != null, id, action != null);
    if (what === 'node') return operatorOnly(device) ? nodeCall(req, res, device, [id, action, ...more]) : json(res, 403, { error: 'operator devices only' });
    if (what === 'config' && id === 'file' && (action == null || action === 'restore') && !more.length && config) return operatorOnly(device) ? configFileCall(req, res, device, url, action != null) : json(res, 403, { error: 'operator devices only' });
    if (what === 'config' && (id == null || id === 'entries') && action == null && config) return operatorOnly(device) ? configCall(req, res, device, id != null) : json(res, 403, { error: 'operator devices only' });
    if (what === 'pending') return operatorOnly(device) ? pendingCall(req, res, id, action, more) : json(res, 403, { error: 'operator devices only' });
    if (what === 'notes') return operatorOnly(device) ? notesCall(req, res, device, url, id, action, more) : json(res, 403, { error: 'operator devices only' });
    if (what === 'diary' && id && action == null) return operatorOnly(device) ? diaryCall(req, res, who, id, url) : json(res, 403, { error: 'operator devices only' });
    if (what === 'transcribe') return operatorOnly(device) ? transcribeCall(req, res, device) : json(res, 403, { error: 'operator devices only' });
    if (what === 'pins') return operatorOnly(device) ? (pinsFile ? pinsCall(req, res, device) : json(res, 404, { error: 'no state dir' })) : json(res, 403, { error: 'operator devices only' });
    if (what === 'seen' && id == null) return operatorOnly(device) ? (seenFile ? seenCall(req, res, device) : json(res, 404, { error: 'no state dir' })) : json(res, 403, { error: 'operator devices only' });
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
    if (what === 'devices' && id == null) {
      if (!operatorOnly(device)) return json(res, 403, { error: 'operator devices only' });
      if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' });
      return json(res, 200, devices.list().filter((d) => ['operator', 'guest'].includes(d.role)).map(({ device: name, role, person, created, last_seen }) => ({ device: name, role, ...(person ? { person } : {}), created, last_seen, ...(name === device ? { this: true } : {}) })));
    }
    if (what === 'status' && id == null) return route === 'GET status' ? json(res, 200, await statusOf(who)) : json(res, 405, { error: 'method not allowed' });
    if (what === 'contacts' && id == null) return route === 'GET contacts' ? json(res, 200, await contactsOf(who)) : json(res, 405, { error: 'method not allowed' });
    if (what === 'update' && id == null) return route === 'GET update' ? update(res, url.searchParams.get('channel') ?? 'stable') : json(res, 405, { error: 'method not allowed' });
    if (what === 'events' && id == null) return route === 'GET events' ? allEvents(device, req, res, url) : json(res, 405, { error: 'method not allowed' });
    if (what === 'work' && id == null) return route === 'GET work' ? listWork(res, sinceOf(req, url), who) : json(res, 405, { error: 'method not allowed' });
    if (what === 'files' && id && action == null) return reads(req) ? sendFile(id, req, res, url.searchParams.get('view') === '1', who) : json(res, 405, { error: 'method not allowed' });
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
        pics?.refresh(all.map((c) => c.conversation));
        return json(res, 200, await Promise.all(all.map(async ({ transcript, dir, ...c }) => ({ ...c, ...picOf(c.conversation), chat: open.get(c.conversation)?.chat.chatId ?? null, ...(await inOf(transcript).then((ts) => ({ ...withIn(ts), ...lastOf(transcript) }))) }))));
      }
      const b = beingOf(String(url.searchParams.get('being') ?? '').trim());
      return b ? json(res, 200, (await conversations(b.key)).map(({ transcript, dir, ...c }) => ({ ...c, ...picOf(c.conversation) }))) : json(res, 404, { error: 'no such being on this node' });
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
      if (door) await pics?.people(door.conversation);
      return json(res, 200, panels.since(chat, sinceOf(req, url)));
    }
    if (call === 'GET history') return who.role === 'operator' ? historyCall(chat, door, url, res) : json(res, 403, { error: 'operator devices only' });
    if (call === 'GET media') return mediaCall(chat, who, url, res);
    if (call === 'GET links') return linksCall(chat, url, res);
    if (call === 'GET events') return events(chat, device, req, res, url);
    if (call === 'POST files') return upload(chat, door, who, device, req, res);
    const known = ['messages', 'history', 'events', 'files', 'media', 'links'].includes(action);
    return json(res, known ? 405 : 404, { error: known ? 'method not allowed' : 'not found' });
  }

  const uiVersion = await uiVersionOf(uiDir);
  let stopped = false;
  const { server, ready: startupReady, alive } = startServer({ bind, port, serve, log, listening: () => `listening on http://${bind}:${port}/app/ — ${chats.size} chat(s)` });
  server.on('upgrade', (req, socket, head) => {   // only the browser screen's WebSocket
    const url = new URL(req.url, 'http://app');
    if (screenPage && url.pathname.startsWith('/screen/') && screenPage.enabled?.() !== false) return screenPage.upgrade(req, socket, head, url.pathname.slice('/screen/'.length).split('/'));
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  });
  await startupReady;
  const keepalive = () => {
    panels.ping(chats.values());
    // Checked only while a ?health=1 stream is open.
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

  // A text that came after the note's outcome. A door reads it from its transcript.
  function lateText(chatId, msgId, text) {
    const chat = chatOf(chatId), m = chat && !chat.door ? chat.log.find((x) => x.id === msgId && x.file) : null;
    if (!m) return;
    Object.assign(m, { text, transcript: true });
    panels.changed(chat, m);
  }

  return {
    startupReady,
    lateText,
    visibleOnly: true,   // beeper-port.mjs: no invisible frame for the app
    notes: notes ? { list: notes.list, edit: notes.edit, onChange: (fn) => { notesHeard.add(fn); return () => notesHeard.delete(fn); } } : null,
    ping: keepalive,     // seam: a test's in-order barrier on its open streams
    bare: true,          // the app shows the being itself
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
