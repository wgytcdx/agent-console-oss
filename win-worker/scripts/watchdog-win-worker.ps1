#Requires -Version 5.1
<#
.SYNOPSIS
  Crash-recovery & liveness watchdog for agent-console Win Worker.
  - Single-instance guarded via Windows Named Mutex (prevents duplicate port conflicts).
  - Isolates worker process group (no -NoNewWindow) so child taskkill never kills the watchdog.
  - Uses per-launch rotated log files so inherited grandchild handles never lock out restarts.
  - Actively probes /worker/health every 15s and reaps hung workers via taskkill /T /F.
  - Supports -EnsureRunning single-shot guardian mode (invoked every 1m by Task Scheduler)
    to revive the watchdog itself if externally terminated.
#>
param(
  [string]$WorkerDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path,
  [string]$NodeExe = "node.exe",
  [string]$TaskName = "AgentConsoleWinWorker",
  [switch]$EnsureRunning,
  [int]$HealthIntervalSec = 15,
  [int]$HealthGraceSec = 10,
  [int]$HealthFailureThreshold = 3
)

$ErrorActionPreference = "Continue"
$logsDir = Join-Path $WorkerDir "logs"
New-Item -ItemType Directory -Force -Path $logsDir | Out-Null
$watchdogLog = Join-Path $logsDir "watchdog.log"
$watchdogPidFile = Join-Path $logsDir "watchdog.pid"
$workerPidFile = Join-Path $logsDir "worker.pid"
$entry = Join-Path $WorkerDir "src\index.mjs"
$configPath = Join-Path $WorkerDir "config.json"

function Write-WatchdogLog([string]$msg) {
  try {
    if ((Test-Path $watchdogLog) -and ((Get-Item $watchdogLog).Length -ge 10MB)) {
      Move-Item -Path $watchdogLog -Destination "$watchdogLog.1" -Force -ErrorAction SilentlyContinue
    }
  } catch {}
  $ts = (Get-Date).ToString("o")
  Add-Content -Path $watchdogLog -Value "$ts [watchdog] $msg" -ErrorAction SilentlyContinue
}

function Get-WorkerConfig {
  if (-not (Test-Path $configPath)) { return $null }
  try { return (Get-Content -Path $configPath -Raw -Encoding UTF8 | ConvertFrom-Json) } catch { return $null }
}

function Test-WorkerHealth($cfg) {
  if (-not $cfg) { return $false }
  $ip = if ($cfg.tailscaleIp) { $cfg.tailscaleIp } else { return $false }
  $port = if ($cfg.port) { [int]$cfg.port } else { 42862 }
  $url = "http://${ip}:${port}/worker/health"
  $headers = @{}
  if ($cfg.token) { $headers["Authorization"] = "Bearer $($cfg.token)" }
  try {
    $resp = Invoke-WebRequest -Uri $url -Headers $headers -Method Get -TimeoutSec 4 -UseBasicParsing -ErrorAction Stop
    return ($resp.StatusCode -eq 200)
  } catch {
    return $false
  }
}

function Stop-WorkerTree([int]$targetPid) {
  if ($targetPid -le 0) { return }
  try {
    $sysTaskkill = Join-Path $env:SystemRoot "System32\taskkill.exe"
    if ($env:SystemRoot -and (Test-Path $sysTaskkill)) {
      & $sysTaskkill /PID $targetPid /T /F 2>$null | Out-Null
    } else {
      & taskkill.exe /PID $targetPid /T /F 2>$null | Out-Null
    }
  } catch {}
}

function Prune-OldLogs {
  foreach ($pattern in @("worker-stdout-*.log", "worker-stderr-*.log")) {
    try {
      Get-ChildItem -Path $logsDir -Filter $pattern -File -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending |
        Select-Object -Skip 10 |
        Remove-Item -Force -ErrorAction SilentlyContinue
    } catch {}
  }
}

# Single-shot Guardian mode: verify worker HTTP health & watchdog liveness, revive Scheduled Task if down
if ($EnsureRunning) {
  $cfg = Get-WorkerConfig
  $healthy = Test-WorkerHealth $cfg
  if ($healthy) {
    exit 0
  }
  Write-WatchdogLog "[guardian] health probe failed; checking Scheduled Task '$TaskName'"
  try {
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($task -and $task.State -eq "Running") {
      # Task claims Running but worker health failed -> check if watchdog PID is actually alive
      $wdAlive = $false
      if (Test-Path $watchdogPidFile) {
        $wdPid = 0
        if ([int]::TryParse((Get-Content $watchdogPidFile -Raw -ErrorAction SilentlyContinue).Trim(), [ref]$wdPid)) {
          $wdAlive = [bool](Get-Process -Id $wdPid -ErrorAction SilentlyContinue)
        }
      }
      if (-not $wdAlive) {
        Write-WatchdogLog "[guardian] stale Running state without live watchdog; restarting '$TaskName'"
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 1
        Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop
      }
    } elseif ($task) {
      Write-WatchdogLog "[guardian] task '$TaskName' state=$($task.State); starting now"
      Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop
    } else {
      Write-WatchdogLog "[guardian] scheduled task '$TaskName' not found; spawning watchdog directly"
      Start-Process -FilePath "powershell.exe" -WindowStyle Hidden `
        -ArgumentList "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$PSCommandPath`" -WorkerDir `"$WorkerDir`" -NodeExe `"$NodeExe`" -TaskName `"$TaskName`""
    }
  } catch {
    Write-WatchdogLog "[guardian] revive error: $_"
  }
  exit 0
}

