<#
.SYNOPSIS
Builds and (re)starts the WingsuitEagle Docker container.

.DESCRIPTION
Checks that Docker is running, builds the image when it is missing (or with
-Build), runs `line auth login` in a throwaway container when the volume has
no profile yet, creates a self-signed certificate in certs\ when HTTPS is on
and none exists, then replaces the container and prints the sign-in URLs.

The container restarts with Docker (--restart unless-stopped) and holds no
profile passphrase: it starts locked, and the page asks for the passphrase on
every visit. The sign-in token is kept in secrets\web-token (git-ignored) so
it stays the same when the container is recreated.

.EXAMPLE
.\scripts\wingsuiteagle\start-docker.ps1
HTTPS, only from this computer: https://localhost:8787/

.EXAMPLE
.\scripts\wingsuiteagle\start-docker.ps1 -Build -Lan
Rebuild the image after `git pull`, and allow phones and other computers.

.EXAMPLE
.\scripts\wingsuiteagle\start-docker.ps1 -Mcp read
The MCP endpoint for Codex / Claude Code is always on at http://127.0.0.1:8788
(published on this computer only, even with -Lan); make links for it in the
web client: Settings -> MCP connections. -Mcp also accepts one fixed
connection with the token in secrets\mcp-token.
#>
[CmdletBinding()]
param(
	# Rebuild the image (do this after updating the code).
	[switch]$Build,
	# Publish the port on every network interface instead of 127.0.0.1.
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
	# Follow the container log after starting (Ctrl+C stops following, not the container).
	[switch]$Follow,
	# Also accept the fixed connection in secrets\mcp-token, with these scopes, comma-separated: read, send (text), send_image.
	[ValidatePattern("^(read|send|send_image)(,(read|send|send_image))*$")]
	[string]$Mcp,
	# MCP port, published on 127.0.0.1 only.
	[int]$McpPort = 8788,
	# Limit MCP to these chats (ids or exact names). Default: every chat.
	[string[]]$McpChats,
	# Replace the saved MCP token in secrets\mcp-token.
	[switch]$NewMcpToken,
	[string]$Name = "wingsuiteagle",
	[string]$Image = "wingsuiteagle",
	[string]$Volume = "linejs-data"
)

. (Join-Path $PSScriptRoot "common.ps1")
$root = Get-RepoRoot
Push-Location $root
$previousToken = $env:LINEJS_WEB_TOKEN
$previousMcpToken = $env:LINEJS_MCP_TOKEN
try {
	Assert-Command docker "Install Docker Desktop."
	if ((Invoke-Native docker @("info")).ExitCode -ne 0) {
		throw "Docker is not running. Start Docker Desktop and try again."
	}

	if ($Build -or (Invoke-Native docker @("image", "inspect", $Image)).ExitCode -ne 0) {
		Write-Step "Building the image $Image"
		docker build -t $Image .
		if ($LASTEXITCODE -ne 0) { throw "docker build failed." }
	}

	$listed = Invoke-Native docker @("run", "--rm", "-v", "${Volume}:/data", $Image, "auth", "profiles", "--json")
	if ($listed.ExitCode -ne 0) {
		throw ("Could not read the profiles in the volume ${Volume}:`n" + ($listed.Output -join "`n"))
	}
	$profiles = ($listed.Output -join "`n") | ConvertFrom-Json
	$active = @($profiles.profiles | Where-Object { $_.path -eq $profiles.active })
	if ($active.Count -eq 0) {
		Write-Step "No LINE profile in $Volume yet: set a profile passphrase, then scan the QR code with LINE on your phone"
		docker run --rm -it -v "${Volume}:/data" $Image auth login
		if ($LASTEXITCODE -ne 0) { throw "line auth login failed." }
	}

	$publish = if ($Lan) { "${Port}:8787" } else { "127.0.0.1:${Port}:8787" }
	$runArgs = @(
		"run", "-d", "--name", $Name, "--restart", "unless-stopped",
		"-p", $publish, "-v", "${Volume}:/data",
		# Without a value, docker copies LINEJS_WEB_TOKEN from this process, so the
		# token is not on the command line.
		"-e", "LINEJS_WEB_TOKEN"
	)
	$serveArgs = @("serve", "--host", "0.0.0.0")
	if ($Square) { $serveArgs += "--square" }
	$scheme = "http"
	if (-not $NoTls) {
		$certs = Join-Path $root "certs"
		Initialize-Certificate $certs $NewCert.IsPresent
		$runArgs += @("-v", "${certs}:/certs:ro")
		$serveArgs += @("--tls-cert", "/certs/cert.pem", "--tls-key", "/certs/key.pem")
		$scheme = "https"
	}
	$env:LINEJS_WEB_TOKEN = Get-WebToken $Token $root $NewToken.IsPresent
	# The MCP endpoint listens on every interface inside the container; Docker
	# publishes it on this computer's loopback only, whatever -Lan says. The same
	# port on both sides, so the links the web client makes point at it.
	$runArgs += @("-p", "127.0.0.1:${McpPort}:${McpPort}")
	$serveArgs += @("--mcp-host", "0.0.0.0", "--mcp-port", "$McpPort")
	if ($Mcp) {
		$env:LINEJS_MCP_TOKEN = Get-McpToken $root $NewMcpToken.IsPresent
		$runArgs += @("-e", "LINEJS_MCP_TOKEN")
		$serveArgs += Get-McpServeArgs $Mcp $McpChats
	}

	if ((Invoke-Native docker @("container", "inspect", $Name)).ExitCode -eq 0) {
		Write-Step "Replacing the container $Name"
		docker rm -f $Name | Out-Null
	}
	Write-Step "Starting the container $Name"
	docker @runArgs $Image @serveArgs | Out-Null
	if ($LASTEXITCODE -ne 0) { throw "docker run failed." }

	Start-Sleep -Seconds 2
	$state = (Invoke-Native docker @("inspect", "-f", "{{.State.Running}}", $Name)).Output -join ""
	if ($state.Trim() -ne "true") {
		docker logs $Name
		throw "The container stopped right after starting; see the log above."
	}
	Show-SignInUrls $scheme $Port $Lan.IsPresent $env:LINEJS_WEB_TOKEN
	Show-McpInfo $McpPort $Mcp $McpChats
	Write-Host "Log: docker logs -f $Name    Stop: docker stop $Name" -ForegroundColor DarkGray
	if ($Follow) { docker logs -f $Name }
} finally {
	$env:LINEJS_WEB_TOKEN = $previousToken
	$env:LINEJS_MCP_TOKEN = $previousMcpToken
	Pop-Location
}
