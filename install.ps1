# zer0 installer for Windows:  irm https://raw.githubusercontent.com/Trancezzzz/zer0cli/main/install.ps1 | iex
# Installs the zer0 command (an AI coding agent in your terminal) for the current user; no admin needed.
# What it does: checks Node.js 20+, downloads zer0.mjs from the latest GitHub release, verifies its
# SHA-256, puts it and a zer0.cmd launcher in %LOCALAPPDATA%\zer0bot\bin (the folder the zer0bot app
# uses too), and adds that folder to your user PATH. Uninstall: delete that folder.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue' # Invoke-WebRequest is far faster without the progress bar
$repo = 'Trancezzzz/zer0cli'

function Say($text, $color = 'Gray') { Write-Host $text -ForegroundColor $color }

Say ''
Say '  zer0 installer' 'Magenta'
Say ''

# 1. Node.js 20+ (zer0 is one JavaScript file that runs on Node).
$node = Get-Command node -ErrorAction SilentlyContinue
$major = if ($node) { [int](((& node -v) -replace '^v', '') -split '\.')[0] } else { 0 }
if ($major -lt 20) {
  Say ($(if ($node) { "  Node.js $(& node -v) is too old: zer0 needs version 20 or newer." } else { '  zer0 needs Node.js 20 or newer, which is not installed.' })) 'Yellow'
  Say '  Install it, then run this installer again:'
  Say '    winget install OpenJS.NodeJS.LTS        (or download it from https://nodejs.org)' 'White'
  Say '  Or install the zer0bot app, which includes zer0: https://github.com/Trancezzzz/zer0bot/releases/latest'
  return
}

# 2. Download the latest zer0 and check it against the published checksum.
$bin = Join-Path $env:LOCALAPPDATA 'zer0bot\bin'
New-Item -ItemType Directory -Force -Path $bin | Out-Null
$base = "https://github.com/$repo/releases/latest/download"
$tmp = Join-Path $bin 'zer0.mjs.download'
Say '  Downloading zer0...'
Invoke-WebRequest -UseBasicParsing -Uri "$base/zer0.mjs" -OutFile $tmp
# Saved to a file: release downloads come as binary, so .Content would be bytes, not text.
$shaFile = "$tmp.sha256"
Invoke-WebRequest -UseBasicParsing -Uri "$base/zer0.mjs.sha256" -OutFile $shaFile
$want = (Get-Content -Raw $shaFile).Trim().Split(' ')[0].ToLower()
Remove-Item $shaFile -Force
$got = (Get-FileHash -Algorithm SHA256 $tmp).Hash.ToLower()
if ($want -ne $got) {
  Remove-Item $tmp -Force
  throw "The download didn't match its checksum (expected $want, got $got). Nothing was installed; try again."
}
Move-Item -Force $tmp (Join-Path $bin 'zer0.mjs')

# 3. The launcher. It leaves cmd's batch mode before starting zer0, so Ctrl+C never asks
# "Terminate batch job (Y/N)?". If the zer0bot app is installed, it keeps this file up to date.
$launcher = @(
  '@echo off',
  'where node >nul 2>nul || (echo zer0 needs Node.js 20+: winget install OpenJS.NodeJS.LTS & exit /b 1)',
  'goto #_zer0_# 2>nul || node "%~dp0zer0.mjs" %*'
) -join "`r`n"
Set-Content -Path (Join-Path $bin 'zer0.cmd') -Value $launcher -Encoding ASCII

# 4. Put the folder first on the user PATH. Read and write the raw registry value so entries like
# %USERPROFILE%\... stay as they are (SetEnvironmentVariable would expand them for good).
$key = Get-Item 'HKCU:\Environment'
$path = [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
$parts = @($path -split ';' | Where-Object { $_ -and ($_.TrimEnd('\') -ne $bin.TrimEnd('\')) })
$newPath = (@($bin) + $parts) -join ';'
if ($newPath -ne $path) {
  Set-ItemProperty -Path 'HKCU:\Environment' -Name Path -Value $newPath -Type ExpandString
  # Tell open programs (Explorer, new terminals) that PATH changed.
  Add-Type -Namespace Zer0 -Name Env -MemberDefinition '[DllImport("user32.dll", CharSet = CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr h, uint m, UIntPtr w, string l, uint f, uint t, out UIntPtr r);' -ErrorAction SilentlyContinue
  $r = [UIntPtr]::Zero
  [void][Zer0.Env]::SendMessageTimeout([IntPtr]0xffff, 0x1A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$r)
}
if (($env:Path -split ';') -notcontains $bin) { $env:Path = "$bin;$env:Path" } # this window, too

$version = (& node (Join-Path $bin 'zer0.mjs') -v) 2>$null
Say ''
Say "  Done: zer0 $version is installed in $bin" 'Green'
Say ''
Say '  Start it in any project folder:'
Say '    zer0' 'White'
Say '  It asks you to connect a model the first time (an API key, or Ollama / LM Studio on this computer).'
Say ''
