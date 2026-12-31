# coban

[![ci](https://github.com/cenkerarin/coban/actions/workflows/ci.yml/badge.svg)](https://github.com/cenkerarin/coban/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**One orchestrator agent splits your request and hands the pieces to many AI coding agents** — several Claude Code
accounts, Codex, OpenCode, Cursor — while they message each other over direct messages and a shared board. You watch
and steer it all from one terminal screen.

```sh
npm install -g coban      # Node >= 24, macOS or Linux
cd ~/your-project && coban
```

![coban: conversation feed, agent graph and chat](docs/screenshot.svg)

<sub>Rendered by `npm run snapshot` with scripted demo agents. Left: who said what to whom. Middle: the orchestrator
and its workers — the dots on the edges are messages in flight. Right: the focused agent's real terminal.</sub>

## Why

- **Use all your accounts.** Hit a usage limit on one Claude account and coban hands the task to the least-spent one.
- **Parallel work without chaos.** Workers get small, scoped tasks with the exact code they need inlined, and tell
  each other about interface changes on the board.
- **You stay in control.** Permission questions from every agent land in one place and you answer them in a keystroke.
- **Plain tools.** Agents are the real CLIs in real terminals. No new agent runtime, no MCP server.

*Çoban* is Turkish for shepherd. The UI labels and the prompts coban gives agents are in Turkish for now.

## A session in four steps

1. **Start** `coban` in your project and pick the orchestrator with the `+` bubble (it defaults to your first profile).
2. **Ask** in the chat, e.g. *"add a login endpoint and a login form, with tests"*.
3. **Watch** the orchestrator run `coban map`, spawn workers (`api`, `istemci`, `test`), and give each its task and code.
   Workers post decisions to the board and message each other; packets travel along the graph edges.
4. **Answer** permission questions when a worker turns `blocked`, then read the orchestrator's summary.

**Approvals in one place** — a worker turns red and its permission question appears in the box at the bottom right;
answer with `y` / `a` (always) / `r` (reject) without leaving the chat.

![approvals](docs/approvals.svg)

**Usage per account** — the status bar shows each account's 5-hour usage, and the orchestrator hands new work to the
least-spent one.

![usage](docs/usage.svg)

> **Status: early (v0.3).** Its author runs it with three Claude accounts; Codex, OpenCode and Cursor
> profiles are wired up but barely tested. Issues and PRs welcome.

## How it works

- **One screen, three columns.** A conversation feed (messages, board notes, lifecycle events), the agent graph,
  and the focused agent's terminal — your chat. Under 140 columns the feed hides; under 100 the graph stacks above
  the chat.
- **Real agents, real terminals.** Every agent runs in its own PTY; coban emulates the screen (xterm) and reads a
  status from it: `working`, `blocked` (permission prompt), `limited` (usage limit), `idle`, `exited`.
- **The orchestrator drives a CLI, not an MCP server.** Pick its profile with the `+` bubble; it starts with a
  system prompt that teaches it the `coban` command, which talks to the app over a unix socket. Anything that can
  run a shell command can take part.
- **Alive, not busy.** Messages travel along the edges as packets (board notes fan out to everyone), working agents
  breathe, blocked ones blink, new ones fade in. Frames are drawn only while something moves.
- **Faces and balloons.** Worker bubbles wear a face: eyes roll while working (with a `yazıyor…` tag), a hand
  waves on a permission prompt, `(╥_╥)` on an error. While working it narrates its last tool call from its screen
  (`hub.ts düzenliyorum…`, `testleri koşuyorum…`, at most every 8 s). A new worker says `Merhaba!`; one that finishes (idle after
  work, or a clean exit) says `Bitti! ✓ <the start of its report>` or a line like `Hallettim ✓` for ~3 s, and a
  removed one shrinks and fades out of the graph. Narrow bubbles keep the one-cell glyph; `COBAN_NO_ANIM=1` or
  `NO_COLOR` turns all of this off. A balloon that sits still costs no frames.

```
coban agents                                   agents, model, status
coban map [subdir]                             repo map: files, line counts, symbol:line
coban spawn <profile> "<task>" [--name x] [--cwd dir] [--ctx where]...
                                               --ctx "file#sym1,sym2" | "file:10-80" | "file"
                                               inlines that code (line-numbered) into the task
coban post <id|user|all> "<message>"           direct message (queued until idle) or a board note (all)
coban inbox                                    your direct messages + board notes you haven't seen
coban board [--limit n]                        recent board notes
coban wait [id...] [--timeout s]               returns when an agent settles or mail arrives
coban read <id> [--lines n] [--raw]            an agent's screen, UI chrome stripped
coban approvals                                agents waiting on a permission question, parsed
coban approve <id> [yes|always|no]             answer it (always = the "Yes, and …" option)
coban key <id> <keys...>                       enter esc up down tab y 1 2 ...
coban export [--out file.md]                   history as a Markdown report (timeline, worker table, board decisions)
coban usage                                    per-account usage, least spent first
coban token set|ls|rm <profile>                long-lived Claude token per profile (see Accounts)
coban doctor [--json]                          check Node, config, profile CLIs, Claude logins, socket, git (exit 1 on failure)
coban merge <id> [--no-test] [--rm]            merge a worker's worktree branch into the current branch (undone on conflict / failing test)
coban kill <id> [--done|--force] · coban log   every command takes --json
```

## Install

Requires Node ≥ 24 on macOS or Linux.

```sh
npm install -g coban
cd ~/your-project && coban
```

### First run

On first start coban writes `~/.config/coban/config.json` and only offers what it finds: `claude`, `codex`,
`opencode` and `cursor-agent` that are on your `PATH`. A plain `claude` login (`~/.claude`) becomes profile `h1`.
Add more Claude accounts with `coban account add` (run it while the app is closed): it opens `claude` for the next
free profile (`h2`, `h3`...) in its own `~/.claude-hesapN` dir, you log in in the browser and type `/exit`, and the
profile is written to the config. Edit the file any time (see Config below): coban re-reads it before the next
spawn, so a changed model or a new profile applies without a restart (running agents keep theirs).

Note: the prompts coban gives the orchestrator and workers, and `coban --help`, are currently in Turkish.

### Troubleshooting

Run `coban doctor` first: it checks Node, the config, each profile's CLI on `PATH`, Claude login dirs, the socket and git, and suggests a fix per line.

| symptom | fix |
|---|---|
| `SyntaxError` / `ERR_UNKNOWN_FILE_EXTENSION` on start | Node is too old, check `node -v` (needs ≥ 24) |
| agent shows `✗ hata` (error) | it can't work at all: logged out (`cursor-agent login`, `codex login`), expired token, or its model provider rejects requests. coban tells the orchestrator, which should move the task. For Claude, log in with the profile's `CLAUDE_CONFIG_DIR` |
| a profile is missing | its CLI is not on `PATH` when coban first ran: install it and delete the config file, or add the profile by hand |
| `coban çalışmıyor` from a `coban ...` command | open the TUI first with plain `coban`: those commands talk to the running app |
| stale socket after a crash | `rm ~/.coban/coban.sock` (coban also replaces it at start) |
| workers were still running when coban quit or crashed | coban keeps unfinished workers and queued jobs in `~/.coban/session.json` (`0600`; `COBAN_SESSION` moves it), rewritten on every change so even `kill -9` leaves it. The next session sends the orchestrator (or you, if none starts within ~15 s) one notice listing them (id, profile, task, cwd, worktree/branch, owner, or "never started"). Nothing is restarted: check `git status`/`git log` and decide. Finished workers, manual agents and the orchestrator are not listed |
| Codex: `coban: connect EPERM` / can't commit in a worktree | coban launches codex with a permission profile `coban` (`-c default_permissions="coban"`, extends `:workspace`) that allows only coban's socket as a unix socket and turns on codex's network proxy with no domain allowed, so `coban` works but the internet stays off; `"network": true` drops the proxy (full network). In a `--worktree` checkout the shared git dir and the worktree's git dir are added as writable so it can `git commit`. Applies to codex workers started after coban restarts. If your profile sets its own `--sandbox`/`permissions`, it must allow the socket itself |
| Cursor asks before every `coban` call | add `"Shell(coban)"` to `permissions.allow` in `~/.cursor/cli-config.json`, or answer from coban's approval box |

### From source (development)

In a clone, TypeScript runs directly with no build step:

```sh
git clone https://github.com/cenkerarin/coban && cd coban
npm install
ln -s "$PWD/bin/coban" ~/.local/bin/coban
cd ~/your-project && coban
```

`npm run build` compiles to `dist/`, which `bin/coban` prefers when present — unless `dist/cli.js` is older than any
`src/**/*.ts`, `package.json` or `tsconfig.build.json` (say, after a `git pull` without a rebuild): then it runs
`src/cli.ts` directly (a one-line note goes to stderr when it is a terminal). `COBAN_FROM_SRC=1` always runs `src/`.

## Config

`~/.config/coban/config.json` is created on first run. A profile is a command plus env vars, so several accounts
are just different `CLAUDE_CONFIG_DIR`s:

```json
{
  "orchestrator": "h1",
  "orchestratorModel": "claude-sonnet-5-5",
  "profiles": [
    { "id": "h1", "title": "Claude H1", "cmd": "claude --allowedTools 'Bash(coban:*)'", "model": "claude-opus-5-5",
      "promptArg": "-- {prompt}", "env": { "CLAUDE_CONFIG_DIR": "~/.claude-hesap1" }, "color": "#F6D5C8" },
    { "id": "h2", "title": "Claude H2", "cmd": "claude --allowedTools 'Bash(coban:*)'", "model": "claude-sonnet-5-5",
      "promptArg": "-- {prompt}", "env": { "CLAUDE_CONFIG_DIR": "~/.claude-hesap2" }, "limit5h": 4000000 },
    { "id": "codex", "title": "Codex", "cmd": "codex", "promptArg": "{prompt}" }
  ]
}
```

`model` is appended as `--model <model>`; `orchestratorModel` overrides it for the profile running as orchestrator —
coordination is mostly reading and routing, so a cheaper model there saves the most.
`autoOrchestrator` (optional, default off): `true` starts the `orchestrator` profile as soon as coban opens, without
waiting for the picker; a profile id starts that profile instead. Meant for a hub with no one at the screen (see
[Running on a headless server](#running-on-a-headless-server)); an unknown profile is one line in the feed.

`gece` (optional, default off) turns on the [night shift](#gece-vardiyası-coban-gece).

## Notifications

On macOS coban shows a notification only when you actually need to act:

- **Blocked worker:** sent only if the worker stays *continuously* blocked for `notifyDelay` seconds (default 20) and
  its screen still shows a real permission/approval prompt. If the orchestrator or a standing rule answers sooner, nothing
  appears. The pending notice is cancelled on any status change or kill.
- **No notice** for the orchestrator's own blocks or for `manual` agents, nor for a blocked screen that is not a
  recognisable prompt.
- **Usage limit** (`limited`) notifies immediately (rare).
- The same agent+state repeats at most once per 5 minutes.

Config: `"notify": false` turns it off, `"notifyDelay": 30` changes the delay (seconds). `COBAN_NO_NOTIFY=1` also disables it.

## Phone (Telegram)

Optional and off by default: with it, coban sends what needs you to Telegram, and you answer from the phone. Several
people can be linked, each in their own private chat with the bot, all with the same rights.
The bot long-polls Telegram (no open port on the Mac); it runs inside the coban window's process, so it only answers
while coban is open (messages sent while it was closed are dropped, never replayed, unless an
[external update source](#external-update-source-telegramsource) keeps them).

**Setup (once, by you):**

1. In Telegram, create a bot with **@BotFather** and copy its token.
2. Put the token in the login Keychain (it is stored nowhere else: not in config, logs or history; you type it at the
   prompt, it never appears in your shell history):
   `security add-generic-password -s coban/telegram-bot -a coban -w`
3. Send the bot any message (e.g. `/start`) from a private chat, then run `coban telegram link [--ad <name>]` in your
   own terminal: it shows the chat that wrote last and, on `y`, adds it to `"telegram": { "users": [{ "ad", "chatId" }] }`
   in `config.json` (the first one without `--ad` is `sahip`; an already linked chat given another `--ad` is renamed).
   `coban telegram unlink <name>` removes someone, `coban telegram list` shows who is linked. An old
   `"telegram": { "chatId": … }` still works (as `sahip`) and is rewritten on the next link. (Link/unlink are refused
   inside an agent and from the phone.)
4. Reopen coban.
5. **Turn on two-step verification in Telegram.** Whoever holds that Telegram account can approve gates and permission
   prompts.

**To the phone** (each event once; text is redacted (JWTs, PEM keys, `sk-`/`ghp_`/`xox?-` tokens, long base64) and cut
at 1500 characters — a gate at 4000, a message to you at 12000, split into several messages past Telegram's limit):
- `⛔` gate opened, with ✅ Onayla / ❌ Reddet;
- `🔐` worker waiting for permission (after `notifyDelay`, like the macOS notice), with Evet / Hayır (never "always");
- `📋` plan waiting, with Onayla / Reddet;
- info without buttons: worker done, stuck, usage limit, and messages to you (`coban post user`).

Every message has a **bold title line written by coban** (`💬 brifing`, `⛔ gate #12 · w1`, `🔐 w1 … izin istiyor`), then
the body as plain lines; past 12 lines the rest folds into an expandable quote (unless the text has its own
`--- ayrıntı`: then that is the fold). All text anyone sent is HTML-escaped,
so nothing in it can become markup or pass for coban's title (Telegram `parse_mode=HTML`; if Telegram ever refuses the
HTML the same message goes out as plain text). In `coban post` text (agents, scripts with `--as`) two lines mean
something on the phone, nothing else does:

```
## Sabah brifingi      → bold heading (as the first line: joins the title, "💬 brifing · Sabah brifingi")
--- ayrıntı            → everything after it goes into the folded quote
```

Everything goes to every linked person. After a decision the decider's message is edited to `— ✅ onaylandı (telefon)
14:32`, the others' to `— ✅ <name> onayladı 14:32` (from the Mac: `(Mac)` everywhere). A button for a question that
changed or was already answered does nothing and replies `artık geçerli değil` (`— <name> onayladı` when someone else
just did). If one person's chat refuses messages for good (bot blocked: 403), the others still get theirs plus one
warning.

**From the phone:** plain text goes to the orchestrator as `[<name>] <text>` (the prefix is always the real sender);
the orchestrator answers one person with `coban post user:<name>` and everyone with `coban post user`. A photo or a
document (image, PDF, text; up to 20 MB) is saved as `~/.coban/telegram-dosya/<name>/<date>-<id>.<ext>` (mode 600, removed after 30 days; `COBAN_TG_DOSYA` moves it) and goes on as `[<name>] <caption> (görsel|dosya: <path>)`. Command answers
go only to who asked (`/dur` is told to everyone); commands: `/durum` (agents), `/maliyet` (cost),
`/oku <id>` (last 30 lines of a worker's screen, redacted), `/onaylar` (re-sends what is pending, with buttons),
`/dur <id>` (kill), `/gece [simdi|dur|ac]` ([night shift](#gece-vardiyası-coban-gece), managers only), `/retro [simdi]` ([weekly review](#olay-kaydı-retro-eval), managers only). The phone can only call `gate_decide`, `approve` (yes/no), `plan_approve`, `plan_reject`, `post`,
`read`, `agents`, `cost`, `kill`, `gates`, `approvals`, `plan_show`, `retro_karar`, `retro_simdi` and the night shift's `gece_*`. Rules, agent tokens and "always" stay at the Mac.
Only a linked person's own private chat is listened to: groups, channels and anyone else are ignored and written to
history as `telegram_rejected`, and the first message from each unknown chat is reported to the linked people once. If Telegram is unreachable the
bridge retries with backoff (up to 60 s) and the macOS notifications keep working.

## Accounts and limits

`coban usage` (and the bars in the status bar) read each Claude profile's session logs
(`$CLAUDE_CONFIG_DIR/projects/**/*.jsonl`) and sum input + output + cache-creation tokens over 5 hours and 7 days.
When Claude Code has cached the server's own numbers (`cachedUsageUtilization` in `$CLAUDE_CONFIG_DIR/.claude.json`,
the figures behind `/usage`), those are shown instead: the real 5-hour **and weekly** percentages and reset times
(`5s 98%  reset 19:00  hafta 54% (reset Pzt 06:00)`); the highest scoped weekly limit (e.g. Opus-only) counts.
While a hub runs, Coban also fetches those numbers itself every ~5 minutes per account: the same read-only endpoint
Claude Code's `/usage` uses (`GET api.anthropic.com/api/oauth/usage`), with the account's OAuth token read from the
macOS Keychain for that one call (never logged; an expired token is not refreshed, the account just reads `?`). Errors
back off (up to 30 min, honouring 429 `retry-after`) and the last numbers stay, with their age. `COBAN_NO_USAGE_FETCH=1`
turns this off.

A percentage is shown as real only when it is server data younger than 15 minutes (`40%`, or `40% 12dk` when a bit
old). Otherwise it is `~35%? 2sa` — a token estimate against a `limit5h` you configured or one Coban calibrated for
that account from earlier fresh samples (kept in `~/.coban/usage-calib.json`), with the server data's age — or plain
`? 2g` when there is nothing to base it on: the 5M default never turns into a percentage. Accounts are ordered by the tighter of the two windows,
and the orchestrator is told to give new work to the least-spent account.

### Long-lived Claude tokens (`coban token`)

Claude logins (`/login`) expire and need a browser to renew. `claude setup-token` prints a one-year OAuth token
instead; Coban keeps it per profile in the secret backend (see *Secrets* below) as `claude-token-<profile>`:

```sh
claude setup-token                 # once per account (interactive: sign in as that account in the browser)
coban token set h1                 # paste it (not echoed), or: pbpaste | coban token set h1
coban token ls                     # h1  var · 3 gün önce kuruldu   (never the value)
coban token rm h1                  # back to the stored /login
```

A profile whose command is `claude` and that has such a token starts with `CLAUDE_CODE_OAUTH_TOKEN` in its
environment only (never in argv), which Claude Code prefers over the stored `/login`. A token set in the profile's own
`env` wins; without any, an inherited `CLAUDE_CODE_OAUTH_TOKEN` is dropped for a profile with its own
`CLAUDE_CONFIG_DIR`, so one account never runs as another. `COBAN_SECRET_*` variables are never passed to agents.
**runAs workers** (another OS user) get no token: their wrapper takes most variables as argv, which a process list
shows; they keep using that user's own login. `token set/rm` refuse to run inside an agent.

The setup token is made for inference only, so Coban does not use it for the usage endpoint: while the account's
`/login` is still valid the server numbers are fetched as before; once it lapses that account shows the local
estimate (`kalıcı token: sunucu kullanımı yok, yerel tahmin`), checked again every 5 min, not counted as an error.
`coban doctor` shows each token's age (warns after ~11 months) and, for a profile without one whose login has
expired, suggests `claude setup-token` → `coban token set <profile>`.

An account is `LİMİTLİ` (with which window and when it opens) when an agent showed a limit banner, its logs end in an
unanswered limit error (`apiError: usage_limit_reached`), or the server reports ≥100% for 5 hours or the week.

A worker counts as `limited` on its limit banner (including Claude Code's lower-priority wait, "Working at lower
priority · waiting for capacity", which keeps a spinner going), on a limit error in its own session log, or when its
account is full on the server and its log has been silent for 90 s while it looks busy.
When a worker hits a usage limit, coban **hands its task off** to the least-spent account of the same kind: the new
worker gets the original task plus the old worker's last screen, undelivered mail follows it, and the board and the
orchestrator are told. A worker that crashes is handed off once the same way; another eligible account is tried
first, its own account only when nothing else fits. The new task also carries a **handoff note**: the branch, the
commits since the old worker started, `git status --short`, `git diff --stat`, the old worker's last messages and its
report path, quoted as untrusted data (secrets masked, size-capped). Coban's git calls for it are read-only and
time-limited and never use the worker repo's own config, hooks or filters (git runs on a private copy of HEAD and
the index); whatever can't be read is left out and the handoff goes ahead.
If the takeover worker hits a limit too, the task moves on to an account not yet tried in that chain (`-devir-2`,
`-devir-3` …; a crashed takeover worker is not handed off again). When no eligible account is left, the job waits:
at the earliest known reset of an account it may use it is resumed once there and the orchestrator is told; with no
known reset time it is only reported. `coban kill <id>` cancels the wait. A user's account rule (`for`) applies at
every step.

## Approvals and the input line

- **One approval inbox.** When agents stop at a permission question, coban reads it off their screen — title,
  command or file, and the exact options — and lists them in a panel under the graph. `ctrl+b y` approves the
  selected one, `ctrl+b a` picks its "Yes, and …" option (shown verbatim, so you see what it grants), `ctrl+b r`
  rejects, `ctrl+b i` moves to the next; or click the buttons. The orchestrator can do the same with
  `coban approvals` / `coban approve`. Answers are given by moving the menu selection with arrow keys and pressing
  Enter (never by digit: Claude Code's folder-trust menu has no numbers and defaults to "No, exit"), and an answer
  is refused if the question changed since it was shown.
- **coban's own input line** sits under the chat: `ctrl+b c` (or a click) focuses it. `@h2 also add a refresh
  endpoint` goes to h2 without switching focus, `@all …` to the board, plain text to the focused agent; Tab
  completes agent names, Esc returns the keyboard to the agent.

The parser is built against real Claude Code screens (`test/fixtures/prompts`). Driving agents through the Agent SDK
would give exact events instead of screen reading, but its docs ask third-party tools not to offer claude.ai login,
so coban keeps running the unmodified Claude Code with your own login.

## Agents talking

- **Direct messages** (`coban post <id>`) are typed into the recipient's terminal once it is idle. A one-line slash
  command from you or the orchestrator (`coban send w "/model claude-opus-5-5"`) is typed as-is and on its own, so the
  CLI runs it; from a worker it stays an ordinary message.
- **The board** (`coban post all`) is for things everyone should know — changed interfaces, who is on which file,
  decisions. Notes are pulled, not pushed: `coban inbox` returns each note once, and workers are told to check it
  after every major step and before editing shared files, so idle agents aren't woken (and billed) for every note.
  It is mirrored to `.coban/board.md`; `ctrl+b m` opens it as a panel.
- Agents opened by hand show as `manuel`; the orchestrator is told to use idle ones before spawning new workers, and
  coban prepends the worker brief to the first message they get.

## Queues, worktrees and verify gates

Three `coban spawn` flags let the orchestrator hand off sequencing, isolation and checking to coban itself:

- **`--after id1,id2`** queues the spawn. It starts once every listed agent is done: idle or exited after having
  worked, with its verify gate passed (or given up). A worker **killed before it was done is not done**: its
  dependents keep waiting (the orchestrator is told) until an agent spawned again under the same `--name` finishes;
  one killed after finishing still counts. A worker that **crashes** (exits non-zero, not 0/130/143) before it was
  done is not done either; one that had finished and exits later still counts. A worker cut off by a usage limit is
  not done (no dependents, no verify) until it really works again, even if it later looks idle. A limit or crash handoff moves the
  dependency to the `-devir` worker; when no handoff can be made the dependents keep waiting and the orchestrator is
  told their names and the `coban kill <id> --done|--force` way out.
  `coban kill <id>` from the CLI or the orchestrator **refuses** an unfinished agent (or queued spawn) that has
  dependents, closing nothing, and names them: `--done` counts it as done so they start (a verify gate not passed is
  noted as `verify geçmeden bitti sayıldı`), `--force` kills it unfinished so they keep waiting. `--done` also works on
  an id killed earlier, which unblocks a stuck queue. Closing it in the TUI or from Telegram is not refused (as `--force`).
  `coban agents` lists queued spawns as `kuyrukta (bekliyor: …)`; `coban kill <id>` cancels one (its own dependents
  then wait too). Dependencies may themselves be queued (chains).
- **`--worktree[=branch]`** creates a git worktree next to the repo (`<repo>-<id>`, branch `coban/<id>` unless
  named; an existing branch is checked out) and starts the worker there, so two workers can edit the same files.
  `coban kill <id> --rm-worktree` removes it afterwards — only when it has no uncommitted changes; the branch is
  always kept.
- **`--verify "<cmd>"`** runs `cmd` with `sh` in the worker's directory each time it settles after working. On
  failure the exit code and the output's last 40 lines are sent back to the worker to fix; after `verifyTries`
  failures (config, default 3) or if the worker has exited, the orchestrator is told instead. A pass is reported to
  the orchestrator, and `coban agents` shows `doğrulama:<state>`. Set `verifyAllow` in the config (a list of
  regexes, each must match the whole command) to restrict which commands may run; unset, any command is accepted.
  A run may take `verifyTimeout` seconds (config, default 1200; `--verify-timeout <s>` for one job). Past that its whole
  process group is stopped, and only then can the next run start. Running out of time is not a failed test: worker and
  orchestrator are told `süre doldu (N sn)`, and it is counted apart from failures (given up after `verifyTries` of them).
  If the group is still there 30 s after SIGKILL, the orchestrator is told once (`coban kill <id> --done` gets out);
  `coban merge` then fails and leaves the main tree merged. Known limit: if coban itself dies by SIGKILL, a running
  verify command lives on; stop it by hand.

```sh
coban spawn h1 "HEDEF: …" --name api --worktree --verify "npx tsc --noEmit && npm test"
coban spawn h2 "HEDEF: docs for the new API" --after api
```

## Plan mode

For work that needs three or more workers the orchestrator first proposes the whole task graph and waits for you:

```sh
coban plan plan.json        # or: … | coban plan -
coban plan --show           # one-line summary of the pending plan
```

```json
{ "title": "Auth rewrite", "nodes": [
  { "id": "api",  "profile": "h1", "task": "HEDEF: …", "files": ["src/auth.ts"], "ctx": ["src/auth.ts#login"] },
  { "id": "ui",   "profile": "h2", "task": "HEDEF: …", "files": ["src/ui/login.tsx"], "worktree": true },
  { "id": "docs", "profile": "h2", "task": "HEDEF: …", "after": ["api", "ui"], "verify": "npm test" } ] }
```

Every node takes the `coban spawn` options as fields (`after`, `worktree`, `verify`, `cwd`; `ctx` is pasted into the
task by the CLI, like `--ctx`). `cwd` is the node's working directory (absolute, `~/…`, or relative to where `coban plan`
ran); without it the worker starts where `coban plan` ran — start workers in the repo they work on, since a CLI opened
in an untrusted folder (e.g. home) stops at its "trust this folder" question. A node whose `cwd` doesn't exist is
reported as not started. coban rejects a plan with a duplicate/invalid/taken id, an unknown profile, or an `after` that
is neither in the plan nor an existing agent or that forms a cycle. It **warns** when two nodes list the same file (or
a directory and a file in it) in `files`, neither runs after the other (also transitively), and neither has its own
worktree. One plan is pending at a time; a new one replaces it. While it waits, the graph column shows it under the
orchestrator — dashed, dimmed nodes by depth, `after` edges, warnings in red — and the status bar reads
`PLAN: <title> · N iş · Ctrl+B sonra p: onayla · Ctrl+B sonra P: reddet`. Plan kutusunda tıklanabilir `[ Onayla ]` / `[ Reddet ]` düğmeleri de vardır; orkestratörün giriş satırına yalnızca `onayla` / `evet` (reddetmek için `reddet`) yazıp Enter basarsanız mesaj gitmez, TUI "Planı onayla: <başlık> · y evet / n hayır" diye sorar (yalnız insan girdisi; orkestratörün yetkisi değişmez). `ctrl+b p` starts it through the usual spawn/queue (nodes without
`after` at once, the rest queued) and tells the orchestrator `plan onaylandı, başladı: …`; `ctrl+b P` drops it and
tells it `plan reddedildi`. Only the orchestrator (or you) may propose; only you decide — in the window, or with
`coban plan --approve|--reject` from your own terminal (confirmed in the window like other user-rights requests).

## Shipped skills

`skills/<name>/SKILL.md` folders come with coban and are given to a Claude Code orchestrator at launch
(`claude --plugin-dir <coban>/skills/<name>`, for that session only; nothing is written to `~/.claude*`). Workers don't
get them, and an orchestrator on another CLI starts as before, without them.

- **yeni-uygulama** — tell the orchestrator a new app or game idea in plain words (here or on Telegram; no command). It
  proposes which of 20 steps the idea needs, talks them through one per message, and writes each decision to
  `docs/kararlar.md` in the app's repo (until there is one: `~/.coban/uygulamalar/<slug>/kararlar.md`), where a later
  session picks it up. No coding worker is opened before you answer the one-page summary with "başla". That is an
  instruction to the orchestrator, not a lock in the hub.

## Gates (`coban gate`)

A gate is the human's word on an irreversible step, for tools that run inside a worker (e.g. a release script before submitting
for review, changing a price or buying a domain). `coban gate "<title>" [--detail-file f] [--timeout s]` opens one and
waits: exit **0** yes, **1** no, **2** timeout (no `--timeout` waits for as long as it takes; a timed-out or Ctrl+C'd
gate is withdrawn, so a late yes never counts). Anyone may open one (its `from` is the caller's identity, never a stated
name) and `coban gates` lists them. **Only you decide**: in the window, the feed shows `⛔ <id> gate #N: <title>` and the
status bar `⛔ N gate onay bekliyor`; `ctrl+b g` opens the oldest with its full detail, `y` approves, `n` rejects, `esc`
closes without deciding. From your own terminal, `coban gate-approve <N> [yes|no]` (confirmed in the window like other
user-rights requests, showing the hub's record of the gate). `gate_decide` is user-only: the orchestrator and workers
get `yalnız kullanıcıdan`. When the agent that opened a gate is killed, its gates are dropped (answered no).

### Gate classes and roles

Every gate has a **class**: `normal` unless the opener asks for one listed in `gateClasses` (`coban gate --class prod …`;
names are lower case, digits and `-`, at most 20; an unknown class is refused). The gate's **owner and role** are those
of the job that opened it (its owner's `rol`, or `defaultRole` for a job with no owner; see *Roles* under
[Running on a headless server](#running-on-a-headless-server)), never what the request says. coban never interprets
class or role names: what `prod` means is up to you. `gatePolicy` maps role → class → rule:

| rule | effect |
|---|---|
| `"ask"` or none | as before: the job's owner or any linked user decides |
| `{ "ask": ["admin"] }` | only users with one of these roles decide (the coban window counts as `defaultRole`, a Telegram user as their `rol`); anyone else's answer is refused and logged, the gate stays open |
| `"auto"` | approved at once, `by` = `policy:<rol>`; only for classes in `gateAutoAllowed` (never `normal`) |

`"auto"` outside `gateAutoAllowed`, or a rule coban can't read, is treated as `{ "ask": [<defaultRole>] }` (with no
`defaultRole` nobody can approve it; it can still be withdrawn or time out) and is reported as a warning when the config
is loaded. A socket caller without an agent token (`anon`) never gets an automatic yes. The other settings:

- `gateNotify`: roles whose linked users get one Telegram line for each automatic approval and for each reported result.
- `gateHumanOnly`: classes that need a person's yes: a `policy:` yes on them is not claimable (`gate_claim` → `insan`)
  and is not run by `gateRun`.
- `gateClaimMaxAgeMs`: how old a yes may be when it is claimed (default 15 minutes).
- `gateRun`: the executor for approved commands of `runAs` owners (below).

```json
{
  "defaultRole": "admin",
  "gateClasses": ["prod", "danger"],
  "gatePolicy": {
    "admin":  { "prod": "auto",                "danger": { "ask": ["admin"] } },
    "member": { "prod": { "ask": ["admin"] },  "danger": { "ask": ["admin"] } }
  },
  "gateAutoAllowed": ["prod"],
  "gateHumanOnly": ["danger"],
  "gateNotify": ["admin"],
  "gateClaimMaxAgeMs": 900000,
  "gateRun": { "cmd": ["/usr/local/bin/coban-gate-run"], "cwd": "/var/lib/coban-gate", "timeoutMs": 1800000 },
  "telegram": {
    "users": [
      { "ad": "alice", "chatId": 111111111, "rol": "admin" },
      { "ad": "bob", "chatId": 222222222, "rol": "member", "runAs": "sudo -n -u bob -- /usr/local/bin/coban-worker" }
    ]
  }
}
```

Here alice's `prod` steps go through at once (and admins are told), bob's `prod` steps wait for an admin, and `danger`
always waits for an admin's own yes.

**The command a gate approves.** `coban gate "<title>" --class prod --run-json '["deploy","web","--ref","3f2a…"]'`
freezes the exact argv in the gate: the approver sees it verbatim as one shell line, and a yes is a yes for that argv
only. It must be a non-empty array of strings, at most 4 KB as JSON, without control or invisible characters, and with
nothing redaction would mask (a secret in argv would end up on a phone and in logs: such a gate is not opened).
`--json` prints `{ seq, decision, by?, run?, result? }`; the exit codes stay 0 yes, 1 no, 2 timeout.

**`gateRun`.** A worker running as another OS user (`runAs`) must not run its approved command with anyone else's
rights. For such an owner, a gate with a command opens only if `gateRun` is set and the rule names approving roles (or
is `"auto"`); after the yes coban itself runs `<cmd…> <seq> -- <run…>`: no shell, in the fixed absolute `cwd` (never the
worker's directory), with a clean environment (`PATH`, `HOME`, `LANG` and `COBAN_SOCK` = the main socket), and kills
its process group after `timeoutMs` (default 30 minutes). It is not run when the owner approved their own command or
when a `gateHumanOnly` class got only a `policy:` yes. `coban gate` then waits for the run too and prints its exit code
and the last 8 KB of its output (redacted) — in `--json` as `result: { code, out }` (`code` is `null` when it was killed
or could not start). An execution failure still exits **0** (the gate was approved): read `result.code`. Owners without
`runAs` run their approved command themselves.

**`gate_claim` / `gate_report` (socket).** The socket speaks one JSON line per request,
`{"token": "<COBAN_TOKEN or empty>", "method": "…", "params": {…}}`, answered by `{"ok": true, "result": …}` or
`{"ok": false, "error": "…"}`. A tool that performs an approved step (the `gateRun` executor, or a deploy script an
owner runs) proves the yes before acting, on the **main socket only** (the `workerSocket` doesn't offer these calls):

- `gate_claim` `{ seq, cls, runSha }` → `{ owner?, rol?, by?, agent, decidedAt }`. `runSha` is the hex sha256 of
  `JSON.stringify(run)` — the compact JSON of the argv, e.g. `printf '%s' '["deploy","web"]' | sha256sum`. A claim
  succeeds **once**, for a yes on that class and exactly that argv, no older than `gateClaimMaxAgeMs`. A refusal's
  error is one word: `yok` (unknown gate), `karar` (not a yes, or not decided yet), `sinif` (other class), `komut`
  (other command), `kullanildi` (already claimed), `sure` (too old), `insan` (`gateHumanOnly` class approved by policy).
  Every claim and refusal is a feed and history line.
- `gate_report` `{ seq, ok, summary, undo?, ms? }`, once per claimed gate: the result goes to the feed, history, the
  gate's owner and the `gateNotify` roles (`🛠 [bob · w1 · g7] deploy web … · ✓ 2m · geri al: …`). A claimed gate with no
  report after 2 hours gets one `g<N> sonuç bildirilmedi` line. From a shell:
  `coban gate-report <seq> --ok|--fail --summary "<summary>" [--undo "<how to undo>"] [--ms n]`.

## Keeping context small

Each request an agent makes re-reads its whole context (Claude Code alone is ~45k tokens before any work), so coban
keeps what lands there lean:

- one-line CLI output; `coban read` returns 20 lines with agent UI chrome stripped;
- workers send ≤5-line summaries and put long results in `.coban/reports/<id>.md` (git-ignored automatically);
- the orchestrator learns the repo from `coban map` (≈400 tokens for this repo) and hands workers the relevant code
  with `--ctx` — coban extracts symbols/line ranges itself (no model involved) so workers don't spend requests
  searching;
- tasks follow a template: **HEDEF / DOSYALAR / KISITLAR / DOĞRULAMA / BİTTİ SAYILIR**
  (goal, files, constraints, verification, done when).

## Keys

Mouse: click a bubble to focus it, click `+` to add an agent, scroll the feed with the wheel. Mouse events in the
chat are forwarded when the agent asks for them.

`ctrl+b` then: `c` input line · `y`/`a`/`r` approve / always / reject · `i` next approval · `p`/`P` approve / reject the pending plan · `g` open the oldest gate (`y`/`n`) · `n` new agent · `1-9` select · `j`/`k` next/prev · `o` orchestrator · `m` board panel ·
`l` toggle feed · `←`/`→` (or `<`/`>`) widen / narrow the chat, arrows repeat for a second without `ctrl+b` (saved as `chatWidth`, 0.3-0.6; the `l` feed toggle is saved as `feedHidden`) · `[`/`]` narrow / widen the feed, `=` reset widths · **drag** the borders between feed│graph│chat with the mouse (hover highlights, live redraw, saved as `feedWidth`/`chatWidth`; columns keep minimum widths) · `s` select mode (release the mouse to copy text) · `u` next unread · `x` close agent · `q` quit ·
`ctrl+b` send a literal ctrl+b.

## Running on a headless server

coban runs on Linux too; nothing here is specific to one setup. The examples use two people, `alice` (who runs coban)
and `bob`.

**Secrets.** The Telegram bot token (`coban/telegram-bot`) is read from a secret backend picked by `COBAN_SECRETS`:

| `COBAN_SECRETS` | where the secret `<name>` lives | default on |
|---|---|---|
| `keychain` | macOS login Keychain, service `<name>` | macOS |
| `file` | `$COBAN_SECRETS_DIR/<name>` (default `~/.config/coban/secrets/<name>`) | every other system |
| `env` | `COBAN_SECRET_<NAME>` (`/`, `.`, `-` → `_`, upper case), e.g. `COBAN_SECRET_COBAN_TELEGRAM_BOT` | — |

A file secret is used only if it is a regular file (no symlink), owned by the user running coban, and not readable or
writable by group or others (`0400` or `0600`); otherwise it is refused as `izin yanlış` and the value is never read.
Names are lower case `[a-z0-9._-]` path segments, no `..`. `coban doctor` shows the backend, the directory and the
command that stores a missing secret, e.g.:

```sh
install -d -m 0700 ~/.config/coban/secrets/coban
install -m 0400 /dev/stdin ~/.config/coban/secrets/coban/telegram-bot   # paste the token, then ctrl+d
```

The directory may also be filled by something else (a provisioning job writing `/run/…/alice/`): point
`COBAN_SECRETS_DIR` at it; the same ownership and mode rules apply to each file.

**Accounts and limits.** Without a Keychain, Claude Code keeps its login in `$CLAUDE_CONFIG_DIR/.credentials.json`
(`~/.claude/.credentials.json` without one). coban only reads it for the usage call and never refreshes the token; a
missing or unreadable file makes that account read `?`. Log in once per config dir on the server with `claude` (it
prints a link to open in your own browser). For Codex profiles, `coban usage` and the status bar read the newest
`rate_limits` record Codex writes to `$CODEX_HOME/sessions/YYYY/MM/DD/*.jsonl` (default `~/.codex`), read-only and
shown with its age like any other stale figure (`~38%? 2sa`).

**Orchestrator.** With no one at the screen to press Enter in the picker, set `"autoOrchestrator": true` (or a
profile id): coban then starts the orchestrator as soon as it opens, and the notice about unfinished work from the last
session goes to it as usual. Run it inside `tmux`/`screen` (or any pty) as before; the TUI is still there to attach to.

**Telegram.** Only one process may long-poll a bot. Telegram also answers `409` once when the same client's previous
long-poll hasn't closed yet, so a `409` is first retried silently after 5 s, 15 s, 45 s and 95 s (about 2½ minutes
in all); any successful poll in between resets the count and nothing is said. Only when the `409` lasts the whole
window (the bot is really being polled elsewhere) does the bridge shut down for good on this machine and say so
(`bot başka bir yerde dinleniyor (409)`); stop the other coban and restart this one. To keep a second machine (say a laptop) from competing with the server, set
`"telegram": { "enabled": false, … }` there: the linked users stay in its config, but no bridge starts. Without a
desktop (anything but macOS) the notices that would be desktop notifications go as one line through the bridge to the
first user in `telegram.users`; `"notify": false` turns both off.

**Heartbeat.** While coban runs it writes the current time (ms since epoch) to `~/.coban/kalp` once a minute (atomic,
`0600`; `COBAN_HEARTBEAT` changes the path). It is left in place on exit: a monitor that alarms when the file's
timestamp is older than a few minutes catches a crashed or hung coban.

**Roles.** A linked person may carry a `rol` (lower case, digits, `-`, at most 20). Their jobs' workers get it as
`COBAN_ROL`, and the owner's name as `COBAN_SAHIP`; both are written to history. `defaultRole` is the role of jobs with
no owner (started from the TUI or the machine itself); an owner without `rol` has none. coban only carries role names:
what a role may do is up to the wrapper, the hooks or the tools that read them.

**Workers as another OS user (`runAs`).** A linked person's workers can be started through a wrapper command that
switches to another OS user. coban runs `<runAs> <cwd> env K=V… -- <cmd…>`, passing only the worker's own variables
(`COBAN_AGENT`, `COBAN_SOCK`, the profile's `env`, `COBAN_SAHIP`, `COBAN_ROL`); the wrapper should check them again
before it `exec`s. argv shows in a process list, so `COBAN_TOKEN` is not among them: coban puts it in the wrapper's
environment instead, and profile `env` keys that look like secrets (`TOKEN`, `SECRET`, `KEY`, `PASSWORD` in the name)
are left out of argv with a one-time warning. Such a worker can't open coban's `0600` socket, so `workerSocket` is required: a second
socket that accepts only runAs workers' tokens (no `anon`, no user-only or privileged calls), for messaging and
reading. On it each worker sees only its own owner's jobs and shared notes. In a runAs job coban never runs a command
as itself in the worker's directory: `--worktree`, `--verify` and merges are refused, and a handoff note carries no
git data.

```json
{
  "defaultRole": "admin",
  "telegram": {
    "enabled": true,
    "users": [
      { "ad": "alice", "chatId": 111111111, "rol": "admin" },
      { "ad": "bob", "chatId": 222222222, "rol": "dev", "profiller": ["h2"],
        "runAs": "sudo -n -u bob -- /usr/local/bin/coban-worker" }
    ]
  },
  "workerSocket": { "path": "/run/coban/worker.sock", "mode": 432, "group": "coban-workers" }
}
```

`mode` is a JSON number (432 = `0o660`, the default); `group` (name or gid) owns the socket, so put `bob` in it and
not other users. A sudoers line limits what alice may run as bob, e.g.
`alice ALL=(bob) NOPASSWD: /usr/local/bin/coban-worker`. sudo resets the environment, so sudoers also needs
`env_keep += COBAN_TOKEN` for that command (e.g. `Defaults!/usr/local/bin/coban-worker env_keep += "COBAN_TOKEN"`),
or the worker reaches coban without its token. `coban doctor` reports each runAs user whose `workerSocket` is missing or whose wrapper can't be run.

**A person's own orchestrator (`orchestrator`).** By default everyone's messages go to the one orchestrator. Give a
linked person an `orchestrator` (a profile id) and they get their own: id `orkestra-<ad>`, on their accounts, through
their `runAs` wrapper if they have one. Their Telegram messages, files and `/temizle` then go to it, and so do the
notices about their jobs. Without the field nothing changes.

```json
{ "ad": "bob", "chatId": 222222222, "rol": "dev", "profiller": ["h2", "h3"], "sonCare": ["h4"],
  "runAs": "sudo -n -u bob -- /usr/local/bin/coban-worker",
  "orchestrator": "h2", "cwd": "/home/bob/work", "enCokIsci": 3 }
```

- **`cwd`:** where it starts. Required with `runAs` (an absolute path; coban doesn't look inside), otherwise coban's own directory.
- **Opening.** It opens with the main orchestrator (`autoOrchestrator`, or the picker) and when the config adds it. A
  profile outside the person's `profiller`, a missing `cwd` or `workerSocket`: it isn't opened, the person is told why, and
  it is tried again every 15 minutes, when the config changes and when they write. After a crash it is reopened after 5 s,
  30 s and 2 min, then every 15 minutes. Changing its `orchestrator`, `cwd` or `runAs` restarts it.
- **Closed.** Nothing falls to the main orchestrator: messages, files and notices are kept (in memory, until coban itself
  restarts) and typed into it when it opens. Closed on purpose (`coban kill`, `/dur`, `/exit`) it stays closed until the
  person writes; they are told "it was closed, opening it". `/temizle` is refused while it is closed.
- **Limit.** It moves to the least spent account the person may use (`profiller`, then `sonCare`; same kind of CLI), never
  to the main orchestrator's account. With none free it waits and the person is told.
- **Rights.** It is not privileged like the main one. The hub lets it spawn, plan, send, read, wait, approve, key and kill
  only for its own person's workers; the owner of what it opens is always that person. It can't see or change anyone
  else's workers, notes, gates or plans, merge, decide gates, or touch rules, config and retro. With `runAs`,
  `--worktree`/`--verify` stay refused, and work asked for as that user is never started as coban's own user if `runAs`
  goes away meanwhile. Without `runAs` it runs as coban's own OS user, which is no wall against a hostile process: use
  `runAs` when the separation has to hold.
- **The main orchestrator** sees only the name, status and repo of such a person's jobs. It can't read, message, approve
  or close them, nor open one for that person. The user at the TUI sees everything. Each side has its own pending plan and
  its own shared-box notes.
- **Between orchestrators.** They may write to each other (`coban post orkestra-bob "…"`, `coban post orkestra "…"`). The
  message arrives labelled by the hub as a request that carries no authority; a `[name]` inside it is defused.
- **Between people.** `coban post user:<ad> "…"` from a person's orchestrator reaches that other person under the sender's
  name. `--dosya <name>` adds a file the sender sent on Telegram, by its bare name; no other file can be sent.
- **Phones.** Once anyone has their own orchestrator, each phone shows, reads, stops and approves only that person's work
  (`/durum`, `/oku`, `/dur`, `/maliyet`, plans, permission questions, notices). Work with no owner, the main orchestrator
  and retro belong to the users with `"rol": "kurucu"` (nobody has it: those without an orchestrator of their own). Gates
  keep following `gatePolicy`.
- **`enCokIsci`** (optional, also without `orchestrator`): how many of the person's workers may be open at once. More are
  refused; queued jobs and plan nodes wait for room.
- **Files.** What the person sends is kept in coban's private directory. `coban dosya <name>` (their orchestrator and their
  runAs workers only, only their own files, up to 20 MB) copies one to the caller's temporary directory and prints its path.

**Running without a terminal.** coban is a TUI; on a server keep it in tmux and attach when you want to look:

```sh
tmux new-session -d -s coban coban      # start
ssh server -t tmux attach -t coban      # look; detach with ctrl+b d
```

With tmux's default prefix, coban's own `ctrl+b` keys need `ctrl+b` pressed twice. coban keeps working with nobody attached (the phone bridge and the agents don't need a viewer). To start it at boot, a
systemd unit for alice:

```ini
# /etc/systemd/system/coban.service
[Unit]
Description=coban (tmux session "coban")
After=network-online.target
Wants=network-online.target

[Service]
Type=forking
User=alice
WorkingDirectory=/home/alice
Environment=COBAN_SECRETS=file
ExecStart=/usr/bin/tmux new-session -d -s coban coban
ExecStop=/usr/bin/tmux kill-session -t coban
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

`systemctl enable --now coban`. `PATH` in the unit must reach `coban`, `claude` and `codex` (add
`Environment=PATH=…` if they live under a user-installed node).

## External update source (`telegram.source`)

By default the bridge long-polls Telegram itself. With `telegram.source` it runs a command of yours instead and takes
Telegram updates from it, so they can come from anywhere (a queue, a relay, another machine) while coban was closed or
the machine was off; coban doesn't know or care where.

```json
{
  "telegram": {
    "users": [{ "ad": "alice", "chatId": 111111111 }],
    "source": { "cmd": ["/usr/local/bin/my-queue-reader"], "maxAgeSec": 900 }
  }
}
```

`cmd` is an argv: a non-empty list of strings whose first item is an absolute path. It runs without a shell, with
coban's environment (HOME is filled in from the user database if coban was started without one). `maxAgeSec` is 60–86400 (default 900). A bad `source` refuses the whole config. Without `source`
nothing changes: the bridge polls as before and drops what was sent while it was closed.

**Line protocol.** One JSON object per line, both ways:

- command → coban (stdout): `{"ack": "<opaque string, 1–2048 chars>", "update": <a Telegram Update object>}`
- coban → command (stdin): `{"ack": "<the same string>"}`

coban writes the ack only **after** the update was handled; the command should delete the update from wherever it
keeps it only then. An update never acked (coban stopped, crashed, or paused before handling it) stays with the
command and comes again: delivery is **at least once**. Updates are handled one at a time, in order.

**Filters.** Each line goes through these before it is handled; every case below is acked, so it won't come back:

- *Duplicates:* an `update_id` seen among the last 2000 is acked and not handled again.
- *Age:* a message older than `maxAgeSec` is not handled; the sender (only a linked person) gets
  `⏳ <n> dk önceki mesajın işlenmedi; gerekiyorsa yeniden yaz.` A button press on a message sent before this coban
  started is refused the same way, since gate and plan numbers start again with each run.
- *Unusable lines:* not JSON, no `update`, or longer than 1 MB: dropped (and acked if they carry an `ack`), with one
  line in the log that never contains the content.

If the command exits, coban starts it again after `min(60, 2^(n-1))` seconds (`n` = exits in a row; a handled update,
or a minute of running without stderr, resets it). Its stderr is redacted and logged, at most 10 lines a minute. A
source that keeps failing is not repeated to you line by line: the first trouble gives one notice, while it lasts at
most one `hâlâ başarısız (N kez)` summary every 10 minutes, and once it works again one
`✓ telegram kaynağı yeniden çalışıyor`. On shutdown it gets `SIGTERM`, then `SIGKILL`
after 5 s.

**Webhooks.** Only one consumer can read a bot's updates. If the updates reach your command through a Telegram
webhook, `getUpdates` answers `409` while the webhook is set: a coban without `source` on another machine stops its
bridge, and `coban telegram link` (which reads the last chat with `getUpdates`) does not work. Link people before you
set the webhook, or remove it while you link.

## Idle state (`coban idle`, `quiesce`, `resume`)

Something outside coban (a timer, a shutdown script) may want to know whether coban is busy before stopping the
machine. coban only answers; whether and when to stop is not its decision.

```sh
coban idle [--json]          # exit 0 idle · 1 busy · 2 unreachable
coban quiesce --for <s> --min-quiet <s> [--notice "<text>"] [--notify-role <role>]... [--json]
                             # exit 0 paused · 1 busy or not quiet long enough · 2 error/unreachable
coban resume                 # take updates again now
```

`coban idle` prints `boşta` or `meşgul: <reasons>`, the quiet time and the update source (`poll` or `cmd`, up or
down, paused). `--json` gives `{ idle, reasons, quietMs, agents: { working, queued, idle }, approvals, gates, plans,
gateRuns, source: { kind, up, paused } }`. coban is idle only when `reasons` is empty; each reason has a fixed form:

| reason | meaning |
|---|---|
| `isci:<id>` | a worker is working (idle workers don't count) |
| `kuyruk:<n>` | `n` jobs are queued |
| `izin:<n>` | `n` permission prompts wait for an answer |
| `gate:<seq>` | gate `seq` is open |
| `plan:<seq>` | plan `seq` waits for approval |
| `yurutme:<seq>` | gate `seq`'s run is still going |

`quietMs` is the time since the last activity: coban's start, a message or button from a linked person, a key in the
TUI, a gate opened or decided, a permission or plan answered.

`coban quiesce` checks, in one step, that coban is idle and has been quiet at least `--min-quiet` seconds. If so it
pauses taking updates for `--for` seconds (30–900): the source command is stopped (unacked updates stay with it), or
polling stops. `--notice` is redacted and sent to the linked people with the `--notify-role` roles (`defaultRole`'s
people without one). It then resumes by itself when the time is up, on `coban resume`, or as soon as a key is pressed
in the TUI or a new gate or permission prompt opens (history: `quiesce iptal: <why>`). `quiesce` and `resume` are
user-only: refused with an agent token and on the worker socket; `idle` is refused on the worker socket.

## Development

```sh
npm test            # unit tests + an end-to-end run of the real TUI in a pty with fake agents
npm run typecheck
npm run snapshot    # regenerate docs/screenshot.svg
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for how the code is laid out.

### Who may do what

Only the user (the `coban` CLI outside an agent) and the orchestrator may call `spawn` (incl. `--worktree` /
`--verify`), `approve`, `key`, `kill`, `rule` and `plan`; approving or rejecting a plan, and deciding a gate (`coban gate`), is the user's alone; workers read and message (`post`, `send`, `inbox`, `board`,
`agents`, `read`, `map`, `wait`), so a worker cannot approve its own permission prompt. OpenCode workers get a
prompt-free allow only for those read/messaging subcommands. When an agent can't work, the orchestrator is told a
fixed category (no login / expired token / provider rejected), never the raw screen line (shown to you in the feed).
Identity is a secret, not a name: every agent gets its own random `COBAN_TOKEN` (`COBAN_AGENT` is display only).
There is **no user secret** anywhere an agent could read it — no token file, no env var, no second socket (agents run
as your OS user and can read `~/.coban` and find any socket; nothing in there grants rights). User rights exist only
inside the coban window itself. A request on the socket without a valid agent token (another terminal of yours, or an
agent that dropped its token) is `anon`: reading and messaging work, but `spawn`/`approve`/`key`/`kill`/`rule` pop up
an **ONAY GEREKİYOR** box in the coban window showing the full request (every field, uncut; control and bidi
characters escaped). Only your `y` there runs it (`n`/`esc` refuses; keys in the first 0.6 s are ignored; refused
after 2 min). Agent tokens never get such a box: rule edits from any agent, even the orchestrator, are refused, and
`coban rule add/rm` won't run inside an agent's environment (also not the offline config edit). Agent names are
plain (`[A-Za-z0-9._-]`, no `coban`/`anon`); what an agent posts is normalized, stripped of invisible characters and
quoted line by line, so it can't fake coban's `[coban …]` framing. Socket `0600`, `~/.coban` `0700` (that stops other
OS users, not agents). Remaining risk: an agent allowed to run arbitrary shell commands (outside the prompt-free
`coban …` allowlist) can read `~/.coban/history.jsonl`, other agents' environments (their tokens, e.g. the
orchestrator's) and could ask you through the box — read it before pressing `y`. These checks stop prompt-injected or
confused agents, not a deliberately hostile one with free shell.

## Known gaps

No scrollback in the chat, no split view, no kitty keyboard protocol (shift+enter), no session restore yet.
Status detection is screen heuristics and may need tuning per CLI
version. coban captures the mouse: to copy text press `ctrl+b s`, or use your terminal's override (shift-drag in
Ghostty/cmux, ⌥-drag in iTerm2).

## License

MIT

### Standing approvals

`coban rule add "<regex>" [--cwd dir] [--profile id]` auto-answers *yes* (never "always") to a permission prompt whose text
matches. The regex is anchored and must match the whole text: the dialog's title and *every* line of it (Tip: lines
too), joined by ` · `, exactly as the first line of `coban approvals` shows it, e.g.
`Bash command · Remove the build folder · rm -rf build`. A prompt coban can't prove it read whole (top border off
screen, more than 14 lines, a plain `(y/n)` question, a line that itself contains ` · `) is never auto-approved and is
marked in `coban approvals`. Each regex runs under a 50 ms limit (a catastrophic pattern counts as no match). There are no
default rules and only the user (not an agent) can add or remove them. Rules written for 0.3 (body only) no longer
match: prefix them with the title.
`coban rule list` / `coban rule rm <n>`; rules live in the config's `rules`.

## Maliyet (`coban cost`, `^b $`)

Her işçinin ve oturumun harcadığı token görünür: Claude oturum günlüklerinden giriş / çıkış / cache yazma / cache okuma ayrı toplanır. İşçi bitince ya da kapatılınca son değeri saklanır (graftan çıksa da oturum toplamında kalır) ve geçmişe `cost` kaydı olarak yazılır; onaylı plandan gelen işçiler plan toplamında da görünür.

- `coban cost [--json]` — oturum toplamı, agent başına tablo (süre, token, durum), hesap başına ve plan toplamı.
- `^b $` — feed alanında agent başına yatay çubuklar (en çok harcayan üstte). İşçi bitince balonda/feed'de "bu iş 1.2M token" görünür.
- `coban export` raporunda "Maliyet" tablosu bulunur.
- Dolar tahmini isteğe bağlıdır; fiyat koda gömülü değildir. Kendi fiyatlarını `config.json`'a yaz (USD / 1M token; anahtar model kimliği ya da bir parçası, ör. `sonnet`), tanımlı değilse yalnızca token gösterilir:

```json
"prices": { "sonnet": { "in": 3, "out": 15, "cacheRead": 0.3 } }
```

Cache yazma giriş fiyatıyla hesaplanır. Claude dışı CLI'larda token bilinmez (tabloda `-`).

## Gece vardiyası (`coban gece`)

Her gece ayarlanan saatte Çoban **ana** orkestratöre sabit, kısa bir talimat yazar: iş panosuna bak; neyi **kapatabilirim** (bitmiş, doğrulanınca kapanır), neyi **bitirebilirim** (yarım kalmış, engeli kalkmış), neye **başlayabilirim** (kimseyi beklemeyen yeni iş). Sabah ikinci bir mesajla tek özet ister: kapanan, biten, başlayan, takılan işler, istenen onaylar, dersler ve en çok 1-2 kural önerisi. Config:

```json
"gece": { "saat": "02:00", "sabah": "09:00", "enCokIs": 2, "talimat": "~/gece-yonergem.md", "tz": "Europe/Istanbul" }
```

- Yalnız `saat` zorunludur; alan yoksa özellik kapalıdır. `sabah` varsayılan `09:00`, `enCokIs` (gecede en çok kod işi, 1-10) varsayılan 2, `tz` verilmezse sistem saati. `saat` ya da `tz` hatalıysa vardiya çalışmaz (tahmini saatte başlatılmaz); bekleyen gece ve süren vardiyanın özeti silinmez, ayar düzelince kaldığı yerden sürer. Alan tümüyle kaldırılırsa ikisi de düşer ve geçmişe yazılır. Hatalar açılışta, config yeniden okununca, `coban doctor`'da ve `coban gece`'de söylenir. Config'teki değişiklik yeniden başlatmadan geçerli olur.
- `talimat`: kendi yönergen (hangi panolar, yasak konular). Her gece taze okunur, en çok 8 KB. Dosya yoksa, büyükse ya da başkaları da yazabiliyorsa bu, talimatta orkestratöre açıkça söylenir.
- `ozetKomut` (isteğe bağlı, ör. `"hub-sabah ekle gece"`): sabah özeti ayrı mesaj olarak değil, bu komutla iletilir. Orkestratörden `coban post` yerine bir kez `<ozetKomut> "<özet>"` çalıştırması istenir; komut hata verirse `coban post`'a döner. Komutu Çoban çalıştırmaz, yalnız talimata yazar; orkestratörün izin ve gate kuralları aynen geçerlidir. Tek satır, tırnaksız ve en çok 200 karakter olmalıdır; değilse uyarı verilir ve yok sayılır.
- **Yetki vermez.** Yalnız bir mesajdır: gate, onay ve izin kuralları aynen geçerlidir. Sabit metin merge, deploy, mağaza gönderimi, para harcama, dışarıya mesaj ve silmeyi yasaklar; onay isteyen iş sabaha bırakılır. Bunlar orkestratöre verilen talimattır, teknik engel değildir: geri alınamaz adımları [gate](#gates-coban-gate) ile koruyun.
- **Gece başına bir kez.** Son gece `~/.coban/gece.json`'da (`0600`; `COBAN_GECE` yerini değiştirir) tutulur ve mesajdan önce yazılır: yeniden başlatma aynı geceyi tekrarlamaz. Çoban ya da orkestratör o saatte kapalı, limitte veya meşgulse 2 saat içinde (sabah saatini geçmeden) uygun olunca başlar; olmazsa atlanır, geçmişe yazılır ve sabah kullanıcıya nedeni söylenir. Özet yalnız vardiya başladıysa istenir. Saati geçtikten sonra kurulan ya da açılan vardiya o gece kendiliğinden başlamaz.
- `coban gece`: açık mı, sonraki saat, son gece ne oldu. `coban gece simdi`: hemen başlatır (planlı saatten önceki 6 saatte ise o gece ayrıca çalışmaz). Önceki vardiyanın sabah özeti gecikmişse ya da bir saat içinde istenecekse reddedilir: özet istendikten sonra yeniden deneyin. `coban gece dur` / `ac`: kalıcı durdurur / açar; süren vardiyada `dur` orkestratöre de söylenir. Telefonda `/gece`, `/gece simdi|dur|ac`: yalnız yöneticiler (`"rol": "kurucu"`; kimsede yoksa kendi orkestratörü olmayanlar). İşçiler ve kişiye özel orkestratörler hiçbirini, ana orkestratör `simdi`/`dur`/`ac`'ı çağıramaz.
- Zamanlayıcı Çoban'ın içindedir: Çoban'ın o saatte açık, orkestratörün çalışıyor olması gerekir (başında kimse olmayan makinede `autoOrchestrator`).

## Olay kaydı, retro, eval

`history.jsonl` insan okusun diye yazılır; yanında Çoban her görevin yaşam döngüsünü **makinenin okuyacağı, sürümlü, yalnız eklenen** bir günlüğe de yazar: `~/.coban/olay/YYYY-MM.jsonl` (UTC ayı; 50 MB'ı aşan ay `YYYY-MM.2.jsonl` ile sürer; dizin `0700`, dosyalar `0600`). Her satır `{ v, ts, t, is, id, sahip?, rol?, by?, … }`: `is` görev kimliğidir (işçi açılınca ya da kuyruğa alınınca üretilir, devirde ve `session.json` ile sonraki oturumda korunur). Olay türleri: `gorev.kuyruk`, `gorev.basladi`, `plan.onerildi`, `plan.karar`, `verify`, `gate.*`, `onay`, `limit`, `devir`, `maliyet`, `gorev.bitti` (`bitti`/`bitti_sayildi`/`oldurildu`/`coktu`/`devredilemedi`/`oturum_bitti`), sonradan eklenen `pr`, `birlesti`, `geri_alindi` ve `retro.*`. Geçmiş satır asla yeniden yazılmaz; okuyucu bilmediği alanı/türü yok sayar. Tasarım: `docs/specs/2026-12-24-olay-kaydi-design.md`.

- `coban olay export [--from] [--to] [--sahip] [--tur gorev.*] [--ozet]` — JSONL stdout'a; `--ozet` görev başına tek satır (süre, sonuç, verify deneme sayısı, maliyet, devir, PR). Tek dış arayüz budur; analiz Çoban'ın dışında yapılır.
- `coban olay pr <id|is> --url …`, `coban olay geri-al <id|is> --sha …`, `coban olay tara [--repo] [--gun 30] [--no-gh]` — PR/birleşme/geri alma bilgisini sonradan ek olay olarak yazar (aynı bilgi iki kez girmez). `merge` başarılıysa hub `birlesti`'yi kendisi yazar.
- `coban olay ice-aktar` — eski `history.jsonl`'dan maliyet ve gate satırlarını bir kez `v:0` olarak aktarır.
- `coban retro` — geçen haftanın özetini orkestratöre öneri talimatıyla gönderir; öneriler (`kural`/`talimat`/`skill`/`config`) `coban retro liste` ile görünür, `coban retro karar <n> evet|hayir` ile tek tek onaylanır. Onaylanan `talimat` `~/.coban/orkestra-notlari.md`'ye yazılır (yeni orkestratör okur), `kural` yalnız Mac'ten eklenir, `config` önerisi yalnız gösterilir.
- **Kendiliğinden haftalık retro:** `"retro": { "oto": true, "gun": "paz" }` (`gun`: `pzt|sal|car|per|cum|cmt|paz`). Çoban haftada bir, o günün gecesinde retroyu kendisi başlatır; `oto` yoksa yalnız elle başlar.
  - Hangi hafta: son tam hafta (UTC, pazartesi–pazar); `paz` gecesi o gece biten hafta. Pazar gecesinin son saatlerindeki olaylar özete yetişmeyebilir.
  - [Gece vardiyası](#gece-vardiyası-coban-gece) açıksa vardiya talimatının parçasıdır. Kapalıysa saat 02:00'den (`gece.tz`, yoksa sistem saati), durdurulmuş ya da o gece atlanmışsa `gece.saat`'ten sonra orkestratör ilk boş kaldığında çalışır.
  - Hafta başına bir kez: durum `~/.coban/retro/oto.json`'a mesajdan önce yazılır, yeniden başlatma aynı haftayı baştan başlatmaz. Öneri (ya da "öneri yok") gelmeden Çoban veya orkestratör yeniden başlarsa bir kez daha denenir; yine sonuç yoksa sabah tek satırla söylenir. Çoban kapalıydıysa ya da orkestratör meşgul/limitteyse kaçan hafta sonradan yapılır (birkaç hafta kaçtıysa yalnız sonuncusu). Saati geçtikten sonra açılan ayar o hafta için çalışmaz. Bitmiş bir haftayı elle başlattıysan ayrıca çalışmaz. Gündüz telafi edilen haftanın önerileri de ertesi sabahı bekler (`/retro` hemen gösterir).
  - Öneriler telefona tek tek düşmez: yöneticilere, geldikten sonraki ilk sabah saatinde (`gece.sabah`, yoksa 09:00) **tek mesaj** gider. Her madde sade dille ne değişeceğini, nedenini ve kaç işte görüldüğünü söyler; altında **yazılacak asıl metin ve hedef dosya** durur (özeti orkestratör yazar, onay asıl metin içindir). Düğmeler: Onayla / Reddet / Ayrıntı, sonda "Hepsini onayla". Sığmayan metin "KESİLDİ" diye işaretlenir, görünmez karakterler kod olarak yazılır; böyle öneri yalnız Ayrıntı'da tamamı açılınca onaylanır ve "Hepsini onayla"ya girmez. Anahtar gibi görünüp maskelenen bölümü olan öneri telefondan onaylanamaz. Onay, gösterilen metne bağlıdır: öneri sonradan değiştiyse uygulanmaz, yeniden gösterilir. Karar verilince aynı mesaj güncellenir.
  - Onaylanan not `~/.coban/orkestra-notlari.md`'den elle silinerek geri alınır (haftası ve numarası başlığında). Aynı adlı ikinci beceri önerisi öncekinin üzerine yazılmaz.
  - **Hiçbir öneri kendiliğinden uygulanmaz.** `kural` ve `config` önerileri telefondan karara bağlanamaz, "Hepsini onayla" onları kapsamaz. Kendi orkestratörü olan kişilerin işleri özete girmez.
  - Telefonda `/retro` bekleyen önerileri yeniden gönderir, `/retro simdi` geçen haftanın değerlendirmesini hemen başlatır (önerileri sabahı beklemez); ikisi de yalnız yöneticiler içindir.
- `coban eval cikar [--n 30] [--gun 60] [--sahip ad,ad] [--out dizin] [--tohum 1] [--belirsiz] [--maskeli]` — geçmişten tekrar oynatılabilir bir görev seti: `manifest.json` (`{ v, olusturma, kaynakAralik, tohum, n, filtreler }`) ve `gorevler.jsonl` (satır başına `is, sahip, repo, basSha, dal, gorev, verify, plan, profil, model, beklenen{etiket, sonuc, verifyDeneme, pr}, olcum{ms, usd, token, devir, gateBeklemeMs, elleOnay}`). Varsayılan çıktı `~/.coban/eval/<zaman>/` (`0700`/`0600`). Aday: bitmiş, `basSha`'sı bilinen, görev metni kayıtta tam olan görevler (aynı metnin tekrarlarından en yenisi; devir zinciri tek görev). Etiket: `iyi` = `bitti` + verify geçti (varsa) + PR/birleşme biliniyorsa birleşti ve 14 gün içinde geri alınmadı; `kotu` = öldürüldü/çöktü/verify vazgeçti ya da 14 gün içinde geri alındı; gerisi `belirsiz` (yalnız `--belirsiz` ile, boş kalan yerleri doldurur). Örnekleme ~%70 `iyi` / %30 `kotu`, verify var/yok × süre dilimi (<10 dk, 10–60 dk, >60 dk) × repo katmanlarına dengeli ve `--tohum` ile deterministiktir. Önce son 14 günü yerel git'te tarar. Yalnız kullanıcı çalıştırır (agent içinden reddedilir). İş repo'nun alt klasöründe yapıldıysa satırda `alt` da olur. Repo kopyalanmaz; oynatıcı klonu yerel repodan `basSha`'dan açar.
- `coban eval oynat <set|son> --aday <dosya>` — aynı seti iki kolda koşup "yeni kural işe yarıyor mu" sorusunu ölçer: [Eval oynatma](#eval-oynatma).

Config (`olay`): `kapali` (hiç yazma), `gorevMetni` (`kirp` varsayılan: ilk 500 karakter · `tam`: redakte tam metin ayrı `~/.coban/olay/metin/<sha>.txt` dosyasında · `yok`), `maske` (ek regex'ler), `haric` (sahip adları), `haricRepo` (eval setine girmeyecek ve oynatılmayacak repolar, adıyla; `x`, `x-…`'i de kapsar. Repo gerçek kimliğiyle tanınır: ana klasör, worktree'ler, remote adı; görev başlangıç commit'inden eşlenir, adı farklı ya da silinmiş worktree de elenir. Liste doluyken repo'su bu makinede bulunamayan görev de girmez. Hiç ayarlı değilse `eval cikar` ve `eval oynat` terminalde sorar, terminal yoksa durur; `[]` "hepsi açık" demektir), `saklamaAy` (saklama süresi, ay; varsayılan 12, `0` = sonsuz; daha eski ay dosyaları hub açılışında ve günde bir silinir).

### Eval oynatma

```sh
coban eval cikar --n 30
coban eval oynat son --aday yeni-kural.md --repo ~/kod/proje --hazirla "npm ci" --tekrar 3
```

**Ön koşul:** 500 karakterden uzun görevlerin metni kayda yalnız `"olay": { "gorevMetni": "tam" }` ile girer ([Gizlilik](#gizlilik)); varsayılan `kirp` ile bu görevler sete alınamaz. Ayar geriye dönük değildir: set, açıldıktan sonra biten `--verify`'lı görevlerden oluşur.

Her görev, başladığı commit'ten açılan tek kullanımlık bir klonda başsız bir işçiyle yapılır, sonra görevin kendi `verify` komutu çalışır. **A kolu** bugünkü notlar (`~/.coban/orkestra-notlari.md`; başkası için `--notlar <dosya>`), **B kolu** aynı notlar + aday dosya (`--yalniz-aday`: notların yerine aday). Notlar işçinin istemine eklenir: ölçülen, kuralın işçiye etkisidir; orkestratörün iş dağıtımına etkisi ölçülmez. Model, profil ve geri kalan her şey iki kolda aynıdır.

- **Önce onay:** görev × 2 kol × tekrar, repo, verify komutları, açılacak ağ adresleri ve görevlerin geçmiş maliyetinden token tahmini gösterilir; `e` denmeden hiçbir şey koşmaz. `--en-cok-gorev` varsayılan 5 (setin sırasıyla, hep aynı görevler). Yalnız bir terminalden başlar; agent ortamından, bir agent'ın alt sürecinden ve borudan reddedilir. Bu bir güvenlik sınırı değildir: aynı kullanıcıyla çalışan ve bunu bilerek dolanan bir süreç (kendi sahte terminali, koparılmış üst süreç) engellenmez.
- **Tavanlar:** `--en-cok-token` (varsayılan tahminin 1,5 katı; cache okumaları dahil), `--en-cok-kosu` (40) ve toplam süre `--en-cok-dk` (480). Token ve süre tavanı işçi çalışırken de uygulanır; yarım kalan çift karşılaştırmaya girmez. Kullanım bildirmeyen işçide token tavanı işlemez, öbür ikisi işler; rapor bunu söyler. Ctrl-C de işçiyi kapatır, klonu siler, o ana kadarki sonucu basar.
- **Ölçülemez:** `verify`'ı olmayan, verify'ı maskeli ya da klonun dışına bakan, commit'i `--repo` dizinlerinde (varsayılan bulunulan repo) olmayan, hazırlığı (`--hazirla`) başarısız, ya da **bugünkü** ayarda kapalı görevler (`olay.haric` kişileri, `olay.haricRepo` repoları; repo klasör, worktree ve remote adıyla da tanınır). Bunlara token harcanmaz.
- **Sayım:** hiçbir şey değiştirmeyen ya da `--sure-dk` (60) içinde bitmeyen işçi `kaldı`dır. İşçinin hiç çalışamadığı koşu (giriş, limit, çok uzun istem) kol kol ayrı yazılır; bu hatalar başarısız sayılınca sonuç değişiyorsa **"karar verilemedi"** denir. Art arda iki işçi hatasında oynatma durur. Doğrulaması işe başlamadan da geçen görev `[*]` ile işaretlenir: orada "geçti" yalnız "bozmadı" demektir.
- **Sonuç:** kol başına geçen/kalan, token, süre; görev görev fark; en sonda karar. Fark, kollar eşit olsaydı şansla çıkabilecek kadarsa (kesin permütasyon testi, p > 0,05) **"fark gösterilemedi"** der. Tek tekrarla 5 görev bu eşiği hiçbir sonuçla geçemez (en iyi p = 0,06): kanıt için `--tekrar` ya da `--en-cok-gorev` artırılır. Karar yalnız seçilen görevler için geçerlidir. `--json` bütün koşuları verir; dosyaya bir şey yazılmaz. Token ve süre farkı yalnız iki kolun da geçtiği çiftlerde ölçülür: erken pes etmek kazanç sayılmaz.
- **Yalıtım (yalnız Linux 6.12+, x86_64/arm64, `/usr/bin/python3`; macOS'ta ve kafes kurulamayan makinede "desteklenmiyor" der, kafessiz seçenek yoktur):** klonda remote ve sonraki commit'ler (asıl çözüm) yoktur. Hazırlık, işçi ve verify bir izin listesiyle çalışır (Landlock + seccomp):
  - *Dosya:* yalnız klonun geçici klasörüne yazar; onu, sistem programlarını/kütüphanelerini ve bilinen araç dizinlerini (`~/.nvm/versions`, `~/.cargo/bin`…; başkası için `--arac dizin`) okur. Öbür repolar, ev dizininin geri kalanı, `~/.coban`, `/etc`'nin geri kalanı, `/srv`, `/var`, `/run`, `/dev/shm` kapalıdır.
  - *Ağ:* yalnız yerel bir vekil üzerinden, yalnız izinli adreslere: işçi → model API'si (`api.anthropic.com` ya da profilin `ANTHROPIC_BASE_URL`'i), hazırlık → paket depoları (`--hazirla-ag` ile değişir), verify → hiçbir yer. UDP ve Unix soketi (systemd, D-Bus, docker, ssh-agent, Çoban) yoktur. Bedeli: işçi paket kuramaz; yerel sunucuya ya da Unix soketine bağlanan, sahte terminal açan testler kafeste geçmez, böyle görevler iki kolda da `kaldı` çıkar.
  - *Süreç:* koşu bitince, tavanda ve Ctrl-C'de işçinin başlattığı her süreç (`setsid`'liler dahil) ölür; dışarıdaki süreçlere sinyal gönderemez, sınırlarını (`prlimit`), önceliğini, zamanlamasını değiştiremez.
  - *Kimlik:* ortam sıfırdan kurulur; `gh`/`aws`/`git`/ssh kimliği ve kabuktaki sırlar geçmez. Claude işçisi kullanıcının MCP sunucuları, hook'ları ve ayarları olmadan açılır (`CLAUDE.md`'si iki kola da verilir); kendi model token'ı kendi sürecindedir.
  - Başlamadan önce kafesten çıkmayı kendisi dener (dosya, soket, port, `systemd-run --user`); biri işlerse koşmaz.
  - *Kapatılamayan:* kafesteki süreç dışarıdaki bir yolun (kullanıcının sahip olduğu) izinlerini ve zaman damgasını adını bilerek değiştirebilir (içeriğini değil), var olup olmadığını ve başka süreçlerin komut satırlarını (`/proc`) görebilir; vekilin port numarasıyla dışarıdaki bir adrese doğrudan bağlanabilir. Kazaya ve sıradan sızmaya karşıdır, düşmanca kod için tasarlanmadı.
- **İşçi:** kalıcı token'ı olan ilk Claude profili ya da `--profil`/`--model` (`coban token set <profil>` gerekir). Başka bir CLI için `--isci "<komut>"` (ulaşacağı adresler `--ag alan,alan`): istemi stdin'den alır, stdout'a satır satır JSON basar (`{"type":"assistant","message":{"id","usage"}}` isteğe bağlı, sonda `{"type":"result","usage",…,"is_error"}`; `claude -p --output-format stream-json` biçimi); klona dosya yazmasına kendisi izin vermelidir.

### Gizlilik

- Kayda **hiç girmeyenler**: ekran içeriği, devir notu, mesaj gövdeleri (yalnız sayıları), gate başlığı/ayrıntısı/komutu, gate raporu ve geri alma metni, izin sorusunun metni (yalnız anahtarının kısa sha256'sı), ortam değişkenleri, token'lar, mutlak ev dizini yolları (`cwd` `~` ile, ayrıca `repo` + göreli `alt`).
- **Görev metni** en riskli alandır: `redact()` (API anahtarı, JWT, PEM…), genel e-posta ve telefon deseni ve `olay.maske` desenleri `‹gizli›` ile maskelenir, kontrol karakterleri silinir, sonra `gorevMetni`'ne göre kırpılır/ayrılır/hiç yazılmaz. Çoban yalnız desen maskeler: **görev metnine kişisel ya da müşteri verisi yapıştırmayın**.
- **İki (N) kullanıcı:** her görev olayı `sahip` taşır. Mac başındaki kullanıcı `export`/`retro`/`eval` ile tüm sahipleri görür (`--sahip` süzer); soketten okuyan bir runAs işçisi ya da telefon yalnız kendi sahibinin satırlarını alır. `olay.haric` listesindeki sahiplerin görev metni hiç yazılmaz (sayılar yazılır) ve görevleri eval setine girmez. İkinci kullanıcının görevleri eval setine **varsayılan olarak girer**; dışlamak için `olay.haric` ya da `--sahip` (verilirse yalnız sahipsiz görevler + listelenen sahipler) kullanılır.
- Eval seti `‹gizli›` içeren görevleri almaz (`--maskeli` ile alınır); manifest dışlanan sahiplerin adlarını değil yalnız sayısını tutar. Set dosyaları görev metni taşır: paylaşmadan önce okuyun.
