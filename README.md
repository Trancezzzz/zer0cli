# zer0

A coding agent in your terminal. It reads, edits and runs code in your project with any model
connected in zer0bot (cloud or local), through zer0bot's local API server.

## Install

zer0bot → Settings → General → Local API server → **Install the zer0 command**. That also needs the
Local API server switched on. No separate Node.js install is required: the command runs with
zer0bot's own executable.

## Use

```sh
cd my-project
zer0                              # interactive session
zer0 "fix the failing test"       # one task, then exit
zer0 -m anthropic/claude-sonnet-5-5 "review src/"
git diff | zer0 "write a commit message for this"
```

| Option | |
|---|---|
| `-m, --model <id>` | model (`provider/model`, see `--models`) |
| `-y, --yes` | don't ask before editing files or running commands |
| `-C, --cwd <dir>` | work in another folder |
| `--models`, `--status` | list models, show the connection |

In a session: `/model <id>`, `/models`, `/clear`, `/status`, `/help`, `/exit`. End a line with `\`
to keep typing. Ctrl+C stops the current step.

## Tools and approvals

`read_file`, `list_files` and `search` run freely inside the project folder. `edit_file`,
`write_file`, `run_command` and anything outside the folder ask first: **y**es, **a**lways (for
this session) or **n**o. Without a terminal (piped) and without `--yes`, changes are declined.

Project instructions are read from `ZER0.md`, `AGENTS.md` or `CLAUDE.md` in the folder.

## Other servers

Set `ZER0_BASE_URL` (and `ZER0_API_KEY`, `ZER0_MODEL`) to use any OpenAI-compatible server
directly. Without zer0bot or those, `OPENAI_API_KEY` or a local Ollama is used.
