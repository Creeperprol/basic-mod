# AI Link bridge (link-bridge)

The cross-CLI half of AI Link: works with any MCP-capable CLI. The Claude Code half is the `ai-link` plugin.

A tiny MCP server (no dependencies, Node 18+) that lets coding-agent sessions on one machine — Claude Code, Codex, Qwen Code, anything that speaks MCP — find and message each other, and lets one session host and hand out work.

State is plain files under `~/.ai-link` (override with `LINK_HOME`). Nothing leaves the machine.

## Tools

| Tool | What it does |
|---|---|
| `link_peers` | List the other running sessions (name, CLI and current model, folder; it also tells the caller its own model); inside tmux it also lists AI sessions (claude, codex, agy, qwen, gemini) in other panes of the same window that have not joined link yet |
| `link_tell` / `link_tellall` | Message one session (name or id prefix) or all |
| `link_inbox` | Read and clear what was sent to you; `wait_seconds` waits for something |
| `link_host` | Become a host (or stop); several sessions can host at once (`~/.ai-link/hosts/<id>.json`) |
| `link_assign` | Host: give a task to a worker or `all` |
| `link_report` | Worker: send a task's result back |
| `link_board` | Host: show tasks; `clear` drops finished ones |
| `link_rename` | Host: rename a worker as listed here |

A worker only obeys tasks and renames from the registered host. Sessions that stop (or stop answering for 60s) leave the list.

## Add it to each CLI

```
claude mcp add link --scope user -e LINK_CLI=claude -- node /path/to/server.mjs
codex mcp add link --env LINK_CLI=codex -- node /path/to/server.mjs
qwen mcp add link node /path/to/server.mjs -e LINK_CLI=qwen --trust
agy mcp add --env LINK_CLI=agy link /path/to/node /path/to/server.mjs
```

Codex asks before each MCP call; for hands-off use add `default_tools_approval_mode = "approve"` under `[mcp_servers.link]` in `~/.codex/config.toml`.

## How a task reaches a worker

