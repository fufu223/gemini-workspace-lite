import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  DEFAULT_CONSOLE_PORT,
  DEFAULT_MCP_PORT,
  type GlobalConfig,
  type WorkspaceConfig,
} from "../types.js";

const DEFAULT_TUNNEL_CONFIG_PATH = join(homedir(), ".cloudflared", "gemini-workspace.yml");
const DEFAULT_CLOUDFLARED_BIN = "C:\\Program Files (x86)\\cloudflared\\cloudflared.exe";

const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;
const HOSTNAME_RE =
  /^(?=.{1,253}$)(?:localhost|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)$/;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const MIN_WRITE_LEASE_TTL_MS = 10_000;
const MAX_WRITE_LEASE_TTL_MS = 3_600_000;

export interface AddWorkspaceInput {
  id?: string;
  name: string;
  path: string;
  host: string;
  aliasHosts?: string[];
  skillPaths?: string[];
  disabledSkills?: string[];
  codeMode?: boolean;
  readOnly?: boolean;
  pathJail?: boolean;
  writeLeaseTtlMs?: number;
  autoStart?: boolean;
}

export interface UpdateWorkspacePatch {
  name?: string;
  path?: string;
  host?: string;
  aliasHosts?: string[];
  skillPaths?: string[];
  disabledSkills?: string[];
  codeMode?: boolean;
  readOnly?: boolean;
  pathJail?: boolean;
  writeLeaseTtlMs?: number;
  autoStart?: boolean;
  clientAliases?: Record<string, string>;
}

