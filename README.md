English | [简体中文](./README.zh-CN.md)

# AGY Overseer (OVSR)

[![Latest Release](https://img.shields.io/github/v/release/Pegaiur/agy-overseer)](https://github.com/Pegaiur/agy-overseer/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js Runtime](https://img.shields.io/badge/Runtime-Node.js%20%3E%3D22.13.0-339933.svg)](https://nodejs.org/)
[![Platform](https://img.shields.io/badge/Platform-Windows-0078D6.svg)](#platform--compatibility)

A local multi-agent collaboration plugin for **Antigravity Desktop** — orchestrate **Antigravity, OpenAI Codex, and Hermes Agent** together from one chat, with independent blind reviews, safe workspace concurrency protection, and a built-in single-file React 19 live board.

**v5.0.0** is a clean-room TypeScript 7-package workspace rewrite that preserves the zero-`node_modules` 11-file static plugin distribution and atomic in-place compatibility with existing `overseer-v4.sqlite` ledgers.

---

## What You Can Do

- **Mix the Best Models for Each Role**: Pair Antigravity (`agy-acp`), OpenAI Codex (`codex-gpt`), and Hermes Agent (`hermes-acp`) in the same workflow. Customize built-in slots, custom presets, and `driverPriority` anytime via `workers.json` without restarting — OVSR never silently downgrades your model or switches drivers behind your back.
- **Run True Independent Blind Reviews**: Keep implementation and review cleanly separated. Reviewers start in fresh isolated sessions to inspect actual changes (from live workspace edits or frozen worktree diffs), never see each other's replies before broadcast, and support opt-in automatic rework & re-review loops (`maxReworks > 0` when remaining run budget satisfies `1 + reviewers.length`).
- **Collaborate Safely on Your Local Repo**: All file access and command approvals stay in your host harness. Concurrent writes in the same checkout return `BUSY` instead of overwriting each other, Git worktrees are never created without your explicit approval, and OVSR never runs `git merge` or `git push` automatically.
- **Track Everything on a Live Visual Board**: Open the built-in single-file MCP App board to inspect active runs, multi-round timelines, diffs, reports, and decisions waiting for you — with one-click jumps to your workspace (and to Codex threads when a persistent session is available).

---

## Collaboration Modes

Describe what you want in plain language — OVSR selects and coordinates the right pattern:

| Mode | Best For | How It Works |
| :--- | :--- | :--- |
| **Single Task** (`single`) | Focused tasks | Delegate one research, implementation, or review task to a chosen worker. |
| **Multi-Agent Consult** (`consult`) | Comparing options | Ask multiple workers in parallel (optionally blind) and gather all answers together. |
| **Blind Review Loop** (`review_loop`) | Shipping reliable code | Author implements → independent blind reviewer checks → optional automatic rework & re-review (`maxReworks > 0`) until approved or ready for your ruling. |
| **Roundtable Salon** (`salon`) | Deep design debates | Multi-seat discussion (sequential or blind-first) that converges on unanimous agreement or pauses at the round limit for your decision. |

---

## Quick Start (3 Steps)

**End-user runtime requirements**: Windows, **Antigravity Desktop App**, and **Node.js `>= 22.13.0`** (optional: `codex`, `hermes`, and `git` for cross-engine workers and worktree isolation).
**Development / CI requirements**: **Node.js `>= 22.18.0`** (native TypeScript Type Stripping), `pnpm`, and `typescript >= 5.8`.

### 1. Download the Release Bundle

Go to [Latest Release](https://github.com/Pegaiur/agy-overseer/releases/latest) and download **`agy-overseer-v<version>-win-local.zip`** and its matching **`.sha256`** file.

> Download the prebuilt `*-win-local.zip` asset — **not** GitHub's *Source code (zip)*.

### 2. Verify & Extract

Run in PowerShell to verify the SHA-256 checksum first, then extract after confirming both hashes match (replace `<version>` with your downloaded version, e.g. `5.6.0`):

```powershell
$zip = "agy-overseer-v<version>-win-local.zip"
(Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
Get-Content "$zip.sha256"
```

After confirming the SHA-256 hashes match, extract into your plugins folder (for an automated verification script and the **`v4.4.x → v5.0.0` upgrade & rollback redlines**, see [INSTALL.md](./INSTALL.md)):

```powershell
$pluginsDir = Join-Path $env:USERPROFILE ".gemini\config\plugins"
New-Item -ItemType Directory -Force -Path $pluginsDir | Out-Null
Expand-Archive -Path $zip -DestinationPath $pluginsDir -Force
```

Verify that `%USERPROFILE%\.gemini\config\plugins\agy-overseer\plugin.json` exists directly inside `agy-overseer\`.

### 3. Enable & Try Your First Prompt

1. Open **Antigravity Desktop App** → **Installed** plugins and enable **AGY Overseer**.
2. Run a safe read-only check in chat (an empty project history list is normal on first install):

   > "Open the OVSR board and show which workers are available without running a task."

3. Speak naturally — no strict commands to memorize (OVSR infers the right mode from context and asks if unsure):

| What You Want | Example Prompt |
| :--- | :--- |
| **Delegate in this chat** (OVSR worker, tracked on board) | `"Dispatch a worker to do a read-only root-cause check on this error."` |
| **Open a separate peer OVSR chat** (independent context, can dispatch its own workers) | `"Spawn a peer OVSR chat to investigate this module — I'll switch over to it."` |
| **Use a temporary in-chat subagent** (quick helper, not on OVSR board) | `"Use a subagent to check how this project starts, no OVSR needed."` |

   More quick examples:
   - *"Have gpt-expert run an independent blind review on this diff."*
   - *"Use OVSR to implement this fix and run an independent blind review before finishing."*
   - *"Start a salon between AGY and Codex to debate these two design options."*
   - *"Check with OVSR if any other session is busy or holding a write lock on this repo."*

Need upgrade/rollback steps or custom worker/model routing? See [INSTALL.md](./INSTALL.md) and [workers-config.md](./plugin/skills/overseer/workers-config.md).

---

## Platform & Compatibility

- **Platform**: Verified end-to-end on **Windows with Antigravity Desktop** (Windows-only primary target). **macOS and Linux are not live-verified** (only cross-platform pure logic unit tests and static build smoke checks run on Linux CI).
- **Node.js Baselines**:
  - **End-user static plugin runtime**: Targets **Node.js `>= 22.13.0`** (uses built-in `node:sqlite`, zero runtime `node_modules`; verified on **Node.js 22.22.x**; standalone `22.13.x` live regression is tracked in [runtime-packaging.md](./docs/specs/runtime-packaging.md)).
  - **Source development & CI**: Requires **Node.js `>= 22.18.0`** (native unflagged TypeScript Type Stripping + `node:test`).
- **Optional Engines**: Works out of the box in AGY-only mode. **Codex** (`gpt-expert`) works once `codex` CLI is available (`CODEX_CLI_PATH` or `PATH` / Codex Desktop auto-discovery). **Hermes Agent** is supported as a verified Windows worker once `hermes` CLI is installed and configured in [workers-config.md](./plugin/skills/overseer/workers-config.md) (standalone Hermes coordinator mode is not live-verified).
- **UI Language**: The built-in live board and bundled prompts are currently **Chinese-first** (`zh-CN`). Community i18n contributions are welcome.
- **Self-Contained & Non-Intrusive**: Ships as an 11-file prebuilt static bundle with zero runtime `node_modules` and never modifies your existing `~/.codex` or global Antigravity config.

---

## Docs & License

- **Users**: [Installation, Upgrade & Rollback](./INSTALL.md) · [Worker & Model Configuration](./plugin/skills/overseer/workers-config.md) · [Changelog](./CHANGELOG.md)
- **Developers & Architecture**: [Runtime & Packaging Spec](./docs/specs/runtime-packaging.md) · [Kernel & Store Spec](./docs/specs/kernel-store.md) · [Drivers Spec](./docs/specs/drivers.md) · [Case Protocol Spec](./docs/specs/case-protocol.md) · [Contributing](./CONTRIBUTING.md) · [Security Policy](./SECURITY.md)
- **License**: [MIT](./LICENSE) · [Third-Party Notices](./NOTICE)

*AGY Overseer is an independent, unofficial open-source project and is not affiliated with, endorsed by, or sponsored by Google (Antigravity / Gemini), OpenAI (Codex / GPT), Nous Research (Hermes Agent), or the Model Context Protocol maintainers.*

<!-- For coding agents: see AGENTS.md (development) or INSTALL.md (release installation) -->
