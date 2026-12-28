import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import {
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthRouter,
} from "@modelcontextprotocol/sdk/server/auth/router.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { resourceUrlFromServerUrl } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import express, { type NextFunction, type Request, type Response } from "express";
import { ActivityStore } from "../engine/activity-store.js";
import {
  AgyBridge,
  buildServerInstructions,
  type BridgeToolCallResult,
  type ExposedMcpTool,
} from "../engine/agy-bridge.js";
import { CodeModeManager, codeModeToolDefinitions } from "../engine/code-mode.js";
import { databasePath, openDatabase, type DatabaseHandle } from "../engine/db/client.js";
import { callFastTool, fastToolDefinitions, isFastTool } from "../engine/fast-tools.js";
import type { LoggingConfig } from "../engine/logger.js";
import { SingleUserOAuthProvider } from "../engine/oauth-provider.js";
import { buildDefaultDeniedPaths, type PathJailPolicy } from "../engine/path-jail.js";
import { redactObject } from "../engine/sanitize.js";
import {
  discoverLocalSkills,
  formatSkillsForInstructions,
  type DiscoveredSkill,
} from "../engine/skills.js";
import { HandoffStore } from "../state/handoff-store.js";
import {
  callHandoffTool,
  handoffToolDefinitions,
  isHandoffTool,
} from "../state/handoff-tools.js";
import { WriteLeaseManager } from "../state/write-lease.js";
import {
  LITE_VERSION,
  type ActivityItem,
  type ArchivedTaskItem,
  type ConsoleSseEvent,
  type JobRecord,
  type SessionSummary,
  type SkillSummary,
  type TodoItem,
  type WorkspaceConfig,
  type WorkspaceSnapshot,
  type WriteLeaseInfo,
} from "../types.js";

const DEFAULT_HOLD_MS = 45_000;
const DEFAULT_SESSION_IDLE_TTL_MS = 30 * 60_000;
const DEFAULT_ACCESS_TOKEN_TTL_SEC = 60 * 60;
const DEFAULT_REFRESH_TOKEN_TTL_SEC = 30 * 24 * 60 * 60;
const DEFAULT_REFRESH_TOKEN_GRACE_SEC = 300;
const DEFAULT_MAX_ACTIVITY_CALLS = 500;
const ACTIVE_SUBAGENT_WINDOW_MS = 45_000;
const SUBAGENT_SWEEP_INTERVAL_MS = 5_000;

const DEFAULT_EXPOSED_TOOLS = [
  "read_file",
  "write_file",
  "edit_file",
  "run_command",
  "manage_task",
];

const DEFAULT_ALLOWED_REDIRECT_HOSTS = [
  "gemini.google.com",
  "oauth-redirect.googleusercontent.com",
  "oauth-redirect-sandbox.googleusercontent.com",
  "oauth-redirect-test.googleusercontent.com",
  "chatgpt.com",
  "localhost",
  "127.0.0.1",
];

const OAUTH_SCOPES = ["gemini-workspace"];

const WRITE_LEASE_TOOLS = new Set([
  "write_file",
  "edit_file",
  "apply_edits",
  "run_command",
  "run_checks",
  "execute",
]);

const MUTATING_TOOLS = new Set([
  "write_file",
  "edit_file",
  "apply_edits",
  "run_command",
  "run_checks",
  "save_handoff",
  "update_plan",
  "execute",
]);

interface ActiveMcpSession {
  transport: StreamableHTTPServerTransport;
  server: Server;
  lastClientId?: string;
}

export interface WorkspaceRuntimeOptions {
  config: WorkspaceConfig;
  stateDir: string;
  ownerToken: string;
  mcpPort: number;
  onEvent?: (event: ConsoleSseEvent) => void;
}

export interface WorkspaceDiagnostics {
  id: string;
  name: string;
  host: string;
  aliasHosts: string[];
  status: WorkspaceSnapshot["status"];
  readOnly: boolean;
  pathJail: boolean;
  codeMode: boolean;
  toolsCount: number;
  activeSessions: number;
  activeSubagents: number;
  skillsCount: number;
  disabledSkills: string[];
  writeLease: WriteLeaseInfo | null;
  jobs: {
    total: number;
    running: number;
    done: number;
    canceled: number;
  };
  recentErrorsCount: number;
}

function normalizeHostHeader(rawHost: string | undefined): string {
  if (!rawHost) return "";
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed) return "";
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end >= 0 ? trimmed.slice(0, end + 1) : trimmed;
  }
  const colonIdx = trimmed.indexOf(":");
  return colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed;
}

function collectAllHosts(config: WorkspaceConfig): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [config.host, ...(config.aliasHosts ?? [])]) {
    const host = raw.trim().toLowerCase();
    if (!host || seen.has(host)) continue;
    seen.add(host);
    out.push(host);
  }
  return out;
}

function isInitializeBody(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  if (Array.isArray(body)) {
    return body.some(
      (item) => Boolean(item && typeof item === "object" && (item as { method?: unknown }).method === "initialize"),
    );
  }
  return (body as { method?: unknown }).method === "initialize";
}

