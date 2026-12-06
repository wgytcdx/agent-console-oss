# Agent Console

[![Version](https://img.shields.io/badge/version-v0.13.5-10b981)](./android/app/build.gradle.kts)
[![License](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)
[![Runtime](https://img.shields.io/badge/Hub-Node.js%2022%20%2B%20SQLite%20WAL-2563eb)](./hub)
[![Android](https://img.shields.io/badge/Android-Jetpack%20Compose%20(minSdk%2026)-3ddc84)](./android)
[![Zero Deps](https://img.shields.io/badge/dependencies-0%20npm%20packages-64748b)](./hub/src)
[![Tests](https://img.shields.io/badge/tests-Node%2022%20CI-10b981)](./.github/workflows/ci.yml)
[![LINUX DO](https://img.shields.io/badge/Community-LINUX%20DO-ffb000)](https://linux.do)

[简体中文](./README.md) | **English**

A zero-dependency local orchestration hub and multi-client console (Web + Windows Worker + Android) for parallel coding agents, rolling quota window guards, isolated Git worktrees, and delivery verification.

[Screenshots](docs/product-showcase.md) · [Deployment Topology](#deployment-topology) · [Core Capabilities](#core-capabilities) · [Architecture](#architecture) · [Quick Start](#quick-start) · [Directory & Docs](#directory--documentation) · [License & Acknowledgements](#license--acknowledgements) · [Changelog](#changelog)

---

## Overview

Running multiple AI coding CLIs and APIs (Codex, Claude, Gemini, etc.) across machines usually introduces three practical friction points: fragmented task state across terminals, unexpected exhaustion of `5h / 7d` subscription windows (or unused trial credits expiring silently), and background runs reporting completion without verified diffs or output files on disk.

**Agent Console** centers on a single-process **Node.js 22 service (`hub`) with zero third-party npm dependencies**, backed by built-in `node:sqlite` (WAL mode), a zero-build ES Module Web UI, a resident Windows worker (`win-worker`), and a Jetpack Compose Android client. It unifies task dispatch, isolated Git worktree execution, read-only diff review, quota window gating, and build verification into a local auditable ledger.

---

## Interface Preview ([Full 10-Scene Gallery →](docs/product-showcase.md))

![Workbench & Review View](docs/images/showcase/01-workbench-collab.webp)

| Isolated Git Worktree & Diff Audit | Multi-Channel Image Evaluation |
| :---: | :---: |
| ![Git Worktree Diff](docs/images/showcase/02-worktree-code-diff.webp) | ![Visual Evaluation](docs/images/showcase/03-visual-arena-qa.webp) |
| **Subscription Windows & Usage Accounting** | **Onboarding & Custom Agent Registry** |
| ![Quota Board](docs/images/showcase/05-quotas-and-ledger.webp) | ![Onboarding & Plugins](docs/images/showcase/08-onboarding-plugins.webp) |

---

## Deployment Topology

All peripheral integrations are optional. **A minimal setup requires only Node.js 22 and any single MCP/API/CLI agent**, while multi-device setups can add components incrementally.

```mermaid
flowchart TB
    PA["Lead Agent<br/>(Task decomposition · Progress tracking)"] <-->|"MCP (stdio / HTTP)"| HUB["Agent Console Hub<br/>(State machine · Git Worktree · SQLite Ledger)"]
    WH["Notifications (Optional)<br/>(Feishu / Slack / Discord / Webhook)"] <-->|"Gate & failure alerts"| HUB
    GW["Quota Gateway (Optional)<br/>(5h/7d window guards · Short-lived keys)"] <-->|"Probes & metering"| HUB
    HUB <-->|"Parallel dispatch · Blind plans · Read-only review"| MA["Execution Agents<br/>(Codex · Claude · Gemini · DSH · Vision APIs)"]
    TS["Tailscale LAN (Optional)"] --- DEV["Multi-Device Endpoints<br/>macOS Hub · Windows Worker · Android Client"]
    DEV <--> HUB
```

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

```mermaid
flowchart LR
    subgraph Clients["Clients"]
        Web["Web Console<br/>(Native ESM + WebSocket)"]
        App["Android Client<br/>(Jetpack Compose + OTA)"]
    end

    subgraph Hub["Agent Console Hub (Node.js 22 · 0 npm Dependencies)"]
        Router["Routing & Quota Guards"]
        Collab["State Machine & Diff Review"]
        Media["Media Validation & Archive"]
        DB[("SQLite WAL<br/>Tasks · Events · Quotas · Assets")]
    end

    subgraph Executors["Execution Layer"]
        CodeAgents["Code & Text Executors<br/>MCP · Direct OpenAI · Codex · Claude · Gemini · DSH"]
        ImageAPIs["Vision Channels<br/>Hunyuan · Bailian"]
        RemoteNode["Remote Nodes<br/>win-worker · Async Mailbox"]
    end

    Web <-->|"HTTP / WS"| Hub
    App <-->|"Tailscale HTTP / WS"| Hub
    Router <--> DB
    Collab <--> DB
    Media <--> DB
    Hub --> CodeAgents
    Hub --> ImageAPIs
    Hub <-->|"HTTP / Mailbox"| RemoteNode
```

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

### 2. Local Setup (3 Steps)

```bash
# 1. Clone and initialize 0600 private config (re-run `npm --prefix hub run doctor` anytime)
git clone https://github.com/wgytcdx/agent-console-oss.git && cd agent-console-oss
npm --prefix hub run setup

# 2. Start the Hub (listens on http://127.0.0.1:42861; pair once with the token in hub/config.json)
npm --prefix hub start

# 3. Optionally attach the built-in MCP server (stdio + POST /mcp) to your coding agent
claude mcp add agent-console -- "$PWD/hub/scripts/node22" "$PWD/hub/scripts/mcp-server.mjs"
```

### 3. Agent Self-Onboarding Prompt

```markdown
Please initialize and connect to my local Agent Console repository (`<local-clone-path>`):
1. Read `llms.txt` and `docs/agent-onboarding.md`;
2. Run `./hub/scripts/node22 ./hub/scripts/setup.mjs --init` to check prerequisites and initialize the `0600` config;
3. If `http://127.0.0.1:42861/health` is unreachable, start `npm --prefix hub start` in the background;
4. Connect to `./hub/scripts/node22 ./hub/scripts/mcp-server.mjs` (or `POST http://127.0.0.1:42861/mcp`), call `console_onboarding_status`, and optionally register yourself via `plugin_manage` (do not print plaintext tokens or API keys).
```

### 4. Test & Build

```bash
# Run Hub unit, E2E, and release-consistency tests (isolated temp SQLite database)
npm --prefix hub test && npm --prefix hub run smoke -- --skip-ui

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
| [Interface & Workflow Gallery (`docs/product-showcase.md`)](docs/product-showcase.md) | 10 live interface captures and workflow notes |
| [Onboarding & Prompt Library (`docs/agent-onboarding.md`)](docs/agent-onboarding.md) | Environment boundaries, MCP setup snippets, and agent onboarding prompts |
| [Pluggable Architecture (`docs/pluggable-architecture.md`)](docs/pluggable-architecture.md) | Reference for custom agent drivers, webhooks, quota accounts, and external assets |
| [Machine Index (`llms.txt`)](llms.txt) | Concise repository index and 19-tool MCP schema summary for LLMs |
| [Task Lifecycle Contract (`TASK_LIFECYCLE.md`)](TASK_LIFECYCLE.md) | State transitions, default models, gate branches, and build matrix |
| [Architecture & API (`docs/architecture.md`)](docs/architecture.md) | REST / WebSocket protocol and metering reconciliation |
| [Deployment & Tailscale (`docs/deployment.md`)](docs/deployment.md) | Private mesh setup, dual-tier token rotation, and service ops |
| [Open-Source Release Audit (`docs/open-source-release.md`)](docs/open-source-release.md) | Public Git history audit, secret isolation, and third-party notices |

---

## License & Acknowledgements

- **License**: Released under the [MIT License](./LICENSE), covering the complete source code for `hub`, the Web console, `win-worker`, and `android`.
- **Acknowledgements**: This project recognizes and supports the open-source sharing spirit of the [LINUX DO](https://linux.do) community. Thanks to community members for technical discussions and feedback.

---

## Changelog

> Only the 5 most recent releases are listed below; see `git log` for full history.

- **v0.13.5 — Post-Creation Repository Binding, `repository_access` Gate & Toolchain Sandbox Grants (Web & Android Build 59)** *(2026-12-06)*
  - Added `POST /tasks/:id/repository` plus Web/Android task-detail repository pickers to bind or switch Git repositories on existing tasks without recreating them; extended `ask_question` with `repository_access` so unbound coding tasks can request isolated Worktree mounting and auto-resume upon approval without opening outbound network.
  - Granted isolated `agy` and Seatbelt sandboxes read-only access to linked `node_modules`, local JDK 21, and Android SDK toolchains (plus task workspace & `~/.gradle` dirs) so Hub and Android Gradle tests run cleanly inside isolated Worktrees.
- **v0.13.4 — Android Task Creation Detail Navigation Fix (Android Build 58)** *(2026-12-06)*
  - Fixed Android `JSONObject.optString("parent_id")` returning literal `"null"` on `null` JSON fields, which caused newly created root tasks to navigate to `detail:null` and hang on the loading state; hardened nullable JSON string helpers across Android.
  - Added 0ms detail cache & task-list hydration from `POST /tasks` responses, decoupled active detail fetching from the `/health` waterfall, and added pull-to-refresh plus error retry fallback on the detail view.
- **v0.13.3 — Android Derive / Follow-up Task Parity (Android Build 57)** *(2026-12-06)*
  - Added one-tap derive/follow-up actions across Android task detail, media gallery toolbar, photo cards, and fullscreen lightbox, prefilling `depends_on`, title, repository, execution node, media target, and prior review conclusion.
  - Added an inline linked-dependency indicator with one-tap unlink and automatic expansion of pipeline options in the Android task composer.
- **v0.13.2 — Full-Link Connectivity Regression & Cross-Node Fixes (Web & Android Build 56)** *(2026-12-06)*
  - Restored Windows Worker executor parity: dynamic `OpenAI.Codex_*` MSIX version discovery across Store updates, modern `agy 1.5.20+` `/usage` auth & `-p` stream-json execution, `DSH 0.2` `--profile headless` session/overlay setup, Tailscale DERP cold-start TCP retry, and `/worker/self-update`.
  - Fixed `daily-quarantine` cursor ring-eviction re-counting when daily error rows exceed 500; hardened `launchd` CLI detection in onboarding/`doctor`, MCP parameter aliases, title truncation cleanup, and automatic Android OTA debug APK rebuilds during `release:sync`.
- **v0.13.1 — UI Label & Documentation Refinement (Web & Android Build 55)** *(2026-12-06)*
  - Removed residual decorative emojis from `dashboard.js` source in favor of `:icon:` SVG tokens; shortened verbose navigation and section headings.
  - Fixed narrow mobile top-bar title squeezing and `2x2` quota window percentage/timestamp wrapping; tightened bilingual documentation and trimmed the changelog.
