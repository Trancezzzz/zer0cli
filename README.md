# zer0

A coding agent in your terminal, in the spirit of Claude Code and opencode. Docs: https://trancezzzz.github.io/zer0cli/ It reads, edits and
runs code in your project with any model: cloud providers with your own key, models you downloaded
in zer0bot (run on this computer, offline), or a local server like Ollama.

## Install

Install it with one line (needs Node.js 20+; no admin rights):

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/Trancezzzz/zer0cli/main/install.ps1 | iex
```

```sh
# macOS and Linux
curl -fsSL https://raw.githubusercontent.com/Trancezzzz/zer0cli/main/install.sh | sh
```

The script downloads `zer0.mjs` from the latest release, checks its SHA-256, adds a `zer0` command
(`%LOCALAPPDATA%\zer0bot\bin` on Windows, `~/.local/bin` elsewhere) and puts it on your PATH. Run it
again to update. If you use the zer0bot app, it installs and updates the same command for you.

Or from the app: zer0bot → Settings → General → Local API server → **Install the zer0 command**.

## Connect a model

Run `zer0`. With nothing connected it opens **Connect a provider**: pick one (Anthropic, OpenAI,
OpenRouter, Gemini, xAI, Groq, Mistral, DeepSeek, Together, Fireworks), paste a key, pick a model.
Keys in the environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, …) are used automatically.

Local models need no key:

- models downloaded in zer0bot appear as `local/…` and run inside zer0 (zer0bot need not be open);
- Ollama, LM Studio, llama.cpp/LocalAI, Jan, KoboldCpp and vLLM are found when running;
- `/connect` → "Local or custom server (URL)…" adds any OpenAI-compatible server.

## Use

```sh
cd my-project
zer0                              # interactive
zer0 -c                           # continue the last session in this folder
zer0 "fix the failing test"       # one task, plain output
zer0 update                       # install the latest zer0
zer0 --resume                     # pick an earlier session (or: zer0 --resume <id>, zer0 -c for the latest)
zer0 --dangerously-skip-permissions   # never ask (block rules still apply); only somewhere disposable
git diff | zer0 "write a commit message"
zer0 -m anthropic/claude-sonnet-5-5 "review src/"
```

| Key | |
|---|---|
| `enter` | send (while zer0 works: queue it) |
| `shift/alt+enter`, `ctrl+j` | new line |
| `shift+tab` | cycle modes: normal · **accept edits** (file changes in the project don't ask) · **plan** (read-only) |
| `tab` | **Build** (edits and runs) / **Plan** (read-only, proposes a plan first) |
| `@path`, `!command` | attach a file or image (png/jpg/gif/webp) · run a shell command |
| `# note` | remember it for this project (added to ZER0.md) |
| `ctrl+p` | command palette |
| `ctrl+o` | the full output of the latest command |
| `alt+v` (`ctrl+v`) | paste an image from the clipboard (a screenshot) |
| `ctrl+r` | search what you typed before |
| `esc esc` | rewind to before an earlier prompt |
| `ctrl+x` then `m` / `c` / `l` / `n` / `u` / `a` | models · connect · sessions · new · undo · auto-approve |
| `ctrl+←/→`, `home/end`, `ctrl+w/u/k` | move and delete by word / line |
| `esc` | interrupt · close · clear |
| `ctrl+c` twice | quit |

Commands: `/init` (write ZER0.md), `/review` (review uncommitted changes), `/commit`, `/compact`
(summarise to free context), `/rewind` or esc esc (go back to before an earlier prompt: files and conversation), `/rename`,
`/doctor` (check the setup), `/resume` (an earlier session), `/copy` (last answer), `/export` (conversation as Markdown), `/context` (how full the context is),
`/permissions` (see, add and remove rules), `/mcp` (manage MCP servers), `/skills`, `/plugins`, `/models`, `/connect`, `/sessions`, `/new`, `/undo`, `/auto`, `/help`.

## Tools and safety

