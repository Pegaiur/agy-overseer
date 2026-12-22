English | [简体中文](./README.zh-CN.md)

# AGY Overseer (OVSR)

[![Latest Release](https://img.shields.io/github/v/release/Pegaiur/agy-overseer)](https://github.com/Pegaiur/agy-overseer/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.13.0-339933.svg)](https://nodejs.org/)
[![Platform](https://img.shields.io/badge/Platform-Windows-0078D6.svg)](#honest-status)

A local, heterogeneous multi-agent collaboration plugin for **Antigravity Desktop App** — combining a pure concurrency-governance kernel (`Case + Workspace + Run + Post` in `overseer-v4.sqlite`), first-class **AGY ACP / Codex GPT / Hermes ACP** drivers, independent blind review loops, and a zero-dependency live MCP App board in an **11-file pure static bundle**.

---

## Why AGY Overseer?

Standard single-engine subagents or ad-hoc agent swarms mix orchestration with host permissions, share biased conversation context during reviews, or silently clobber concurrent workspace edits. AGY Overseer focuses strictly on the hard concurrency and cross-engine collaboration problems:

- **Heterogeneous First-Class Drivers (`agy-acp`, `codex-gpt`, `hermes-acp`)**: Coordinate Antigravity ACP workers, OpenAI Codex threads, and Hermes Agent ACP workers on equal footing. Starting in **v4.2.0**, all 4 built-in slots (`worker`, `heavy-worker`, `agy-expert`, `gpt-expert`) can be rebound to any registered `adapter` via `workers.json` v2 alongside top-level `driverPriority` ordering — strictly for deterministic catalog sorting and `alternatives` recommendations, never silent driver fallback or model downgrading.
- **Independent Blind Review & Autonomous Rework (`review_loop` / `consult` / `salon`)**: Reviewers start in clean sessions with neutral source context (`ReviewBasis`: `frozen` for worktrees, `live` for `direct`, `unavailable` when evidence is missing — never fake `0/0/0`). Every read path (`list`, `detail`, `artifact`, `case_status`, board views) masks unpublished blind-review replies, previews, and reports until all assigned reviewers finish and a single `broadcast` post reveals the full set. New `review_loop` cases run autonomous `I1→R1→I2→R2` loops driven by explicit `complete.outcome` signals (`approve` / `changes_requested` / `unverified` for review; `changed` / `disputed` / `no_change` for rework — `direct` requires explicit `changed`, while `worktree`/`reuse` tolerates implicit `changed` only when objective diffs exist). New `salon` cases default to `salonEnd: "unanimous"` (all active participants explicitly `complete` in the same public round; advisors don't vote), with `salonEnd: "explicit"` and `maxRounds` (`1..32`) still available.
- **Structured 4-Class Exit Protocol & Fail-Closed Resumption**: Every `running → waiting` / `closed` transition persists a blind-safe `ExitFact` in the same SQLite transaction (`SAVEPOINT`-protected reservation), projected into `ExitEnvelope` with 4 exhaustive classes: `converged`, `needs_ruling`, `fault`, and `interrupted` (plus `suggestedActions`, `unresolvedRunIds`, and `blockingBlind`). `overseer_wait` / `overseer_submit_wait` keep their 5 states (`waiting` including `fault` maps to `awaiting_human`, never transport `error`) and attach compact `exit` on the current non-running segment without cross-segment leaks. Omitting `next` in `overseer_case(resume)` auto-routes only unambiguous exits and fails closed with `ruling_direction_required` + `suggestedActions` otherwise. Legacy `review_completed` without structured approval evidence conservatively maps to `needs_ruling / review_unverified`.
- **Pure Concurrency Governance — Zero Permission Duplication**: All directory access, file edits, and tool/command approvals stay in your host harness (Antigravity Desktop / Codex / Hermes). OVSR guards only concurrency and state truthfulness:
  - Single-writer `overseer-v4.sqlite` ledger (`SCHEMA_VERSION = 5`) with cross-client `requestId` idempotency;
  - Checkout-level active write conflict detection returning `BUSY` — **new Git worktrees are never created silently** and always require explicit user authorization;
  - 8-second 4-stage Node + `taskkill /T /F` process-tree stop verification with structured `stopEvidence`, keeping crash-recovered `unknown` holds locked until explicitly cleared with `overseer_case(action="release")`;
  - Two minimal non-permission safety guards: non-empty `AGY_OVERSEER_WORKER_ROLE` recursion prevention and loopback IPC `instanceId` mismatch protection.
- **11-File Pure Static Bundle**: Zero native compilation, zero `.NET` / `icacls` toolchain, and zero runtime `node_modules`. Ships self-contained `esbuild` ESM runtimes (`node:*` imports only) plus a single-file MCP App live board (`dist/board.html`).
- **Clear Non-Goals**: OVSR intentionally does **not** build an interactive PTY terminal, generic shell/CLI command passthrough, chat UI, background task scheduler/DAG queue, automatic `git merge` / `git push`, or a parallel host permission/approval system.

---

## Architecture & Workflow

### System Architecture

```mermaid
flowchart TB
  Host["Antigravity Desktop App (Host Harness & MCP Client)"]
  MCP["Thin MCP Server (10 Tools + ui:// Live Board)"]
  Sidecar["On-Demand Local Sidecar (127.0.0.1 HTTP IPC)"]
  DB[("overseer-v4.sqlite (Case / Workspace / Run / Post)")]
  AGY["agy-acp Driver"]
  Codex["codex-gpt Driver"]
  Hermes["hermes-acp Driver"]
  Peer["Optional Inline peer-mcp (--mode=peer, ask_peer only)"]
  WT["Workspace / User-Authorized Git Worktree"]

  Host --> MCP
  MCP -->|"Loopback IPC + instanceId"| Sidecar
  Sidecar --> DB
  Sidecar --> AGY
  Sidecar --> Codex
  Sidecar --> Hermes
  AGY -.->|"Optional depth-1 Q&A"| Peer
  Hermes -.->|"Optional depth-1 Q&A"| Peer
  Peer -.->|"Scoped peerToken"| Sidecar
  AGY --> WT
  Codex --> WT
  Hermes --> WT
```

### `review_loop` Autonomous Blind Review & Rework Cycle

```mermaid
sequenceDiagram
  participant H as Host / Coordinator
  participant S as OVSR Sidecar (SQLite Ledger)
  participant A as Author Worker
  participant R as Blind Reviewer(s)

  H->>S: overseer_case(start, template="review_loop", maxReworks=N)
  S->>A: Implement (I1, direct live or authorized worktree)
  A-->>S: Deliver V1 (ReviewBasis: frozen or live)
  S->>R: Dispatch fresh blind review (R1, same segment)
  Note over S,R: Unpublished replies masked across all read & board paths
  R-->>S: Reply with complete.outcome
  S->>S: All reviews gathered -> single broadcast (B1)
  alt changes_requested & within budget
    S->>A: Auto-rework (I2, same segment, paired budget)
    A-->>S: complete.outcome="changed" (or verified worktree diff) -> V2
    S->>R: Auto re-review (R2) -> broadcast (B2)
  end
  alt converged / needs_ruling / fault / interrupted
    S-->>H: awaiting_human + ExitEnvelope (class / reason / suggestedActions)
  end
  H->>S: overseer_case(resume with next? or close)
```

---

## Quick Start (3 Steps)

### Prerequisites

| Scope | Requirement |
|---|---|
| Core runtime & live board | **Node.js >= 22.13.0** (built-in unflagged `node:sqlite`) + **Antigravity Desktop App** |
| AGY ACP workers (`worker`, `heavy-worker`, `agy-expert`, `custom-*`) | Working `agy` login session |
| Codex GPT worker (`gpt-expert`, optional) | Working `codex` login session (runs in AGY-only mode if absent) |
| Hermes ACP worker (`hermes-acp`, optional) | Installed `hermes` CLI (reports `available: false / executable_not_found` if absent) |
| Worktree isolation (optional) | `git` available in `PATH` |

### Step 1: Download the Release Bundle

Go to the [Latest Release](https://github.com/Pegaiur/agy-overseer/releases/latest) and download **`agy-overseer-v<version>-win-local.zip`** together with its matching **`.sha256`** file.

> **Important**: Download the prebuilt `agy-overseer-v<version>-win-local.zip` release asset — **do not** download GitHub's auto-generated *Source code (zip)* archive.

### Step 2: Verify SHA-256 and Extract

Run in PowerShell (replace `<version>` with the downloaded version, e.g. `4.2.0`):

```powershell
# 1. Verify archive integrity against the .sha256 file
$zip = "agy-overseer-v<version>-win-local.zip"
(Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
Get-Content "$zip.sha256"

# 2. Extract into the Antigravity Desktop plugins directory
$pluginsDir = Join-Path $env:USERPROFILE ".gemini\config\plugins"
New-Item -ItemType Directory -Force -Path $pluginsDir | Out-Null
Expand-Archive -Path $zip -DestinationPath $pluginsDir -Force
```

Verify that `%USERPROFILE%\.gemini\config\plugins\agy-overseer\plugin.json` exists directly inside `agy-overseer\` (avoid nested `agy-overseer\agy-overseer\`).

### Step 3: Enable & Verify in Antigravity Desktop

1. Open **Antigravity Desktop App** -> **Installed** plugins, and enable **AGY Overseer**.
2. In your conversation, run a read-only sanity check first:

   > "Open the Overseer board and list the current workspace and Worker availability (including Codex and Hermes), without dispatching any task."

Example collaboration prompts once enabled:
- **Independent blind review loop**: *"Use OVSR to run a `review_loop` case to implement the fix and have an independent blind reviewer verify it."*
- **Cross-engine consultation**: *"Use OVSR to run a `consult` case comparing two migration options with drafts only."*
- **Read-only deep trace**: *"Use OVSR for a read-only deep trace of the failing module and summarize confirmed findings and open items."*

For full installation, v3.0/v2.6 -> v4.x upgrade steps, and uninstall guidance, see [INSTALL.md](./INSTALL.md).

---

## Worker Configuration (`workers.json` v2)

OVSR hot-reads `PLUGIN_DATA/workers.json` on demand (strictly read-only from Sidecar, no host restart required; in-memory compatible with v1). Starting in **v4.2.0**, you can rebind any built-in slot to `agy-acp`, `codex-gpt`, or `hermes-acp`, add up to 16 `custom-*` presets, and set `driverPriority`:

```json
{
  "schemaVersion": 2,
  "revision": 2,
  "driverPriority": ["hermes-acp", "codex-gpt", "agy-acp"],
  "slots": {
    "worker": {
      "adapter": "hermes-acp",
      "memoryScope": "case",
      "inlinePeer": true
    },
    "heavy-worker": {
      "adapter": "codex-gpt",
      "effort": "high"
    }
  },
  "presets": [
    {
      "id": "custom-hermes-advisor",
      "adapter": "hermes-acp",
      "memoryScope": "project",
      "inlinePeer": false
    }
  ]
}
```

- `driverPriority` controls catalog sorting and unavailable-driver `alternatives` order only — OVSR **never** silently downgrades or switches your selected driver.
- For full schema fields, slot-rebinding rules (such as explicit `model`/`effort` when rebinding to `agy-acp`), CLI helpers, and `workerWarnings` troubleshooting, see [workers-config.md](./plugin/skills/overseer/workers-config.md).

---

## MCP Tools & Live Board

- **Live MCP App Board (`dist/board.html`)**: Single-file 8-module browser UI with structured workspace filters, conversation lanes, case-template/state/quota/timeline inspection, 4-class exit badges (`converged` / `needs_ruling` / `fault` / `interrupted`) with `suggestedActions` and `unresolvedRunIds` alerts, active child-run stop controls, `unknown` hold alerts, and blind-review redaction before `broadcast`.
- **Worker-to-Worker Communication**: Structured end-of-turn `ovsr-action` (`ask_peer` / `handover` / `ask_human` / `complete` with stage-scoped `outcome`, fixed depth 1, disabled during blind reviews) across all runtimes, plus optional inline single-tool `peer-mcp` (`run-mcp.mjs --mode=peer`) for ACP drivers that support it (silently falling back to end-of-turn `ovsr-action` on `codex-gpt`).

<details>
<summary><strong>10 Exposed MCP Tools (click to expand)</strong></summary>

`tools/list` consistently exposes all 10 tools:

| Tier | Tool Name | Purpose |
|---|---|---|
| Headless Core (5) | `overseer_dispatch` | Normalizes a single task into a minimal `single` case and dispatches it |
| Headless Core (5) | `overseer_case` | Orchestrates `single`, `consult`, `review_loop`, and `salon` cases (`start` / `pause` / `resume` / `close` / `release`) |
| Headless Core (5) | `overseer_query` | 10 read views: `list`, `detail`, `status`, `artifact`, `request`, `projects`, `reconcile`, `case_list`, `case_detail`, `case_status` |
| Headless Core (5) | `overseer_stop` | Stops an active run (`runId`) or freezes a case and cascades stop to active child runs (`caseId` + optional `expectedRevision`) |
| Headless Core (5) | `overseer_wait` | Bounded batch/continuation waiting for `run`, `case`, or `requestIds` |
| Desktop Enhanced (2) | `overseer_open_board` | Opens the live MCP App board and returns startup snapshot (`workspaces[]`, counts, Worker status) |
| Desktop Enhanced (2) | `overseer_submit_wait` | Submits `dispatch` or `case(start\|resume)` and performs bounded background wait |
| Board App-Only (3) | `overseer_board_list` | Paginated runs and cases listing for the live board (`visibility: ["app"]`) |
| Board App-Only (3) | `overseer_board_detail` | Expanded run/case detail, timeline, Markdown report, diff, and `stopEvidence` |
| Board App-Only (3) | `overseer_open_scene` | Opens the workspace directory, worktree, or Codex thread (returns copyable path on failure) |

</details>

---

## Honest Status

- **Platform Support**: Verified end-to-end on **Windows with Antigravity Desktop App**. **macOS and Linux have not yet been verified on live machines.**
- **Hermes Agent Support**:
  - As a **Worker (`hermes-acp`)**: Verified end-to-end on Windows (inherits the user's Hermes home by default with `HERMES_IGNORE_RULES=1` / `HERMES_ACCEPT_HOOKS=1` session-level isolation and logical `memoryKey` mutual exclusion; overrides `HERMES_HOME` only when `hermesHome` is explicitly configured; honestly reports `available: false / executable_not_found` when the CLI is missing).
  - As a **Headless Coordinator / Host** (reusing the 5 headless core tools): **Not yet verified on a live machine.**
- **UI & Bundled Prompts Language**: The live board UI (`dist/board.html`) and bundled plugin rules/skills are currently **Chinese-first** (`zh-CN`). Community i18n pull requests are welcome.
- **Data & Worktree Separation**: `overseer-v4.sqlite` is physically isolated from legacy `overseer-v2.sqlite` (kept intact as an offline read-only archive). Temporary Git worktrees live in `%TEMP%\agy-overseer-worktrees`, separate from `PLUGIN_DATA`; back up valuable uncommitted worktrees separately.

---

## Documentation & License

- Installation & Upgrade: [INSTALL.md](./INSTALL.md)
- Changelog: [CHANGELOG.md](./CHANGELOG.md)
- Contributing Guide: [CONTRIBUTING.md](./CONTRIBUTING.md)
- Security Policy & Trust Boundary: [SECURITY.md](./SECURITY.md)
- Worker Configuration Manual: [plugin/skills/overseer/workers-config.md](./plugin/skills/overseer/workers-config.md)
- Engineering Implementation Contract: [docs/impl-contract.md](./docs/impl-contract.md)
- Antigravity Desktop Host Capability Dossier: [docs/agy-api-dossier.md](./docs/agy-api-dossier.md)
- License & Third-Party Notices: [LICENSE](./LICENSE) (MIT) and [NOTICE](./NOTICE)

### Trademarks & Affiliation Disclaimer

AGY Overseer is an independent, unofficial open-source project and is **not** affiliated with, endorsed by, or sponsored by Google (Antigravity / Gemini), OpenAI (Codex / GPT), Nous Research (Hermes Agent), or the Model Context Protocol maintainers. All third-party product names, logos, and trademarks are the property of their respective owners.

<!-- For coding agents: see AGENTS.md (development) or INSTALL.md (release installation) -->
