# Shared helpers for the WingsuitEagle start scripts. Dot-source it:
#   . (Join-Path $PSScriptRoot "common.ps1")
# Works in Windows PowerShell 5.1 and PowerShell 7. Keep this file ASCII:
# Windows PowerShell reads a script without a BOM in the system code page.

Set-StrictMode -Version 3

function Get-RepoRoot {
	(Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
}

function Write-Step([string]$Text) {
	Write-Host "==> $Text" -ForegroundColor Cyan
}

function Assert-Command([string]$Name, [string]$Hint) {
	if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
		throw "$Name was not found. $Hint"
	}
}

# IPv4 addresses other devices can use to reach this computer: LAN and VPNs
# such as Tailscale. Loopback, link-local and Hyper-V/WSL switches are skipped.
function Get-LanAddresses {
	$addresses = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
		Where-Object {
			$_.IPAddress -notlike "127.*" -and
			$_.IPAddress -notlike "169.254.*" -and
			$_.InterfaceAlias -notlike "vEthernet*"
		} |
		Select-Object -ExpandProperty IPAddress
	@($addresses)
}

function Find-OpenSsl {
	$command = Get-Command openssl -ErrorAction SilentlyContinue
	if ($command) { return $command.Source }
	$candidates = @(Join-Path $env:ProgramFiles "Git\usr\bin\openssl.exe")
	$git = Get-Command git -ErrorAction SilentlyContinue
	if ($git) {
		# ...\Git\cmd\git.exe -> ...\Git\usr\bin\openssl.exe
		$candidates += Join-Path (Split-Path (Split-Path $git.Source)) "usr\bin\openssl.exe"
	}
	foreach ($candidate in $candidates) {
		if (Test-Path $candidate) { return $candidate }
	}
	throw "openssl was not found. Install Git for Windows (it includes openssl), or put cert.pem and key.pem in certs\ yourself."
}

# Runs a native command and returns its output, without Windows PowerShell 5.1
# turning its stderr into errors.
function Invoke-Native([string]$File, [string[]]$Arguments) {
	$previous = $ErrorActionPreference
	$ErrorActionPreference = "Continue"
	try {
		$output = & $File @Arguments 2>&1 | ForEach-Object { "$_" }
		[pscustomobject]@{ ExitCode = $LASTEXITCODE; Output = @($output) }
	} finally {
		$ErrorActionPreference = $previous
	}
}

# Creates certs\cert.pem and certs\key.pem (self-signed, P-256, one year) for
# localhost and every LAN address, unless they exist. Warns when an existing
# certificate does not cover an address this computer has now.
function Initialize-Certificate([string]$Directory, [bool]$Force) {
	$cert = Join-Path $Directory "cert.pem"
	$key = Join-Path $Directory "key.pem"
	$lan = Get-LanAddresses
	if (-not $Force -and (Test-Path $cert) -and (Test-Path $key)) {
		try { $opensslPath = Find-OpenSsl } catch { $opensslPath = $null }
		if ($opensslPath) {
			$result = Invoke-Native $opensslPath @("x509", "-in", $cert, "-noout", "-ext", "subjectAltName")
			$names = $result.Output -join " "
			$missing = @($lan | Where-Object { $names -notmatch ("IP Address:" + [regex]::Escape($_) + "(,|\s|$)") })
			if ($missing.Count -gt 0) {
				Write-Warning ("certs\cert.pem does not cover " + ($missing -join ", ") + ". Run again with -NewCert to make a new one.")
			}
		}
		return
	}
	New-Item -ItemType Directory -Force $Directory | Out-Null
	$names = @("DNS:localhost", "IP:127.0.0.1") + @($lan | ForEach-Object { "IP:$_" })
	Write-Step ("Creating a self-signed certificate for " + ($names -join ", "))
	$result = Invoke-Native (Find-OpenSsl) @(
		"req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
		"-nodes", "-days", "365", "-subj", "/CN=localhost",
		"-addext", ("subjectAltName=" + ($names -join ",")),
		"-keyout", $key, "-out", $cert
	)
	if ($result.ExitCode -ne 0) {
		throw ("openssl failed:`n" + ($result.Output -join "`n"))
	}
}

