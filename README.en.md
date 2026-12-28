# Gemini Workspace Lite

![License](https://img.shields.io/badge/License-MIT-green?style=flat-square)
![Version](https://img.shields.io/badge/Version-1.0.0-1f6b54?style=flat-square)
![Node](https://img.shields.io/badge/Node-%3E%3D22.19-339933?style=flat-square)
![Platform](https://img.shields.io/badge/Platform-Windows_11-0078d4?style=flat-square)
![Protocol](https://img.shields.io/badge/MCP-Streamable_HTTP_%2B_OAuth_2.1-f07a5a?style=flat-square)

[简体中文](README.md) · **English**

**Gemini Workspace Lite** is a lightweight, single-process Windows multi-workspace MCP host and manual multi-account handoff console for **Google Gemini Web Custom Connectors**.

It replaces heavy Docker Desktop setups with **one Node.js 24 process, single-port `Host`-based routing, and a zero-build web console**, adding **shared SQLite task handoff, account-scoped write leases, a canonical Path Jail, and true Read-Only mode** so multiple Gemini subscription accounts can safely continue work on the same local repository.

> **Compliance Boundary**: This project connects exclusively via official Gemini Web Custom Connectors (Streamable HTTP + OAuth 2.1) and Cloudflare Named Tunnels. **No Gemini API keys, no reverse engineering, no cookie scraping, no browser automation, and no automatic account switching.**

---

## Key Features

- **Single Process, Zero Docker**: Runs on Node.js (`>= 22.19 < 27`, built-in `node:sqlite`) with a single managed `cloudflared` tunnel child process.
- **Single-Port Host Routing**: Multiplexes unlimited workspaces behind `127.0.0.1:7676` by matching `Host` and optional `aliasHosts`. Starting, stopping, or editing a workspace never restarts `cloudflared`.
- **16 Gemini-Safe MCP Tools**:
  - Core (5): `read_file`, `write_file`, `edit_file`, `run_command`, `manage_task`
  - Fast Tools (5): `read_slices`, `quick_outline`, `batch_search`, `apply_edits`, `run_checks`
  - Code Mode VM (3): `execute`, `status`, `cancel` (`fetch` disabled; auto-disabled in read-only mode)
  - Handoff (3): `resume_work`, `update_plan`, `save_handoff`
- **Multi-Account Manual Handoff**: Shared SQLite task checklist, handoff summary, decisions, Git status snapshot, and recent tool activity survive restarts, token rotations, and account switches.
- **Live Subagent Tracking**: 45-second activity window accurately tracks active MCP sessions spawned by parallel Gemini Task subagents and decays cleanly to `0`.
- **Zero-Build Web Console (`127.0.0.1:17890`)**: Real-time SSE updates, task archiving & restoration, activity filtering, skill toggles, alias management, diagnostics export (secret-redacted), and one-click resume prompt generation.

---

## Architecture

```mermaid
flowchart LR
  A["Gemini Web<br/>(Account A / Account B)"] -->|"Streamable HTTP<br/>+ OAuth 2.1"| B["Cloudflare Named Tunnel<br/>(ws5.example.com)"]
  B -->|"Host routing"| C["MCP Gateway<br/>(127.0.0.1:7676)"]
  C --> D["Workspace Runtime A<br/>(SQLite + auth.json)"]
  C --> E["Workspace Runtime B<br/>(SQLite + auth.json)"]
  F["Local Console<br/>(127.0.0.1:17890)"] <-->|"HTTP API + SSE"| C
```

Each workspace has isolated `data/workspaces/<id>/auth.json`, `gemini-workspace.sqlite`, skill discovery state, write lease, and handoff history.

---

## Security Model

1. **Path Jail** (enabled by default): Canonicalizes paths with `realpathSync` to block traversal and symlink/junction escapes; denies `~/.cloudflared`, `~/.ssh`, Lite's `data/` directory, and sensitive `auth.json` files; enforces read-only access on skill directories.
2. **Read-Only Mode**: Blocks `write_file`, `edit_file`, `apply_edits`, `run_command`, `run_checks`, and `execute`, and disables Code Mode.
3. **OAuth 2.1 & Account-Scoped Write Lease**: Public gateway exposes only `/mcp`, OAuth endpoints, and `/healthz` (never `/web` or the local console). Write leases are scoped per OAuth `clientId` (default 120s TTL) so parallel subagents from the same account share access while a second account is blocked until expiry or manual release in the console.
4. **Loopback Console Protection**: Binds only to `127.0.0.1`, enforces `Host` and `Origin` checks against DNS rebinding and CSRF (`403`), and supports optional `LITE_CONSOLE_AUTH=1` one-time terminal token authentication (`HttpOnly; SameSite=Strict`).
5. **Secret Redaction**: Automatically redacts bearer tokens, private key blocks, `ownerToken`, and `refresh_token` fields from logs, activity previews, and diagnostic exports.

See [SECURITY.md](SECURITY.md) for details.

---

## Quick Start

### Prerequisites

- Windows 11
- Node.js `>= 22.19 < 27` (Node 24 recommended)
- `pnpm` (recommended) or `npm`
- [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) with a domain managed on Cloudflare (use **first-level subdomains** like `ws5.example.com` for free Universal SSL)

### 1. Install, Build & Test

```powershell
git clone https://github.com/fufu223/gemini-workspace-lite.git
cd gemini-workspace-lite

pnpm install --frozen-lockfile
pnpm run build
pnpm test
```

If your default `node` on `PATH` is older than `22.19`, create a gitignored `.lite-env.bat` in the repository root and [start.bat](start.bat) will load it automatically:

```bat
@echo off
set "NODE_EXE=C:\path\to\node24\node.exe"
```

### 2. Configure Cloudflare Named Tunnel

Create `%USERPROFILE%\.cloudflared\gemini-workspace.yml`:

```yaml
tunnel: <your-tunnel-name-or-id>
credentials-file: C:/Users/<USER>/.cloudflared/<tunnel-id>.json

ingress:
  - hostname: ws5.example.com
    service: http://127.0.0.1:7676
  - service: http_status:404
```

### 3. Run & Connect

1. Run [start.bat](start.bat) (or `pnpm start`) to open `http://127.0.0.1:17890`.
2. Add a workspace (name, local absolute path, first-level subdomain such as `ws5.example.com`), then start both the workspace and tunnel.
3. Verify `https://ws5.example.com/healthz` returns `{"ok":true,...,"toolsCount":16}`.
4. In Gemini Web Custom Connectors, add `https://ws5.example.com/mcp`, copy the **Owner password** from your local console, and authorize within ~1 minute to avoid Google OAuth session expiry.

---

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `LITE_MCP_PORT` | `7676` | Shared MCP gateway port (avoid Windows DoSvc port `7680`) |
| `LITE_CONSOLE_PORT` | `17890` | Local console HTTP / SSE port (loopback only) |
| `LITE_DATA_DIR` | `./data` | Persistent runtime data directory |
| `LITE_CONSOLE_AUTH` | unset | Set to `1` to require a one-time terminal token for console access |

---

## Documentation

- [DESIGN.md](DESIGN.md) — UI & interaction design contract (Lumen Atelier)
- [SECURITY.md](SECURITY.md) — Security model & disclosure policy
- [CONTRIBUTING.md](CONTRIBUTING.md) — Development & PR guidelines
- [CHANGELOG.md](CHANGELOG.md) — Release history
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) — Upstream & dependency attributions
- [LICENSE](LICENSE) — MIT License
