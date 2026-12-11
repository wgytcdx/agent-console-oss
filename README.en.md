# Agent Console

[![Version](https://img.shields.io/badge/version-v0.16.0-10b981)](./android/app/build.gradle.kts)
[![CI](https://github.com/wgytcdx/agent-console-oss/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/wgytcdx/agent-console-oss/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)
[![Runtime](https://img.shields.io/badge/Hub-Node.js%2022%20%2B%20SQLite%20WAL-2563eb)](./hub)
[![PTY Daemon](https://img.shields.io/badge/PTY%20Daemon-Go%201.22%2B%20(0%20CGO)-00add8)](./hub/pty-daemon)
[![Android](https://img.shields.io/badge/Android-Jetpack%20Compose%20(minSdk%2026)-3ddc84)](./android)
[![Zero Deps](https://img.shields.io/badge/dependencies-0%20npm%20packages-64748b)](./hub/src)
[![LINUX DO](https://img.shields.io/badge/Community-LINUX%20DO-ffb000)](https://linux.do)

[简体中文](./README.md) | **English**

A zero-dependency local orchestration hub and multi-client console (Node.js Hub + Go `pty-daemon` + Web + Windows Worker + Android) for parallel coding agents, rolling quota window guards, isolated Git worktrees, and delivery verification.

[Screenshots](docs/product-showcase.md) · [Comparison](#comparison-with-similar-tools) · [Deployment Topology](#deployment-topology) · [Core Capabilities](#core-capabilities) · [Architecture](#architecture) · [Quick Start](#quick-start) · [Directory & Docs](#directory--documentation) · [License & Acknowledgements](#license--acknowledgements) · [Changelog](#changelog)

---

## Overview

Running multiple AI coding CLIs and APIs (Codex, Claude, Gemini, etc.) across machines usually introduces three practical friction points: fragmented task state across terminals, unexpected exhaustion of `5h / 7d` subscription windows (or unused trial credits expiring silently), and background runs reporting completion without verified diffs or output files on disk.

**Agent Console** centers on a single-process **Node.js 22 service (`hub`) with zero third-party npm dependencies**, backed by built-in `node:sqlite` (WAL mode), a zero-build ES Module Web UI, a resident Windows worker (`win-worker`), and a Jetpack Compose Android client. It unifies task dispatch, isolated Git worktree execution, read-only diff review, quota window gating, and build verification into a local auditable ledger.

---

## Interface Preview ([Full 11-Scene Gallery →](docs/product-showcase.md))

> The primary captures below showcase the **`v5 · Liquid Glass (Light Mode)`** Web theme (Aurora live backdrop, Canvas Rim Light highlights, Chromium SVG bezel refraction, and spring press physics). The Web console supports **instant zero-reload multi-theme switching** across **5 layout themes** — `v1 · Classic Console` (with `Codex` / `Antigravity` / `Claude Code` / `Kettu` sub-styles), `v2 · Focus` (3-pane), `v3 · Cockpit` (panoramic table + `⌘K` palette), `v4 · Paper` (reading stream), and `v5 · Liquid Glass` — each with **Light / Dark / System** appearance modes and 390px mobile responsiveness.

![Demo: v5 Liquid Glass Light workflow & live multi-theme switching](docs/images/demo.gif)

![v5 Liquid Glass Light · Workbench & Review View](docs/images/showcase/01-workbench-collab.webp)

| Isolated Git Worktree & Diff Audit | Multi-Channel Image Evaluation |
| :---: | :---: |
| ![Git Worktree Diff](docs/images/showcase/02-worktree-code-diff.webp) | ![Visual Evaluation](docs/images/showcase/03-visual-arena-qa.webp) |
| **Subscription Windows & Usage Accounting** | **Sweep & Nightly Idle Quota Harvester (5 Resident Tasks)** |
| ![Quota Board](docs/images/showcase/05-quotas-and-ledger.webp) | ![Sweep & Idle Quota Harvester](docs/images/showcase/06-sweep-and-rsi.webp) |

### Instant Multi-Theme & Light/Dark Switching

Switch seamlessly between `v1`–`v5` from the top bar and toggle Light / Dark / System modes without interrupting active task views or live WebSocket streams:

![Multi-Theme Gallery: v5 Dark · v2 Focus · v3 Cockpit · v4 Paper](docs/images/showcase/11-multi-theme-gallery.webp)

---

## Comparison with Similar Tools

If you mainly need a lightweight terminal switcher for local CLI sessions, `claude-squad` is fast and direct; if you prefer an interactive browser kanban board on a single workstation, `vibe-kanban` offers an intuitive ticket workflow. **Agent Console** focuses on **preventing subscription window exhaustion, enforcing hard delivery & review gates before merge, and coordinating tasks across desktop and mobile devices**:

| Dimension | Agent Console | vibe-kanban | claude-squad |
| :--- | :--- | :--- | :--- |
| **Quota Window Control** | **Built-in `5h / 7d` rolling window guards (`<20%` auto-queue protection), 48h expiring pack targeting, daily `429` route quarantine, and Node × Agent token accounting** | No built-in subscription window guards; hits upstream CLI rate limits directly | No built-in quota tracking or window queueing |
| **Delivery & Review Gates** | **Empty-diff rejection (`delivery_requires_diff`), optional A/B blind planning & synthesis, up to 2 rounds of read-only diff review + 3rd-party arbiter, and pre-merge worktree unit test gate** | Visual Git worktree diffs and manual merge actions; no built-in blind planning or automated review gate | Isolates branches and terminal panes; tests and code review are run manually |
| **Local Hub & Dependencies** | **Node.js 22 with 0 third-party npm packages** + built-in `node:sqlite` WAL audit ledger + zero-build native ESM Web UI | Rust backend + React frontend bundle (distributed via `npx`) | Go binary + requires local `tmux` |
| **Multi-Device & Remote Nodes** | **macOS Hub + resident Windows worker (`win-worker`) + native Jetpack Compose Android client** + dual-transport MCP (`stdio` / `HTTP`) | Single-machine local Web UI (exposes MCP for ticket creation; no cross-OS worker node or native mobile client) | Single-machine terminal TUI |

---

## Deployment Topology

All peripheral integrations are optional. **A minimal setup requires only Node.js 22 and any single MCP/API/CLI agent**, while multi-device setups can add components incrementally.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/diagrams/topology-en-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/images/diagrams/topology-en-light.svg">
  <img alt="Agent Console Deployment Topology" src="docs/images/diagrams/topology-en-light.svg" width="100%">
</picture>

| Component | Role | Description |
| :--- | :--- | :--- |
| **Execution Agents** | Implementation, review & media | Dispatches tasks across specialized models with optional blind dual-planning and `codex-review` read-only diff inspection. |
| **Lead Agent** | Task splitting & follow-up | Connects your daily coding agent over the built-in MCP server to split epics, track blockers, and surface review-ready items. |
| **Multi-Device Nodes** | Cross-OS builds & mobile review | Runs the Hub and Apple builds on macOS, offloads Windows/Gradle/Node builds to `win-worker`, and supports diff review & sign-off on Android. |
| **Quota Ledger / Gateway** | Window guards & token accounting | Uses a local SQLite quota ledger by default; optionally pairs with Magpie for live `5h / 7d` window queueing and short-lived scoped keys. |
| **Tailscale & Webhooks** | Private networking & alerts | Connects devices without exposing public ports; routes sandbox gate requests and failure alerts to Slack, Discord, Feishu, or JSON webhooks. |

---

## Core Capabilities

### 1. Task Orchestration & Delivery Gates
- **Pluggable Executor Drivers**: Supports standard MCP workers (`mcp-worker`), OpenAI-compatible direct endpoints (`directProvider`), local Codex (`dot`), Codex CLI, Antigravity CLI (Gemini / Claude), DSH, Grok CLI, Hunyuan/Bailian image APIs, and async mailbox workers.
- **Deterministic State Transitions**: Atomic parent-child task splitting (`split`), `depends_on` chains, live pause/resume/cancel (preserving uncommitted worktree changes first), and crash recovery on Hub restart.
- **Blind Dual-Plan & Artifact Verification**: Optional `2 independent plans → synthesis → isolated worktree coding → read-only diff review (up to 2 rounds) → 3rd-party arbiter`. Coding runs with zero diff (`delivery_requires_diff`), unverified repo walkthroughs (`sourceInspectionBlock`), or missing output files are blocked before entering review.

### 2. Quota Window Governance & Fault Isolation
- **Multi-Tier Quota Tracking**: Separates rolling subscription windows (`5h / 7d`), free pools, trial packs, and metered balances, with per-node and per-agent token accounting.
- **Expiring Pack Targeting**: Flags trial credits expiring within 48h / 7d for targeted task creation; probes upstream availability first and aborts rather than silently falling back to primary paid pools when rate-limited.
- **Daily Quarantine & Self-Inspection**: Quarantines `429` or repeatedly failing routes for the remainder of the day with automatic fallback and midnight reset; includes hourly sweeps and 7-category failure diagnostics (RSI).

### 3. Multi-Channel Visual Evaluation & Archiving
- **Safe Media Ingestion**: Validates magic-byte headers, prevents DNS rebinding (verified IP pinning + TLS SNI), and checks PNG `CRC32/IDAT` integrity across parallel generation channels.
- **Defect-Veto Scoring**: Scores composition, lighting, and facial consistency from `0–100`, assigning `0` whenever anatomical or structural artifacts are detected.
- **Lightbox & Deduplicated Archiving**: Full-viewport zoomable lightbox on Web and Android with score filtering, standardized naming, and content-level `MD5` deduplication.

### 4. Security Boundaries & Automated Release
- **Sandbox & Token Separation**: Isolates coding tasks in `agent-task/<id>` Git worktrees with macOS `Seatbelt` sandboxing (offline by default, per-task network unlock via `ASK_QUESTION.json`) and Windows writable-root bounds; separates read-only and execution tokens with automatic secret redaction in logs.
- **Pre-Merge Test Gates & Drain Reload**: Runs worktree unit/UI smoke gates prior to merge, builds project artifacts per repo type, and supports zero-downtime `drain_restart` reloads.

---

## Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/diagrams/architecture-en-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/images/diagrams/architecture-en-light.svg">
  <img alt="Agent Console Architecture" src="docs/images/diagrams/architecture-en-light.svg" width="100%">
</picture>

**Primary Task Lifecycle**: `Unassigned` → `Assigned` → `Running` (`Paused` / `Gate Question` / `Cancelled`) → `Review` (optional read-only diff audit or visual scoring) → `Approved` (optional test gate + merge + build) or `Rejected`.

---

## Quick Start

### 1. Requirements & Optional Modules

| Category | Item | Required | Notes |
| :--- | :--- | :--- | :--- |
| **Required** | **Node.js `>= 22.13.0`** | Yes | Uses built-in `node:sqlite` and native `fetch` — zero npm packages to install |
| **Required** | **`hub/config.json` (`0600`)** | Yes | Generated via `npm --prefix hub run setup` |
| **Required** | **Git CLI** | For coding tasks | Creates isolated `agent-task/<id>` Git worktrees and runs merge gates |
| **Required** | **Any 1 Agent Source** | Pick 1 of 4 | ① Built-in MCP server (no API key needed); ② `directProvider` (`OPENAI_API_KEY` compatible); ③ Custom CLI/Webhook plugin; ④ Local CLI / Magpie |
| **Optional** | **Webhooks / Feishu** | No | Silent when unconfigured; supports Slack, Discord, Feishu, WeCom, DingTalk, or JSON webhooks |
| **Optional** | **Magpie Gateway (`:3425`)** | No | Uses local SQLite quota ledger and MCP/Direct API when absent |
| **Optional** | **Tailscale / `win-worker` / Android** | No | Binds to `127.0.0.1:42861` by default; enable cross-device mesh on demand |

### 2. One-Command Reproducible Task (No Magpie / Feishu / Android / API Key)

With only **Node.js `>= 22.13` and Git** installed, you can run a self-contained end-to-end task (`blind A/B plan → empty-diff rejection → isolated Git Worktree fix → read-only diff review → worktree test gate & merge to main`) in ~3 seconds inside a temporary directory without configuring any gateway, webhook, or API key:

```bash
git clone https://github.com/wgytcdx/agent-console-oss.git && cd agent-console-oss

# Run the 5-step verified delivery loop in an isolated temp workspace (~3s)
npm --prefix hub run demo

# Keep the temporary Hub open to inspect the lineage tree, DAG, and Git Diff in your browser:
npm --prefix hub run demo -- --keep-open
```

### 3. Persistent Local Setup (3 Steps)

```bash
# 1. Initialize 0600 private config (re-run `npm --prefix hub run doctor` anytime)
npm --prefix hub run setup

# 2. Start the Hub (listens on http://127.0.0.1:42861; pair once with the token in hub/config.json)
npm --prefix hub start

# 3. Optionally attach the built-in MCP server (stdio + POST /mcp) to your coding agent
claude mcp add agent-console -- "$PWD/hub/scripts/node22" "$PWD/hub/scripts/mcp-server.mjs"
```

### 4. Agent Self-Onboarding Prompt

```markdown
Please initialize and connect to my local Agent Console repository (`<local-clone-path>`):
1. Read `llms.txt` and `docs/agent-onboarding.md`;
2. Run `./hub/scripts/node22 ./hub/scripts/setup.mjs --init` to check prerequisites and initialize the `0600` config;
3. If `http://127.0.0.1:42861/health` is unreachable, start `npm --prefix hub start` in the background;
4. Connect to `./hub/scripts/node22 ./hub/scripts/mcp-server.mjs` (or `POST http://127.0.0.1:42861/mcp`), call `console_onboarding_status`, and optionally register yourself via `plugin_manage` (do not print plaintext tokens or API keys).
```

### 5. Test & Build

```bash
# Run Hub unit, E2E, and release-consistency tests (isolated temp SQLite database)
npm --prefix hub test && npm --prefix hub run smoke -- --skip-ui

# Run Go pty-daemon static analysis and race-enabled unit tests
(cd hub/pty-daemon && go vet ./... && go test -race -count=1 ./...)

# Run Windows worker unit tests
npm --prefix win-worker test

# Run Android unit tests and assemble Debug APK
cd android && ./gradlew :app:testDebugUnitTest :app:assembleDebug --no-daemon
```

---

## Directory & Documentation

```text
agent-console/
├── hub/                        # Node.js 22 core hub & native ESM Web console
│   ├── pty-daemon/             # Pure-stdlib restart-proof Go PTY daemon (zero CGO)
│   ├── src/                    # Routing, collaboration state machine, quota sync, visual QA, Web UI
│   ├── scripts/                # Node 22 launcher, MCP entry, setup/doctor, OSS sync & history audit
│   └── test/                   # Unit, smoke-gate, release-consistency, and HTTP/WS E2E tests
├── android/                    # Jetpack Compose Android client (minSdk 26)
├── win-worker/                 # Zero-dependency Windows execution & build worker
├── docs/                       # Architecture, onboarding, pluggable modules, and ops guides
├── TASK_LIFECYCLE.md           # End-to-end task lifecycle & state contract (Chinese)
├── README.md                   # Simplified Chinese README (default)
└── README.en.md                # English README
```

| Document | Description |
| :--- | :--- |
| [Simplified Chinese README (`README.md`)](README.md) | Default Chinese documentation |
| [Interface & Workflow Gallery (`docs/product-showcase.md`)](docs/product-showcase.md) | 11 live `v5` light-mode interface captures, multi-theme comparison, and workflow notes |
| [Onboarding & Prompt Library (`docs/agent-onboarding.md`)](docs/agent-onboarding.md) | Environment boundaries, MCP setup snippets, and agent onboarding prompts |
| [Pluggable Architecture (`docs/pluggable-architecture.md`)](docs/pluggable-architecture.md) | Reference for custom agent drivers, webhooks, quota accounts, and external assets |
| [Machine Index (`llms.txt`)](llms.txt) | Concise repository index and 19-tool MCP schema summary for LLMs |
| [Task Lifecycle Contract (`TASK_LIFECYCLE.md`)](TASK_LIFECYCLE.md) | State transitions, default models, gate branches, and build matrix |
| [Architecture & API (`docs/architecture.md`)](docs/architecture.md) | REST / WebSocket protocol and metering reconciliation |
| [Deployment & Tailscale (`docs/deployment.md`)](docs/deployment.md) | Private mesh setup, dual-tier token rotation, and service ops |
| [Open-Source Release Audit (`docs/open-source-release.md`)](docs/open-source-release.md) | Public Git history audit, secret isolation, and third-party notices |

---

## License & Acknowledgements

- **License**: Released under the [MIT License](./LICENSE), covering the complete source code for `hub`, `hub/pty-daemon`, the Web console, `win-worker`, and `android`.
- **Acknowledgements**: This project recognizes and supports the open-source sharing spirit of the [LINUX DO](https://linux.do) community. Thanks to community members for technical discussions and feedback.

---

## Changelog

> Only the 5 most recent releases are listed below; see `git log` for full history.

- **v0.16.0** *(2026-12-11)*
  - Added the 5th on-demand Web theme **`v5 · Liquid Glass`** inspired by `0kzh/glisse` (Aurora live backdrop, Canvas Rim Light edge highlights, Chromium SVG bezel refraction, spring press physics, dark/light & 390px mobile responsiveness, verified across two headless Chrome visual regression passes) while keeping `v1–v4` untouched.
  - Added the decoupled **Idle Quota Harvester** engine & resident 5-task Console panel (rolling dual-blind repo audit with 4-section Draft PRs & work orders, owner habit/issue/feedback profile distillation, multi-round Bull-vs-Bear debate research, real-session UX self-evolution PRs, and daily one-page morning digest) mirrored into the Hub ledger with on-demand & random launch.
  - Hardened the personal OS assistant & runtime reliability: standalone `/jarvis` web app, real Chrome CDP browser driver, 7-target watchdog with authenticated `/health` & SQLite liveness probes, 3-tier alert governance, configurable quota alert toggles, approval checkpoint guards, and security/stability hardening across Jarvis, sandbox/worktree, and Win-Worker.
- **v0.15.0** *(2026-12-08)*
  - Added standalone restart-proof native `arm64` Go `pty-daemon` (zero-dependency Go stdlib, zero CGO, `0700`/`0600` Unix Socket fixed-header binary frames, `4 MB` UTF-8/ANSI-aligned ring scrollback, and real controlling PTY via `setsid`+`TIOCSCTTY`) so Hub `DrainReloader` restarts keep all interactive PTY sessions alive with `<1s` lossless re-adoption.
  - Shipped single-source-of-truth `Hub API v2` (`hub/contract/v2/v2.schema.json`, `X-Hub-Contract-Version: 2.0`, 12 golden fixtures) and physically isolated dual WebSocket channels (control `/v2/events?since=&epoch=` with 3000-event replay/`resync_required` vs data `/v2/pty/:id` binary micro-batching and 2 MB two-tier backpressure) while preserving 100% v1 compatibility.
  - Added compact `<20 KB` `GET /v2/state`, non-blocking `GET /tasks/:id/bundle`, unbounded per-file worktree diff APIs (`diff/files` & `diff/file`), zero-cache-invalidation SQLite `quota_samples` 7d burn-rate slopes, two-step idempotent `land`/`push` state machine, and CLI-aware anti-nesting Seatbelt sandbox toggling.
- **v0.14.1** *(2026-12-08)*
  - Eliminated Hub idle CPU/RSS burn: switched `usage.jsonl` to byte-offset incremental tailing with 3 compact in-memory indexes (590s out-of-order safe, 168-hour sliding 7d stability, full `callerKeyId` audit), dropped `usage.jsonl` fs-watching and volatile timestamp fingerprint jitter, added `agy` CLI backoff, added 5 SQLite indexes, and removed view-batch N+1 queries.
  - Stopped cache-invalidation and blocking I/O storms: throttled unchanged Win heartbeats (45s DB persist + `PRAGMA data_version` safe cache stamp + status-change-only WS broadcast), stopped 5s `sweep` full `dashboard()` rebuilds, moved `/health` probes to a non-blocking background cache, made `/manifest` nested-repo inspection async with bounded state-scoped caching, added safe terminal workspace GC (`hub/scripts/workspace-gc.mjs`), and fixed `watchdog` test subprocess leaks.
  - Decoupled legacy `macos/` from the release lockstep (9 → 8 points), self-iteration builds, and OSS sync (`.ossignore`) while preserving generic `macos_app_script` support for standalone macOS projects.
- **v0.14.0** *(2026-12-08)*
  - Added `macos/`, a pure-native Swift 6 (AppKit + SwiftUI) macOS desktop cockpit (`AgentConsole.app`) with zero external Swift dependencies: high-density Desk & Sheets workbench (idle-suspending vibrancy, 32pt bloodline sidebar, single-row capsule inspector, double-`⌘Q` quit guard, Keychain zero-input local pairing), customizable 340pt 4-column Bento menu bar panel, and non-activating lightweight notch Dynamic Island.
  - Added the 4th `Kettu` high-density theme preset (`0.5px` Retina hairlines, neutral graphite/snow surfaces, and dedicated action-orange accents) to the Web dashboard, and integrated `macos/Resources/Info.plist` + `/Applications/AgentConsole.app` auto-build/replace into the 9-point version lockstep and self-iteration release pipeline.
- **v0.13.7** *(2026-12-07)*
  - Added image and document attachments (Word / Excel / PPT / Markdown / PDF / CSV / TXT / ZIP, ≤25MB per file, ≤50MB per task) when creating tasks: Web supports direct clipboard paste, drag-and-drop, `+` local picker, and undoable removal; Android adds a restrained `+` menu (Photo Picker / Camera / SAF Documents), silent paste, and a 52dp horizontal strip.
  - Task input attachments are stored under `inputs/`, injected into `TASK.md`, synced to Windows workers, and kept strictly separate from output deliverables without locking out coding agents.