`read_file`, `list_files`, `search` (respects .gitignore; uses ripgrep when installed) and
`todo_write` run freely inside the project. `edit_file`, `write_file`, `run_command` (Git Bash or
PowerShell on Windows), `web_search`, `web_fetch` and anything outside the folder ask first. Every file change can be undone (`ctrl+x u`). Commands get no keyboard input, so a
prompt fails at once instead of hanging.

Long sessions are trimmed to fit the model's context automatically (old tool output first); `/compact`
does it with a summary. Temporary provider errors (rate limits, overload) are retried.

When zer0 asks, you can allow once, for the rest of the session, or always in this project (saved as
a rule), or decline and type what to do instead. Permission rules skip the question or block a call
outright; `/permissions` lists and edits them. Put them in `.zer0/settings.json` (the
project, shared with your team) or `settings.json` in the settings folder below (just you):

```json
{ "permissions": {
    "allow": ["run_command(npm test*)", "run_command(git status*)", "edit_file(src/**)"],
    "deny":  ["edit_file(.env*)", "run_command(rm -rf*)", "read_file(secrets/**)"] } }
```

A rule is a tool name, optionally with a pattern for its main argument (path, command or URL; `*`
matches anything). Deny always wins.

## The web

Every model, local ones included, can use the internet with two tools shaped like Claude Code's:

- `web_search` finds pages: titles, links and snippets, optionally only from some sites
  (`allowed_domains`) or never from others (`blocked_domains`).
- `web_fetch` reads one page as clean text. Given what it's looking for (`prompt`), it returns only the
  parts of a long page about that, so a whole docs page fits even a small local model's memory.
  http is upgraded to https; private and local network addresses are refused (use `curl` for those).
- GitHub links (repos, files, folders, issues, pull requests, releases, commits, gists) and npm / PyPI
  package pages are read through their official APIs, so they work fully (their web pages are drawn by
  JavaScript or refuse automated readers). Set `GITHUB_TOKEN` for private repositories and higher rate
  limits; it is only ever sent to api.github.com. With the `gh` command installed and signed in, zer0
  can also use it (`gh pr diff`, `gh issue view`, `gh api`…).

Search works without a key (DuckDuckGo answers and Wikipedia, through their official APIs), which is
fine for facts but thin for code. For real web results, any of these is used first when present:
zer0bot's own private search engine (when the app is running it), a SearXNG you run
(`ZER0_SEARXNG_URL`), or a Brave Search / Tavily key (`BRAVE_API_KEY`, `TAVILY_API_KEY`, or in
`settings.json`: `{ "search": { "searxng": "http://…", "braveKey": "…", "tavilyKey": "…" } }`).
Approving with "always allow in this project" saves a per-site rule like `web_fetch(https://docs.python.org/*)`.

## Full screen or inline

zer0 fills the terminal window by default, like opencode: the conversation above, the prompt pinned at
the bottom, PgUp/PgDn to scroll, and your terminal back exactly as it was when you quit. `zer0 --inline`
prints into the terminal instead, like Claude Code, so the conversation stays in your scrollback.
`/fullscreen` switches the default.

## Your own commands

Save a prompt as `.zer0/commands/<name>.md` in the project (shared with your team) or in `commands/`
in the settings folder below (just you), and run it as `/<name>`. Text after the command replaces
`$ARGUMENTS` in the file, or is added at the end. A front matter `description:` line becomes the
hint in the command list. Files in `.claude/commands` are picked up too.

## Hooks

Commands zer0 runs for you, set in `settings.json` in the settings folder below:

```json
{ "hooks": {
    "afterEdit": ["npx prettier --write $FILE", "npx eslint $FILE"],
    "stop": ["powershell -c [console]::beep()"] } }
```

`afterEdit` runs after zer0 edits or writes a file (`$FILE` is that file). If a hook fails, its output
is added to the tool result, so zer0 sees lint errors and fixes them. `stop` runs when zer0 finishes a
turn. Each hook has a minute. Hooks are only read from your own settings, never from a project's
`.zer0/settings.json`, so a cloned repository can't run commands on your machine.

