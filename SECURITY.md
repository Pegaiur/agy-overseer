# Security Policy

## Supported Versions

Only the latest minor release line receives active fixes and security updates:

| Version | Supported |
| :--- | :--- |
| `5.x` (latest minor) | Yes |
| `4.4.x` | Upgrade to latest `5.x` |
| `< 4.4.0` | No |

---

## Reporting a Vulnerability

**Please do not open public GitHub issues, pull requests, or discussions for suspected security vulnerabilities.**

Submit a private report via **GitHub Security Advisories**:

- **Private Vulnerability Reporting**: https://github.com/Pegaiur/agy-overseer/security/advisories/new

### What to Include
- Affected AGY Overseer version, Node.js version, and OS / host details.
- Clear reproduction steps or a minimal proof of concept.
- Impact assessment within the single-user local workstation threat model below (e.g. credential leakage, blind-review redaction bypass, browser-origin or DNS-rebinding bypass on local IPC, path traversal outside worktree/scope boundaries, or release-bundle integrity bypass).
- **Redacted logs only**: Never include live API keys, `auth.json`, or raw `ANTIGRAVITY_CSRF_TOKEN` values.

We aim to acknowledge reports promptly, validate scope, and coordinate disclosure once a fix is ready.

---

## Trust Model & Security Boundaries

AGY Overseer (OVSR) is designed for a **single-user local desktop workstation** running **Antigravity Desktop App**. Understanding its intentional trust boundary helps distinguish real vulnerabilities from out-of-scope threat models.

### 1. Host-Delegated Permissions (Pure Concurrency Kernel)

- **Host harnesses own all permissions and approvals**: Directory access, file read/write permissions, tool execution, and shell command approvals are enforced entirely by your host harness (Antigravity Desktop, Codex, or Hermes Agent).
- OVSR does **not** maintain a duplicate permission engine, workspace allowlist, custom Windows ACL/DACL layer, or user identity gate. Its core job is concurrency governance and state truthfulness: SQLite single-writer locking, idempotency, write-conflict detection (`BUSY`), explicit user approval before creating new Git worktrees, blind-review redaction before broadcast, and verified process-tree stopping.

### 2. Local Sidecar IPC (Intentionally No Bearer Token)

To avoid fragile desktop bootstrap tokens while blocking browser-based cross-origin attacks, the local Sidecar HTTP IPC enforces:

- **Loopback-only binding & peer validation**: Listens only on `127.0.0.1` and rejects non-loopback peer addresses.
- **Browser CSRF / CORS rejection**: Rejects any request carrying an `Origin` header.
- **DNS rebinding protection**: Requires the `Host` header to match the exact bound loopback host and port (`127.0.0.1:<port>`).
- **Instance & profile isolation guard**: On IPC requests, the Sidecar server checks any supplied `instanceId` / `profile` headers for mismatches, while the client validates `ipcMajor === 4` on responses to prevent cross-instance or cross-channel races.
- **No Bearer authentication by design**: Local IPC intentionally omits Bearer tokens. **OVSR is not designed for multi-tenant systems, shared hosts, or isolation against untrusted local processes/accounts on the same machine.** Any local non-browser process that can reach `127.0.0.1:<port>` sits inside the same workstation trust boundary.

### 3. Minimal Non-Permission Safeguards

- **Recursion prevention**: A non-empty worker role marker (`AGY_OVERSEER_WORKER_ROLE`) prevents spawned workers from recursively invoking host orchestration tools.
- **Scoped inline peer tool**: Optional inline peer mode (`--mode=peer`) exposes only the single read-only `ask_peer` tool bound to the active parent run and an ephemeral token, without starting a Sidecar or exposing coordinator tools.

### 4. Credential Handling & Redaction

- OVSR never reads, modifies, or prints `~/.codex/auth.json`, `~/.gemini/config/config.json`, raw API keys, or `ANTIGRAVITY_CSRF_TOKEN`.
- Before spawning worker child processes, OVSR strips Antigravity host and plugin environment variables (`ANTIGRAVITY_*`, `PLUGIN_*`) and injects the worker role marker. User proxy, TLS, toolchain, and external CLI/provider environment variables (such as `OPENAI_API_KEY` or `CODEX_API_KEY`, if configured by the user) are intentionally inherited so spawned CLIs can authenticate in the user's workstation environment.
- User-facing errors, probe outputs, and diagnostic health reports pass through sensitive-text redaction before truncation; release-archive verification scans all bundled text artifacts for local/home path leakage.
