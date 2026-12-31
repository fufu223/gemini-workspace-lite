import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

  it("allows read-only access to agy-fast spill output under path jail and denies writes", async () => {
    const cacheDir = join(rootDir, "agy-fast-cache");
    const spillDir = join(cacheDir, "spills");
    mkdirSync(spillDir, { recursive: true });
    const spillFile = join(spillDir, "spill-1-test-abcd.txt");
    writeFileSync(spillFile, "SPILLED_LONG_OUTPUT\n", "utf8");

    const prevCacheDir = process.env.AGY_FAST_CACHE_DIR;
    process.env.AGY_FAST_CACHE_DIR = cacheDir;
    const cfgStore = new ConfigStore(join(rootDir, "spill-data"));
    const cfg = cfgStore.addWorkspace({
      name: "spill-ws",
      path: wsDir,
      host: "spill.example.com",
      readOnly: false,
      pathJail: true,
    });
    const gateway = new McpGateway({ configStore: cfgStore });
    await gateway.listen(0, "127.0.0.1");
    const mcpPort = gateway.getPort();
    try {
      await gateway.startWorkspace(cfg);
      const client = await authClient(mcpPort, "spill.example.com", cfgStore.getOwnerToken(cfg.id), "SPILL");
      const init = await rpc(mcpPort, "spill.example.com", client.accessToken, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "spill", version: "1" } },
      });
      const sid = init.sessionId!;

      // Spill directory is in the runtime's readOnlyDirs allowlist: read_file succeeds under path jail
      const readRes = await rpc(
        mcpPort,
        "spill.example.com",
        client.accessToken,
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "read_file", arguments: { Path: spillFile } } },
        sid,
      );
      assert.ok(!(readRes.json.result as { isError?: boolean }).isError, "Spill file must be readable under path jail");
      const readText = ((readRes.json.result as { content: Array<{ text: string }> }).content[0]?.text) ?? "";
      assert.ok(readText.includes("SPILLED_LONG_OUTPUT"), `Unexpected spill read output: ${readText.slice(0, 200)}`);

      // The allowlist is read-only: writing into the spill directory is still denied
      const blockedWrite = join(spillDir, "blocked.txt");
      const writeRes = await rpc(
        mcpPort,
        "spill.example.com",
        client.accessToken,
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "write_file", arguments: { Path: blockedWrite, Content: "x", Overwrite: true } },
        },
        sid,
      );
      assert.equal((writeRes.json.result as { isError?: boolean }).isError, true, "Writing into the spill directory must be denied");
      assert.equal(existsSync(blockedWrite), false, "Denied write must not create a file");
    } finally {
      await gateway.close();
      if (prevCacheDir === undefined) delete process.env.AGY_FAST_CACHE_DIR;
      else process.env.AGY_FAST_CACHE_DIR = prevCacheDir;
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

      // P0: a read-only command does not acquire or widen any lease.
      const readonlyCmd = await rpc(
        mcpPort, "rw.example.com", clientB.accessToken,
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "run_command", arguments: { CommandLine: "node -v", toolSummary: "Check node version", WaitMsBeforeAsync: 2000 } } },
        initB.sessionId,
      );
      assert.ok(!(readonlyCmd.json.result as { isError?: boolean }).isError, "node -v should be treated as read-only");
      const afterReadState = JSON.parse((await httpReq(consolePort, { path: "/api/state", headers: { cookie } })).body) as { workspaces: Array<{ id: string; writeLeases: Array<{ holderClientId: string; scope: string; path?: string }> }> };
      const afterReadLeases = afterReadState.workspaces.find((w) => w.id === rwCfg.id)!.writeLeases;
      assert.ok(afterReadLeases.every((l) => l.scope === "file" && l.holderClientId === clientA.clientId), "Read-only command must not add a workspace lease or B lease");

      // Account B (DIFFERENT clientId) editing a DIFFERENT file MUST succeed under path-level leases.
      const bPath = join(rwDir, "b.txt");
      const wBDifferent = await rpc(
        mcpPort, "rw.example.com", clientB.accessToken,
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "write_file", arguments: { Path: bPath, Content: "b", Overwrite: true } } },
        initB.sessionId,
      );
      assert.ok(!(wBDifferent.json.result as { isError?: boolean }).isError, "Different account editing a different file must succeed");

      // Account B writing the SAME file held by Account A MUST be blocked with holder/path/release hint.
      const a1Path = join(rwDir, "a1.txt");
      const wBBlocked = await rpc(
        mcpPort, "rw.example.com", clientB.accessToken,
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "write_file", arguments: { Path: a1Path, Content: "b", Overwrite: true } } },
        initB.sessionId,
      );
      assert.equal((wBBlocked.json.result as { isError?: boolean }).isError, true, "Different clientId must be blocked when editing the same file");
      const conflictText = ((wBBlocked.json.result as { content: Array<{ text: string }> }).content[0]?.text) ?? "";
      assert.ok(conflictText.includes(clientA.clientId), `Conflict must name the holder: ${conflictText}`);
      assert.ok(conflictText.includes("a1.txt"), `Conflict must name the path: ${conflictText}`);
      assert.ok(conflictText.includes("剩余") && conflictText.includes("释放"), `Conflict must include remaining window and release hint: ${conflictText}`);

      // Single-path release removes only that path lease; Account B can then write it.
      const relOne = await httpReq(consolePort, {
        method: "POST",
        path: `/api/workspaces/${rwCfg.id}/lease/release`,
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ path: a1Path }),
      });
      assert.equal(relOne.status, 200);
      const afterOne = JSON.parse(relOne.body) as { writeLeases: Array<{ holderClientId: string; path?: string }> };
      assert.ok(!afterOne.writeLeases.some((l) => l.path?.toLowerCase() === a1Path.toLowerCase()), "Single-path release must remove the target path lease");
      assert.ok(afterOne.writeLeases.some((l) => l.path?.toLowerCase() === join(rwDir, "a2.txt").toLowerCase()), "Other path leases must remain");
      const wBAllowed = await rpc(
        mcpPort, "rw.example.com", clientB.accessToken,
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "write_file", arguments: { Path: a1Path, Content: "b", Overwrite: true } } },
        initB.sessionId,
      );
      assert.ok(!(wBAllowed.json.result as { isError?: boolean }).isError, "Account B must succeed after releasing the conflicting path lease");

      // Release by clientId removes only Account B's leases; Account A's remaining path lease stays.
      const relB = await httpReq(consolePort, {
        method: "POST",
        path: `/api/workspaces/${rwCfg.id}/lease/release`,
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ clientId: clientB.clientId }),
      });
      assert.equal(relB.status, 200);
      const afterRelB = JSON.parse(relB.body) as { writeLeases: Array<{ holderClientId: string }> };
      assert.ok(afterRelB.writeLeases.every((l) => l.holderClientId !== clientB.clientId), "clientId release must remove all leases of that account");
      assert.ok(afterRelB.writeLeases.some((l) => l.holderClientId === clientA.clientId), "Other account leases must remain");

      // Empty body keeps legacy release-all semantics.
      const relAll = await httpReq(consolePort, {
        method: "POST",
        path: `/api/workspaces/${rwCfg.id}/lease/release`,
        headers: { cookie },
      });
      assert.equal(relAll.status, 200);
      assert.deepEqual((JSON.parse(relAll.body) as { writeLeases: unknown[] }).writeLeases, []);

      // --- Passive Browser Mirror Security Boundaries ---
      // 1. /api/mirror/token requires console auth when LITE_CONSOLE_AUTH is enabled
      const unauthMirrorTok = await httpReq(consolePort, { path: "/api/mirror/token" });
      assert.equal(unauthMirrorTok.status, 401);
      const tokRes = await httpReq(consolePort, { path: "/api/mirror/token", headers: { cookie } });
      assert.equal(tokRes.status, 200, tokRes.body);
      const { mirrorToken } = JSON.parse(tokRes.body) as { mirrorToken: string };
      assert.ok(mirrorToken.length >= 24);

      // 2. mirrorToken must NEVER leak in /api/state or /api/diagnostics
      const stateCheck = await httpReq(consolePort, { path: "/api/state", headers: { cookie } });
      assert.equal(stateCheck.status, 200);
      assert.ok(!stateCheck.body.includes(mirrorToken), "mirrorToken must not appear in /api/state");
      const diagCheck = await httpReq(consolePort, { path: "/api/diagnostics", headers: { cookie } });
      assert.equal(diagCheck.status, 200);
      assert.ok(!diagCheck.body.includes(mirrorToken), "mirrorToken must not appear in /api/diagnostics");

      // 3. Cross-site web Origin must be rejected (403) even with valid mirrorToken; no wildcard CORS
      const evilMirrorPing = await httpReq(consolePort, {
        path: "/api/mirror/ping",
        headers: {
          origin: "https://evil.example.com",
          "x-lite-mirror-token": mirrorToken,
        },
      });
      assert.equal(evilMirrorPing.status, 403, "Arbitrary website Origin must be blocked on /api/mirror/ping");
      assert.notEqual(evilMirrorPing.headers["access-control-allow-origin"], "*");

      // 4. Missing or wrong X-Lite-Mirror-Token must be rejected (401) even from chrome-extension Origin
      const extOrigin = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
      const missingTokPing = await httpReq(consolePort, {
        path: "/api/mirror/ping",
        headers: { origin: extOrigin },
      });
      assert.equal(missingTokPing.status, 401);
      const badTokSync = await httpReq(consolePort, {
        method: "POST",
        path: "/api/mirror/sync",
        headers: {
          origin: extOrigin,
          "content-type": "application/json",
          "x-lite-mirror-token": "wrong-token-value",
        },
        body: JSON.stringify({ workspaceId: rwCfg.id, webChatId: "chat-bad", turns: [] }),
      });
      assert.equal(badTokSync.status, 401);

      // 5. Valid chrome-extension Origin + valid X-Lite-Mirror-Token succeeds even when LITE_CONSOLE_AUTH is on
      const goodPing = await httpReq(consolePort, {
        path: "/api/mirror/ping",
        headers: { origin: extOrigin, "x-lite-mirror-token": mirrorToken },
      });
      assert.equal(goodPing.status, 200, goodPing.body);
      assert.equal(goodPing.headers["access-control-allow-origin"], extOrigin);

      // 6. Rotating mirrorToken immediately invalidates the previous token
      const rotRes = await httpReq(consolePort, {
        method: "POST",
        path: "/api/mirror/token/rotate",
        headers: { cookie },
      });
      assert.equal(rotRes.status, 200, rotRes.body);
      const { mirrorToken: nextToken } = JSON.parse(rotRes.body) as { mirrorToken: string };
      assert.ok(nextToken.length >= 24 && nextToken !== mirrorToken);
      const stalePing = await httpReq(consolePort, {
        path: "/api/mirror/ping",
        headers: { origin: extOrigin, "x-lite-mirror-token": mirrorToken },
      });
      assert.equal(stalePing.status, 401, "Old mirrorToken must be rejected after rotation");
      const freshPing = await httpReq(consolePort, {
        path: "/api/mirror/ping",
        headers: { origin: extOrigin, "x-lite-mirror-token": nextToken },
      });
      assert.equal(freshPing.status, 200, "New mirrorToken must work immediately after rotation");

      // 7. Read-only console preview endpoints (/skill-content & /file-preview)
      const demoSkillDir = join(rwDir, ".agents", "skills", "demo-preview-skill");
      mkdirSync(demoSkillDir, { recursive: true });
      writeFileSync(
        join(demoSkillDir, "SKILL.md"),
        "---\nname: demo-preview-skill\ndescription: Demo skill\n---\n# Demo Skill Body\nAuthorization: Bearer super-secret-token-value\n",
        "utf8",
      );
      const okSkillRes = await httpReq(consolePort, {
        path: `/api/workspaces/${rwCfg.id}/skill-content?name=demo-preview-skill`,
        headers: { cookie },
      });
      assert.equal(okSkillRes.status, 200, okSkillRes.body);
      const okSkillBody = JSON.parse(okSkillRes.body) as { name: string; content: string };
      assert.equal(okSkillBody.name, "demo-preview-skill");
      assert.ok(okSkillBody.content.includes("# Demo Skill Body"));
      assert.ok(!okSkillBody.content.includes("super-secret-token-value"), "skill-content must redact secrets");

      const missingSkillRes = await httpReq(consolePort, {
        path: `/api/workspaces/${rwCfg.id}/skill-content?name=does-not-exist-skill`,
        headers: { cookie },
      });
      assert.equal(missingSkillRes.status, 404);

      const previewHtmlPath = join(rwDir, "preview-test.html");
      writeFileSync(previewHtmlPath, "<html><body><h1>Hello</h1><!-- Bearer sk-1234567890abcdef --></body></html>", "utf8");
      const okPreviewRes = await httpReq(consolePort, {
        path: `/api/workspaces/${rwCfg.id}/file-preview?path=${encodeURIComponent(previewHtmlPath)}`,
        headers: { cookie },
      });
      assert.equal(okPreviewRes.status, 200, okPreviewRes.body);
      const okPreviewBody = JSON.parse(okPreviewRes.body) as { content: string };
      assert.ok(okPreviewBody.content.includes("<h1>Hello</h1>"));
      assert.ok(!okPreviewBody.content.includes("sk-1234567890abcdef"), "file-preview must redact secrets");

      const escapePreviewRes = await httpReq(consolePort, {
        path: `/api/workspaces/${rwCfg.id}/file-preview?path=${encodeURIComponent("../outside.txt")}`,
        headers: { cookie },
      });
      assert.equal(escapePreviewRes.status, 403, "Path traversal outside workspace root must return 403");

      const authPreviewRes = await httpReq(consolePort, {
        path: `/api/workspaces/${rwCfg.id}/file-preview?path=${encodeURIComponent(join(rwDir, "auth.json"))}`,
        headers: { cookie },
      });
      assert.equal(authPreviewRes.status, 403, "auth.json must be blocked by file-preview");
    } finally {
      consoleHandle.closeSseClients();
      await new Promise<void>((r) => consoleServer.close(() => r()));
      await gateway.close();
      await tunnel.stop();
    }
  });
});
