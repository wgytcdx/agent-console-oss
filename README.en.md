# Agent Console

[![Version](https://img.shields.io/badge/version-v0.13.0-10b981)](./android/app/build.gradle.kts)
[![License](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)
[![Runtime](https://img.shields.io/badge/Hub-Node.js%2022%20%2B%20SQLite%20WAL-2563eb)](./hub)
[![Android](https://img.shields.io/badge/Android-Jetpack%20Compose%20(minSdk%2026)-3ddc84)](./android)
[![Zero Deps](https://img.shields.io/badge/dependencies-0%20npm%20packages-f59e0b)](./hub/src)
[![Tests](https://img.shields.io/badge/tests-Node%2022%20CI-10b981)](./.github/workflows/ci.yml)
[![LINUX DO](https://img.shields.io/badge/Community-LINUX%20DO-ffb000)](https://linux.do)

[简体中文](./README.md) | **English**

A **zero-external-dependency local orchestration hub and dual-client workbench (Web + Android)** for multi-agent software engineering, real-time quota window governance, isolated Git worktree execution, and multimodal delivery QA.

[Live Showcase](docs/product-showcase.md) · [Recommended 6-Piece Stack](#-recommended-6-piece-stack) · [Key Features](#-key-features) · [Typical Use Cases](#-typical-use-cases) · [System Architecture](#-system-architecture) · [Quick Start](#-quick-start-human--agent-friendly) · [Directory & Docs](#-directory-layout--documentation-index) · [Community & Acknowledgements](#-community--acknowledgements) · [Changelog](#changelog)

---

## 📖 Overview

When running multiple AI coding CLIs (Codex, Claude, Antigravity, Gemini, Grok), subscription quota windows, expiring cloud trial credits, and remote GPU/browser workers at once, teams and solo builders quickly hit four recurring bottlenecks: **fragmented cross-device dispatch, wasted expiring credits or accidental burn of primary paid pools, empty async completions with no real artifacts on disk, and inconsistent visual QA across image/video channels**.

**Agent Console** converges task orchestration, blind dual-plan synthesis, read-only Git worktree code review, dynamic quota window gating, multi-channel visual scoring, and automated merge/release verification into a single auditable ledger powered by **Node.js 22 built-in `node:sqlite` (WAL mode)** — with **zero third-party npm packages**, a zero-build ES Module Web workbench, a Windows execution worker (`win-worker`), and a native Jetpack Compose Android client connected over Tailscale.

---

## 🖼️ Live Product Showcase ([View Full 10-Scene `@2x` Showcase →](docs/product-showcase.md))

![Agent Console Collaborative Workbench](docs/images/showcase/01-workbench-collab.webp)

| Isolated Git Worktree & Dual-Agent Review DAG | Multi-Channel Image Arena & 100-Point QA (0-Score Veto on Defects) |
| :---: | :---: |
| ![Git Worktree Diff](docs/images/showcase/02-worktree-code-diff.webp) | ![Multi-Channel Visual QA](docs/images/showcase/03-visual-arena-qa.webp) |
| **4-Window Real-Time Quota Guards & Dual-Axis Ledger** | **Mac + Win Heterogeneous Compute Farm & 4-Driver Pluggable Agents** |
| ![Real-Time Quotas & Ledger](docs/images/showcase/05-quotas-and-ledger.webp) | ![Pluggable Personal Agent Hub](docs/images/showcase/08-onboarding-plugins.webp) |

> 📸 More high-resolution captures (full-viewport review lightbox, hourly sweep & RSI health brief, Mac/Win node health matrix, pipeline task composer, and mobile workbench) are available in [`docs/product-showcase.md`](docs/product-showcase.md).

---

## 🏆 Recommended 6-Piece Stack

Agent Console is modular and **runs standalone in 30 seconds with just Node.js 22 + any single MCP/API/CLI agent**. To unlock its full 24/7 autonomous R&D and multimodal pipeline potential, you can optionally combine the following six components:

```mermaid
flowchart TB
    PA["🧠 Personal Lead Agent<br/>(Tracks progress · Splits tasks · Pre-reviews)"] <-->|"Dual-transport MCP Bus"| HUB["⚡ Agent Console Hub<br/>(State machine · Git Worktree Sandbox · QA Ledger)"]
    FS["🔔 Feishu / Webhook Alerts<br/>(Gate prompts · Interrupts · Daily RSI brief)"] <-->|"Push & Async Receipts"| HUB
    MP["💎 Magpie Quota Gateway<br/>(Multi-provider routing · 5h/7d guards · Free pools)"] <-->|"Short-lived scoped keys · Live probes"| HUB
    HUB <-->|"Parallel dispatch · Blind plans · Read-only review"| MA["🤖 Specialist Execution Fleet<br/>(Codex · Gemini · Claude · DSH · Hunyuan/Remote GPU)"]
    TS["🌐 Tailscale Mesh Network<br/>(Zero public exposure · E2E encrypted LAN)"] --- DEV["💻📱 Multi-Device Control<br/>Mac Hub · Windows Worker · Android App"]
    DEV <--> HUB
```

| Component | Role | Value Added |
| :--- | :--- | :--- |
| **1. Specialist Agent Fleet**<br/>*(Core task executors)* | Parallel execution & cross-model review | Assigns each model to its strength (e.g., `Codex` for core implementation & read-only diff review, `Gemini / Claude` for UI & long-context architecture, `DSH` for fast iteration, `Hunyuan / Remote GPU` for parallel media generation) with **blind dual-planning + read-only code review**. |
| **2. Personal Lead Agent**<br/>*(Progress tracking & task splitting)* | Your 24/7 R&D chief of staff | Connects your daily conversational agent (Claude Code, Codex, Cursor, Antigravity, OpenClaw) over the built-in MCP server to **decompose epics, dispatch subtasks, monitor blockers**, and leave only final sign-off to you. |
| **3. Feishu / Webhook Notifications**<br/>*(Proactive ops alerts)* | Zero-babysitting alerting | Pushes sandbox network gate requests, review blockers, 48h expiring credit warnings, and daily `16:00` RSI health briefs to Feishu, Slack, Discord, WeCom, DingTalk, or generic JSON webhooks. |
| **4. Heterogeneous Multi-Device Farm**<br/>*(Mac · Windows · Mobile)* | Full-stack compute & pocket command | Runs the primary Hub & Apple builds on **macOS**, offloads heavy test suites & desktop/Android builds to **`win-worker` on Windows**, and lets you approve gates, inspect Git diffs, and curate media from **Android / Mobile Web**. |
| **5. Tailscale Private Mesh**<br/>*(Zero-trust private networking)* | Zero public port exposure | Connects Mac, Windows, and Android devices across networks with zero port forwarding or public IP exposure, including streaming in-app Android APK OTA updates. |
| **6. Magpie Quota Gateway (Optional)**<br/>*(Quota aggregation & free pools)* | Cost-optimal routing brain | Protects paid `5h / 7d` subscription windows (`<20%` auto-queueing, auto-upgrade when abundant), prioritizes free/expiring credit pools, and mints per-task short-lived keys to eliminate overspend risk. |

---

## ✨ Key Features

### 1. Multi-Agent Orchestration & Delivery Quality Gates
- **Unified Heterogeneous Executors**: Built-in adapters for **Personal MCP Workers**, **OpenAI-compatible Direct API (`directProvider`)**, **Local Codex (`dot`)**, **Codex CLI**, **Gemini / Claude (`agy` CLI)**, **DSH**, **Grok CLI**, **CloudBase Hunyuan Image**, **Bailian Vision/Image**, and **Remote Collaboration nodes** (Feishu, ComfyUI GPU, browser-driven media workflows).
- **Deterministic Task Lifecycle**: Supports atomic parent-child splitting (`split`), `A → B → C` dependency chains (`depends_on`), live pause/resume/cancel with uncommitted worktree preservation, and crash-safe recovery on Hub restart.
- **Blind Dual-Plan & Hard Artifact Gates**: Optional `2 independent blind plans → synthesis → implementation → codex-review read-only audit → 3rd-party AI arbiter`. Coding tasks with zero real diff (`delivery_requires_diff`), unverified repo walkthroughs (`sourceInspectionBlock`), or async runs without verified files on disk are automatically blocked from entering review.

### 2. Granular Quota Ledger, Expiring Credit Burn & Auto-Quarantine
- **Real-Time Multi-Tier Ledger**: Tracks subscription rolling windows (`5h / 7d`), trial packs, free pools, and cash balances (`Paid > Free > Trial > Cash`), with node × agent dual-axis token accounting.
- **Expiring Credit Protection**: Highlights credits expiring within 48h / 7d for one-click targeted task creation; runs a pre-flight ping probe before dispatch and refuses silent fallback to paid primary pools if the trial upstream is rate-limited.
- **Daily Quarantine & Sweep**: Automatically quarantines rate-limited (`429`) or repeatedly failing routes for the remainder of the day, switching up to 2 fallback routes and resetting cleanly at midnight; includes hourly free-pool sweeps and daily `16:00` RSI self-inspection reports.

### 3. Multi-Channel Visual Arena, 100-Point Consistency Scoring & Archiving
- **Parallel Multi-Channel Generation**: Fans out a prompt across multiple image/video channels simultaneously; validates magic-byte signatures, prevents DNS rebinding (verified IP pinning + TLS SNI), and checks PNG `CRC32/IDAT` integrity before lossless disk persistence.
- **100-Point Lead Visual QA (0-Score Veto)**: Automatically evaluates facial consistency and anatomical defects (hands, limbs, joints), assigning `0–100` scores (any anatomical defect immediately receives `0`) with color-coded badges.
- **Full-Viewport Lightbox & Standardized Archiving**: Interactive 100% viewport review stage on both Web and Android (`≥80` quick filter, pinch-to-zoom, MD5 global deduplication, 4-segment standardized archive naming).

### 4. Zero-Build Web & Native Android Experience
- **Fast by Default**: Backend uses SQLite `WAL` with change-fingerprint view caching, static/dynamic `Brotli` + `Gzip` compression, `ETag 304` revalidation, and bounded LRU caches (`GET /tasks` steady-state P50 ~ `1.5 ms`).
- **Native Jetpack Compose Android App**: Instant local snapshot cold start, `RGB_565` memory + disk image cache, high-priority push notifications, and Tailscale streaming APK OTA upgrades.

### 5. Security Boundaries & Self-Iteration Pipeline
- **Least Privilege & Secret Redaction**: Separate read-only dashboard tokens and execution tokens; automatic log/event redaction for API keys, Bearer tokens, and private keys.
- **Sandbox Isolation & Drain Hot-Reload**: Runs coding tasks in isolated `agent-task/<id>` Git worktrees (with macOS Seatbelt / Windows writable-root & network gates); supports pre-merge unit/UI smoke gates and zero-downtime `drain_restart` hot-reloading.

---

## 🎯 Typical Use Cases

| Scenario | End-to-End Workflow |
| :--- | :--- |
| **Mobile Cross-Device R&D Command** | Dispatch tasks over Tailscale from your phone while away from your desk; have Claude/Gemini implement in an isolated worktree and Codex audit the diff read-only, then review the diff and approve merge+release right on Android. |
| **Multi-Subscription Quota Governance** | Monitor ChatGPT Plus/Business, Claude, and Antigravity `5h / 7d` windows in one view, automatically holding non-urgent tasks in queue when short windows dip below `20%`. |
| **Multi-Channel Visual QA & Selection** | Fan out reference-image prompts across multiple models, automatically filter out `0`-score defective frames, compare winners in the fullscreen lightbox, and archive with MD5 deduplication. |
| **Mac + Windows Compute Offloading** | Keep macOS responsive as the primary Hub while offloading heavy Gradle/Node/desktop test & build pipelines to a resident `win-worker` node over Tailscale. |

---

## 🏗️ System Architecture

```mermaid
flowchart LR
    subgraph Clients["Dual-Client Layer"]
        Web["Desktop / Mobile Web Workbench<br/>(Zero-build ESM + Live WebSocket)"]
        App["Android Native Client<br/>(Jetpack Compose + Tailscale OTA)"]
    end

    subgraph Hub["Agent Console Hub (Node.js 22 · 0 npm Dependencies)"]
        Router["Dynamic Quota & Sweep Engine<br/>(Value tiers · Window guards · Daily quarantine)"]
        Collab["Collaboration & Gate State Machine<br/>(Split · Blind plans · Read-only review · Artifact check)"]
        Media["Visual QA & Archive Pipeline<br/>(Safe fetch · 0-100 scoring · MD5 dedup)"]
        DB[("SQLite WAL Ledger<br/>Tasks · Events · Quotas · Assets")]
    end

    subgraph Executors["Controlled Execution Layer"]
        CodeAgents["Coding & Text Agents<br/>MCP Worker · Direct OpenAI · Codex · Claude · Gemini · DSH · Grok"]
        ImageAPIs["Cloud Visual Channels<br/>CloudBase Hunyuan · Bailian Vision/Image"]
        RemoteNode["Remote Heterogeneous Nodes<br/>win-worker · Feishu Collab · Remote GPU"]
    end

    Web <-->|"HTTP ETag/Brotli + WS"| Hub
    App <-->|"Tailscale Private LAN"| Hub
    Router <--> DB
    Collab <--> DB
    Media <--> DB
    Hub --> CodeAgents
    Hub --> ImageAPIs
    Hub <-->|"Worker API / Mailbox"| RemoteNode
```

**Core Task State Flow**: `Unassigned` → `Assigned` → `Running` (supports `Paused` / `Cancelled` / `Gate Question`) → `Review` (auto-runs `codex-review` diff audit or `0–100` visual QA) → `Approved` (optional silent test + merge + build + release) or `Rejected` (re-queued for rework).

---

## 🚀 Quick Start (Human & Agent Friendly)

### 1. Required vs. Optional Pluggable Modules

| Category | Item | Requirement | Notes |
| :--- | :--- | :--- | :--- |
| **Required** | **Node.js `>= 22.13.0`** | **Required** | Uses built-in `node:sqlite` and native `fetch` — **0 npm dependencies, no native C++ compilation** |
| **Required** | **`hub/config.json` (`0600`)** | **Required** | Generated in one command via `npm --prefix hub run setup` (clean zero-preset ledger by default) |
| **Required** | **Git CLI** | **For coding tasks** | Creates isolated `agent-task/<id>` Git worktrees and runs pre-merge gates |
| **Required** | **Any 1 Agent Source** | **Pick any 1 of 4** | ① **Built-in MCP server (zero gateway, zero API key needed)**; ② `directProvider` (`OPENAI_API_KEY` compatible); ③ Custom CLI/Webhook plugin; ④ Local CLI / Magpie gateway |
| **Optional** | **Feishu / Webhooks** | Optional | Silent when unconfigured; supports Slack, Discord, Feishu, WeCom, DingTalk, or JSON webhooks |
| **Optional** | **Magpie Gateway (`:3425`)** | Optional | Uses local SQLite quota ledger + MCP/Direct API without it; unlocks multi-account window probes when installed |
| **Optional** | **Tailscale / `win-worker` / Android** | Optional | Binds strictly to `127.0.0.1:42861` by default; enable cross-device mesh and Windows worker on demand |

---

### 2. 3-Step Setup for Humans

```bash
# 0. Clone the open-source repository
git clone https://github.com/wgytcdx/agent-console-oss.git && cd agent-console-oss

# 1. Run environment check & initialize 0600 private config (re-run `npm --prefix hub run doctor` anytime)
npm --prefix hub run setup

# 2. Start the Hub (listens on http://127.0.0.1:42861 by default; pair once with the token in hub/config.json)
npm --prefix hub start

# 3. Attach the built-in dual-transport MCP server (stdio + HTTP POST /mcp) to your coding agent
claude mcp add agent-console -- "$PWD/hub/scripts/node22" "$PWD/hub/scripts/mcp-server.mjs"
```

> Once the Web workbench is open, click **"🧭 接入与插件" (Onboarding & Plugins)** in the top-right bar to view live health checks, copy ready-made MCP snippets for Cursor / Codex / Claude / HTTP, or register custom personal agents.

---

### 3. One-Paste Onboarding Prompt for Your AI Agent

Paste the prompt below directly into **Claude Code / Codex / Cursor / Antigravity / OpenClaw**:

```markdown
Please initialize and connect to my local Agent Console repository (`<replace-with-local-clone-path>`):
1. Read `llms.txt` and `docs/agent-onboarding.md` at the repo root to understand the environment and MCP tools;
2. Run `./hub/scripts/node22 ./hub/scripts/setup.mjs --init` to verify Node 22+ and initialize the `0600` config;
3. If `http://127.0.0.1:42861/health` is not running, start `npm --prefix hub start` in the background;
4. Connect to `./hub/scripts/node22 ./hub/scripts/mcp-server.mjs` (or `POST http://127.0.0.1:42861/mcp`), call `console_onboarding_status` to report readiness, and optionally register yourself via `plugin_manage` (never print plaintext tokens or API keys in chat).
```

---

### 4. Test & Build Verification

```bash
# Run the full Hub unit, E2E, and release-consistency test suite (isolated temp SQLite ledger)
npm --prefix hub test && npm --prefix hub run smoke -- --skip-ui

# Run Windows worker unit tests
npm --prefix win-worker test

# Run Android unit tests and assemble Debug APK
cd android && ./gradlew :app:testDebugUnitTest :app:assembleDebug --no-daemon
```

---

## 📂 Directory Layout & Documentation Index

```text
agent-console/
├── hub/                        # Node.js 22 zero-dependency orchestration hub & Web workbench
│   ├── src/                    # Routing, collaboration state machine, quota guards, visual QA, Web UI
│   ├── scripts/                # Node 22 launcher, MCP server entry, setup/doctor, OSS sync & audit tools
│   └── test/                   # Unit, smoke-gate, release-consistency, and HTTP/WS E2E tests
├── android/                    # Native Jetpack Compose Android client (minSdk 26)
│   └── app/src/main/java/      # Workbench UI, fullscreen lightbox, quota dashboard, Tailscale OTA
├── win-worker/                 # Zero-dependency Windows execution & build node
├── docs/                       # Architecture, onboarding, pluggable modules, and deployment guides
├── TASK_LIFECYCLE.md           # Authoritative end-to-end task lifecycle & state contract (Chinese)
├── README.md                   # Default Simplified Chinese README
└── README.en.md                # English README (this document)
```

| Document | Description |
| :--- | :--- |
| [Simplified Chinese README (`README.md`)](README.md) | Default complete documentation & full release changelog in Simplified Chinese |
| [Live Product Showcase (`docs/product-showcase.md`)](docs/product-showcase.md) | 10 `@2x` live captures covering blind review DAG, Git Diff, visual QA lightbox, quotas, RSI, and node farm |
| [Agent Onboarding & Prompt Library (`docs/agent-onboarding.md`)](docs/agent-onboarding.md) | Required vs. optional modules, 3-step setup, and 6 copy-paste prompts for AI agents |
| [Pluggable Architecture Guide (`docs/pluggable-architecture.md`)](docs/pluggable-architecture.md) | Configuration reference for personal agent plugins, webhooks, quota accounts, and external assets |
| [LLM & Agent Machine Index (`llms.txt`)](llms.txt) | Concise machine-readable index of repository layout, dual-transport MCP protocol, and all 19 MCP tools |
| [Task Lifecycle Contract (`TASK_LIFECYCLE.md`)](TASK_LIFECYCLE.md) | Full state machine, participant default models, gate branches, and automated build/release matrix |
| [System Architecture & API (`docs/architecture.md`)](docs/architecture.md) | REST / WebSocket protocol details, state transitions, and metering reconciliation |
| [Deployment, Tailscale & Pairing (`docs/deployment.md`)](docs/deployment.md) | Tailscale setup, dual-tier token rotation, and macOS LaunchAgent / Windows service ops |
| [Open-Source Release Audit (`docs/open-source-release.md`)](docs/open-source-release.md) | Public Git history audit, secret isolation, third-party notices, and release checklist |

---

## 🤝 Community & Acknowledgements

- **100% Open Source (MIT)**: Licensed under the [MIT License](./LICENSE) — including the full source code for `hub`, the Web workbench, `win-worker`, and the native `android` client, with no proprietary or closed-source components.
- **Community Recognition**: This project recognizes and appreciates the open-source sharing spirit of the [LINUX DO](https://linux.do) community. Special thanks to the community members for technical discussions, feedback, and inspiration.

---

## Changelog

> Key recent releases are summarized below. See [`README.md#changelog`](./README.md#changelog) for the complete historical changelog.

- **v0.13.0 — Quiet UI Redesign (Web & Android Build 54)** *(2026-12-05)*
  - Routine states (ready / healthy / passed / online) now speak through a small dot and muted text; only "needs you" (orange) and errors (red) keep a soft, borderless chip. The Codex accent is neutral and no longer doubles as the success green; healthy quota meters are grey.
  - Removed nested coloured frames, tinted gradients and glows in favour of left accent bars and dividers, with a single filled primary action per decision area.
  - Monospace is reserved for hashes, paths and model IDs (timestamps use tabular figures), and decorative emoji are replaced by 16px line SVG icons; the Android palette and status chips follow the same rules.
- **v0.12.7 — Desktop & Mobile Visual Polish (Web & Android Build 53)** *(2026-12-05)*
  - Fixed CSS `subgrid` quota card overlap caused by `.card` `contain: layout` isolation, responsive wrapping on narrow task detail action bars (`<=640px`), composer textarea padding, RSI long-tag wrapping, and 360dp Android bottom toolbar clipping.
- **v0.12.6 — Android Mobile UX Refinements (Android Build 52)** *(2026-12-05)*
  - Upgraded task composer toolbar to multi-line flow, introduced grouped/searchable model picker modal, and compacted the home "Needs Attention" action strip.
- **v0.12.5 — Zero-Coupling Cross-Environment Hardening & CI Audit Gates (Web & Android Build 51)** *(2026-12-05)*
  - Replaced hardcoded Node/CLI paths with dynamic cross-platform resolution (`PATH`, `nvm`, `Homebrew`, `volta`, `~/.local/bin`), isolated clean-`HOME` unit tests, and added `win-worker` + `release:check` public audit gates in GitHub Actions.
- **v0.12.4 — Full-Stack 6-Axis Performance & Bounded Memory Governance (Web & Android Build 50)** *(2026-12-05)*
  - Added SQLite `total_changes + data_version` fingerprinting, static/dynamic Brotli compression, `O(1)` in-place card selection (`GET /tasks` P50 reduced from `2021 ms` to `1.50 ms`), and strict capacity caps across all backend/frontend caches.
- **v0.12.0 – v0.12.3 — Dual-Transport MCP Server, Pluggable Personal Agents & Showcase Suite** *(2026-12-04 ~ 12-05)*
  - Shipped standard `POST /mcp` + `stdio` MCP server (19 tools), 4-driver personal agent registry (`mcp-worker`, `openai-compatible`, `cli`, `webhook`), `setup`/`doctor` CLI wizard, neutral OSS identity isolation, and the 10-scene `@2x` showcase gallery.
