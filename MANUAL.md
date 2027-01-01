# eGPT — operator manual

The v2 operator reference: how to drive a running node and what every config key
does. For what eGPT *is*, read [`GENOME.md`](GENOME.md); for setup, the
[`README.md`](README.md); for the test tiers, [`TESTING.md`](TESTING.md).

eGPT runs as a background service (the daemon supervises the spine) against a
profile directory `EGPT_HOME` (default `~/.egpt`; the rewrite node runs with
`EGPT_HOME=~/.egpt`). It reaches every network through **Beeper Desktop's local
API**. You operate it from your **Self-DM** on any surface.

---

## 1. Commands (from the Self-DM)

A slash command typed in an authorized chat is intercepted by the node itself,
not answered by the persona. Authorization = one of the surface's own admin
chats (`networks.<surface>.admin_chat_ids`, e.g. the Self-DM), an owner (the
node's `conversation_defaults.allowed_users` plus
`networks.<surface>.allowed_users` where that surface sets one), or the account owner.

`allowed_users` lists join by inheritance, never replace (2026-11-07). The Operator
is defined once, at the root of config.yaml (`conversation_defaults.allowed_users`),
and is always allowed. Every list below the root, whether
`networks.<surface>`, `agents.<name>.conversation_defaults` or a chat's entry, only
adds people, so who may wake a being is the union of all of them. `'*'` in any one
is anyone; `[]` adds nobody and shuts nobody out. A person on none is ignored. The
account-owner and console flags count only for a person's line; a being's own line is
admitted only by `'*'`, otherwise the chat is asked. A being's own line that names a
being whose lists do not admit it (on Telegram every being posts through one bot, on
Beeper through your own account, so lark's `@finch …` carries a person's id) asks the
chat once: `❓ lark → finch: pass it on? reply yes / no · ⏳ 10 min`. Only someone who
may wake finch (an owner, or on one of its lists) may answer; yes hands the line to
finch alone, no drops it. The question closes after `ingest.ttl_ms` (default 10
minutes): the time left is edited into it each minute, then it reads
`⌛ lark → finch: expired, not passed on` and a later yes is ordinary chat. The
ingest box's questions and answers below, the same
`state/ingest-asks.json`.

`allowed_users_inheritance` (default `true`; operator 2026-11-09) lets a level be narrower
than the ones above. Levels, top to bottom: the node's lists, `agents.<name>.conversation_defaults`,
the chat's entry in `conversations.yaml` (per being), a new chat's seed. Set `false` beside a
level's `allowed_users` and that list is FINAL: the lists above it are not joined in, so a chat
can be closed to `[ids]` under an agent whose default is `['*']`. The Operator still always
passes. Lower levels that are not final still join onto it. A being's own line stays
admitted by a `'*'` in the final list alone. `/agents` shows `(final)` beside such a list.