## MCP servers and sub-agents

MCP servers add tools. Add one from a terminal:

```sh
zer0 mcp add github npx -y @modelcontextprotocol/server-github   # a program (your settings)
zer0 mcp add --project docs https://example.com/mcp              # a remote server (this folder's .mcp.json)
zer0 mcp add -e GITHUB_TOKEN=… -H "Authorization: Bearer …" …    # environment variables / headers
zer0 mcp list                                                    # state and tools of each server
zer0 mcp disable github   ·   zer0 mcp enable github   ·   zer0 mcp remove github
```

In the app, `/mcp` lists servers with their state (✓ connected, ✗ failed, ○ off) and lets you
reconnect, disable, enable, remove or add one. Or write the config yourself: `.mcp.json` in the
project, `mcpServers` in `.zer0/settings.json`, or your own `settings.json` (`"disabled": true` keeps a
server configured but off):

```json
{ "mcpServers": {
    "files": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."] },
    "docs":  { "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer …" } } } }
```

Their tools show up as `mcp__server__tool` and ask before running, like other tools (permission rules
apply). The `task` tool lets zer0 hand a self-contained job to a sub-agent with a fresh context; only
its final answer comes back.

## VS Code

`zer0 vscode` installs the companion extension. With your project folder open in VS Code, zer0 sees
the file you have open, what you've selected (so "fix this" means your selection) and VS Code's errors
in that file; the status bar shows `⧉ VS Code · app.ts (5 lines selected)`. Ctrl+Esc in VS Code opens
zer0 in a terminal beside your code. It all stays on this computer: the extension answers only on
127.0.0.1 and only to zer0 (with a random token). `/doctor` shows whether it's connected.

## Custom agents

Like Claude Code's sub-agents: a `<name>.md` in `.zer0/agents/` (the project) or `agents/` in the
settings folder, or `.claude/agents/` (existing Claude Code agents work as they are). zer0 hands a job
to one with its task tool; `/agents` lists them.

```markdown
---
name: docs-writer
description: Writes and updates documentation for a module
tools: Read, Write, Edit        # optional; default: read-only tools (Claude Code names work)
model: inherit                  # or a zer0 model id
---
Write clear, short docs with an example for every public function.
```

An agent that may change files or run commands asks you first, like zer0 itself.

## Skills and plugins

A **skill** is a folder with a `SKILL.md`: instructions for one kind of task, with a `name` and a
`description` in its front matter. zer0 tells the model which skills exist (just the descriptions) and
the model loads one with the `skill` tool when a task matches, so many skills cost almost no context.
Skills live in `.zer0/skills/<name>/` or `.claude/skills/<name>/` (the project) and `skills/<name>/` in
the settings folder (just you). Other files in the folder (templates, checklists) can be read when the
instructions refer to them. `/skills` switches them on or off.

```markdown
---
name: release
description: How to cut a release of this project
---
1. Update CHANGELOG.md …
```

A **plugin** is a folder in `plugins/` in the settings folder that bundles `commands/*.md`,
`skills/<name>/SKILL.md` and `.mcp.json`, described by `plugin.json` (`name`, `description`,
`version`). Claude Code plugins (`.claude-plugin/plugin.json`) work as they are; their hooks aren't
run. `/plugins` switches them on or off.

Project instructions are read from `ZER0.md`, `AGENTS.md` or `CLAUDE.md`.

## Settings

Saved keys, sessions and the last model live in `%APPDATA%\zer0` (Windows), `~/Library/Application
Support/zer0` (macOS) or `~/.config/zer0` (Linux). `ZER0_BASE_URL` / `ZER0_API_KEY` / `ZER0_MODEL`
point zer0 at any OpenAI-compatible server; `ZER0_CONTEXT_CHARS` overrides the context budget.
