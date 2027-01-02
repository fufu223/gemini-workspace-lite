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
import {
  ACTIVITY_HISTORY_LIMIT,
  ActivityStore,
  activityItemFromRow,
  buildSessionLabel,
  serializeArgsForStorage,
  summarizeActionDetail,
  summarizeActivityText,
  mapToolIcon,
  formatLocalTime,
} from "../engine/activity-store.js";
import {
  buildActivityMeta,
  extractAgentRole,
  extractChatTitle,
  extractExplicitThreadId,
  extractIntent,
  extractParentThreadId,
  extractUserPrompt,
} from "../engine/activity-meta.js";
import {
  AgyBridge,
  buildServerInstructions,
  type BridgeToolCallResult,
  type ExposedMcpTool,
} from "../engine/agy-bridge.js";
import { CodeModeManager, codeModeToolDefinitions, type CodeModeCallContext, type CodeModeChildToolFinish, type CodeModeChildToolStart, type CodeModeToolGuardResult } from "../engine/code-mode.js";
import { databasePath, openDatabase, type DatabaseHandle } from "../engine/db/client.js";
import { callFastTool, fastToolDefinitions, isFastTool } from "../engine/fast-tools.js";
import { resolveSpillDir } from "../engine/agy-fast/utils/spill.js";
import type { LoggingConfig } from "../engine/logger.js";
import { SingleUserOAuthProvider } from "../engine/oauth-provider.js";
import { buildDefaultDeniedPaths, type PathJailPolicy } from "../engine/path-jail.js";
import { redactObject, redactSecrets } from "../engine/sanitize.js";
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
import {
  ACCOUNT_RECENT_WINDOW_MS,
  buildAccountSummaries as buildAccountSummaryList,
  type ClientActivityStat,
  type RegisteredClientInfo,
} from "../state/account-summary.js";
import { formatLeaseConflict, WriteLeaseManager, type ReleaseLeaseFilter } from "../state/write-lease.js";
import { planToolLease } from "../state/tool-lease.js";
import {
  LITE_VERSION,
  type AccountSummary,
  type ActivityItem,
  type ActivityMeta,
  type ArchivedTaskItem,
  type ConsoleSseEvent,
  type InFlightToolInfo,
  type JobRecord,
  type MirrorSyncResult,
  type MirrorTurn,
  type MirrorTurnInput,
  type SessionRosterStatus,
  type SessionSummary,
  type SkillSummary,
  type ThreadSummary,
  type TodoItem,
  type WorkspaceConfig,
  type WorkspaceSnapshot,
  type WriteLeaseEntry,
  type WriteLeaseInfo,
} from "../types.js";

const DEFAULT_HOLD_MS = 45_000;
const DEFAULT_SESSION_IDLE_TTL_MS = 30 * 60_000;
const DEFAULT_ACCESS_TOKEN_TTL_SEC = 60 * 60;
const DEFAULT_REFRESH_TOKEN_TTL_SEC = 30 * 24 * 60 * 60;
const DEFAULT_REFRESH_TOKEN_GRACE_SEC = 300;
const DEFAULT_MAX_ACTIVITY_CALLS = 500;
const SNAPSHOT_ACTIVITY_PREVIEW = 40;
const SNAPSHOT_COALESCE_MS = 120;
const ACTIVE_SESSION_WINDOW_MS = 45_000;
const SESSION_SWEEP_INTERVAL_MS = 5_000;
const SESSION_ROSTER_LIMIT = 30;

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

type LeaseGuardDecision =
  | { ok: true; release?: () => void }
  | { ok: false; message: string };

interface SessionActivityState {
  lastToolCallAt: number;
  inFlight: number;
  inFlightTools: Map<string, InFlightToolInfo>;
  lastTool?: string;
  lastText?: string;
}

interface SessionMeta {
  ordinal: number;
  createdAt: string;
  clientName: string;
  clientVersion: string;
  clientId?: string;
}

function extractInitializeClientMeta(body: unknown): { name: string; version: string; title: string } {
  const pick = (item: unknown): { name: string; version: string; title: string } | null => {
    if (!item || typeof item !== "object") return null;
    const msg = item as { method?: unknown; params?: unknown };
    if (msg.method !== "initialize" || !msg.params || typeof msg.params !== "object") return null;
    const clientInfo = (msg.params as { clientInfo?: unknown }).clientInfo;
    if (!clientInfo || typeof clientInfo !== "object") return { name: "", version: "", title: "" };
    const info = clientInfo as Record<string, unknown>;
    return {
      name: typeof info.name === "string" ? info.name.slice(0, 80) : "",
      version: typeof info.version === "string" ? info.version.slice(0, 40) : "",
      title: typeof info.title === "string" ? info.title.slice(0, 80) : "",
    };
  };
  if (Array.isArray(body)) {
    for (const item of body) {
      const m = pick(item);
      if (m) return m;
    }
    return { name: "", version: "", title: "" };
  }
  return pick(body) ?? { name: "", version: "", title: "" };
}

function safeArgsForSummary(args: Record<string, unknown>): string {
  try {
    return redactSecrets(JSON.stringify(args ?? {}));
  } catch {
    return "{}";
  }
}

