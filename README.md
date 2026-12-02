# zer0

A coding agent in your terminal, in the style of opencode and Claude Code. It reads, edits and
runs code in your project with any model connected in zer0bot (cloud or local), through zer0bot's
local API server.

## Install

zer0bot → Settings → General → Local API server → **Install the zer0 command** (the Local API
server must be on). No separate Node.js is needed: the command runs with zer0bot's own executable.

## The app

Run `zer0` in a project folder. It opens full screen: the conversation, a sidebar (model, agent,
context, changed files, always-allowed tools) on wide terminals, and the prompt at the bottom.

| Key | |
|---|---|
| `enter` | send (while zer0 works: queue the message) |
| `alt+enter`, `\` then `enter` | new line |
| `tab` | switch **Build** (edits and runs) / **Plan** (read-only, proposes a plan first) |
| `@path` | attach a file (suggestions as you type) |
| `!command` | run a shell command; its output goes into the conversation |
| `/` | commands: `/new`, `/sessions`, `/models`, `/agent`, `/undo`, `/auto`, `/clear`, `/help`, `/exit` |
| `ctrl+p` | command palette |
| `ctrl+x` then `m` / `l` / `n` / `u` / `a` / `h` | model · sessions · new session · undo last change · auto-approve · keys |
| `pgup` / `pgdn` | scroll |
| `esc` | interrupt zer0 · close a dialog · clear the prompt |
| `ctrl+c` twice | quit |

Sessions are saved and can be reopened (`ctrl+x l`). File edits show as diffs and can be undone
one by one (`ctrl+x u`).

## One-off and scripts

```sh
zer0 "fix the failing test"                   # one task, plain output
git diff | zer0 "write a commit message"
zer0 -m anthropic/claude-sonnet-5-5 "review src/"
```

| Option | |
|---|---|
| `-m, --model <id>` | model (`provider/model`, see `--models`) |
| `-y, --yes` | don't ask before editing files or running commands |
| `-C, --cwd <dir>` | work in another folder |
| `--models`, `--status` | list models, show the connection |

## Tools and approvals

`read_file`, `list_files` and `search` run freely inside the project folder. `edit_file`,
`write_file`, `run_command` and anything outside the folder ask first: yes, always (this session)
or no. Piped without `--yes`, changes are declined. Project instructions are read from `ZER0.md`,
`AGENTS.md` or `CLAUDE.md`.

## Other servers

Set `ZER0_BASE_URL` (and `ZER0_API_KEY`, `ZER0_MODEL`) to use any OpenAI-compatible server
directly. Without zer0bot or those, `OPENAI_API_KEY` or a local Ollama is used.
