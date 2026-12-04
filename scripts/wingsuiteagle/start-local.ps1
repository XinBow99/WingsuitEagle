<#
.SYNOPSIS
Starts WingsuitEagle from source with pnpm (`pnpm line serve`).

.DESCRIPTION
Checks Node.js and pnpm, installs dependencies when node_modules is missing,
runs `line auth login` when there is no profile yet, creates a self-signed
certificate in certs\ when HTTPS is on and none exists, prints the sign-in
URLs, then runs the backend in this window. Stop it with Ctrl+C.

The sign-in token is kept in secrets\web-token (git-ignored) so it stays the
same across restarts. The profile passphrase is never read here: the page asks
for it on every visit.

.EXAMPLE
.\scripts\wingsuiteagle\start-local.ps1
HTTPS, only from this computer: https://localhost:8787/

.EXAMPLE
.\scripts\wingsuiteagle\start-local.ps1 -Lan
HTTPS, also from phones and other computers (LAN, Tailscale).

.EXAMPLE
.\scripts\wingsuiteagle\start-local.ps1 -Mcp read,send -McpChats Family
Also let Codex / Claude Code read and send messages in the chat Family
through http://127.0.0.1:8788/mcp (token in secrets\mcp-token).
#>
[CmdletBinding()]
param(
	# Listen on every network interface (0.0.0.0) instead of 127.0.0.1.
	[switch]$Lan,
	# Serve plain HTTP. Other devices then cannot sign in (no WebCrypto).
	[switch]$NoTls,
	[int]$Port = 8787,
	# Also load OpenChat (Square).
	[switch]$Square,
	# Sign-in token; default: LINEJS_WEB_TOKEN, then secrets\web-token.
	[string]$Token,
	# Replace the saved token in secrets\web-token.
	[switch]$NewToken,
	# Make a new certificate, e.g. after this computer's IP address changed.
	[switch]$NewCert,
	# Also accept the fixed connection in secrets\mcp-token, with these scopes, comma-separated: read, send (text), send_image.
	[ValidatePattern("^(read|send|send_image)(,(read|send|send_image))*$")]
	[string]$Mcp,
	# MCP port; always bound to 127.0.0.1.
	[int]$McpPort = 8788,
	# Limit MCP to these chats (ids or exact names). Default: every chat.
	[string[]]$McpChats,
	# Replace the saved MCP token in secrets\mcp-token.
	[switch]$NewMcpToken
)

. (Join-Path $PSScriptRoot "common.ps1")
$root = Get-RepoRoot
Push-Location $root
$previousToken = $env:LINEJS_WEB_TOKEN
$previousMcpToken = $env:LINEJS_MCP_TOKEN
try {
	Assert-Command node "Install Node.js 22.18+, 24.11+ or 26+ (for example: nvm use 26.14.0)."
	Assert-Command pnpm "Install it with: npm i -g pnpm@12"
	$version = [version]((node --version).Trim().TrimStart("v"))
	$supported = ($version.Major -eq 22 -and $version.Minor -ge 18) -or
		($version.Major -eq 24 -and $version.Minor -ge 11) -or
		$version.Major -ge 26
	if (-not $supported) {
		throw "Node.js $version is not supported; use 22.18+, 24.11+ or 26+ (for example: nvm use 26.14.0)."
	}

	if (-not (Test-Path (Join-Path $root "node_modules\.modules.yaml"))) {
		Write-Step "Installing dependencies (pnpm install)"
		pnpm install
		if ($LASTEXITCODE -ne 0) { throw "pnpm install failed." }
	}

	$profiles = (pnpm --silent line auth profiles --json) -join "`n" | ConvertFrom-Json
	$active = @($profiles.profiles | Where-Object { $_.path -eq $profiles.active })
	if ($active.Count -eq 0) {
		Write-Step "No LINE profile yet: set a profile passphrase, then scan the QR code with LINE on your phone"
		pnpm --silent line auth login
		if ($LASTEXITCODE -ne 0) { throw "line auth login failed." }
	}

	$serveArgs = @("--silent", "line", "serve", "--port", "$Port")
	$serveArgs += @("--host", $(if ($Lan) { "0.0.0.0" } else { "127.0.0.1" }))
	if ($Square) { $serveArgs += "--square" }
	$scheme = "http"
	if (-not $NoTls) {
		$certs = Join-Path $root "certs"
		Initialize-Certificate $certs $NewCert.IsPresent
		$serveArgs += @("--tls-cert", (Join-Path $certs "cert.pem"), "--tls-key", (Join-Path $certs "key.pem"))
		$scheme = "https"
	}

	# Passed through the environment, not the command line, so it does not show
	# up in the process list.
	$env:LINEJS_WEB_TOKEN = Get-WebToken $Token $root $NewToken.IsPresent
	$serveArgs += @("--mcp-port", "$McpPort", "--mcp-host", "127.0.0.1")
	if ($Mcp) {
		$env:LINEJS_MCP_TOKEN = Get-McpToken $root $NewMcpToken.IsPresent
		$serveArgs += Get-McpServeArgs $Mcp $McpChats
	}
	Show-SignInUrls $scheme $Port $Lan.IsPresent $env:LINEJS_WEB_TOKEN
	Show-McpInfo $McpPort $Mcp $McpChats
	Write-Step "Starting the backend; stop it with Ctrl+C"
	pnpm @serveArgs
	exit $LASTEXITCODE
} finally {
	$env:LINEJS_WEB_TOKEN = $previousToken
	$env:LINEJS_MCP_TOKEN = $previousMcpToken
	Pop-Location
}
