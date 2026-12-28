import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { createConsoleServer, type ConsoleServerHandle } from "../console/console-server.js";
import { ConfigStore } from "../runtime/config-store.js";
import { McpGateway } from "../runtime/mcp-gateway.js";
import { TunnelManager } from "../runtime/tunnel-manager.js";
import type { ConsoleSseEvent, ConsoleStateResponse, WorkspaceSnapshot } from "../types.js";

function httpReq(
  port: number,
  options: {
    method?: string;
    path: string;
    host?: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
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
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function parseMcpBody(body: string, contentType: string | undefined): Record<string, unknown> {
  if (contentType?.includes("text/event-stream")) {
    const lines = body.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]!;
      if (line.startsWith("data:")) {
        return JSON.parse(line.slice(5).trim()) as Record<string, unknown>;
      }
    }
  }
  return JSON.parse(body) as Record<string, unknown>;
}

async function authorizeOAuthClient(
  mcpPort: number,
  host: string,
  ownerToken: string,
  clientName: string,
): Promise<{ clientId: string; accessToken: string }> {
  const resource = `https://${host}/mcp`;
  const redirectUri = "https://gemini.google.com/oauth/callback";
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");

  const regRes = await httpReq(mcpPort, {
    method: "POST",
    path: "/register",
    host,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  assert.equal(regRes.status, 201, `DCR register failed: ${regRes.body}`);
  const client = JSON.parse(regRes.body) as { client_id: string };

  const form = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "gemini-workspace",
    state: "st-" + clientName,
    resource,
    owner_token: ownerToken,
  }).toString();

  const authRes = await httpReq(mcpPort, {
    method: "POST",
    path: "/authorize",
    host,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form,
  });
  assert.equal(authRes.status, 302, `Authorize failed: ${authRes.status} ${authRes.body}`);
  const location = authRes.headers.location;
  assert.ok(location, "Missing redirect location");
  const code = new URL(location).searchParams.get("code");
  assert.ok(code, "Missing authorization code");

  const tokForm = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: client.client_id,
    code_verifier: verifier,
    resource,
  }).toString();

  const tokRes = await httpReq(mcpPort, {
    method: "POST",
    path: "/token",
    host,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: tokForm,
  });
  assert.equal(tokRes.status, 200, `Token exchange failed: ${tokRes.body}`);
  const tokens = JSON.parse(tokRes.body) as { access_token: string };
  return { clientId: client.client_id, accessToken: tokens.access_token };
}