# Named Mutex prevents duplicate watchdog instances from colliding on port 42862
$mutexName = "Local\AgentConsoleWinWorkerWatchdog_$($TaskName -replace '[^A-Za-z0-9_]', '_')"
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, $mutexName, [ref]$createdNew)
if (-not $createdNew) {
  Write-WatchdogLog "another watchdog instance already holds mutex '$mutexName'; exiting cleanly"
  exit 0
}

$env:WIN_WORKER_HOME = $WorkerDir
$env:GCM_INTERACTIVE = "never"
$env:GCM_CREDENTIAL_STORE = "wincredman"
$env:GIT_TERMINAL_PROMPT = "0"

Set-Content -Path $watchdogPidFile -Value $PID -Encoding ASCII -ErrorAction SilentlyContinue
Write-WatchdogLog "watchdog started pid=$PID workerDir=$WorkerDir nodeExe=$NodeExe"

$backoffSec = 2
$maxBackoffSec = 15

try {
  while ($true) {
    Prune-OldLogs
    $stamp = (Get-Date).ToString("yyyyMMdd-HHmmss")
    $stdoutLog = Join-Path $logsDir "worker-stdout-$stamp.log"
    $stderrLog = Join-Path $logsDir "worker-stderr-$stamp.log"
    $cfg = Get-WorkerConfig
    Write-WatchdogLog "launching $NodeExe $entry (stdout=$(Split-Path -Leaf $stdoutLog))"
    $started = Get-Date
    $exitCode = -1
    $proc = $null
    try {
      # Use -WindowStyle Hidden (NOT -NoNewWindow) so child gets its own console/process group
      # and taskkill /T on task subprocesses cannot kill this watchdog!
      $proc = Start-Process -FilePath $NodeExe -ArgumentList "`"$entry`"" -WorkingDirectory $WorkerDir `
        -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput $stdoutLog -RedirectStandardError $stderrLog
      Set-Content -Path $workerPidFile -Value $proc.Id -Encoding ASCII -ErrorAction SilentlyContinue
      Write-WatchdogLog "worker spawned pid=$($proc.Id)"

      $failCount = 0
      $lastProbe = Get-Date
      while (-not $proc.HasExited) {
        Start-Sleep -Seconds 1
        $proc.Refresh()
        if ($proc.HasExited) { break }
        $uptimeSec = ((Get-Date) - $started).TotalSeconds
        $sinceProbe = ((Get-Date) - $lastProbe).TotalSeconds
        if ($uptimeSec -ge $HealthGraceSec -and $sinceProbe -ge $HealthIntervalSec) {
          $lastProbe = Get-Date
          if (Test-WorkerHealth $cfg) {
            $failCount = 0
          } else {
            $failCount++
            Write-WatchdogLog "health probe failed ($failCount/$HealthFailureThreshold) for pid=$($proc.Id)"
            if ($failCount -ge $HealthFailureThreshold) {
              Write-WatchdogLog "worker pid=$($proc.Id) unresponsive; reaping process tree for self-healing restart"
              Stop-WorkerTree $proc.Id
              break
            }
          }
        }
      }
      $proc.WaitForExit(3000) | Out-Null
      $exitCode = if ($proc.HasExited) { $proc.ExitCode } else { -2 }
    } catch {
      $exitCode = -1
      Write-WatchdogLog "launch error: $_"
    }

    $ranSec = ((Get-Date) - $started).TotalSeconds
    if ($ranSec -ge 60) {
      $backoffSec = 2
    } else {
      $backoffSec = [Math]::Min($maxBackoffSec, $backoffSec * 2)
    }
    Write-WatchdogLog "worker exited code=$exitCode after $([Math]::Round($ranSec,1))s; restarting in ${backoffSec}s"
    Start-Sleep -Seconds $backoffSec
  }
} finally {
  if ($mutex) {
    try { $mutex.ReleaseMutex() } catch {}
    $mutex.Dispose()
  }
}
