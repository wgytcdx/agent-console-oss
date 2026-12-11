#Requires -Version 5.1
<#
.SYNOPSIS
  Install agent-console Win Worker as an auto-start, auto-restarting resident background task
  running under the current Windows user account with LogonType=Password (stored in LSA Secrets,
  NOT LocalSystem and NOT S4U) so LSA unlocks the user's DPAPI master key and Windows Credential
  Manager (wincredman) remains readable for headless non-GUI git push at boot.
.DESCRIPTION
  1. Registers a Scheduled Task ("AgentConsoleWinWorker") triggered at startup/logon with
     LogonType=Password (-User / -Password via Register-ScheduledTask) and restart-on-failure.
  2. Launches watchdog-win-worker.ps1 for instant crash self-recovery.
  3. Adds a Windows Defender Firewall inbound rule allowing TCP 42862 ONLY from Tailscale CGNAT (100.64.0.0/10).
.NOTES
  Why LogonType=Password (and NOT S4U):
  Windows S4U (Service-for-User) does not store the user's password; in a headless boot session
  (before interactive desktop logon), LSA cannot decrypt the user's DPAPI master key, causing
  CredRead / Git Credential Manager (wincredman) to fail. Registering with -User and -Password
  stores the logon secret in Windows LSA Secrets (never in config.json or scripts) so DPAPI is
  unlocked automatically when the task starts at boot. Re-run this script if you change your
  Windows login password.
#>
param(
  [string]$WorkerDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path,
  [string]$NodeExe = "node.exe",
  [int]$Port = 42862,
  [string]$TaskName = "AgentConsoleWinWorker",
  [System.Management.Automation.PSCredential]$Credential = $null
)

$ErrorActionPreference = "Stop"

if ($TaskName -notmatch "^[A-Za-z0-9_-]{1,64}$") {
  throw "Invalid TaskName '$TaskName'. Only [A-Za-z0-9_-]{1,64} is allowed."
}
foreach ($pathVal in @($WorkerDir, $NodeExe)) {
  if ($pathVal -match '["\r\n\0]') {
    throw "Unsafe control or quote character in path parameter: $pathVal"
  }
}

$configPath = Join-Path $WorkerDir "config.json"
if (-not (Test-Path $configPath)) {
  throw "Missing $configPath. Copy config.example.json to config.json and fill hubUrl/token/CLI paths first."
}

$watchdogScript = Join-Path $WorkerDir "scripts\watchdog-win-worker.ps1"
if (-not (Test-Path $watchdogScript)) {
  throw "Missing watchdog script: $watchdogScript"
}

$currentUser = "$env:USERDOMAIN\$env:USERNAME"
if ($env:USERNAME -eq "SYSTEM" -or $env:USERDOMAIN -eq "NT AUTHORITY") {
  throw "Do NOT run as LocalSystem ($currentUser). Run under the Windows user account that owns the wincredman Git credentials."
}

if (-not $Credential) {
  Write-Host "Enter Windows login password for '$currentUser' (stored securely in Windows LSA Secrets for LogonType=Password so DPAPI/wincredman works headlessly at boot; never saved to disk):"
  $Credential = Get-Credential -UserName $currentUser -Message "Windows logon credential for Scheduled Task '$TaskName' (LogonType=Password, required for headless DPAPI/wincredman access)"
}
if (-not $Credential -or -not $Credential.UserName) {
  throw "Credential is required to register '$TaskName' with LogonType=Password."
}
$targetUser = $Credential.UserName
if ($targetUser -match "^(NT AUTHORITY\\SYSTEM|SYSTEM|LOCAL SERVICE|NETWORK SERVICE)$") {
  throw "Refusing to register '$TaskName' under service account '$targetUser'. Use a regular Windows user account so wincredman is accessible."
}

Write-Host "[1/3] Registering Scheduled Task '$TaskName' under user '$targetUser' with LogonType=Password (LSA-managed for DPAPI/wincredman)..."

