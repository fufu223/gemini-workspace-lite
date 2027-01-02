# Gemini Workspace Lite

![License](https://img.shields.io/badge/License-MIT-green?style=flat-square)
![Version](https://img.shields.io/badge/Version-1.0.0-1f6b54?style=flat-square)
![Node](https://img.shields.io/badge/Node-%3E%3D22.19-339933?style=flat-square)
![Platform](https://img.shields.io/badge/Platform-Windows_11-0078d4?style=flat-square)
![Protocol](https://img.shields.io/badge/MCP-Streamable_HTTP_%2B_OAuth_2.1-f07a5a?style=flat-square)

[简体中文](README.md) · **English**

**Give Google Gemini Web direct access to your local files and shell so it can build real software—and let multiple Task subagents work in parallel.**

Gemini Workspace Lite is a lightweight MCP host and multi-workspace console running locally on Windows 11. Through **Google Gemini Web's official Custom Connectors**, it lets Gemini Web read and edit files in your local repositories, search code, and run commands and tests—so Gemini Web does more than suggest changes: it actually develops against your codebase. In Gemini Task mode, multiple cloud subagents can each open an independent MCP session and call the same local workspace concurrently. Shared SQLite state preserves task progress, plans, handoff summaries, and background jobs, so different Google accounts can also manually pick up the same work.

It is also built for developers who need a low-overhead local MCP service for several repositories, fine-grained access boundaries, and handoff between Google accounts.

> **Compliance boundary**: This project connects exclusively through official Gemini Web Custom Connectors (Streamable HTTP + OAuth 2.1) and Cloudflare Named Tunnels. **No Gemini API keys, no reverse engineering, no cookie scraping, no browser automation, and no automatic account switching.** Chat history stored in Gemini accounts is never read, migrated, or shared.

## Table of Contents

- [Features](#features)
- [Architecture](#architecture)
- [Requirements](#requirements)
- [Installation and Startup](#installation-and-startup)
- [Connect to Gemini Web](#connect-to-gemini-web)
- [Usage](#usage)
- [Deployment and Docker Migration](#deployment-and-docker-migration)
- [MCP Tools](#mcp-tools)
- [Security Model](#security-model)
- [Environment Variables](#environment-variables)
- [Operational Scripts](#operational-scripts)
- [FAQ](#faq)
- [Documentation](#documentation)
- [Contributing and License](#contributing-and-license)

## Features

- **Gemini Web, wired directly into your local workspace**: Through an official Custom Connector, Gemini Web can actually read files in your local repositories, search and edit code, and run commands and tests—turning suggestions into working changes.
- **Native support for parallel subagents**: Gemini Task mode can spawn multiple cloud subagents at once; each gets its own MCP session, background jobs, and notification queue, so concurrent calls to one workspace never collide. Write leases are scoped by OAuth `clientId`, so parallel subagents under the same account share write access.
- **Manual multi-account handoff**: `resume_work`, `update_plan`, and `save_handoff` read and write one workspace's SQLite state. The console generates a resume prompt with one click, so a second account can continue from the plan, handoff summary, Git snapshot, and recent failures.
- **Single process, no Docker dependency**: One Node.js process hosts the MCP gateway and local console and manages one `cloudflared` child process. It uses built-in `node:sqlite` and needs no WSL, Electron shell, or external database.
- **Multiple workspaces on one port**: Every workspace shares `127.0.0.1:7676` and is routed by the request `Host` header plus optional `aliasHosts`. Adding, editing, starting, or stopping a workspace never restarts the tunnel.
- **Complete MCP toolset**: 16 Gemini-safe tools covering file editing, command execution, cross-session background jobs, batch reading/editing/checks, Code Mode, and task handoff.
- **Real-time local console (Codex-style stream & on-demand inspector)**: A zero-build native single-page app using SSE with `rAF` coalescing and in-place DOM patching to prevent flicker or animation resets. Paired with the optional read-only browser mirror extension (`extension/`), each turn isolates its own thinking, tool calls, and deliverables: active turns stream live with warm wave-dot indicators and automatically collapse into a single `Worked Xm >` summary once completed, with an on-demand right inspector for explicit subagents and lossless sandboxed HTML / Markdown / code / Diff previews.
- **Configurable security boundaries**: Path Jail, read-only mode, OAuth `clientId`-scoped write leases, console Host/Origin validation, and redaction for logs and diagnostics.
- **Windows-ready operations**: `start.bat`, a single-instance lock, tunnel slot helper, desktop shortcut and tray scripts, and a migration helper for existing Docker data.

## Architecture

```mermaid
flowchart LR
  A["Gemini Web<br/>(Account A / Account B)"] -->|"Streamable HTTP<br/>+ OAuth 2.1"| B["Cloudflare Named Tunnel<br/>(ws5.example.com)"]
  B -->|"Host routing"| C["MCP Gateway<br/>(127.0.0.1:7676)"]
  C --> D["Workspace Runtime A<br/>(SQLite + auth.json)"]
  C --> E["Workspace Runtime B<br/>(SQLite + auth.json)"]
  F["Local Console<br/>(127.0.0.1:17890)"] <-->|"HTTP API + SSE"| C
```

- **MCP gateway**: exposes only `/mcp`, OAuth 2.1 endpoints, and `/healthz`. Each workspace is an isolated runtime with its own `auth.json`, `gemini-workspace.sqlite`, skills, handoff state, and write lease.
- **Local console**: bound only to `127.0.0.1:17890` and never routed through the public tunnel. The frontend is plain HTML / CSS / ESM with no build step and no external CDN.
- **Cloudflare Tunnel**: one Named Tunnel serves multiple first-level subdomains; every ingress rule forwards to the same `http://127.0.0.1:7676`.
- **Data directory**: defaults to `data/` inside the repository (override with `LITE_DATA_DIR`) and never writes into the managed Git repositories.

## Requirements

| Component | Requirement |
|---|---|
| Operating system | Windows 11 (other platforms have not been fully tested) |
| Node.js | `>= 22.19 < 27`; Node 24 recommended (uses built-in `node:sqlite`) |
| Package manager | `pnpm` (recommended) or `npm` |
| Public tunnel | [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) and a domain managed by Cloudflare |
| Browser | A current desktop browser with SSE support (latest Chrome or Edge recommended) |

> If the default `node` on `PATH` is older than 22.19, create a gitignored `.lite-env.bat` in the repository root with the path to Node 24. `start.bat` loads it automatically:
>
> ```bat
> @echo off
> set "NODE_EXE=C:\path\to\node24\node.exe"
> ```

## Installation and Startup

### 1. Clone, build, and test

```powershell
git clone https://github.com/fufu223/gemini-workspace-lite.git
cd gemini-workspace-lite

pnpm install --frozen-lockfile
pnpm run build
pnpm test
```

Expected result: the build succeeds and all tests pass (currently 31 tests covering end-to-end flows, browser mirror sync, subagent isolation, security boundaries, and operational scripts).

### 2. Configure a Cloudflare Named Tunnel

After creating a Named Tunnel for a domain you manage, edit `%USERPROFILE%\.cloudflared\gemini-workspace.yml` and replace the placeholders with your tunnel name or ID, credentials file, and first-level subdomain:

```yaml
tunnel: <your-tunnel-name-or-id>
credentials-file: C:/Users/<USER>/.cloudflared/<tunnel-id>.json

ingress:
  - hostname: ws5.example.com
    service: http://127.0.0.1:7676
  - service: http_status:404
```

> With Cloudflare's free Universal SSL, use first-level subdomains such as `ws5.example.com`, not second-level wildcards like `*.lite.example.com`. Before adding workspaces, preview the optional `ws6`–`ws10` slots with `node scripts/setup-tunnel-slots.mjs --domain example.com --dry-run`.

### 3. Start the console

- **Option A**: double-click [start.bat](start.bat). It waits for the console and opens `http://127.0.0.1:17890` in your browser.
- **Option B**: run `pnpm start` from the repository root.

For a first local check, Cloudflare is optional:

1. Click **+ Add** to create a workspace with a name, a local absolute path, and a primary subdomain (for example `ws5.example.com`).
2. Enable Path Jail, read-only mode, or Code Mode as needed. Advanced options include alias subdomains (`aliasHosts`), additional skill directories, and the write-lease TTL.
3. Start the workspace, then click the tunnel capsule in the top bar to start `cloudflared` from the **Tunnel** tab.
4. Open `https://ws5.example.com/healthz` and confirm it returns `{"ok":true,...,"toolsCount":16}`.

## Connect to Gemini Web

1. Open Gemini Web and go to **Customize → Apps → + Custom** (wording may vary by locale).
2. Enter the MCP URL: `https://ws5.example.com/mcp`, acknowledge the warning, and click Connect.
3. On the `Connect Gemini Workspace` OAuth page, paste the **Owner password** copied from the local console and submit.
   - Copy the password in the console first; Google's OAuth session may expire after about one minute. If it times out, start the connection again.
4. Once authorized, create a task conversation in Gemini Web and use the connector. Multiple Google accounts can authorize the same MCP URL separately.

> If an existing connector does not show the new `update_plan` tool after upgrading to v1.0.0, refresh or reconnect it once in Gemini's custom connector settings.

## Usage

### Local console

The console provides:

- Workspace status, active MCP sessions, task progress, and handoff summaries.
- Start / stop / edit / delete workspaces, alias subdomains, read-only mode, Code Mode, and skill directories.
- One-click copy of the MCP URL, Owner password, and resume prompt. The Owner password is masked by default and can be revealed before copying.
- Codex-style per-turn activity stream: active turns expand thinking and tool steps live (with GPU wave-dot indicators and in-place DOM patching), then automatically fold into a compact `Worked Xm >` toggle on completion so the final answer stays in focus.
- Per-turn deliverable cards appear only when files are actually created/edited in that turn (or explicitly emitted as deliverables), opening on demand in the right inspector with lossless HTML sandbox, Markdown, code, and Diff previews; explicit subagent threads appear in the same inspector without false positives from rotating MCP sessions.
- Optional local read-only browser mirror extension (`extension/`, passive DOM read only, never touches cookies) to stream Gemini Web thoughts and answers with automatic end-of-turn settlement.
- Archiving the current task into history and restoring an archived task later.
- Per-`clientId` account aliases and manual release of the current write lease.
- Tunnel start / stop, recent tunnel logs, and **Stop All and Exit** to shut everything down together.

### Manual multi-account handoff

1. Authorize both Google accounts against the same workspace connector URL (the same MCP address is fine).
2. When account A runs a task, the model can call `update_plan` to track todos and `save_handoff` before finishing. Even if it does not save a handoff, the server keeps tool activity, Git snapshots, and background job records automatically.
3. Switch to account B and paste the console's **Copy Resume Prompt** into a new task conversation. The prompt only names `resume_work`, `update_plan`, and `save_handoff` and contains no credentials.
4. Account B calls `resume_work` to read the shared handoff, plan, Git snapshot, recent failed commands, and activity for that workspace.
5. Write leases default to 120 seconds and are scoped by OAuth `clientId`: parallel subagents under the same account share access, while a simultaneous write from another account is blocked until expiry or until you release it in the console.

> What is shared is local workspace state — not chat history, message context, or hidden reasoning from a Google account.

## Deployment and Docker Migration

The default Lite deployment is the **local Node process plus managed `cloudflared` child process** described above and is recommended for everyday use. The comparison below and the migration helper are kept for users with an existing Docker Desktop setup.

### Comparison with Docker Desktop deployment

| Aspect | Native local deployment (Lite default) | Docker Desktop deployment (legacy compatible option) |
|---|---|---|
| Runtime shape | One Node process plus one managed `cloudflared` child | Docker Desktop + WSL2 + container process |
| Multiple workspaces | One port routed by `Host` / `aliasHosts`; no tunnel restart on start/stop | Typically one container, port, and ingress entry per workspace |
| State persistence | SQLite and `auth.json` under `data/workspaces/<id>/` | Bind-mounted volumes into the container |
| Resource overhead | Much lower than a full Docker Desktop setup; exact usage depends on workspace activity and cloudflared | About 1.5 GB observed on the original development machine (varies by image, WSL, and containers) |
| Install and upgrade | `pnpm install && pnpm run build`, then launch with `start.bat` | Maintain Dockerfile, Compose, image rebuilds, and container lifecycle |
| Console | Built-in zero-build local console with SSE | Basic activity page bundled with the upstream image; Lite features are unavailable |

Docker remains a compatibility/fallback option for existing environments. New installations do not need Docker Desktop or WSL.

### Migrate an existing Docker workspace

[scripts/migrate-ws5.mjs](scripts/migrate-ws5.mjs) copies `gemini-workspace.sqlite` (including WAL/SHM) and `auth.json` from the old Docker project into a Lite workspace directory:

```powershell
# 1. Stop the old Docker container first to avoid SQLite WAL inconsistency
# 2. Copy the old data into the Lite workspace directory
node scripts/migrate-ws5.mjs --from D:\path\to\gemini-workspace-docker --to .\data\workspaces\ws5
```

Migration notes:

- The script checks whether local port `7676` is still listening and refuses to copy while the old container is running. Use `--force` only if you accept the consistency risk.
- The script never reads or prints credentials or tokens; migrated files keep local sensitive permissions.
- To keep the existing connector authorization, keep the workspace's public URL unchanged (for example `https://ws5.example.com`), then add the workspace in the Lite console with the same subdomain and path and start it.
- Do not run the Docker container and a Lite instance with the same local port and public subdomain at the same time.

## MCP Tools

There are **16** Gemini-safe MCP tools:

| Group | Count | Tools | Purpose |
|---|---:|---|---|
| Core workspace tools | 5 | `read_file`, `write_file`, `edit_file`, `run_command`, `manage_task` | File read/write/edit, command execution, and cross-session background job management |
| Fast read and check | 5 | `read_slices`, `quick_outline`, `batch_search`, `apply_edits`, `run_checks` | Large-file slices, symbol outlines, batch search, fuzzy edits, and checks |
| Code Mode VM | 3 | `execute`, `status`, `cancel` | Node VM batch orchestration; `fetch` is removed and read-only mode disables it automatically |
| Handoff tools | 3 | `resume_work`, `update_plan`, `save_handoff` | Cross-session/account recovery, plan updates, and handoff archival |

## Security Model

1. **Path Jail (enabled by default)**: canonicalizes paths with `realpathSync` and blocks `..` traversal and symlink/Junction escapes. It denies `~/.cloudflared`, `~/.ssh`, Lite's `data/` directory, and sensitive `auth.json` files, and enforces read-only access on skill directories.
2. **Read-only mode (`readOnly`)**: blocks `write_file`, `edit_file`, `apply_edits`, `run_command`, `run_checks`, and `execute`, and automatically disables Code Mode.
3. **OAuth 2.1 and account-scoped write lease**: the public gateway exposes only `/mcp`, OAuth metadata, and `/healthz`; the local console and `/web` are never exposed. Leases default to 120 seconds and are scoped per `clientId`; the console can release the current lease manually.
4. **Local console protection**: listens only on `127.0.0.1`, validates `Host` / `Origin` against DNS rebinding and CSRF, and optionally enables one-time terminal-token login with `LITE_CONSOLE_AUTH=1` (`HttpOnly; SameSite=Strict` cookie).
5. **Secret redaction**: activity streams, logs, tunnel logs, and redacted diagnostic exports strip bearer tokens, private-key blocks, `ownerToken`, `refresh_token`, and similar fields.

See [SECURITY.md](SECURITY.md) for the full threat boundary and vulnerability reporting process.

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `LITE_MCP_PORT` | `7676` | Shared MCP gateway port; on Windows avoid the reserved port `7680` |
| `LITE_CONSOLE_PORT` | `17890` | Local console HTTP / SSE port (loopback only) |
| `LITE_DATA_DIR` | `./data` | Persistent runtime data directory (contains `workspaces.json`, SQLite, and `auth.json`) |
| `LITE_CONSOLE_AUTH` | unset | Set to `1` to require a one-time terminal token for console access |

## Operational Scripts

| Script | Example | Description |
|---|---|---|
| [scripts/setup-tunnel-slots.mjs](scripts/setup-tunnel-slots.mjs) | `node scripts/setup-tunnel-slots.mjs --domain example.com --dry-run` | Preview or add `ws6`–`ws10.<domain>` tunnel slots. `--apply` creates a `.bak` backup first and refuses to modify reserved `ws1`–`ws4` slots |
| [scripts/install-shortcut.ps1](scripts/install-shortcut.ps1) | `powershell -File scripts/install-shortcut.ps1` | Create a desktop launch shortcut; manage startup with `-AutoStart` / `-RemoveAutoStart` |
| [scripts/tray-launcher.ps1](scripts/tray-launcher.ps1) | `powershell -File scripts/tray-launcher.ps1` | Launch a Windows system-tray menu (open console / stop all and exit) |
| [scripts/migrate-ws5.mjs](scripts/migrate-ws5.mjs) | `node scripts/migrate-ws5.mjs --from <dockerRoot> --to ./data/workspaces/ws5` | Copy SQLite and `auth.json` from the old Docker layout; stop the old container first |

## FAQ

**Do I have to install Docker?**  
No. Docker Desktop is only a compatibility option for old environments. The default deployment needs only Node.js, pnpm, and `cloudflared`.

**Why not use port 7680?**  
On Windows 11, `7680` may fall in a system-reserved range (WinNAT / DoSvc) and fail to bind. The shared MCP gateway defaults to `7676`.

**The console will not open, or a port is already in use.**  
Make sure no other Lite instance is using `LITE_CONSOLE_PORT` / `LITE_MCP_PORT`. Lite uses a single-instance lock; a duplicate launch prints the existing PID and console URL and exits.

**Gemini does not show new tools after an upgrade.**  
Custom connectors may cache their tool list. Refresh or re-authorize the connector once in Gemini's custom connector settings.

**Does account B need to import account A's chat history?**  
No, and that history cannot be migrated. Paste the resume prompt generated by the console into a new task conversation under account B, and it calls `resume_work` to read the local shared state.

**Why is account B blocked by a write lease?**  
The lease is scoped by OAuth `clientId` and defaults to 120 seconds. Wait for it to expire, or click the write-lease capsule in the console to release it manually before continuing.

## Documentation

- [DESIGN.md](DESIGN.md) — UI and interaction design contract (Lumen Atelier)
- [SECURITY.md](SECURITY.md) — Security model, sensitive files, and vulnerability reporting
- [CONTRIBUTING.md](CONTRIBUTING.md) — Development, testing, and commit guidelines
- [CHANGELOG.md](CHANGELOG.md) — Release history
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) — Upstream and third-party attributions

## Contributing and License

Issues and improvement suggestions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. Report security issues privately as described in [SECURITY.md](SECURITY.md); do not paste credentials or exploit details into a public issue.

This project builds on and references the following open-source projects; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for full attribution:

- [cunninghamcard-bit/gemini-workspace](https://github.com/cunninghamcard-bit/gemini-workspace)
- [INK-Q/agy-fast](https://github.com/INK-Q/agy-fast)
- [@waishnav/devspace](https://www.npmjs.com/package/@waishnav/devspace)

Licensed under the [MIT License](LICENSE).