function atomicWriteFile(filePath: string, content: string, mode?: number): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.${Date.now()}-${randomUUID().slice(0, 8)}.tmp`);
  try {
    writeFileSync(tmpPath, content, { encoding: "utf8", ...(mode !== undefined ? { mode } : {}) });
    renameSync(tmpPath, filePath);
    if (mode !== undefined) {
      try {
        chmodSync(filePath, mode);
      } catch {
        // Best-effort on Windows filesystems.
      }
    }
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup failures.
    }
    throw err;
  }
}

function hardenWindowsAcl(dirPath: string): void {
  if (process.platform !== "win32") return;
  const username = process.env.USERNAME?.trim();
  if (!username) return;
  const domain = process.env.USERDOMAIN?.trim();
  const principal = domain ? `${domain}\\${username}` : username;
  try {
    const child = spawn(
      "icacls",
      [dirPath, "/inheritance:r", "/grant:r", `${principal}:(OI)(CI)F`],
      {
        windowsHide: true,
        stdio: "ignore",
      },
    );
    child.on("error", () => {
      // Best-effort only — never block or throw.
    });
    child.unref?.();
  } catch {
    // Best-effort only — never block or throw.
  }
}

function normalizePathForCompare(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/[\\/]+/g, "/");
  if (/^[A-Za-z]:\/$/.test(trimmed)) return trimmed.toLowerCase();
  if (trimmed === "/") return "/";
  return trimmed.replace(/\/+$/, "").toLowerCase();
}

function isAbsoluteWorkspacePath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  return WINDOWS_ABS_RE.test(trimmed) || trimmed.startsWith("/");
}

function normalizeHost(rawHost: string): string {
  return rawHost.trim().toLowerCase().replace(/\.$/, "");
}

function validateHost(rawHost: string): string {
  const host = normalizeHost(rawHost);
  if (!host) {
    throw new Error("域名（host）不能为空。");
  }
  if (host.includes("://") || host.includes("/") || host.includes(":")) {
    throw new Error(`域名格式无效：“${rawHost}”（请仅填写主机名，例如 ws5.example.com，不要包含协议或端口）。`);
  }
  if (!HOSTNAME_RE.test(host)) {
    throw new Error(`域名格式无效：“${rawHost}”。`);
  }
  return host;
}

function validateAliasHosts(aliasHosts: string[] | undefined, primaryHost: string): string[] {
  if (!aliasHosts) return [];
  const normalizedPrimary = normalizeHost(primaryHost);
  const seen = new Set<string>([normalizedPrimary]);
  const out: string[] = [];
  for (const raw of aliasHosts) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const host = validateHost(trimmed);
    if (seen.has(host)) continue;
    seen.add(host);
    out.push(host);
  }
  return out;
}

function validateWorkspacePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error("工作区路径不能为空。");
  }
  if (!isAbsoluteWorkspacePath(trimmed)) {
    throw new Error(`工作区路径必须是绝对路径（例如 D:\\projects\\demo）：${rawPath}`);
  }
  return trimmed;
}

function validateSkillPaths(skillPaths: string[] | undefined): string[] {
  if (!skillPaths) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of skillPaths) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = normalizePathForCompare(trimmed);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function validateDisabledSkills(disabledSkills: string[] | undefined): string[] {
  if (!disabledSkills) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of disabledSkills) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function validateWriteLeaseTtlMs(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number"
    || !Number.isInteger(value)
    || value < MIN_WRITE_LEASE_TTL_MS
    || value > MAX_WRITE_LEASE_TTL_MS
  ) {
    throw new Error(
      `写入租约 TTL 必须是 ${MIN_WRITE_LEASE_TTL_MS}~${MAX_WRITE_LEASE_TTL_MS} 毫秒之间的整数：${String(value)}`,
    );
  }
  return value;
}

function slugifyId(name: string, existingIds: Set<string>): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const candidate = base && SAFE_ID_RE.test(base) ? base : `ws-${randomBytes(3).toString("hex")}`;
  if (!existingIds.has(candidate)) return candidate;
  for (let i = 2; i < 10_000; i += 1) {
    const numbered = `${candidate.slice(0, 56)}-${i}`;
    if (!existingIds.has(numbered)) return numbered;
  }
  return `ws-${randomBytes(4).toString("hex")}`;
}

function createDefaultConfig(): GlobalConfig {
  return {
    configVersion: 1,
    mcpPort: DEFAULT_MCP_PORT,
    consolePort: DEFAULT_CONSOLE_PORT,
    tunnelConfigPath: DEFAULT_TUNNEL_CONFIG_PATH,
    cloudflaredBin: DEFAULT_CLOUDFLARED_BIN,
    workspaces: [],
  };
}

function cloneWorkspace(ws: WorkspaceConfig): WorkspaceConfig {
  return {
    ...ws,
    aliasHosts: [...(ws.aliasHosts ?? [])],
    skillPaths: [...ws.skillPaths],
    disabledSkills: [...(ws.disabledSkills ?? [])],
    readOnly: Boolean(ws.readOnly),
    pathJail: ws.pathJail !== false,
    ...(ws.writeLeaseTtlMs !== undefined ? { writeLeaseTtlMs: ws.writeLeaseTtlMs } : {}),
    clientAliases: ws.clientAliases ? { ...ws.clientAliases } : {},
    sessionAliases: ws.sessionAliases ? { ...ws.sessionAliases } : {},
  };
}

const MAX_SESSION_ALIASES = 200;
const MAX_SESSION_ALIAS_LENGTH = 24;

function sanitizeSessionAliases(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== "string") continue;
    const key = k.trim();
    const val = v.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, MAX_SESSION_ALIAS_LENGTH);
    if (key && val) out[key] = val;
  }
  return out;
}

function normalizeLoadedConfig(raw: unknown): GlobalConfig {
  const defaults = createDefaultConfig();
  if (!raw || typeof raw !== "object") return defaults;
  const obj = raw as Partial<GlobalConfig>;
  const workspaces: WorkspaceConfig[] = Array.isArray(obj.workspaces)
    ? obj.workspaces
        .filter((w): w is WorkspaceConfig => Boolean(w && typeof w === "object" && typeof w.id === "string"))
        .map((w) => {
          const host = typeof w.host === "string" ? normalizeHost(w.host) : "";
          const rawAliases = Array.isArray(w.aliasHosts) ? w.aliasHosts : [];
          const seenAliases = new Set<string>(host ? [host] : []);
          const aliasHosts: string[] = [];
          for (const a of rawAliases) {
            if (typeof a !== "string") continue;
            const norm = normalizeHost(a);
            if (!norm || seenAliases.has(norm)) continue;
            seenAliases.add(norm);
            aliasHosts.push(norm);
          }

          const rawDisabled = Array.isArray(w.disabledSkills) ? w.disabledSkills : [];
          const seenDisabled = new Set<string>();
          const disabledSkills: string[] = [];
          for (const s of rawDisabled) {
            if (typeof s !== "string") continue;
            const trimmed = s.trim();
            if (!trimmed || seenDisabled.has(trimmed)) continue;
            seenDisabled.add(trimmed);
            disabledSkills.push(trimmed);
          }

          const ttl =
            typeof w.writeLeaseTtlMs === "number"
            && Number.isInteger(w.writeLeaseTtlMs)
            && w.writeLeaseTtlMs >= MIN_WRITE_LEASE_TTL_MS
            && w.writeLeaseTtlMs <= MAX_WRITE_LEASE_TTL_MS
              ? w.writeLeaseTtlMs
              : undefined;

          return {
            id: w.id.trim(),
            name: typeof w.name === "string" && w.name.trim() ? w.name.trim() : w.id.trim(),
            path: typeof w.path === "string" ? w.path.trim() : "",
            host,
            aliasHosts,
            skillPaths: Array.isArray(w.skillPaths)
              ? w.skillPaths
                  .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
                  .map((p) => p.trim())
              : [],
            disabledSkills,
            codeMode: w.codeMode !== false,
            readOnly: Boolean(w.readOnly),
            pathJail: w.pathJail !== false,
            ...(ttl !== undefined ? { writeLeaseTtlMs: ttl } : {}),
            autoStart: Boolean(w.autoStart),
            clientAliases: w.clientAliases && typeof w.clientAliases === "object"
              ? { ...w.clientAliases }
              : {},
            sessionAliases: sanitizeSessionAliases(w.sessionAliases),
            createdAt: typeof w.createdAt === "string" && w.createdAt ? w.createdAt : new Date().toISOString(),
          };
        })
    : [];

  return {
    configVersion: 1,
    mcpPort: Number.isInteger(obj.mcpPort) && (obj.mcpPort as number) > 0 && (obj.mcpPort as number) <= 65_535
      ? (obj.mcpPort as number)
      : DEFAULT_MCP_PORT,
    consolePort: Number.isInteger(obj.consolePort) && (obj.consolePort as number) > 0 && (obj.consolePort as number) <= 65_535
      ? (obj.consolePort as number)
      : DEFAULT_CONSOLE_PORT,
    tunnelConfigPath: typeof obj.tunnelConfigPath === "string" && obj.tunnelConfigPath.trim()
      ? obj.tunnelConfigPath.trim()
      : DEFAULT_TUNNEL_CONFIG_PATH,
    cloudflaredBin: typeof obj.cloudflaredBin === "string" && obj.cloudflaredBin.trim()
      ? obj.cloudflaredBin.trim()
      : DEFAULT_CLOUDFLARED_BIN,
    workspaces,
  };
}

export class ConfigStore {
  public readonly dataDir: string;
  public readonly configPath: string;
  private config: GlobalConfig;
  private overrideMcpPort?: number;
  private overrideConsolePort?: number;

  constructor(dataDir: string = resolve(process.cwd(), "data")) {
    this.dataDir = resolve(dataDir);
    this.configPath = join(this.dataDir, "workspaces.json");
    this.config = this.loadOrInitialize();
  }

  private loadOrInitialize(): GlobalConfig {
    mkdirSync(this.dataDir, { recursive: true });
    if (!existsSync(this.configPath)) {
      const initial = createDefaultConfig();
      this.save(initial);
      return initial;
    }
    const rawText = readFileSync(this.configPath, "utf8");
    const parsed = JSON.parse(rawText) as unknown;
    return normalizeLoadedConfig(parsed);
  }

  private save(next: GlobalConfig = this.config): void {
    atomicWriteFile(this.configPath, `${JSON.stringify(next, null, 2)}\n`, 0o600);
  }

  setPorts(mcpPort?: number, consolePort?: number): void {
    if (mcpPort !== undefined) {
      if (!Number.isInteger(mcpPort) || mcpPort < 0 || mcpPort > 65_535) {
        throw new Error(`无效的 MCP 端口：${mcpPort}`);
      }
      this.overrideMcpPort = mcpPort;
    }
    if (consolePort !== undefined) {
      if (!Number.isInteger(consolePort) || consolePort < 0 || consolePort > 65_535) {
        throw new Error(`无效的控制台端口：${consolePort}`);
      }
      this.overrideConsolePort = consolePort;
    }
  }

  getPorts(): { mcpPort: number; consolePort: number } {
    return {
      mcpPort: this.overrideMcpPort ?? this.config.mcpPort,
      consolePort: this.overrideConsolePort ?? this.config.consolePort,
    };
  }

  getConfig(): GlobalConfig {
    const ports = this.getPorts();
    return {
      ...this.config,
      mcpPort: ports.mcpPort,
      consolePort: ports.consolePort,
      workspaces: this.config.workspaces.map(cloneWorkspace),
    };
  }

  listWorkspaces(): WorkspaceConfig[] {
    return this.config.workspaces.map(cloneWorkspace);
  }

  getWorkspace(id: string): WorkspaceConfig | undefined {
    const found = this.config.workspaces.find((w) => w.id === id);
    return found ? cloneWorkspace(found) : undefined;
  }

  getDataDir(): string {
    return this.dataDir;
  }

  getWorkspaceDataDir(id: string): string {
    if (!SAFE_ID_RE.test(id)) {
      throw new Error(`非法的工作区 ID：“${id}”。`);
    }
    return join(this.dataDir, "workspaces", id);
  }

  /**
   * Ensures `<wsDataDir>` exists and applies best-effort Windows ACL hardening
   * when newly created. Never throws or blocks on icacls failures.
   */
  ensureWorkspaceDataDir(id: string): string {
    const wsDataDir = this.getWorkspaceDataDir(id);
    const existed = existsSync(wsDataDir);
    mkdirSync(wsDataDir, { recursive: true, mode: 0o700 });
    if (!existed) {
      hardenWindowsAcl(wsDataDir);
    }
    return wsDataDir;
  }

  /**
   * Reads `<wsDataDir>/auth.json` and returns the owner token.
   * If missing or invalid (<16 chars), generates a new random token and persists atomically.
   * Never logs the token value.
   */
  getOwnerToken(id: string): string {
    const wsDataDir = this.ensureWorkspaceDataDir(id);
    const authPath = join(wsDataDir, "auth.json");

    if (existsSync(authPath)) {
      try {
        const parsed = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, unknown>;
        const candidate =
          typeof parsed.ownerToken === "string"
            ? parsed.ownerToken
            : typeof parsed.owner_token === "string"
              ? parsed.owner_token
              : typeof parsed.token === "string"
                ? parsed.token
                : "";
        if (candidate.trim().length >= 16) {
          return candidate.trim();
        }
      } catch {
        // Fall through to regenerate a valid auth.json file.
      }
    }

    const token = randomBytes(32).toString("base64url");
    atomicWriteFile(
      authPath,
      `${JSON.stringify({ ownerToken: token, updatedAt: new Date().toISOString() }, null, 2)}\n`,
      0o600,
    );
    return token;
  }

  /**
   * Reads `<dataDir>/mirror-token.json` and returns the dedicated local browser mirror token.
   * Auto-generates and persists atomically (mode 0600) if missing or invalid.
   * Never logged or exposed in `/api/state` or `/api/diagnostics`.
   */
  getMirrorToken(): string {
    const tokenPath = join(this.dataDir, "mirror-token.json");
    if (existsSync(tokenPath)) {
      try {
        const parsed = JSON.parse(readFileSync(tokenPath, "utf8")) as Record<string, unknown>;
        const candidate = typeof parsed.mirrorToken === "string" ? parsed.mirrorToken.trim() : "";
        if (candidate.length >= 24) {
          return candidate;
        }
      } catch {
        // Fall through to regenerate.
      }
    }
    return this.rotateMirrorToken();
  }

  rotateMirrorToken(): string {
    mkdirSync(this.dataDir, { recursive: true });
    const tokenPath = join(this.dataDir, "mirror-token.json");
    const token = randomBytes(32).toString("base64url");
    atomicWriteFile(
      tokenPath,
      `${JSON.stringify({ mirrorToken: token, updatedAt: new Date().toISOString() }, null, 2)}\n`,
      0o600,
    );
    return token;
  }

  addWorkspace(input: AddWorkspaceInput): WorkspaceConfig {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name) {
      throw new Error("工作区名称不能为空。");
    }
    const wsPath = validateWorkspacePath(input.path);
    const host = validateHost(input.host);
    const aliasHosts = validateAliasHosts(input.aliasHosts, host);
    const skillPaths = validateSkillPaths(input.skillPaths);
    const disabledSkills = validateDisabledSkills(input.disabledSkills);
    const writeLeaseTtlMs = validateWriteLeaseTtlMs(input.writeLeaseTtlMs);

    const existingIds = new Set(this.config.workspaces.map((w) => w.id));
    let id: string;
    if (input.id !== undefined && input.id.trim() !== "") {
      id = input.id.trim();
      if (!SAFE_ID_RE.test(id)) {
        throw new Error(`工作区 ID 只能包含字母、数字、下划线或连字符：“${id}”。`);
      }
      if (existingIds.has(id)) {
        throw new Error(`工作区 ID 已存在：“${id}”。`);
      }
    } else {
      id = slugifyId(name, existingIds);
    }

    this.assertUnique(wsPath, host, aliasHosts);

    const created: WorkspaceConfig = {
      id,
      name,
      path: wsPath,
      host,
      aliasHosts,
      skillPaths,
      disabledSkills,
      codeMode: input.codeMode !== false,
      readOnly: Boolean(input.readOnly),
      pathJail: input.pathJail !== false,
      ...(writeLeaseTtlMs !== undefined ? { writeLeaseTtlMs } : {}),
      autoStart: Boolean(input.autoStart),
      clientAliases: {},
      sessionAliases: {},
      createdAt: new Date().toISOString(),
    };

    this.config.workspaces.push(created);
    this.save();
    return cloneWorkspace(created);
  }

  updateWorkspace(id: string, patch: UpdateWorkspacePatch): WorkspaceConfig {
    const idx = this.config.workspaces.findIndex((w) => w.id === id);
    if (idx < 0) {
      throw new Error(`未找到工作区：“${id}”。`);
    }
    const current = this.config.workspaces[idx]!;

    const nextName = patch.name !== undefined ? patch.name.trim() : current.name;
    if (!nextName) {
      throw new Error("工作区名称不能为空。");
    }
    const nextPath = patch.path !== undefined ? validateWorkspacePath(patch.path) : current.path;
    const nextHost = patch.host !== undefined ? validateHost(patch.host) : current.host;
    const nextAliasHosts = patch.aliasHosts !== undefined
      ? validateAliasHosts(patch.aliasHosts, nextHost)
      : validateAliasHosts(current.aliasHosts, nextHost);
    const nextDisabledSkills = patch.disabledSkills !== undefined
      ? validateDisabledSkills(patch.disabledSkills)
      : [...(current.disabledSkills ?? [])];
    const nextWriteLeaseTtlMs = patch.writeLeaseTtlMs !== undefined
      ? validateWriteLeaseTtlMs(patch.writeLeaseTtlMs)
      : current.writeLeaseTtlMs;

    this.assertUnique(nextPath, nextHost, nextAliasHosts, id);

    const updated: WorkspaceConfig = {
      ...current,
      name: nextName,
      path: nextPath,
      host: nextHost,
      aliasHosts: nextAliasHosts,
      skillPaths: patch.skillPaths !== undefined ? validateSkillPaths(patch.skillPaths) : [...current.skillPaths],
      disabledSkills: nextDisabledSkills,
      codeMode: patch.codeMode !== undefined ? Boolean(patch.codeMode) : current.codeMode !== false,
      readOnly: patch.readOnly !== undefined ? Boolean(patch.readOnly) : Boolean(current.readOnly),
      pathJail: patch.pathJail !== undefined ? Boolean(patch.pathJail) : current.pathJail !== false,
      ...(nextWriteLeaseTtlMs !== undefined ? { writeLeaseTtlMs: nextWriteLeaseTtlMs } : {}),
      autoStart: patch.autoStart !== undefined ? Boolean(patch.autoStart) : Boolean(current.autoStart),
      clientAliases: patch.clientAliases !== undefined
        ? { ...patch.clientAliases }
        : current.clientAliases
          ? { ...current.clientAliases }
          : {},
      sessionAliases: current.sessionAliases ? { ...current.sessionAliases } : {},
    };

    this.config.workspaces[idx] = updated;
    this.save();
    return cloneWorkspace(updated);
  }

  deleteWorkspace(id: string): WorkspaceConfig {
    const idx = this.config.workspaces.findIndex((w) => w.id === id);
    if (idx < 0) {
      throw new Error(`未找到工作区：“${id}”。`);
    }
    if (this.config.workspaces.length <= 1) {
      throw new Error("至少需要保留一个工作区，无法删除最后一个工作区。");
    }
    const [removed] = this.config.workspaces.splice(idx, 1);
    this.save();
    return cloneWorkspace(removed!);
  }

  setClientAlias(id: string, clientId: string, alias: string): WorkspaceConfig {
    const idx = this.config.workspaces.findIndex((w) => w.id === id);
    if (idx < 0) {
      throw new Error(`未找到工作区：“${id}”。`);
    }
    const trimmedClient = clientId.trim();
    if (!trimmedClient) {
      throw new Error("客户端 ID 不能为空。");
    }
    const current = this.config.workspaces[idx]!;
    const aliases: Record<string, string> = current.clientAliases ? { ...current.clientAliases } : {};
    const trimmedAlias = alias.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 60);
    if (trimmedAlias) {
      aliases[trimmedClient] = trimmedAlias;
    } else {
      delete aliases[trimmedClient];
    }

    const updated: WorkspaceConfig = {
      ...current,
      clientAliases: aliases,
    };
    this.config.workspaces[idx] = updated;
    this.save();
    return cloneWorkspace(updated);
  }

  setSessionAlias(id: string, sessionId: string, alias: string): WorkspaceConfig {
    const idx = this.config.workspaces.findIndex((w) => w.id === id);
    if (idx < 0) {
      throw new Error(`未找到工作区：“${id}”。`);
    }
    const trimmedSession = sessionId.trim();
    if (!trimmedSession) {
      throw new Error("会话 ID 不能为空。");
    }
    if (trimmedSession === "stateless") {
      throw new Error("会话 ID 无效：无会话 ID 的直连调用不能重命名。");
    }
    const current = this.config.workspaces[idx]!;
    const aliases: Record<string, string> = current.sessionAliases ? { ...current.sessionAliases } : {};
    const trimmedAlias = alias.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, MAX_SESSION_ALIAS_LENGTH);
    if (trimmedAlias) {
      if (!aliases[trimmedSession] && Object.keys(aliases).length >= MAX_SESSION_ALIASES) {
        throw new Error(`会话别名数量已达上限（${MAX_SESSION_ALIASES}），请先清除部分旧别名。`);
      }
      aliases[trimmedSession] = trimmedAlias;
    } else {
      delete aliases[trimmedSession];
    }

    const updated: WorkspaceConfig = {
      ...current,
      sessionAliases: aliases,
    };
    this.config.workspaces[idx] = updated;
    this.save();
    return cloneWorkspace(updated);
  }

  private assertUnique(
    wsPath: string,
    host: string,
    aliasHosts: readonly string[],
    excludeId?: string,
  ): void {
    const normalizedPath = normalizePathForCompare(wsPath);
    const candidateHosts = new Set<string>([
      normalizeHost(host),
      ...aliasHosts.map((h) => normalizeHost(h)),
    ]);

    for (const existing of this.config.workspaces) {
      if (excludeId && existing.id === excludeId) continue;

      const existingHosts = [
        existing.host,
        ...(existing.aliasHosts ?? []),
      ];
      for (const existingHostRaw of existingHosts) {
        const existingHost = normalizeHost(existingHostRaw);
        if (existingHost && candidateHosts.has(existingHost)) {
          throw new Error(`域名已被工作区“${existing.name}”使用：${existingHostRaw}`);
        }
      }

      if (normalizePathForCompare(existing.path) === normalizedPath) {
        throw new Error(`工作区路径已被工作区“${existing.name}”使用：${wsPath}`);
      }
    }
  }
}
