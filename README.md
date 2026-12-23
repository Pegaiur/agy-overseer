English | [简体中文](./README.zh-CN.md)

# AGY Overseer (OVSR)

[![Latest Release](https://img.shields.io/github/v/release/Pegaiur/agy-overseer)](https://github.com/Pegaiur/agy-overseer/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.13.0-339933.svg)](https://nodejs.org/)
[![Platform](https://img.shields.io/badge/Platform-Windows-0078D6.svg)](#platform--compatibility)

A local multi-agent collaboration plugin for **Antigravity Desktop** — orchestrate **Antigravity, OpenAI Codex, and Hermes Agent** together from one chat, with independent blind reviews, safe workspace protection, and a built-in live board.

---

## What You Can Do

- **Mix the Best Models for Each Role**: Pair Antigravity workers, Codex, and Hermes Agent in the same workflow. Customize model slots and catalog/recommendation priority anytime without restarting — OVSR never silently downgrades your model or switches drivers behind your back.
- **Run True Independent Blind Reviews**: Keep implementation and review cleanly separated. Reviewers start in fresh sessions to inspect actual changes independently (from live workspace changes or isolated worktrees), never see each other's drafts before everyone submits, and support configurable automatic rework & re-review loops (*implement → review → rework → re-review*).
- **Collaborate Safely on Your Local Repo**: All file and command approvals stay in your host app. Concurrent edits in the same workspace are blocked instead of overwriting each other, Git worktrees are never created without your explicit approval, and OVSR never runs `git merge` or `git push` automatically.
- **Track Everything on a Live Visual Board**: Open the built-in MCP App board to see active runs, multi-step timelines, diffs, reports, and decisions waiting for you — with one-click jumps to your workspace (and to Codex threads when a persistent session is available).

---

## Collaboration Modes

Just describe what you want in plain language — OVSR picks or runs the right collaboration pattern:

| Mode | Best For | How It Works |
|---|---|---|
| **Single Task** | Focused tasks | Delegate one research, implementation, or review task to a chosen worker. |
| **Multi-Agent Consult** | Comparing options | Ask multiple workers in parallel (optionally blind) and gather all answers together. |
| **Blind Review Loop** | Shipping reliable code | Author implements → independent blind reviewer checks → configurable automatic rework & re-review until approved or ready for your call. |
| **Roundtable Salon** | Deep design debates | Multi-seat discussion (sequential or blind-first) that converges on unanimous agreement or pauses at the round limit for your decision. |

---

## Quick Start (3 Steps)

**Requirements**: Windows, **Antigravity Desktop App**, and **Node.js >= 22.13.0** (optional: `codex`, `hermes`, and `git` for cross-engine workers and worktree isolation).

### 1. Download the Release Bundle

Go to [Latest Release](https://github.com/Pegaiur/agy-overseer/releases/latest) and download **`agy-overseer-v<version>-win-local.zip`** and its matching **`.sha256`** file.

> Download the prebuilt `*-win-local.zip` asset — **not** GitHub's *Source code (zip)*.

### 2. Verify & Extract

Run in PowerShell to verify the SHA-256 checksum first, then extract after confirming both hashes match (replace `<version>` with your downloaded version, e.g. `4.4.0`):

```powershell
$zip = "agy-overseer-v<version>-win-local.zip"
(Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
Get-Content "$zip.sha256"
```

After confirming the SHA-256 hash matches the hash in the `.sha256` file, extract into your plugins folder (for a full automated verification script, see [INSTALL.md](./INSTALL.md)):

```powershell
$pluginsDir = Join-Path $env:USERPROFILE ".gemini\config\plugins"
New-Item -ItemType Directory -Force -Path $pluginsDir | Out-Null
Expand-Archive -Path $zip -DestinationPath $pluginsDir -Force
```

Make sure `%USERPROFILE%\.gemini\config\plugins\agy-overseer\plugin.json` exists directly inside `agy-overseer\`.

### 3. Enable & Try Your First Prompt

1. Open **Antigravity Desktop App** → **Installed** plugins and enable **AGY Overseer**.
2. Try a quick read-only check in chat:

   > "Open the Overseer board and show my workspace and available workers without running a task."

3. Ready to collaborate? Try prompts like:
   - *"Use OVSR to implement this fix and run an independent blind review before finishing."*
   - *"Use OVSR to ask two different models to compare migration options in parallel without seeing each other's answers."*
   - *"Use OVSR to do a read-only deep dive into why this module fails and summarize the root cause."*

Need upgrade/uninstall steps or custom worker/model routing? See [INSTALL.md](./INSTALL.md) and [workers-config.md](./plugin/skills/overseer/workers-config.md).

---

## Platform & Compatibility

- **Platform**: Verified end-to-end on **Windows with Antigravity Desktop**. macOS and Linux are not yet verified on live machines.
- **Optional Engines**: Works out of the box in AGY-only mode. **Codex** (`gpt-expert`) is ready as soon as the `codex` CLI is available on your machine. **Hermes Agent** is supported as a verified Windows worker once `hermes` CLI is installed and configured in [workers-config.md](./plugin/skills/overseer/workers-config.md) (via a slot override or custom preset; using Hermes as a standalone host coordinator is not yet live-verified).
- **UI Language**: The built-in live board and bundled prompts are currently **Chinese-first** (`zh-CN`). Community i18n contributions are welcome.
- **Self-Contained & Non-Intrusive**: Ships as a prebuilt static plugin with no runtime `npm` packages to install and never modifies your existing `~/.codex` or global Antigravity config.

---

## Docs & License

- **Users**: [Installation & Upgrade](./INSTALL.md) · [Worker & Model Configuration](./plugin/skills/overseer/workers-config.md) · [Changelog](./CHANGELOG.md)
- **Developers & Architecture**: [Engineering Contract](./docs/impl-contract.md) · [Host Capability Dossier](./docs/agy-api-dossier.md) · [Contributing](./CONTRIBUTING.md) · [Security Policy](./SECURITY.md)
- **License**: [MIT](./LICENSE) · [Third-Party Notices](./NOTICE)

*AGY Overseer is an independent, unofficial open-source project and is not affiliated with, endorsed by, or sponsored by Google (Antigravity / Gemini), OpenAI (Codex / GPT), Nous Research (Hermes Agent), or the Model Context Protocol maintainers.*

<!-- For coding agents: see AGENTS.md (development) or INSTALL.md (release installation) -->
