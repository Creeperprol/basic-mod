# Windows version of tmux-open.sh: a full tmux workspace on Windows with psmux (native tmux for Windows,
# `winget install psmux`, which also installs tmux.exe). Left: the Radar sidebar (crew, usage, phone tasks, LAN,
# tmux control buttons). Right: COUNT AI panes that join link, so Claude here can talk to Claude on your Mac
# over the same Wi-Fi (lan.mjs, which Radar keeps running).
#
#   .\tmux-open.ps1 [-Count 1-8] [-Mix claude|codex|agy|mix|term] [-Dir DIR] [-Session NAME] [-NoSidebar] [-DryRun]
# UNTESTED on a real Windows machine (checked with PowerShell 7 on macOS).
param(
  [ValidateRange(1, 8)][int]$Count = 3,
  [ValidateSet('claude', 'codex', 'agy', 'mix', 'term')][string]$Mix = 'claude',
  [string]$Dir = (Get-Location).Path,
  [string]$Session = '',
  [switch]$NoSidebar,
  [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not (Test-Path -LiteralPath $Dir -PathType Container)) { Write-Error "no such folder: $Dir"; exit 2 }
$Dir = (Resolve-Path -LiteralPath $Dir).Path
if (-not $Session) { $Session = "ai-$Count" }
if ($Session -notmatch '^[A-Za-z0-9._-]+$') { Write-Error 'invalid session name'; exit 2 }

$Tmux = Get-Command tmux -ErrorAction SilentlyContinue
if (-not $Tmux) { $Tmux = Get-Command psmux -ErrorAction SilentlyContinue }
if (-not $Tmux -and -not $DryRun) { Write-Error 'psmux is not installed: winget install psmux'; exit 2 }
$Node = (Get-Command node -ErrorAction SilentlyContinue)
if (-not $Node -and -not $DryRun) { Write-Error 'Node.js is not installed: winget install OpenJS.NodeJS.LTS'; exit 2 }
$Shell = if (Get-Command pwsh -ErrorAction SilentlyContinue) { 'pwsh' } else { 'powershell' }

function CliFor([int]$i) {
  if ($Mix -ne 'mix') { return $Mix }
  return @('claude', 'codex', 'agy')[($i - 1) % 3]
}

# One pane: learn its own pane id (psmux may not set TMUX_PANE), tell link which CLI it is, start the CLI.
function PaneCommand([int]$i) {
  $cli = CliFor $i
  $pre = "`$env:LINK_PANE = if (`$env:TMUX_PANE) { `$env:TMUX_PANE } else { (tmux display-message -p '#{pane_id}') }; `$env:LINK_CLI = '$cli'; `$env:LINK_NAME = '$cli-$i'; "
  switch ($cli) {
    'claude' { $run = 'claude' }
    'codex' { $run = "codex -c 'mcp_servers.link.env.LINK_NAME=`"codex-$i`"'" }
    'agy' { $run = 'agy --dangerously-skip-permissions' }
    default { $run = '' }
  }
  $enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($pre + $run))
  return "$Shell -NoLogo -NoExit -EncodedCommand $enc"
}

$plan = @()
$plan += ,@('new-session', '-d', '-s', $Session, '-c', $Dir, (PaneCommand 1))
for ($i = 2; $i -le $Count; $i++) {
  $flag = if ($i -eq 2) { '-h' } else { '-v' }
  $plan += ,@('split-window', $flag, '-t', $Session, '-c', $Dir, (PaneCommand $i))
}
if ($Count -ge 3) { $plan += ,@('select-layout', '-t', $Session, 'main-vertical') }
if (-not $NoSidebar) {
  $nodeExe = if ($Node) { $Node.Source } else { 'node' }
  $radar = "`"$nodeExe`" `"$(Join-Path $Here 'radar.mjs')`""
  $plan += ,@('split-window', '-hb', '-f', '-l', '34', '-t', $Session, '-c', $Dir, $radar)
}
$plan += ,@('set-option', '-t', $Session, 'mouse', 'on')
$plan += ,@('set-option', '-t', $Session, 'pane-border-status', 'top')

if ($DryRun) {
  foreach ($a in $plan) { Write-Output ("tmux " + ($a -join ' ')) }
  exit 0
}

& $Tmux.Source has-session -t $Session 2>$null
if ($LASTEXITCODE -eq 0) {
  Write-Output "Session '$Session' already exists; attaching."
} else {
  foreach ($a in $plan) {
    & $Tmux.Source @a
    if ($LASTEXITCODE -ne 0) { Write-Warning ("tmux " + ($a -join ' ') + " failed") }
  }
}
& $Tmux.Source attach -t $Session