async function mcpRpc(
  mcpPort: number,
  host: string,
  accessToken: string,
  payload: Record<string, unknown>,
  sessionId?: string,
): Promise<{ status: number; sessionId?: string; json: Record<string, unknown> }> {
  const res = await httpReq(mcpPort, {
    method: "POST",
    path: "/mcp",
    host,
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${accessToken}`,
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

describe("Gemini Workspace Lite Phase 1 end-to-end", () => {
  let rootDir = "";
  let dataDir = "";
  let ws1Dir = "";
  let ws2Dir = "";
  let configStore: ConfigStore;
  let gateway: McpGateway;
  let tunnel: TunnelManager;
  let consoleHandle: ConsoleServerHandle;
  let consoleServer: http.Server;
  let mcpPort = 0;
  let consolePort = 0;
  let ws1Id = "";
  let ws2Id = "";
  let accountA: { clientId: string; accessToken: string };
  let accountB: { clientId: string; accessToken: string };
  let sessionA = "";
  let sessionB = "";
  const sseEvents: ConsoleSseEvent[] = [];

  before(async () => {
    rootDir = mkdtempSync(join(tmpdir(), "gw-lite-test-"));
    dataDir = join(rootDir, "data");
    ws1Dir = join(rootDir, "ws1");
    ws2Dir = join(rootDir, "ws2");
    mkdirSync(ws1Dir, { recursive: true });
    mkdirSync(ws2Dir, { recursive: true });
    writeFileSync(join(ws1Dir, "hello.txt"), "WS1_CONTENT_ONLY\n", "utf8");
    writeFileSync(join(ws2Dir, "hello.txt"), "WS2_CONTENT_ONLY\n", "utf8");

    configStore = new ConfigStore(dataDir);
    // Replace any pre-seeded ws5 with our isolated temp workspaces
    const initial = configStore.listWorkspaces();
    const w1 = initial.length > 0
      ? configStore.updateWorkspace(initial[0]!.id, {
          name: "alpha-test",
          path: ws1Dir,
          host: "ws5.example.com",
          aliasHosts: ["ws5-b.example.com"],
        })
      : configStore.addWorkspace({
          name: "alpha-test",
          path: ws1Dir,
          host: "ws5.example.com",
          aliasHosts: ["ws5-b.example.com"],
          codeMode: true,
        });
    const w2 = configStore.addWorkspace({
      name: "beta-test",
      path: ws2Dir,
      host: "ws6.example.com",
      codeMode: true,
    });
    ws1Id = w1.id;
    ws2Id = w2.id;

    gateway = new McpGateway({
      configStore,
      onEvent: (ev) => {
        sseEvents.push(ev);
        consoleHandle?.broadcast(ev);
      },
    });
    await gateway.listen(0, "127.0.0.1");
    mcpPort = gateway.getPort();
    configStore.setPorts(mcpPort, 0);

    tunnel = new TunnelManager({
      configPath: join(rootDir, "missing-tunnel.yml"),
      binPath: join(rootDir, "missing-cloudflared.exe"),
      onChange: (snap) => {
        consoleHandle?.broadcast({
          type: "tunnel",
          payload: snap,
          ts: new Date().toISOString(),
        });
      },
    });

    consoleHandle = createConsoleServer({
      configStore,
      gateway,
      tunnel,
      publicDir: join(process.cwd(), "public"),
      onExitAll: () => {},
    });

    await new Promise<void>((resolve) => {
      consoleServer = consoleHandle.app.listen(0, "127.0.0.1", () => resolve());
    });
    consolePort = (consoleServer.address() as AddressInfo).port;
    configStore.setPorts(mcpPort, consolePort);
  });

  after(async () => {
    consoleHandle?.closeSseClients();
    if (consoleServer) {
      await new Promise<void>((resolve) => consoleServer.close(() => resolve()));
    }
    await gateway?.close();
    await tunnel?.stop();
    if (rootDir) {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("serves console /api/state without leaking ownerToken and returns 503 for stopped workspaces", async () => {
    const stateRes = await httpReq(consolePort, { path: "/api/state" });
    assert.equal(stateRes.status, 200);
    assert.ok(!stateRes.body.includes("ownerToken"), "ownerToken must not leak in /api/state");
    const state = JSON.parse(stateRes.body) as ConsoleStateResponse;
    assert.equal(state.workspaces.length, 2);

    const stoppedRes = await httpReq(mcpPort, { path: "/healthz", host: "ws5.example.com" });
    assert.equal(stoppedRes.status, 503);

    const webRes = await httpReq(mcpPort, { path: "/web/", host: "ws5.example.com" });
    assert.equal(webRes.status, 404);
  });

  it("starts both workspaces, keeps /web/ blocked (404), and isolates by Host header", async () => {
    const s1 = await httpReq(consolePort, { method: "POST", path: `/api/workspaces/${ws1Id}/start` });
    assert.equal(s1.status, 200);
    const s2 = await httpReq(consolePort, { method: "POST", path: `/api/workspaces/${ws2Id}/start` });
    assert.equal(s2.status, 200);

    const h1 = await httpReq(mcpPort, { path: "/healthz", host: "ws5.example.com" });
    assert.equal(h1.status, 200);
    assert.equal((JSON.parse(h1.body) as { name: string; toolsCount: number }).name, "alpha-test");
    assert.equal((JSON.parse(h1.body) as { toolsCount: number }).toolsCount, 16);

    // Alias host routes to the exact same workspace runtime
    const h1Alias = await httpReq(mcpPort, { path: "/healthz", host: "ws5-b.example.com" });
    assert.equal(h1Alias.status, 200);
    assert.equal((JSON.parse(h1Alias.body) as { workspaceId: string }).workspaceId, ws1Id);

    const h2 = await httpReq(mcpPort, { path: "/healthz", host: "ws6.example.com" });
    assert.equal(h2.status, 200);
    assert.equal((JSON.parse(h2.body) as { name: string }).name, "beta-test");

    const web1 = await httpReq(mcpPort, { path: "/web/", host: "ws5.example.com" });
    assert.equal(web1.status, 404);

    const unknownHost = await httpReq(mcpPort, { path: "/healthz", host: "unknown.example.com" });
    assert.equal(unknownHost.status, 404);

    const unauth = await httpReq(mcpPort, { method: "POST", path: "/mcp", host: "ws5.example.com" });
    assert.equal(unauth.status, 401);
  });

  it("supports two OAuth 2.1 clients (Account A & B) and exposes 16 Gemini-safe tool schemas", async () => {
    const pwRes = await httpReq(consolePort, { path: `/api/workspaces/${ws1Id}/owner-password` });
    assert.equal(pwRes.status, 200);
    const { ownerToken } = JSON.parse(pwRes.body) as { ownerToken: string };
    assert.ok(ownerToken.length >= 16);

    accountA = await authorizeOAuthClient(mcpPort, "ws5.example.com", ownerToken, "Account-A");
    accountB = await authorizeOAuthClient(mcpPort, "ws5.example.com", ownerToken, "Account-B");
    assert.notEqual(accountA.clientId, accountB.clientId);
    assert.notEqual(accountA.accessToken, accountB.accessToken);

    const initA = await mcpRpc(mcpPort, "ws5.example.com", accountA.accessToken, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "test-a", version: "1.0.0" },
      },
    });
    assert.equal(initA.status, 200);
    assert.ok(initA.sessionId);
    sessionA = initA.sessionId!;
    const initResult = initA.json.result as { instructions?: string };
    assert.ok(!initResult.instructions?.includes("owner's Mac"), "Should use Windows instructions");

    const listRes = await mcpRpc(
      mcpPort,
      "ws5.example.com",
      accountA.accessToken,
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      sessionA,
    );
    const tools = (listRes.json.result as { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> }).tools;
    assert.equal(tools.length, 16, `Expected 16 tools, got ${tools.map((t) => t.name).join(", ")}`);
    assert.ok(tools.some((t) => t.name === "update_plan"), "Missing update_plan tool");

    for (const tool of tools) {
      const schemaText = JSON.stringify(tool.inputSchema);
      assert.ok(!schemaText.includes('"$schema"'), `${tool.name} contains $schema`);
      assert.ok(!schemaText.includes('"$defs"'), `${tool.name} contains $defs`);
      assert.ok(!schemaText.includes('"additionalProperties"'), `${tool.name} contains additionalProperties`);
    }
  });

  it("handles Chinese output, cross-session background task takeover, and process cleanup", async () => {
    const cmdRes = await mcpRpc(
      mcpPort,
      "ws5.example.com",
      accountA.accessToken,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "run_command",
          arguments: {
            CommandLine: "node -e \"console.log('中文测试OK')\"",
            toolSummary: "Chinese output test",
            WaitMsBeforeAsync: 5000,
          },
        },
      },
      sessionA,
    );
    const cmdText = ((cmdRes.json.result as { content: Array<{ text: string }> }).content[0]?.text) ?? "";
    assert.ok(cmdText.includes("中文测试OK"), `Expected clean Chinese output, got: ${cmdText}`);

    // Start background task from Account A
    const bgRes = await mcpRpc(
      mcpPort,
      "ws5.example.com",
      accountA.accessToken,
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "run_command",
          arguments: {
            CommandLine: "node -e \"setTimeout(() => console.log('done'), 30000)\"",
            toolSummary: "Long sleep job",
            WaitMsBeforeAsync: 500,
            IsDaemon: true,
          },
        },
      },
      sessionA,
    );
    const bgText = ((bgRes.json.result as { content: Array<{ text: string }> }).content[0]?.text) ?? "";
    const taskMatch = bgText.match(/task id:\s*([^\s]+)/i);
    assert.ok(taskMatch, `Expected background task id in: ${bgText}`);
    const taskId = taskMatch[1]!;

    // Account B initializes a DIFFERENT session and kills Account A's task
    const initB = await mcpRpc(mcpPort, "ws5.example.com", accountB.accessToken, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "test-b", version: "1.0.0" },
      },
    });
    sessionB = initB.sessionId!;
    assert.notEqual(sessionA, sessionB);

    const listTasksB = await mcpRpc(
      mcpPort,
      "ws5.example.com",
      accountB.accessToken,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "manage_task", arguments: { Action: "list" } },
      },
      sessionB,
    );
    const listText = ((listTasksB.json.result as { content: Array<{ text: string }> }).content[0]?.text) ?? "";
    assert.ok(listText.includes(taskId), `Account B should see Account A's task ${taskId}, got: ${listText}`);

    // Both sessionA and sessionB have called tools within the active window -> subagents >= 2
    const activeStateRes = await httpReq(consolePort, { path: "/api/state" });
    assert.equal(activeStateRes.status, 200);
    const activeState = JSON.parse(activeStateRes.body) as ConsoleStateResponse;
    const ws1Snap = activeState.workspaces.find((w) => w.id === ws1Id);
    assert.ok(ws1Snap, "Expected ws1 in /api/state");
    assert.equal(ws1Snap.status, "running");
    assert.ok(ws1Snap.subagents >= 2, `Expected subagents >= 2, got ${ws1Snap.subagents}`);

    // Verify archive keeps running background job visible
    const editRes = await mcpRpc(
      mcpPort,
      "ws5.example.com",
      accountA.accessToken,
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "write_file",
          arguments: { Path: join(ws1Dir, "changed.txt"), Content: "hello\n", Overwrite: true },
        },
      },
      sessionA,
    );
    assert.equal(editRes.status, 200);

    // Auto-fallback resume_work BEFORE calling save_handoff
    const resumeAuto = await mcpRpc(
      mcpPort,
      "ws5.example.com",
      accountB.accessToken,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "resume_work", arguments: {} },
      },
      sessionB,
    );
    const resumeAutoText = ((resumeAuto.json.result as { content: Array<{ text: string }> }).content[0]?.text) ?? "";
    assert.ok(resumeAutoText.includes("changed.txt") || resumeAutoText.includes("write_file"), `Auto fallback missing context: ${resumeAutoText}`);
    assert.ok(Buffer.byteLength(resumeAutoText, "utf8") < 8500, "resume_work should stay compact (<8KB)");

    // Save handoff and verify Account B sees it
    const saveRes = await mcpRpc(
      mcpPort,
      "ws5.example.com",
      accountA.accessToken,
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "save_handoff",
          arguments: {
            title: "实现测试交接",
            summary: "已完成基础改动，等待 B 账号验证。",
            plan: [
              { text: "写入文件", status: "done" },
              { text: "校验任务", status: "doing" },
            ],
            next_steps: ["运行单测"],
          },
        },
      },
      sessionA,
    );
    assert.equal(saveRes.status, 200);

    const resumeAfter = await mcpRpc(
      mcpPort,
      "ws5.example.com",
      accountB.accessToken,
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "resume_work", arguments: {} },
      },
      sessionB,
    );
    const resumeText = ((resumeAfter.json.result as { content: Array<{ text: string }> }).content[0]?.text) ?? "";
    assert.ok(resumeText.includes("实现测试交接"));
    assert.ok(resumeText.includes("已完成基础改动"));

    // Archive clears handoff/todos while preserving activities & running background job
    const archiveRes = await httpReq(consolePort, { method: "POST", path: `/api/workspaces/${ws1Id}/archive` });
    assert.equal(archiveRes.status, 200);
    const archivedSnap = JSON.parse(archiveRes.body) as WorkspaceSnapshot;
    assert.equal(archivedSnap.handoff, "");
    assert.equal(archivedSnap.todos.length, 0);
    assert.ok(archivedSnap.activities.length > 0, "Archive must preserve activity history");
    assert.ok(archivedSnap.jobs.some((j) => j.running && j.id === taskId), "Archive must keep running background job");

    // Account B kills Account A's background task across session (after releasing A's write lease)
    const relRes = await httpReq(consolePort, { method: "POST", path: `/api/workspaces/${ws1Id}/lease/release` });
    assert.equal(relRes.status, 200);

    // Test update_plan tool from Account A (after lease release, Account A acquires again)
    const planRes = await mcpRpc(
      mcpPort,
      "ws5.example.com",
      accountA.accessToken,
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "update_plan",
          arguments: {
            title: "计划测试任务",
            plan: [
              { text: "步骤一", status: "done" },
              { text: "步骤二", status: "doing" },
            ],
          },
        },
      },
      sessionA,
    );
    assert.equal(planRes.status, 200);
    const planText = ((planRes.json.result as { content: Array<{ text: string }> }).content[0]?.text) ?? "";
    assert.ok(planText.includes("1/2"), `Expected update_plan result, got: ${planText}`);

    // Verify archived task history & restore
    const tasksRes = await httpReq(consolePort, { path: `/api/workspaces/${ws1Id}/tasks` });
    assert.equal(tasksRes.status, 200);
    const { archived } = JSON.parse(tasksRes.body) as { archived: Array<{ id: number; title: string }> };
    assert.ok(archived.length >= 1, "Expected at least 1 archived task");
    const restoreTarget = archived.find((t) => t.title === "实现测试交接");
    assert.ok(restoreTarget, "Expected archived task '实现测试交接'");
    const restoreRes = await httpReq(consolePort, {
      method: "POST",
      path: `/api/workspaces/${ws1Id}/tasks/${restoreTarget!.id}/restore`,
    });
    assert.equal(restoreRes.status, 200);
    const restoredSnap = JSON.parse(restoreRes.body) as WorkspaceSnapshot;
    assert.equal(restoredSnap.taskTitle, "实现测试交接");

    const killRes = await mcpRpc(
      mcpPort,
      "ws5.example.com",
      accountB.accessToken,
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "manage_task", arguments: { Action: "kill", TaskId: taskId } },
      },
      sessionB,
    );
    const killText = ((killRes.json.result as { content: Array<{ text: string }> }).content[0]?.text) ?? "";
    assert.ok(killText.toLowerCase().includes("cancel"), `Expected canceled confirmation, got: ${killText}`);

    // SSE events were broadcast during tool calls
    assert.ok(sseEvents.some((e) => e.type === "activity" && e.workspaceId === ws1Id));
  });

  it("supports client-alias update, CRUD validation, and SSE initial state stream", async () => {
    const aliasRes = await httpReq(consolePort, {
      method: "POST",
      path: `/api/workspaces/${ws1Id}/client-alias`,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientId: accountA.clientId, alias: "主号 Pro" }),
    });
    assert.equal(aliasRes.status, 200);

    const badAdd = await httpReq(consolePort, {
      method: "POST",
      path: "/api/workspaces",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "dup", path: ws1Dir, host: "ws9.example.com" }),
    });
    assert.equal(badAdd.status, 400);

    const firstSseChunk = await new Promise<string>((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${consolePort}/api/events`, (res) => {
        res.once("data", (chunk: Buffer) => {
          resolve(chunk.toString("utf8"));
          req.destroy();
        });
      });
      req.on("error", reject);
    });
    assert.ok(firstSseChunk.includes("data:"));
    assert.ok(firstSseChunk.includes('"type":"state"'));

    // Verify redacted diagnostics endpoint does not leak ownerToken
    const diagRes = await httpReq(consolePort, { path: "/api/diagnostics?download=1" });
    assert.equal(diagRes.status, 200);
    assert.ok(String(diagRes.headers["content-disposition"] || "").includes("lite-diagnostics.json"));
    assert.ok(!diagRes.body.includes("ownerToken"), "Diagnostics must not contain ownerToken");
    const pwRes = await httpReq(consolePort, { path: `/api/workspaces/${ws1Id}/owner-password` });
    const { ownerToken } = JSON.parse(pwRes.body) as { ownerToken: string };
    assert.ok(!diagRes.body.includes(ownerToken), "Diagnostics must not leak actual owner password");
  });
});
