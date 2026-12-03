# zer0

A coding agent in your terminal, in the spirit of Claude Code and opencode. It reads, edits and
runs code in your project with any model: cloud providers with your own key, models you downloaded
in zer0bot (run on this computer, offline), or a local server like Ollama.

## Install

zer0bot → Settings → General → Local API server → **Install the zer0 command**. Node.js is used
when installed (needed for the interactive app); zer0bot's runtime runs one-off tasks without it.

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
git diff | zer0 "write a commit message"
zer0 -m anthropic/claude-sonnet-5-5 "review src/"
```

| Key | |
|---|---|
| `enter` | send (while zer0 works: queue it) |
| `shift/alt+enter`, `ctrl+j` | new line |
| `tab` | **Build** (edits and runs) / **Plan** (read-only, proposes a plan first) |
| `@path`, `!command` | attach a file or image (png/jpg/gif/webp) · run a shell command |
| `ctrl+p` | command palette |
| `ctrl+x` then `m` / `c` / `l` / `n` / `u` / `a` | models · connect · sessions · new · undo · auto-approve |
| `ctrl+←/→`, `home/end`, `ctrl+w/u/k` | move and delete by word / line |
| `esc` | interrupt · close · clear |
| `ctrl+c` twice | quit |

Commands: `/init` (write ZER0.md), `/review` (review uncommitted changes), `/commit`, `/compact`
(summarise to free context), `/rewind` (undo the whole last turn: files and conversation),
`/mcp` (connected MCP servers), `/models`, `/connect`, `/sessions`, `/new`, `/undo`, `/auto`, `/help`.

## Tools and safety

`read_file`, `list_files`, `search` (respects .gitignore; uses ripgrep when installed) and
`todo_write` run freely inside the project. `edit_file`, `write_file`, `run_command` (Git Bash or
PowerShell on Windows), `fetch_url` and anything outside the folder ask first: yes, always (this
session) or no. Every file change can be undone (`ctrl+x u`). Commands get no keyboard input, so a
prompt fails at once instead of hanging.

Long sessions are trimmed to fit the model's context automatically (old tool output first); `/compact`
does it with a summary. Temporary provider errors (rate limits, overload) are retried.

Permission rules skip the question or block a call outright. Put them in `.zer0/settings.json` (the
project, shared with your team) or `settings.json` in the settings folder below (just you):

```json
{ "permissions": {
    "allow": ["run_command(npm test*)", "run_command(git status*)", "edit_file(src/**)"],
    "deny":  ["edit_file(.env*)", "run_command(rm -rf*)", "read_file(secrets/**)"] } }
```

A rule is a tool name, optionally with a pattern for its main argument (path, command or URL; `*`
matches anything). Deny always wins.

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

MCP servers add tools. List them in `.mcp.json` in the project, under `mcpServers` in
`.zer0/settings.json`, or in your own `settings.json`:

```json
{ "mcpServers": {
    "files": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."] },
    "docs":  { "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer …" } } } }
```

Their tools show up as `mcp__server__tool` and ask before running, like other tools (permission rules
apply). The `task` tool lets zer0 hand a self-contained job to a sub-agent with a fresh context; only
its final answer comes back.

Project instructions are read from `ZER0.md`, `AGENTS.md` or `CLAUDE.md`.

## Settings

Saved keys, sessions and the last model live in `%APPDATA%\zer0` (Windows), `~/Library/Application
Support/zer0` (macOS) or `~/.config/zer0` (Linux). `ZER0_BASE_URL` / `ZER0_API_KEY` / `ZER0_MODEL`
point zer0 at any OpenAI-compatible server; `ZER0_CONTEXT_CHARS` overrides the context budget.
