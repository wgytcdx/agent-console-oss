# Agent Console Win Execution Node (`win-worker`)

Windows resident worker node for `agent-console`. The hostname, Tailscale address and version come from the local instance configuration.

## Security & Architecture Boundaries
- **Tailscale-only listener**: strictly validates bind IP in `100.64.0.0/10` (`validateBindHost`). Refuses `0.0.0.0`, `::`, or public/LAN addresses.
- **Hub-consistent Bearer auth**: verifies `Authorization: Bearer <token>` using `crypto.timingSafeEqual` against the same token in Hub's `config.json`.
- **Push-only execution**: accepts tasks strictly from Hub (`POST /worker/tasks/run`), enforces single-task exclusivity (`409 duplicate_task_run`), never steals tasks from Mac.
- **Windows Node 22+ batch & process-tree safety**: all subprocesses go through `src/proc.mjs` (`execFileWinSafe` / `spawnWinSafe`), wrapping `.cmd`/`.bat` (`agy.cmd`, `npm.cmd`, `gradlew.bat`) via `cmd.exe /d /s /c` with `windowsVerbatimArguments: true` and strict argument escaping (preventing Node 22 `EINVAL`), while invoking `.exe` directly; cancellation/timeout on Windows reaps the entire descendant process tree via `taskkill.exe /PID <pid> /T /F`.
- **Isolated per-task workspace**: `<workerRoot>\workspaces\<taskId>\` with `TASK.md`, `repository/` (isolated Git worktree or clone on `agent-task/<taskId>`), `outputs/`, `inputs/`, `REPLY.md`, `PROGRESS.md`.
- **Executors**:
  - **Antigravity (`agy`)**: checks the configured Ultra account login state before running **Gemini** (including `gemini-4`) and **Claude(Anti)**.
  - **Codex**: strictly requires an explicit absolute path to the bundled app CLI (`codexBinary`), refusing bare `PATH` lookup; routes Plus + `gpt-6.2-sol` via local Magpie `127.0.0.1:3425`.
  - **DSH**: runs as an isolated Windows instance (a per-instance `dshInstanceId`, dedicated `DSH_HOME`) via local Magpie `127.0.0.1:3425`, completely separated from Mac primary DSH sessions.

## Non-GUI Windows Credential Manager Git Push (Special Playbook)
Running `git push` inside a Windows background Service or Scheduled Task can fail or hang (the Windows equivalent of macOS Keychain `-25308`) if:
1. The service runs as `NT AUTHORITY\SYSTEM` (`LocalSystem`), which cannot read the logged-in user's Windows Credential Manager vault;
2. The Scheduled Task uses `-LogonType S4U` (which does not store the user password, so Windows LSA cannot decrypt the user's DPAPI master key in headless boot sessions and `CredRead` / `wincredman` fails); or
3. Git Credential Manager tries to open an interactive GUI prompt in Session 0.

`win-worker` keeps service identity and credential storage strictly coherent:
- `scripts/install-win-service.ps1` registers the Scheduled Task under the target Windows user account with **`LogonType=Password`** (`Register-ScheduledTask -User ... -Password ...`, stored securely in Windows **LSA Secrets**, never in `config.json` or scripts). At boot (`-AtStartup`), LSA authenticates the user and unlocks their DPAPI master key so `wincredman` (and user-scoped CLI tokens) remain readable headlessly without an interactive GUI login. Re-run `install-win-service.ps1` whenever the Windows login password changes.
- `src/git-credentials.mjs` enforces `GCM_CREDENTIAL_STORE=wincredman`, `GCM_INTERACTIVE=never`, `GCM_GUI_PROMPT=false`, `GIT_TERMINAL_PROMPT=0`, and `-c credential.helper=manager -c credential.interactive=never -c core.askPass=`, and actively rejects `LocalSystem` and `S4U` misconfigurations.
- Run `powershell -File scripts/setup-win-git-credentials.ps1 -RepoPath <repo>` once in an interactive/RDP/password-authenticated session under that user to seed and verify `wincredman` (`git credential fill` + `git ls-remote origin`), then verify headless execution via the `AgentConsoleWinWorker` Scheduled Task.

## Build & Auto-Release Support (`autoReleaseOnApprove` / `/land` / `/release`)
- **Supported on Win**: Android Gradle (`JDK 21` + `Android SDK`), Node.js (`dist.zip`), Windows desktop (`.csproj`/`.sln`, Electron/Tauri, InnoSetup `.iss`).
- **Blocked on Win**: macOS `.app` projects (`Tools/build.sh` + `Package.swift`, `.xcodeproj`) — rejected both at dispatch and release stages (`node_project_incompatible` / `win_macos_project_unsupported`).
