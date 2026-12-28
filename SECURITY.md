# Security Policy

## Supported Versions

| Version | Supported |
|---|---|
| `1.0.x` | Yes |
| `< 1.0.0` | No |

## Security Architecture

Gemini Workspace Lite is designed for single-owner local Windows workstations bridged to Google Gemini Web via Cloudflare Named Tunnels:

1. **Gateway Isolation**: The public-facing MCP gateway (`127.0.0.1:7676`) exposes only `/mcp`, OAuth 2.1 endpoints, and `/healthz`. The local console (`127.0.0.1:17890`) is never routed through the tunnel and `/web` returns `404` on the gateway.
2. **Path Jail (default on)**: Canonicalizes file paths via `realpathSync` to defend against `..` traversal and symlink/junction escapes. Always denies `~/.cloudflared`, `~/.ssh`, Lite's `data/` directory (including self-hosted workspaces), and sensitive `auth.json` files. Discovered skill directories are read-only.
3. **Read-Only Mode**: When enabled per workspace, blocks `write_file`, `edit_file`, `apply_edits`, `run_command`, `run_checks`, and `execute`, and disables the Code Mode VM.
4. **Code Mode Sandbox**: Executes orchestration snippets inside a Node VM context with `fetch` removed.
5. **Console CSRF & Optional Token Auth**: Validates loopback `Host` and `Origin` headers (`403` on mismatch). Setting `LITE_CONSOLE_AUTH=1` enforces a per-startup random token delivered via terminal banner only (`HttpOnly; SameSite=Strict` session cookie).
6. **Secret Redaction**: Automatically redacts bearer tokens, private key blocks, `ownerToken`, `refresh_token`, and similar sensitive keys in logs, activity previews, and diagnostic exports.

## Sensitive Files (Never Commit or Share)

- `data/workspaces.json`
- `data/workspaces/*/auth.json`
- `data/workspaces/*/gemini-workspace.sqlite*`
- `.lite-env.bat`
- `%USERPROFILE%\.cloudflared\*.json` and `cert.pem`
- `*.log`

## Reporting a Vulnerability

Please **do not** open a public GitHub issue containing exploit payloads, credentials, or private paths.

Instead, report suspected security issues privately via [GitHub Security Advisories](https://github.com/fufu223/gemini-workspace-lite/security/advisories/new) with reproduction steps, affected version, and impact assessment.
