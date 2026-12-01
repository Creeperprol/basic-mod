# One-shot setup of a Windows PC for AI Link: psmux (tmux), Node, Git, the ai-link repo, the link MCP server in
# Claude Code, the same-Wi-Fi key, the firewall ports, then the tmux workspace. Run it again any time to update.
#
#   irm https://raw.githubusercontent.com/Creeperprol/ai-link/main/link-bridge/windows-setup.ps1 -OutFile setup.ps1
#   .\setup.ps1 -LanKey <key>          # the key from the Mac:  cat ~/.ai-link/lan.key
#
#   -LanKey KEY   join the Mac's Wi-Fi link (both machines then see each other's sessions in link_peers / Radar)
#   -Repo DIR     where to keep ai-link (default ~\ai-link)
#   -Count N      AI panes in the workspace (default 3); -NoStart skips opening it
# UNTESTED on a real Windows machine (checked with PowerShell 7 on macOS).
param([string]$LanKey = '', [string]$Repo = (Join-Path $HOME 'ai-link'), [ValidateRange(1, 8)][int]$Count = 3, [switch]$NoStart)
$ErrorActionPreference = 'Stop'

function Have($name) { [bool](Get-Command $name -ErrorAction SilentlyContinue) }
function Step($t) { Write-Host "==> $t" -ForegroundColor Cyan }
function Refresh-Path { $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User') }

Step 'Tools (winget)'
foreach ($t in @(@('tmux', 'psmux'), @('node', 'OpenJS.NodeJS.LTS'), @('git', 'Git.Git'))) {
  if (Have $t[0]) { Write-Host "  $($t[0]) ok" } else {
    Write-Host "  installing $($t[1])"
    winget install --id $t[1] -e --accept-source-agreements --accept-package-agreements | Out-Null
  }
}
Refresh-Path
if (-not (Have 'node')) { Write-Error 'Node.js did not install; open a new PowerShell window and run this again.'; exit 1 }

Step "ai-link repo at $Repo"
if (Test-Path -LiteralPath (Join-Path $Repo '.git')) {
  git -C $Repo pull --ff-only
} else {
  git clone https://github.com/Creeperprol/ai-link.git $Repo
}
$Bridge = Join-Path $Repo 'link-bridge'
$Server = Join-Path $Bridge 'server.mjs'

Step 'link MCP server in Claude Code'
if (Have 'claude') {
  claude mcp remove link --scope user 2>$null | Out-Null
  claude mcp add link --scope user -e LINK_CLI=claude -- node $Server
} else {
  Write-Warning 'Claude Code is not installed (npm i -g @anthropic-ai/claude-code); add the link server later:'
  Write-Host "  claude mcp add link --scope user -e LINK_CLI=claude -- node `"$Server`""
}
if (Have 'codex') { codex mcp add link --env LINK_CLI=codex -- node $Server 2>$null | Out-Null }

Step 'Same Wi-Fi link (lan.mjs)'
if ($LanKey) {
  node (Join-Path $Bridge 'lan.mjs') join $LanKey
} elseif (-not (Test-Path (Join-Path $HOME '.ai-link\lan.key'))) {
  Write-Warning 'No -LanKey: on the Mac run  cat ~/.ai-link/lan.key  and run this script again with -LanKey <key>.'
}

Step 'Firewall (UDP 47811 discovery, TCP 47812 messages; private networks only)'
try {
  if (-not (Get-NetFirewallRule -DisplayName 'AI Link LAN' -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName 'AI Link LAN' -Direction Inbound -Protocol UDP -LocalPort 47811 -Profile Private -Action Allow | Out-Null
    New-NetFirewallRule -DisplayName 'AI Link LAN' -Direction Inbound -Protocol TCP -LocalPort 47812 -Profile Private -Action Allow | Out-Null
  }
  Write-Host '  ok'
} catch {
  Write-Warning 'Could not add the firewall rules (needs an admin PowerShell). Windows may ask to allow Node.js the first time: choose Private networks.'
}

if (-not $NoStart) {
  Step 'Opening the tmux workspace (Radar keeps lan.mjs running)'
  & (Join-Path $Bridge 'tmux-open.ps1') -Count $Count -Mix claude -Dir $HOME
}