try {
  $icaclsExe = Join-Path $env:SystemRoot "System32\icacls.exe"
  if (Test-Path $icaclsExe) {
    & $icaclsExe $configPath /inheritance:r /grant:r "${targetUser}:(R,W)" "NT AUTHORITY\SYSTEM:(F)" "BUILTIN\Administrators:(F)" | Out-Null
  }
} catch {
  Write-Warning "Could not tighten ACL on $configPath: $_"
}

$psExe = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
if (-not (Test-Path $psExe)) { $psExe = "powershell.exe" }
$action = New-ScheduledTaskAction -Execute $psExe -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$watchdogScript`" -WorkerDir `"$WorkerDir`" -NodeExe `"$NodeExe`" -TaskName `"$TaskName`""
$triggerStartup = New-ScheduledTaskTrigger -AtStartup
$triggerLogon = New-ScheduledTaskTrigger -AtLogOn -User $targetUser
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -RestartCount 999 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -MultipleInstances IgnoreNew

$guardianTaskName = "${TaskName}Guardian"
$guardianAction = New-ScheduledTaskAction -Execute $psExe -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$watchdogScript`" -WorkerDir `"$WorkerDir`" -NodeExe `"$NodeExe`" -TaskName `"$TaskName`" -EnsureRunning"
$guardianTrigger = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(1)) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration ([TimeSpan]::MaxValue)
$guardianSettings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 2) `
  -MultipleInstances IgnoreNew

# Passing -User and -Password to Register-ScheduledTask sets Principal.LogonType = Password
# (TASK_LOGON_PASSWORD) and stores the secret in Windows LSA Secrets so DPAPI & wincredman work
# at boot without an interactive GUI session.
$bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($Credential.Password)
try {
  $plainPassword = [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  if ([string]::IsNullOrEmpty($plainPassword)) {
    throw "Empty password is not supported for LogonType=Password Scheduled Tasks. Set a Windows user password first."
  }
  Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $action `
    -Trigger @($triggerStartup, $triggerLogon) `
    -Settings $settings `
    -User $targetUser `
    -Password $plainPassword `
    -RunLevel Limited `
    -Force | Out-Null
  Register-ScheduledTask `
    -TaskName $guardianTaskName `
    -Action $guardianAction `
    -Trigger $guardianTrigger `
    -Settings $guardianSettings `
    -User $targetUser `
    -Password $plainPassword `
    -RunLevel Limited `
    -Force | Out-Null
} finally {
  if ($bstr -ne [IntPtr]::Zero) {
    [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  }
  $plainPassword = $null
}

$registered = Get-ScheduledTask -TaskName $TaskName
if ($registered.Principal.LogonType -ne "Password") {
  throw "Unexpected Scheduled Task LogonType '$($registered.Principal.LogonType)'. Expected 'Password' for headless DPAPI/wincredman access."
}
$registeredGuardian = Get-ScheduledTask -TaskName $guardianTaskName
if ($registeredGuardian.Principal.LogonType -ne "Password") {
  throw "Unexpected Guardian Scheduled Task LogonType '$($registeredGuardian.Principal.LogonType)'. Expected 'Password'."
}

Write-Host "[2/3] Configuring Windows Firewall rule restricted strictly to Tailscale (100.64.0.0/10) TCP $Port..."
$ruleName = "AgentConsole-WinWorker-TailscaleOnly-$Port"
try {
  Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue
  New-NetFirewallRule `
    -DisplayName $ruleName `
    -Direction Inbound `
    -Action Allow `
    -Protocol TCP `
    -LocalPort $Port `
    -RemoteAddress "100.64.0.0/10" `
    -Profile Any | Out-Null
} catch {
  Write-Warning "Firewall rule creation requires Administrator privileges. Run elevated once to apply Tailscale-only rule."
}

Write-Host "[3/3] Starting task '$TaskName' (LogonType=$($registered.Principal.LogonType), User=$($registered.Principal.UserId))..."
Start-ScheduledTask -TaskName $TaskName
Write-Host "Done. Verify health with: $NodeExe `"$WorkerDir\src\index.mjs`" --health-only"
Write-Host "Note: Re-run install-win-service.ps1 if you change the Windows password for '$targetUser'."