A command names the being that runs it (since 2026-10-19): `/<handle> <command>`,
e.g. `/e restart`, `/don agents`, `/e split viaje`. The node that hosts that being
runs it; every other node records the line and does nothing. A bare `/restart`
in a chat is ordinary text. `/<handle> <anything else>` (`/e hola`) is ordinary
text too, and addresses nobody. The editor shell (the node's own console) and the ingest box
still take the bare command. An `/<handle> agents` verb with no target acts on
that being (`/e agents compact`). A chat whose conversations.yaml entry sets
`agents.<being>.handles: [ekg]` addresses that being there by those names only,
commands included (`[]` = by none).

Anyone else in a chat runs only the commands `public_commands` names (`/msg` is one of them: it is the operator's unless listed): the root
key in config.yaml (default `[split, send, end, side, secret]`; `secret` opens that group's own secrets page), or the chat's own
conversations.yaml entry, which replaces it (`[]` = none). A listed `agents`
opens only the bare list; its verbs stay authorized-only.

A Telegram bot may answer only where an owner is: `limbs.telegram.<connection>.require_owner_present: true` (default off,
read live). A private chat counts when its other person is an owner (`networks.telegram.allowed_users`); a group or topic
when an owner is a member of the group (the Bot API's getChatMember; a line an owner wrote there is proof by itself; a
join or leave settles it; a failed check keeps the last answer, and with none the group is absent). Where none is present
the line is only recorded: no being wakes, no command runs (`/split` too), nothing is posted, reacted or transcribed.

A chat's `conversations.yaml` entry may set `reply_default: <being>`: the being that takes a
quote-reply (or reaction) to this node's bot when the quoted post carries no being's stamp (a
system line, a post made outside the spine, an old message). A stamped post still goes to its
being; a reply to a human or another node's post never takes it. Only if that being is in the
chat. Unset = such a reply addresses nobody.

`/join` is retired (2026-10-25): `/<handle> join` answers with `/<handle> split`,
which makes a fork (same agents and files, its own thread; the main chat can read
its transcript). The fork lives in the chat's own folder, logs to its own
`transcript-<title>.md` there, and keeps each being's chat settings
(`allowed_users`, `mode`, `access_level`, …); `/agents reset` is refused in a
fork (use `rethread`). Side rooms `/join` made before keep working with `/send` and
`/end`; a `join:` block in config.yaml is ignored.

On Telegram, `/split` makes a **topic** in the group instead of a new group (a
bot cannot make groups), and the answer is the topic's link. The group needs
Topics turned on and the bot as an admin with "Manage topics"; without them the
command says so. A topic is its own chat, `tg:<chat>/<thread>`; General is the
chat itself. `/send` in a topic copies to General; `/end` closes the topic.
Turning Topics on makes a basic group a supergroup with a new id; the
conversation (folder, threads, settings, a `closed_chats` rule) follows it.

`/<handle> msg <chat> <text>` (the operator's, a being's own line, or a person where `public_commands` lists `msg`; never from a chatbox) posts `<text>` into another chat of
this node as that being, exactly as written: no persona stamp, no signature (so a
bot that answers only lines starting with its name, like "sol", sees the name first).
It still goes out through the bridge and is logged in that chat's transcript as the
being's line. It answers `sent to <chat>`. `<chat>` is the
first word, or a "quoted name"; it must be a chat's exact name, slug, `Group/topic` or id, ignoring
case and accents, with or without the surface qualifier. Exactly one such chat: it sends. Several (the same name on two
surfaces), or none but similar names (at most 9, the first ones when there are more): nothing is sent, and the chat gets
a numbered question, `¿which chat? reply with the number, or no`, one line per chat with its surface and, when it differs
from the name, its folder slug in brackets. A node owner answers with the number, as a reply to the question or a
reaction on it (`2`, `2️⃣`); that sends the text. For a being's own `/msg` the question shows the whole text, so the number is
also the approval; `no` drops it and running out of time (`ingest.ttl_ms`) expires it. Nothing matching at all: `no chat matches`.
A being's `send`, and a `/msg` from a signed-in connector (nobody can tap an answer there), is refused with the same
numbered list, each line ending in the exact target to repeat the command with (`surface:slug`, or the id where the slug is
not the chat's alone). Only chats that sender may reach are listed. A heartbeat's `to:` and `/agents=<slug>` still match loosely. The text is the rest of the message, line breaks kept. The
operator's own typed line may reach any chat or topic of the node; anyone else's, and
a being's own line (it arrives on the node's account, so it cannot be told from the
operator's), only a chat where the being already answers. Chatbox visitors, a
being's own chat and the chat itself never are. `msg: false` in config.yaml turns it off.

Which chat, when a name exists on more than one surface: a plain name is asked about (above). To reach one of them
directly, qualify the target with its surface: `/<handle> msg tg:"Team Room" <text>` (`<surface>:<name>` or `<surface>:"<name with
spaces>"`; `wa`/`whatsapp`, `tg`/`telegram`, `app`, `signal`, `beeper`, or any surface this node holds chats for). It
searches only that surface, with the same name rules. A verbatim chat id works the same way, on any surface:
`tg:-1000000000101`, a Telegram topic `tg:-1000000000101/3`, `app:...`; an id the node has not seen is refused.
Where the plain name is also an exact chat elsewhere, the question the operator is asked, and the line's
confirmation, name the surface (`-> Team Room (whatsapp)`), so a wrong surface shows before the yes. (A being's
seeded actions card still shows only the plain form; the qualifier is documented here and in /help until a card
migration carries it.)

The send API, for a being that runs unboxed (`access_level` regular or all; never sandbox, reader, a boxed or remote
being): `node "$EGPT_ASK_SPINE" send <chat> [--file <path relative to your folder>] [-- <text>]`. `<chat>` is /msg's
target, qualifier and ids included. It posts into a chat the being already answers in, WITHOUT the operator's yes (`/msg`
from a being keeps asking), through the same delivery as an approved `/msg`: the text goes out as written, and it is
written to the target's transcript as the being's line. The daemon log gets one `[send]` line each (being, from-chat,
to-chat, length; never the text); a refusal is logged and printed with its reason. `msg: false` turns it off too.
While the being's turn answers a line of a signed-in mcp connector (the operator's own voice; also for a being pinned by
`scope:`, whose link belongs to its own conversation) both `send` and `/msg` reach any chat of the node, whether or not
the being answers there; any other turn, or none known (a heartbeat, a background task), keeps "answers in"; a turn answering an
open connector sends nothing.
Prefer `send`/`/msg` over calling a platform API (the Telegram Bot API, say) directly: a direct call is invisible to
the transcript, and a Telegram bot never receives its own messages, so this path is the only structural record of a bot's
sends.

```text
/<handle> status                               compact node health (fenced yaml):
                                               git sha + subject, pid, uptime,
                                               last alive-beat age, heartbeat
                                               count, conversation count, this
                                               chat's E mode
/<handle> agents[=<slug>] <handle>|all         live status of a resident being
                                               (fenced yaml, resolved fresh from
                                               config — never a stale snapshot).
                                               `all` covers every resident being.
                                               omit `=<slug>` for this chat; from
                                               the Self-DM name a target
                                               (slug/name fragment, or a verbatim
                                               @jid / room-id)
/<handle> agents[=<slug>] refresh <handle>|all  SMALLEST: keep the thread, re-feed it.
                                               <chat>/directives/ is re-copied from
                                               the current template right away, and
                                               the being's identity goes back into
                                               its RUNNING thread on that thread's
                                               next turn. Nothing is moved, no new
                                               thread, the context is kept
/<handle> agents[=<slug>] rethread <handle>|all  MIDDLE: clear only this being's
                                               threadId (mode, access_level, every
                                               other field survive) and roll
                                               transcript.md into transcripts/ under
                                               the retiring thread's id. The chat's
                                               FOLDER stays where it is. Next
                                               message starts a fresh thread. Named
                                               `restart` until 2026-09-10 — that
                                               word is /restart, the NODE's
                                               lifecycle, and is now refused here
/<handle> agents[=<slug>] reset <handle>|all   BIG: reset THIS being on THIS chat:
                                               archive the chat's WHOLE folder aside,
                                               wipe this being's registry block
                                               (mode, threadId, all of it — a
                                               sibling's own state survives) EXCEPT
                                               access_level/allowed_users, durable
                                               grants that survive the reset,
                                               reseed pristine — next message
                                               starts fresh
/<handle> agents[=<slug>] auto <mode> <handle>|all  set a being's reply mode
/<handle> agents[=<slug>] access_level <regular|all|sandbox|reader> <handle>|all
                                               point a being at a confinement
                                               tier: this node's regular
                                               default, the unconfined one,
                                               the OS-sandboxed one, or the
                                               read-only desk (see below)
/<handle> restart [force]                      bounce the node (daemon respawns
                                               the current checkout); waits for
                                               turns and background work in
                                               flight, no cap; `force` skips it
/<handle> upgrade [full]                       git pull + npm install + rebuild,
                                               then respawn; `full` also ends the
                                               daemon (its Chromes and sessions)
                                               for its supervisor to respawn it:
                                               the container and the Session 1
                                               task do, the Session 0 service
                                               is not assumed to
                                               (the node also notices new commits
                                               itself and, by default, runs this
                                               `full` form at a quiet moment when
                                               the daemon's files changed: `auto_update`)
/<handle> rewind <ref>                         git checkout <ref>, reinstall,
                                               respawn
/<handle> update beeper                        install the Beeper update this
                                               node downloaded: waits for turns,
                                               restarts Beeper (eGPT stays up),
                                               one result line in log_to_group;
                                               else the one-line Beeper state
/<handle> migrate [approve|decline <id[,id]>]  operator only: the node's yes or no
                                               to the migrations that change your
                                               config; bare lists pending,
                                               approved, declined (see
                                               "Migrations that ask" below)
/<handle> secret [name | confirm <code>]       a temporary link to this group's
                                               secrets page (see "Secrets page"
                                               below); with a name it opens on
                                               that secret; confirm <code>
                                               activates it from the page's code
/<handle> secret node [name]                   operator only: the same page on
                                               the node's own secrets
/<handle> browser [<profile> [new]] [keep]     this chat's browser, opened on its
                                               own screen (its profile: the one
                                               it was put on, else shared; a
                                               <profile> puts it there for
                                               good), and a link: VIEW-only
                                               in the chat, CONTROL to
                                               admin_channel (both when typed
                                               there; refused while admin_channel
                                               is unset). See below
/<handle> browser all [<profile> [new]] [keep] the CONTROL link in the chat:
                                               anyone with it drives
/<handle> browser stop [group]                 close the link now; the browser
                                               stays
/<handle> browser close [group]                close the browser: its Chrome
                                               (eGPT's or a sign-in window), its
                                               link and its screen
/<handle> browser close all                    close every open browser, as
                                               close does for one group; one
                                               reply lists what was closed
/<handle> browsers                             one line per OPEN browser (also
/<handle> browser list                         `browser list`); see below
/<handle> browser refresh [group] [url]        close this chat's (or [group]'s)
                                               browser and open a normal Chrome
                                               window on its profile, to sign in
                                               or pass a check yourself (see
                                               below)
/<handle> super <message>                      a turn of this chat's superintendent
                                               S, answered here (see below)
/<handle> msg <chat> <text>                    post <text> as written, as this being,
                                               into another chat (any chat from the
                                               operator's line; else one it answers
                                               in; anyone but chatbox; see the paragraph
                                               under /split; msg: false = off;
                                               <chat> may be tg:"Name", tg:-100.. ...)
/<handle> side <prompt>                        ONE turn of the chat's being, in the
                                               chat's own thread, answered in the
                                               chat's SI+ side group (made as
                                               reply_in_side_group makes it); the
                                               chat gets one line naming it. In a
                                               1:1 it invites the person + Rodz.
                                               Not in a side group, a
                                               /split or on Telegram. Public
```

**Reply modes** (`/agents … auto <mode>`): `on` (receive every burst, reply per
personality) · `mute` (log only: recorded, never a turn, even when called) · `mention-direct` (reply only when
`@e` starts the message or it replies to E) · `mention` (reply when `@e` appears
anywhere, or a reply to E — the default) · `accum` (the `mention` gate, and each
reply is prompted with everything said here since the being's own last turn) ·
`off` (don't receive at all).

`accum` changes only WHAT a turn is prompted with, never WHEN one happens — it
does not buffer, batch, or flush on a heartbeat. (The 2026-07-01 accum did; same
word, different mechanism.) A chat that replies in its `SI+` side group
(`reply_in_side_group`) is one conversation in two groups: a turn woken in either
is prompted with the lines of both since the being's last turn, in time order. A
`/split` is another thread, and keeps its own.

### `/agents … access_level` — the confinement tiers

`/agents <handle>|all access_level all` points the being at
`config/permissions/all.md` — full filesystem, bare Bash — read fresh every turn
(not a freeze; editing that file changes behavior for every conversation pointed
at it immediately, no re-run needed). `/agents <handle>|all access_level
regular` points it back at the node's regular confined default. It touches ONLY
tool access — agent/model/effort/engine are untouched either way, and are never
pinned per-conversation any more: a conversation always resolves its
engine/model/effort/tools FRESH from config.yaml's `agents:` block, every turn
(point `agents.<being>.configuration` at whichever type file conversations
should run on). The warm session is evicted so the change takes effect on the
very next turn — no `/restart` needed.

`/agents <handle>|all access_level sandbox` is the third tier: it points the
being at `config/permissions/sandbox.md`, which is `all.md`'s grant byte for
byte, but the spine forces `sandboxed: true` for that level, so the being only
ever runs inside the OS sandbox — the kernel holds the boundary instead of the
CLI's own flags, and no config rung can unbox it. A boxed being gets every tool
under `bypassPermissions`, except one whose type lists its own `allowed_tools`:
that list is enforced by the CLI (`--permission-mode dontAsk` +
`--allowedTools`, no bypass), so `Bash(dbq:*)` allows `dbq ...` and nothing
else in Bash. The box is still the OS boundary. `all` stays unconfined.

`/agents <handle>|all access_level reader` is the fourth, for public chatbox
beings: Read, Glob and Grep inside the being's own conversation folder and
nothing else (`config/permissions/reader.md`). It runs unboxed (the box would
drop the CLI gate and mount `src/` and the global read paths), sends its tools
as `--tools` with `--strict-mcp-config`, and ignores every `allowed_paths`
grant — the type's, the node's and the conversation's. Its kickoff feed is its
identity plus `10-actions` and `40-rules` only; `30-pointers` is neither fed
nor kept in its `directives/`, and it gets no config card and no browser.

#### `box_as` — a boxed being takes on another conversation's identity

On Linux every boxed conversation runs as its own uid, with its own `.ssh/`. To let
being B (say, in a board group) use what conversation A (say, the work group) can
reach, set on B's agent entry in `conversations.yaml`:

    agents:
      ed: { box_as: /home/egpt/.egpt/conversations/telegram/team-room }

B's box then launches as A: A's uid, A's folder read-write at its real path (also
`~/as`), A's `allowed_paths` grants and A's `.ssh` (also `~/.ssh`; ssh accepts A's keys). B just
works in them for the whole session; nothing is asked of the spine. B's own
conversation stays B's: cwd, transcript, logs, media, directives and thread store
are B's folders, mounted in the same box, and nothing of it lands in A's folder or
chat. B keeps its own `allowed_paths` too. One audit line per launch (being, chat,
A's folder) goes to the daemon log and `log_to_group`. There is no time or parallel
limit. A must be a registered conversation whose beings all run boxed, and not B
itself; otherwise the line is refused in the log and B runs as itself. Linux only.
Removing the key reopens B's warm session on the next turn. B can read and write
everything A's box can, and that is the intent; A's own box does not gain access to
B's folder, and no other conversation gains anything.

`regular`, `all`, `sandbox` and `reader` are the whole set (`ACCESS_LEVELS`,
src/spine/permission-levels.mjs); the command's usage line is built from it,
so it can never name fewer than exist.

### The three lifecycle verbs

`refresh`, `rethread` and `reset` are three different sizes of the same
instinct — "give this being a clean start" — and until 2026-09-10 the first one
did not exist and the second was called `restart`. Pick by how much you want to
throw away:

| | `refresh` | `rethread` | `reset` |
|---|---|---|---|
| Thread | **kept, still running** | new one next message | new one next message |
| `transcript.md` | untouched | rolled into `transcripts/<old-thread>.md` | goes with the archived folder |
| Conversation folder | stays; `directives/` re-copied | stays; `directives/` re-copied on the next turn | archived aside, reseeded pristine |
| Registry block | only `identityInjectedAt` cleared | only `threadId` cleared | wiped, except `access_level`/`allowed_users` |
| Context the model holds | **kept** | dropped | dropped |
| Use it when | you edited a card or an identity and want the LIVE conversation to know, without losing what it is in the middle of | this thread is stale/confused but the chat's history and settings are fine | the history itself is the problem |

`restart` is NOT one of them. `/restart` is the node's own lifecycle (the
daemon respawns the checkout); typing `/agents restart <handle>` is refused by
name and tells you to use `rethread`, rather than quietly doing something
adjacent to what you meant.

### `/agents refresh …` — re-feed the running thread

The smallest of the three, and the only one that keeps the conversation's
context. Two halves, and the reply tells you which is which:

- **On disk, immediately** — `<chat>/directives/` is re-copied from the current
  room template, overwriting what is there. That is how an edited card
  (`10-actions.md` learning a new limb) reaches a conversation seeded months
  ago. Your own hand-edits inside `directives/` are overwritten; the source is
  the template, these are consult copies. Two safety valves, on every turn and
  not only on refresh: the replaced file is first kept as
  `directives/.bak/<name>.<timestamp>`, and a `directives/<name>.local` (any
  content, even empty) opts that card out for this room — `<name>` is then
  never overwritten, backed up or refreshed (this is the on-disk copy only; the
  feed the being receives in context is unchanged).
- **In context, on the next turn** — the being's identity feed goes back into
  the thread it is already running, as the next message's preamble. It cannot
  land sooner: an idle CLI session has nothing to push a message into. The
  confirmation says so rather than claiming it already happened.

Nothing is moved, no thread is minted, and `mode`/`access_level` are untouched.

The identity feeds at four moments: **start**, **refresh**, **rethread** and
**compaction**. The last one is not a command — auto-compaction (§2, the
`compaction` config block) native-`/compact`s a grown session in place, which
rewrites its context and can summarise the kickoff feed away. A compact that
succeeds therefore arms the same re-feed `refresh` does, and the being's next
turn carries its identity again on the same thread. A compact that FAILED arms
nothing: the log and the registry say the same thing about what happened.

### `/agents reset …` — start a being over

Archives the conversation's whole folder aside
(`conversations/archive/<slug>-archived-<suffix>/`, never deleted), wipes the
TARGET being's registry state (mode, thread) — a sibling being resident on the
same conversation, if not also named, is untouched — and reseeds a pristine
tree at the same path. The next message starts a fresh thread. `/agents reset
all` wipes every resident being on the conversation in one call.

`access_level` and `allowed_users` are durable operator-set grants, not
session state — `reset` preserves them (captured before the wipe, reapplied
after the reseed) rather than silently dropping a being back to the node's
global default. A being with neither set behaves exactly as before: fully
wiped.

Was `/e reset`/`/e auto`/`/e access` (retired 2026-08-15): hardcoded to the
persona's own map key, so it could never reach a sibling being on the same
conversation — `/agents` fixes that by taking the being explicitly.

### `/agents rethread …` — a new thread, keeping the chat

Narrower than `reset`, on purpose. `/agents rethread <handle>|all` clears
**only** that being's `threadId` (a merge, not a wipe) — `mode`,
`access_level`, and every other field on the being's registry block are left
exactly as they were — and rolls `transcript.md` into
`transcripts/<retiring-thread>.md`, leaving a blank one behind. The
conversation FOLDER itself (`media/`, `files/`, `directives/`) is **never**
archived or moved.

If the transcript could not be rolled — nothing written yet, or the file names
no thread to file it under — the confirmation says `transcript.md was NOT
moved` instead of claiming it went. The thread half still happened.

Identity reseeding is not synchronous: it happens lazily the moment the being's
next real message arrives (the same `fresh = !sessionId` path a never-before-seen
thread always takes). A warm CLI session left over from before is handled
automatically too: the pool's own session-identity guard notices the next turn
asks for a null session and reopens fresh, with no separate eviction step here.

### Lifecycle without a chat (the ingest box)

Drop a file whose content is the command line into `~/.egpt/state/ingest/` —
the spine sweeps that folder (~1 s), runs the line, and consumes the file. Write
to a temp name then rename for atomicity (the sweep skips dotfiles + `*.tmp`).
This is how `/restart` / `/upgrade` / `/rewind <ref>` work when you can't reach a
chat.

`/to <chatId>` on the first line types the rest of the file into that chat as
you (the node's owner), as if you had sent it there:

```
/to tg:-1000000000101/55
/file C:\Users\user\Desktop\factura.pdf
ed, pick up the invoice thread above
```

The chat id is its conversations.yaml key (a Telegram topic, a WhatsApp chat id,
a room). Each `/file <path>` line (zero or more) attaches that file: it is copied
into the chat's `media/` and reaches the being as an inbound attachment does
(`(document factura.pdf) [saved: media/…]`). A missing path is logged and named
in the chat post; the text still goes through.

What the chat sees, and when the line is dispatched (`ingest:` in config.yaml):

- `show` (default `true`): the line is posted in the chat,
  `📥 An (ingest): ed, pick up…`, with its files.
- `auto` (default `false`): the post also asks `ask` (default `received message,
  dispatch? reply yes / no`) and nothing reaches a being until an owner answers:
  reply to the post (or react on it) with yes / y / si / sí / s / ok / 👍 to dispatch,
  no / n / non / 👎 to drop (a reaction counts only as 👍 or 👎). A one-line outcome
  is posted and logged; the answer itself wakes nobody. Anyone else's reply is ordinary chat. Open questions survive a
  restart (`state/ingest-asks.json`). `auto: true` dispatches at
  once. `show: false` + `auto: false` posts only the question; `show: false` +
  `auto: true` posts nothing.
- `ttl_ms` (default `600000`, 10 minutes): how long a question waits, this one and the
  refused-mention one above. It ends with `· ⏳ 10 min`, edited each minute as it
  runs down; at the deadline it is edited to `⌛ expired, not dispatched`, leaves
  the store (the deadline is kept across a restart) and a line is logged. A yes after that
  is ordinary chat. A chat that cannot edit shows the clock time instead (`· ⏳ until 14:35`).
  A question still open from before expiry existed gets a fresh deadline at the first boot
  and, when it runs out, is only logged (nothing is said in the chat). `0` or less: never expires.

Once dispatched the line takes the normal path: addressing and the chat's mode
decide who answers, the answer goes to that chat, and the transcript records the
line with `.ingest` as its entry point (`An@[Contoso].ingest (14:05): ed, …`). An
id with no conversations.yaml entry, or a file with no text and no files, is
logged and ignored. The box sits under `~/.egpt`, so only the node's owner can
write it; a sandboxed being cannot.

### Timelines — `/timelines`, `/<handle> timelines`

Everything the operator writes, in any chat on any surface (Beeper's networks, the Telegram bot, the app, a chatbox, the
console), is appended, with no model involved, to `<group folder>/timeline-<YYYY-MM-DD>.<node>.md`. The files sit directly in
the conversation folder of its `group` chat (default "eGPT Timelines"), found by the chat id stored the first
time the group name resolves, so a rename breaks nothing; until the group exists it is `~/.egpt/timelines/<name>/`, and its files
move into the group folder once when the group appears (as does the retired `timeline/` subfolder, under the flat names). As part of a conversation folder it syncs through `sync.chats` like any
other (the day files, `timeline-map.<node>.md`, `timeline-cursor.<node>.json` and `timeline-state.<node>.json` are per node):

    14:05 · whatsapp/Team Room · #1216-140501 · need the quote by friday

The network in each line tells the surfaces apart. Config (`timelines:`, see `config/config-schema.mjs`):

    timelines:
      an:
        who: [operator]                 # or sender names / ids
        chats: all                      # or [chat names], or { exclude: [chat names] }
        agent: e                        # the being that orchestrates (default: the group's own being)
        group: "eGPT Timelines"         # the chat the digest goes to

The orchestration is the being's own work, woken by an ordinary agent heartbeat. `/timelines on` seeds, in the group's
conversation folder, `heartbeats/timeline.<node>.yaml` (every 3h, that agent) and `scripts/timeline.<node>.x.md`, from
`config/skeletons/timeline-beat.yaml` and `timeline-orchestrate.x.md`; each node seeds its own beat, so each orchestrates
separately. The being reads every node's day files from its own cursor (`timeline-cursor.<node>.json`), rewrites
`timeline-map.<node>.md` (lines of work by project / group / channel / person, open loops, what waits on whom, pending
decisions, what changed) and replies with a short digest, or `…` for nothing; the heartbeat posts the reply in the group. The
beat runs boxed like any being-written beat. Seeds are never overwritten, so edit them freely; `/timelines off` removes the
beat only while it is still the unedited seed (otherwise it says so), and leaves the script and the day files.
Only lines the node receives are captured (a chat set to `off` is not).

- `/timelines` — every node answers with its own timelines: name, what it captures, lines today, group, beat and backfill state.
- `/<handle> timelines` — only that handle's node.
- `/timelines <name>` — only the timelines of that name (nodes without it stay silent).
- `/timelines update`, `/<handle> timelines update`, `/timelines <name> update` — fire the orchestration beat now. Operator only.

### `/<handle> super <message>` — the chat superintendent

`agents.super` (S, 🦉) is one being per chat: `/e super why did X happen?` runs
a turn of it on `e`'s node, in this chat, and the answer is posted here. It has
its own thread in each chat (made on first use, `agents.super.threadId`), starts
in the chat's folder, and is prompted with your message plus what the chat said
since its last turn there (mode `accum`). It runs as you, unboxed (`access_level:
all`). You may run it, and so may a being: a being's line ("🐶 E: /e super
check X") is read past its stamp and frame, and `super` is the only command a
being's line runs. Another person's `/e super` is refused like any owner-only
command, S's own line never runs it, and a being's run counts in
`loop_guard.inbound`. With `handles: []` no name wakes it, and `allowed_users: []`
adds nobody, so only an owner's quote of its post does; the command reads neither. Its block:
config-schema `agents` (THE SUPERINTENDENT); personality
`config/agents/identities/super.md`.

### Migrations that ask — `/<handle> migrate`

Every upgrade runs the node's pending migrations (`setup/migrate.mjs`). Most are
tied to the code (a renamed key, a card text) and just run. A migration that
changes YOUR choices (which beings exist, their model, mode or access, grants,
compaction ratios, the admin channel) declares `approval = true` and does not run
until you say so. After an upgrade, the back-up message carries one line per
such migration: its summary and the two commands. Nothing is recorded until you
answer. One you leave unapproved goes quiet once a newer migration is applied: it is
not posted after upgrades, only listed (marked quiet) by `/<handle> migrate`, and
you can still approve it later.

```
/<handle> migrate                       pending approval, approved, declined, and what runs next upgrade
/<handle> migrate approve 0025          apply it now (and anything else pending that is not waiting for you)
/<handle> migrate decline 0025,0028     recorded as declined, never proposed again (to just not be asked, leave it unapproved)
```

Operator only. The same on a shell: `node setup/migrate.mjs --approve 0025` /
`--decline 0025,0028,0029` (exit 3 = only approvals are left; 2 = elevation is
left too). The ledger (`state/migrations-applied.json`) is never hand-edited.
A destructive one asks too: 0059 archives and prunes the near-empty conversation
folders (contacts that only ever delivered up to five lines, nothing of yours in
them) with their bare `conversations.yaml` entries. Its plan lists what goes and
what stays and why; the folders are first written to
`_archive/deleted-conversations-<node>-<stamp>.tar.gz`.
Only migrations that ask can be declined; a code-shape one cannot, because the code
depends on it. An unknown id or one already recorded is refused and nothing runs.
An independent node that keeps its own config does not decline the ones that
rewrite it: it leaves them unapproved, and once newer migrations are applied they
go quiet (runner exit 0, not in the back-up message, listed by `/<handle> migrate`).

### Secrets page — `/<handle> secret [name]`

Manage a group's secrets from a browser, without a shell. **A group's secrets are
seen by the whole group** (everyone who can run `secret` in it is a member for
that), and by nobody of another group. They live in that group's conversation
folder, `<folder>/secrets/`; a Telegram topic, a `/split` and a `/join` room
use the folder of their group, and a renamed folder takes its secrets along. The
chat decides the scope on the node, from where `secret` was typed, never from the
browser. Inside a group a secret can still be locked with a password (below):
the browser keeps it garbled until the password is typed, and the group shares
that password out of band. The node's own secrets (bot token, GitHub token, …,
`secrets/<node_name>/managed/`) are the operator's alone: only `/<handle> secret node` opens
them, and only for the operator; a member's session never lists, reads or writes
them. Move a node secret into a group by saving it there. The ayde browser serves it to root only. Keep `secrets\` out of your folder
backup the way `.ssh\` is (that exclude list lives in the backup tool, not in
eGPT); beings boxed in that conversation can read the folder, as the whole group can. Anyone the chat's `public_commands` admit may run it
(`secret` is in the default list), and gets the same page. To make it
operator-only, set `public_commands:` without `secret`, in config.yaml or per
chat in conversations.yaml. Never from a website chatbox (surface `http`),
whatever `public_commands` says. The command answers in the chat where you typed
it, and only there, with a link `<https address>/secret/<token>` (with a name: it
opens on that secret). Where that address comes from, in this order:

1. **`limbs.app.public_url` (first choice):** the node's own HTTPS, the app limb
   behind its front door (e.g. Caddy). The link is
   `<limbs.app.public_url>/secret/<token>`, served by the app limb's own server.
   The page does not use the app's device login (its own auth is the 32-byte
   session token and the claim cookie below); the app's `/app/*` routes are
   unchanged and still need a paired device. No third party, no DNS wait.
2. **`limbs.http.public_url`:** your own site. With it (`public_url:
   https://example.org`, and the http limb on) the link is
   `<public_url>/ayde/secret/<token>`, served by the http limb behind your proxy
   (`<ayde.path>`, default `/ayde`).
3. **A temporary tunnel (last resort, discouraged),** for a node with no HTTPS of
   its own: localhost.run over the system `ssh` (`ssh -R 80:127.0.0.1:<port>
   nokey@localhost.run`; a random `https://<random>.lhr.life`), no account and no
   download. Its host key is pinned (own `known_hosts` under
   `state/secret-link/`, never disabled: a changed key means no tunnel). It
   terminates TLS, so localhost.run can see what you type, including unlocked
   values: prefer 1 or 2.

- **The tunnel serves only the secrets page.** ssh is pointed at a dedicated
  listener on 127.0.0.1 that answers `/secret/<token>/…` and 404 to everything
  else: not ayde, not the chatbox, nothing else of the http limb.
- **It lives as long as the session:** 15 minutes, as many saves as you like. A
  tunnel (3) opens with the first session and closes when the last one expires
  or is ended (**End session** on the page); no session, no tunnel.
- **Who can open it:** nothing to confirm in chat. The first browser to press
  Open owns the session (cookie HttpOnly, Secure, SameSite=Strict) and sees the
  form at once; any other browser gets "not found" (ask for a new link if
  someone opened yours first; a link-preview bot's GET shows only the Open
  button). `/<handle> secret confirm <code>` is no longer needed; it only says so.
  The log channel gets a `secret_opened` line when the browser opens it.
  Wrong-token requests are logged and rate-limited (20 a minute).

The page has `secret` (a password), `name` and `value`, the list of names (plain
or locked, last change) and the history of the selected one.

- **Save without a password:** the value is stored as is, and the node can use it
  (`readSecret` finds it, e.g. `telegram-main.token`).
- **Save with a password:** your browser locks the value (PBKDF2-SHA256 600000
  rounds, AES-256-GCM) before sending; the node stores only
  `enc:v1:<salt>:<iv>:<ciphertext>` and never sees the password. The node cannot
  use a locked secret (a limb that reads it refuses it as `encrypted`); only
  people with the password can read it. Lose the password and the value is gone.
- **Open a locked one:** the page shows the garbled value and asks for the
  password; type it and submit to decrypt (a wrong one says "wrong password").
  Edit it, change the name or the password, and save again.
- **History is metadata, not values:** each save records who wrote the replaced
  value and who replaced it, when, plain or locked, and a short fingerprint (8
  hex of its SHA-256). An old plain value is never kept; an old locked one is,
  as its ciphertext (only its password opens it). **Forget history** deletes a
  secret's entries.
- **Rename:** change the name and save; the value, its history and its meta move.

Each save, rename or forget posts one `secret_changed` line to the log channel
(name, action, who, plain, encrypted or history; never the value). Names: letters,
digits, `.`, `_`, `-` (up to 100); values up to 64 KB.

Where it lives: a group's `<conversation folder>/secrets/`, the node's `secrets/<node_name>/managed/` (each: values, `.meta.json`, `.history/<name>/<stamp>`),
apart from the node's own token files (`shell.token`, `telegram-*.token`, …): the
page does not list, read or overwrite them, and refuses a name that is a file in
`secrets/<node_name>/`. On Windows the folder and its files are locked to your user and SYSTEM
(inheritance off), so a sandboxed being's account cannot read them. A node that
ran an early build of this page: delete `secrets/.history` and `secrets/.meta.json`
(they held plaintext history) and save the values again.

**Secrets by node.** A node's own secrets (`telegram-<name>.token`, `claude-oauth.token`,
`remote-beings/…`, `github/…`) are `secrets/<node_name>/<same name>`, whether or not it
syncs; one function (`secretPath`, `src/secrets.mjs`) decides, and the setup scripts write
there. With `sync` on and `sync.knowledge` not false, `secrets/` is one Syncthing folder
shared with exactly the `sync.nodes` devices (no other node, no discovery, no introducer),
so every node holds every node's folder and reads and writes only its own; off, nothing is
shared, and a folder shared before is removed from Syncthing. On Linux the files are 0600
and folders 0700 after each knowledge pass. `knowledge/<node>/node/secrets` (the old
copy) stops being written and is cleared, file by file, once the same bytes are in
`secrets/<node_name>/`. `config/secrets/` (what you fill by hand) is a different folder and
is not touched. Migration 0062 (`node setup/migrate.mjs`) moves the old files, verified
by SHA-256, refuses to overwrite a different file, leaves a link at the old path of a
moved top-level file off Windows, and leaves in a container the names its scripts read
(`ssh/`, `vnc.password`, `claude-oauth.token`, `oficina-*`). Until it has run, a missing file is
read from the old place, with one log line. A hand-written `token_file: secrets/…` in
config.yaml keeps its text and is read from the new place. A renamed node (`node_name`
changed): move `secrets/<old>/` to `secrets/<new>/`; the old folder is otherwise another
node's. A `node_name` that cleans to `managed` or a Windows device name (`con`, `nul`…)
keeps the old flat folder.

### `/<handle> browser refresh [group] [url]` — sign in yourself

Some sites refuse eGPT's browser because it is automated: Google says "This
browser or app may not be secure", and some captchas loop. Pass them yourself in
a normal Chrome window on the same profile. eGPT's browser then reuses the
session.

`/<handle> browser refresh [group] [url]` (owners only) closes eGPT's browser for
this chat's group and opens a normal Chrome window on that group's profile at
`url` (default `about:blank`; a bare host means `https://`). If the first word
names a group this node knows (`brain`, `shared`, a `browsers.yaml` group, or a
folder under the profiles root; any case), that group is used instead and the
next word is the url: `/e browser refresh brain accounts.google.com`. A word with
a dot, a slash or a scheme is always the url. An unknown word gets the usage and
the known group names. The window opens on the desktop of the node that runs the
being; on a container node, on the group's own screen, and the answer carries its
link (as `/<handle> browser`, below). Sign in or pass the
check, then close the window. Until that window's Chrome exits, eGPT does not
open the browser again, and a being that asks for it is told the browser is held
for sign-in. When it exits, the chat you typed the command in gets one line:
"browser <group> is back — signed-in session will be used". eGPT uses no stealth
and solves no captchas. You pass the check yourself.

### `/<handle> browser [all] [<profile> [new]] [keep]`, `stop|close [group]` — see a group's browser, or share it

On a container node (nu, EDW: Linux, no physical desktop) every browser group has
its own virtual screen (`:100` and up, one per group, kept in
`state/browser-screens.json`), and its Chrome, eGPT's or a sign-in window, opens
there. `:99` keeps Beeper and stays the operator's. The command is the node's own,
like `/status`: no being turn.

`/<handle> browser` (owners only) opens this chat's browser
if it is not up and answers with a link to its screen through a temporary
Cloudflare tunnel (`*.trycloudflare.com`). The chat gets the VIEW-only link; the
CONTROL link goes to `admin_channel`, never into the chat. Typed in the admin
channel itself, both links land there. With `admin_channel` unset the command
says so and opens nothing. `/<handle> browser all` puts the CONTROL link in the
chat: anyone with it can drive, together. Asking again while the link is open
gives the same link; each new link has new passwords, so an old one is dead.

The link closes 2 minutes after the last viewer leaves, or after 10 minutes if
nobody opens it; `/<handle> browser stop` closes it now. A viewer left on a tab
does not hold it open: after `chrome.idle_minutes` (default 30; `0` or `keep` =
never) with no browser use through the spine (a being's browser tool, `/tabs`,
`/open`, `/<handle> browser` again) and no human input in the browser (a click or
a key through the link: the X display's idle time, `xprintidle` in the image),
the link and its VNC close, the browser stays, and the chat the link was shared
in gets one line: `browser <group> screen closed after N min idle`. If the
probe cannot answer, the screen counts as active (never closed because the probe
broke) and the log says so once. A group with an open link is not evicted on
memory; with the link closed it is again. `keep` on the command (`/<handle> browser keep`, `browser all keep`) holds
that link past the idle timer until `/<handle> browser close` (or `stop`); a
spine restart forgets it. `/<handle> browser close` closes the browser itself: its
Chrome, its link and its screen; the next need starts them again. On a desktop
node (Windows) the browser opens as a normal window on that PC and the answer
says so: no screen, no link, unless `limbs.app.public_url` is set: then it is the
browser screen below.

#### The browser screen of a desktop node (`limbs.app.public_url`)

On a node with no virtual screens (Windows) that has `limbs.app.public_url`
(kg: `https://kg.wildnloyal.org:8443`, Caddy in front of the app limb),
`/<handle> browser [<profile>] [keep]` (owner only; same arguments as above) makes sure the
group's Chrome is up through the spine's pool, and answers with
`<public_url>/screen/<token>`. Open it on your phone: you watch that Chrome's active
tab live (a CDP screencast) and tap, drag to scroll, and type. No VNC, no tunnel:
the app limb's own HTTPS serves it, ahead of the device auth, and the spine reaches
the Chrome over the connection it already holds (no debugging port). The page has a
bar (back, forward, reload, an address box, tabs, keyboard, close), the picture
(pinch with two fingers to zoom it), and a keyboard row: a text box (Send types it)
and Enter, Backspace, Tab, Esc and the arrows. Addresses are http(s), a host name, or
a search; `javascript:`, `file:` and the like are refused. The tab list switches
tabs (and brings that tab to the front on the PC) or opens a new one.

- **Who can open it:** nothing to confirm in chat. The token in the link is 32
  random bytes; the first browser to press Open owns it (a cookie, `HttpOnly`,
  `Secure`, `SameSite=Strict`, path `/screen/<token>`); any other browser, a wrong
  token, or an ended link gets "not found" (wrong tokens are logged and rate
  limited). One window at a time: a newer one replaces the older.
- **How long:** a link nobody opens ends after 15 minutes. An open one stays while you
  use it and ends after `chrome.idle_minutes` (default 30; `0` or `keep` = never)
  with no tap, key, address or tab switch in it: the picture and the page's keep-alive
  are not input, so a screen left on a static page is idle. The chat gets one line
  (`browser <group> link closed: …`). `keep` on the command holds it past the timer.
  It also ends at `/<handle> browser stop` (the browser stays), at
  `/<handle> browser close` (and `close all`), when the group's Chrome goes away, and at
  a spine restart. Asking again ends the old link and gives a new one. While a link
  is open its group is not evicted or idle-closed (`chrome.close_idle_minutes`).
- **Audit:** the node log has a `[screen]` line when a link opens, is opened in a
  browser, and closes (group, who, why; never the screen, never the token).
  `/<handle> browsers` shows `link open`.
- The Chrome keeps running on the PC as a normal window; what you do on the phone is
  what you would do there (a profile signed in to a site stays signed in).

`chrome.close_idle_minutes` (default `0` = never) closes the Chrome itself: a group
Chrome (any group, `brain` included) with no browser use, no input in
its open link and no `browser keep` for that many minutes is closed like a memory
eviction, one log line. The profile stays; the next use relaunches it logged in.

`/<handle> browsers` (alias `/<handle> browser list`, owners only) answers which
browsers are open on this node and for whom, one line each, or `no browsers
open.`. Each line: the group; the chats that use it (the names `browsers.yaml`
lists for it; `shared` is also every unlisted chat, `brain` the brain itself);
`eGPT` (its Chrome, driven by the spine) or `sign-in window` (a plain Chrome from
`browser refresh`), or `screen only, no Chrome`; on a container node its screen
(`screen :100`) and `link open`; `idle N min`, the idle timer's own measure above
(the spine's last use or the last click or key on its screen); and the Chrome's
memory (the sum of its processes' RSS), left out on Windows or when it cannot be
read. For example:

```
browsers open (2):
• work — eGPT · chats: Work chat, Support · screen :100, link open · idle 4 min · 412 MB
• shared — sign-in window · chats: every unlisted chat · screen :101 · idle 1 min · 380 MB
```

`/<handle> browser close all` closes every browser in that list, each exactly as
`browser close <group>` does (Chrome, link, screen), and answers with one line
naming what was closed. `all` is the keyword: it is not read as a group name.

A browser group is a profile: group `work` runs on `~/.egpt/chrome/profiles/work`
(`brain` = `chrome.profile_dir`), and `config/browsers.yaml` lists which chats
belong to which group. A chat not listed is in `shared` (created on first use; no
`new` needed). `/<handle> browser [all] <profile>` (`/edu browser lola`) puts THIS
chat on that profile and writes the chat into `browsers.yaml` under that group
(leaving any other), so the next bare `/edu browser [all]` uses it: its saved
passwords, tabs, sessions. The name is a plain dir name (no paths, no `..`) of a
profile this node knows (`brain`, `shared`, a `browsers.yaml` group, or a folder
under `profiles/`); an unknown name is refused, `<profile> new` makes it (empty,
signed in to nothing). Other chats naming the same profile share that one Chrome.
A profile held by another group's Chrome (or the brain's own dir) is refused,
nothing recorded. The `brain` group is fixed: its chats cannot leave it and no
other chat joins it. To undo: `/<handle> browser shared` puts the chat back in
`shared`. (Naming a group no longer views another group's browser; `stop` and
`close` still name a GROUP.) The spine edits `browsers.yaml` for this, keeping
its comments and other keys.

On the machine itself, or with the node down: `setup\chrome-signin.cmd [profile]
[url]` (default `brain`, Google sign-in). It closes the Chrome processes on that
profile, opens the same normal window, and prints the steps. It does not keep
eGPT off the profile, so prefer the command while the node runs.

### Remote beings — a being on another node uses a browser here

A being on another node (ekg on node kg) can drive a chat's browser on this one
over ssh. Here, in `config.yaml`:

```yaml
remote_beings:
  ekg:                       # the name the audit line shows: "via remote ekg"
    being: egpt              # the local being it stands in for
    surface: telegram        # and the chat whose browser group it gets
    slug: An
    token_file: secrets/remote-beings/ekg.token   # relative to EGPT_HOME; 32+ chars
```

The token file holds a secret you make (32 or more characters). On the remote
node: forward this node's console port with `ssh -L <port>:localhost:<shell.port>`,
and run the being's scripts with `EGPT_SPINE_PORT=<the forwarded port>`,
`EGPT_BEING_TOKEN=<the same secret>` and `EGPT_CDP=<its own
src/tools/being-cdp.mjs>`. It answers the same nonce challenge a boxed being
does, so the secret never crosses the wire.

It is always served as BOXED: the CDP filter and the group's `uploads` rule
apply, whatever the remote being is (`privileged_browser` on that chat still
lifts the filter). The log says `via remote ekg` on each request. The config and
the token file are read fresh on every handshake: remove the entry, or the file,
and it stops, no restart. An entry missing a field, or with an unreadable or
short token, is skipped.

---

## 2. Config (`~/.egpt/config/config.yaml`)

Start from `config/skeletons/config.yaml` (every key is documented inline and
registered in `config/config-schema.mjs`). What ships uncommented is a working
default; commented blocks are optional overrides.

| Key | Purpose |
|---|---|
| `beeper_token` | The one credential — Beeper Desktop → Settings → Developer → Desktop API. |
| `user_name` | Your handle, shown in cross-surface mirroring as `<user_name>@<surface>`. |
| `emojis` | Author tags for mirroring: `user` / `egpt` / `persona` / `human`. |
| `agents` | **Required.** The unified registry: persona, local beings, and mesh relays. Each agent = `{ configuration, personality?, handles, relay_channel? }`. `configuration` names an agent-type file (`config/agents/<type>.yaml`), an inline map, or the literal `relay`. `personality` names `config/agents/identities/<name>.md` and sits BESIDE `configuration` — a being composes a shared brain def with its own identity, no per-being type file needed; it outranks a `personality:` written inside the def, and absent both it is `egpt`. A node without an `agents` block or a persona entry (handles include `e`/`egpt`) refuses to boot. |
| `conversation_defaults` | `allowed_users`: the Operator and the node's other owners, ids of any network mixed. They may command the node and always wake its beings; lists below the root only add. Unset or `[]` = no listed owner (the account owner always passes). |
| `whatsapp` / `telegram` / `signal` | Per-surface auth: `{ admin_chat_ids, allowed_users }` (under `networks:`; the pre-2026-11-03 `chat_ids` and the older singular `chat_id` are still read). `admin_chat_ids` are the chats that accept commands; the first one of whatsapp, else of telegram, gets the `/restart` / `/upgrade` lines (`↻ …` going down, `✅ egpt back up!`), and so does `log_to_group` when set (once when it is the same chat). After `/upgrade` the back-up line says what it did (`— /upgrade: already up to date` / `pulled 3 commits, npm install ok` / `git pull failed (<reason>), still on <sha>`); after `/rewind`, the ref checked out. A surface's `allowed_users`, when set, adds to the node's `conversation_defaults.allowed_users` there (empty adds nobody). Ids are per-surface namespaces. `whatsapp` also carries the transport config (`networks: []` = the firehose). |
| `default_time_zone` | Interprets timezone-less heartbeat `when:` times (IANA name or an alias like `ET`/`PT`). |
| `warm` | Warm sessions. Eviction is memory-based, built in: under a reserve of max(15% of memory, 500 MB), or Linux PSI > 10, idle sessions go one at a time, chatbox first, resident/system last, least recently used within. Optional: `max` (a backstop), `idle_ttl` / `idle_ttl_by_class` (timers, off by default: `15m`, `-1` = never, `0` = at turn end), `keep` (never evicted). A chat sets its own `idle_ttl` / `keep` in its folder's `config.yaml`. |
| `loop_guard` | Both loop limits. `inbound: { turns, window }`: `turns` (6) non-human turns within `window` (2) minutes, or the same line repeated, pauses that chat until `resume`; -1 = off. `outbound`: over `messages` per `window_ms` node-wide STOPS the node. Per chat, any of three rules pauses THAT chat until `resume`: `chat_similar_count` (5) near-identical sends in `chat_similar_window_ms` (2 s); `chat_burst_count` (10) sends in `chat_burst_window_ms` (2 s); `chat_messages` (5) in each of two consecutive `chat_window_ms` (3 s). ≤0 = that rule off. |
| `closed_chats` | `<surface>: { <chat id>: { message? } }`, ids as in conversations.yaml: no being answers there (mode `off`, applies live). `message` is posted there once (again when it changes) and to a line that names a being, at most once a day. Remove the chat to reopen it. |
| `stop_phrase` | Kill phrase (default `EGPT STOP`): the whole message, from an allowed user, in any chat → the node writes `EGPT_HOME/STOP` and stops. `""` = off. |
| `turn_timeout_ms` | Opt-in per-turn timeout (ms): a turn running longer fails and its session is evicted. 0/absent = no limit (default). |
| `auto_update` | Keeping eGPT itself current. `egpt:` `auto-full` (default), `auto`, `manual` or `none`: at boot and every 6 h the node fetches its checkout's upstream and, with new commits, posts ONE line per upstream sha to `log_to_group` (`⬆ nu · eGPT 3 new commits on main (b14257d3 → 1a2b3c4d): … — send /n upgrade full`). `auto-full` is `auto`, unless necessary: at the next quiet moment (turns in flight finish first, a Beeper update under way finishes first) it runs plain `/upgrade`, and `/upgrade full` only when a file the daemon loads changed (its import graph from `egpt-daemon.mjs`, the `setup/` scripts it names, `package*.json`); where nothing respawns the daemon it runs plain `/upgrade` and posts that `/upgrade full` is still needed by hand. `auto` always runs plain `/upgrade` (spine only, the daemon and its Chromes stay). Both: once per upstream sha, so a pull that leaves the checkout behind never loops the node; `manual` only notices; `none` does nothing (the off switch). A checkout ahead of its upstream (diverged), without one, or on a detached HEAD never upgrades by itself. `ask_on_boot:` `true` (default) or `false`: when eGPT commits and/or a Beeper update are pending at boot, one line after `✅ egpt back up!` says what and the command for each (`⬆ pending: eGPT 3 commits (b14257d3 → 1a2b3c4d) — /n upgrade full · Beeper 4.3.229 → 4.3.334 — /n update beeper. Apply now?`); under `auto-full` / `auto` it says they apply at the next quiet moment instead. Beeper's own method stays in `limbs.beeper.auto_update.<os>.method`. Read at each look: an edit needs no restart. |
| `log_to_group` / `admin_channel` | Two chats of the node's own (a name, short room id or `tg:<chat>[/<topic>]`, or `<network>:<name>` such as `telegram:"eGPT Logs"`; a bare name is looked up on `default_network`, else Telegram via Beeper, then WhatsApp, then Telegram via the bot; a config name must match exactly, never fuzzily, and two exact matches resolve to nothing; every config value that names a chat takes the same forms; a name is matched exactly as written, in `config_chat.network_order` (default `[telegram, whatsapp, telegram-bot]`; `telegram-bot` = via the bot); `config_chat.exact` (default `true`) turns exactness off; both read live; README quickstart C). `log_to_group` (eGPT Logs): one metadata-only line per command, the lifecycle lines, and the log-type notices: compaction and a public being's error (operator An, 2026-11-20: "please put eGPT Logs in its channel, so eGPT Admin stays clean"). `admin_channel` (eGPT Admin): `/browser`'s CONTROL link, the captcha notice and a `silent:` heartbeat's output; also the log-type notices while `log_to_group` is unset. |
| `sync` | Conversation folders shared with other nodes. With `chats` (`<surface>/<folder>`, `<surface>` or `all`) naming something, the spine runs a pinned Syncthing over the conversations folder; peers come from `nodes`, their addresses from `addresses`. Off by default; it controls only Syncthing. The node-named files do not depend on it (operator 2026-12-16): every node ALWAYS writes the files named for it. The name is URL-like (`^[a-z0-9]+(-[a-z0-9]+)*$`, at most 32): a `node_name` or `nodes` key with other characters is CLEANED (lowercase, other characters to `-`, repeats collapsed, trimmed, cut to 32, empty = `node`: `Leo Mac` -> `leo-mac`) and one line says so at boot; it never stops the node. Two `nodes` keys that clean to one name (`EDW`, `edw`) keep the legacy file names, and sync stays off, for that boot. `{ enabled: true, nodes: { <node_name>: <Syncthing device id or null> } }` starts Syncthing. Each node writes only files named for it (`transcript.<node>.md`, archives `transcripts/transcript.<node>.<yymmddhhmm>.md`, `config.readonly.<node>.yaml`, `renames.<node>.log`, `media/index.<node>.md` with media named by an 8-hex fingerprint of the bytes, `admin-access.<node>.log`, `<name>.<node>.command.sh`), and CLI stores and directives backups go to `local/`. Syncthing is on only when no two keys of `nodes` clean to one name, each device id is null or a Syncthing id used once, and `node_name` is a key; otherwise the node stays off, logs why and posts `sync_refused` to `admin_channel`. When the mode differs from the one recorded in `state/room-files-mode.json` (no record: once), the start renames the room files, the pointers card and the super identity to the mode's names; nothing is overwritten (where the new name exists, an older transcript is archived, an index or log merges, a generated file is dropped). Turning on after a recorded off makes this node's plain beats `<name>.<node>.yaml`; turning off names them back unless a plain one exists. `knowledge` (default `true`; `false` keeps it here) shares everything with a fixed name through a second Syncthing folder over `knowledge/`: each node publishes, every 15 min and changed files only, node-named copies into `knowledge/<node>/` of each room's `handoffs/`, `memory.<being>/`, `session.<being>.jsonl`, `ssh/`, `local/`, `tools/`, `outbox/`, `directives/`, and of the node's `config/`, `secrets/` and `state/*.json`; another node's copy is read, never loaded as its own. The limits are `min_disk_free_gb` (default `5`), `knowledge_interval_min` (`15`), `knowledge_max_file_mb` (`1`) and `knowledge_max_session_mb` (`128`), read at boot. A synced private key is set 0600 on Linux. `notes` (default `true`; `false` keeps them here) shares the app's notes, `EGPT_HOME/notes`, in place and two-way through a third folder `egpt-notes` (same peers and `min_disk_free_gb`): a note that arrives with a newer rev is taken as it is, and a file Syncthing sets aside on a conflict becomes the note's conflict copy (or is dropped when it repeats the note). `addressed` (default `false`; every mesh node must run this code first): a room's `outbox/<node>/` syncs and only that node drains it (through the same approved target), and `knowledge/_ingest/<node>/` and `knowledge/_ingest/@<handle>/` are swept by that node, or the node hosting the handle, with the existing ingest reader; a picked-up file is removed and the removal syncs. Any writer of those folders can make every node send files and run ingest commands. Restart key. |
| `remote_beings` | Beings on other nodes that may use a chat's browser here, over an ssh forward of the console port: `<name>: { being, surface, slug, token_file }`, the token (32+ chars) relative to `EGPT_HOME`. Always boxed (filtered); read fresh per handshake, so removing an entry stops it. Absent = none. See "Remote beings" in §1. |
| `compaction` | After a quiet `cooling` (a duration like `3h`, default 2m; legacy `cooling_ms` still read), if the warm session grew past `ratio` of the context window (a share `0.2`/`"20%"` or tokens `"400k"`; the same for `critical_ratio` and `warn_gap`; haiku, sonnet and opus are 1M), optionally warning `alert_before` ahead of it (`compaction_alert_notice`; unset = no alert, none when `alert_before` >= `cooling`). Every key works at three tiers: the node block, `agents.<being>.conversation_defaults.compaction`, a conversation's own `compaction:`. Native-`/compact` it in place, native-`/compact` it in place (transcript.md keeps the full record). A compact that SUCCEEDS then arms the identity re-feed, exactly as `/agents refresh` does, so the being gets its identity back on its next turn — `/compact` rewrites the context, and the kickoff feed can be summarised out of it. A compact that fails arms nothing. The pre-compaction warning, the `alert_before` alert and the "compacted" notice go to `log_to_group` (eGPT Logs), or to `admin_channel` when that is unset (see the row above). `notice: chat` (default `log`) says them in the conversation itself instead; for a pinned being (one thread, several chats) it is read from the group's own entry and posts in that group, and a chat that cannot be posted in (app, mcp, failed send) falls back to the log. |
| `heartbeats` | Declarative timers — see §3. |
| `transcription_service` | Voice-note transcription — see §4. |

Agent types are resolved across layers, most-specific winning: `src/brains`
(built-in) < `config/agents` < a conversation's own `brains/`. A type's
`allowed_tools` LIST confines its file tools to the conversation dir +
`allowed_paths`; `allowed_tools: all` makes it trusted/unconfined. On a boxed
being (`sandbox`, or `sandboxed: true`) the list is not dropped: the CLI
enforces it (`dontAsk`), narrowed by the level's grant (a `regular` level has
no Bash for a `Bash(<bin>:*)` entry to scope). Point
`agents.egpt.configuration` at whichever type conversations run on — every
conversation resolves it FRESH every turn, so a repoint reaches all of them on
their very next turn (there is no per-conversation freeze).

### Templates

These text keys take `{word}` variables. Only the words listed are filled in;
any other `{word}` stays as written, so a typo shows. The list is `TEMPLATES` in
`src/tools/template.mjs`; a test keeps it in step with the code. Unset, a room
with a link (a Telegram topic) answers `/split` with its link.

| Key | Variables | Example |
|---|---|---|
| `group_title` | `{group}` the original chat's name, `{name}` the name typed after split (none: 5 random letters) | `{group}-{name}` → `SI+Familia-viaje` |
| `split.placeholder` | `{link}` the link that opens the fork (a Telegram topic; empty on WhatsApp) | `open it: {link}` → `open it: https://t.me/c/1234/77` |
| `split.opener` | `{group}` the original chat's name, `{handle}` the handle the command was typed to | `Fork of {group}` → `Fork of Familia` |
| `send.origin_template` | `{group}` the side group's name | `↪ from {group}: ` → `↪ from SI+Familia-viaje: ` |
| `compaction.handoff_prompt`, `compaction.welcome` | `{agent}` the being's handle, `{YYMMDD-HHMM}` the local time of the warning | `handoffs/{agent}.{YYMMDD-HHMM}.md` → `handoffs/e.261021-2030.md` |
| `compaction_alert_notice` | `{agent}` the being's handle, `{chat}` the conversation's name, `{in}` time left, `{percent}` how full | `compaction in {in}` → `compaction in 10m` |
| `compaction_warn_notice` | `{agent}` the being's handle, `{percent}` how full the conversation is, `{path}` the handoff file | `{agent} at {percent}%` → `e at 18%` |
| `heartbeats.<name>.post` | `{stdout}` the command's output, trimmed | `the prime is {stdout}` → `the prime is 1637` |

### System messages (`system_messages`, `language`)

Every line the node posts to its log channel (`log_to_group`, else `admin_channel`) is a
template in the `system_messages:` block, one key per kind. Unset, a key gives the text of the
`language` pack, else English (en_US), which is today's text exactly (the defaults below live in
`config/locales/en_US.yaml`); a blank string (`""`) means that line is not posted; `{placeholders}` are filled as
above, and the node's name is `{node}`. A line built from many optional parts is templated by
its frame, the assembled body being `{details}`. The pre-compaction bodies stay the top-level
`compaction_warn_notice` / `compaction_alert_notice`; their frame is `compaction_frame`. The
lifecycle lines (`going_down`, `started`, `back_up`, `pending_updates`) also go to the announce
chat: one template shapes both, and blanking it posts to neither. The daemon posts nothing
itself; its outcome and note arrive inside `back_up`'s `{details}`.

`language: es_VE` picks the pack `config/locales/es_VE.yaml` (shipped with the repo; `en_US` and `es_VE`):
Latin-American Spanish, same placeholders as English. Unset = `en_US`. An unknown language refuses
the config (`config_refused`, the running config stays). Both keys are hot. The lines are rendered
with the node config; a per-conversation `language` is not wired yet.

```yaml
system_messages:
  command_audit: "{sender}: {command} ({chat}){details}"
  lag_probe: ""        # no lag lines
```

| Key | Default | Variables |
|---|---|---|
| `command_audit` | `{command} in {chat} by {sender}{details}` | `{command}` the command, `/name`, or `alias 'x' → /name`; never its arguments, `{chat}` the conversation it was typed in, `{sender}` who typed it, `{outcome}` what a silent handler reports (/end); may be empty, `{details}` ' → {outcome}', or empty |
| `going_down` | `↻ {kind}… (pid {pid}){details}` | `{kind}` the lifecycle command: /restart, /upgrade, /upgrade full, /rewind, /standdown, `{pid}` the process that is going down, `{details}` ` · background work carries on: …` (a /restart or /upgrade the daemon's sessions outlive), or empty |
| `started` | `✅ egpt started ({sha}) pid {pid}{details}` | `{sha}` the commit the node came up on, `{pid}` the new process, `{subject}` the commit's subject line, `{details}` blank line + {subject}, or empty |
| `back_up` | `✅ egpt back up! ({head}) {pids}{details}` | `{head}` the commit, or 'old → new' when it changed, `{pids}` 'pid N', or 'pid old → new', `{kind}` the lifecycle command that led here; may be empty, `{outcome}` what /upgrade or /rewind did, from the daemon; may be empty, `{note}` the daemon's ⚠️ paragraph (a recovery, a migration that needs the operator); may be empty, `{subject}` the commit's subject line, `{details}` ' — {kind}: {outcome}', then the ⚠️ {note} paragraph, then the {subject} paragraph; each only when present |
| `pending_updates` | `⬆ pending: {details}{ask}` | `{details}` what is pending, joined with " · ", `{ask}` '. Apply now?' when a human still has to type something, else empty |
| `egpt_update_notice` | `⬆ {node} · {details}` | `{node}` this node's name (node_name), `{details}` eGPT N new commits on <branch> (from → to): <subjects> — what happens next |
| `egpt_update_stuck` | `⬆ {node} · {details}` | `{node}` this node's name (node_name), `{details}` why the daemon cannot be renewed automatically |
| `beeper_update_notice` | `⬆ {node} · {details}` | `{node}` this node's name (node_name), `{details}` Beeper <version> downloaded (running …) — what happens next |
| `beeper_update_start` | `🔄 {node} · Beeper {from} → {to} · restarting for update… {marker}` | `{node}` this node's name (node_name), `{from}` the version before, `{to}` the version after, `{marker}` the tag the result line replaces this one by; keep it in the template, else the result is posted as a new line |
| `beeper_update_result` | `🔄 {node} · Beeper {from} → {to}{details}` | `{node}` this node's name (node_name), `{from}` the version before, `{to}` the version after, `{details}` ' · restarted in N s · <connection> ✓ …', or ' · FAILED at <step>: <why>' … |
| `beeper_update_refused` | `{node} · {details}` | `{node}` this node's name (node_name), `{details}` why an automatic Beeper update did not start |
| `beeper_connection_gone` | `{node} · ⚠ Beeper connection '{connection}' has answered on no port for {minutes} min — no install answers its token (Beeper not running, a service that can no longer log on, or a revoked token)` | `{node}` this node's name (node_name), `{connection}` the connection name, `{minutes}` how long it has been silent |
| `beeper_connection_back` | `{node} · ✓ Beeper connection '{connection}' answers again ({url})` | `{node}` this node's name (node_name), `{connection}` the connection name, `{url}` where it answers |
| `media_flood` | `{node} · {details}` | `{node}` this node's name (node_name), `{details}` the new-chat burst notice |
| `send_rate_guard` | `{node} · send-rate guard paused {chat} — {why}` | `{node}` this node's name (node_name), `{chat}` the chat that was paused, `{why}` what tripped the guard |
| `lag_probe` | `{node} · {details}` | `{node}` this node's name (node_name), `{details}` the lag / recovered / sleep report |
| `undelivered` | `{node} · ⚠ {what}{being} not delivered to {title}{chat} — {reason}` | `{node}` this node's name (node_name), `{what}` opener, reply, limb …, `{being}` ' (handle)' of the being sending, or empty, `{title}` '"name" ' of the chat when it has one, or empty, `{chat}` the chat's id, `{reason}` why it was not delivered |
| `secret_changed` | `🔐 {node} · secret {name} {action} by {who} ({kind})` | `{node}`, `{name}` the secret (old → new for a rename; never its value), `{action}` created, changed, renamed or forgot history, `{who}`, `{kind}` plain, encrypted or history |
| `secret_opened` | `🔐 {node} · secrets page opened by {who}'s link` | `{node}`, `{who}` whose link was confirmed in chat |
| `public_error` | `{being} in {chat}: {text}` | `{being}` the public being, `{chat}` the chat, `{text}` the error line that would have gone to the chat |
| `drain_waiting` | `{node} · restart waiting {elapsed} for {details}. Send /restart force to proceed.` | `{node}` this node's name (node_name), `{elapsed}` how long the restart has waited, `{details}` the turns and background work it waits for |
| `config_refused` | `{node} · config.yaml change refused, the running config stays: {error}` | `{node}` this node's name (node_name), `{error}` why the new config.yaml was refused |
| `sync_refused` | `{node} · sync stays off: {why}` | `{node}` this node's name (node_name), `{why}` what keeps sync off (config sync) |
| `config_returned` | `{node} · ⚠ the node did not start with the saved {file}: the earlier version is back, the saved one is kept as {kept}.` | `{node}` this node's name (node_name), `{file}` the file, `{kept}` the name the saved one is kept under |
| `folder_mixed` | `{node} · ⚠ two chats in one folder, {folder}: {chat} and {other}. Nothing was moved; separate them by hand.` | `{node}` this node's name (node_name), `{folder}` <surface>/<folder>, `{chat}` the chat whose folder it is, `{other}` the other chat its transcripts name |
| `untranscribed_notes` | `{node} · voice notes still without a text (last 7 days): {count}, in {chats}` | `{node}` this node's name (node_name), `{count}` how many voice notes of the last 7 days have no text, `{chats}` the chats they are in, with how many when more than one. Once a day, only on a node with a `synced` transcription rung |
| `background_unanswered` | `{node} · {being} in {chat}: background task(s) {what} running {elapsed}, the being did not answer whether they are still needed.` | `{node}` this node's name (node_name), `{being}` the being's name, `{chat}` the conversation, `{what}` the background work, `{elapsed}` how long it has run |
| `login_captcha` | `login {site}: a CAPTCHA is blocking sign-in — solve it in the brain Chrome, then re-run /login {site}. (screenshot {bytes}B captured; image delivery pending)` | `{site}` the site, `{bytes}` the screenshot size |
| `compacted` | `🗜️ {who}{where} compacted its context{was}. The full history stays in its {transcript}.` | `{node}` this node's name (node_name), `{label}` the being's display name, `{chat}` the conversation; may be empty, `{tokens}` the size it was decided at, in tokens; may be empty, `{who}` '{node} · {label}', or {label} alone, `{where}` ' in {chat}', or empty, `{was}` ' (was Nk tokens)', or empty, `{transcript}` this node's transcript file: transcript.md, with sync on transcript.<node>.md |
| `compaction_frame` | `🗜️ {who}{where}: {text}` | `{node}` this node's name (node_name), `{label}` the being's display name, `{chat}` the conversation; may be empty, `{who}` '{node} · {label}', or {label} alone, `{where}` ' in {chat}', or empty, `{text}` compaction_warn_notice / compaction_alert_notice, already filled |

### Chatboxes (`limbs.http`)

A website chatbox is named under `limbs.http.chatboxes` and configured in its
own top-level block, further down `config.yaml`:

```yaml
limbs:
  http:
    port: 8095
    trust_proxy: true
    chatboxes: [ contoso_marketer, contoso_soporte ]   # each one a top-level block below

contoso_marketer:
  client_name: contoso         # optional, default the block's name; the id in the URL (/chat/contoso/widget.js) and the chat ids (http:contoso-<sid>)
  being: asesor
  seed: seeds/contoso
  title: "🐶 Agente Contoso SI"
  ui: [ plugins/chatboxes-egpt, plugins/contoso-skin ]   # the chatbox's UI: the plugin, the node's skin over it
  team_name: Equipo Contoso
  team_group: -1000000000102
  label: Marketer — website

contoso_soporte:
  client_name: democlient
  being: soporte
  identity: required
```

A chatbox's **team topic** (`team_group`) is a view of the visitor's conversation,
not a conversation of its own: it has no `conversations.yaml` entry, no folder and
no transcript. A line typed in it enters the visitor's conversation once (one
record in its transcript, shown in the widget) and wakes the chatbox's being there,
in the visitor's folder; the being's reply goes to the widget and the topic. A
`/<handle> …` command typed there by an allowed user runs in the visitor's
conversation. A topic of an older version keeps its entry and folder, unused and
unwritten: delete them by hand.

A block holds every chatbox key (`config/config-schema.mjs`, `limbs.http`), and
the limb's own strings (`ended`, the team topic's line on an end; `earlier`, its
recap's head) are written beside them. A `strings:` map in the block still works;
a key written beside it wins. `identity` is the mode (`off`, `optional`,
`required`); its text (the 401's message) goes in `strings: { identity: "…" }`.
`client_name` defaults to the block's name, so it is normally omitted (`support:` serves
`/chat/support/`). `url` is its old name and is still read (boot logs a rename hint; if both
are set, `client_name` wins). Keep the client of a chatbox that is already
live: its widget's address, its chat ids and its conversation folders all use it.

**The UI is a plugin, not core.** The bubble and the panel, their texts, the
waiting phrases, colours, face and each place's look are
[chatboxes-egpt](https://github.com/siran/chatboxes-egpt) (the widget, on Deep
Chat) with a skin folder over it (`skin.yaml` (`skin.json` still accepted), `skin.css`, images; the format is
in the plugin's README). Clone the plugin on the node, then list it and the
node's skin after it in the chatbox's `ui:` (or in `limbs.http.ui`, for every
chatbox with none). Relative folders are under EGPT_HOME. The limb serves those
folders' files at `/chat/<url>/<file>`, taking each file from the last folder that
has it. It also answers `GET /chat/<url>/info` with what the UI needs: `client`,
`title`, `max_chars`, `init`, `places`. The browser asks for `skin.json`; the limb serves it from the folder's `skin.yaml` (parsed, sent as JSON; a skin.yaml that does not parse is a 500 and a log line with its path and line), and in one folder skin.yaml beats skin.json. The page embeds `/chat/<url>/widget.js` as
before. A panel text still given in the block (`intro`, `send`, `waiting`, …) is
named in a boot line and ignored: move it to the skin's `skin.yaml`.

`init` (off by default):

```yaml
contoso_soporte:
  identity: required
  init: prime                  # true: record "(opened the chatbox, signed in as …)", no wake. prime: opening the chatbox sends the opening phrase
```

`init: prime`: **opening the chatbox sends the opening** — one message, the
phrase the widget sends with the init (`{kind: "init", prime_text}`), as the
visitor's first line. The phrase is the widget's, not core's: the embedding page's
(`data-prime-text` / `window.egptChatPrimeText`), else the plugin's default
(`prime_text` in the skin's `skin.yaml`). Core holds none. The line goes the
line's own path: over `max_chars` is a 413 (never truncated), the session rate
and `rate.turns_per_identity_per_hour` apply (a 429, counted once), it is
recorded on the panel and in the transcript, escaped like a line, and the being
answers it and the answer is posted. No notice goes to the being.

No phrase (the page gives none and the plugin's is empty): the init sends nothing
— no turn, no notice. The opening is not sent into a thread that already has
lines (a reload, another tab or device), and after the visitor's "end
conversation" core sends nothing: a later init (the fresh thread has no lines) sends the
opening again. With `init: true` a resumed session records nothing. `init` is off
by default; leaving it off disables opening messages entirely.

`prime_text:` in the client's block no longer exists: it is ignored and named in
a boot line (`prime_text — the chatbox UI's now …`). Move it to the plugin's
`skin.yaml` (`prime_text: …`).

`before_line` (off by default): a command the node runs, and waits for, before
each visitor line reaches the being: a typed line and the `init: prime` opening
(not a bare init).

```yaml
contoso_soporte:
  before_line:
    command: [/opt/acme/refresh.sh, --only, "{folder}"]   # argv list or one path, no shell; {folder}, {chat_id}, {client} filled
    timeout_ms: 8000                                      # default 8000; then the command is killed
    fail_text: "Sorry, I can't read right now. Try again in a moment."
```

stdin gets one JSON object, `{folder, chat_id, client, claims}` (`claims` is the
verified identity's, null when unsigned). Exit 0: the line goes on as usual.
Nonzero exit, a spawn error or the timeout: the being is not invoked, the line is
recorded only, and the chatbox's being says `fail_text` in that conversation
(transcript, widget, team topic). The log gets one line with the exit code or
`timeout` and the first 200 characters of stderr. Restart-only.

### Places

One chatbox, one conversation per signed user, in several kinds of page. The host
page says where it is with `data-place` on the widget's script tag, and the block
lists the places it may be:

```yaml
contoso_soporte:
  places: [ espacio, aula ]
```

A place name is lowercase letters, digits, `-` and `_`. A listed place reaches the
being as a prefix on that line, `(in espacio) …` (the init line: `(opened the
chatbox in espacio, signed in as …)`); the visitor's panel and the conversation
are the same in every place. An unknown or malformed `place` is logged and
ignored. What a place looks like (its css, the signed user's strip) is the
skin's, in `skin.yaml`.

The older form, `limbs.http.clients: { contoso: { … } }`, still works. If both
name the same client, the block wins and boot logs it. A name in `chatboxes` with
no block is logged and skipped. A change to a block takes a `/restart`, as any
change under `limbs` does.

### `/ayde` — the Contoso team's browser (staff access)

With `limbs.http.ayde: { on: true }`, the chatbox limb also serves a read-only
browser of the node's `EGPT_HOME` to the Contoso team (read-only, but for the
support line below), at:

```text
https://contoso.example/ayde/
```

The browser asks for a user and a password (HTTP Basic). Each user has a level;
each level reads everything the lower ones read:

| Level | Reads |
|---|---|
| `team` | the scope's conversations (below), except any path with a segment starting with `.` (`.secrets/`, `.credentials/`, `.ssh/`, dotfiles), which it never sees |
| `devs` | the scope's conversations, hidden entries included (`.credentials/`, the being's scoped temporary DB login, too), but a conversation's `.secrets/` (token-level secrets) |
| `admin` | the same as `devs`; the two differ only in `public_max_level` |
| `root` | everything under `EGPT_HOME`, as it is: every conversation, `config/`, `state/`, `secrets/`, `chrome/` and conversations' `.secrets/` |

The page is a dashboard with a side menu, showing only what the user's level
reaches; routes are hash routes (`#/chatbox/<client>/<key>` is stable, to share):

- **Home**: the user, level, the node's clock (`default_time_zone`) and a tile
  per chatbox (active chats, chats today, total, last line).
- **Chatboxes**: one entry per chatbox, titled by its `label` (e.g.
  `label: "Marketer — website"`), in config order (`limbs.http.chatboxes` first,
  then `clients:`). Its chats are on the left, Active | Past tabs and a search
  box (a chat is active while its last line is within the client's
  `session_days`). A row is a conversation: title, subtitle, user type, last
  update, message count, last line; with `conversation_by: identity`, one per
  user. The chat's room is in the centre (`transcript.md` as a conversation).
  Around it a panel: Card (`desktop/user.json`), Desktop, Files, Heartbeats,
  Outbox, Credentials (devs and above).
- **Conversations**: the Telegram groups and the rest, the same three zones.
- **Heartbeats**, **Scripts**, **Desktop**, **Credentials** (devs and above),
  **Files**: those of each conversation in the scope. Files is the folder
  browser; root also gets **Everything else**: the whole `EGPT_HOME` tree.

A chat's title and subtitle are the ones recorded in its `desktop/user.json`
when it starts; they come from the chatbox block's `chat_title` and
`chat_subtitle`, templates over the identity's claims as `topic_title` is
(`{abrin} {short_name} {username} {user_type}`, or any `{<claim>}` of the token;
defaults `"{abrin} · {short_name} · {username}"` and `"{user_type}"`). Else the
row shows name and username; an anonymous chat is **Visitor** and its first
line. Chat ids and folder names are in the tooltip. Nobody below root can list
`conversations/` itself.

`chat_title` also names a signed visitor's conversation folder, with no client
prefix, as a Telegram group's name names its folder (cut at 255 characters, and
renamed with its thread kept when a claim changes). With
`chat_title: "{abrin}-{user_type}-{username}-{short_name}"` the folder is
`conversations/http/abc-P-jdoe-Jane Doe/`. Two chats that render the same title
never share a folder: the second takes the tail of its chat id (`abc-3f9a1c`).
With `unique_title: true` (default false) that chat is refused instead: its line
gets a 409 `{"error":"title_taken"}`, nothing is saved, and the spine logs the
holder; a claim change onto a taken title keeps the current folder. Matching
ignores case. Set it only when the template names a unique claim (e.g.
`{username}`): two visitors who share a name would lock the second one out.
The chat id stays `http:<client>-<key>`. An unsigned visitor keeps
`<client>-<key>`; a conversation made before this is renamed when its signed
visitor next writes.

**Support line.** Any ayde user who reads a conversation can say a line into its
live chatbox session (`POST <ayde.path>/say`, `{client, key, text}`; the room has
a box for it). The visitor's widget shows it headed `Soporte · <user>`; the
heading is the chatbox block's `strings.support` (default `Soporte`). The line
is recorded as `support:<user>`; the being treats it as in mode `accum` (it
wakes only if the line addresses it, and then answers the visitor); the
visitor's own lines keep the conversation's mode. With no live session, 409.
The text never reaches the access log.

The scope is `limbs.http.ayde.scope`, a list of chat ids:

```yaml
limbs:
  http:
    ayde:
      on: true
      scope: ["tg:-1000000000101", "tg:-1000000000102", "tg:-1000000000103", "http:contoso-", "http:democlient-"]
```

Each entry is one of:

| Entry | Covers |
|---|---|
| `tg:<group>` | the Telegram group and every topic in it (`tg:<group>/<n>`); a `/split` fork lives in its parent's folder, so it comes with it |
| ending in `-` | every chat id that starts with it: `http:contoso-` is every chatbox session of the `contoso` client |
| any other chat id | that chat only, e.g. one topic `tg:<group>/<n>` |

The folders come from `config/conversations.yaml` by chat id, on each request,
never by folder name: a renamed folder keeps its access. With no `scope` (the
default), nobody below root sees a conversation, and boot logs that the scope
is empty.

A path above your level, or outside the scope, answers 401 in that level's
realm (`ayde devs`, `ayde root`), so the browser asks for a higher login. The
page shows such paths greyed. Each folder, file and download opened is logged,
and inside a conversation also appended to its `admin-access.log`. Nobody can
change or delete anything (`/say` only adds a chat line); a future delete of core files (`config/`, `state/`,
`secrets/`) will be root's only.

**Log out** (beside your name; `/ayde/logout`) answers 401 with no challenge and
runs a small script that overwrites each cached login with a reserved `logout`
user (granted nothing), so the next visit asks again. It works in Firefox and
Chrome. If a browser still holds the login, the page says so ("Still signed in —
close all windows"). `logout` cannot be a real ayde user.

Add, re-level or remove a user on the node, with the node's `EGPT_HOME`; on
Windows, `setup/ayde-user.cmd` does the same:

```text
node setup/ayde-user.mjs add <user> <team|devs|admin|root>   # asks the password twice; again: new password + level
node setup/ayde-user.mjs set-level <user> <level>
node setup/ayde-user.mjs remove <user>
node setup/ayde-user.mjs list                                # user + level only
printf '%s' "$PASSWORD" | node setup/ayde-user.mjs add <user> <level>   # scripted
```

The script writes `secrets/ayde.users`, never `config.yaml`. It never prints a
password or a hash. The limb reads the file on each request, so a change needs no
restart.

After 10 failed logins within 15 minutes, that address gets 429 for 15 minutes.
Behind a proxy, set `limbs.http.trust_proxy: true`; otherwise every login counts
against the proxy's address.

From the internet (a request through the proxy, which adds `X-Forwarded-For`),
only users up to `limbs.http.ayde.public_max_level` get in: `team` by default;
set `devs`, `admin` or `root` to open more. A higher user's right login there
answers 403 "The <level> level opens only from the internal network." — sign in
from the internal network instead. It is logged, and it is not a failed login.

**HTTPS only:** Basic sends the password with every request. The site's proxy
must be HTTPS, and the hop from the proxy to the node must stay private
(Contoso: the website proxy → `edw.example.internal:8095`, beside `/chat/`).

---

## 3. Heartbeats + textecutables

A heartbeat is a declarative timer: `<name>: { <trigger>, <action> }`. It can
live in the node's `heartbeats:` config block, or in any conversation's /
room's own `config.yaml`.

- **Trigger** — `frequency: <ms|"30s"|"5m"|"1.5h">` (recurring) OR `when: <one-shot
  wall-clock time>` (`7/2/2026 8:20a`, `2026-07-02T08:20`, ...; zone from
  `default_time_zone`; with a `Z` or `-05:00` offset, `2026-07-02T08:20-05:00`,
  that exact instant, any zone ignored) OR `daily: "HH:MM"` or a list `daily: ["07:00", "10:00", "13:00"]`
  (every day at that 24-hour time, or at each of them, in `time_zone:`, default
  `default_time_zone`; each time once per local day, a missed window is skipped
  and a restart late-runs only the latest due time; last fire kept in
  `state/heartbeats-daily.json`). More than one set =
  invalid, skipped.
- **Action** — `command: <shell line>` OR `script_path: <script.x.md>` (sugar that
  runs a textecutable). Both set = invalid, skipped. The path is relative to the
  folder the beat was declared in — the chat/room folder, or the checkout for a
  node-level beat — **not** to a `scripts/` subfolder. (This key was `ai_run:`
  until 2026-08-22; an entry still carrying it is invalid, skipped + logged.)
  With `agent: <handle>`, a `script_path:` or a one-line `prompt:` runs as that
  being's turn, and its reply is posted into the chat (empty or "…" posts nothing).
- **`check: <shell command>`** (on an `agent:` + `prompt:` beat) — code looks first, the being
  is woken only when there is something new. At the beat's time (after the browser starts, with
  `browser: true`) the command runs; each non-empty line of its output is an item, and items seen
  in earlier runs are dropped. Nothing new: no turn, nothing posted, one log line. Otherwise the
  turn runs with its prompt followed by the new items (20 shown, 300 characters each, the rest
  counted), as data. A check that fails, times out (3 min) or is refused still runs the turn, its
  prompt saying why; exit 0 with no output means nothing. Items are recorded (as hashes, in
  `state/heartbeats-seen.json`, 1000 per beat) only when the turn ended well, so a failed turn
  gets them again. A beat a being wrote runs its check in the box or not at all; an operator's beat with `browser: true` runs its check with its chat's browser link in the environment (`EGPT_CDP`, filtered as for a boxed being, revoked when the check ends; not minted → the turn runs, its prompt saying why). The app shows
  `checked: nothing new` / `checked: N new` as the last result.
- **`to: <chat>`** (on a `post:` or `agent:` beat, e.g. `to: "App Movil"` or
  `to: General`) — everything the beat posts goes to that chat instead of its own.
  The name is resolved like `/msg`'s, when the beat fires. An `agent:` beat may post
  only where that being already answers; a `command:` beat only in its own
  conversation's topics/forks; never a chatbox. Ambiguous, unknown or not allowed →
  FAILED, nothing posted.
- **`/media <path> [caption]`** as an own line of a beat's output sends the file as
  media (to the beat's chat, or its `to:`); the file must be in the beat's own
  folder, else the run is FAILED. `/reply`, `/react`, `/edit` lines are stripped, not run.
- **Pause / Run now** (the operator's app: Work → Heartbeats) — a paused beat stays
  in its file and is skipped by its schedule; the pause is kept in
  `state/heartbeats-paused.json` (Resume, or delete its entry, to undo) and shown as
  `paused:` in `heartbeats.readonly.yaml`. Run now fires a beat once, paused or not.
  `alive` cannot be paused.
- **Edit / Delete / New** (same screen) — a beat that is its own `heartbeats/<name>.yaml` can be edited (the
  loader must accept the text, else the file is put back) or deleted (the file moves to `heartbeats/.deleted/`,
  never destroyed); beats declared in a config.yaml are listed read-only. **New** starts from a suggestion
  (`config/skeletons/heartbeat-suggestions.yaml`), in the chat you pick, and starts paused.
- **Scripts** (Work → Scripts) — the same for a conversation's `scripts/*.x.md` textecutables: list by chat, edit, delete (moved to
  `scripts/.deleted/`), **New** from `config/skeletons/script-suggestions.yaml`. Plain files: nothing to reload, nothing validated.

The spine materializes the resolved set to `~/.egpt/heartbeats.readonly.yaml` —
at the profile root, beside `config.readonly.yaml` and
`conversations.readonly.yaml` (spine-written — don't edit them; edit the rung
file instead). Every row names its `source:`, the file it was read from.
`heartbeats` is the config resolver's one UNION block: an entity declaring a beat
CONTRIBUTES one, it never replaces the node's. **Config refresh:** a rung-file
edit takes effect automatically on the next inbound message (or at boot/restart)
— no action needed, no file to delete (new chat folders picked up the same way).
Paste-ready template: `config/skeletons/heartbeats.yaml`.

A **textecutable** is a `*.x.md` file whose interpreter is one fresh `claude`
turn with tools — the file IS the program (numbered steps, run in the file's own
folder). The `.x.md` double extension is consent (a plain `.md` never runs). Each
run appends to `<name>.x.md.log`. Template: `config/skeletons/script.x.md`. Point
a heartbeat at one with `script_path:`. There is no `/x` command.

---

## 4. Transcription

Voice notes are transcribed by a per-note fallback **chain**: each engine in
`fallback_order` is tried in order, first transcript wins. Configure under
`transcription_service`; `use_config` names the active profile (the one line that
differs machine-to-machine). Engine `type`s:

- `whisper-server-remote` — POST to another node's GPU worker (`endpoint` +
  shared HMAC `token`; a dead server just costs a fallback).
- `whisper-server-local` — a resident whisper.cpp server (lazy-spawned).
- `whisper-server-ecs` — a whisper.cpp server in an AWS ECS service that sleeps
  at desired count 0 (`cluster`, `service`, `region`, `port`). A note sets it to 1
  and waits up to `wake_timeout_ms` (default 240000) for a running task whose
  server answers, then decodes there; notes arriving meanwhile share that wake.
  After `idle_stop_ms` (default 1200000) with no note in flight it goes back to 0;
  at boot an awake service gets the same idle stop. A timeout or AWS error falls
  through to the next engine; for `cooldown_ms` (default 600000) after that, a
  note makes one quick check (is a task already up and answering?) and never
  waits or wakes. `credentials` names `secrets/<name>` (line 1 key id,
  line 2 secret; needs ecs:UpdateService/DescribeServices on the service and
  ecs:ListTasks/DescribeTasks in the cluster). Its `language` wins over the cli's.
  Optional: `poll_ms` (5000), `connect_timeout_ms` (3000), `timeout_ms` (decode, 120000).
- `synced` — another node's transcription of the same note, read from its
  `transcript.<from>.md` in the shared conversation folders (`from`, `wait_s` 120,
  `poll_ms` 2000), found by chat id when the folder has another name there. A text that
  arrives after the wait is recorded within the hour, for notes of the last 7 days: no
  being is woken and nothing is posted in the chat. Once a day, from 09:00, the notes
  still without a text are listed in `log_to_group`. With `ask: true` the node also asks
  `from` for a note it never hears, through `knowledge/_transcribe/<from>/` (needs `sync`
  knowledge; `keep_h` 168); that node answers only when its profile has
  `answer_with: [<rung>]`.
- `whisper-cli` — per-note binary; the always-available floor.

A change of *winning* engine posts one `⚠️`/`✅` to the operator Self-DM
(transition-only, never per note).

---

## 5. Operational notes

- **The node runs the current checkout.** `/restart` boots whatever is checked
  out — never restart with uncommitted edits mid-flight. The going-down and
  back-up lines land in the first admin chat of whatsapp (the Self-DM), else of
  telegram, else of any other surface (`networks.<surface>.admin_chat_ids`).
- **Liveness** = the mtime of `state/alive.txt` (the alive heartbeat rewrites it
  each tick); the daemon's deadman respawns a wedged spine. The spine pid lives
  in `state/spine.pid` (singleton guard).
- **Install sanity check:** `node setup/verify-install.mjs [egptHome]`
  (read-only) probes the live node — the Session 1 task and the Session 0 service,
  profile shape, liveness, `claude` on PATH.
- **Two nodes on one Beeper double-answer every `@e`** — only run one spine
  against a given Beeper Desktop login.
