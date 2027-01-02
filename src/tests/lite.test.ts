import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { createConsoleServer, type ConsoleServerHandle } from "../console/console-server.js";
import { openDatabase } from "../engine/db/client.js";
import { openSqlite } from "../engine/db/sqlite.js";
import { buildActivityMeta } from "../engine/activity-meta.js";
import { shortClientId } from "../engine/client-id.js";
import {
  ActivityStore,
  MAX_ARGS_CHARS,
  buildSessionLabel,
  stripCommandBoilerplate,
  summarizeActionDetail,
  summarizeActivityText,
} from "../engine/activity-store.js";
import { buildAccountSummaries } from "../state/account-summary.js";
import { classifyCommand } from "../state/command-intent.js";
import { planToolLease } from "../state/tool-lease.js";
import { WriteLeaseManager } from "../state/write-lease.js";
import { ConfigStore } from "../runtime/config-store.js";
import { McpGateway } from "../runtime/mcp-gateway.js";
import { TunnelManager } from "../runtime/tunnel-manager.js";
import { WorkspaceRuntime } from "../runtime/workspace-runtime.js";
import type { ActivityItem, ConsoleSseEvent, ConsoleStateResponse, WorkspaceConfig, WorkspaceSnapshot, WriteLeaseEntry } from "../types.js";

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
  accountLabel?: string,
  inspectForm?: (status: number, html: string) => void,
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
  });
  if (accountLabel !== undefined) form.set("account_label", accountLabel);

  if (inspectForm) {
    const query = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: "gemini-workspace",
      state: "st-" + clientName,
      resource,
    });
    const page = await httpReq(mcpPort, {
      method: "GET",
      path: `/authorize?${query.toString()}`,
      host,
    });
    inspectForm(page.status, page.body);
  }

  const authRes = await httpReq(mcpPort, {
    method: "POST",
    path: "/authorize",
    host,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form.toString(),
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

    for (const name of ["read_file", "write_file", "edit_file", "apply_edits", "batch_search", "read_slices", "quick_outline", "execute"]) {
      const tool = tools.find((t) => t.name === name);
      assert.ok(tool, `Missing tool schema: ${name}`);
      const schema = tool!.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
      assert.ok(schema.properties && "intent" in schema.properties, `${name} schema must expose optional intent`);
      assert.ok(!(schema.required ?? []).includes("intent"), `${name} intent must be optional`);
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

    // Activity history endpoint: full recent list with timestamps and resolved client aliases
    const actsRes = await httpReq(consolePort, { path: `/api/workspaces/${ws1Id}/activities?limit=300` });
    assert.equal(actsRes.status, 200);
    const { activities: acts } = JSON.parse(actsRes.body) as {
      activities: Array<{ id: string; time: string; text: string; clientId?: string; clientAlias?: string }>;
    };
    assert.ok(acts.length > 0, "Expected activity history for running workspace");
    assert.ok(acts.every((a) => typeof a.time === "string" && a.time.length > 0 && typeof a.text === "string"));
    assert.ok(
      acts.some((a) => a.clientId === accountA.clientId && a.clientAlias === "主号 Pro"),
      "Expected client alias to be attached to Account A activities",
    );
    const missingActs = await httpReq(consolePort, { path: "/api/workspaces/does-not-exist/activities" });
    assert.equal(missingActs.status, 404);
    const stateForTotals = JSON.parse((await httpReq(consolePort, { path: "/api/state" })).body) as ConsoleStateResponse;
    const ws1Snap = stateForTotals.workspaces.find((w) => w.id === ws1Id)!;
    assert.ok(ws1Snap.activityTotal >= ws1Snap.activities.length, "Snapshot must expose activityTotal");

    // Session roster: labelled entries with status/last action; active sessions and jobs are separate counters
    assert.ok(typeof ws1Snap.activeSessions === "number" && typeof ws1Snap.runningJobs === "number");
    assert.ok(ws1Snap.sessionSummaries.length >= 2, "Expected session roster entries");
    assert.ok(
      ws1Snap.sessionSummaries.every((s) =>
        typeof s.label === "string"
        && s.label.length > 0
        && ["running", "recent", "connected", "idle"].includes(s.status)
        && Array.isArray(s.currentTools)),
      "Each roster entry must expose label, status and currentTools",
    );
    const withCalls = ws1Snap.sessionSummaries.filter((s) => s.calls > 0 && s.lastTool.length > 0);
    assert.ok(withCalls.length > 0, "Expected roster entries with lastTool/lastText");
    assert.ok(withCalls.every((s) => s.lastText.length > 0), "Expected last action summary from toolSummary/args");

    const targetSession = [...ws1Snap.sessionSummaries].sort((a, b) => b.calls - a.calls)[0]!;
    const renameRes = await httpReq(consolePort, {
      method: "POST",
      path: `/api/workspaces/${ws1Id}/session-alias`,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: targetSession.sessionId, alias: "  后端检索  " }),
    });
    assert.equal(renameRes.status, 200);
    const renamedSnap = JSON.parse(renameRes.body) as WorkspaceSnapshot;
    const renamedItem = renamedSnap.sessionSummaries.find((s) => s.sessionId === targetSession.sessionId);
    assert.equal(renamedItem?.label, "后端检索");
    assert.equal(renamedItem?.labelSource, "manual");
    assert.ok(gateway.isRunning(ws1Id), "Renaming a session must not restart the workspace runtime");

    const clearRes = await httpReq(consolePort, {
      method: "POST",
      path: `/api/workspaces/${ws1Id}/session-alias`,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: targetSession.sessionId, alias: "" }),
    });
    assert.equal(clearRes.status, 200);
    const clearedSnap = JSON.parse(clearRes.body) as WorkspaceSnapshot;
    const clearedItem = clearedSnap.sessionSummaries.find((s) => s.sessionId === targetSession.sessionId);
    assert.equal(clearedItem?.labelSource, "auto");
    assert.ok(clearedItem?.label.startsWith("会话"), clearedItem?.label);

    const missingSession = await httpReq(consolePort, {
      method: "POST",
      path: `/api/workspaces/${ws1Id}/session-alias`,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ alias: "x" }),
    });
    assert.equal(missingSession.status, 400);
    const statelessAlias = await httpReq(consolePort, {
      method: "POST",
      path: `/api/workspaces/${ws1Id}/session-alias`,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "stateless", alias: "x" }),
    });
    assert.equal(statelessAlias.status, 400);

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

describe("Gemini Workspace Lite activity presentation", () => {
  it("strips PowerShell wrappers and encoding preambles from command summaries", () => {
    const raw = `powershell -NoProfile -Command "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $root = 'D:\\project\\demo'; Write-Output '=== section ==='; Get-Content -Encoding UTF8 \\"$root\\a.txt\\""`;
    const cleaned = stripCommandBoilerplate(raw);
    assert.ok(cleaned.startsWith("$root = 'D:\\project\\demo';"), `unexpected cleaned command: ${cleaned}`);
    assert.ok(!cleaned.includes("[Console]::OutputEncoding"));
    assert.ok(!cleaned.toLowerCase().startsWith("powershell"));
    assert.ok(cleaned.includes('Get-Content -Encoding UTF8 "$root\\a.txt"'), `unexpected quotes: ${cleaned}`);

    const summary = summarizeActivityText("run_command", JSON.stringify({ CommandLine: raw }));
    assert.ok(summary.startsWith("run_command $root = "), summary);
    assert.ok(!summary.includes("[Console]::OutputEncoding"));
  });

  it("keeps plain commands intact and handles cmd wrappers", () => {
    assert.equal(stripCommandBoilerplate("git status --short"), "git status --short");
    assert.equal(stripCommandBoilerplate('cmd /c "npm run build"'), "npm run build");
    const summary = summarizeActivityText("run_command", JSON.stringify({ CommandLine: "npm test" }));
    assert.equal(summary, "run_command npm test");
    const pathSummary = summarizeActivityText("read_file", JSON.stringify({ Path: "src/index.ts" }));
    assert.equal(pathSummary, "read_file src/index.ts");
  });

  it("prefers toolSummary for session actions and builds session labels", () => {
    assert.equal(
      summarizeActionDetail(
        "run_command",
        JSON.stringify({ toolSummary: "Check repositories…", CommandLine: "powershell -NoProfile -Command ..." }),
      ),
      "Check repositories…",
    );
    assert.equal(summarizeActionDetail("read_file", JSON.stringify({ Path: "src/index.ts" })), "src/index.ts");
    const sid = "f900a58d-1111-2222-3333-444455556666";
    assert.deepEqual(buildSessionLabel(sid, undefined, 2), { label: "会话 2 · f900", labelSource: "auto" });
    assert.deepEqual(buildSessionLabel(sid, undefined), { label: "会话 · f900", labelSource: "auto" });
    assert.deepEqual(buildSessionLabel(sid, " 后端检索 ", 2), { label: "后端检索", labelSource: "manual" });
    assert.deepEqual(buildSessionLabel("stateless"), { label: "无会话 ID", labelSource: "auto" });
  });
});

