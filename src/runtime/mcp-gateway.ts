import http from "node:http";
import type { AddressInfo } from "node:net";
import express, { type NextFunction, type Request, type Response } from "express";
import { redactObject } from "../engine/sanitize.js";
import { shutdownHttpServer } from "../engine/server-shutdown.js";
import type {
  ActivityItem,
  ArchivedTaskItem,
  ConsoleSseEvent,
  MirrorSyncResult,
  MirrorTurn,
  MirrorTurnInput,
  ThreadSummary,
  WorkspaceConfig,
  WorkspaceSnapshot,
} from "../types.js";
import type { ConfigStore } from "./config-store.js";
import { WorkspaceRuntime, type WorkspaceDiagnostics } from "./workspace-runtime.js";
import type { ReleaseLeaseFilter } from "../state/write-lease.js";

export type McpGatewayOptions =
  | {
      configStore: ConfigStore;
      onEvent?: (event: ConsoleSseEvent) => void;
    }
  | {
      getWorkspaceDataDir: (id: string) => string;
      getOwnerToken: (id: string) => string;
      getMcpPort: () => number;
      listWorkspaces?: () => WorkspaceConfig[];
      setClientAlias?: (id: string, clientId: string, alias: string) => void;
      onEvent?: (event: ConsoleSseEvent) => void;
    };

export interface GatewayDiagnostics {
  mcpPort: number;
  runningWorkspaces: number;
  totalWorkspaces: number;
  registeredHosts: string[];
  workspaces: WorkspaceDiagnostics[];
}

interface NormalizedGatewayOptions {
  getWorkspaceDataDir: (id: string) => string;
  getOwnerToken: (id: string) => string;
  getMcpPort: () => number;
  listWorkspaces?: () => WorkspaceConfig[];
  setClientAlias?: (id: string, clientId: string, alias: string) => void;
  onEvent?: (event: ConsoleSseEvent) => void;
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

function allHostsForConfig(cfg: WorkspaceConfig): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [cfg.host, ...(cfg.aliasHosts ?? [])]) {
    const host = raw.trim().toLowerCase();
    if (!host || seen.has(host)) continue;
    seen.add(host);
    out.push(host);
  }
  return out;
}

