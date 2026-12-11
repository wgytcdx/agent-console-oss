#Requires -Version 5.1
<#
.SYNOPSIS
  Configure and verify Windows Credential Manager (wincredman) for non-GUI Git pushes
  in Windows Scheduled Task (LogonType=Password) sessions (preventing Keychain -25308 equivalents).
.NOTES
  Run this script once inside an interactive desktop / RDP / password-authenticated session under
  the same Windows user account registered in install-win-service.ps1 (LogonType=Password).
  Note: Public-key OpenSSH sessions do NOT unlock Windows DPAPI; headless git push is served by
  the AgentConsoleWinWorker Scheduled Task whose LogonType=Password unlocks DPAPI via LSA Secrets.
#>
param(
  [string]$GitHost = "github.com",
  [string]$RepoPath = "",
  [string]$TaskName = "AgentConsoleWinWorker"
)

$ErrorActionPreference = "Stop"

if ($GitHost -notmatch "^[A-Za-z0-9.-]+(?::\d{1,5})?$") {
  throw "Invalid GitHost '$GitHost'."
}

$who = "$env:USERDOMAIN\$env:USERNAME"
if ($env:USERNAME -eq "SYSTEM" -or $env:USERDOMAIN -eq "NT AUTHORITY") {
  throw "Do NOT run as LocalSystem ($who). Run under the dedicated Windows user account that runs AgentConsoleWinWorker."
}

# Verify Scheduled Task LogonType coherence if already installed
$existingTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existingTask) {
  $lt = "$($existingTask.Principal.LogonType)"
  if ($lt -eq "S4U") {
    throw "Scheduled Task '$TaskName' is registered with LogonType=S4U, which CANNOT unlock DPAPI/wincredman in headless boot sessions. Re-run install-win-service.ps1 to register with LogonType=Password."
  }
  Write-Host "[0/4] Verified Scheduled Task '$TaskName' principal: User=$($existingTask.Principal.UserId), LogonType=$lt"
}

Write-Host "[1/4] Configuring Git Credential Manager to use wincredman headlessly for user $who..."
git config --global credential.helper manager
git config --global credential.credentialStore wincredman
git config --global credential.interactive never
git config --global credential.guiPrompt false

Write-Host "[2/4] Setting user environment variables for non-interactive service & SSH sessions..."
[Environment]::SetEnvironmentVariable("GCM_CREDENTIAL_STORE", "wincredman", "User")
[Environment]::SetEnvironmentVariable("GCM_INTERACTIVE", "never", "User")
[Environment]::SetEnvironmentVariable("GCM_GUI_PROMPT", "false", "User")
[Environment]::SetEnvironmentVariable("GIT_TERMINAL_PROMPT", "0", "User")

Write-Host "[3/4] Testing non-GUI credential retrieval from Windows Credential Manager (no secret printed)..."
$env:GCM_CREDENTIAL_STORE = "wincredman"
$env:GCM_INTERACTIVE = "never"
$env:GIT_TERMINAL_PROMPT = "0"
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = "git"
$psi.Arguments = "-c credential.helper=manager -c credential.interactive=never credential fill"
$psi.RedirectStandardInput = $true
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.UseShellExecute = $false
$proc = [System.Diagnostics.Process]::Start($psi)
$proc.StandardInput.Write("protocol=https`nhost=$GitHost`n`n")
$proc.StandardInput.Close()
$out = $proc.StandardOutput.ReadToEnd()
$proc.WaitForExit(5000) | Out-Null

if ($out -match "(?m)^username=.+" -and $out -match "(?m)^password=.+") {
  Write-Host "OK: Non-GUI Windows Credential Manager entry found for https://$GitHost" -ForegroundColor Green
} else {
  Write-Warning "No cached credential found for https://$GitHost under $who."
  Write-Host "Store once interactively (PAT or GCM OAuth) without exposing tokens in shell history:"
  Write-Host "  git credential-manager github login"
  Write-Host "or open Windows Credential Manager (control.exe /name Microsoft.CredentialManager) and add Generic Credential 'git:https://$GitHost'."
  exit 1
}

if ($RepoPath -and (Test-Path $RepoPath)) {
  Write-Host "[4/4] Verifying non-GUI remote access on $RepoPath..."
  git -C $RepoPath -c credential.helper=manager -c credential.interactive=never ls-remote --heads origin | Select-Object -First 3
  Write-Host "OK: Non-GUI remote verification passed." -ForegroundColor Green
}
