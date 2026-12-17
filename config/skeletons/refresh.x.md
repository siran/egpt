<!--
  scripts/refresh.x.md — seeded by the spine beside a being's handoffs; yours to edit, never overwritten.
  A textecutable: ask the being to follow it ("follow scripts/refresh.x.md"), or point an `agent:` heartbeat at it.
  Reads what the OTHER nodes' beings wrote (handoffs and memory), newest first. Read-only except its own cursor.
-->
You are refreshing your context with what the beings on the other nodes know. Do the steps in order and reply with the summary.

Paths: EGPT_HOME is the env var of that name, else `~/.egpt`. KNOWLEDGE is `$EGPT_HOME/knowledge`; MY_NODE is `node_name` in
`$EGPT_HOME/config/config.yaml`, lowercased. This file's folder is `scripts/`; your room folder is its parent, and your cursor
is `<room folder>/local/refresh.cursor.json` (per node: it is published only as a node-named copy; create `local/` if missing).

KNOWLEDGE has one folder per node: `KNOWLEDGE/<node>/<surface>/<slug>/handoffs/*.md` and
`.../<surface>/<slug>/memory.<being>/*.md` (`MEMORY.md` is the index, one `.md` per fact). Read only `handoffs/` and `memory.*/`: never a `.jsonl`, `secrets/` or `ssh/`, and never a whole transcript. Never write into KNOWLEDGE: a node writes only its own folder.

1. List the node folders in KNOWLEDGE other than MY_NODE. None, or no files: reply `nothing from other nodes yet` and stop.
2. Read the cursor: a JSON object, file path (relative to KNOWLEDGE) -> its mtime in ms when you last read it. Missing = first run.
3. List every `.md` under those node folders with its mtime, newest first. Keep those whose mtime is newer than the cursor's, or
   that the cursor lacks. On a first run keep only the 5 newest handoffs and the `MEMORY.md` indexes.
4. Handoffs: read the new ones, newest first, at most 8; the older ones only by their first lines.
5. Memory: read each new `MEMORY.md` index first (one line per fact). Open a fact file only when its line bears on your work or
   its file is new; skip the rest.
6. Write the cursor: every file you listed in step 3, with its mtime, merged over what the cursor held. Do this last.
7. Reply with a SHORT summary: per node, what is new (handoff titles and dates, memory facts added or changed) and anything that
   asks something of you. If nothing is new, reply `nothing new since the last refresh`.
