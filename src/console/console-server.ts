import { timingSafeEqual } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import { assertPathAllowed, buildDefaultDeniedPaths } from "../engine/path-jail.js";
import { redactSecrets as redactSecretText } from "../engine/sanitize.js";
import { discoverLocalSkills } from "../engine/skills.js";
import type { ConfigStore, UpdateWorkspacePatch } from "../runtime/config-store.js";
import type { McpGateway } from "../runtime/mcp-gateway.js";
import type { TunnelManager } from "../runtime/tunnel-manager.js";
import {
  LITE_VERSION,
  type ConsoleSseEvent,
  type ConsoleStateResponse,
  type WorkspaceSnapshot,
} from "../types.js";

const SSE_HEARTBEAT_MS = 25_000;
const CONSOLE_SESSION_COOKIE = "lite_console_session";
const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const SENSITIVE_KEY_RE = /^(ownerToken|mirrorToken|mirror_token|x-lite-mirror-token|password|secret|token|authorization|cookie|consoleAuthToken|apiKey)$/i;
const MIRROR_EXTENSION_PATHS = new Set(["/api/mirror/ping", "/api/mirror/sync"]);

export interface ConsoleServerOptions {
  configStore: ConfigStore;
  gateway: McpGateway;
  tunnel: TunnelManager;
  publicDir: string;
  extensionDir?: string;
  consoleAuthToken?: string;
  onExitAll: () => void;
}

export interface ConsoleServerHandle {
  app: express.Express;
  broadcast: (ev: ConsoleSseEvent) => void;
  closeSseClients: () => void;
}

function getParam(raw: string | string[] | undefined): string {
  if (Array.isArray(raw)) return raw[0] ?? "";
  return typeof raw === "string" ? raw : "";
}

function getErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) return err.message;
  return fallback;
}

function isClientValidationError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message;
  return (
    msg.includes("不能为空") ||
    msg.includes("格式无效") ||
    msg.includes("绝对路径") ||
    msg.includes("已存在") ||
    msg.includes("已被工作区") ||
    msg.includes("至少需要保留一个") ||
    msg.includes("非法的工作区") ||
    msg.includes("别名") ||
    msg.includes("租约") ||
    msg.includes("重复") ||
    msg.includes("冲突") ||
    msg.includes("只读") ||
    msg.includes("无效")
  );
}

function isNotFoundError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.message.includes("未找到工作区") ||
    err.message.includes("未找到任务") ||
    err.message.includes("未找到归档任务") ||
    err.message.includes("未找到后台任务")
  );
}

function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function extractHostHostname(rawHost: string | undefined): string {
  if (!rawHost) return "";
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed) return "";
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end >= 0 ? trimmed.slice(0, end + 1) : "";
  }
  const colonIdx = trimmed.indexOf(":");
  return colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed;
}

function timingSafeMatch(provided: string | undefined, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function parseCookieValue(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    if (key !== name) continue;
    const rawVal = part.slice(eqIdx + 1).trim();
    try {
      return decodeURIComponent(rawVal);
    } catch {
      return rawVal;
    }
  }
  return undefined;
}

function isAuthorizedRequest(req: Request, expectedToken: string): boolean {
  const cookieToken = parseCookieValue(req.headers.cookie, CONSOLE_SESSION_COOKIE);
  if (timingSafeMatch(cookieToken, expectedToken)) return true;
  const headerToken = req.headers["x-lite-token"];
  if (typeof headerToken === "string" && timingSafeMatch(headerToken.trim(), expectedToken)) return true;
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && /^Bearer\s+/i.test(authHeader)) {
    const bearer = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (timingSafeMatch(bearer, expectedToken)) return true;
  }
  return false;
}

function isAllowedMirrorOrigin(origin: string): boolean {
  const trimmed = origin.trim();
  if (!trimmed) return true;
  if (/^chrome-extension:\/\/[a-z0-9]{16,64}$/i.test(trimmed)) return true;
  try {
    const url = new URL(trimmed);
    return (url.protocol === "http:" || url.protocol === "https:") && ALLOWED_LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function isAuthorizedMirrorRequest(req: Request, expectedMirrorToken: string): boolean {
  if (!isLoopbackAddress(req.socket.remoteAddress)) return false;
  const raw = req.headers["x-lite-mirror-token"];
  if (typeof raw !== "string") return false;
  return timingSafeMatch(raw.trim(), expectedMirrorToken);
}

function redactSecrets(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactSecrets(item, seen));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_RE.test(k)) continue;
    out[k] = redactSecrets(v, seen);
  }
  return out;
}