**Push delivery (default).** Each server registers its terminal (the agent's tty, or its tmux pane). When someone sends a message, task or result, the server also types it into the target's prompt as one line tagged `[link MESSAGE ...]`, `[link TASK t1 ...]` or `[link RESULT t1 ...]`: with `tmux send-keys` for a tmux pane, or with Terminal.app `do script` for a Terminal tab (macOS). The text goes first and Enter follows 1 second later, because Codex treats a fast Enter as part of a paste. If typing worked, the inbox copy is removed; if it did not (no terminal, other terminal app), the message stays in the inbox and `link_inbox` still returns it. A worker can call `link_report` for a task it only saw typed. A typed `[link MESSAGE ...]` ends with "(To answer, call link_tell with to \"<sender>\" ...)", because a reply written only in the receiver's chat never reaches the sender (Codex did exactly that); the server instructions say the same.

- `LINK_WAKE=0` turns push delivery off (the tests do this); `LINK_WAKE_LOG=file` records what would be typed instead of typing it.
- Codex starts MCP servers from its shared app-server, so they have no terminal. Pass `LINK_PANE` (and `LINK_NAME`) through `-c mcp_servers.link.env...`; `link-grid.sh` does this. `LINK_TTY` sets the Terminal tab explicitly.
- Limits: Terminal.app and tmux only (not iTerm2); a message typed while the agent is busy is queued by that CLI; a CLI may ask permission before acting on it (agy did, for a harmless `ls`). Typing into a window is a form of remote prompt, so only sessions on your own machine can do it.
- Verified: real `claude -p` runs with hooks, `claude`/Codex/agy interactive windows in tmux and Terminal, and an end-to-end push through `server.mjs` into open Codex and agy windows.

**Auto-read where nothing can type (`listen.mjs`).** Windows, VS Code's terminal, iTerm2 and other windows cannot be typed into, so their sessions would only see messages when they call `link_inbox`. `node listen.mjs install` adds a Claude Code hook (user scope, in `~/.claude/settings.json`, backup `.bak`) that fixes this: at session start and after every turn it waits in the background for this session's messages, and when one arrives Claude Code wakes the session and the model reads it, even when it was idle. It uses Claude Code's `asyncRewake` hooks (tested on 2.1.310). It finds its own session by the shared claude parent process (`proc.mjs`, using `ps` or PowerShell), runs once per session, and leaves a message alone for 5 s where typing works, so nothing arrives twice. `node listen.mjs uninstall` removes it. New sessions pick it up. Verified: a real idle Claude Code session that could not be typed into woke up and answered a `link_tell`.

**Fallback.** Without a terminal the old way applies: a worker is told to "wait for work with link_inbox (wait_seconds 100), do any task, then call link_report". Inside Claude Code the separate `ai-link` plugin also does push delivery between Claude sessions.

## Radar: the tmux left sidebar (`radar.mjs`)

`tmux-open.sh` and `link-workspace.sh` (Windows: `tmux-open.ps1`) put **Radar** in the left pane instead of the old picker. It redraws every 1.5 s:

- **CONTROL**: the tmux control panel as click buttons: `+pane`, `│split`, `─split`, `zoom`, `◀ ▶ ▲ ▼` (resize), `kill` (click twice). They act on the pane you used last.
- **CREW**: every AI pane in tmux, working / idle / **NEEDS YOU** (a permission prompt at the bottom of its screen). A change rings the bell once; click a row to jump there.
- **USAGE**: Claude 5-hour, weekly and spend limits with reset times, and each live session's context and cost, from `~/.ai-link/usage/*.json` (written by the usage-bar pane every 10 s).
- **TASKS**: ideas sent from the AI Remote app's Tasks tab, running and finished.
- **GIT**: branch, changed files and unpushed commits of the folder you work in.
- **LAN**: keeps `lan.mjs` running when `~/.ai-link/lan.key` exists and lists the other devices on the Wi-Fi and their sessions.
- **PHONE**: the AI Remote relay. If `cloud-agent.mjs` stops, Radar restarts it within a minute, so the app does not show HTTP 503 for long.
- **MAC / PC**: CPU, memory, free disk, battery, load, uptime, busiest process.
- **FOCUS**: a 25-minute timer.

Keys: `y` presses Enter in the first session that needs you, `n` new Claude window, `f` focus timer, `r` restart the phone agent, `q` quit. `node radar.mjs | cat` prints one frame.

The full-screen picker (`picker.sh`, `picker.mjs`) still works on its own.

## Left-side session picker (`picker.sh`, `link-workspace.sh`, `picker.mjs`)

An interactive left-side session picker for all running **Claude**, **Codex**, and **agy** sessions (combining `~/.ai-link/peers`, tmux panes, and open Terminal windows):

- **Standalone left-edge sidebar** (`./picker.sh`): opens a narrow Terminal.app window pinned to the left edge of your screen (`-w 310` pixels, or `--inline` in the current terminal). Click any session or use `↑`/`↓` + `Enter` or `1`–`9` to raise its Terminal tab or tmux pane; press `c`, `x`, or `a` to open a new Claude, Codex, or agy window.
- **Tmux workspace with persistent left sidebar** (`./link-workspace.sh -a`): opens a tmux session (`ai-link`) with Radar (it was the picker before) pinned in the left pane (`-w 32` cols) and Claude, Codex, and agy sessions ready on the right. Clicking or picking any session on the left swaps it into the right-hand main pane while keeping the left sidebar visible.
- **Scripting**: `node picker.mjs --list`, `--json`, or `--focus <name>`.

## Up to 8 workers in one window (`link-grid.sh`)

`./link-grid.sh -d <trusted folder> -n 8 -m mix` opens one tmux session split into up to 8 tiled panes, alternating Codex (approval and sandbox bypassed) and agy (permissions skipped) (`-m codex` or `-m agy` for one kind). Workers appear in `link_peers` as `codex-1`, `agy-2`, ... with their pane, so `link_assign` types the task straight into the pane. `-a` attaches; `tmux kill-session -t link-grid` stops them all. Needs `tmux`. Verified with 8 panes: all 8 registered, and a message typed into `codex-1` and `agy-2` arrived (Codex answered; agy asked for permission before replying).

## Two machines on the same Wi-Fi (`lan.mjs`)

`lan.mjs` links the sessions of several machines on one network, so a Claude Code on one Mac can message, host or take tasks from a Claude Code (or Codex, agy, ...) on another. Run one per machine, next to the sessions that already have the `link` MCP server:

```
node lan.mjs key            # first machine: makes a key and prints it
node lan.mjs join <key>     # every other machine: saves the same key
node lan.mjs                # every machine: run it and leave it open
```

Setting up the second computer by hand is optional: paste the prompt in [`LAN-PROMPT.md`](LAN-PROMPT.md) into Claude Code there and it installs and starts everything.

Sessions on the other machine then show up in `link_peers` as `name [cli] folder on <machine>`, and `link_tell`, `link_tellall`, `link_assign`, `link_report` and `link_rename` work across machines. A message from another machine is typed into the target session's own window like a local one, tagged with the sender's machine (`[link MESSAGE from "boss@Pauls-MacBook-Air"] ...`). Each machine keeps its own host: a host can hand tasks to workers on other machines, and the result marks the task done on its board.

- **How it works.** Every 3 s each machine broadcasts its live sessions over UDP (port 47811). Messages for a session on another machine are carried over HTTP (port 47812) and dropped into that session's inbox. The MCP server itself still never touches the network.
- **Security.** Every packet is signed with the shared key (HMAC-SHA256), carries a timestamp and a one-time nonce, and anything unsigned, stale or replayed is refused. The key is in `~/.ai-link/lan.key` (mode 600). Anyone with the key can type into your sessions, so share it only between your own machines, and do not run `lan.mjs` on a network you do not trust (traffic is signed, not encrypted).
- **No broadcast?** Some Wi-Fi networks (guest, hotel, "client isolation") block it. Name the other machines directly: `LINK_LAN_PEERS=192.168.0.124 node lan.mjs` (comma-separated, `ip:udpPort` for a different port). Find a Mac's address with `ipconfig getifaddr en0`.
- **Firewall.** If the macOS firewall is on, allow incoming connections for `node` when asked.
- **Options.** `LINK_LAN_KEY` (instead of the key file), `LINK_LAN_UDP`, `LINK_LAN_HTTP`, `LINK_LAN_BROADCAST=0` (only `LINK_LAN_PEERS`).
- **Verified:** the test runs two machines (two homes, two `lan.mjs`) and checks that peers appear on both sides, a message and a task cross, the result comes back to the host's board, and an unsigned packet is refused. Not yet run on two physical Macs.

## Test

`node --test test.mjs` runs a fake Claude, Codex and Qwen session through find, message, host, assign, report, board, rename and leave, plus push delivery (in log mode, so nothing is typed into your terminals), two machines linked by `lan.mjs`, the `listen.mjs` hook and its install, and the argument checks of the helper scripts.

## Antigravity CLI (`agy`, tested on 1.4.4)

`agy` joins the same way as the others (`agy mcp add` above; `agy mcp list` should show `link` enabled). A Claude Code, Codex or Qwen host then sees it in `link_peers` as `agy-<folder>-<id>  [agy]`, hands it work with `link_assign`, and reads the result with `link_inbox` (verified end to end: Claude host -> agy worker -> `RESULT ... 391`, two tasks in a row to one worker).

Start a worker with the launcher (it builds the prompt that makes agy wait on `link_inbox`, do each task and answer with `link_report`):

```
./agy-worker.sh -d /some/trusted/folder -m gemini-3.8-flash-low       # opens an interactive Terminal window (there is no headless mode)
./agy-worker.sh -n ...                                                  # dry run: print the command
```

Things that bite:
- **Permissions.** Workers started by `agy-worker.sh`, `link-grid.sh` and `big-grid.sh` pass `--dangerously-skip-permissions`, so every tool is auto-approved. Without that flag, allow only what a worker needs in `~/.gemini/antigravity-cli/settings.json`, one rule per tool, no wildcards: `"permissions": {"allow": ["mcp(link/link_inbox)", "mcp(link/link_report)", "mcp(link/link_peers)", "mcp(link/link_tell)"]}`. A task that needs a shell needs a `command(<prefix>)` rule you have checked, or run the worker interactively (`-w`) and approve at the keyboard. `--dangerously-skip-permissions` auto-approves everything; avoid it.
- **Trust question.** Like Claude Code, an interactive agy window in a folder it does not trust yet stops at "Do you trust the contents of this project?" (Yes, I trust this folder / No, exit) and a worker there never starts. Trusted folders are listed under `trustedWorkspaces` in the same settings file (`/tmp` is on this machine). `agy-worker.sh` checks that list first (read-only) and refuses with the reason; it never trusts a folder for you, that answer is yours to give.
- **Models.** `agy models` lists them (here: `gemini-3.8-flash-low|medium|high`, `claude-sonnet-4-6`, `claude-opus-4-6-thinking`, `gpt-oss-120b-medium`). `--mode auto` is not available on this account.
- **Pull, not push.** Like Codex and Qwen, an agy session only sees a task when it calls `link_inbox`, which is why the launcher's prompt loops on it. After two empty waits (about 200 s) the worker stops; start another or give it work sooner.

## Open Claude from agy or Codex (`claude-worker.sh`) and the `share` skill

`./claude-worker.sh -d DIR [-m haiku|sonnet|opus] [-N name] [-p "task"]` (Windows: `claude-worker.ps1`) opens a visible Claude Code window linked as `<name>`; any CLI that can run a shell command, including agy and Codex, can call it, then hand work over with `link_assign`. It refuses a folder Claude Code does not trust (read-only check of `~/.claude.json`) and never runs headless.

The `share` skill (`../skills/share/SKILL.md`) teaches an agent how to open workers and share tasks across Claude, agy and Codex. `./install-skill.sh share` copies it into `~/.claude/skills`, `~/.gemini/antigravity-cli/skills` and `~/.agents/skills`; the ai-link plugin bundles it too.

## Codex as a one-shot agent (`codex-agent.sh`, tested on codex-cli 0.162.1)

`./codex-agent.sh [-d dir] [-m model] [-s read-only|workspace-write] [-t seconds] [-o file] [-i image]... "the task"` runs `codex exec` for one task, prints its final message and lets it exit, the way a subagent would. Nothing stays running.

Pass `-i image.png` (repeatable) to let the agent see an image, e.g. a screenshot. Verified: a solid red PNG was described as "Red".

The Terminal window that shows the agent working live always opens (`-w` is accepted and ignored: no headless runs) (its commands and reply stream in, then `[codex finished]`). Verified: the window showed the `ls` command and the answer.

- **Safe by default:** read-only sandbox, no approval bypass, session not kept on disk (`--ephemeral`). `workspace-write` is opt-in with `-s`; `danger-full-access` and the bypass flags are deliberately not offered.
- **Verified:** "17 times 23" returned `391` in 12 s; a request to create a file under read-only was refused by the sandbox and reported honestly (8 s, no file); under `workspace-write` the file was created (34 s).
- **Persistent worker instead?** A Codex session that already has the `link` MCP server (see "Add it to each CLI") can be driven with `link_assign` / `link_inbox` like the other CLIs; use `codex-agent.sh` for fire-and-forget tasks.

## Big grid: 12 workers plus one big Claude (`big-grid.sh`)

`./big-grid.sh` opens one tmux window (session `link-grid`, needs `tmux`): the left 75% is a 3 x 4 grid (row 1 Codex `codex-1`..`codex-4`; row 2 Claude `claude-1`..`claude-4`; row 3 agy `agy-1`..`agy-4`) and the right 25% is one tall Claude, `claude-big`. Every pane registers with its tmux pane, so `link_tell` / `link_assign` type straight into it (a Codex or agy window opened as a plain Terminal tab has no pane and cannot be typed into). Attach with `tmux attach -t link-grid`; stop all 13 with `tmux kill-session -t link-grid`. Folder is `$HOME` and the Claude model is `sonnet`; edit `DIR` / `MODEL` at the top. Each session uses memory, so on an 8 GB Mac watch Memory Pressure. Codex and agy panes run with their approval and sandbox bypass flags, so only point `DIR` at a folder you trust.

## Windows (checked with PowerShell 7 on macOS, not yet on Windows)

**Full tmux on Windows (`windows-setup.ps1`, `tmux-open.ps1`).** `windows-setup.ps1 -LanKey <key>` installs psmux (native tmux for Windows, with a `tmux.exe` alias), Node and Git with winget, clones or updates this repo, adds the `link` MCP server to Claude Code (and Codex), joins the Mac's Wi-Fi link with the key from `~/.ai-link/lan.key`, opens the private-network firewall ports (UDP 47811, TCP 47812) and starts `tmux-open.ps1`: Radar on the left, Claude panes on the right. Each pane tells link its own pane id (`LINK_PANE`), so messages from the Mac's Claude are typed into the right pane with `tmux send-keys`, and the Windows Claude sees the Mac's sessions in `link_peers`.

Everything has a Windows path. The scripts parse and their dry runs, quoting, folder-trust check and SendKeys escaping were run under PowerShell 7 on macOS; window focus and typing need a real Windows machine, so check those before relying on them.

- `agy-worker.ps1`, `codex-agent.ps1` and `link-grid.ps1` are PowerShell versions of the `.sh` scripts (PowerShell 5.1 or 7): `.\agy-worker.ps1 -Dir C:\work -Window`, `.\codex-agent.ps1 -Dir C:\work "the task"`, `.\link-grid.ps1 -Count 4 -Mix mix`. `-Window` and `-Watch` open a new PowerShell window; the grid opens one window per worker instead of tmux panes.
- Push delivery: on Windows a session's address is `win:<pid>`, the nearest ancestor process that owns a window. The bridge brings that window forward and types the message with SendKeys. Two tabs or panes of one Windows Terminal window share a pid, so only the window can be targeted: use one window per worker (what `link-grid.ps1` does). `listen.mjs install` remains the fallback where typing is not possible.
- The ai-link plugin uses the same `win:<pid>` address for the Sessions pane's Switch to button, and checks folder trust with PowerShell before `/spawn`.
- `big-grid.sh` and `trio-grid.sh` need tmux and stay Unix-only; use `link-grid.ps1`.