describe("Gemini Workspace Lite stopped workspace snapshots", () => {
  it("maps leftover RUNNING background jobs to CANCELED in stopped snapshots", () => {
    const rootDir = mkdtempSync(join(tmpdir(), "gw-lite-stopped-"));
    try {
      const stateDir = join(rootDir, "data");
      const workspaceDir = join(rootDir, "workspace");
      mkdirSync(workspaceDir, { recursive: true });
      const handle = openDatabase(stateDir);
      try {
        const insert = handle.sqlite.prepare(
          `insert into lite_jobs (id, command, tool_summary, status, exit_code, started_at, ended_at, log_path, output_tail)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        insert.run("leftover-running", "node long.js", "Leftover job", "RUNNING", null, "2026-12-29T00:00:00.000Z", null, "", "");
        insert.run("finished-done", "echo ok", "Finished job", "DONE", 0, "2026-12-29T00:00:00.000Z", "2026-12-29T00:00:01.000Z", "", "");
        insert.run("finished-canceled", "node slow.js", "Canceled job", "CANCELED", null, "2026-12-29T00:00:00.000Z", "2026-12-29T00:00:02.000Z", "", "");
        handle.sqlite.prepare(
          "insert into oauth_clients (client_id, client_json, issued_at) values (?, ?, ?)",
        ).run("gemini-workspace-offline-1", JSON.stringify({ client_id: "gemini-workspace-offline-1", client_name: "Offline CLI" }), 1_780_000_000);
        handle.sqlite.prepare("insert into oauth_clients (client_id, client_json, issued_at) values (?, ?, ?)").run(
          "gemini-workspace-a3f2c1d4-1111-4222-8333-444455556666",
          JSON.stringify({ client_id: "gemini-workspace-a3f2c1d4-1111-4222-8333-444455556666", client_name: "Auto CLI" }),
          1_780_000_001,
        );
        handle.sqlite.prepare(
          "insert into oauth_refresh_tokens (token_hash, client_id, scopes_json, expires_at, resource) values (?, ?, ?, ?, ?)",
        ).run(
          "hash-auto-cli",
          "gemini-workspace-a3f2c1d4-1111-4222-8333-444455556666",
          JSON.stringify(["gemini-workspace"]),
          Math.floor(Date.now() / 1000) + 86_400,
          "https://stopped.example.com/mcp",
        );
        handle.sqlite.prepare("insert into oauth_clients (client_id, client_json, issued_at) values (?, ?, ?)").run(
          "gemini-workspace-deadbeef-0000-4000-8000-000000000000",
          JSON.stringify({ client_id: "gemini-workspace-deadbeef-0000-4000-8000-000000000000", client_name: "Abandoned Shell" }),
          1_780_000_002,
        );
        handle.sqlite.prepare(
          `insert into mcp_activity_calls
            (created_at, mcp_session_id, client_id, tool, args_json, output_preview, duration_ms, is_error, call_id, parent_call_id, intent, meta_json)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          "2026-12-29T00:00:05.000Z",
          "offline-session",
          "gemini-workspace-offline-1",
          "read_file",
          JSON.stringify({ Path: join(workspaceDir, "a.txt") }),
          "Showing lines 1-2 of 2",
          8,
          0,
          "historical-call-1",
          null,
          "离线历史调用",
          null,
        );
      } finally {
        handle.close();
      }

      const cfg: WorkspaceConfig = {
        id: "stopped-test",
        name: "stopped-test",
        path: workspaceDir,
        host: "stopped.example.com",
        skillPaths: [],
        clientAliases: { "gemini-workspace-offline-1": "离线账号" },
        createdAt: new Date().toISOString(),
      };
      const snap = WorkspaceRuntime.readStoppedSnapshot(cfg, stateDir);
      const leftover = snap.jobs.find((j) => j.id === "leftover-running");
      assert.ok(leftover, "Expected leftover job in stopped snapshot");
      assert.equal(leftover!.running, false);
      assert.equal(leftover!.status, "CANCELED", "Leftover RUNNING rows must map to CANCELED like the live runtime");
      assert.equal(snap.jobs.find((j) => j.id === "finished-done")?.status, "DONE");
      assert.equal(snap.jobs.find((j) => j.id === "finished-canceled")?.status, "CANCELED");
      assert.deepEqual(snap.writeLeases, []);
      const offlineManual = snap.accountSummaries.find((a) => a.clientId === "gemini-workspace-offline-1");
      assert.ok(offlineManual, "Stopped snapshot must include registered historical accounts");
      assert.equal(offlineManual!.label, "离线账号");
      assert.equal(offlineManual!.labelSource, "manual");
      assert.equal(offlineManual!.status, "offline");
      assert.equal(offlineManual!.calls, 1);
      assert.equal(offlineManual!.lastTool, "read_file");
      assert.equal(offlineManual!.sessions.length, 1);
      assert.deepEqual(offlineManual!.heldLeases, []);
      const offlineAuto = snap.accountSummaries.find((a) => a.clientId === "gemini-workspace-a3f2c1d4-1111-4222-8333-444455556666");
      assert.ok(offlineAuto, "Authorized client without alias must also appear offline");
      assert.equal(offlineAuto!.label, "#a3f2c1");
      assert.equal(offlineAuto!.labelSource, "auto");
      assert.equal(offlineAuto!.status, "offline");
      assert.equal(
        snap.accountSummaries.find((a) => a.clientId === "gemini-workspace-deadbeef-0000-4000-8000-000000000000"),
        undefined,
        "Unauthorized zero-call DCR shell client must be filtered out of accountSummaries",
      );
      assert.equal(snap.activities[0]?.callId, "historical-call-1");
      assert.equal(snap.activities[0]?.meta.kind, "read");
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});

describe("Gemini Workspace Lite activity argument storage", () => {
  it("stores oversized tool args as valid bounded JSON without losing metadata fields", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "gw-lite-args-"));
    try {
      const store = new ActivityStore(stateDir, 500);
      try {
        const bigContent = "x".repeat(12_000);
        const targetPath = "D:\\project\\demo\\large-file.txt";
        const args: Record<string, unknown> = { Content: bigContent, Path: targetPath, Overwrite: true };
        assert.deepEqual(Object.keys(args), ["Content", "Path", "Overwrite"]);

        const item = store.recordCall({
          mcpSessionId: "session-big-args",
          clientId: "client-1",
          tool: "write_file",
          args,
          outputText: "written",
          durationMs: 5,
          isError: false,
        });
        assert.ok(item.text.includes(targetPath), `Activity text must keep the path, got: ${item.text}`);

        const calls = store.listCalls({ limit: 1 });
        assert.equal(calls.length, 1);
        const storedJson = calls[0]!.argsJson;
        assert.ok(storedJson.length <= MAX_ARGS_CHARS, `argsJson too long: ${storedJson.length}`);
        const parsed = JSON.parse(storedJson) as Record<string, unknown>;
        assert.equal(parsed.Path, targetPath);
        assert.equal(parsed.Overwrite, true);
        assert.equal(typeof parsed.Content, "string");
        assert.ok((parsed.Content as string).length < bigContent.length, "Content must be truncated");
        assert.ok((parsed.Content as string).includes("truncated"), "Truncated content must carry an omitted-length marker");

        const summary = store
          .getSessionSummaries({}, new Set(["session-big-args"]))
          .find((s) => s.sessionId === "session-big-args");
        assert.ok(summary, "Expected a session summary for the big-args session");
        assert.equal(summary!.lastText, targetPath);
      } finally {
        store.close();
      }
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("salvages summaries from legacy hard-truncated argsJson", () => {
    const legacyPath = "D:\\project\\demo\\legacy.txt";
    const legacyWrite = '{"Path":"D:\\\\project\\\\demo\\\\legacy.txt","Content":"' + "y".repeat(500);
    assert.equal(summarizeActivityText("write_file", legacyWrite), `write_file ${legacyPath}`);

    const legacyCmd = '{"toolSummary":"检查旧记录","CommandLine":"powershell -NoProfile -Command "' + "z".repeat(200);
    assert.equal(summarizeActionDetail("run_command", legacyCmd), "检查旧记录");
  });
});

describe("Gemini Workspace Lite P0/P1/P2 leases, accounts and traces", () => {
  let rootDir = "";
  let dataDir = "";
  let wsDir = "";
  let configStore: ConfigStore;
  let gateway: McpGateway;
  let tunnel: TunnelManager;
  let consoleHandle: ConsoleServerHandle;
  let consoleServer: http.Server;
  let mcpPort = 0;
  let consolePort = 0;
  let wsId = "";
  let ownerToken = "";
  const host = "lease.example.com";
  let accountA: { clientId: string; accessToken: string };
  let accountB: { clientId: string; accessToken: string };
  let sidA = "";
  let sidB = "";
  let rpcSeq = 1;
  const sseEvents: ConsoleSseEvent[] = [];

  const getState = async (): Promise<ConsoleStateResponse> =>
    JSON.parse((await httpReq(consolePort, { path: "/api/state" })).body) as ConsoleStateResponse;
  const getSnap = async (): Promise<WorkspaceSnapshot> => {
    const state = await getState();
    const snap = state.workspaces.find((w) => w.id === wsId);
    assert.ok(snap, "workspace snapshot must exist");
    return snap!;
  };
  const releaseAll = async (): Promise<void> => {
    const res = await httpReq(consolePort, {
      method: "POST",
      path: `/api/workspaces/${encodeURIComponent(wsId)}/lease/release`,
    });
    assert.equal(res.status, 200);
  };
  const callTool = async (
    account: { clientId: string; accessToken: string },
    sessionId: string | undefined,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ isError: boolean; text: string; raw: Record<string, unknown> }> => {
    const res = await mcpRpc(
      mcpPort,
      host,
      account.accessToken,
      { jsonrpc: "2.0", id: rpcSeq++, method: "tools/call", params: { name, arguments: args } },
      sessionId,
    );
    const result = res.json.result as { isError?: boolean; content?: Array<{ text?: string }> } | undefined;
    const text = (result?.content ?? []).map((c) => c?.text ?? "").join("\n");
    return { isError: Boolean(result?.isError), text, raw: (result ?? {}) as Record<string, unknown> };
  };

  before(async () => {
    rootDir = mkdtempSync(join(tmpdir(), "gw-lite-p012-"));
    dataDir = join(rootDir, "data");
    wsDir = join(rootDir, "workspace");
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(join(wsDir, "seed.txt"), "alpha\nbeta\ngamma\n", "utf8");
    writeFileSync(join(wsDir, "notes.txt"), "line one\nline two\n", "utf8");

    configStore = new ConfigStore(dataDir);
    const ws = configStore.addWorkspace({
      name: "lease-ws",
      path: wsDir,
      host,
      readOnly: false,
      pathJail: true,
      codeMode: true,
    });
    wsId = ws.id;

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

    await gateway.startWorkspace(configStore.getWorkspace(wsId)!);
    ownerToken = configStore.getOwnerToken(wsId);
    accountA = await authorizeOAuthClient(mcpPort, host, ownerToken, "Lease-A");
    accountB = await authorizeOAuthClient(mcpPort, host, ownerToken, "Lease-B");
    const initA = await mcpRpc(mcpPort, host, accountA.accessToken, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "a", version: "1" } },
    });
    assert.ok(initA.sessionId);
    sidA = initA.sessionId!;
    const initB = await mcpRpc(mcpPort, host, accountB.accessToken, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "b", version: "1" } },
    });
    assert.ok(initB.sessionId);
    sidB = initB.sessionId!;
  });

  after(async () => {
    consoleHandle?.closeSseClients();
    if (consoleServer) {
      await new Promise<void>((resolve) => consoleServer.close(() => resolve()));
    }
    await gateway?.close();
    await tunnel?.stop();
    if (rootDir) rmSync(rootDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });

  it("classifies command intent and enforces path-level multi-lease rules", async () => {
    // Unit: write lease manager
    const manager = new WriteLeaseManager({ ttlMs: 120 });
    const defaultManager = new WriteLeaseManager();
    assert.ok(defaultManager.protectTtlMs >= 20_000 && defaultManager.protectTtlMs <= 30_000);
    assert.equal(manager.protectTtlMs, 120);
    const fileX = join(wsDir, "x.txt");
    const fileY = join(wsDir, "y.txt");
    const fileZ = join(wsDir, "z.txt");
    const a1 = manager.acquireMany("client-a", "A", [{ scope: "file", path: fileX }]);
    assert.ok(a1.ok);
    const b1 = manager.acquireMany("client-b", "B", [{ scope: "file", path: fileY }]);
    assert.ok(b1.ok, "Different accounts editing different files must coexist");
    const bConflict = manager.acquireMany("client-b", "B", [{ scope: "file", path: fileX }]);
    assert.equal(bConflict.ok, false);
    if (!bConflict.ok) {
      assert.equal(bConflict.conflict.holderAlias, "A");
      assert.ok(bConflict.conflict.remainingMs > 0);
    }
    const wsConflict = manager.acquireMany("client-a", "A", [{ scope: "workspace" }]);
    assert.equal(wsConflict.ok, false, "Workspace target must conflict with another account's file lease");
    if (!wsConflict.ok) assert.equal(wsConflict.conflict.reason, "workspace-target");
    assert.equal(manager.releaseByClient("client-b"), 1);
    const wsA = manager.acquireMany("client-a", "A", [{ scope: "workspace" }]);
    assert.ok(wsA.ok, "Same account can hold file and workspace leases together once no other account holds a lease");
    const cConflict = manager.acquireMany("client-c", "C", [{ scope: "file", path: fileZ }]);
    assert.equal(cConflict.ok, false, "Another account's workspace lease blocks file writes");
    if (!cConflict.ok) assert.equal(cConflict.conflict.reason, "workspace-holder");
    const aAgain = manager.acquireMany("client-a", "A", [{ scope: "file", path: fileX }]);
    assert.ok(aAgain.ok, "Same account re-entry refreshes its lease");
    if (a1.ok) a1.leases[0]?.release();
    let xEntry = manager.getLeases().find((l) => l.path === fileX);
    assert.equal(xEntry?.inFlight, true, "Second concurrent handle keeps lease inFlight");
    if (aAgain.ok) aAgain.leases[0]?.release();
    xEntry = manager.getLeases().find((l) => l.path === fileX);
    assert.equal(xEntry?.inFlight, false, "Released tool enters short protection window");
    await new Promise((r) => setTimeout(r, 160));
    assert.ok(!manager.getLeases().some((l) => l.path === fileX), "Protection window expires");
    assert.equal(manager.releaseByKey("workspace"), 1);
    assert.ok(manager.acquireMany("client-c", "C", [{ scope: "file", path: fileZ }]).ok);

    // Unit: command intent classification
    const cwd = wsDir;
    assert.equal(classifyCommand("git status --short", cwd).kind, "read");
    assert.equal(classifyCommand("git log --oneline -5", cwd).kind, "read");
    assert.equal(classifyCommand("git diff --stat", cwd).kind, "read");
    assert.equal(classifyCommand("tsc --noEmit", cwd).kind, "read");
    assert.equal(classifyCommand("npx tsc --noEmit", cwd).kind, "read");
    assert.equal(classifyCommand("eslint src", cwd).kind, "read");
    assert.equal(classifyCommand("node -v", cwd).kind, "read");
    assert.equal(classifyCommand("npm --version", cwd).kind, "read");
    assert.equal(classifyCommand("cat seed.txt | grep beta", cwd).kind, "read");
    assert.equal(classifyCommand('powershell -NoProfile -Command "git status"', cwd).kind, "read");
    assert.equal(classifyCommand("cd sub && git status", cwd).kind, "read");
    assert.equal(classifyCommand("git branch -a", cwd).kind, "read");

    const redirect = classifyCommand("echo hello > out.txt", cwd);
    assert.equal(redirect.kind, "file_write");
    assert.ok(redirect.paths[0]?.endsWith("out.txt"));
    const redirectPs = classifyCommand(
      `powershell -NoProfile -Command "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Write-Output 'ok' > out2.txt"`,
      cwd,
    );
    assert.equal(redirectPs.kind, "file_write");
    assert.ok(redirectPs.paths[0]?.endsWith("out2.txt"));
    const multiRedirect = classifyCommand("echo a > one.txt && echo b > two.txt", cwd);
    assert.equal(multiRedirect.kind, "file_write");
    assert.equal(multiRedirect.paths.length, 2);
    const cdWrite = classifyCommand("cd sub && echo hi > rel.txt", cwd);
    assert.equal(cdWrite.kind, "file_write");
    assert.ok(cdWrite.paths[0]?.toLowerCase().endsWith(join("sub", "rel.txt").toLowerCase()));
    assert.equal(classifyCommand("cat a.txt | tee b.txt", cwd).kind, "file_write");
    assert.equal(classifyCommand("Get-Content a.txt | Set-Content -Path b.txt", cwd).kind, "file_write");

    for (const writeCmd of [
      "git checkout main",
      "git reset --hard",
      "git switch -c feature",
      "git branch feature",
      "git branch --set-upstream-to=origin/main",
      "git stash",
      "git archive -o out.zip HEAD",
      "git diff --output=patch.diff",
      "npm install",
      "pnpm add left-pad",
      "env rm -rf foo",
      "env FOO=1 npm install",
      "rm -rf dist",
      "sed --in-place=.bak s/a/b/ file.txt",
      "sort -oout.txt file.txt",
      "cat <(rm -rf foo)",
      "echo hi >(rm -rf foo)",
      "echo ok\nrm -rf foo",
      `git status ${"x".repeat(5000)} && rm -rf foo`,
      "tsc --noEmit false",
      "eslint --fix src",
      "node script.js",
      "git status && npm install",
      "some-unknown-tool --flag",
    ]) {
      assert.equal(classifyCommand(writeCmd, cwd).kind, "workspace_write", `Expected workspace_write for: ${writeCmd.slice(0, 80)}`);
    }
    assert.equal(classifyCommand("env git status", cwd).kind, "read");
    assert.equal(classifyCommand("env -i node -v", cwd).kind, "read");
    assert.equal(classifyCommand("tsc --noEmit --pretty false", cwd).kind, "read");
    const spacedPath = classifyCommand('echo hi > "a  b.txt"', cwd);
    assert.equal(spacedPath.kind, "file_write");
    assert.ok(spacedPath.paths[0]?.endsWith("a  b.txt"), "Quoted redirection path must keep internal whitespace");

    // Unit: tool lease plans
    assert.equal(planToolLease("read_file", { Path: join(wsDir, "seed.txt") }, wsDir), null);
    assert.equal(
      planToolLease("apply_edits", { cwd: wsDir, edits: [{ path: "notes.txt", hunks: [{ target: "one", replacement: "1" }] }], dryRun: true }, wsDir),
      null,
    );
    const applyPlan = planToolLease("apply_edits", { cwd: wsDir, edits: [{ path: "notes.txt", hunks: [{ target: "one", replacement: "1" }] }] }, wsDir);
    assert.ok(applyPlan?.targets.some((t) => t.scope === "file" && t.path?.endsWith("notes.txt")));
    const verifyPlan = planToolLease("apply_edits", { cwd: wsDir, edits: [{ path: "notes.txt", hunks: [{ target: "one", replacement: "1" }] }], verify: "npm test" }, wsDir);
    assert.ok(verifyPlan?.targets.some((t) => t.scope === "workspace"));
    assert.equal(planToolLease("run_checks", { cwd: wsDir, commands: [{ command: "node -v" }, { command: "tsc --noEmit" }] }, wsDir), null);
    assert.ok(planToolLease("run_checks", { cwd: wsDir, commands: [{ command: "node -v" }, { command: "npm test" }] }, wsDir)?.targets.some((t) => t.scope === "workspace"));
    assert.equal(planToolLease("execute", { code: "return 1;" }, wsDir), null);
  });

  it("strips fixed prefixes in shortClientId so UUID clients never collide", () => {
    const a = "gemini-workspace-a3f2c1d4-1111-4222-8333-444455556666";
    const b = "gemini-workspace-b9e8d7c6-1111-4222-8333-444455556666";
    assert.equal(shortClientId(a), "#a3f2c1");
    assert.equal(shortClientId(b), "#b9e8d7");
    assert.notEqual(shortClientId(a), shortClientId(b));
    assert.match(shortClientId(accountA.clientId), /^#[0-9a-f]{6}$/);
    assert.match(shortClientId(accountB.clientId), /^#[0-9a-f]{6}$/);
    assert.notEqual(shortClientId(accountA.clientId), shortClientId(accountB.clientId));
  });

  it("binds account_label from the OAuth form and hot-updates aliases without restart", async () => {
    let formStatus = 0;
    let formHtml = "";
    const label = "主号 Pro · alice@gmail.com";
    const labeled = await authorizeOAuthClient(mcpPort, host, ownerToken, "Account-Labeled", label, (status, html) => {
      formStatus = status;
      formHtml = html;
    });
    assert.equal(formStatus, 200);
    assert.ok(formHtml.includes('name="account_label"'), "OAuth form must include account_label");
    assert.ok(formHtml.includes("账号名称 / 备注（可选，用于在控制台区分多账号）"), "OAuth form label text missing");
    assert.ok(formHtml.includes("例如：主号 Pro · alice@gmail.com"), "OAuth form placeholder missing");
    assert.ok(!formHtml.includes("name=\"account_label\" type=\"password\""));

    assert.equal(configStore.getWorkspace(wsId)?.clientAliases?.[labeled.clientId], label, "account_label must persist to config");
    const snap = await getSnap();
    const account = snap.accountSummaries.find((a) => a.clientId === labeled.clientId);
    assert.ok(account, "Registered client must appear in accountSummaries");
    assert.equal(account!.label, label);
    assert.equal(account!.labelSource, "manual");
    assert.equal(account!.status, "offline");
    assert.ok(gateway.isRunning(wsId), "OAuth label must not restart the workspace runtime");
  });

  it("does not acquire leases for read-only commands, dryRun edits or read-only execute", async () => {
    await releaseAll();
    assert.deepEqual((await getSnap()).writeLeases, []);
    const readCmd = await callTool(accountA, sidA, "run_command", {
      CommandLine: "node -v",
      toolSummary: "Node version check",
      WaitMsBeforeAsync: 3000,
    });
    assert.equal(readCmd.isError, false, readCmd.text);
    const readChecks = await callTool(accountA, sidA, "run_checks", {
      cwd: wsDir,
      commands: [{ name: "node", command: "node -v" }, { name: "npm", command: "npm --version" }],
    });
    assert.equal(readChecks.isError, false, readChecks.text);
    const dryRun = await callTool(accountA, sidA, "apply_edits", {
      cwd: wsDir,
      edits: [{ path: "notes.txt", hunks: [{ target: "line two", replacement: "line 2" }] }],
      dryRun: true,
    });
    assert.equal(dryRun.isError, false, dryRun.text);
    const executeRead = await callTool(accountA, sidA, "execute", {
      code: `const r = await tools.read_file({ Path: ${JSON.stringify(join(wsDir, "seed.txt"))}, intent: "读取种子" }); return { ok: !r.isError };`,
    });
    assert.equal(executeRead.isError, false, executeRead.text);
    assert.deepEqual((await getSnap()).writeLeases, [], "Read-only tools must not take any write lease");
    assert.equal(readFileSync(join(wsDir, "notes.txt"), "utf8"), "line one\nline two\n");
  });

  it("acquires per-file leases inside execute, persists child calls and streams start/finish SSE events", async () => {
    await releaseAll();
    const targetFile = join(wsDir, "exec-target.txt");
    const outerIntent = "串联读写验证";
    const code = [
      `const r = await tools.read_file({ Path: ${JSON.stringify(join(wsDir, "seed.txt"))}, StartLine: 1, EndLine: 2, intent: "读取种子行" });`,
      `const w = await tools.write_file({ Path: ${JSON.stringify(targetFile)}, Content: "hello\\nworld\\n", Overwrite: true, intent: "创建目标文件" });`,
      `const e = await tools.edit_file({ Path: ${JSON.stringify(targetFile)}, Target: "world", Replacement: "gemini", intent: "替换关键字" });`,
      `return { readOk: !r.isError, writeOk: !w.isError, editOk: !e.isError };`,
    ].join("\n");
    const exec = await callTool(accountA, sidA, "execute", { code, intent: outerIntent });
    assert.equal(exec.isError, false, exec.text);
    assert.ok(exec.text.includes('"editOk": true'), exec.text);
    assert.ok(readFileSync(targetFile, "utf8").includes("gemini\n"));

    const snap = await getSnap();
    const execLeases = snap.writeLeases.filter((l) => l.holderClientId === accountA.clientId);
    assert.ok(execLeases.length >= 1, "execute write children must acquire real file leases");
    assert.ok(execLeases.every((l) => l.scope === "file" && l.path?.endsWith("exec-target.txt")));
    assert.ok(execLeases.every((l) => l.inFlight === false), "Leases release into protection window after child tool ends");
    assert.ok(!execLeases.some((l) => l.path?.endsWith("seed.txt")), "Read-only child must not acquire a lease");

    const actsRes = await httpReq(consolePort, { path: `/api/workspaces/${wsId}/activities?limit=100` });
    assert.equal(actsRes.status, 200);
    const { activities } = JSON.parse(actsRes.body) as { activities: ActivityItem[] };
    const outer = activities.find((a) => a.tool === "execute" && a.intent === outerIntent);
    assert.ok(outer, "Outer execute activity must persist intent");
    assert.ok(outer!.callId, "Outer execute must persist callId");
    assert.equal(outer!.meta.kind, "script");
    if (outer!.meta.kind === "script") assert.ok(outer!.meta.childCount >= 3, `childCount=${outer!.meta.childCount}`);
    assert.ok(typeof outer!.argsPreview === "string" && outer!.argsPreview.length > 0);
    assert.ok(typeof outer!.outputPreview === "string" && outer!.outputPreview.length > 0);
    assert.ok(outer!.argsPreview !== outer!.outputPreview, "argsPreview and outputPreview must not overwrite each other");

    const children = activities.filter((a) => a.parentCallId === outer!.callId);
    assert.ok(children.length >= 3, `Expected child calls, got ${children.length}`);
    const readChild = children.find((c) => c.tool === "read_file");
    const writeChild = children.find((c) => c.tool === "write_file");
    const editChild = children.find((c) => c.tool === "edit_file");
    assert.ok(readChild && writeChild && editChild);
    assert.equal(readChild!.intent, "读取种子行");
    assert.equal(readChild!.meta.kind, "read");
    if (readChild!.meta.kind === "read") {
      assert.equal(readChild!.meta.startLine, 1);
      assert.equal(readChild!.meta.endLine, 2);
      assert.equal(readChild!.meta.totalLines, 3);
    }
    assert.equal(writeChild!.meta.kind, "edit");
    if (writeChild!.meta.kind === "edit") {
      assert.equal(writeChild!.meta.files[0]?.mode, "overwrite");
      assert.equal(writeChild!.meta.files[0]?.added, 2);
    }
    assert.equal(editChild!.meta.kind, "edit");
    if (editChild!.meta.kind === "edit") {
      const file = editChild!.meta.files[0]!;
      assert.equal(file.added, 1);
      assert.equal(file.removed, 1);
      assert.ok(file.diffLines.some((l) => l.type === "del" && l.text.includes("world")));
      assert.ok(file.diffLines.some((l) => l.type === "add" && l.text.includes("gemini")));
    }

    const events = sseEvents
      .filter((e) => e.type === "activity" && e.workspaceId === wsId)
      .map((e) => e.payload as ActivityItem);
    const outerStart = events.find((a) => a.callId === outer!.callId && a.phase === "start");
    const outerFinish = events.find((a) => a.callId === outer!.callId && a.phase === "finish");
    assert.ok(outerStart, "SSE must include execute start phase");
    assert.ok(outerFinish, "SSE must include execute finish phase");
    assert.equal(outerStart!.id, `live:${outer!.callId}`);
    assert.equal(outerStart!.state, "run");
    assert.equal(outerStart!.meta.kind, "script");
    assert.equal(outerFinish!.id, outer!.id);
    assert.equal(outerFinish!.durationMs >= 0, true);
    for (const child of children) {
      const cs = events.find((a) => a.callId === child.callId && a.phase === "start");
      const cf = events.find((a) => a.callId === child.callId && a.phase === "finish");
      assert.ok(cs, `Missing start SSE for child ${child.tool}`);
      assert.ok(cf, `Missing finish SSE for child ${child.tool}`);
      assert.equal(cs!.parentCallId, outer!.callId);
      assert.equal(cf!.id, child.id);
    }
    await releaseAll();
  });

  it("aggregates live account status, current tools, leases, and supports alias rename for any clientId", async () => {
    await releaseAll();
    const slowSummary = "慢任务";
    const slowPromise = callTool(accountA, sidA, "run_command", {
      CommandLine: `node -e "setTimeout(() => console.log('slow-done'), 900)"`,
      toolSummary: slowSummary,
      WaitMsBeforeAsync: 5000,
    });
    await new Promise((r) => setTimeout(r, 240));
    const runningSnap = await getSnap();
    const runningA = runningSnap.accountSummaries.find((a) => a.clientId === accountA.clientId);
    assert.ok(runningA, "Account A summary missing");
    assert.equal(runningA!.status, "running");
    assert.ok(
      runningA!.currentTools.some((t) => t.tool === "run_command" && t.summary === slowSummary),
      `Expected currentTools to contain running command, got ${JSON.stringify(runningA!.currentTools)}`,
    );
    assert.ok(runningA!.heldLeases.some((l) => l.scope === "workspace"), "Running CLI command must hold a workspace lease");
    const runningB = runningSnap.accountSummaries.find((a) => a.clientId === accountB.clientId);
    assert.ok(runningB);
    assert.equal(runningB!.status, "connected");
    assert.equal(runningB!.openSessions, 1);
    assert.equal(runningSnap.accountSummaries.find((a) => a.clientId === accountB.clientId)!.labelSource, "auto");
    assert.match(runningB!.label, /^#[0-9a-f]{6}$/);

    const slowRes = await slowPromise;
    assert.equal(slowRes.isError, false, slowRes.text);
    const afterSlow = await getSnap();
    const aAfter = afterSlow.accountSummaries.find((a) => a.clientId === accountA.clientId)!;
    assert.equal(aAfter.status, "recent");
    assert.equal(aAfter.currentTools.length, 0);
    assert.equal(aAfter.lastTool, "run_command");
    assert.equal(aAfter.lastText, slowSummary);
    assert.ok(aAfter.calls > 0);
    assert.ok(aAfter.heldLeases.some((l) => l.scope === "workspace"), "Short protection window must retain lease after finish");

    const handoff = await callTool(accountA, sidA, "save_handoff", {
      title: "租约阶段完成",
      summary: "测试 save_handoff 自动释放租约",
      plan: [{ text: "执行命令", status: "done" }, { text: "验证释放", status: "doing" }],
    });
    assert.equal(handoff.isError, false, handoff.text);
    const afterHandoff = await getSnap();
    assert.ok(
      afterHandoff.writeLeases.every((l) => l.holderClientId !== accountA.clientId),
      "save_handoff must release every lease held by the calling account",
    );
    const aHandoff = afterHandoff.accountSummaries.find((a) => a.clientId === accountA.clientId)!;
    assert.equal(aHandoff.heldLeases.length, 0);
    assert.ok(aHandoff.sessions.length >= 1);

    // Rename any clientId (not only ws.lastClient) through the hot-update endpoint.
    const renameB = await httpReq(consolePort, {
      method: "POST",
      path: `/api/workspaces/${wsId}/client-alias`,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientId: accountB.clientId, alias: "备号 Pro" }),
    });
    assert.equal(renameB.status, 200);
    const renamed = JSON.parse(renameB.body) as WorkspaceSnapshot;
    const renamedB = renamed.accountSummaries.find((a) => a.clientId === accountB.clientId)!;
    assert.equal(renamedB.label, "备号 Pro");
    assert.equal(renamedB.labelSource, "manual");
    assert.equal(configStore.getWorkspace(wsId)?.clientAliases?.[accountB.clientId], "备号 Pro");
    assert.ok(gateway.isRunning(wsId), "Renaming any clientId must not restart the workspace");
  });

  it("conflicts on apply_edits target paths, releases on save_handoff and when the last session closes", async () => {
    await releaseAll();
    const conflictFile = join(wsDir, "conflict.txt");
    const applied = await callTool(accountA, sidA, "apply_edits", {
      cwd: wsDir,
      edits: [{ path: "conflict.txt", create: "one\ntwo\n" }],
      intent: "创建冲突测试文件",
    });
    assert.equal(applied.isError, false, applied.text);
    let snap = await getSnap();
    assert.ok(
      snap.writeLeases.some((l) => l.holderClientId === accountA.clientId && l.scope === "file" && l.path?.endsWith("conflict.txt") && !l.inFlight),
      "apply_edits must acquire a file-scope lease for each target",
    );

    const blockedEdit = await callTool(accountB, sidB, "edit_file", {
      Path: conflictFile,
      Target: "one",
      Replacement: "ONE",
    });
    assert.equal(blockedEdit.isError, true, "B must not edit a file leased by A");
    assert.ok(blockedEdit.text.includes(accountA.clientId), blockedEdit.text);
    assert.ok(blockedEdit.text.includes("释放"), blockedEdit.text);
    assert.ok(readFileSync(conflictFile, "utf8").includes("one\ntwo"));

    const bOwn = await callTool(accountB, sidB, "apply_edits", {
      cwd: wsDir,
      edits: [{ path: "b-own.txt", create: "b-only\n" }],
      intent: "创建 B 自己的文件",
    });
    assert.equal(bOwn.isError, false, "Different file must be writable by B");
    assert.equal(readFileSync(join(wsDir, "b-own.txt"), "utf8"), "b-only\n");

    const handoff = await callTool(accountA, sidA, "save_handoff", {
      title: "释放冲突文件",
      summary: "阶段交接完成，释放 A 的租约",
    });
    assert.equal(handoff.isError, false, handoff.text);
    snap = await getSnap();
    assert.ok(snap.writeLeases.every((l) => l.holderClientId !== accountA.clientId));

    const bAfterRelease = await callTool(accountB, sidB, "edit_file", {
      Path: conflictFile,
      Target: "two",
      Replacement: "TWO",
    });
    assert.equal(bAfterRelease.isError, false, bAfterRelease.text);
    assert.ok(readFileSync(conflictFile, "utf8").includes("TWO"));

    // Closing B's only MCP session releases all of B's remaining leases.
    snap = await getSnap();
    assert.ok(snap.writeLeases.some((l) => l.holderClientId === accountB.clientId), "B should still hold protection leases");
    const del = await httpReq(mcpPort, {
      method: "DELETE",
      path: "/mcp",
      host,
      headers: {
        authorization: `Bearer ${accountB.accessToken}`,
        "mcp-session-id": sidB,
      },
    });
    assert.ok(del.status >= 200 && del.status < 300, `DELETE session returned ${del.status}: ${del.body}`);
    await new Promise((r) => setTimeout(r, 80));
    snap = await getSnap();
    assert.ok(
      snap.writeLeases.every((l) => l.holderClientId !== accountB.clientId),
      "Closing all MCP sessions of an account must release its leases",
    );
    await releaseAll();
  });

  it("redacts secrets and computes compact red/green diff metadata", () => {
    const meta = buildActivityMeta(
      "edit_file",
      {
        Path: join(wsDir, "secret.txt"),
        Target: "password = 'old'\nkeep = 1",
        Replacement: "password = 'new'\nkeep = 1\nAuthorization: Bearer super-secret-token-123456",
      },
      "Made 1 replacement",
      false,
    );
    assert.equal(meta.kind, "edit");
    if (meta.kind === "edit") {
      const file = meta.files[0]!;
      assert.equal(file.removed, 1);
      assert.equal(file.added, 2);
      assert.ok(file.diffLines.some((l) => l.type === "del"));
      assert.ok(file.diffLines.some((l) => l.type === "add"));
      const serialized = JSON.stringify(meta);
      assert.ok(!serialized.includes("super-secret-token-123456"), "Diff metadata must redact Bearer tokens");
      assert.ok(serialized.includes("[REDACTED]"));
    }
    const appliedMeta = buildActivityMeta(
      "apply_edits",
      {
        cwd: wsDir,
        edits: [
          { path: "new.txt", create: "a\nb\n" },
          { path: "edit.txt", hunks: [{ target: "x", replacement: "y\nz" }] },
        ],
      },
      "Applied",
      false,
    );
    assert.equal(appliedMeta.kind, "edit");
    if (appliedMeta.kind === "edit") {
      assert.equal(appliedMeta.files.length, 2);
      assert.equal(appliedMeta.files[0]?.mode, "create");
      assert.equal(appliedMeta.files[0]?.added, 2);
      assert.equal(appliedMeta.files[1]?.added, 2);
      assert.equal(appliedMeta.files[1]?.removed, 1);
    }

    // Multi-line PEM blocks must be redacted before diff-line splitting/truncation.
    const pem = `-----BEGIN RSA PRIVATE KEY-----\n${"A".repeat(700)}\n-----END RSA PRIVATE KEY-----`;
    const pemWrite = buildActivityMeta("write_file", { Path: join(wsDir, "key.pem"), Content: pem, Overwrite: true }, "", false);
    assert.ok(!JSON.stringify(pemWrite).includes("AAAA"), "PEM block must not leak in write_file meta");
    assert.ok(JSON.stringify(pemWrite).includes("[REDACTED_PRIVATE_KEY]"));
    const pemEdit = buildActivityMeta("edit_file", { Path: join(wsDir, "key.pem"), Target: "old", Replacement: `new\n${pem}` }, "", false);
    assert.ok(!JSON.stringify(pemEdit).includes("AAAA"), "PEM block must not leak in edit_file diff meta");
    assert.ok(JSON.stringify(pemEdit).includes("[REDACTED_PRIVATE_KEY]"));
  });

  it("merges multi-pool MCP sessions into one persistent thread per account, supports new/rename APIs, user_prompt redaction and clean read_slices summary", async () => {
    await releaseAll();
    // Open a second MCP session for accountA (simulating Gemini Web cloud worker pool)
    const initA2 = await mcpRpc(mcpPort, host, accountA.accessToken, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "a-pool-2", version: "1" } },
    });
    assert.ok(initA2.sessionId && initA2.sessionId !== sidA, "Pool worker gets a distinct MCP session ID");
    const sidA2 = initA2.sessionId!;

    const r1 = await callTool(accountA, sidA, "read_slices", {
      cwd: wsDir,
      slices: [{ path: "seed.txt", ranges: [[1, 2]] }],
      user_prompt: "帮我排查鉴权逻辑 Bearer super-secret-prompt-token-999",
    });
    assert.equal(r1.isError, false, r1.text);

    const r2 = await callTool(accountA, sidA2, "read_file", {
      Path: join(wsDir, "notes.txt"),
      StartLine: 1,
      EndLine: 2,
    });
    assert.equal(r2.isError, false, r2.text);

    // Both calls across different MCP sessions must land on the exact same logical thread
    const actsRes = await httpReq(consolePort, { path: `/api/workspaces/${wsId}/activities?limit=50` });
    assert.equal(actsRes.status, 200);
    const { activities } = JSON.parse(actsRes.body) as { activities: ActivityItem[] };
    const sliceAct = activities.find((a) => a.tool === "read_slices");
    const fileAct = activities.find((a) => a.tool === "read_file" && a.session === sidA2);
    assert.ok(sliceAct && fileAct, "Both pool-session calls must be recorded");
    assert.ok(sliceAct!.threadId && sliceAct!.threadId === fileAct!.threadId, "Calls across MCP pool sessions must share one persistent threadId");
    assert.ok(sliceAct!.userPrompt?.includes("帮我排查鉴权逻辑"), "user_prompt must be persisted");
    assert.ok(!sliceAct!.userPrompt?.includes("super-secret-prompt-token-999"), "user_prompt must redact secrets");
    assert.ok(sliceAct!.userPrompt?.includes("[REDACTED]"));
    assert.ok(!sliceAct!.text.toLowerCase().includes("read_slices"), `Clean summary must omit raw tool name, got: ${sliceAct!.text}`);
    assert.ok(sliceAct!.text.includes("seed.txt"), `Clean summary should reference target file, got: ${sliceAct!.text}`);
    if (sliceAct!.meta.kind === "read") {
      assert.ok(sliceAct!.meta.path?.endsWith("seed.txt"), "read_slices meta.path should resolve relative path against cwd");
    }

    // Rename thread via REST API
    const oldThreadId = sliceAct!.threadId!;
    const renameRes = await httpReq(consolePort, {
      method: "POST",
      path: `/api/workspaces/${wsId}/threads/${encodeURIComponent(oldThreadId)}/rename`,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "鉴权排查专题" }),
    });
    assert.equal(renameRes.status, 200, renameRes.body);
    const renamedSnap = (JSON.parse(renameRes.body) as { workspace: WorkspaceSnapshot }).workspace;
    assert.equal(renamedSnap.threads.find((t) => t.id === oldThreadId)?.title, "鉴权排查专题");

    // Start a new thread via REST API: old thread becomes archived, subsequent calls land on new thread
    const newThrRes = await httpReq(consolePort, {
      method: "POST",
      path: `/api/workspaces/${wsId}/threads/new`,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientId: accountA.clientId, title: "第二阶段优化" }),
    });
    assert.equal(newThrRes.status, 200, newThrRes.body);
    const createdPayload = JSON.parse(newThrRes.body) as { thread: { id: string; status: string }; workspace: WorkspaceSnapshot };
    const newThreadId = createdPayload.thread.id;
    assert.ok(newThreadId && newThreadId !== oldThreadId);
    assert.equal(createdPayload.workspace.threads.find((t) => t.id === oldThreadId)?.status, "archived");
    assert.equal(createdPayload.workspace.threads.find((t) => t.id === newThreadId)?.status, "active");

    const r3 = await callTool(accountA, sidA, "read_file", {
      Path: join(wsDir, "seed.txt"),
      user_prompt: "开始第二阶段重构",
    });
    assert.equal(r3.isError, false, r3.text);
    const actsAfter = JSON.parse((await httpReq(consolePort, { path: `/api/workspaces/${wsId}/activities?limit=20` })).body) as { activities: ActivityItem[] };
    const latest = actsAfter.activities[0]!;
    assert.equal(latest.threadId, newThreadId, "New call must bind to newly opened active thread");
    assert.equal(latest.userPrompt, "开始第二阶段重构");
  });

  it("hides incomplete DCR shell registrations and superseded zero-call user-bound retries from accountSummaries", async () => {
    // 1. Register a DCR client without ever completing /authorize + /token -> must stay hidden
    const shellReg = await httpReq(mcpPort, {
      method: "POST",
      path: "/register",
      host,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Abandoned DCR",
        redirect_uris: ["https://gemini.google.com/oauth/callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    assert.equal(shellReg.status, 201, shellReg.body);
    const shellClientId = (JSON.parse(shellReg.body) as { client_id: string }).client_id;
    const snapAfterShell = await getSnap();
    assert.equal(
      snapAfterShell.accountSummaries.find((a) => a.clientId === shellClientId),
      undefined,
      "DCR client without token or activity must not pollute accountSummaries",
    );

    // 2. Unit: superseded zero-call client sharing the same user_bound redirect URI is hidden
    const boundUri = "https://oauth-redirect-sandbox.googleusercontent.com/r/user_bound_custom-mcp-abc123";
    const built = buildAccountSummaries({
      registered: [
        { clientId: "gemini-workspace-old-111111", clientName: "Google", redirectUris: [boundUri], issuedAt: "2026-12-25T09:00:00.000Z", hasValidToken: true },
        { clientId: "gemini-workspace-new-222222", clientName: "Google", redirectUris: [boundUri], issuedAt: "2026-12-25T13:00:00.000Z", hasValidToken: true },
        { clientId: "gemini-workspace-unauth-333333", clientName: "Google", redirectUris: [boundUri], issuedAt: "2026-12-25T14:00:00.000Z", hasValidToken: false },
      ],
      activityStats: [
        { clientId: "gemini-workspace-new-222222", calls: 5, errors: 0, lastAt: "2026-12-30T10:00:00.000Z", lastTool: "read_file", lastText: "a.ts" },
      ],
      sessions: [],
      leases: [],
      openSessionIds: [],
      clientAliases: {},
      now: Date.now(),
    });
    assert.deepEqual(
      built.map((a) => a.clientId),
      ["gemini-workspace-new-222222"],
      "Only the active/newer authorized client for a user_bound redirect URI should remain visible",
    );
  });

  it("auto-splits parallel web chats by chat_title, preserves routing across manual rename, and inherits session thread when chat_title is omitted", async () => {
    await releaseAll();
    const initP1 = await mcpRpc(mcpPort, host, accountA.accessToken, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "pool-1", version: "1" } },
    });
    const initP2 = await mcpRpc(mcpPort, host, accountA.accessToken, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "pool-2", version: "1" } },
    });
    const p1 = initP1.sessionId!;
    const p2 = initP2.sessionId!;
    assert.ok(p1 && p2 && p1 !== p2);

    // Parallel Chat 1 ("Yukino 商业化优化") and Chat 2 ("Lite 控制台分卡") under the SAME accountA
    const c1a = await callTool(accountA, p1, "read_file", {
      Path: join(wsDir, "seed.txt"),
      chat_title: "Yukino 商业化优化",
      user_prompt: "先分析 Yukino 布局",
    });
    assert.equal(c1a.isError, false, c1a.text);

    const c2a = await callTool(accountA, p2, "read_file", {
      Path: join(wsDir, "notes.txt"),
      chat_title: "Lite 控制台分卡",
      user_prompt: "拆分多对话卡片",
    });
    assert.equal(c2a.isError, false, c2a.text);

    // Chat 1 switches to pool session p2 with the exact same chat_title (case/whitespace normalized)
    const c1b = await callTool(accountA, p2, "read_file", {
      Path: join(wsDir, "seed.txt"),
      chat_title: "  yukino 商业化优化 ",
    });
    assert.equal(c1b.isError, false, c1b.text);

    let snap = await getSnap();
    const thrYukino = snap.threads.find((t) => t.clientId === accountA.clientId && t.status === "active" && t.title === "Yukino 商业化优化");
    const thrLite = snap.threads.find((t) => t.clientId === accountA.clientId && t.status === "active" && t.title === "Lite 控制台分卡");
    assert.ok(thrYukino && thrLite, `Both parallel chat_title threads must stay active concurrently: ${JSON.stringify(snap.threads)}`);
    assert.notEqual(thrYukino!.id, thrLite!.id);

    // Follow-up on p2 WITHOUT chat_title must inherit p2's last thread (thrYukino)
    const c1Follow = await callTool(accountA, p2, "read_file", {
      Path: join(wsDir, "seed.txt"),
    });
    assert.equal(c1Follow.isError, false, c1Follow.text);
    const acts1 = (JSON.parse((await httpReq(consolePort, { path: `/api/workspaces/${wsId}/activities?limit=10` })).body) as { activities: ActivityItem[] }).activities;
    assert.equal(acts1[0]!.threadId, thrYukino!.id, "Follow-up call omitting chat_title should inherit session's last active thread");

    // Rename thrYukino in UI; subsequent call with original chat_title must still route to thrYukino via topic_key
    const ren = await httpReq(consolePort, {
      method: "POST",
      path: `/api/workspaces/${wsId}/threads/${encodeURIComponent(thrYukino!.id)}/rename`,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Yukino 首页重构" }),
    });
    assert.equal(ren.status, 200, ren.body);
    const c1AfterRename = await callTool(accountA, p1, "read_file", {
      Path: join(wsDir, "seed.txt"),
      chat_title: "Yukino 商业化优化",
    });
    assert.equal(c1AfterRename.isError, false, c1AfterRename.text);
    const acts2 = (JSON.parse((await httpReq(consolePort, { path: `/api/workspaces/${wsId}/activities?limit=10` })).body) as { activities: ActivityItem[] }).activities;
    assert.equal(acts2[0]!.threadId, thrYukino!.id, "Original chat_title must keep routing to renamed thread via topic_key");

    // Manual +新对话 (empty title) is claimed by the next unseen chat_title instead of duplicating cards, and redacts secrets
    const blankRes = await httpReq(consolePort, {
      method: "POST",
      path: `/api/workspaces/${wsId}/threads/new`,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientId: accountA.clientId }),
    });
    assert.equal(blankRes.status, 200, blankRes.body);
    const blankThreadId = (JSON.parse(blankRes.body) as { thread: { id: string } }).thread.id;

    const c3 = await callTool(accountA, p1, "read_file", {
      Path: join(wsDir, "seed.txt"),
      chat_title: "新功能联调 Bearer secret-chat-title-tok-999",
    });
    assert.equal(c3.isError, false, c3.text);
    snap = await getSnap();
    const claimed = snap.threads.find((t) => t.id === blankThreadId);
    assert.ok(claimed, "Blank thread created via +新对话 should be claimed by first unseen chat_title");
    assert.ok(claimed!.title.includes("新功能联调"));
    assert.ok(!claimed!.title.includes("secret-chat-title-tok-999"), "chat_title must redact secrets");
    assert.ok(claimed!.title.includes("[REDACTED]"));
  });

  it("syncs passive browser mirror turns with secret redaction, pairs live MCP tool calls with streaming mirror threads, broadcasts mirror SSE, and serves stopped mirrorTurns", async () => {
    await releaseAll();
    const tokenRes = await httpReq(consolePort, { path: "/api/mirror/token" });
    assert.equal(tokenRes.status, 200, tokenRes.body);
    const { mirrorToken } = JSON.parse(tokenRes.body) as { mirrorToken: string; consoleUrl: string };
    assert.ok(mirrorToken.length >= 24, "mirrorToken must be generated");

    // Ping succeeds with valid mirror token and lists workspace & accounts
    const pingRes = await httpReq(consolePort, {
      path: "/api/mirror/ping",
      headers: {
        origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
        "x-lite-mirror-token": mirrorToken,
      },
    });
    assert.equal(pingRes.status, 200, pingRes.body);
    const pingData = JSON.parse(pingRes.body) as { ok: boolean; workspaces: Array<{ id: string; accounts: Array<{ clientId: string }> }> };
    assert.equal(pingData.ok, true);
    assert.ok(pingData.workspaces.some((w) => w.id === wsId));

    // Sync a streaming mirrored web chat with embedded secret to verify redaction + SSE + live MCP auto-pairing
    const webChatId = "webchat_codex_98765";
    const beforeMirrorEvents = sseEvents.filter((e) => e.type === "mirror" && e.workspaceId === wsId).length;
    const sync1 = await httpReq(consolePort, {
      method: "POST",
      path: "/api/mirror/sync",
      headers: {
        origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
        "content-type": "application/json",
        "x-lite-mirror-token": mirrorToken,
      },
      body: JSON.stringify({
        workspaceId: wsId,
        clientId: accountA.clientId,
        webChatId,
        title: "Codex 混合流联调 Bearer secret-title-tok-111",
        turns: [
          {
            turnIndex: 0,
            userText: "检查 seed.txt 并给出结论 ownerToken=secret-user-tok-222",
            thoughtsText: "先读取 seed.txt，再整理 Markdown 总结 Bearer secret-thought-tok-333",
            assistantText: "",
            streaming: true,
          },
        ],
      }),
    });
    assert.equal(sync1.status, 200, sync1.body);
    const sync1Data = JSON.parse(sync1.body) as { ok: boolean; threadId: string; changed: boolean; turnCount: number };
    assert.equal(sync1Data.ok, true);
    assert.equal(sync1Data.changed, true);
    assert.equal(sync1Data.turnCount, 1);

    // Subsequent MCP tool call EVEN WITH a different chat_title must pair with this streaming mirrored thread
    const toolRes = await callTool(accountA, sidA, "read_file", {
      Path: join(wsDir, "seed.txt"),
      StartLine: 1,
      EndLine: 2,
      chat_title: "模型自拟的不同主题名",
    });
    assert.equal(toolRes.isError, false, toolRes.text);

    // Complete the mirrored turn with final Markdown reply
    const sync2 = await httpReq(consolePort, {
      method: "POST",
      path: "/api/mirror/sync",
      headers: {
        origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
        "content-type": "application/json",
        "x-lite-mirror-token": mirrorToken,
      },
      body: JSON.stringify({
        workspaceId: wsId,
        clientId: accountA.clientId,
        webChatId,
        title: "Codex 混合流联调",
        turns: [
          {
            turnIndex: 0,
            userText: "检查 seed.txt 并给出结论",
            thoughtsText: "已读取 seed.txt，确认包含 alpha/beta/gamma。",
            assistantText: "## 检查结论\n\n- 文件内容正常\n- 凭据测试 Bearer secret-reply-tok-444\n\n```ts\nconst ok = true;\n```",
            streaming: false,
          },
        ],
      }),
    });
    assert.equal(sync2.status, 200, sync2.body);
    const sync2Data = JSON.parse(sync2.body) as { ok: boolean; threadId: string };
    assert.equal(sync2Data.threadId, sync1Data.threadId, "Same webChatId must reuse the exact same thread");

    // Verify SSE mirror event broadcast
    const afterMirrorEvents = sseEvents.filter((e) => e.type === "mirror" && e.workspaceId === wsId);
    assert.ok(afterMirrorEvents.length >= beforeMirrorEvents + 2, "Mirror sync changes must broadcast SSE mirror events");

    // Verify /activities returns both paired activity and redacted mirrorTurns
    const actsRes = await httpReq(consolePort, { path: `/api/workspaces/${wsId}/activities?limit=50` });
    assert.equal(actsRes.status, 200, actsRes.body);
    const parsedActs = JSON.parse(actsRes.body) as {
      activities: ActivityItem[];
      mirrorTurns: Array<{
        threadId: string;
        webChatId: string;
        turnIndex: number;
        userText: string;
        thoughtsText: string;
        assistantText: string;
        streaming: boolean;
      }>;
    };
    const pairedAct = parsedActs.activities[0]!;
    assert.equal(pairedAct.threadId, sync1Data.threadId, "MCP tool call during streaming mirror must auto-pair to mirror thread");
    const mTurn = parsedActs.mirrorTurns.find((t) => t.webChatId === webChatId && t.turnIndex === 0);
    assert.ok(mTurn, "mirrorTurns must include the synced turn");
    assert.equal(mTurn!.threadId, sync1Data.threadId);
    assert.equal(mTurn!.streaming, false);
    assert.ok(mTurn!.assistantText.includes("## 检查结论"));
    const serializedAll = JSON.stringify(parsedActs);
    for (const secret of ["secret-title-tok-111", "secret-user-tok-222", "secret-thought-tok-333", "secret-reply-tok-444", mirrorToken]) {
      assert.ok(!serializedAll.includes(secret), `Secret ${secret} must never leak in activities/mirrorTurns`);
    }

    // Verify stopped workspace snapshot & activities still expose webChatId and mirrorTurns
    const stoppedMirror = WorkspaceRuntime.readStoppedMirrorTurns(join(dataDir, "workspaces", wsId), 50);
    assert.ok(stoppedMirror.some((t) => t.webChatId === webChatId && t.threadId === sync1Data.threadId));

    // Unassigned mirror thread (user left popup account on "自动匹配") is automatically claimed by MCP account
    const unassignedSync = await httpReq(consolePort, {
      method: "POST",
      path: "/api/mirror/sync",
      headers: {
        origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
        "content-type": "application/json",
        "x-lite-mirror-token": mirrorToken,
      },
      body: JSON.stringify({
        workspaceId: wsId,
        webChatId: "webchat_unassigned_claim_01",
        title: "未选账号自动认领测试",
        turns: [{ turnIndex: 0, userText: "触发工具认领", streaming: true }],
      }),
    });
    assert.equal(unassignedSync.status, 200, unassignedSync.body);
    const unassignedData = JSON.parse(unassignedSync.body) as { threadId: string };
    const initB2 = await mcpRpc(mcpPort, host, accountB.accessToken, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "b-mirror", version: "1" } },
    });
    assert.ok(initB2.sessionId, "Fresh session for accountB must initialize");
    const claimCall = await callTool(accountB, initB2.sessionId, "read_file", {
      Path: join(wsDir, "seed.txt"),
      chat_title: "不同主题也应并入镜像卡",
    });
    assert.equal(claimCall.isError, false, claimCall.text);
    assert.ok(claimCall.text.includes("alpha"), `Expected read_file output, got: ${claimCall.text}`);
    const afterClaimSnap = await getSnap();
    const claimedMirrorThr = afterClaimSnap.threads.find((t) => t.id === unassignedData.threadId);
    assert.equal(claimedMirrorThr?.clientId, accountB.clientId, "Unassigned streaming mirror thread must be claimed by MCP account");
    const afterClaimActs = (JSON.parse((await httpReq(consolePort, { path: `/api/workspaces/${wsId}/activities?limit=10` })).body) as { activities: ActivityItem[] }).activities;
    assert.equal(afterClaimActs[0]!.threadId, unassignedData.threadId, "MCP tool call must land inside the claimed mirror thread");

    // Placeholder title (first turn text when Gemini hasn't generated a sidebar title yet) is upgraded once the real title arrives,
    // while a manually renamed title must stay preserved.
    const placeholderChatId = "webchat_title_upgrade_01";
    const firstSync = await httpReq(consolePort, {
      method: "POST",
      path: "/api/mirror/sync",
      headers: {
        origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
        "content-type": "application/json",
        "x-lite-mirror-token": mirrorToken,
      },
      body: JSON.stringify({
        workspaceId: wsId,
        clientId: accountA.clientId,
        webChatId: placeholderChatId,
        title: "",
        turns: [{ turnIndex: 0, userText: "帮我检查顶栏布局和活动筛选栏", streaming: true }],
      }),
    });
    assert.equal(firstSync.status, 200, firstSync.body);
    const firstSyncData = JSON.parse(firstSync.body) as { threadId: string };
    assert.equal((await getSnap()).threads.find((t) => t.id === firstSyncData.threadId)?.title, "帮我检查顶栏布局和活动筛选栏");

    const titledSync = await httpReq(consolePort, {
      method: "POST",
      path: "/api/mirror/sync",
      headers: {
        origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
        "content-type": "application/json",
        "x-lite-mirror-token": mirrorToken,
      },
      body: JSON.stringify({
        workspaceId: wsId,
        clientId: accountA.clientId,
        webChatId: placeholderChatId,
        title: "优化顶栏与活动筛选栏",
        turns: [{ turnIndex: 0, userText: "帮我检查顶栏布局和活动筛选栏", assistantText: "好的", streaming: false }],
      }),
    });
    assert.equal(titledSync.status, 200, titledSync.body);
    assert.equal(
      (await getSnap()).threads.find((t) => t.id === firstSyncData.threadId)?.title,
      "优化顶栏与活动筛选栏",
      "Real Gemini sidebar title must replace temporary first-turn placeholder title",
    );

    const manualRename = await httpReq(consolePort, {
      method: "POST",
      path: `/api/workspaces/${wsId}/threads/${encodeURIComponent(firstSyncData.threadId)}/rename`,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "我手动改的标题" }),
    });
    assert.equal(manualRename.status, 200, manualRename.body);
    const syncAfterRename = await httpReq(consolePort, {
      method: "POST",
      path: "/api/mirror/sync",
      headers: {
        origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
        "content-type": "application/json",
        "x-lite-mirror-token": mirrorToken,
      },
      body: JSON.stringify({
        workspaceId: wsId,
        clientId: accountA.clientId,
        webChatId: placeholderChatId,
        title: "Gemini 新标题不应覆盖手动重命名",
        turns: [{ turnIndex: 0, userText: "帮我检查顶栏布局和活动筛选栏", assistantText: "已更新", streaming: false }],
      }),
    });
    assert.equal(syncAfterRename.status, 200, syncAfterRename.body);
    assert.equal(
      (await getSnap()).threads.find((t) => t.id === firstSyncData.threadId)?.title,
      "我手动改的标题",
      "Manual thread rename must not be overwritten by later mirror syncs",
    );
  });
});

