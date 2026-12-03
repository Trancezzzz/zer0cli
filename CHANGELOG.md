# What's new in zer0

## 0.21.0
- **zer0 has its own home**: https://github.com/Trancezzzz/zer0cli. Install with one line (`irm https://raw.githubusercontent.com/Trancezzzz/zer0cli/main/install.ps1 | iex` on Windows, `curl -fsSL https://raw.githubusercontent.com/Trancezzzz/zer0cli/main/install.sh | sh` on macOS and Linux); `zer0 update` now gets new versions from here. The zer0bot app still includes zer0 and keeps it up to date as before.
- **zer0 checks its work before it says it's done**: when the model finishes after changing code, zer0 checks the changed files itself (curly quotes used as code quotes, imports of files that don't exist, broken JSON, and type errors from the project's own TypeScript) and sends anything it finds back to the model to fix, up to twice. Small models no longer "finish" leaving a build that can't run. ZER0_NO_VERIFY=1 turns it off.
- **Better at TypeScript and real projects**: zer0 tells the model what kind of project it's in (TypeScript or JavaScript, ES modules, package manager, the scripts package.json defines, whether dependencies are installed), so it runs the project's own commands instead of guessing, and follows TypeScript rules (create what you import, strict types, run the typecheck).
- Code is written with straight quotes; the model is told never to use curly ones.
- Earlier history (zer0 0.1 to 0.20, built inside the zer0bot repository) is kept in this repository's commits.