function New-WebToken {
	$bytes = New-Object byte[] 24
	$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
	try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
	[Convert]::ToBase64String($bytes).TrimEnd("=").Replace("+", "-").Replace("/", "_")
}

# A token, in this order: the given value, the environment variable, then
# secrets\<Name>. When none is set, a random one is made and saved there, so it
# stays the same across restarts. $Renew replaces the saved one.
function Get-SavedToken([string]$Token, [string]$EnvName, [string]$Name, [string]$Root, [bool]$Renew) {
	$fromEnv = [Environment]::GetEnvironmentVariable($EnvName)
	if ($Token) { $value = $Token }
	elseif ($fromEnv -and -not $Renew) { $value = $fromEnv }
	else {
		if ($fromEnv) {
			Write-Warning "$EnvName is set in your environment; update it to the new token in secrets\$Name."
		}
		$file = Join-Path $Root "secrets\$Name"
		if (-not $Renew -and (Test-Path $file -PathType Leaf)) {
			$value = ([System.IO.File]::ReadAllText($file)).Trim()
		} else {
			$value = New-WebToken
			New-Item -ItemType Directory -Force (Split-Path $file) | Out-Null
			[System.IO.File]::WriteAllText($file, $value, (New-Object System.Text.UTF8Encoding($false)))
			Write-Step "Saved a new token in secrets\$Name"
		}
	}
	if ($value.Length -lt 12) { throw "The token in $EnvName / secrets\$Name must be at least 12 characters long." }
	$value
}

# The browser sign-in token: -Token, LINEJS_WEB_TOKEN, then secrets\web-token.
function Get-WebToken([string]$Token, [string]$Root, [bool]$Renew) {
	Get-SavedToken $Token "LINEJS_WEB_TOKEN" "web-token" $Root $Renew
}

# The MCP token for Codex / Claude Code: LINEJS_MCP_TOKEN, then secrets\mcp-token.
function Get-McpToken([string]$Root, [bool]$Renew) {
	Get-SavedToken "" "LINEJS_MCP_TOKEN" "mcp-token" $Root $Renew
}

# serve arguments for -Mcp and -McpChats.
function Get-McpServeArgs([string]$Mcp, [string[]]$Chats) {
	$arguments = @("--mcp", $Mcp)
	$names = @($Chats | Where-Object { $_ })
	if ($names.Count -gt 0) { $arguments += @("--mcp-chats", ($names -join ",")) }
	$arguments
}

function Show-McpInfo([int]$Port, [string]$Mcp, [string[]]$Chats) {
	$names = @($Chats | Where-Object { $_ })
	$scope = if ($names.Count -gt 0) { $names -join ", " } else { "all chats" }
	Write-Host ("MCP for Codex / Claude Code: http://127.0.0.1:{0}/mcp  (scopes: {1}; {2})" -f $Port, $Mcp, $scope) -ForegroundColor Green
	Write-Host "  The token is in secrets\mcp-token. Clients read it from LINEJS_MCP_TOKEN; to set it for your user:" -ForegroundColor DarkGray
	Write-Host '  [Environment]::SetEnvironmentVariable("LINEJS_MCP_TOKEN", (Get-Content secrets\mcp-token), "User")' -ForegroundColor DarkGray
	Write-Host "  Then restart Codex / Claude Code. Setup: README, section MCP." -ForegroundColor DarkGray
	Write-Host ""
}

function Show-SignInUrls([string]$Scheme, [int]$Port, [bool]$Lan, [string]$Token) {
	$hosts = @("localhost")
	if ($Lan) { $hosts += Get-LanAddresses }
	Write-Host ""
	Write-Host "Open one of these, then enter the profile passphrase:" -ForegroundColor Green
	foreach ($name in $hosts) {
		Write-Host ("  {0}://{1}:{2}/#token={3}" -f $Scheme, $name, $Port, $Token)
	}
	if ($Scheme -eq "https") {
		Write-Host "The certificate is self-signed: the browser warns once; choose Advanced -> Proceed." -ForegroundColor DarkGray
	}
	Write-Host ""
}
