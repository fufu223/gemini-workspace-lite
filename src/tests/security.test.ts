import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { createConsoleServer } from "../console/console-server.js";
import { assertPathAllowed, buildDefaultDeniedPaths, type PathJailPolicy } from "../engine/path-jail.js";
import { redactSecrets } from "../engine/sanitize.js";
import { ConfigStore } from "../runtime/config-store.js";
import { McpGateway } from "../runtime/mcp-gateway.js";
import { TunnelManager } from "../runtime/tunnel-manager.js";

function httpReq(
  port: number,
  options: {
    method?: string;
    path: string;
    host?: string;
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: options.path,
        headers: {
          ...(options.host ? { host: options.host } : {}),
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function parseMcpBody(body: string, contentType: string | undefined): Record<string, unknown> {
  if (contentType?.includes("text/event-stream")) {
    const lines = body.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (lines[i]!.startsWith("data:")) return JSON.parse(lines[i]!.slice(5).trim()) as Record<string, unknown>;
    }
  }
  return JSON.parse(body) as Record<string, unknown>;
}

async function authClient(mcpPort: number, host: string, ownerToken: string, name: string) {
  const resource = `https://${host}/mcp`;
  const redirectUri = "https://gemini.google.com/oauth/callback";
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");

  const reg = await httpReq(mcpPort, {
    method: "POST",
    path: "/register",
    host,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: name,
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  assert.equal(reg.status, 201);
  const clientId = (JSON.parse(reg.body) as { client_id: string }).client_id;

  const auth = await httpReq(mcpPort, {
    method: "POST",
    path: "/authorize",
    host,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: "gemini-workspace",
      state: "s",
      resource,
      owner_token: ownerToken,
    }).toString(),
  });
  assert.equal(auth.status, 302);
  const code = new URL(String(auth.headers.location)).searchParams.get("code")!;

  const tok = await httpReq(mcpPort, {
    method: "POST",
    path: "/token",
    host,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier,
      resource,
    }).toString(),
  });
  assert.equal(tok.status, 200);
  return {
    clientId,
    accessToken: (JSON.parse(tok.body) as { access_token: string }).access_token,
  };
}

async function rpc(
  mcpPort: number,
  host: string,
  token: string,
  payload: Record<string, unknown>,
  sessionId?: string,
) {
  const res = await httpReq(mcpPort, {
    method: "POST",
    path: "/mcp",
    host,
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    },
    body: JSON.stringify(payload),
  });
  return {
    status: res.status,
    sessionId: (res.headers["mcp-session-id"] as string | undefined) ?? sessionId,
    json: parseMcpBody(res.body, res.headers["content-type"]),
  };
}

