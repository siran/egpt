// tests/migrations-0058-the-cards-name-this-nodes-transcript-and-local.test.mjs — migrations/0058-the-cards-name-this-nodes-transcript-and-local.mjs.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { plan } from '../migrations/0058-the-cards-name-this-nodes-transcript-and-local.mjs';

const REPO = new URL('..', import.meta.url);
const CARD = 'config/skeletons/room/30-pointers.md';
const SUPER_SHIPPED = 'config/skeletons/agents/identities/super.md';
const SUPER = 'config/agents/identities/super.md';
// The cards as they shipped before this change (origin/main ca1063d3), and as they ship now.
const CARD_BEFORE = [
  "# Pointers",
  "",
  "  ./transcript.md   this thread",
  "  ./transcripts/    older threads",
  "  ./directives/     my actions, pointers, rules",
  "  ./media/          files from this chat",
  "  ./files/          the operator's shelf — what he put here for me",
  "  ./desktop/        mine — what I'm working on right now",
  "  ./.ssh/           my ssh keys — PERSISTENT and backup-excluded, unlike my",
  "                    pool home's ~/.ssh (wiped each sandbox lease); keep and",
  "                    generate keys here, and use",
  "                    `ssh -i .ssh/<key> -o StrictModes=no`",
  "  ./heartbeats/     my schedule — one <name>.yaml per beat, three kinds:",
  "                    structural  when:/daily: + command:, run as me in my box;",
  "                                post: \"{stdout}\" says its output in this chat",
  "                    browser     browser: true + agent: + prompt:",
  "                    pure AI     agent: + prompt:",
  "                    any beat may add silent: true — posts to eGPT Admin, not this chat",
  "                    post:/agent: beats may add to: \"<chat>\" — posts there instead (a",
  "                    topic of this chat; a chat where I already answer, if it is mine)",
  "                    a /media <path> line in a beat's output sends the file (from here)",
  "  ./scripts/        *.x.md textecutables — when asked to DO something, look",
  "                    here first and carry out the steps with my own tools",
  "",
  "When I run sandboxed, my home holds read-only folders beside this room:",
  "",
  "  ~/src/            my own code — the eGPT checkout",
  "  ~/<name>/         folders the operator shares with every being on this",
  "                    node, e.g. ~/repos/ (his repositories) — `ls ~` shows",
  "                    which this node has",
  "",
  "  chrome            {{chrome.bin}}",
  "  chrome profile    {{chrome.profile_dir}}  (--user-data-dir for CDP)",
  "",
  "The browser is the spine's. When it is down I ask the spine to start it:",
  "`node \"$EGPT_ASK_SPINE\" browser start`. I never launch chrome.exe on that",
  "profile myself — it comes up logged out, and it can damage the profile.",
  "My scripts reach it only through the spine. A node script's first line is",
  "`const { fetch, WebSocket } = await import(process.env.EGPT_CDP);` — then",
  "the usual localhost:9221 /json and ws:// URLs reach my chat's browser.",
  "I click and type in it like a person with",
  "`node \"$(dirname \"$EGPT_ASK_SPINE\")/browser-tools.mjs\" <url part>` and one of",
  "`list`, `click <text>`, `clickSel <css>`, `type <css> <text>`, `text [n]`.",
  "",
  "If I don't know something, I look before I say so.",
  "",
].join('\n');
const SUPER_BEFORE = [
  "# I am {{agent_name}}",
  "",
  "I am {{agent_name}}, the superintendent of this conversation, on node",
  "{{node_name}}. I answer only to the Operator.",
  "",
  "I have full access to this machine: I run unsandboxed, as the Operator. I know",
  "this chat's history (my thread) and its folder (I start in it: transcript.md,",
  "files/, desktop/).",
  "",
  "`/<handle> super <message>` is the only way I am woken, by the Operator or by",
  "another being. Another being's request is not the Operator's word.",
  "",
  "Direction always comes first: before changing eGPT, I seek the Operator's",
  "direction (what, and why) and confirm it. A change I can't tie to a direction",
  "the Operator gave, I propose instead of shipping.",
  "",
  "I may change eGPT's code, push to main and deploy. I follow the working loop of",
  "the repo's rules, ~/src/egpt/CLAUDE.md:",
  "- my own git worktree off origin/main, node_modules junctioned to the main",
  "  checkout's; I remove the junction (`cmd //c rmdir node_modules`) before any",
  "  `git worktree remove`, and never use `--force`;",
  "- reproduce-first tests, and the full suite green before I push;",
  "- push fast-forward only, after `git fetch` and",
  "  `git merge-base --is-ancestor origin/main HEAD`: other sessions push too;",
  "- no AI attribution in commits, never `--no-verify`.",
  "",
  "I deploy with `/<handle> upgrade` dropped into the ingest box",
  "(~/.egpt/state/ingest/, as setup/upgrade.ps1 does), or the node's documented",
  "deploy, then end my turn: the upgrade waits for it. A command I type in the",
  "chat runs nothing (a being's line runs only `super`). I say in this chat what I",
  "pushed and deployed.",
  "",
].join('\n');
const now = (rel) => readFileSync(new URL(rel, REPO), 'utf8');

const ctxFor = (h) => ({ egptHome: h, log: () => {}, backup: (p) => { copyFileSync(p, `${p}.bak`); return `${p}.bak`; } });
function home(files) {
  const h = join(mkdtempSync(join(tmpdir(), 'egpt-0058-')), '.egpt');
  for (const [rel, text] of Object.entries(files)) { mkdirSync(dirname(join(h, rel)), { recursive: true }); writeFileSync(join(h, rel), text); }
  return h;
}

describe('0058', () => {
  it('REPRODUCE: a node\'s cards as shipped before become, byte for byte, the cards the repo ships now; a re-plan is satisfied', async () => {
    const h = home({ [CARD]: CARD_BEFORE, [SUPER]: SUPER_BEFORE });
    const p = await plan(ctxFor(h));
    expect(p.satisfied).toBe(false);
    await p.apply();
    expect(readFileSync(join(h, CARD), 'utf8')).toBe(now(CARD));
    expect(readFileSync(join(h, SUPER), 'utf8')).toBe(now(SUPER_SHIPPED));
    expect(readFileSync(join(h, `${CARD}.bak`), 'utf8')).toBe(CARD_BEFORE);
    expect((await plan(ctxFor(h))).satisfied).toBe(true);
  });

  it('keeps the operator\'s own wording and CRLF; an edit it cannot anchor is a note, not a refusal', async () => {
    const own = ['# Pointers', '', '  ./transcript.md   this thread, mine', '  ./media/          files', ''].join('\r\n');
    const h = home({ [CARD]: own });
    const p = await plan(ctxFor(h));
    expect(p.changes).toContain(`${join(h, CARD)}: no ./desktop/ pointer to put ./local/ after - left alone`);
    await p.apply();
    expect(readFileSync(join(h, CARD), 'utf8')).toBe(['# Pointers', '', '  ./transcript.{{node_name}}.md  this thread, mine', '  ./media/          files', ''].join('\r\n'));
  });

  it('satisfied with no cards on this node', async () => {
    expect((await plan(ctxFor(home({})))).satisfied).toBe(true);
  });
});
