# What's new in zer0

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