describe("Gemini Workspace Lite v1.0.0 security & isolation", () => {
  let rootDir = "";
  let wsDir = "";
  let outsideDir = "";
  let skillDir = "";
  let dataDir = "";

  before(() => {
    rootDir = mkdtempSync(join(tmpdir(), "gw-lite-sec-"));
    wsDir = join(rootDir, "workspace");
    outsideDir = join(rootDir, "outside");
    skillDir = join(rootDir, "skills");
    dataDir = join(rootDir, "data");
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(wsDir, "ok.txt"), "inside\n", "utf8");
    writeFileSync(join(outsideDir, "secret.txt"), "nope\n", "utf8");
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: demo\ndescription: demo\n---\nbody\n", "utf8");
  });

  after(() => {
    if (rootDir) rmSync(rootDir, { recursive: true, force: true });
  });

  it("enforces path jail boundaries, denied dirs, skill read-only, and symlink escapes", () => {
    const policy: PathJailPolicy = {
      enabled: true,
      workspaceRoot: wsDir,
      readOnlyDirs: [skillDir],
      deniedPaths: buildDefaultDeniedPaths([dataDir]),
    };

    // Allowed inside workspace
    assert.ok(assertPathAllowed(join(wsDir, "ok.txt"), "read", policy));
    assert.ok(assertPathAllowed(join(wsDir, "new-dir", "new.txt"), "write", policy));

    // Skill dir allowed read-only, denied write
    assert.ok(assertPathAllowed(join(skillDir, "SKILL.md"), "read", policy));
    assert.throws(() => assertPathAllowed(join(skillDir, "SKILL.md"), "write", policy));

    // Traversal and outside blocked
    assert.throws(() => assertPathAllowed(join(wsDir, "..", "outside", "secret.txt"), "read", policy));
    assert.throws(() => assertPathAllowed(join(outsideDir, "secret.txt"), "read", policy));
    assert.throws(() => assertPathAllowed(join(homedir(), ".cloudflared", "cert.pem"), "read", policy));
    assert.throws(() => assertPathAllowed(join(dataDir, "workspaces", "ws5", "auth.json"), "read", policy));

    // Self-hosted workspace: dataDir sitting inside workspaceRoot must still be denied
    const nestedDataDir = join(wsDir, "lite-app", "data");
    mkdirSync(join(nestedDataDir, "workspaces", "ws1"), { recursive: true });
    writeFileSync(join(nestedDataDir, "workspaces.json"), "{}\n", "utf8");
    writeFileSync(join(nestedDataDir, "workspaces", "ws1", "auth.json"), "{}\n", "utf8");
    const selfHostedPolicy: PathJailPolicy = {
      enabled: true,
      workspaceRoot: wsDir,
      readOnlyDirs: [],
      deniedPaths: buildDefaultDeniedPaths([
        join(nestedDataDir, "workspaces", "ws1"),
        join(nestedDataDir, "workspaces"),
        nestedDataDir,
      ]),
    };
    assert.throws(() => assertPathAllowed(join(nestedDataDir, "workspaces.json"), "read", selfHostedPolicy));
    assert.throws(() => assertPathAllowed(join(nestedDataDir, "workspaces", "ws1", "auth.json"), "read", selfHostedPolicy));

    // Symlink/junction escape blocked if OS permits creating symlink/junction
    const linkPath = join(wsDir, "escape-link");
    try {
      symlinkSync(outsideDir, linkPath, process.platform === "win32" ? "junction" : "dir");
      assert.throws(() => assertPathAllowed(join(linkPath, "secret.txt"), "read", policy));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EPERM" && code !== "EACCES") throw err;
    }
  });

  it("redacts Bearer tokens, PEM blocks, and ownerToken fields", () => {
    const raw = [
      'Authorization: Bearer super-secret-jwt-123456',
      '{"ownerToken":"abcdef1234567890","nested":{"refresh_token":"xyz987654321"}}',
      "-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----",
    ].join("\n");
    const clean = redactSecrets(raw);
    assert.ok(!clean.includes("super-secret-jwt-123456"));
    assert.ok(!clean.includes("abcdef1234567890"));
    assert.ok(!clean.includes("xyz987654321"));
    assert.ok(!clean.includes("MIIE..."));
    assert.ok(clean.includes("[REDACTED]"));
    assert.ok(clean.includes("[REDACTED_PRIVATE_KEY]"));
  });

  it("enforces true read-only mode, removes fetch from code mode, and enforces clientId write lease", async () => {
    const configStore = new ConfigStore(dataDir);
    const existing = configStore.listWorkspaces();
    const roCfg = existing.length > 0
      ? configStore.updateWorkspace(existing[0]!.id, {
          name: "ro-ws",
          path: wsDir,
          host: "ro.example.com",
          readOnly: true,
          pathJail: true,
          codeMode: true,
        })
      : configStore.addWorkspace({
          name: "ro-ws",
          path: wsDir,
          host: "ro.example.com",
          readOnly: true,
          pathJail: true,
          codeMode: true,
        });

    const rwDir = join(rootDir, "rw-workspace");
    mkdirSync(rwDir, { recursive: true });
    writeFileSync(join(rwDir, "note.txt"), "start\n", "utf8");
    const rwCfg = configStore.addWorkspace({
      name: "rw-ws",
      path: rwDir,
      host: "rw.example.com",
      readOnly: false,
      pathJail: true,
      codeMode: true,
    });

    const gateway = new McpGateway({ configStore });
    await gateway.listen(0, "127.0.0.1");
    const mcpPort = gateway.getPort();
    configStore.setPorts(mcpPort, 0);

    const tunnel = new TunnelManager({
      binPath: join(rootDir, "no-cf.exe"),
      configPath: join(rootDir, "no-cf.yml"),
    });
    const authToken = randomBytes(24).toString("base64url");
    const consoleHandle = createConsoleServer({
      configStore,
      gateway,
      tunnel,
      publicDir: join(process.cwd(), "public"),
      onExitAll: () => {},
      consoleAuthToken: authToken,
    });
    const consoleServer = await new Promise<http.Server>((resolve) => {
      const s = consoleHandle.app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const consolePort = (consoleServer.address() as AddressInfo).port;

    try {
      // Console Origin/Host CSRF protection
      const evilOrigin = await httpReq(consolePort, {
        path: "/api/state",
        headers: { origin: "https://evil.example" },
      });
      assert.equal(evilOrigin.status, 403);

      // Optional Console Auth check
      const noToken = await httpReq(consolePort, { path: "/api/state" });
      assert.equal(noToken.status, 401);
      const loginRes = await httpReq(consolePort, { path: `/?token=${authToken}` });
      assert.equal(loginRes.status, 302);
      const cookie = String(loginRes.headers["set-cookie"]?.[0] || "").split(";")[0]!;
      assert.ok(cookie.startsWith("lite_console_session="));
      const authedState = await httpReq(consolePort, { path: "/api/state", headers: { cookie } });
      assert.equal(authedState.status, 200);

      // Start RO & RW workspaces
      await gateway.startWorkspace(roCfg);
      await gateway.startWorkspace(rwCfg);

      // --- True read-only verification ---
      const roClient = await authClient(mcpPort, "ro.example.com", configStore.getOwnerToken(roCfg.id), "RO");
      const roInit = await rpc(mcpPort, "ro.example.com", roClient.accessToken, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "ro", version: "1" } },
      });
      const roSid = roInit.sessionId!;

      const roRead = await rpc(
        mcpPort,
        "ro.example.com",
        roClient.accessToken,
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "read_file", arguments: { Path: join(wsDir, "ok.txt") } } },
        roSid,
      );
      assert.ok(!(roRead.json.result as { isError?: boolean }).isError);

      for (const [idx, call] of [
        { name: "write_file", arguments: { Path: join(wsDir, "blocked.txt"), Content: "x", Overwrite: true } },
        { name: "run_command", arguments: { CommandLine: "echo hi", toolSummary: "blocked", WaitMsBeforeAsync: 2000 } },
        { name: "apply_edits", arguments: { cwd: wsDir, edits: [{ path: "blocked2.txt", create: "x" }] } },
        { name: "run_checks", arguments: { cwd: wsDir, commands: [{ command: "echo hi" }] } },
      ].entries()) {
        const res = await rpc(
          mcpPort,
          "ro.example.com",
          roClient.accessToken,
          { jsonrpc: "2.0", id: 10 + idx, method: "tools/call", params: call },
          roSid,
        );
        assert.equal((res.json.result as { isError?: boolean }).isError, true, `${call.name} must be blocked in read-only mode`);
      }

      // Path jail blocks reading outside workspace even in read-only mode
      const outsideRead = await rpc(
        mcpPort,
        "ro.example.com",
        roClient.accessToken,
        { jsonrpc: "2.0", id: 20, method: "tools/call", params: { name: "read_file", arguments: { Path: join(outsideDir, "secret.txt") } } },
        roSid,
      );
      assert.equal((outsideRead.json.result as { isError?: boolean }).isError, true);

      // --- RW workspace: Code Mode has NO fetch + clientId write lease ---
      const rwOwner = configStore.getOwnerToken(rwCfg.id);
      const clientA = await authClient(mcpPort, "rw.example.com", rwOwner, "A");
      const clientB = await authClient(mcpPort, "rw.example.com", rwOwner, "B");

      const initA1 = await rpc(mcpPort, "rw.example.com", clientA.accessToken, {
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "a1", version: "1" } },
      });
      const initA2 = await rpc(mcpPort, "rw.example.com", clientA.accessToken, {
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "a2", version: "1" } },
      });
      const initB = await rpc(mcpPort, "rw.example.com", clientB.accessToken, {
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "b", version: "1" } },
      });

      // Account A session 1 writes -> acquires lease
      const wA1 = await rpc(
        mcpPort, "rw.example.com", clientA.accessToken,
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "write_file", arguments: { Path: join(rwDir, "a1.txt"), Content: "1", Overwrite: true } } },
        initA1.sessionId,
      );
      assert.ok(!(wA1.json.result as { isError?: boolean }).isError);

      // Account A session 2 (parallel subagent, SAME clientId) MUST succeed
      const wA2 = await rpc(
        mcpPort, "rw.example.com", clientA.accessToken,
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "write_file", arguments: { Path: join(rwDir, "a2.txt"), Content: "2", Overwrite: true } } },
        initA2.sessionId,
      );
      assert.ok(!(wA2.json.result as { isError?: boolean }).isError, "Same clientId parallel subagent must share write lease");

      // Account A codeMode: global fetch MUST be undefined
      const cmRes = await rpc(
        mcpPort, "rw.example.com", clientA.accessToken,
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "execute", arguments: { code: "return typeof fetch;" } } },
        initA1.sessionId,
      );
      const cmText = ((cmRes.json.result as { content: Array<{ text: string }> }).content[0]?.text) ?? "";
      assert.ok(cmText.includes("undefined"), `Code mode must not expose fetch, got: ${cmText}`);

      // Account B (DIFFERENT clientId) write MUST be blocked by lease
      const wBBlocked = await rpc(
        mcpPort, "rw.example.com", clientB.accessToken,
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "write_file", arguments: { Path: join(rwDir, "b.txt"), Content: "b", Overwrite: true } } },
        initB.sessionId,
      );
      assert.equal((wBBlocked.json.result as { isError?: boolean }).isError, true, "Different clientId must be blocked by write lease");

      // Force release lease via console API -> Account B write now succeeds
      const rel = await httpReq(consolePort, {
        method: "POST",
        path: `/api/workspaces/${rwCfg.id}/lease/release`,
        headers: { cookie },
      });
      assert.equal(rel.status, 200);
      const wBAllowed = await rpc(
        mcpPort, "rw.example.com", clientB.accessToken,
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "write_file", arguments: { Path: join(rwDir, "b.txt"), Content: "b", Overwrite: true } } },
        initB.sessionId,
      );
      assert.ok(!(wBAllowed.json.result as { isError?: boolean }).isError, "Account B must succeed after lease release");
    } finally {
      consoleHandle.closeSseClients();
      await new Promise<void>((r) => consoleServer.close(() => r()));
      await gateway.close();
      await tunnel.stop();
    }
  });
});