describe("Gemini Workspace Lite activity schema migration", () => {
  it("migrates a legacy mcp_activity_calls table without losing rows and recomputes meta", () => {
    const rootDir = mkdtempSync(join(tmpdir(), "gw-lite-migrate-"));
    try {
      const stateDir = join(rootDir, "state");
      mkdirSync(stateDir, { recursive: true });
      const dbFile = join(stateDir, "gemini-workspace.sqlite");
      const raw = openSqlite(dbFile);
      raw.exec(`
        create table mcp_activity_calls (
          id integer primary key autoincrement,
          created_at text not null,
          mcp_session_id text not null,
          tool text not null,
          args_json text not null,
          output_preview text not null,
          duration_ms integer not null,
          is_error integer not null default 0
        );
      `);
      raw.prepare(
        `insert into mcp_activity_calls
          (created_at, mcp_session_id, tool, args_json, output_preview, duration_ms, is_error)
         values (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "2026-12-29T10:00:00.000Z",
        "legacy-session",
        "edit_file",
        JSON.stringify({ Path: join(rootDir, "legacy.txt"), Target: "old line", Replacement: "new line" }),
        "Made 1 replacement",
        12,
        0,
      );
      raw.close();

      // First open runs idempotent ALTER TABLE migrations.
      const migrated = openDatabase(stateDir);
      const cols = (migrated.sqlite.prepare("pragma table_info(mcp_activity_calls)").all() as Array<{ name?: string }>)
        .map((c) => c.name);
      for (const name of ["call_id", "parent_call_id", "intent", "meta_json", "client_id", "thread_id", "user_prompt"]) {
        assert.ok(cols.includes(name), `Missing migrated column ${name}`);
      }
      const rowCount = migrated.sqlite.prepare("select count(*) as n from mcp_activity_calls").get() as { n?: number };
      assert.equal(Number(rowCount.n), 1, "Legacy row must survive migration");
      migrated.close();

      // Second open is idempotent.
      const reopened = openDatabase(stateDir);
      reopened.close();

      const store = new ActivityStore(stateDir, 500);
      try {
        const threads = store.listThreads();
        assert.equal(threads.length, 1, "Legacy rows must be backfilled into a persistent logical thread");
        const items = store.toActivityItems(10);
        assert.equal(items.length, 1);
        const item = items[0]!;
        assert.equal(item.tool, "edit_file");
        assert.equal(item.threadId, threads[0]!.id, "Legacy activity row must link to backfilled thread");
        assert.ok(item.callId, "Legacy row gets a fallback callId");
        assert.equal(item.meta.kind, "edit");
        if (item.meta.kind === "edit") {
          assert.equal(item.meta.files[0]?.added, 1);
          assert.equal(item.meta.files[0]?.removed, 1);
        }
        assert.ok(typeof item.argsPreview === "string" && item.argsPreview.length > 0);
        assert.ok(typeof item.outputPreview === "string" && item.outputPreview.length > 0);
      } finally {
        store.close();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("links subagent threads under parentThreadId without hijacking the active main thread", () => {
    const rootDir = mkdtempSync(join(tmpdir(), "gw-lite-subagent-"));
    try {
      const stateDir = join(rootDir, "state");
      mkdirSync(stateDir, { recursive: true });
      const store = new ActivityStore(stateDir, 500);
      try {
        const mainId = store.resolveOrCreateThread("acct-main", {
          chatTitle: "主对话任务",
          mcpSessionId: "sess-main",
        });
        const subId1 = store.resolveOrCreateThread("acct-main", {
          parentThreadId: mainId,
          agentRole: "前端组件子代理",
          chatTitle: "实现预览面板",
          mcpSessionId: "sess-sub-1",
        });
        const subId1Again = store.resolveOrCreateThread("acct-main", {
          parentThreadId: mainId,
          agentRole: "前端组件子代理",
          chatTitle: "实现预览面板",
          mcpSessionId: "sess-sub-1",
        });
        assert.notEqual(subId1, mainId, "Subagent must get its own child thread ID");
        assert.equal(subId1Again, subId1, "Repeated subagent calls must reuse the same child thread");

        // A normal main-thread call without chat_title must still resolve to mainId, not subId1.
        const mainAgain = store.resolveOrCreateThread("acct-main", {
          mcpSessionId: "sess-other-main",
        });
        assert.equal(mainAgain, mainId, "Subagent thread must never hijack default active main thread");

        const threads = store.listThreads();
        const mainSummary = threads.find((t) => t.id === mainId);
        const subSummary = threads.find((t) => t.id === subId1);
        assert.ok(mainSummary, "Main thread must be listed");
        assert.ok(subSummary, "Subagent thread must be listed");
        assert.equal(mainSummary.kind, undefined);
        assert.equal(subSummary.kind, "subagent");
        assert.equal(subSummary.parentThreadId, mainId);
        assert.equal(subSummary.agentRole, "前端组件子代理");
      } finally {
        store.close();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
