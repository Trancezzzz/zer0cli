# What's new in zer0

## 0.25.0
- **VS Code companion**: `zer0 vscode` installs it. zer0 then sees the file you have open, your selection (so "explain this" or "fix this" means it) and VS Code's errors in that file, and the status bar shows what's open. Ctrl+Esc in VS Code opens zer0 beside your code. Local only, token-protected. Also attached to each release as `zer0-vscode.vsix`.
- **Docs site**: https://trancezzzz.github.io/zer0cli/, built from this README and changelog.

## 0.24.0
- **Local models start instantly after the first time**: the helper that runs downloaded models now stays running between zer0 sessions with the model loaded (the second run of a task went from 18 s to 1 s). It quits by itself after 15 idle minutes; ZER0_KEEP_ALIVE sets the minutes (0: quit with zer0). It only listens on this computer and only answers zer0 (random token).
- **Local models use their real context size**: up to 32K tokens when the model supports it and memory allows (was a fixed 8K), and zer0 budgets from the size actually loaded, so long sessions compact far less (about 107,000 characters of history instead of 16,000 with Qwen 3.5 4B). ZER0_LOCAL_CONTEXT caps it.
- **Paste screenshots**: alt+v (or ctrl+v where the terminal passes it through) attaches the image on the clipboard as [Image #1], like Claude Code.
- **`pnpm smoke`**: before a release, runs a real task on a real (local) model and checks the result: files written, straight quotes, the program runs, types check.

## 0.23.0
- **GitHub, npm and PyPI links work fully**: GitHub issue, pull request and file pages are drawn by JavaScript (reading them gave blank lines or menus) and npm refuses automated readers. zer0 now reads them through their official APIs: repositories with their README, files, folders, issues and pull requests with comments and changed files, releases, commits, gists, and npm / PyPI packages (version, dependencies, README).
- Set `GITHUB_TOKEN` for private repositories and higher rate limits (sent only to api.github.com). The model also knows it can use the `gh` command when it's installed and signed in.

## 0.22.0
Closer to Claude Code and opencode:
- **Edits read like Claude Code's**: "Updated src/app.ts with 2 additions and 1 removal", and the diff shows only the lines that really changed, with line numbers and a line of context.
- **Command output under each step**: `Bash(npm test)` shows the first lines of what it printed (red when it failed), then `… +N lines (ctrl+o to expand)`. **Ctrl+O** opens the full output of the latest command.
- **Shift+Tab cycles modes**: normal → **accept edits** (file changes inside the project run without asking; commands still ask) → **plan** (read-only).
- **Custom agents**: put `<name>.md` files in `.zer0/agents/` or `.claude/agents/` (Claude Code agents work as they are) with a description, optional tools and model; zer0 hands jobs to them. `/agents` lists them. Agents that can change things ask first.
- **MultiEdit**: several changes to one file in one step (all or none), which saves time on local models.
- **A livelier working line**: `✻ Pondering… (12s · ↓ 1.2k tokens · esc to interrupt)`.
- The automatic check of changed files only shows when it finds something to fix.

## 0.21.2
- Removed the `BashOutput` step: a background server's first output (with its address) is shown when it starts, the model checks it by requesting that address, and `kill_shell` stops it.

## 0.21.1
- **Fixed: zer0 getting stuck on commands like `npm run dev`.** When a command timed out or you pressed esc, only the shell was stopped; the programs it started (npm, node, vite…) kept running and kept zer0 waiting forever. Now everything the command started is stopped.
- **Servers and watchers run in the background, like Claude Code**: `npm run dev`, `vite`, `next dev`, `--watch` and similar start in the background; zer0 returns as soon as the server is up (with its address), and the model stops it with `kill_shell`. Background commands stop when zer0 quits. `run_in_background` lets the model choose for any command.
- zer0 finds Git Bash in more places (Git installed elsewhere, found through PATH) and never uses WSL's `bash.exe` by mistake.

## 0.21.0
- **zer0 has its own home**: https://github.com/Trancezzzz/zer0cli. Install with one line (`irm https://raw.githubusercontent.com/Trancezzzz/zer0cli/main/install.ps1 | iex` on Windows, `curl -fsSL https://raw.githubusercontent.com/Trancezzzz/zer0cli/main/install.sh | sh` on macOS and Linux); `zer0 update` now gets new versions from here. The zer0bot app still includes zer0 and keeps it up to date as before.
- **zer0 checks its work before it says it's done**: when the model finishes after changing code, zer0 checks the changed files itself (curly quotes used as code quotes, imports of files that don't exist, broken JSON, and type errors from the project's own TypeScript) and sends anything it finds back to the model to fix, up to twice. Small models no longer "finish" leaving a build that can't run. ZER0_NO_VERIFY=1 turns it off.
- **Better at TypeScript and real projects**: zer0 tells the model what kind of project it's in (TypeScript or JavaScript, ES modules, package manager, the scripts package.json defines, whether dependencies are installed), so it runs the project's own commands instead of guessing, and follows TypeScript rules (create what you import, strict types, run the typecheck).
- Code is written with straight quotes; the model is told never to use curly ones.
- Earlier history (zer0 0.1 to 0.20, built inside the zer0bot repository) is kept in this repository's commits.