function formatProgress(todos: TodoItem[], taskStatus?: "in_progress" | "done"): {
  progress: number;
  progressText: string;
} {
  if (todos.length > 0) {
    const done = todos.filter((t) => t.status === "done").length;
    const pct = Math.round((done / todos.length) * 100);
    return { progress: pct, progressText: `${done}/${todos.length} 已完成` };
  }
  if (taskStatus === "done") return { progress: 100, progressText: "已完成" };
  if (taskStatus === "in_progress") return { progress: 0, progressText: "进行中" };
  return { progress: 0, progressText: "待命" };
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapToolIcon(tool: string): string {
  switch (tool) {
    case "save_handoff":
    case "update_plan":
      return "bookmark";
    case "resume_work":
      return "orbit";
    case "run_command":
    case "run_checks":
      return "terminal";
    case "edit_file":
    case "write_file":
    case "apply_edits":
      return "filePen";
    case "read_file":
    case "read_slices":
    case "quick_outline":
    case "batch_search":
      return "fileText";
    case "manage_task":
      return "stop";
    default:
      return "activity";
  }
}

function formatLocalTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(11, 19) || "00:00:00";
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function formatElapsedSafe(startedAtIso: string, endedAtIso?: string | null): string {
  const startMs = Date.parse(startedAtIso);
  if (!Number.isFinite(startMs)) return "0s";
  const parsedEnd = endedAtIso ? Date.parse(endedAtIso) : Date.now();
  const endMs = Number.isFinite(parsedEnd) ? parsedEnd : Date.now();
  const secsInt = Math.max(0, Math.floor((endMs - startMs) / 1_000));
  if (secsInt < 60) return `${secsInt}s`;
  const hours = Math.floor(secsInt / 3_600);
  const mins = Math.floor((secsInt % 3_600) / 60);
  const secs = secsInt % 60;
  if (hours > 0) return `${hours}h${mins}m${secs}s`;
  return `${mins}m${secs}s`;
}

function summarizeArgsText(tool: string, argsJson: string): string {
  const args = safeJsonParse<Record<string, unknown>>(argsJson, {});
  const pick = (key: string) => (typeof args[key] === "string" && args[key] ? String(args[key]) : "");
  const raw =
    pick("Path")
    || pick("CommandLine")
    || pick("task_title")
    || pick("title")
    || pick("cwd")
    || pick("code")
    || pick("execution_id");
  if (!raw) return tool;
  const compact = raw.replace(/\s+/g, " ").trim();
  return `${tool} ${compact.length > 100 ? `${compact.slice(0, 99)}…` : compact}`;
}

function toSkillSummaries(skills: readonly DiscoveredSkill[]): SkillSummary[] {
  return skills.map((s) => ({
    name: s.name,
    description: s.description,
    path: s.path,
    source: s.source,
    enabled: s.enabled,
  }));
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function tableExists(sqlite: DatabaseSync, tableName: string): boolean {
  const row = sqlite
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName);
  return Boolean(row);
}

function hasColumn(sqlite: DatabaseSync, tableName: string, columnName: string): boolean {
  const cols = sqlite
    .prepare(`PRAGMA table_info(${tableName})`)
    .all() as Array<{ name?: string }>;
  return cols.some((c) => c.name === columnName);
}

export class WorkspaceRuntime {
  public readonly config: WorkspaceConfig;
  public readonly stateDir: string;
  public readonly router = express.Router();

  private readonly allHosts: string[];
  private readonly primaryHost: string;
  private readonly readOnly: boolean;
  private readonly pathJailPolicy: PathJailPolicy;
  private readonly onEvent?: (event: ConsoleSseEvent) => void;
  private readonly db: DatabaseHandle;
  private readonly activityStore: ActivityStore;
  private readonly bridge: AgyBridge;
  private readonly codeMode?: CodeModeManager;
  private readonly handoffStore: HandoffStore;
  private readonly oauthProvider: SingleUserOAuthProvider;
  private readonly writeLease: WriteLeaseManager;
  private readonly discoveredSkills: DiscoveredSkill[];
  private readonly authRouterMount = express.Router();
  private readonly authRoutersByHost = new Map<string, express.RequestHandler>();
  private readonly bearerAuthByHost = new Map<string, express.RequestHandler>();
  private readonly sessions = new Map<string, ActiveMcpSession>();
  private readonly sessionActivity = new Map<string, { lastToolCallAt: number; inFlight: number }>();
  private readonly startedAt = new Date().toISOString();
  private subagentSweepTimer?: NodeJS.Timeout;
  private lastReportedSubagents = 0;
  private cachedTools: ExposedMcpTool[] = [];
  private closed = false;

  constructor(options: WorkspaceRuntimeOptions) {
    this.config = {
      ...options.config,
      aliasHosts: [...(options.config.aliasHosts ?? [])],
      skillPaths: [...options.config.skillPaths],
      disabledSkills: [...(options.config.disabledSkills ?? [])],
      readOnly: Boolean(options.config.readOnly),
      pathJail: options.config.pathJail !== false,
      clientAliases: options.config.clientAliases ? { ...options.config.clientAliases } : {},
    };
    this.stateDir = options.stateDir;
    this.onEvent = options.onEvent;
    this.allHosts = collectAllHosts(this.config);
    this.primaryHost = this.allHosts[0] ?? this.config.host.trim().toLowerCase();
    this.readOnly = Boolean(this.config.readOnly);

    this.db = openDatabase(this.stateDir);
    this.activityStore = new ActivityStore(this.stateDir, DEFAULT_MAX_ACTIVITY_CALLS);

    this.discoveredSkills = discoverLocalSkills({
      enabled: true,
      paths: this.config.skillPaths,
      workspaceDir: this.config.path,
      disabledSkills: this.config.disabledSkills ?? [],
    });

    const readOnlyDirs = uniqueStrings([
      ...this.discoveredSkills.map((s) => dirname(s.path)),
      ...this.config.skillPaths,
    ]);

    this.pathJailPolicy = {
      enabled: this.config.pathJail !== false,
      workspaceRoot: this.config.path,
      readOnlyDirs,
      // Deny workspace stateDir, workspaces/ dir, and Lite data/ root (handles self-hosted workspace).
      deniedPaths: buildDefaultDeniedPaths([
        this.stateDir,
        dirname(this.stateDir),
        dirname(dirname(this.stateDir)),
      ]),
    };

    const logging: LoggingConfig = {
      level: "warn",
      format: "json",
      requests: false,
      assets: false,
      toolCalls: false,
      shellCommands: false,
      trustProxy: "loopback",
    };

    this.bridge = new AgyBridge(
      {
        workspace: this.config.path,
        agyHome: join(this.stateDir, "agy-home"),
        holdMs: DEFAULT_HOLD_MS,
        sessionIdleTtlMs: DEFAULT_SESSION_IDLE_TTL_MS,
        exposedTools: [...DEFAULT_EXPOSED_TOOLS],
        readOnly: this.readOnly,
        pathJail: this.pathJailPolicy,
      },
      logging,
    );

    // When readOnly is enabled, force-disable Code Mode.
    if (this.config.codeMode !== false && !this.readOnly) {
      this.codeMode = new CodeModeManager(this.bridge, DEFAULT_HOLD_MS, {
        readOnly: this.readOnly,
        pathJail: this.pathJailPolicy,
      });
    }

    this.writeLease = new WriteLeaseManager({
      ttlMs: this.config.writeLeaseTtlMs,
      onChange: () => this.emitWorkspaceSnapshot(),
    });

    this.handoffStore = new HandoffStore({
      workspaceDir: this.config.path,
      workspaceName: this.config.name,
      db: this.db,
      taskRegistry: this.bridge.taskRegistry,
      activityStore: this.activityStore,
      clientAliases: this.config.clientAliases,
      onJobChange: (job: JobRecord) => {
        this.emitEvent("job", job);
        this.emitWorkspaceSnapshot();
      },
    });

    const primaryResourceServerUrl = new URL(`https://${this.primaryHost}/mcp`);
    const allowedResourceUrls = [
      ...this.allHosts.map((h) => `https://${h}/mcp`),
      `http://127.0.0.1:${options.mcpPort}/w/${this.config.id}/mcp`,
      `http://localhost:${options.mcpPort}/w/${this.config.id}/mcp`,
    ];

    this.oauthProvider = new SingleUserOAuthProvider(
      {
        ownerToken: options.ownerToken,
        accessTokenTtlSeconds: DEFAULT_ACCESS_TOKEN_TTL_SEC,
        refreshTokenTtlSeconds: DEFAULT_REFRESH_TOKEN_TTL_SEC,
        refreshTokenGraceSeconds: DEFAULT_REFRESH_TOKEN_GRACE_SEC,
        scopes: OAUTH_SCOPES,
        allowedResourceUrls,
        allowedRedirectHosts: DEFAULT_ALLOWED_REDIRECT_HOSTS,
      },
      primaryResourceServerUrl,
      this.stateDir,
    );

    for (const host of this.allHosts) {
      const resourceServerUrl = new URL(`https://${host}/mcp`);
      const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(resourceServerUrl);
      this.bearerAuthByHost.set(
        host,
        requireBearerAuth({
          verifier: this.oauthProvider,
          requiredScopes: OAUTH_SCOPES,
          resourceMetadataUrl,
        }),
      );
    }

    this.mountRoutes();
  }

  async start(): Promise<void> {
    await this.bridge.start();

    // Break out of any synchronous Express request handler call stack so
    // express-rate-limit inside mcpAuthRouter never emits ERR_ERL_CREATED_IN_REQUEST_HANDLER.
    await new Promise<void>((resolve) => setImmediate(resolve));
    this.mountOAuthRouters();

    const baseTools = await this.bridge.listTools();
    const fastTools = fastToolDefinitions();
    const codeTools = this.codeMode ? codeModeToolDefinitions(DEFAULT_HOLD_MS) : [];
    const handoffTools = handoffToolDefinitions();
    this.cachedTools = [...baseTools, ...fastTools, ...codeTools, ...handoffTools];
    this.startSubagentSweep();
    void this.handoffStore
      .refreshAutoSnapshot()
      .then(() => this.emitWorkspaceSnapshot())
      .catch(() => {
        // Ignore initial git refresh failure.
      });
  }

  private mountOAuthRouters(): void {
    if (this.authRoutersByHost.size > 0) return;

    for (const host of this.allHosts) {
      const issuerUrl = new URL(`https://${host}`);
      const baseUrl = new URL(`https://${host}`);
      const resourceServerUrl = new URL(`https://${host}/mcp`);
      this.authRoutersByHost.set(
        host,
        mcpAuthRouter({
          provider: this.oauthProvider,
          issuerUrl,
          baseUrl,
          scopesSupported: OAUTH_SCOPES,
          resourceName: this.config.name,
          resourceServerUrl,
        }),
      );
    }

    this.authRouterMount.use((req: Request, res: Response, next: NextFunction) => {
      const host = normalizeHostHeader(req.headers.host);
      const handler = this.authRoutersByHost.get(host) ?? this.authRoutersByHost.get(this.primaryHost);
      if (!handler) {
        next();
        return;
      }
      handler(req, res, next);
    });
  }

  private mountRoutes(): void {
    // Never expose upstream /web/ UI on the public MCP gateway.
    this.router.use("/web", (_req: Request, res: Response) => {
      res.status(404).json({ error: "Not found" });
    });

    this.router.get("/healthz", (_req: Request, res: Response) => {
      res.json({
        ok: true,
        workspaceId: this.config.id,
        name: this.config.name,
        host: this.config.host,
        aliasHosts: this.config.aliasHosts ?? [],
        readOnly: this.readOnly,
        pathJail: this.pathJailPolicy.enabled,
        codeMode: Boolean(this.codeMode),
        toolsCount: this.cachedTools.length,
        activeSessions: this.getActiveSessionCount(),
        skillsCount: this.discoveredSkills.length,
      });
    });

    // Placeholder router populated inside start() outside Express request call stacks.
    this.router.use(this.authRouterMount);

    const bearerAuthDispatcher = (req: Request, res: Response, next: NextFunction): void => {
      const host = normalizeHostHeader(req.headers.host);
      const handler = this.bearerAuthByHost.get(host) ?? this.bearerAuthByHost.get(this.primaryHost);
      if (!handler) {
        res.status(503).json({ error: "Auth middleware unavailable" });
        return;
      }
      handler(req, res, next);
    };

    this.router.all(
      "/mcp",
      bearerAuthDispatcher,
      express.json({ limit: "25mb" }),
      (req: Request, res: Response) => {
        void this.handleMcpRequest(req, res).catch((err) => {
          if (!res.headersSent) {
            res.status(500).json({
              jsonrpc: "2.0",
              error: {
                code: -32603,
                message: err instanceof Error ? err.message : "Internal server error",
              },
              id: null,
            });
          }
        });
      },
    );
  }

  private async handleMcpRequest(req: Request, res: Response): Promise<void> {
    if (this.closed) {
      res.status(503).json({ error: "Workspace is shutting down" });
      return;
    }

    const tokenResource = req.auth?.resource;
    if (tokenResource && !this.oauthProvider.isResourceAllowed(tokenResource)) {
      res.status(401).json({ error: "invalid_token", error_description: "Token resource mismatch" });
      return;
    }

    const clientId = req.auth?.clientId;
    const rawSessionId = req.headers["mcp-session-id"];
    const sessionId = typeof rawSessionId === "string" ? rawSessionId.trim() : "";

    if (sessionId) {
      const existing = this.sessions.get(sessionId);
      if (!existing) {
        res.status(404).json({
          jsonrpc: "2.0",
          error: { code: -32001, message: "Session not found" },
          id: null,
        });
        return;
      }
      if (clientId) existing.lastClientId = clientId;
      await existing.transport.handleRequest(req, res, req.body);
      if (req.method === "DELETE") {
        await this.dropSession(sessionId);
      }
      return;
    }

    if (req.method === "POST" && isInitializeBody(req.body)) {
      const sessionHolder: { entry?: ActiveMcpSession } = {};
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (newSessionId) => {
          if (sessionHolder.entry) {
            this.sessions.set(newSessionId, sessionHolder.entry);
            this.emitWorkspaceSnapshot();
          }
        },
      });
      const server = this.createMcpServer(
        () => transport.sessionId,
        () => sessionHolder.entry?.lastClientId ?? clientId,
      );
      const entry: ActiveMcpSession = {
        transport,
        server,
        lastClientId: clientId,
      };
      sessionHolder.entry = entry;

      transport.onclose = () => {
        const sid = transport.sessionId;
        if (sid && this.sessions.get(sid) === entry) {
          this.sessions.delete(sid);
          const act = this.sessionActivity.get(sid);
          if (act && act.inFlight === 0) {
            this.sessionActivity.delete(sid);
          }
          this.bridge.dropMcpSession(sid);
          this.emitWorkspaceSnapshot();
        }
      };

      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      return;
    }

    if (req.method === "POST") {
      // Stateless single-request fallback when caller omits Mcp-Session-Id.
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });
      const server = this.createMcpServer(
        () => undefined,
        () => clientId,
      );
      res.once("close", () => {
        void transport.close().catch(() => {});
        void server.close().catch(() => {});
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      return;
    }

    res.status(400).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Bad Request: Missing or invalid Mcp-Session-Id" },
      id: null,
    });
  }

  private createMcpServer(
    getSessionId: () => string | undefined,
    getFallbackClientId: () => string | undefined,
  ): Server {
    const instructions = buildServerInstructions(DEFAULT_HOLD_MS, {
      skillsSection: formatSkillsForInstructions(this.discoveredSkills),
      codeModeEnabled: Boolean(this.codeMode),
      workspaceDir: this.config.path,
      handoffHint: this.handoffStore.buildHandoffHint(),
      readOnly: this.readOnly,
    });

    const server = new Server(
      {
        name: "gemini-workspace-lite",
        version: LITE_VERSION,
      },
      {
        capabilities: {
          tools: {},
        },
        instructions,
      },
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: this.cachedTools,
    }));

    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const toolName = request.params.name;
      const args = (request.params.arguments ?? {}) as Record<string, unknown>;
      const sessionId = getSessionId();
      const activityKey = sessionId || "stateless";
      const clientId = extra.authInfo?.clientId ?? getFallbackClientId();
      const clientAlias = (clientId && this.config.clientAliases?.[clientId]) || clientId || "";
      const startMs = Date.now();

      const tracked = this.sessionActivity.get(activityKey) ?? { lastToolCallAt: startMs, inFlight: 0 };
      tracked.inFlight += 1;
      tracked.lastToolCallAt = startMs;
      this.sessionActivity.set(activityKey, tracked);
      this.emitWorkspaceSnapshot();

      let result: BridgeToolCallResult;
      try {
        if (WRITE_LEASE_TOOLS.has(toolName)) {
          const leaseRes = this.writeLease.acquireOrCheck(clientId, clientAlias);
          if (!leaseRes.ok) {
            const holderName = leaseRes.holder.holderAlias || leaseRes.holder.holderClientId;
            result = {
              content: [
                {
                  type: "text",
                  text: `工作区当前由“${holderName}”持有写入租约（有效期至 ${leaseRes.holder.expiresAt}），请等待对方完成或前往控制台手动释放租约后再执行写入操作。`,
                },
              ],
              isError: true,
            };
          } else {
            result = await this.dispatchToolCall(sessionId, toolName, args);
          }
        } else {
          result = await this.dispatchToolCall(sessionId, toolName, args);
        }
      } catch (err) {
        result = {
          content: [
            {
              type: "text",
              text: `Tool execution failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        };
      } finally {
        const current = this.sessionActivity.get(activityKey);
        if (current) {
          current.inFlight = Math.max(0, current.inFlight - 1);
          current.lastToolCallAt = Date.now();
        }
      }

      const durationMs = Date.now() - startMs;
      const outputText = result.content
        .map((block) => (block.type === "text" ? block.text : `[${block.type}]`))
        .join("\n");

      const activity = this.activityStore.recordCall({
        mcpSessionId: sessionId,
        clientId,
        tool: toolName,
        args,
        outputText,
        durationMs,
        isError: Boolean(result.isError),
      });

      this.handoffStore.recordClientActivity(clientId, toolName);
      this.emitEvent("activity", activity);

      if (MUTATING_TOOLS.has(toolName)) {
        if (toolName === "save_handoff" || toolName === "update_plan") {
          this.emitWorkspaceSnapshot();
        }
        void this.handoffStore
          .refreshAutoSnapshot()
          .then(() => this.emitWorkspaceSnapshot())
          .catch(() => {
            // Ignore transient git errors.
          });
      } else {
        this.emitWorkspaceSnapshot();
      }

      return result;
    });

    return server;
  }

  private async dispatchToolCall(
    sessionId: string | undefined,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<BridgeToolCallResult> {
    if (isHandoffTool(toolName)) {
      return callHandoffTool(this.handoffStore, toolName, args);
    }
    if (this.codeMode?.isCodeModeTool(toolName)) {
      return this.codeMode.callTool(sessionId, toolName, args);
    }
    if (isFastTool(toolName)) {
      return callFastTool(toolName, args, {
        pathJail: this.pathJailPolicy,
        readOnly: this.readOnly,
      });
    }
    return this.bridge.callTool(sessionId, toolName, args);
  }

  private async dropSession(sessionId: string): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    this.sessions.delete(sessionId);
    const act = this.sessionActivity.get(sessionId);
    if (act && act.inFlight === 0) {
      this.sessionActivity.delete(sessionId);
    }
    this.bridge.dropMcpSession(sessionId);
    try {
      await entry.transport.close();
    } catch {
      // Ignore close error.
    }
    try {
      await entry.server.close();
    } catch {
      // Ignore close error.
    }
    this.emitWorkspaceSnapshot();
  }

  private getActiveSessionCount(): number {
    return Math.max(this.sessions.size, this.bridge.activeSessionCount());
  }

  private getActiveSessionIds(now = Date.now()): Set<string> {
    const ids = new Set<string>();
    for (const sid of this.sessions.keys()) {
      ids.add(sid);
    }
    for (const [key, act] of this.sessionActivity.entries()) {
      if (act.inFlight > 0 || now - act.lastToolCallAt <= ACTIVE_SUBAGENT_WINDOW_MS) {
        ids.add(key);
      }
    }
    return ids;
  }

  private getActiveSubagentCount(now = Date.now()): number {
    let count = 0;
    for (const act of this.sessionActivity.values()) {
      if (act.inFlight > 0 || now - act.lastToolCallAt <= ACTIVE_SUBAGENT_WINDOW_MS) {
        count += 1;
      }
    }
    return count;
  }

  private startSubagentSweep(): void {
    if (this.subagentSweepTimer) return;
    this.subagentSweepTimer = setInterval(() => {
      if (this.closed) return;
      const now = Date.now();
      let pruned = false;
      for (const [key, act] of this.sessionActivity.entries()) {
        if (act.inFlight === 0 && now - act.lastToolCallAt > ACTIVE_SUBAGENT_WINDOW_MS) {
          this.sessionActivity.delete(key);
          pruned = true;
        }
      }
      const runningJobs = this.handoffStore.getJobs().filter((j) => j.running).length;
      const currentSubagents = Math.max(this.getActiveSubagentCount(now), runningJobs);
      if (pruned || currentSubagents !== this.lastReportedSubagents) {
        this.emitWorkspaceSnapshot();
      }
    }, SUBAGENT_SWEEP_INTERVAL_MS);
    this.subagentSweepTimer.unref?.();
  }

  updateClientAliases(aliases: Record<string, string>): void {
    this.config.clientAliases = { ...aliases };
    this.handoffStore.setClientAliases(aliases);
    this.emitWorkspaceSnapshot();
  }

  releaseWriteLease(): WorkspaceSnapshot {
    this.writeLease.forceRelease();
    const snap = this.getSnapshot();
    this.emitEvent("workspace", snap);
    return snap;
  }

  getArchivedTasks(limit = 50): ArchivedTaskItem[] {
    return this.handoffStore.listArchivedTasks(limit);
  }

  restoreArchivedTask(taskId: number): WorkspaceSnapshot | null {
    const restored = this.handoffStore.restoreArchivedTask(taskId);
    if (!restored) return null;
    const snap = this.getSnapshot();
    this.emitEvent("workspace", snap);
    return snap;
  }

  getDiagnostics(): WorkspaceDiagnostics {
    const snap = this.getSnapshot();
    const jobs = snap.jobs;
    const running = jobs.filter((j) => j.status === "RUNNING" || j.running).length;
    const canceled = jobs.filter((j) => j.status === "CANCELED").length;
    const done = jobs.length - running - canceled;
    const recentErrorsCount = snap.activities.filter((a) => a.isError).length;

    return redactObject({
      id: this.config.id,
      name: this.config.name,
      host: this.config.host,
      aliasHosts: [...(this.config.aliasHosts ?? [])],
      status: snap.status,
      readOnly: this.readOnly,
      pathJail: this.pathJailPolicy.enabled,
      codeMode: Boolean(this.codeMode),
      toolsCount: this.cachedTools.length,
      activeSessions: snap.sessions,
      activeSubagents: snap.subagents,
      skillsCount: this.discoveredSkills.length,
      disabledSkills: [...(this.config.disabledSkills ?? [])],
      writeLease: snap.writeLease,
      jobs: {
        total: jobs.length,
        running,
        done: Math.max(0, done),
        canceled,
      },
      recentErrorsCount,
    });
  }

  getSnapshot(): WorkspaceSnapshot {
    const active = this.handoffStore.getActiveTask();
    const auto = this.handoffStore.getCachedAutoSnapshot();
    const lastClient = this.handoffStore.getLastClient();
    const jobs = this.handoffStore.getJobs();
    const activities = this.activityStore.toActivityItems(40);
    const activeSessions = this.getActiveSessionCount();
    const now = Date.now();
    const runningJobs = jobs.filter((j) => j.running).length;
    const activeSubagents = this.getActiveSubagentCount(now);
    const subagents = Math.max(activeSubagents, runningJobs);
    this.lastReportedSubagents = subagents;
    const isBusy = subagents > 0 || this.bridge.inFlightToolCount() > 0;
    const todos = active?.todos ?? [];
    const { progress, progressText } = formatProgress(todos, active?.status);
    const sessionSummaries = this.activityStore.getSessionSummaries(
      this.config.clientAliases ?? {},
      this.getActiveSessionIds(now),
    );

    return {
      id: this.config.id,
      name: this.config.name,
      path: this.config.path,
      host: this.config.host,
      aliasHosts: [...(this.config.aliasHosts ?? [])],
      status: isBusy ? "running" : "idle",
      sessions: activeSessions,
      subagents,
      updated: active?.updatedAt || activities[0]?.createdAt || this.startedAt,
      lastClient: lastClient.clientId,
      clientAlias: lastClient.clientAlias,
      lastTool: lastClient.lastTool,
      autoState: auto.autoState,
      branch: auto.branch,
      taskTitle: active?.taskTitle ?? "",
      handoff: active?.summary ?? "",
      todos,
      jobs,
      skills: toSkillSummaries(this.discoveredSkills),
      activities,
      progress,
      progressText,
      readOnly: this.readOnly,
      pathJail: this.pathJailPolicy.enabled,
      codeMode: Boolean(this.codeMode),
      writeLease: this.writeLease.getLease(now),
      archivedCount: this.handoffStore.countArchivedTasks(),
      sessionSummaries,
    };
  }

  archiveTask(): WorkspaceSnapshot {
    this.handoffStore.archiveActiveTask();
    const snap = this.getSnapshot();
    this.emitEvent("workspace", snap);
    return snap;
  }

  async terminateJob(jobId: string): Promise<WorkspaceSnapshot> {
    await this.bridge.taskRegistry.terminateById(jobId);
    const snap = this.getSnapshot();
    this.emitEvent("workspace", snap);
    return snap;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    if (this.subagentSweepTimer) {
      clearInterval(this.subagentSweepTimer);
      this.subagentSweepTimer = undefined;
    }

    const entries = [...this.sessions.values()];
    this.sessions.clear();
    this.sessionActivity.clear();
    for (const entry of entries) {
      try {
        await entry.transport.close();
      } catch {
        // Ignore close errors during shutdown.
      }
      try {
        await entry.server.close();
      } catch {
        // Ignore close errors during shutdown.
      }
    }

    if (this.codeMode) {
      await this.codeMode.close();
    }
    await this.bridge.close();
    this.handoffStore.close();
    this.activityStore.close();
    this.oauthProvider.close();
    this.db.close();
  }

  private emitEvent(type: ConsoleSseEvent["type"], payload: unknown): void {
    this.onEvent?.({
      type,
      workspaceId: this.config.id,
      payload,
      ts: new Date().toISOString(),
    });
  }

  private emitWorkspaceSnapshot(): void {
    if (this.closed || !this.onEvent) return;
    try {
      this.emitEvent("workspace", this.getSnapshot());
    } catch {
      // Never let listener/snapshot failures interrupt MCP request handling.
    }
  }

  static readArchivedTasks(stateDir: string, limit = 50): ArchivedTaskItem[] {
    const dbFile = databasePath(stateDir);
    if (!existsSync(dbFile)) return [];
    const safeLimit = Math.max(1, Math.min(limit, 200));
    let sqlite: DatabaseSync | undefined;
    try {
      sqlite = new DatabaseSync(dbFile, { readOnly: true });
      if (!tableExists(sqlite, "lite_tasks")) return [];
      const rows = sqlite
        .prepare(
          `SELECT id, title, summary, todos_json, status, updated_at
           FROM lite_tasks
           WHERE archived = 1
           ORDER BY updated_at DESC, id DESC
           LIMIT ?`,
        )
        .all(safeLimit) as Array<Record<string, unknown>>;
      return rows.map((row) => {
        const todos = safeJsonParse<TodoItem[]>(row.todos_json, []);
        const doneCount = todos.filter((t) => t.status === "done").length;
        return {
          id: Number(row.id ?? 0),
          title: String(row.title ?? ""),
          summary: String(row.summary ?? ""),
          todosCount: todos.length,
          doneCount,
          status: String(row.status ?? ""),
          updatedAt: String(row.updated_at ?? ""),
        };
      });
    } catch {
      return [];
    } finally {
      try {
        sqlite?.close();
      } catch {
        // Ignore close failure.
      }
    }
  }

  static readStoppedSnapshot(cfg: WorkspaceConfig, stateDir: string): WorkspaceSnapshot {
    const dbFile = databasePath(stateDir);
    const readOnly = Boolean(cfg.readOnly);
    const pathJail = cfg.pathJail !== false;
    const codeMode = cfg.codeMode !== false && !readOnly;
    const skills = toSkillSummaries(
      discoverLocalSkills({
        enabled: true,
        paths: cfg.skillPaths,
        workspaceDir: cfg.path,
        disabledSkills: cfg.disabledSkills ?? [],
      }),
    );

    let taskTitle = "";
    let handoff = "";
    let todos: TodoItem[] = [];
    let taskStatus: "in_progress" | "done" | undefined;
    let taskUpdatedAt = "";
    let branch = "";
    let autoState = "已停止";
    let lastClient = "";
    let lastTool = "";
    let jobs: JobRecord[] = [];
    let activities: ActivityItem[] = [];
    let archivedCount = 0;
    let sessionSummaries: SessionSummary[] = [];

    if (existsSync(dbFile)) {
      let sqlite: DatabaseSync | undefined;
      try {
        sqlite = new DatabaseSync(dbFile, { readOnly: true });

        if (tableExists(sqlite, "lite_tasks")) {
          const row = sqlite
            .prepare(
              `SELECT title, summary, todos_json, status, updated_at
               FROM lite_tasks
               WHERE archived = 0
               ORDER BY id DESC
               LIMIT 1`,
            )
            .get() as Record<string, unknown> | undefined;
          if (row) {
            taskTitle = String(row.title ?? "");
            handoff = String(row.summary ?? "");
            todos = safeJsonParse<TodoItem[]>(row.todos_json, []);
            taskStatus = row.status === "done" ? "done" : "in_progress";
            taskUpdatedAt = String(row.updated_at ?? "");
          }

          const archRow = sqlite
            .prepare("SELECT count(*) AS n FROM lite_tasks WHERE archived = 1")
            .get() as { n?: number } | undefined;
          archivedCount = Number(archRow?.n ?? 0);
        }

        if (tableExists(sqlite, "lite_meta")) {
          const snapRow = sqlite
            .prepare("SELECT value_json FROM lite_meta WHERE key = 'auto_snapshot'")
            .get() as { value_json?: string } | undefined;
          const snap = safeJsonParse<{ branch?: string; autoState?: string }>(snapRow?.value_json, {});
          if (typeof snap.branch === "string") branch = snap.branch;
          if (typeof snap.autoState === "string" && snap.autoState) autoState = snap.autoState;

          const clientRow = sqlite
            .prepare("SELECT value_json FROM lite_meta WHERE key = 'last_client'")
            .get() as { value_json?: string } | undefined;
          const client = safeJsonParse<{ lastClientId?: string; lastTool?: string }>(
            clientRow?.value_json,
            {},
          );
          if (typeof client.lastClientId === "string") lastClient = client.lastClientId;
          if (typeof client.lastTool === "string") lastTool = client.lastTool;
        }

        if (tableExists(sqlite, "lite_jobs")) {
          const rows = sqlite
            .prepare(
              `SELECT id, command, tool_summary, status, exit_code, started_at, ended_at, log_path, output_tail
               FROM lite_jobs
               ORDER BY started_at DESC
               LIMIT 12`,
            )
            .all() as Array<Record<string, unknown>>;
          jobs = rows.map((row) => {
            const startedAt = String(row.started_at ?? "");
            const endedAt = typeof row.ended_at === "string" && row.ended_at ? row.ended_at : null;
            const statusRaw = String(row.status ?? "DONE");
            const status: JobRecord["status"] =
              statusRaw === "RUNNING" || statusRaw === "CANCELED" ? statusRaw : "DONE";
            const outputTail = typeof row.output_tail === "string" ? row.output_tail : undefined;
            return {
              id: String(row.id ?? ""),
              command: String(row.command ?? ""),
              toolSummary: String(row.tool_summary ?? ""),
              running: false,
              status: status === "RUNNING" ? "DONE" : status,
              startedAt,
              elapsed: formatElapsedSafe(startedAt, endedAt),
              exitCode: typeof row.exit_code === "number" ? row.exit_code : null,
              logPath: String(row.log_path ?? ""),
              ...(outputTail ? { outputTail } : {}),
            };
          });
        }

        if (tableExists(sqlite, "mcp_activity_calls")) {
          const withClientId = hasColumn(sqlite, "mcp_activity_calls", "client_id");
          const rows = sqlite
            .prepare(
              `SELECT id, created_at, mcp_session_id, ${withClientId ? "client_id," : ""} tool, args_json, output_preview, duration_ms, is_error
               FROM mcp_activity_calls
               ORDER BY id DESC
               LIMIT 40`,
            )
            .all() as Array<Record<string, unknown>>;
          activities = rows.map((r) => {
            const createdAt = String(r.created_at ?? "");
            const tool = String(r.tool ?? "");
            const argsJson = String(r.args_json ?? "{}");
            const outputPreview = String(r.output_preview ?? "");
            const durationMs = Number(r.duration_ms ?? 0);
            const isError = Number(r.is_error ?? 0) !== 0;
            const item: ActivityItem = {
              id: String(r.id ?? ""),
              time: formatLocalTime(createdAt),
              createdAt,
              tool,
              icon: mapToolIcon(tool),
              session: String(r.mcp_session_id ?? "stateless"),
              text: summarizeArgsText(tool, argsJson),
              state: isError ? "warn" : "ok",
              meta: `${durationMs}ms`,
              detail: (outputPreview.trim() || argsJson).slice(0, 600),
              durationMs,
              isError,
            };
            if (withClientId && r.client_id != null && String(r.client_id) !== "") {
              item.clientId = String(r.client_id);
            }
            return item;
          });

          const summaryRows = sqlite
            .prepare(
              `SELECT
                 mcp_session_id,
                 ${withClientId ? "COALESCE(MAX(NULLIF(client_id, '')), '')" : "''"} AS client_id,
                 COUNT(*) AS calls,
                 SUM(CASE WHEN is_error != 0 THEN 1 ELSE 0 END) AS errors,
                 MAX(created_at) AS last_at
               FROM mcp_activity_calls
               GROUP BY mcp_session_id
               ORDER BY last_at DESC
               LIMIT 30`,
            )
            .all() as Array<Record<string, unknown>>;
          sessionSummaries = summaryRows.map((r) => {
            const clientId = String(r.client_id ?? "");
            const clientAlias = (clientId && cfg.clientAliases?.[clientId]) ? cfg.clientAliases[clientId]! : clientId;
            return {
              sessionId: String(r.mcp_session_id ?? ""),
              clientId,
              clientAlias,
              calls: Number(r.calls ?? 0),
              errors: Number(r.errors ?? 0),
              lastAt: String(r.last_at ?? ""),
              active: false,
            };
          });
        }
      } catch {
        // Fall back to minimal stopped snapshot if DB is unreadable.
      } finally {
        try {
          sqlite?.close();
        } catch {
          // Ignore close failure.
        }
      }
    }

    const clientAlias = lastClient
      ? (cfg.clientAliases?.[lastClient] ?? lastClient)
      : "";
    const { progress, progressText } = formatProgress(todos, taskStatus);

    return {
      id: cfg.id,
      name: cfg.name,
      path: cfg.path,
      host: cfg.host,
      aliasHosts: [...(cfg.aliasHosts ?? [])],
      status: "stopped",
      sessions: 0,
      subagents: 0,
      updated: taskUpdatedAt || activities[0]?.createdAt || "",
      lastClient,
      clientAlias,
      lastTool,
      autoState,
      branch,
      taskTitle,
      handoff,
      todos,
      jobs,
      skills,
      activities,
      progress,
      progressText,
      readOnly,
      pathJail,
      codeMode,
      writeLease: null,
      archivedCount,
      sessionSummaries,
    };
  }
}

export { resourceUrlFromServerUrl };