function arraysEqual(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

export class McpGateway {
  public readonly app = express();
  private readonly server: http.Server;
  private readonly options: NormalizedGatewayOptions;
  private readonly runtimes = new Map<string, WorkspaceRuntime>();
  private readonly hostToRuntime = new Map<string, WorkspaceRuntime>();
  private readonly runtimeHosts = new Map<string, string[]>();
  private readonly knownConfigs = new Map<string, WorkspaceConfig>();
  private boundPort = 0;

  constructor(options: McpGatewayOptions) {
    if ("configStore" in options) {
      const store = options.configStore;
      this.options = {
        getWorkspaceDataDir: (id) => store.getWorkspaceDataDir(id),
        getOwnerToken: (id) => store.getOwnerToken(id),
        getMcpPort: () => store.getPorts().mcpPort,
        listWorkspaces: () => store.listWorkspaces(),
        setClientAlias: (id, clientId, alias) => {
          store.setClientAlias(id, clientId, alias);
        },
        onEvent: options.onEvent,
      };
    } else {
      this.options = options;
    }
    this.app.disable("x-powered-by");
    this.app.set("trust proxy", "loopback");
    this.mountRoutes();
    this.server = http.createServer(this.app);
  }

  private mountRoutes(): void {
    // Never expose upstream /web/ UI on the gateway.
    this.app.use("/web", (_req: Request, res: Response) => {
      res.status(404).json({ error: "Not found" });
    });

    // Priority 1: Path prefix /w/:id
    this.app.use("/w/:id", (req: Request, res: Response, next: NextFunction) => {
      const rawId = req.params.id;
      const id = typeof rawId === "string" ? rawId.trim() : "";
      this.dispatchById(id, req, res, next);
    });

    // Priority 2: Header x-lite-workspace-id
    // Priority 3: Host header matching workspace primary host or aliasHosts
    this.app.use((req: Request, res: Response, next: NextFunction) => {
      const headerIdRaw = req.headers["x-lite-workspace-id"];
      const headerId = typeof headerIdRaw === "string" ? headerIdRaw.trim() : "";
      if (headerId) {
        this.dispatchById(headerId, req, res, next);
        return;
      }

      const host = normalizeHostHeader(req.headers.host);
      if (!host) {
        res.status(404).json({ error: "Unknown workspace host" });
        return;
      }

      const runtime = this.hostToRuntime.get(host);
      if (runtime) {
        runtime.router(req, res, next);
        return;
      }

      const known = this.findConfigByHost(host);
      if (known) {
        res.status(503).json({ error: "Workspace is stopped" });
        return;
      }

      res.status(404).json({ error: "Unknown workspace host" });
    });
  }

  private dispatchById(id: string, req: Request, res: Response, next: NextFunction): void {
    if (!id) {
      res.status(404).json({ error: "Unknown workspace host" });
      return;
    }
    const runtime = this.runtimes.get(id);
    if (runtime) {
      runtime.router(req, res, next);
      return;
    }
    const known = this.findConfigById(id);
    if (known) {
      res.status(503).json({ error: "Workspace is stopped" });
      return;
    }
    res.status(404).json({ error: "Unknown workspace host" });
  }

  private allKnownConfigs(): WorkspaceConfig[] {
    if (this.options.listWorkspaces) {
      const list = this.options.listWorkspaces();
      this.knownConfigs.clear();
      for (const cfg of list) {
        this.knownConfigs.set(cfg.id, cfg);
      }
      return list;
    }
    return [...this.knownConfigs.values()];
  }

  private findConfigByHost(host: string): WorkspaceConfig | undefined {
    for (const cfg of this.allKnownConfigs()) {
      const hosts = allHostsForConfig(cfg);
      if (hosts.includes(host)) {
        return cfg;
      }
    }
    return undefined;
  }

  private findConfigById(id: string): WorkspaceConfig | undefined {
    return this.allKnownConfigs().find((cfg) => cfg.id === id);
  }

  private registerRuntimeHosts(id: string, cfg: WorkspaceConfig, runtime: WorkspaceRuntime): void {
    const hosts = allHostsForConfig(cfg);
    this.runtimeHosts.set(id, hosts);
    for (const host of hosts) {
      this.hostToRuntime.set(host, runtime);
    }
  }

  private unregisterRuntimeHosts(id: string, runtime: WorkspaceRuntime): void {
    const hosts = this.runtimeHosts.get(id) ?? [];
    for (const host of hosts) {
      if (this.hostToRuntime.get(host) === runtime) {
        this.hostToRuntime.delete(host);
      }
    }
    this.runtimeHosts.delete(id);
  }

  isRunning(id: string): boolean {
    return this.runtimes.has(id);
  }

  async startWorkspace(cfg: WorkspaceConfig): Promise<WorkspaceSnapshot> {
    this.knownConfigs.set(cfg.id, cfg);
    const existing = this.runtimes.get(cfg.id);
    if (existing) {
      return existing.getSnapshot();
    }

    const stateDir = this.options.getWorkspaceDataDir(cfg.id);
    const ownerToken = this.options.getOwnerToken(cfg.id);
    const mcpPort = this.getPort() || this.options.getMcpPort();

    const runtime = new WorkspaceRuntime({
      config: cfg,
      stateDir,
      ownerToken,
      mcpPort,
      onEvent: this.options.onEvent,
      persistClientAlias: (clientId, alias) => {
        this.options.setClientAlias?.(cfg.id, clientId, alias);
      },
    });

    await runtime.start();
    this.runtimes.set(cfg.id, runtime);
    this.registerRuntimeHosts(cfg.id, cfg, runtime);

    const snap = runtime.getSnapshot();
    this.options.onEvent?.({
      type: "workspace",
      workspaceId: cfg.id,
      payload: snap,
      ts: new Date().toISOString(),
    });
    return snap;
  }

  async stopWorkspace(id: string): Promise<WorkspaceSnapshot | undefined> {
    const runtime = this.runtimes.get(id);
    if (!runtime) {
      const cfg = this.findConfigById(id);
      return cfg ? this.getWorkspaceSnapshot(cfg) : undefined;
    }
    this.runtimes.delete(id);
    this.unregisterRuntimeHosts(id, runtime);
    const cfg = runtime.config;
    await runtime.close();

    const snap = this.getWorkspaceSnapshot(cfg);
    this.options.onEvent?.({
      type: "workspace",
      workspaceId: id,
      payload: snap,
      ts: new Date().toISOString(),
    });
    return snap;
  }

  async restartIfRunning(cfg: WorkspaceConfig): Promise<WorkspaceSnapshot | undefined> {
    this.knownConfigs.set(cfg.id, cfg);
    const existing = this.runtimes.get(cfg.id);
    if (!existing) return undefined;

    const prev = existing.config;
    const onlyAliasesChanged =
      prev.name === cfg.name
      && prev.path === cfg.path
      && prev.host === cfg.host
      && arraysEqual(prev.aliasHosts, cfg.aliasHosts)
      && arraysEqual(prev.skillPaths, cfg.skillPaths)
      && arraysEqual(prev.disabledSkills, cfg.disabledSkills)
      && (prev.codeMode !== false) === (cfg.codeMode !== false)
      && Boolean(prev.readOnly) === Boolean(cfg.readOnly)
      && (prev.pathJail !== false) === (cfg.pathJail !== false)
      && prev.writeLeaseTtlMs === cfg.writeLeaseTtlMs;

    if (onlyAliasesChanged) {
      existing.updateClientAliases(cfg.clientAliases ?? {});
      existing.updateSessionAliases(cfg.sessionAliases ?? {});
      return existing.getSnapshot();
    }

    await this.stopWorkspace(cfg.id);
    return this.startWorkspace(cfg);
  }

  getWorkspaceSnapshot(cfg: WorkspaceConfig): WorkspaceSnapshot {
    this.knownConfigs.set(cfg.id, cfg);
    const runtime = this.runtimes.get(cfg.id);
    if (runtime) {
      return runtime.getSnapshot();
    }
    const stateDir = this.options.getWorkspaceDataDir(cfg.id);
    return WorkspaceRuntime.readStoppedSnapshot(cfg, stateDir);
  }

  getAllSnapshots(configs?: WorkspaceConfig[]): WorkspaceSnapshot[] {
    const list = configs ?? this.allKnownConfigs();
    return list.map((cfg) => this.getWorkspaceSnapshot(cfg));
  }

  listSnapshots(): WorkspaceSnapshot[] {
    return this.getAllSnapshots();
  }

  archiveTask(id: string): WorkspaceSnapshot | undefined {
    const runtime = this.runtimes.get(id);
    if (!runtime) return undefined;
    return runtime.archiveTask();
  }

  releaseWriteLease(id: string, filter?: ReleaseLeaseFilter): WorkspaceSnapshot | undefined {
    const runtime = this.runtimes.get(id);
    if (!runtime) return undefined;
    return runtime.releaseWriteLease(filter);
  }

  getArchivedTasks(id: string, limit = 50): ArchivedTaskItem[] {
    const runtime = this.runtimes.get(id);
    if (runtime) {
      return runtime.getArchivedTasks(limit);
    }
    const cfg = this.findConfigById(id);
    if (!cfg) return [];
    const stateDir = this.options.getWorkspaceDataDir(id);
    return WorkspaceRuntime.readArchivedTasks(stateDir, limit);
  }

  /** Recent activity history for the activity page; works for both running and stopped workspaces. */
  getActivities(id: string, limit = 300): ActivityItem[] | undefined {
    const runtime = this.runtimes.get(id);
    if (runtime) {
      this.knownConfigs.set(runtime.config.id, runtime.config);
      return runtime.getActivities(limit);
    }
    const cfg = this.findConfigById(id);
    if (!cfg) return undefined;
    const stateDir = this.options.getWorkspaceDataDir(id);
    return WorkspaceRuntime.readStoppedActivities(cfg, stateDir, limit);
  }

  restoreArchivedTask(id: string, taskId: number): WorkspaceSnapshot | null | undefined {
    const runtime = this.runtimes.get(id);
    if (!runtime) return undefined;
    return runtime.restoreArchivedTask(taskId);
  }

  createThread(
    id: string,
    clientId: string,
    title = "",
  ): { thread: ThreadSummary; snapshot: WorkspaceSnapshot } | undefined {
    const runtime = this.runtimes.get(id);
    if (!runtime) return undefined;
    return runtime.createThread(clientId, title);
  }

  renameThread(
    id: string,
    threadId: string,
    title: string,
  ): { thread: ThreadSummary; snapshot: WorkspaceSnapshot } | null | undefined {
    const runtime = this.runtimes.get(id);
    if (!runtime) return undefined;
    return runtime.renameThread(threadId, title);
  }

  syncMirrorChat(
    id: string,
    input: {
      clientId?: string;
      webChatId: string;
      title?: string;
      turns: MirrorTurnInput[];
    },
  ): MirrorSyncResult | undefined {
    const runtime = this.runtimes.get(id);
    if (!runtime) return undefined;
    return runtime.syncMirrorChat(input);
  }

  getMirrorTurns(id: string, limit = 200): MirrorTurn[] | undefined {
    const runtime = this.runtimes.get(id);
    if (runtime) {
      this.knownConfigs.set(runtime.config.id, runtime.config);
      return runtime.getMirrorTurns(limit);
    }
    const cfg = this.findConfigById(id);
    if (!cfg) return undefined;
    const stateDir = this.options.getWorkspaceDataDir(id);
    return WorkspaceRuntime.readStoppedMirrorTurns(stateDir, limit);
  }

  getDiagnostics(): GatewayDiagnostics {
    const configs = this.allKnownConfigs();
    const workspaces: WorkspaceDiagnostics[] = configs.map((cfg) => {
      const runtime = this.runtimes.get(cfg.id);
      if (runtime) {
        return runtime.getDiagnostics();
      }
      const snap = this.getWorkspaceSnapshot(cfg);
      const running = snap.jobs.filter((j) => j.status === "RUNNING" || j.running).length;
      const canceled = snap.jobs.filter((j) => j.status === "CANCELED").length;
      const done = snap.jobs.length - running - canceled;
      return redactObject({
        id: cfg.id,
        name: cfg.name,
        host: cfg.host,
        aliasHosts: [...(cfg.aliasHosts ?? [])],
        status: snap.status,
        readOnly: snap.readOnly,
        pathJail: snap.pathJail,
        codeMode: snap.codeMode,
        toolsCount: 0,
        activeSessions: 0,
        activeSubagents: 0,
        skillsCount: snap.skills.length,
        disabledSkills: [...(cfg.disabledSkills ?? [])],
        writeLease: null,
        jobs: {
          total: snap.jobs.length,
          running,
          done: Math.max(0, done),
          canceled,
        },
        recentErrorsCount: snap.activities.filter((a) => a.isError).length,
      });
    });

    return {
      mcpPort: this.getPort() || this.options.getMcpPort(),
      runningWorkspaces: this.runtimes.size,
      totalWorkspaces: configs.length,
      registeredHosts: [...this.hostToRuntime.keys()],
      workspaces,
    };
  }

  async terminateJob(id: string, jobId: string): Promise<WorkspaceSnapshot | undefined> {
    const runtime = this.runtimes.get(id);
    if (!runtime) return undefined;
    return runtime.terminateJob(jobId);
  }

  async stopAll(): Promise<void> {
    const ids = [...this.runtimes.keys()];
    await Promise.all(ids.map((id) => this.stopWorkspace(id)));
  }

  listen(port: number, host = "127.0.0.1"): Promise<number> {
    return new Promise((resolve, reject) => {
      const onError = (err: Error) => {
        this.server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        this.server.off("error", onError);
        const addr = this.server.address() as AddressInfo | null;
        this.boundPort = addr?.port ?? port;
        resolve(this.boundPort);
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(port, host);
    });
  }

  getPort(): number {
    if (this.boundPort > 0) return this.boundPort;
    const addr = this.server.address();
    if (addr && typeof addr === "object") {
      return addr.port;
    }
    return 0;
  }

  async close(): Promise<void> {
    if (!this.server.listening) {
      await this.stopAll();
      return;
    }
    await shutdownHttpServer(this.server, async () => {
      await this.stopAll();
    });
    this.boundPort = 0;
  }
}
