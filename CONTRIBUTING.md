# Contributing to eGPT

## Attribution

Every change to eGPT is attributed to the person who made or asked for it.

- **Author** is that person: their name and email, in the commit's author field.
- **AI tools get no credit lines.** No `Co-Authored-By:` for a model, no "Generated with …" lines, in commit messages or pull-request descriptions. This holds whether the code was written by hand, by Claude Code, by an eGPT being or by any other assistant.
- **Merging someone else's work:** if their commits carry an AI credit line, re-create the change as a new commit with them as author and the line removed, and name their original commit in the message. Example: `0c7b981` (author Dani), from his `0a2fc04`.
- **The guard:** a `commit-msg` hook that refuses AI credit lines. On the operator's machines it is installed from `C:\Users\user\src\tools\git-no-ai-attribution` (`install-no-ai-attribution-hook.cmd`). Never bypass it with `--no-verify`.
- **Misattributed, left as is:** history is not rewritten. These commits, made on Dani's node HER, carry An as author by mistake and are Dani's: `21c2f322`, `46dcc762`, `80a7f437`, `ccd4e541`, `c277c4a2`, `9bd049fc`, `86c7b697`, `ad7d4048`. There may be others.

## Config keys

A new top-level config key ships a commented example in its skeleton (`config/skeletons/*.yaml`); `tests/skeletons.test.mjs` enforces it.

## Never kill node by image name

`taskkill /IM node.exe` (or `Stop-Process -Name node`) ends the daemon, the spine and every held claude session on the node, in any session the caller can reach. On 2026-12-10 it took the node down at 00:04, 00:06 and 00:19. Kill by PID (`taskkill /PID <pid> /T /F`) and only processes you started.