const LOGIN_REQUIRED_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Lite · 需要访问令牌</title>
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;
    font-family:"Segoe UI Variable Text","Noto Sans SC","Microsoft YaHei UI",sans-serif;
    color:#1c2a25;background:radial-gradient(900px 560px at 8% -10%,#ffe6d5 0%,transparent 60%),radial-gradient(840px 520px at 104% 6%,#dcefe5 0%,transparent 56%),#f5f1ea;}
  main{max-width:420px;width:100%;background:#fffdf8;border:1px solid rgba(28,42,37,.08);
    border-radius:24px;padding:28px 26px;box-shadow:0 16px 44px rgba(92,72,44,.08);}
  h1{margin:0 0 10px;font-size:20px;font-weight:600;letter-spacing:0;color:#16241f;}
  p{margin:0;font-size:13px;line-height:1.7;color:#5b6960;}
  code{font-family:"Cascadia Code","Cascadia Mono",monospace;background:#f3eee5;padding:2px 6px;border-radius:6px;font-size:12px;color:#1c2a25;}
</style>
</head>
<body>
<main>
  <h1>需要控制台访问令牌</h1>
  <p>当前实例已启用本地访问保护（<code>LITE_CONSOLE_AUTH=1</code>）。请使用启动终端中打印的一次性本地登录链接打开控制台。</p>
</main>
</body>
</html>`;

function sendError(res: Response, status: number, message: string): void {
  res.status(status).json({ error: message });
}

function formatSseMessage(ev: ConsoleSseEvent): string {
  return `data: ${JSON.stringify(ev)}\n\n`;
}

function findWorkspaceSnapshot(
  configStore: ConfigStore,
  gateway: McpGateway,
  id: string,
): WorkspaceSnapshot | undefined {
  const cfg = configStore.getWorkspace(id);
  if (!cfg) return undefined;
  return gateway.getWorkspaceSnapshot(cfg);
}

function buildStateResponse(options: ConsoleServerOptions): ConsoleStateResponse {
  const ports = options.configStore.getPorts();
  return {
    version: LITE_VERSION,
    mcpPort: ports.mcpPort,
    consolePort: ports.consolePort,
    workspaces: options.gateway.getAllSnapshots(options.configStore.listWorkspaces()),
    tunnel: options.tunnel.getSnapshot(),
  };
}

export function createConsoleServer(options: ConsoleServerOptions): ConsoleServerHandle {
  const { configStore, gateway, tunnel, publicDir, onExitAll } = options;
  const app = express();
  const sseClients = new Set<Response>();
  let exitTriggered = false;

  const broadcast = (ev: ConsoleSseEvent): void => {
    if (sseClients.size === 0) return;
    const chunk = formatSseMessage(ev);
    for (const client of sseClients) {
      if (client.writableEnded || client.destroyed) {
        sseClients.delete(client);
        continue;
      }
      try {
        client.write(chunk);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  const heartbeat = setInterval(() => {
    if (sseClients.size === 0) return;
    for (const client of sseClients) {
      if (client.writableEnded || client.destroyed) {
        sseClients.delete(client);
        continue;
      }
      try {
        client.write(": ping\n\n");
      } catch {
        sseClients.delete(client);
      }
    }
  }, SSE_HEARTBEAT_MS);
  heartbeat.unref();

  const closeSseClients = (): void => {
    clearInterval(heartbeat);
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // Ignore stream close errors during shutdown.
      }
    }
    sseClients.clear();
  };

  const broadcastState = (): void => {
    broadcast({
      type: "state",
      payload: buildStateResponse(options),
      ts: new Date().toISOString(),
    });
  };

  const broadcastWorkspace = (snapshot: WorkspaceSnapshot): void => {
    broadcast({
      type: "workspace",
      workspaceId: snapshot.id,
      payload: snapshot,
      ts: new Date().toISOString(),
    });
  };

  app.disable("x-powered-by");

  // Anti-DNS-rebinding Host validation & anti-CSRF Origin validation.
  app.use((req: Request, res: Response, next: NextFunction) => {
    const hostname = extractHostHostname(req.headers.host);
    if (!ALLOWED_LOOPBACK_HOSTS.has(hostname)) {
      sendError(res, 403, "仅允许本机回环 Host 访问。");
      return;
    }

    if (req.path === "/api" || req.path.startsWith("/api/")) {
      const origin = req.headers.origin;
      const isMirrorExtRoute = MIRROR_EXTENSION_PATHS.has(req.path);
      if (isMirrorExtRoute) {
        if (!isLoopbackAddress(req.socket.remoteAddress)) {
          sendError(res, 403, "仅允许本机回环地址访问镜像同步接口。");
          return;
        }
        if (typeof origin === "string" && origin.trim()) {
          if (!isAllowedMirrorOrigin(origin)) {
            sendError(res, 403, "拒绝跨站请求。");
            return;
          }
          res.setHeader("Access-Control-Allow-Origin", origin.trim());
          res.setHeader("Vary", "Origin");
          res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
          res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Lite-Mirror-Token");
        }
        if (req.method === "OPTIONS") {
          res.status(204).end();
          return;
        }
      } else if (typeof origin === "string" && origin.trim()) {
        let originHostname = "";
        try {
          originHostname = new URL(origin.trim()).hostname.toLowerCase();
        } catch {
          sendError(res, 403, "拒绝跨站请求。");
          return;
        }
        if (!ALLOWED_LOOPBACK_HOSTS.has(originHostname)) {
          sendError(res, 403, "拒绝跨站请求。");
          return;
        }
      }
    }

    next();
  });

  // Optional console access token (enabled when LITE_CONSOLE_AUTH=1).
  if (options.consoleAuthToken) {
    const expectedToken = options.consoleAuthToken;
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (MIRROR_EXTENSION_PATHS.has(req.path) && isAuthorizedMirrorRequest(req, configStore.getMirrorToken())) {
        next();
        return;
      }

      if (req.method === "GET" && req.path === "/" && typeof req.query.token === "string") {
        if (timingSafeMatch(req.query.token, expectedToken)) {
          res.setHeader(
            "Set-Cookie",
            `${CONSOLE_SESSION_COOKIE}=${encodeURIComponent(expectedToken)}; HttpOnly; SameSite=Strict; Path=/`,
          );
          res.setHeader("Cache-Control", "no-store");
          res.redirect(302, "/");
          return;
        }
      }

      if (isAuthorizedRequest(req, expectedToken)) {
        next();
        return;
      }

      if (req.path === "/api" || req.path.startsWith("/api/")) {
        sendError(res, 401, "需要控制台访问令牌。");
        return;
      }

      if (req.path === "/" || req.path === "/index.html") {
        res.status(401);
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.setHeader("Cache-Control", "no-store");
        res.send(LOGIN_REQUIRED_HTML);
        return;
      }

      next();
    });
  }

  app.use(express.json({ limit: "2mb" }));

  app.get("/api/state", (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(buildStateResponse(options));
  });

  app.get("/api/workspaces/:id/owner-password", (req: Request, res: Response) => {
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      sendError(res, 403, "仅允许本机回环地址读取 Owner Password。");
      return;
    }
    const id = getParam(req.params.id);
    if (!configStore.getWorkspace(id)) {
      sendError(res, 404, `未找到工作区：“${id}”。`);
      return;
    }
    try {
      const ownerToken = configStore.getOwnerToken(id);
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Pragma", "no-cache");
      res.json({ ownerToken });
    } catch (err) {
      sendError(res, 500, getErrorMessage(err, "读取 Owner Password 失败。"));
    }
  });

  app.get("/api/events", (req: Request, res: Response) => {
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    sseClients.add(res);
    const initial: ConsoleSseEvent = {
      type: "state",
      payload: buildStateResponse(options),
      ts: new Date().toISOString(),
    };
    res.write(formatSseMessage(initial));

    const cleanup = (): void => {
      sseClients.delete(res);
    };
    req.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);
  });

  app.post("/api/workspaces", (req: Request, res: Response) => {
    const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : null;
    if (!body) {
      sendError(res, 400, "请求体必须是 JSON 对象。");
      return;
    }
    const name = typeof body.name === "string" ? body.name : "";
    const wsPath = typeof body.path === "string" ? body.path : "";
    const host = typeof body.host === "string" ? body.host : "";
    const aliasHosts = Array.isArray(body.aliasHosts)
      ? body.aliasHosts.filter((h): h is string => typeof h === "string")
      : undefined;
    const skillPaths = Array.isArray(body.skillPaths)
      ? body.skillPaths.filter((p): p is string => typeof p === "string")
      : undefined;
    const disabledSkills = Array.isArray(body.disabledSkills)
      ? body.disabledSkills.filter((s): s is string => typeof s === "string")
      : undefined;
    const codeMode = typeof body.codeMode === "boolean" ? body.codeMode : undefined;
    const readOnly = typeof body.readOnly === "boolean" ? body.readOnly : undefined;
    const pathJail = typeof body.pathJail === "boolean" ? body.pathJail : undefined;
    const writeLeaseTtlMs =
      typeof body.writeLeaseTtlMs === "number" && Number.isFinite(body.writeLeaseTtlMs)
        ? body.writeLeaseTtlMs
        : undefined;

    try {
      const created = configStore.addWorkspace({
        name,
        path: wsPath,
        host,
        ...(aliasHosts !== undefined ? { aliasHosts } : {}),
        ...(skillPaths !== undefined ? { skillPaths } : {}),
        ...(disabledSkills !== undefined ? { disabledSkills } : {}),
        ...(codeMode !== undefined ? { codeMode } : {}),
        ...(readOnly !== undefined ? { readOnly } : {}),
        ...(pathJail !== undefined ? { pathJail } : {}),
        ...(writeLeaseTtlMs !== undefined ? { writeLeaseTtlMs } : {}),
      });
      broadcastState();
      const snapshot = findWorkspaceSnapshot(configStore, gateway, created.id);
      if (snapshot) {
        res.status(201).json(snapshot);
        return;
      }
      res.status(201).json({
        id: created.id,
        name: created.name,
        path: created.path,
        host: created.host,
        aliasHosts: created.aliasHosts ?? [],
        status: "stopped",
        sessions: 0,
        subagents: 0,
        activeSessions: 0,
        runningJobs: 0,
        updated: "刚刚",
        lastClient: "",
        clientAlias: "",
        lastTool: "",
        autoState: "暂无活动",
        branch: "",
        taskTitle: "等待新任务",
        handoff: "",
        todos: [],
        jobs: [],
        skills: [],
        activities: [],
        activityTotal: 0,
        progress: 0,
        progressText: "0 / 0",
        readOnly: Boolean(created.readOnly),
        pathJail: created.pathJail !== false,
        codeMode: Boolean(created.codeMode),
        writeLease: null,
        writeLeases: [],
        archivedCount: 0,
        sessionSummaries: [],
        accountSummaries: [],
        threads: [],
      } satisfies WorkspaceSnapshot);
    } catch (err) {
      const status = isClientValidationError(err) ? 400 : 500;
      sendError(res, status, getErrorMessage(err, "创建工作区失败。"));
    }
  });

  app.patch("/api/workspaces/:id", async (req: Request, res: Response) => {
    const id = getParam(req.params.id);
    const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : null;
    if (!body) {
      sendError(res, 400, "请求体必须是 JSON 对象。");
      return;
    }

    const patch: UpdateWorkspacePatch = {};
    if (typeof body.name === "string") patch.name = body.name;
    if (typeof body.path === "string") patch.path = body.path;
    if (typeof body.host === "string") patch.host = body.host;
    if (Array.isArray(body.aliasHosts)) {
      patch.aliasHosts = body.aliasHosts.filter((h): h is string => typeof h === "string");
    }
    if (Array.isArray(body.skillPaths)) {
      patch.skillPaths = body.skillPaths.filter((p): p is string => typeof p === "string");
    }
    if (Array.isArray(body.disabledSkills)) {
      patch.disabledSkills = body.disabledSkills.filter((s): s is string => typeof s === "string");
    }
    if (typeof body.codeMode === "boolean") patch.codeMode = body.codeMode;
    if (typeof body.readOnly === "boolean") patch.readOnly = body.readOnly;
    if (typeof body.pathJail === "boolean") patch.pathJail = body.pathJail;
    if (typeof body.writeLeaseTtlMs === "number" && Number.isFinite(body.writeLeaseTtlMs)) {
      patch.writeLeaseTtlMs = body.writeLeaseTtlMs;
    }
    if (typeof body.autoStart === "boolean") patch.autoStart = body.autoStart;

    try {
      const updated = configStore.updateWorkspace(id, patch);
      const restarted = await gateway.restartIfRunning(updated);
      broadcastState();
      res.json(restarted ?? gateway.getWorkspaceSnapshot(updated));
    } catch (err) {
      const status = isNotFoundError(err) ? 404 : isClientValidationError(err) ? 400 : 500;
      sendError(res, status, getErrorMessage(err, "更新工作区失败。"));
    }
  });

  app.delete("/api/workspaces/:id", async (req: Request, res: Response) => {
    const id = getParam(req.params.id);
    if (!configStore.getWorkspace(id)) {
      sendError(res, 404, `未找到工作区：“${id}”。`);
      return;
    }
    if (configStore.listWorkspaces().length <= 1) {
      sendError(res, 400, "至少需要保留一个工作区，无法删除最后一个工作区。");
      return;
    }
    try {
      await gateway.stopWorkspace(id);
      configStore.deleteWorkspace(id);
      broadcastState();
      res.json({ ok: true });
    } catch (err) {
      const status = isNotFoundError(err) ? 404 : isClientValidationError(err) ? 400 : 500;
      sendError(res, status, getErrorMessage(err, "删除工作区失败。"));
    }
  });

  app.post("/api/workspaces/:id/start", async (req: Request, res: Response) => {
    const id = getParam(req.params.id);
    const cfg = configStore.getWorkspace(id);
    if (!cfg) {
      sendError(res, 404, `未找到工作区：“${id}”。`);
      return;
    }
    try {
      const snapshot = await gateway.startWorkspace(cfg);
      broadcastWorkspace(snapshot);
      res.json(snapshot);
    } catch (err) {
      sendError(res, 500, getErrorMessage(err, "启动工作区失败。"));
    }
  });

  app.post("/api/workspaces/:id/stop", async (req: Request, res: Response) => {
    const id = getParam(req.params.id);
    const cfg = configStore.getWorkspace(id);
    if (!cfg) {
      sendError(res, 404, `未找到工作区：“${id}”。`);
      return;
    }
    try {
      await gateway.stopWorkspace(id);
      const snapshot = gateway.getWorkspaceSnapshot(cfg);
      broadcastWorkspace(snapshot);
      res.json(snapshot);
    } catch (err) {
      sendError(res, 500, getErrorMessage(err, "停止工作区失败。"));
    }
  });

  app.post("/api/workspaces/:id/archive", (req: Request, res: Response) => {
    const id = getParam(req.params.id);
    const cfg = configStore.getWorkspace(id);
    if (!cfg) {
      sendError(res, 404, `未找到工作区：“${id}”。`);
      return;
    }
    try {
      const snapshot = gateway.archiveTask(id);
      if (!snapshot) {
        sendError(res, 409, "请先启动工作区后再归档当前任务。");
        return;
      }
      broadcastWorkspace(snapshot);
      res.json(snapshot);
    } catch (err) {
      sendError(res, isNotFoundError(err) ? 404 : 500, getErrorMessage(err, "归档任务失败。"));
    }
  });

  app.get("/api/workspaces/:id/activities", (req: Request, res: Response) => {
    const id = getParam(req.params.id);
    if (!configStore.getWorkspace(id)) {
      sendError(res, 404, `未找到工作区：“${id}”。`);
      return;
    }
    try {
      const rawLimit = typeof req.query.limit === "string" ? Number(req.query.limit) : undefined;
      const limit =
        rawLimit !== undefined && Number.isInteger(rawLimit) && rawLimit > 0
          ? Math.min(rawLimit, 500)
          : 300;
      const activities = gateway.getActivities(id, limit) ?? [];
      const mirrorTurns = gateway.getMirrorTurns(id, 200) ?? [];
      res.setHeader("Cache-Control", "no-store");
      res.json({ activities, mirrorTurns });
    } catch (err) {
      sendError(res, isNotFoundError(err) ? 404 : 500, getErrorMessage(err, "读取活动记录失败。"));
    }
  });

  app.get("/api/workspaces/:id/skill-content", (req: Request, res: Response) => {
    const id = getParam(req.params.id);
    const ws = configStore.getWorkspace(id);
    if (!ws) {
      sendError(res, 404, `未找到工作区：“${id}”。`);
      return;
    }
    const rawName = typeof req.query.name === "string" ? req.query.name.trim() : "";
    if (!rawName) {
      sendError(res, 400, "缺少技能名称参数 name。");
      return;
    }
    try {
      const discovered = discoverLocalSkills({
        enabled: true,
        paths: ws.skillPaths ?? [],
        workspaceDir: ws.path,
        disabledSkills: ws.disabledSkills ?? [],
      });
      const hit = discovered.find((s) => s.name === rawName);
      if (!hit || !hit.path || !existsSync(hit.path)) {
        sendError(res, 404, `未找到技能：“${rawName}”。`);
        return;
      }
      const stat = statSync(hit.path);
      if (!stat.isFile()) {
        sendError(res, 400, "技能路径不是有效文件。");
        return;
      }
      const MAX_SKILL_BYTES = 128 * 1024;
      const buf = readFileSync(hit.path);
      const truncated = buf.length > MAX_SKILL_BYTES;
      const text = (truncated ? buf.subarray(0, MAX_SKILL_BYTES) : buf).toString("utf8");
      res.setHeader("Cache-Control", "no-store");
      res.json({
        name: hit.name,
        path: hit.path,
        source: hit.source,
        content: redactSecretText(text),
        truncated,
      });
    } catch (err) {
      sendError(res, 500, getErrorMessage(err, "读取技能正文失败。"));
    }
  });

  const SKIP_SEARCH_DIRS = new Set([
    "node_modules",
    ".git",
    "dist",
    "build",
    ".next",
    "coverage",
    "vendor",
    ".cache",
  ]);

  const findRelativeCandidateInWorkspace = (wsRoot: string, rawRel: string): string | null => {
    const cleanRel = rawRel.replace(/^[/\\]+/, "");
    if (!cleanRel) return null;
    const queue: Array<{ dir: string; depth: number }> = [{ dir: wsRoot, depth: 0 }];
    let visited = 0;
    const MAX_DIRS = 160;
    const MAX_DEPTH = 4;
    while (queue.length > 0 && visited < MAX_DIRS) {
      const cur = queue.shift()!;
      visited += 1;
      const candidate = resolve(cur.dir, cleanRel);
      if (existsSync(candidate)) {
        try {
          if (statSync(candidate).isFile()) return candidate;
        } catch {
          // ignore unreadable candidate
        }
      }
      if (cur.depth >= MAX_DEPTH) continue;
      let entries;
      try {
        entries = readdirSync(cur.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
        if (SKIP_SEARCH_DIRS.has(ent.name) || ent.name.startsWith(".")) continue;
        queue.push({ dir: join(cur.dir, ent.name), depth: cur.depth + 1 });
      }
    }
    return null;
  };

  const resolvePreviewTargetPath = (wsRoot: string, rawPath: string): string => {
    const direct = isAbsolute(rawPath) ? resolve(rawPath) : resolve(wsRoot, rawPath);
    if (existsSync(direct) || isAbsolute(rawPath)) return direct;
    return findRelativeCandidateInWorkspace(wsRoot, rawPath) ?? direct;
  };

  app.get("/api/workspaces/:id/file-preview", (req: Request, res: Response) => {
    const id = getParam(req.params.id);
    const ws = configStore.getWorkspace(id);
    if (!ws) {
      sendError(res, 404, `未找到工作区：“${id}”。`);
      return;
    }
    const rawPath = typeof req.query.path === "string" ? req.query.path.trim() : "";
    if (!rawPath) {
      sendError(res, 400, "缺少文件路径参数 path。");
      return;
    }
    const targetPath = resolvePreviewTargetPath(ws.path, rawPath);
    let resolved = targetPath;
    try {
      resolved = assertPathAllowed(targetPath, "read", {
        enabled: true,
        workspaceRoot: ws.path,
        readOnlyDirs: [],
        deniedPaths: buildDefaultDeniedPaths([configStore.getDataDir()]),
      });
    } catch (err) {
      sendError(res, 403, getErrorMessage(err, "禁止预览工作区边界外或受保护的文件。"));
      return;
    }
    if (basename(resolved).toLowerCase() === "auth.json") {
      sendError(res, 403, "禁止预览受保护的认证文件。");
      return;
    }
    if (!existsSync(resolved)) {
      sendError(res, 404, "未找到目标文件。");
      return;
    }
    try {
      const stat = statSync(resolved);
      if (!stat.isFile()) {
        sendError(res, 400, "目标路径不是普通文件。");
        return;
      }
      const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;
      const buf = readFileSync(resolved);
      const sampleLen = Math.min(buf.length, 4096);
      for (let i = 0; i < sampleLen; i += 1) {
        if (buf[i] === 0) {
          sendError(res, 415, "不支持预览二进制文件。");
          return;
        }
      }
      const truncated = buf.length > MAX_PREVIEW_BYTES;
      const text = (truncated ? buf.subarray(0, MAX_PREVIEW_BYTES) : buf).toString("utf8");
      res.setHeader("Cache-Control", "no-store");
      res.json({
        path: resolved,
        content: redactSecretText(text),
        truncated,
        size: stat.size,
      });
    } catch (err) {
      sendError(res, 500, getErrorMessage(err, "读取文件预览失败。"));
    }
  });

  const PREVIEW_ASSET_MIME: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".txt": "text/plain; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
  };

  const SANDBOX_HTML_SHIM = `<script>(function(){var mk=function(){var m=Object.create(null);return{getItem:function(k){return Object.prototype.hasOwnProperty.call(m,k)?m[k]:null;},setItem:function(k,v){m[k]=String(v);},removeItem:function(k){delete m[k];},clear:function(){m=Object.create(null);},key:function(i){return Object.keys(m)[i]||null;},get length(){return Object.keys(m).length;}};};['localStorage','sessionStorage'].forEach(function(n){try{var s=window[n];s.setItem('__p','1');s.removeItem('__p');}catch(e){try{Object.defineProperty(window,n,{value:mk(),configurable:true});}catch(_){}}});var errs=[];var showErr=function(){if(!errs.length||!document.body)return;if((document.body.innerText||'').trim().length>24)return;if(document.getElementById('__lite_prev_err'))return;var d=document.createElement('div');d.id='__lite_prev_err';d.style.cssText='margin:18px;padding:14px 16px;border-radius:10px;border:1px solid #e6c999;background:#fff8eb;color:#6e440d;font:13px/1.6 system-ui,sans-serif;';d.innerHTML='<strong>沙盒预览提示</strong><div style="margin-top:4px">该 HTML 页面在隔离沙盒中运行脚本时遇到限制或异常（例如需要访问后端 API），可点击右上角 <b>新标签页打开</b> 查看完整页面。</div><pre style="margin:8px 0 0;padding:8px 10px;background:rgba(0,0,0,.05);border-radius:6px;white-space:pre-wrap;font-size:11.5px;overflow:auto"></pre>';d.querySelector('pre').textContent=errs.slice(0,3).join('\\n');document.body.appendChild(d);};window.addEventListener('error',function(ev){errs.push(ev.message||'Script error');setTimeout(showErr,400);});window.addEventListener('unhandledrejection',function(ev){var r=ev&&ev.reason;errs.push(r&&r.message?r.message:String(r||'Unhandled rejection'));setTimeout(showErr,400);});})();</script>`;

  const injectSandboxShim = (rawHtml: string): string => {
    if (/<head(\s[^>]*)?>/i.test(rawHtml)) {
      return rawHtml.replace(/<head(\s[^>]*)?>/i, (m) => `${m}\n${SANDBOX_HTML_SHIM}\n`);
    }
    if (/<html(\s[^>]*)?>/i.test(rawHtml)) {
      return rawHtml.replace(/<html(\s[^>]*)?>/i, (m) => `${m}\n<head>${SANDBOX_HTML_SHIM}</head>\n`);
    }
    return `<!DOCTYPE html><html><head><meta charset="utf-8">${SANDBOX_HTML_SHIM}</head><body>${rawHtml}</body></html>`;
  };

  app.get(/^\/api\/workspaces\/([^/]+)\/preview-asset\/(.+)$/, (req: Request, res: Response) => {
    const rawId = req.params[0] ?? "";
    const rawRel = req.params[1] ?? "";
    let id = "";
    let relPath = "";
    try {
      id = decodeURIComponent(rawId);
      relPath = decodeURIComponent(rawRel);
    } catch {
      sendError(res, 400, "无效的预览资源路径编码。");
      return;
    }
    const ws = configStore.getWorkspace(id);
    if (!ws) {
      sendError(res, 404, `未找到工作区：“${id}”。`);
      return;
    }
    const targetPath = resolvePreviewTargetPath(ws.path, relPath);
    let resolved = targetPath;
    try {
      resolved = assertPathAllowed(targetPath, "read", {
        enabled: true,
        workspaceRoot: ws.path,
        readOnlyDirs: [],
        deniedPaths: buildDefaultDeniedPaths([configStore.getDataDir()]),
      });
    } catch (err) {
      sendError(res, 403, getErrorMessage(err, "禁止访问工作区边界外或受保护的文件。"));
      return;
    }
    if (basename(resolved).toLowerCase() === "auth.json") {
      sendError(res, 403, "禁止访问受保护的认证文件。");
      return;
    }
    if (!existsSync(resolved)) {
      sendError(res, 404, "未找到预览资源文件。");
      return;
    }
    try {
      const stat = statSync(resolved);
      if (!stat.isFile()) {
        sendError(res, 400, "目标路径不是普通文件。");
        return;
      }
      const MAX_ASSET_BYTES = 10 * 1024 * 1024;
      if (stat.size > MAX_ASSET_BYTES) {
        sendError(res, 413, "预览资源超过 10 MB 上限。");
        return;
      }
      const ext = extname(resolved).toLowerCase();
      res.setHeader("Content-Type", PREVIEW_ASSET_MIME[ext] ?? "application/octet-stream");
      res.setHeader("Cache-Control", "no-store");
      if ((ext === ".html" || ext === ".htm") && req.query.sandbox === "1") {
        const html = readFileSync(resolved, "utf8");
        res.send(injectSandboxShim(html));
        return;
      }
      res.send(readFileSync(resolved));
    } catch (err) {
      sendError(res, 500, getErrorMessage(err, "读取预览资源失败。"));
    }
  });

  // Local console-only endpoints for viewing/rotating the browser mirror token.
  app.get("/api/mirror/token", (req: Request, res: Response) => {
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      sendError(res, 403, "仅允许本机回环地址读取镜像令牌。");
      return;
    }
    try {
      const mirrorToken = configStore.getMirrorToken();
      const ports = configStore.getPorts();
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Pragma", "no-cache");
      res.json({
        mirrorToken,
        consoleUrl: `http://127.0.0.1:${ports.consolePort}`,
        extensionDir: options.extensionDir ?? "",
      });
    } catch (err) {
      sendError(res, 500, getErrorMessage(err, "读取镜像令牌失败。"));
    }
  });

  app.post("/api/mirror/token/rotate", (req: Request, res: Response) => {
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      sendError(res, 403, "仅允许本机回环地址轮换镜像令牌。");
      return;
    }
    try {
      const mirrorToken = configStore.rotateMirrorToken();
      res.setHeader("Cache-Control", "no-store");
      res.json({ mirrorToken });
    } catch (err) {
      sendError(res, 500, getErrorMessage(err, "轮换镜像令牌失败。"));
    }
  });

  // Authenticated passive browser extension endpoints (require X-Lite-Mirror-Token + loopback).
  app.get("/api/mirror/ping", (req: Request, res: Response) => {
    if (!isAuthorizedMirrorRequest(req, configStore.getMirrorToken())) {
      sendError(res, 401, "镜像令牌无效或缺失。");
      return;
    }
    const snapshots = gateway.getAllSnapshots(configStore.listWorkspaces());
    res.setHeader("Cache-Control", "no-store");
    res.json({
      ok: true,
      version: LITE_VERSION,
      workspaces: snapshots.map((w) => ({
        id: w.id,
        name: w.name,
        status: w.status,
        accounts: w.accountSummaries.map((a) => ({
          clientId: a.clientId,
          label: a.label,
          status: a.status,
        })),
      })),
    });
  });

  app.post("/api/mirror/sync", (req: Request, res: Response) => {
    if (!isAuthorizedMirrorRequest(req, configStore.getMirrorToken())) {
      sendError(res, 401, "镜像令牌无效或缺失。");
      return;
    }
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body)
      ? (req.body as Record<string, unknown>)
      : null;
    if (!body) {
      sendError(res, 400, "请求体必须是 JSON 对象。");
      return;
    }
    const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId.trim() : "";
    const webChatId = typeof body.webChatId === "string" ? body.webChatId.trim() : "";
    const clientId = typeof body.clientId === "string" ? body.clientId.trim() : undefined;
    const title = typeof body.title === "string" ? body.title : undefined;
    const rawTurns = Array.isArray(body.turns) ? body.turns : [];

    if (!workspaceId || !configStore.getWorkspace(workspaceId)) {
      sendError(res, 404, `未找到工作区：“${workspaceId}”。`);
      return;
    }
    if (!webChatId || webChatId.length > 120) {
      sendError(res, 400, "请提供有效的 webChatId。");
      return;
    }
    const turns = rawTurns
      .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === "object" && !Array.isArray(t)))
      .slice(-80)
      .map((t, idx) => ({
        turnIndex: typeof t.turnIndex === "number" && Number.isInteger(t.turnIndex) && t.turnIndex >= 0 ? t.turnIndex : idx,
        userText: typeof t.userText === "string" ? t.userText : "",
        ...(typeof t.thoughtsText === "string" ? { thoughtsText: t.thoughtsText } : {}),
        ...(typeof t.assistantText === "string" ? { assistantText: t.assistantText } : {}),
        streaming: Boolean(t.streaming),
      }));

    try {
      const result = gateway.syncMirrorChat(workspaceId, {
        ...(clientId ? { clientId } : {}),
        webChatId,
        ...(title !== undefined ? { title } : {}),
        turns,
      });
      if (!result) {
        sendError(res, 409, "请先启动工作区后再同步浏览器镜像。");
        return;
      }
      res.setHeader("Cache-Control", "no-store");
      res.json({
        ok: true,
        threadId: result.thread.id,
        changed: result.changed,
        turnCount: result.turns.length,
      });
    } catch (err) {
      sendError(res, isClientValidationError(err) ? 400 : 500, getErrorMessage(err, "同步浏览器镜像失败。"));
    }
  });

  app.get("/api/workspaces/:id/tasks", (req: Request, res: Response) => {
    const id = getParam(req.params.id);
    if (!configStore.getWorkspace(id)) {
      sendError(res, 404, `未找到工作区：“${id}”。`);
      return;
    }
    try {
      const rawLimit = typeof req.query.limit === "string" ? Number(req.query.limit) : undefined;
      const limit =
        rawLimit !== undefined && Number.isInteger(rawLimit) && rawLimit > 0
          ? Math.min(rawLimit, 200)
          : undefined;
      const archived = gateway.getArchivedTasks(id, limit);
      res.setHeader("Cache-Control", "no-store");
      res.json({ archived });
    } catch (err) {
      sendError(res, isNotFoundError(err) ? 404 : 500, getErrorMessage(err, "读取历史任务失败。"));
    }
  });

  app.post("/api/workspaces/:id/tasks/:taskId/restore", (req: Request, res: Response) => {
    const id = getParam(req.params.id);
    const rawTaskId = getParam(req.params.taskId);
    if (!configStore.getWorkspace(id)) {
      sendError(res, 404, `未找到工作区：“${id}”。`);
      return;
    }
    if (!/^\d+$/.test(rawTaskId)) {
      sendError(res, 400, `归档任务 ID 无效：“${rawTaskId}”。`);
      return;
    }
    const taskId = Number(rawTaskId);
    if (!Number.isSafeInteger(taskId) || taskId <= 0) {
      sendError(res, 400, `归档任务 ID 无效：“${rawTaskId}”。`);
      return;
    }
    if (!gateway.isRunning(id)) {
      sendError(res, 409, "请先启动工作区后再恢复归档任务。");
      return;
    }
    try {
      const snapshot = gateway.restoreArchivedTask(id, taskId);
      if (!snapshot) {
        sendError(res, 404, `未找到归档任务：“${taskId}”。`);
        return;
      }
      broadcastWorkspace(snapshot);
      res.json(snapshot);
    } catch (err) {
      sendError(res, isNotFoundError(err) ? 404 : 500, getErrorMessage(err, "恢复归档任务失败。"));
    }
  });

  app.post("/api/workspaces/:id/lease/release", (req: Request, res: Response) => {
    const id = getParam(req.params.id);
    if (!configStore.getWorkspace(id)) {
      sendError(res, 404, `未找到工作区：“${id}”。`);
      return;
    }
    try {
      const body = req.body && typeof req.body === "object" && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : {};
      const filter: { clientId?: string; path?: string; scope?: "file" | "workspace" } = {};
      if (typeof body.clientId === "string" && body.clientId.trim()) {
        filter.clientId = body.clientId.trim();
      }
      if (typeof body.path === "string" && body.path.trim()) {
        filter.path = body.path.trim();
      }
      if (body.scope === "file" || body.scope === "workspace") {
        filter.scope = body.scope;
      }
      const snapshot = gateway.releaseWriteLease(
        id,
        Object.keys(filter).length > 0 ? filter : undefined,
      );
      if (!snapshot) {
        sendError(res, 409, "请先启动工作区后再释放写入租约。");
        return;
      }
      broadcastWorkspace(snapshot);
      res.json(snapshot);
    } catch (err) {
      sendError(res, isNotFoundError(err) ? 404 : 500, getErrorMessage(err, "释放写入租约失败。"));
    }
  });

  app.get("/api/diagnostics", (req: Request, res: Response) => {
    try {
      const ports = configStore.getPorts();
      const tunnelSnap = tunnel.getSnapshot();
      const rawPayload = {
        version: LITE_VERSION,
        mcpPort: ports.mcpPort,
        consolePort: ports.consolePort,
        platform: process.platform,
        nodeVersion: process.version,
        uptimeSec: Math.floor(process.uptime()),
        tunnel: {
          running: tunnelSnap.running,
          binExists: tunnelSnap.binExists,
          pid: tunnelSnap.pid,
          configPath: tunnelSnap.configPath,
          logCount: tunnelSnap.logs.length,
          ...(tunnelSnap.lastError ? { lastError: tunnelSnap.lastError } : {}),
        },
        gateway: gateway.getDiagnostics(),
      };
      const payload = redactSecrets(rawPayload);
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      if (req.query.download === "1") {
        res.setHeader("Content-Disposition", 'attachment; filename="lite-diagnostics.json"');
      }
      res.send(JSON.stringify(payload, null, 2));
    } catch (err) {
      sendError(res, 500, getErrorMessage(err, "生成诊断信息失败。"));
    }
  });

  app.post("/api/workspaces/:id/jobs/:jobId/terminate", async (req: Request, res: Response) => {
    const id = getParam(req.params.id);
    const jobId = getParam(req.params.jobId);
    if (!configStore.getWorkspace(id)) {
      sendError(res, 404, `未找到工作区：“${id}”。`);
      return;
    }
    try {
      const snapshot = await gateway.terminateJob(id, jobId);
      if (!snapshot) {
        sendError(res, 409, "工作区未启动或未找到该后台任务。");
        return;
      }
      broadcastWorkspace(snapshot);
      res.json(snapshot);
    } catch (err) {
      sendError(res, isNotFoundError(err) ? 404 : 500, getErrorMessage(err, "终止后台任务失败。"));
    }
  });

  app.post("/api/workspaces/:id/client-alias", async (req: Request, res: Response) => {
    const id = getParam(req.params.id);
    const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : null;
    if (!body || typeof body.clientId !== "string" || typeof body.alias !== "string") {
      sendError(res, 400, "请提供 clientId 和 alias 字符串。");
      return;
    }
    try {
      const updated = configStore.setClientAlias(id, body.clientId, body.alias);
      await gateway.restartIfRunning(updated);
      const snapshot = gateway.getWorkspaceSnapshot(updated);
      broadcastWorkspace(snapshot);
      res.json(snapshot);
    } catch (err) {
      const status = isNotFoundError(err) ? 404 : isClientValidationError(err) ? 400 : 500;
      sendError(res, status, getErrorMessage(err, "更新客户端别名失败。"));
    }
  });

  app.post("/api/workspaces/:id/session-alias", async (req: Request, res: Response) => {
    const id = getParam(req.params.id);
    const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : null;
    if (!body || typeof body.sessionId !== "string" || typeof body.alias !== "string") {
      sendError(res, 400, "请提供 sessionId 和 alias 字符串。");
      return;
    }
    try {
      const updated = configStore.setSessionAlias(id, body.sessionId, body.alias);
      await gateway.restartIfRunning(updated);
      const snapshot = gateway.getWorkspaceSnapshot(updated);
      broadcastWorkspace(snapshot);
      res.json(snapshot);
    } catch (err) {
      const status = isNotFoundError(err) ? 404 : isClientValidationError(err) ? 400 : 500;
      sendError(res, status, getErrorMessage(err, "更新会话别名失败。"));
    }
  });

  app.post("/api/workspaces/:id/threads/new", (req: Request, res: Response) => {
    const id = getParam(req.params.id);
    if (!configStore.getWorkspace(id)) {
      sendError(res, 404, `未找到工作区：“${id}”。`);
      return;
    }
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body)
      ? (req.body as Record<string, unknown>)
      : {};
    const clientId = typeof body.clientId === "string" ? body.clientId.trim() : "";
    const title = typeof body.title === "string" ? body.title.trim() : "";
    try {
      const created = gateway.createThread(id, clientId, title);
      if (!created) {
        sendError(res, 409, "请先启动工作区后再新开对话。");
        return;
      }
      broadcastWorkspace(created.snapshot);
      res.json({ thread: created.thread, workspace: created.snapshot });
    } catch (err) {
      sendError(res, isNotFoundError(err) ? 404 : 500, getErrorMessage(err, "新开对话失败。"));
    }
  });

  app.post("/api/workspaces/:id/threads/:threadId/rename", (req: Request, res: Response) => {
    const id = getParam(req.params.id);
    const threadId = getParam(req.params.threadId);
    if (!configStore.getWorkspace(id)) {
      sendError(res, 404, `未找到工作区：“${id}”。`);
      return;
    }
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body)
      ? (req.body as Record<string, unknown>)
      : null;
    if (!body || typeof body.title !== "string") {
      sendError(res, 400, "请提供 title 字符串。");
      return;
    }
    try {
      const updated = gateway.renameThread(id, threadId, body.title);
      if (updated === undefined) {
        sendError(res, 409, "请先启动工作区后再重命名对话。");
        return;
      }
      if (!updated) {
        sendError(res, 404, `未找到对话：“${threadId}”。`);
        return;
      }
      broadcastWorkspace(updated.snapshot);
      res.json({ thread: updated.thread, workspace: updated.snapshot });
    } catch (err) {
      sendError(res, isNotFoundError(err) ? 404 : 500, getErrorMessage(err, "重命名对话失败。"));
    }
  });

  app.post("/api/tunnel/start", async (_req: Request, res: Response) => {
    try {
      const snapshot = await tunnel.start();
      res.json(snapshot);
    } catch (err) {
      sendError(res, 500, getErrorMessage(err, "启动隧道失败。"));
    }
  });

  app.post("/api/tunnel/stop", async (_req: Request, res: Response) => {
    try {
      const snapshot = await tunnel.stop();
      res.json(snapshot);
    } catch (err) {
      sendError(res, 500, getErrorMessage(err, "停止隧道失败。"));
    }
  });

  app.post("/api/exit-all", (_req: Request, res: Response) => {
    res.json({ ok: true });
    if (!exitTriggered) {
      exitTriggered = true;
      const timer = setTimeout(() => {
        onExitAll();
      }, 120);
      timer.unref();
    }
  });

  app.use("/api", (_req: Request, res: Response) => {
    sendError(res, 404, "API 接口不存在。");
  });

  app.use(express.static(publicDir));

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;
    if (err && typeof err === "object" && "type" in err && (err as { type?: string }).type === "entity.parse.failed") {
      sendError(res, 400, "JSON 请求体格式错误。");
      return;
    }
    sendError(res, 500, getErrorMessage(err, "服务器内部错误。"));
  });

  return { app, broadcast, closeSseClients };
}