export interface WorkspaceRuntimeOptions {
  config: WorkspaceConfig;
  stateDir: string;
  ownerToken: string;
  mcpPort: number;
  onEvent?: (event: ConsoleSseEvent) => void;
  /** Persist an account label supplied on the OAuth authorization form. */
  persistClientAlias?: (clientId: string, alias: string) => void;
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

function accountStatusSignature(accounts: readonly AccountSummary[]): string {
  return accounts
    .map(
      (a) =>
        `${a.clientId}:${a.status}:${a.openSessions}:${a.activeSessions}:${a.heldLeases.length}:${a.currentTools.map((t) => t.tool).join(",")}`,
    )
    .join("|");
}

function hasColumn(sqlite: DatabaseSync, tableName: string, columnName: string): boolean {
  const cols = sqlite
    .prepare(`PRAGMA table_info(${tableName})`)
    .all() as Array<{ name?: string }>;
  return cols.some((c) => c.name === columnName);
}

function activitySelectColumns(sqlite: DatabaseSync, withClientId: boolean): string {
  const cols = [
    "id",
    "created_at",
    "mcp_session_id",
    ...(withClientId ? ["client_id"] : []),
    "tool",
    "args_json",
    "output_preview",
    "duration_ms",
    "is_error",
  ];
  for (const optional of ["call_id", "parent_call_id", "intent", "meta_json", "thread_id", "user_prompt"]) {
    if (hasColumn(sqlite, "mcp_activity_calls", optional)) cols.push(optional);
  }
  return cols.join(", ");
}

function readRegisteredClientsReadOnly(sqlite: DatabaseSync): RegisteredClientInfo[] {
  if (!tableExists(sqlite, "oauth_clients")) return [];
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const hasAccessTable = tableExists(sqlite, "oauth_access_tokens");
    const hasRefreshTable = tableExists(sqlite, "oauth_refresh_tokens");
    const accessExpr = hasAccessTable
      ? "EXISTS(SELECT 1 FROM oauth_access_tokens a WHERE a.client_id = c.client_id AND a.expires_at >= ?)"
      : "0";
    const refreshExpr = hasRefreshTable
      ? "EXISTS(SELECT 1 FROM oauth_refresh_tokens r WHERE r.client_id = c.client_id AND r.expires_at >= ?)"
      : "0";
    const bindParams: number[] = [];
    if (hasAccessTable) bindParams.push(nowSec);
    if (hasRefreshTable) bindParams.push(nowSec);
    const rows = sqlite
      .prepare(
        `SELECT c.client_id, c.client_json, c.issued_at,
                ${accessExpr} AS has_access,
                ${refreshExpr} AS has_refresh
         FROM oauth_clients c
         ORDER BY c.issued_at DESC, c.client_id ASC`,
      )
      .all(...bindParams) as Array<{
        client_id?: string;
        client_json?: string;
        issued_at?: number;
        has_access?: number;
        has_refresh?: number;
      }>;
    return rows.map((row) => {
      let clientName: string | undefined;
      let redirectUris: string[] | undefined;
      try {
        const parsed = JSON.parse(String(row.client_json ?? "{}")) as {
          client_name?: unknown;
          redirect_uris?: unknown;
        };
        if (typeof parsed?.client_name === "string" && parsed.client_name.trim()) {
          clientName = parsed.client_name.trim();
        }
        if (Array.isArray(parsed?.redirect_uris)) {
          const uris = parsed.redirect_uris
            .filter((u): u is string => typeof u === "string" && u.trim().length > 0)
            .map((u) => u.trim());
          if (uris.length > 0) redirectUris = uris;
        }
      } catch {
        // Ignore malformed legacy metadata.
      }
      const issuedSec = Number(row.issued_at);
      return {
        clientId: String(row.client_id ?? ""),
        ...(clientName ? { clientName } : {}),
        ...(redirectUris ? { redirectUris } : {}),
        issuedAt: Number.isFinite(issuedSec) && issuedSec > 0
          ? new Date(issuedSec * 1000).toISOString()
          : "",
        hasValidToken: Number(row.has_access ?? 0) !== 0 || Number(row.has_refresh ?? 0) !== 0,
      };
    }).filter((item) => Boolean(item.clientId));
  } catch {
    return [];
  }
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
  private readonly persistClientAlias?: (clientId: string, alias: string) => void;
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
  private readonly sessionActivity = new Map<string, SessionActivityState>();
  private readonly sessionMeta = new Map<string, SessionMeta>();
  private readonly inFlightThreads = new Map<string, number>();
  private nextSessionOrdinal = 1;
  private readonly startedAt = new Date().toISOString();
  private subagentSweepTimer?: NodeJS.Timeout;
  private snapshotTimer?: NodeJS.Timeout;
  private lastReportedActiveTotal = 0;
  private lastAccountStatusSignature = "";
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
      sessionAliases: options.config.sessionAliases ? { ...options.config.sessionAliases } : {},
    };
    this.stateDir = options.stateDir;
    this.onEvent = options.onEvent;
    this.persistClientAlias = options.persistClientAlias;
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

    const spillDir = resolveSpillDir();
    const readOnlyDirs = uniqueStrings([
      ...this.discoveredSkills.map((s) => dirname(s.path)),
      ...this.config.skillPaths,
      // agy-fast spills oversized tool output here and tells the model to read it with read_file.
      ...(spillDir ? [spillDir] : []),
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

    this.writeLease = new WriteLeaseManager({
      ttlMs: this.config.writeLeaseTtlMs,
      onChange: () => this.emitWorkspaceSnapshot(),
    });

    // When readOnly is enabled, force-disable Code Mode.
    if (this.config.codeMode !== false && !this.readOnly) {
      this.codeMode = new CodeModeManager(this.bridge, DEFAULT_HOLD_MS, {
        readOnly: this.readOnly,
        pathJail: this.pathJailPolicy,
        beforeToolCall: (clientId, toolName, toolArgs) =>
          this.acquireToolLease(clientId, toolName, toolArgs),
        onChildToolStart: (info) => this.handleChildActivityStart(info),
        onChildToolFinish: (info) => this.handleChildActivityFinish(info),
      });
    }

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
        onClientAuthorized: (clientId, accountLabel) => {
          const clean = (accountLabel ?? "").trim();
          if (!clean) return;
          try {
            this.persistClientAlias?.(clientId, clean);
          } catch {
            // Keep the in-memory alias even if config persistence fails transiently.
          }
          this.updateClientAliases({ ...(this.config.clientAliases ?? {}), [clientId]: clean });
        },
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
        activeSessions: this.getOpenSessionCount(),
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
      if (clientId && existing.lastClientId !== clientId) {
        const previousClientId = existing.lastClientId;
        existing.lastClientId = clientId;
        const meta = this.sessionMeta.get(sessionId);
        if (meta) meta.clientId = clientId;
        if (previousClientId) this.maybeReleaseClientLeasesAfterClose(previousClientId);
      }
      await existing.transport.handleRequest(req, res, req.body);
      if (req.method === "DELETE") {
        await this.dropSession(sessionId);
      }
      return;
    }

    if (req.method === "POST" && isInitializeBody(req.body)) {
      const initClient = extractInitializeClientMeta(req.body);
      const sessionHolder: { entry?: ActiveMcpSession } = {};
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (newSessionId) => {
          if (sessionHolder.entry) {
            this.sessions.set(newSessionId, sessionHolder.entry);
            this.sessionMeta.set(newSessionId, {
              ordinal: this.nextSessionOrdinal++,
              createdAt: new Date().toISOString(),
              clientName: initClient.title || initClient.name,
              clientVersion: initClient.version,
              ...(clientId ? { clientId } : {}),
            });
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
          this.maybeReleaseClientLeasesAfterClose(entry.lastClientId ?? this.sessionMeta.get(sid)?.clientId);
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
      const customAlias = (clientId && this.config.clientAliases?.[clientId]) || "";
      const clientAlias = this.resolveClientAlias(clientId, customAlias);
      const startMs = Date.now();
      const startedAt = new Date(startMs).toISOString();
      const callId = randomUUID();
      const argsJson = serializeArgsForStorage(args);
      const actionSummary = (
        summarizeActionDetail(toolName, argsJson)
        || summarizeActivityText(toolName, argsJson)
      ).slice(0, 120);
      const intent = extractIntent(args);
      const userPrompt = extractUserPrompt(args);
      const chatTitle = extractChatTitle(args);
      const explicitThreadId = extractExplicitThreadId(args);
      const parentThreadId = extractParentThreadId(args);
      const agentRole = extractAgentRole(args);
      const threadId = this.activityStore.resolveOrCreateThread(clientId, {
        ...(explicitThreadId ? { explicitThreadId } : {}),
        ...(parentThreadId ? { parentThreadId } : {}),
        ...(agentRole ? { agentRole } : {}),
        ...(chatTitle ? { chatTitle } : {}),
        mcpSessionId: sessionId,
        ...(userPrompt ? { defaultTitle: userPrompt } : {}),
        at: startedAt,
      });
      this.inFlightThreads.set(threadId, (this.inFlightThreads.get(threadId) ?? 0) + 1);

      const tracked: SessionActivityState = this.sessionActivity.get(activityKey) ?? {
        lastToolCallAt: startMs,
        inFlight: 0,
        inFlightTools: new Map<string, InFlightToolInfo>(),
      };
      tracked.inFlight += 1;
      tracked.lastToolCallAt = startMs;
      tracked.lastTool = toolName;
      tracked.lastText = actionSummary;
      tracked.inFlightTools.set(callId, {
        tool: toolName,
        summary: actionSummary,
        startedAt,
      });
      this.sessionActivity.set(activityKey, tracked);

      // Emit the live "start" card immediately; the matching "finish" event reuses callId.
      this.emitEvent(
        "activity",
        this.buildLiveActivityStart({
          callId,
          threadId,
          ...(userPrompt ? { userPrompt } : {}),
          toolName,
          sessionKey: activityKey,
          clientId,
          customAlias,
          args,
          startedAt,
        }),
      );
      this.emitWorkspaceSnapshot();

      let result: BridgeToolCallResult;
      let leaseGuard: LeaseGuardDecision = { ok: true };
      try {
        leaseGuard = this.acquireToolLease(clientId, toolName, args);
        if (!leaseGuard.ok) {
          result = {
            content: [{ type: "text", text: leaseGuard.message }],
            isError: true,
          };
        } else {
          if (leaseGuard.release) this.emitWorkspaceSnapshot();
          result = await this.dispatchToolCall(sessionId, toolName, args, {
            ...(clientId ? { clientId } : {}),
            ...(clientAlias ? { clientAlias } : {}),
            callId,
            threadId,
          });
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
        try {
          if (leaseGuard.ok) leaseGuard.release?.();
        } catch {
          // Ignore lease release failures here; bookkeeping already ran.
        }
        const remThread = (this.inFlightThreads.get(threadId) ?? 1) - 1;
        if (remThread <= 0) this.inFlightThreads.delete(threadId);
        else this.inFlightThreads.set(threadId, remThread);
        const current = this.sessionActivity.get(activityKey);
        if (current) {
          current.inFlight = Math.max(0, current.inFlight - 1);
          current.lastToolCallAt = Date.now();
          current.inFlightTools.delete(callId);
        }
      }

      // A successful save_handoff ends this account's phase; release all of its leases.
      if (toolName === "save_handoff" && !result.isError) {
        this.writeLease.releaseByClient(clientId ?? "anonymous");
      }

      const durationMs = Date.now() - startMs;
      const outputText = result.content
        .map((block) => (block.type === "text" ? block.text : `[${block.type}]`))
        .join("\n");

      const activity = this.activityStore.recordCall({
        mcpSessionId: sessionId,
        clientId,
        ...(customAlias ? { clientAlias: customAlias } : {}),
        tool: toolName,
        args,
        outputText,
        durationMs,
        isError: Boolean(result.isError),
        callId,
        threadId,
        ...(chatTitle ? { chatTitle } : {}),
        ...(userPrompt ? { userPrompt } : {}),
        ...(intent ? { intent } : {}),
      });

      this.handoffStore.recordClientActivity(clientId, toolName);
      this.emitEvent("activity", { ...activity, phase: "finish" as const });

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

  private resolveClientAlias(clientId: string | undefined, customAlias?: string): string {
    const id = (clientId ?? "").trim();
    if (customAlias && customAlias.trim()) return customAlias.trim();
    if (!id) return "";
    return (this.config.clientAliases?.[id] ?? "").trim() || id;
  }

  private acquireToolLease(
    clientId: string | undefined,
    toolName: string,
    args: Record<string, unknown> | undefined,
  ): LeaseGuardDecision {
    // readOnly blocks every write tool before execution; never create phantom leases there.
    if (this.readOnly) return { ok: true };
    const plan = planToolLease(toolName, args, this.config.path);
    if (!plan || plan.targets.length === 0) return { ok: true };
    const alias = this.resolveClientAlias(clientId);
    const res = this.writeLease.acquireMany(clientId, alias, plan.targets);
    if (!res.ok) {
      return { ok: false, message: formatLeaseConflict(res.conflict) };
    }
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        for (const handle of res.leases) handle.release();
      },
    };
  }

  private buildLiveActivityStart(params: {
    callId: string;
    parentCallId?: string;
    threadId?: string;
    userPrompt?: string;
    toolName: string;
    sessionKey: string;
    clientId?: string;
    customAlias?: string;
    args: Record<string, unknown>;
    startedAt: string;
  }): ActivityItem {
    const argsJson = serializeArgsForStorage(params.args);
    const intent = extractIntent(params.args);
    const userPrompt = params.userPrompt || extractUserPrompt(params.args);
    const clientId = params.clientId?.trim() || undefined;
    const customAlias = (params.customAlias ?? "").trim();
    return {
      id: `live:${params.callId}`,
      callId: params.callId,
      ...(params.parentCallId ? { parentCallId: params.parentCallId } : {}),
      ...(params.threadId ? { threadId: params.threadId } : {}),
      ...(userPrompt ? { userPrompt } : {}),
      ...(intent ? { intent } : {}),
      time: formatLocalTime(params.startedAt),
      createdAt: params.startedAt,
      tool: params.toolName,
      icon: mapToolIcon(params.toolName),
      session: params.sessionKey,
      ...(clientId ? { clientId } : {}),
      ...(customAlias && clientId && customAlias !== clientId ? { clientAlias: customAlias } : {}),
      text: summarizeActivityText(params.toolName, argsJson),
      state: "run",
      meta: buildActivityMeta(params.toolName, params.args, "", false),
      detail: "",
      argsPreview: argsJson.slice(0, 4_000),
      outputPreview: "",
      durationMs: 0,
      isError: false,
      phase: "start",
    };
  }

  private handleChildActivityStart(info: CodeModeChildToolStart): void {
    const clientId = info.clientId?.trim() || undefined;
    const customAlias = clientId ? (this.config.clientAliases?.[clientId] ?? "") : "";
    try {
      this.emitEvent(
        "activity",
        this.buildLiveActivityStart({
          callId: info.callId,
          ...(info.parentCallId ? { parentCallId: info.parentCallId } : {}),
          ...(info.threadId ? { threadId: info.threadId } : {}),
          toolName: info.tool,
          sessionKey: info.mcpSessionId,
          clientId,
          customAlias,
          args: info.args,
          startedAt: info.startedAt,
        }),
      );
    } catch {
      // Hook failures must not break Code Mode scripts.
    }
  }

  private handleChildActivityFinish(info: CodeModeChildToolFinish): void {
    try {
      const clientId = info.clientId?.trim() || undefined;
      const customAlias = clientId ? (this.config.clientAliases?.[clientId] ?? "") : "";
      const activity = this.activityStore.recordCall({
        mcpSessionId: info.mcpSessionId,
        clientId,
        ...(customAlias ? { clientAlias: customAlias } : {}),
        tool: info.tool,
        args: info.args,
        outputText: info.outputText,
        durationMs: info.durationMs,
        isError: info.isError,
        callId: info.callId,
        ...(info.parentCallId ? { parentCallId: info.parentCallId } : {}),
        ...(info.threadId ? { threadId: info.threadId } : {}),
      });
      this.emitEvent("activity", { ...activity, phase: "finish" as const });
      this.emitWorkspaceSnapshot();
    } catch {
      // Hook failures must not break Code Mode scripts.
    }
  }

  private async dispatchToolCall(
    sessionId: string | undefined,
    toolName: string,
    args: Record<string, unknown>,
    context?: CodeModeCallContext,
  ): Promise<BridgeToolCallResult> {
    if (isHandoffTool(toolName)) {
      return callHandoffTool(this.handoffStore, toolName, args);
    }
    if (this.codeMode?.isCodeModeTool(toolName)) {
      return this.codeMode.callTool(sessionId, toolName, args, context);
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
    this.maybeReleaseClientLeasesAfterClose(entry.lastClientId ?? this.sessionMeta.get(sessionId)?.clientId);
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

  /** Release all leases of an account once its last open MCP session closed. */
  private maybeReleaseClientLeasesAfterClose(clientId: string | undefined): void {
    const id = (clientId ?? "").trim();
    if (!id) return;
    for (const [sid, entry] of this.sessions.entries()) {
      const holder = entry.lastClientId ?? this.sessionMeta.get(sid)?.clientId;
      if (holder === id) return;
    }
    const released = this.writeLease.releaseByClient(id);
    if (released > 0) this.emitWorkspaceSnapshot();
  }

  private getOpenSessionCount(): number {
    return Math.max(this.sessions.size, this.bridge.activeSessionCount());
  }

  private getActiveSessionIds(now = Date.now()): Set<string> {
    const ids = new Set<string>();
    for (const sid of this.sessions.keys()) {
      ids.add(sid);
    }
    for (const [key, act] of this.sessionActivity.entries()) {
      if (act.inFlight > 0 || now - act.lastToolCallAt <= ACTIVE_SESSION_WINDOW_MS) {
        ids.add(key);
      }
    }
    return ids;
  }

  /** Sessions currently executing a tool or that called a tool within the recent window. */
  private getRecentActiveSessionCount(now = Date.now()): number {
    let count = 0;
    for (const act of this.sessionActivity.values()) {
      if (act.inFlight > 0 || now - act.lastToolCallAt <= ACTIVE_SESSION_WINDOW_MS) {
        count += 1;
      }
    }
    return count;
  }

  private isSessionRecentlyActive(act: SessionActivityState | undefined, now: number): boolean {
    return Boolean(act && (act.inFlight > 0 || now - act.lastToolCallAt <= ACTIVE_SESSION_WINDOW_MS));
  }

  private buildSessionSummaries(now: number): SessionSummary[] {
    const clientAliases = this.config.clientAliases ?? {};
    const sessionAliases = this.config.sessionAliases ?? {};
    const liveState = (sessionId: string, meta: SessionMeta | undefined) => {
      const act = this.sessionActivity.get(sessionId);
      const running = Boolean(act && act.inFlight > 0);
      const recent = running || this.isSessionRecentlyActive(act, now);
      const label = buildSessionLabel(sessionId, sessionAliases[sessionId], meta?.ordinal);
      return { act, running, recent, label };
    };

    const base = this.activityStore.getSessionSummaries(
      clientAliases,
      this.getActiveSessionIds(now),
      sessionAliases,
    );
    const roster: SessionSummary[] = [];
    const seen = new Set<string>();

    for (const s of base) {
      seen.add(s.sessionId);
      const meta = this.sessionMeta.get(s.sessionId);
      const live = liveState(s.sessionId, meta);
      const isOpen = this.sessions.has(s.sessionId);
      const status: SessionRosterStatus = live.running
        ? "running"
        : live.recent
          ? "recent"
          : isOpen
            ? "connected"
            : "idle";
      roster.push({
        ...s,
        label: live.label.label,
        labelSource: live.label.labelSource,
        status,
        active: live.running || live.recent,
        inFlight: live.act ? live.act.inFlight : 0,
        currentTools: live.running && live.act ? [...live.act.inFlightTools.values()] : [],
        lastTool: live.act?.lastTool || s.lastTool,
        lastText: live.act?.lastText || s.lastText,
        ...(meta?.clientName ? { clientName: meta.clientName } : {}),
        ...(meta?.clientVersion ? { clientVersion: meta.clientVersion } : {}),
      });
    }

    // Open sessions that have not recorded a tool call yet.
    for (const [sid, entry] of this.sessions.entries()) {
      if (seen.has(sid)) continue;
      seen.add(sid);
      const meta = this.sessionMeta.get(sid);
      const live = liveState(sid, meta);
      const clientId = entry.lastClientId ?? "";
      const clientAlias = clientId ? (clientAliases[clientId] ?? clientId) : "";
      const status: SessionRosterStatus = live.running
        ? "running"
        : live.recent
          ? "recent"
          : "connected";
      roster.push({
        sessionId: sid,
        clientId,
        clientAlias: clientAlias || clientId,
        calls: 0,
        errors: 0,
        lastAt: meta?.createdAt ?? "",
        active: live.running || live.recent,
        label: live.label.label,
        labelSource: live.label.labelSource,
        status,
        inFlight: live.act ? live.act.inFlight : 0,
        currentTools: live.running && live.act ? [...live.act.inFlightTools.values()] : [],
        lastTool: live.act?.lastTool ?? "",
        lastText: live.act?.lastText ?? "",
        ...(meta?.clientName ? { clientName: meta.clientName } : {}),
        ...(meta?.clientVersion ? { clientVersion: meta.clientVersion } : {}),
      });
    }

    // Activity keys not covered above (e.g. "stateless" fallback calls).
    for (const [key, act] of this.sessionActivity.entries()) {
      if (seen.has(key)) continue;
      seen.add(key);
      const running = act.inFlight > 0;
      const recent = running || this.isSessionRecentlyActive(act, now);
      const label = buildSessionLabel(key, key === "stateless" ? undefined : sessionAliases[key]);
      roster.push({
        sessionId: key,
        clientId: "",
        clientAlias: "",
        calls: 0,
        errors: 0,
        lastAt: new Date(act.lastToolCallAt).toISOString(),
        active: running || recent,
        label: label.label,
        labelSource: label.labelSource,
        status: running ? "running" : recent ? "recent" : "connected",
        inFlight: act.inFlight,
        currentTools: running ? [...act.inFlightTools.values()] : [],
        lastTool: act.lastTool ?? "",
        lastText: act.lastText ?? "",
      });
    }

    const rank: Record<SessionRosterStatus, number> = { running: 0, recent: 1, connected: 2, idle: 3 };
    roster.sort((a, b) => rank[a.status] - rank[b.status] || b.lastAt.localeCompare(a.lastAt));
    return roster.slice(0, SESSION_ROSTER_LIMIT);
  }

  private startSubagentSweep(): void {
    if (this.subagentSweepTimer) return;
    this.subagentSweepTimer = setInterval(() => {
      if (this.closed) return;
      const now = Date.now();
      let pruned = false;
      for (const [key, act] of this.sessionActivity.entries()) {
        if (act.inFlight === 0 && now - act.lastToolCallAt > ACTIVE_SESSION_WINDOW_MS) {
          this.sessionActivity.delete(key);
          pruned = true;
        }
      }
      const runningJobs = this.handoffStore.getJobs().filter((j) => j.running).length;
      const currentTotal = this.getRecentActiveSessionCount(now) + runningJobs;
      const leasePruned = this.writeLease.pruneExpired(now);
      const sessionSummaries = this.buildSessionSummaries(now);
      const accountSummaries = this.buildAccountSummariesLive(now, sessionSummaries);
      const accountSignature = accountStatusSignature(accountSummaries);
      if (
        pruned
        || leasePruned
        || currentTotal !== this.lastReportedActiveTotal
        || accountSignature !== this.lastAccountStatusSignature
      ) {
        this.lastAccountStatusSignature = accountSignature;
        this.emitWorkspaceSnapshot();
      }
    }, SESSION_SWEEP_INTERVAL_MS);
    this.subagentSweepTimer.unref?.();
  }

  private buildAccountSummariesLive(
    now: number,
    sessionSummaries: SessionSummary[],
    leases?: readonly WriteLeaseEntry[],
  ): AccountSummary[] {
    const registered: RegisteredClientInfo[] = this.oauthProvider.listRegisteredClients();
    const activityStats: ClientActivityStat[] = this.activityStore.getClientStats();
    const leaseList = leases ?? this.writeLease.getLeases(now);
    const openSessionIds = new Set<string>(this.sessions.keys());
    const knownClientIds = new Set<string>();
    for (const [sid, entry] of this.sessions.entries()) {
      const cid = entry.lastClientId ?? this.sessionMeta.get(sid)?.clientId;
      if (cid) knownClientIds.add(cid);
    }
    return buildAccountSummaryList({
      registered,
      activityStats,
      sessions: sessionSummaries,
      leases: leaseList,
      openSessionIds,
      clientAliases: this.config.clientAliases ?? {},
      now,
      knownClientIds,
      activeWindowMs: ACCOUNT_RECENT_WINDOW_MS,
    });
  }

  updateClientAliases(aliases: Record<string, string>): void {
    this.config.clientAliases = { ...aliases };
    this.handoffStore.setClientAliases(aliases);
    this.emitWorkspaceSnapshot();
  }

  updateSessionAliases(aliases: Record<string, string>): void {
    this.config.sessionAliases = { ...aliases };
    this.emitWorkspaceSnapshot();
  }

  releaseWriteLease(filter?: ReleaseLeaseFilter): WorkspaceSnapshot {
    const hasFilter = Boolean(
      filter && (filter.clientId?.trim() || filter.path?.trim() || filter.scope),
    );
    if (hasFilter) {
      this.writeLease.releaseLeases(filter);
    } else {
      this.writeLease.forceRelease();
    }
    return this.emitWorkspaceSnapshotNow();
  }

  getArchivedTasks(limit = 50): ArchivedTaskItem[] {
    return this.handoffStore.listArchivedTasks(limit);
  }

  restoreArchivedTask(taskId: number): WorkspaceSnapshot | null {
    const restored = this.handoffStore.restoreArchivedTask(taskId);
    if (!restored) return null;
    return this.emitWorkspaceSnapshotNow();
  }

  createThread(clientId: string, title = ""): { thread: ThreadSummary; snapshot: WorkspaceSnapshot } {
    const thread = this.activityStore.createNewThread(clientId, title);
    const snapshot = this.emitWorkspaceSnapshotNow();
    return { thread, snapshot };
  }

  renameThread(threadId: string, title: string): { thread: ThreadSummary; snapshot: WorkspaceSnapshot } | null {
    const running = new Set(this.inFlightThreads.keys());
    const thread = this.activityStore.renameThread(threadId, title, running);
    if (!thread) return null;
    const snapshot = this.emitWorkspaceSnapshotNow();
    return { thread, snapshot };
  }

  syncMirrorChat(input: {
    clientId?: string;
    webChatId: string;
    title?: string;
    turns: MirrorTurnInput[];
  }): MirrorSyncResult {
    const running = new Set(this.inFlightThreads.keys());
    const result = this.activityStore.upsertMirrorChat(input, running);
    if (result.changed) {
      this.emitEvent("mirror", {
        thread: result.thread,
        turns: result.turns,
      });
      this.emitWorkspaceSnapshot();
    }
    return result;
  }

  getMirrorTurns(limit = 200): MirrorTurn[] {
    return this.activityStore.listMirrorTurns({ limit });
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
      activeSubagents: snap.activeSessions,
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

  /** Full recent activity history for the activity page (up to the store's prune limit). */
  getActivities(limit = 300): ActivityItem[] {
    return this.activityStore.toActivityItems(limit, this.config.clientAliases);
  }

  getSnapshot(): WorkspaceSnapshot {
    const active = this.handoffStore.getActiveTask();
    const auto = this.handoffStore.getCachedAutoSnapshot();
    const lastClient = this.handoffStore.getLastClient();
    const jobs = this.handoffStore.getJobs();
    const activities = this.activityStore.toActivityItems(
      SNAPSHOT_ACTIVITY_PREVIEW,
      this.config.clientAliases,
    );
    const activityTotal = Math.min(this.activityStore.countCalls(), ACTIVITY_HISTORY_LIMIT);
    const openSessions = this.getOpenSessionCount();
    const now = Date.now();
    const runningJobs = jobs.filter((j) => j.running).length;
    const activeSessionCount = this.getRecentActiveSessionCount(now);
    const subagents = activeSessionCount;
    this.lastReportedActiveTotal = activeSessionCount + runningJobs;
    const isBusy = activeSessionCount > 0 || runningJobs > 0 || this.bridge.inFlightToolCount() > 0;
    const todos = active?.todos ?? [];
    const { progress, progressText } = formatProgress(todos, active?.status);
    const sessionSummaries = this.buildSessionSummaries(now);
    const writeLeases = this.writeLease.getLeases(now);
    const primaryLease = writeLeases[0];
    const writeLease: WriteLeaseInfo | null = primaryLease
      ? {
          holderClientId: primaryLease.holderClientId,
          holderAlias: primaryLease.holderAlias,
          acquiredAt: primaryLease.acquiredAt,
          expiresAt: primaryLease.expiresAt,
        }
      : null;
    const accountSummaries = this.buildAccountSummariesLive(now, sessionSummaries, writeLeases);
    this.lastAccountStatusSignature = accountStatusSignature(accountSummaries);
    const threads = this.activityStore.listThreads(new Set(this.inFlightThreads.keys()));

    return {
      id: this.config.id,
      name: this.config.name,
      path: this.config.path,
      host: this.config.host,
      aliasHosts: [...(this.config.aliasHosts ?? [])],
      status: isBusy ? "running" : "idle",
      sessions: openSessions,
      subagents,
      activeSessions: activeSessionCount,
      runningJobs,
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
      activityTotal,
      progress,
      progressText,
      readOnly: this.readOnly,
      pathJail: this.pathJailPolicy.enabled,
      codeMode: Boolean(this.codeMode),
      writeLease,
      writeLeases,
      archivedCount: this.handoffStore.countArchivedTasks(),
      sessionSummaries,
      accountSummaries,
      threads,
    };
  }

  archiveTask(): WorkspaceSnapshot {
    this.handoffStore.archiveActiveTask();
    return this.emitWorkspaceSnapshotNow();
  }

  async terminateJob(jobId: string): Promise<WorkspaceSnapshot> {
    await this.bridge.taskRegistry.terminateById(jobId);
    return this.emitWorkspaceSnapshotNow();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    this.clearSnapshotTimer();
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

  private clearSnapshotTimer(): void {
    if (this.snapshotTimer) {
      clearTimeout(this.snapshotTimer);
      this.snapshotTimer = undefined;
    }
  }

  /** Take a fresh snapshot, cancel any pending coalesced broadcast, and emit it immediately. */
  private emitWorkspaceSnapshotNow(): WorkspaceSnapshot {
    this.clearSnapshotTimer();
    const snap = this.getSnapshot();
    try {
      this.emitEvent("workspace", snap);
    } catch {
      // Never let listener failures interrupt MCP request handling.
    }
    return snap;
  }

  /**
   * Coalesce bursty snapshot broadcasts (a single tool call can request several)
   * into one event per SNAPSHOT_COALESCE_MS window. The snapshot is taken when the
   * timer fires so the latest state is always sent.
   */
  private emitWorkspaceSnapshot(): void {
    if (this.closed || !this.onEvent || this.snapshotTimer) return;
    this.snapshotTimer = setTimeout(() => {
      this.snapshotTimer = undefined;
      if (this.closed) return;
      try {
        this.emitEvent("workspace", this.getSnapshot());
      } catch {
        // Never let listener/snapshot failures interrupt MCP request handling.
      }
    }, SNAPSHOT_COALESCE_MS);
    this.snapshotTimer.unref?.();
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
    let activityTotal = 0;
    let archivedCount = 0;
    let sessionSummaries: SessionSummary[] = [];
    let registeredClients: RegisteredClientInfo[] = [];
    let clientActivityStats: ClientActivityStat[] = [];
    let threads: ThreadSummary[] = [];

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
              status: status === "RUNNING" ? "CANCELED" : status,
              startedAt,
              elapsed: formatElapsedSafe(startedAt, endedAt),
              exitCode: typeof row.exit_code === "number" ? row.exit_code : null,
              logPath: String(row.log_path ?? ""),
              ...(outputTail ? { outputTail } : {}),
            };
          });
        }

        registeredClients = readRegisteredClientsReadOnly(sqlite);

        if (tableExists(sqlite, "mcp_activity_calls")) {
          const withClientId = hasColumn(sqlite, "mcp_activity_calls", "client_id");
          const selectCols = activitySelectColumns(sqlite, withClientId);
          const countRow = sqlite
            .prepare("SELECT count(*) AS n FROM mcp_activity_calls")
            .get() as { n?: number } | undefined;
          activityTotal = Math.min(Number(countRow?.n ?? 0), ACTIVITY_HISTORY_LIMIT);
          const rows = sqlite
            .prepare(
              `SELECT ${selectCols}
               FROM mcp_activity_calls
               ORDER BY id DESC
               LIMIT ?`,
            )
            .all(SNAPSHOT_ACTIVITY_PREVIEW) as Array<Record<string, unknown>>;
          activities = rows.map((r) => activityItemFromRow(r, cfg.clientAliases));

          const summaryRows = sqlite
            .prepare(
              `SELECT
                 c1.mcp_session_id AS mcp_session_id,
                 ${withClientId ? "COALESCE(MAX(NULLIF(c1.client_id, '')), '')" : "''"} AS client_id,
                 COUNT(*) AS calls,
                 SUM(CASE WHEN c1.is_error != 0 THEN 1 ELSE 0 END) AS errors,
                 MAX(c1.created_at) AS last_at,
                 COALESCE(
                   (SELECT c2.tool FROM mcp_activity_calls c2
                    WHERE c2.mcp_session_id = c1.mcp_session_id
                    ORDER BY c2.id DESC LIMIT 1),
                   ''
                 ) AS last_tool,
                 COALESCE(
                   (SELECT c2.args_json FROM mcp_activity_calls c2
                    WHERE c2.mcp_session_id = c1.mcp_session_id
                    ORDER BY c2.id DESC LIMIT 1),
                   '{}'
                 ) AS last_args
               FROM mcp_activity_calls c1
               GROUP BY c1.mcp_session_id
               ORDER BY last_at DESC
               LIMIT 30`,
            )
            .all() as Array<Record<string, unknown>>;
          sessionSummaries = summaryRows.map((r) => {
            const sessionId = String(r.mcp_session_id ?? "");
            const clientId = String(r.client_id ?? "");
            const clientAlias = (clientId && cfg.clientAliases?.[clientId]) ? cfg.clientAliases[clientId]! : clientId;
            const lastTool = String(r.last_tool ?? "");
            const lastText = lastTool ? summarizeActionDetail(lastTool, String(r.last_args ?? "{}")) : "";
            const label = buildSessionLabel(sessionId, cfg.sessionAliases?.[sessionId]);
            return {
              sessionId,
              clientId,
              clientAlias,
              calls: Number(r.calls ?? 0),
              errors: Number(r.errors ?? 0),
              lastAt: String(r.last_at ?? ""),
              active: false,
              label: label.label,
              labelSource: label.labelSource,
              status: "idle" as const,
              inFlight: 0,
              currentTools: [],
              lastTool,
              lastText,
            };
          });

          if (withClientId) {
            const statRows = sqlite
              .prepare(
                `SELECT
                   g.client_id,
                   g.calls,
                   g.errors,
                   g.last_at,
                   COALESCE(
                     (SELECT c2.tool FROM mcp_activity_calls c2
                      WHERE c2.client_id = g.client_id
                      ORDER BY c2.id DESC LIMIT 1),
                     ''
                   ) AS last_tool,
                   COALESCE(
                     (SELECT c2.args_json FROM mcp_activity_calls c2
                      WHERE c2.client_id = g.client_id
                      ORDER BY c2.id DESC LIMIT 1),
                     '{}'
                   ) AS last_args
                 FROM (
                   SELECT client_id, COUNT(*) AS calls,
                          SUM(CASE WHEN is_error != 0 THEN 1 ELSE 0 END) AS errors,
                          MAX(created_at) AS last_at
                   FROM mcp_activity_calls
                   WHERE client_id IS NOT NULL AND client_id != ''
                   GROUP BY client_id
                 ) g
                 ORDER BY g.last_at DESC`,
              )
              .all() as Array<Record<string, unknown>>;
            clientActivityStats = statRows.map((r) => {
              const lastTool = String(r.last_tool ?? "");
              return {
                clientId: String(r.client_id ?? ""),
                calls: Number(r.calls ?? 0),
                errors: Number(r.errors ?? 0),
                lastAt: String(r.last_at ?? ""),
                lastTool,
                lastText: lastTool ? summarizeActionDetail(lastTool, String(r.last_args ?? "{}")) : "",
              };
            });
          }
        }
        if (tableExists(sqlite, "lite_threads")) {
          const withWebChatId = hasColumn(sqlite, "lite_threads", "web_chat_id");
          const withKind = hasColumn(sqlite, "lite_threads", "kind");
          const withParent = hasColumn(sqlite, "lite_threads", "parent_thread_id");
          const withRole = hasColumn(sqlite, "lite_threads", "agent_role");
          const threadRows = sqlite
            .prepare(
              `SELECT id, client_id, title,
                      ${withWebChatId ? "web_chat_id," : ""}
                      ${withKind ? "kind," : ""}
                      ${withParent ? "parent_thread_id," : ""}
                      ${withRole ? "agent_role," : ""}
                      status, created_at, updated_at
               FROM lite_threads
               ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, updated_at DESC
               LIMIT 120`,
            )
            .all() as Array<Record<string, unknown>>;
          threads = threadRows.map((row) => ({
            id: String(row.id ?? ""),
            clientId: String(row.client_id ?? "") === "__unassigned__" ? "" : String(row.client_id ?? ""),
            title: String(row.title ?? ""),
            ...(row.web_chat_id ? { webChatId: String(row.web_chat_id) } : {}),
            ...(row.kind === "subagent" ? { kind: "subagent" as const } : {}),
            ...(row.parent_thread_id ? { parentThreadId: String(row.parent_thread_id) } : {}),
            ...(row.agent_role ? { agentRole: String(row.agent_role) } : {}),
            status: row.status === "archived" ? "archived" : "active",
            createdAt: String(row.created_at ?? ""),
            updatedAt: String(row.updated_at ?? ""),
            running: false,
          }));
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
    const accountSummaries = buildAccountSummaryList({
      registered: registeredClients,
      activityStats: clientActivityStats,
      sessions: sessionSummaries,
      leases: [],
      openSessionIds: [],
      clientAliases: cfg.clientAliases ?? {},
      now: Date.now(),
      stopped: true,
    });

    return {
      id: cfg.id,
      name: cfg.name,
      path: cfg.path,
      host: cfg.host,
      aliasHosts: [...(cfg.aliasHosts ?? [])],
      status: "stopped",
      sessions: 0,
      subagents: 0,
      activeSessions: 0,
      runningJobs: 0,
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
      activityTotal,
      progress,
      progressText,
      readOnly,
      pathJail,
      codeMode,
      writeLease: null,
      writeLeases: [],
      archivedCount,
      sessionSummaries,
      accountSummaries,
      threads,
    };
  }

  /** Read recent activity history for a workspace that is not currently running. */
  static readStoppedActivities(
    cfg: WorkspaceConfig,
    stateDir: string,
    limit = 300,
  ): ActivityItem[] {
    const dbFile = databasePath(stateDir);
    if (!existsSync(dbFile)) return [];
    const safeLimit = Math.max(1, Math.min(limit, DEFAULT_MAX_ACTIVITY_CALLS));
    let sqlite: DatabaseSync | undefined;
    try {
      sqlite = new DatabaseSync(dbFile, { readOnly: true });
      if (!tableExists(sqlite, "mcp_activity_calls")) return [];
      const withClientId = hasColumn(sqlite, "mcp_activity_calls", "client_id");
      const selectCols = activitySelectColumns(sqlite, withClientId);
      const rows = sqlite
        .prepare(
          `SELECT ${selectCols}
           FROM mcp_activity_calls
           ORDER BY id DESC
           LIMIT ?`,
        )
        .all(safeLimit) as Array<Record<string, unknown>>;
      return rows.map((r) => activityItemFromRow(r, cfg.clientAliases));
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

  /** Read mirrored browser turns for a stopped workspace. */
  static readStoppedMirrorTurns(stateDir: string, limit = 200): MirrorTurn[] {
    const dbFile = databasePath(stateDir);
    if (!existsSync(dbFile)) return [];
    const safeLimit = Math.max(1, Math.min(limit, 400));
    let sqlite: DatabaseSync | undefined;
    try {
      sqlite = new DatabaseSync(dbFile, { readOnly: true });
      if (!tableExists(sqlite, "lite_mirror_turns")) return [];
      const rows = sqlite
        .prepare(
          `SELECT id, thread_id, web_chat_id, turn_index, user_text, thoughts_text, assistant_text, streaming, started_at, updated_at
           FROM lite_mirror_turns
           ORDER BY updated_at DESC, turn_index DESC
           LIMIT ?`,
        )
        .all(safeLimit) as Array<Record<string, unknown>>;
      return rows.map((row) => ({
        id: Number(row.id ?? 0),
        threadId: String(row.thread_id ?? ""),
        webChatId: String(row.web_chat_id ?? ""),
        turnIndex: Number(row.turn_index ?? 0),
        userText: String(row.user_text ?? ""),
        thoughtsText: String(row.thoughts_text ?? ""),
        assistantText: String(row.assistant_text ?? ""),
        streaming: false,
        startedAt: String(row.started_at ?? ""),
        updatedAt: String(row.updated_at ?? ""),
      }));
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
}

export { resourceUrlFromServerUrl };
