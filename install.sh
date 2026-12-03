#!/bin/sh
# zer0 installer for macOS and Linux:  curl -fsSL https://raw.githubusercontent.com/Trancezzzz/zer0cli/main/install.sh | sh
# Installs the zer0 command (an AI coding agent in your terminal) for the current user; no sudo.
# What it does: checks Node.js 20+, downloads zer0.mjs from the latest GitHub release, verifies its
# SHA-256, puts it in ~/.local/share/zer0 with a `zer0` launcher in ~/.local/bin.
# Uninstall: rm -rf ~/.local/share/zer0 ~/.local/bin/zer0
set -eu

repo="Trancezzzz/zer0cli"
base="https://github.com/$repo/releases/latest/download"
share="${XDG_DATA_HOME:-$HOME/.local/share}/zer0"
bin="$HOME/.local/bin"

say() { printf '%s\n' "$*"; }

say ""
say "  zer0 installer"
say ""

# 1. Node.js 20+ (zer0 is one JavaScript file that runs on Node).
major=0
if command -v node >/dev/null 2>&1; then major=$(node -p 'process.versions.node.split(".")[0]'); fi
if [ "$major" -lt 20 ]; then
  if [ "$major" -gt 0 ]; then say "  Node.js $(node -v) is too old: zer0 needs version 20 or newer."; else say "  zer0 needs Node.js 20 or newer, which is not installed."; fi
  say "  Install it (https://nodejs.org, or e.g. 'brew install node'), then run this installer again."
  exit 1
fi

# 2. Download the latest zer0 and check it against the published checksum.
mkdir -p "$share" "$bin"
tmp="$share/zer0.mjs.download"
say "  Downloading zer0…"
if command -v curl >/dev/null 2>&1; then
  curl -fsSL "$base/zer0.mjs" -o "$tmp"
  want=$(curl -fsSL "$base/zer0.mjs.sha256" | cut -d' ' -f1)
else
  wget -qO "$tmp" "$base/zer0.mjs"
  want=$(wget -qO- "$base/zer0.mjs.sha256" | cut -d' ' -f1)
fi
if command -v sha256sum >/dev/null 2>&1; then got=$(sha256sum "$tmp" | cut -d' ' -f1); else got=$(shasum -a 256 "$tmp" | cut -d' ' -f1); fi
if [ "$want" != "$got" ]; then
  rm -f "$tmp"
  say "  The download didn't match its checksum (expected $want, got $got). Nothing was installed; try again."
  exit 1
fi
mv -f "$tmp" "$share/zer0.mjs"

# 3. The launcher.
cat > "$bin/zer0" <<EOF
#!/bin/sh
exec node "$share/zer0.mjs" "\$@"
EOF
chmod +x "$bin/zer0"

say ""
say "  ✓ zer0 $(node "$share/zer0.mjs" -v) installed in $bin"
case ":$PATH:" in
  *":$bin:"*) ;;
  *)
    say ""
    say "  $bin isn't on your PATH yet. Add this line to ~/.zshrc or ~/.bashrc, then open a new terminal:"
    say "    export PATH=\"\$HOME/.local/bin:\$PATH\""
    ;;
esac
say ""
say "  Start it in any project folder:   zer0"
say ""
