# Security Policy

## Supported Versions

Only the latest minor release line receives active fixes and security updates:

| Version | Supported |
|---|---|
| `4.2.x` | Yes |
| `4.0.x` – `4.1.x` | Upgrade to `4.2.x` |
| `< 4.0.0` | No |

---

## Trust Model & Security Boundaries

AGY Overseer (OVSR) is designed explicitly for a **single-user local desktop workstation** running **Antigravity Desktop App**. Understanding its intentional trust boundary helps distinguish real vulnerabilities from out-of-scope threat models.

### 1. Host-Delegated Permissions (Pure Concurrency Kernel)

- **Host harnesses own all permissions and approvals**: Directory access, file read/write permissions, tool execution, and shell command approvals are enforced entirely by your host harness (Antigravity Desktop, Codex, or Hermes Agent).
- OVSR intentionally does **not** maintain a duplicate permission engine, workspace allowlist, custom Windows ACL/DACL enforcement, or user identity gate. Its core job is concurrency governance and state truthfulness (SQLite single-writer locking, `requestId` idempotency, `BUSY` write-conflict detection, explicit user authorization before creating new Git worktrees, blind-review redaction before `broadcast`, and process-tree stop verification).

### 2. Local Sidecar HTTP IPC Architecture (Intentionally No Bearer Token)

To eliminate fragile desktop bootstrap tokens while defending against browser-based cross-origin attacks, the on-demand Sidecar HTTP IPC (`src/sidecar/ipc.mjs`) enforces:

- **Loopback-only binding & peer check**: Listens exclusively on `127.0.0.1` and rejects connections whose remote address is not `127.0.0.1` or `::ffff:127.0.0.1` (`403`).
- **Browser CSRF / CORS rejection**: Rejects any request carrying an `Origin` header (`403`).
- **DNS Rebinding protection**: Requires the `Host` header to match `127.0.0.1:<boundPort>` verbatim (`403`).
- **Instance rotation safety**: Validates `X-Overseer-Instance-Id` when supplied (`409 STALE_CONTROL`) to prevent cross-instance control races during Sidecar reloads.
- **No Bearer authentication by design**: Local IPC endpoints intentionally do **not** require a Bearer token. Consequently, **OVSR is not designed for multi-tenant systems, shared hosts, or isolation against untrusted local accounts/processes running on the same machine**. Any local non-browser process capable of connecting to `127.0.0.1:<port>` is within the same workstation trust boundary.

### 3. Minimal Non-Permission Safeguards

- **Recursion prevention**: Non-empty `AGY_OVERSEER_WORKER_ROLE` prevents spawned worker processes from recursively re-entering host orchestration tools.
- **Scoped inline peer tool**: Optional inline `peer-mcp` (`run-mcp.mjs --mode=peer`) exposes only the single read-only `ask_peer` tool bound to the active `runId` and an ephemeral `peerToken` for `/v1/peer-ask`, and never starts a Sidecar or exposes coordinator tools.

### 4. Credential Handling & Redaction Red Lines

- OVSR never reads, modifies, or prints `~/.codex/auth.json`, `~/.gemini/config/config.json`, raw API keys, or `ANTIGRAVITY_CSRF_TOKEN`.
- Worker child environments pass through a blacklist sanitizer (`src/platform/fs-security.mjs`, `buildWorkerEnv` / `shouldStripWorkerEnvKey`) that strips Antigravity host and plugin variables (`ANTIGRAVITY_*`, including `ANTIGRAVITY_CSRF_TOKEN` and `ANTIGRAVITY_LS_ADDRESS`, as well as `PLUGIN_*`) and replaces `AGY_OVERSEER_WORKER_ROLE` with the worker role marker before spawning child processes. User proxy, TLS certificate, toolchain, and external CLI/provider environment variables (such as `OPENAI_API_KEY` or `CODEX_API_KEY`, if present in the user's environment) are intentionally preserved so spawned worker CLIs can authenticate within the user's workstation environment.
- User-facing errors, probe reports, and diagnostic outputs (including `node scripts/live.mjs sidecar-logs`) pass through `redactSensitiveText` (`src/shared/primitives.mjs`). `sidecar-logs` additionally redacts sensitive structured JSON fields and sanitizes full log files before tail truncation, while folding user home directory prefixes (including percent-encoded `file:///` URIs) into `%USERPROFILE%`.

---

## Reporting a Vulnerability

**Please do not open public GitHub issues, pull requests, or discussions for suspected security vulnerabilities.**

Instead, submit a private report via **GitHub Security Advisories**:

- **Private Vulnerability Reporting**: https://github.com/Pegaiur/agy-overseer/security/advisories/new

### What to Include
- Affected AGY Overseer version, Node.js version, and OS / host harness details.
- Clear reproduction steps or a minimal proof of concept.
- Impact assessment within the documented single-user local workstation threat model (for example: secret/credential leakage, blind-review redaction bypass, browser-origin/DNS-rebinding bypass of IPC guards, path traversal outside declared worktree/scope boundaries, or release-bundle integrity bypass).
- **Redacted logs only**: Never include live API keys, `auth.json`, or raw `ANTIGRAVITY_CSRF_TOKEN` values in your report.

We aim to acknowledge reports promptly, validate the scope, and coordinate disclosure once a fix is ready.
