# Changelog

All notable changes to **Gemini Workspace Lite** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-12-28

### Added

- **Single-process Windows MCP host**: Replaces Docker Desktop with one Node.js (`>= 22.19`) process using built-in `node:sqlite` and a managed `cloudflared` tunnel child process.
- **Multi-workspace `Host` routing**: Supports primary `host` and optional `aliasHosts` routed behind a single local MCP port (`7676`), isolating SQLite state, `auth.json`, skills, and tasks per workspace.
- **16 Gemini-safe MCP tools**: Core tools (`read_file`, `write_file`, `edit_file`, `run_command`, `manage_task`), fast tools (`read_slices`, `quick_outline`, `batch_search`, `apply_edits`, `run_checks`), Code Mode VM (`execute`, `status`, `cancel`), and handoff tools (`resume_work`, `update_plan`, `save_handoff`).
- **Multi-account manual handoff & write lease**: Persistent task checklist, handoff summary, decisions, Git status snapshot, archived task history with restore support, readable OAuth `clientId` aliases, and account-scoped write leases (default 120s TTL) with manual console release.
- **Live subagent activity tracking**: Tracks active parallel MCP sessions inside a 45s sliding window with a 5s sweep timer.
- **Security hardening**:
  - Canonical `realpathSync` Path Jail blocking traversal, symlink/junction escapes, `~/.cloudflared`, `~/.ssh`, Lite `data/` root (including self-hosted workspaces), and sensitive `auth.json` files.
  - True `readOnly` mode blocking all mutating tools and disabling Code Mode.
  - Removed `fetch` from the Code Mode VM sandbox.
  - Loopback-only console enforcing `Host` / `Origin` CSRF validation (`403`) and optional `LITE_CONSOLE_AUTH=1` Cookie authentication.
  - Secret redaction across activity previews, diagnostics exports, and tunnel logs.
- **Zero-build web console (Lumen Atelier)**: Single-page HTML/CSS/ESM UI with real-time SSE events, responsive 1440px/390px layout, activity filtering, per-skill toggles, diagnostics JSON download, and inline SVG favicon.
- **Operational utilities**: Single-instance lock (`.lite.lock`), `scripts/setup-tunnel-slots.mjs` (`--dry-run` default), `scripts/install-shortcut.ps1`, `scripts/tray-launcher.ps1`, and `scripts/migrate-ws5.mjs`.
- **Standard open-source docs & test suite**: `README.md`, `README.en.md`, `DESIGN.md`, `SECURITY.md`, `CONTRIBUTING.md`, `THIRD_PARTY_NOTICES.md`, plus automated unit, security, and ops test suites (`node --test`).

### Verified

- Automated build (`tsc`) and `node --test` suites (unit, security, ops) passing with zero `ERR_ERL_CREATED_IN_REQUEST_HANDLER` warnings.
- Real-world end-to-end verification with two Google Gemini Web accounts sharing a single Cloudflare Tunnel hostname: multi-account OAuth coexistence, cross-day silent refresh-token rotation, cross-account `resume_work` / `update_plan` / `save_handoff` handoff, Path Jail rejection (sensitive path, absolute outside path, `..` traversal), read-only enforcement, and cross-account write-lease conflict/expiry/release.
