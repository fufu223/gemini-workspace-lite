import { resolve } from "node:path";
import { shortClientId } from "../engine/client-id.js";
import type {
  WriteLeaseEntry,
  WriteLeaseInfo,
  WriteLeaseScope,
} from "../types.js";

/** Short post-tool protection window; workspace `writeLeaseTtlMs` overrides it. */
export const DEFAULT_WRITE_LEASE_TTL_MS = 25_000;

export interface WriteLeaseOptions {
  ttlMs?: number;
  onChange?: (leases: readonly WriteLeaseEntry[]) => void;
}

export interface LeaseTarget {
  scope: WriteLeaseScope;
  path?: string;
}

export interface LeaseConflict {
  target: LeaseTarget;
  holderClientId: string;
  holderAlias: string;
  holderScope: WriteLeaseScope;
  holderPath?: string;
  expiresAt: string;
  inFlight: boolean;
  remainingMs: number;
  reason: "path-overlap" | "workspace-holder" | "workspace-target";
}

export interface LeaseHandle {
  readonly scope: WriteLeaseScope;
  readonly path?: string;
  /** Release this acquisition. Idempotent; a post-tool protection window remains. */
  release(): void;
}

export type AcquireLeasesResult =
  | { ok: true; leases: LeaseHandle[]; entries: WriteLeaseEntry[] }
  | { ok: false; conflict: LeaseConflict };

export type AcquireLeaseResult =
  | { ok: true; lease: WriteLeaseInfo }
  | { ok: false; holder: WriteLeaseInfo };

export interface ReleaseLeaseFilter {
  clientId?: string;
  scope?: WriteLeaseScope;
  path?: string;
}

interface LeaseRecord {
  key: string;
  scope: WriteLeaseScope;
  path?: string;
  holderClientId: string;
  holderAlias: string;
  acquiredAtMs: number;
  expiresAtMs: number;
  inFlightCount: number;
}

interface NormalizedTarget {
  key: string;
  scope: WriteLeaseScope;
  path?: string;
  displayPath?: string;
}

const WORKSPACE_KEY = "workspace";

/** Resolve a path into a stable lease key (case-insensitive on Windows). */
export function normalizeLeasePath(rawPath: string): string {
  const resolved = resolve(rawPath.trim());
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function fileKey(rawPath: string): string {
  return `file:${normalizeLeasePath(rawPath)}`;
}

function normalizeTarget(target: LeaseTarget): NormalizedTarget {
  const raw = typeof target.path === "string" ? target.path.trim() : "";
  if (target.scope === "file" && raw) {
    const resolved = resolve(raw);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    return { key: `file:${key}`, scope: "file", path: resolved, displayPath: resolved };
  }
  // A file target without a usable path is conservatively widened to the workspace.
  return { key: WORKSPACE_KEY, scope: "workspace" };
}

function normalizeClientId(raw: string | undefined): string {
  return (raw ?? "").trim() || "anonymous";
}

function normalizeAlias(raw: string, clientId: string): string {
  return raw.trim() || clientId;
}

function priorityRank(rec: LeaseRecord): number {
  // Workspace leases outrank file leases; active tools outrank post-tool protection windows.
  return (rec.scope === "workspace" ? 0 : 10) + (rec.inFlightCount > 0 ? 0 : 5);
}

function comparePriority(a: LeaseRecord, b: LeaseRecord): number {
  return priorityRank(a) - priorityRank(b) || b.expiresAtMs - a.expiresAtMs || b.acquiredAtMs - a.acquiredAtMs || a.key.localeCompare(b.key);
}

function targetsConflict(target: NormalizedTarget, holder: LeaseRecord): LeaseConflict["reason"] | null {
  if (holder.scope === "workspace") return "workspace-holder";
  if (target.scope === "workspace") return "workspace-target";
  return target.key === holder.key ? "path-overlap" : null;
}

function conflictFromRecord(
  target: NormalizedTarget,
  holder: LeaseRecord,
  reason: LeaseConflict["reason"],
  now: number,
  protectMs: number,
): LeaseConflict {
  const inFlight = holder.inFlightCount > 0;
  const expiresAtMs = inFlight ? Math.max(holder.expiresAtMs, now + protectMs) : holder.expiresAtMs;
  return {
    target: {
      scope: target.scope,
      ...(target.displayPath ? { path: target.displayPath } : {}),
    },
    holderClientId: holder.holderClientId,
    holderAlias: holder.holderAlias,
    holderScope: holder.scope,
    ...(holder.path ? { holderPath: holder.path } : {}),
    expiresAt: new Date(expiresAtMs).toISOString(),
    inFlight,
    remainingMs: Math.max(0, expiresAtMs - now),
    reason,
  };
}

function formatHolder(conflict: LeaseConflict): string {
  const alias = (conflict.holderAlias ?? "").trim();
  const shortId = shortClientId(conflict.holderClientId);
  if (!alias || alias === conflict.holderClientId) {
    return `“${shortId}”（${conflict.holderClientId}）`;
  }
  return `“${alias}”（${shortId} / ${conflict.holderClientId}）`;
}

/** Human-readable conflict text including holder, scope/path, remaining window and release hint. */
export function formatLeaseConflict(conflict: LeaseConflict): string {
  const seconds = Math.max(1, Math.ceil(conflict.remainingMs / 1000));
  const stateText = conflict.inFlight ? "正在执行写入工具" : "工具结束后保护窗口";
  const holder = formatHolder(conflict);
  if (conflict.reason === "workspace-holder") {
    if (conflict.target.scope === "workspace") {
      return (
        `写入租约冲突：无法获取工作区级写入锁，账号 ${holder} 已持有工作区级写入锁` +
        `（${stateText}，剩余约 ${seconds} 秒）。请等待对方完成，或在控制台手动释放该工作区租约后再试。`
      );
    }
    const targetLabel = conflict.target.path ? `“${conflict.target.path}”` : "目标文件";
    return (
      `写入租约冲突：${targetLabel} 暂时无法写入，因为账号 ${holder} 持有工作区级写入锁` +
      `（${stateText}，剩余约 ${seconds} 秒）。请等待对方完成，或在控制台手动释放该工作区租约后再试。`
    );
  }
  if (conflict.reason === "workspace-target") {
    return (
      `写入租约冲突：无法获取工作区级写入锁，账号 ${holder} 正在占用路径 “${conflict.holderPath ?? "未知路径"}”` +
      `（文件级写入锁，${stateText}，剩余约 ${seconds} 秒）。请等待对方完成，或在控制台释放该路径租约后再试。`
    );
  }
  return (
    `写入租约冲突：路径 “${conflict.target.path ?? conflict.holderPath ?? "未知路径"}” 正被账号 ${holder} 占用` +
    `（文件级写入锁，${stateText}，剩余约 ${seconds} 秒）。请等待对方完成，或在控制台点击该路径的锁胶囊释放后再试。`
  );
}

/**
 * Coordinates workspace write access per OAuth `clientId` (account level) and per target path.
 *
 * - File-scope leases allow different accounts to edit different files concurrently.
 * - Workspace-scope leases (destructive git/package/unknown shell commands) exclude every
 *   other account's file and workspace leases.
 * - While a tool is running the lease is marked `inFlight`; after release it stays in a short
 *   protection window (`ttlMs`, default 25s, or workspace `writeLeaseTtlMs`).
 * - Re-entrant calls by the same `clientId` refresh and share the same lease.
 */
export class WriteLeaseManager {
  private readonly ttlMs: number;
  private readonly onChange?: (leases: readonly WriteLeaseEntry[]) => void;
  private readonly records = new Map<string, LeaseRecord>();

  constructor(options: WriteLeaseOptions = {}) {
    const rawTtl = options.ttlMs;
    this.ttlMs =
      typeof rawTtl === "number" && Number.isFinite(rawTtl) && rawTtl > 0
        ? Math.trunc(rawTtl)
        : DEFAULT_WRITE_LEASE_TTL_MS;
    this.onChange = options.onChange;
  }

  get protectTtlMs(): number {
    return this.ttlMs;
  }

  /**
   * Legacy account-level workspace lease API. Kept for compatibility; new code should use
   * `acquireMany` with explicit file/workspace targets and release handles.
   */
  acquireOrCheck(clientId: string | undefined, clientAlias: string): AcquireLeaseResult {
    const id = normalizeClientId(clientId);
    const res = this.acquireMany(id, clientAlias, [{ scope: "workspace" }], { inFlight: false });
    if (res.ok) {
      const primary = res.entries[0];
      return {
        ok: true,
        lease: primary
          ? {
              holderClientId: primary.holderClientId,
              holderAlias: primary.holderAlias,
              acquiredAt: primary.acquiredAt,
              expiresAt: primary.expiresAt,
            }
          : {
              holderClientId: id,
              holderAlias: normalizeAlias(clientAlias, id),
              acquiredAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + this.ttlMs).toISOString(),
            },
      };
    }
    return {
      ok: false,
      holder: this.leaseInfoFromConflict(res.conflict),
    };
  }

  acquireMany(
    clientId: string | undefined,
    clientAlias: string,
    rawTargets: readonly LeaseTarget[],
    options: { inFlight?: boolean } = {},
  ): AcquireLeasesResult {
    const id = normalizeClientId(clientId);
    const alias = normalizeAlias(clientAlias, id);
    const inFlight = options.inFlight !== false;
    const now = Date.now();
    this.pruneExpired(now);

    // Normalize & dedupe targets so an `apply_edits` command touching the same file twice
    // only creates one lease and one release handle.
    const targets: NormalizedTarget[] = [];
    const seen = new Set<string>();
    for (const raw of rawTargets) {
      if (!raw) continue;
      const t = normalizeTarget(raw);
      if (seen.has(t.key)) continue;
      seen.add(t.key);
      targets.push(t);
    }
    if (targets.length === 0) {
      return { ok: true, leases: [], entries: [] };
    }

    // Atomic conflict check against every existing record before mutating anything.
    for (const target of targets) {
      let conflict: LeaseConflict | null = null;
      let bestRank = Number.POSITIVE_INFINITY;
      for (const record of this.records.values()) {
        if (record.holderClientId === id) continue;
        const reason = targetsConflict(target, record);
        if (!reason) continue;
        const candidate = conflictFromRecord(target, record, reason, now, this.ttlMs);
        const rank = priorityRank(record);
        if (!conflict || rank < bestRank || (rank === bestRank && candidate.expiresAt > conflict.expiresAt)) {
          conflict = candidate;
          bestRank = rank;
        }
      }
      if (conflict) {
        return { ok: false, conflict };
      }
    }

    const handles: LeaseHandle[] = [];
    const entries: WriteLeaseEntry[] = [];
    for (const target of targets) {
      let record = this.records.get(target.key);
      if (!record) {
        record = {
          key: target.key,
          scope: target.scope,
          ...(target.path ? { path: target.path } : {}),
          holderClientId: id,
          holderAlias: alias,
          acquiredAtMs: now,
          expiresAtMs: now + this.ttlMs,
          inFlightCount: inFlight ? 1 : 0,
        };
        this.records.set(target.key, record);
      } else {
        // Re-entrant acquisition by the same account refreshes the existing lease.
        record.holderAlias = alias;
        if (inFlight) {
          record.inFlightCount += 1;
          record.expiresAtMs = now + this.ttlMs;
        } else if (record.inFlightCount === 0) {
          record.expiresAtMs = now + this.ttlMs;
        }
      }

      const acquired = record;
      let released = false;
      handles.push({
        scope: acquired.scope,
        ...(target.displayPath ? { path: target.displayPath } : {}),
        release: () => {
          if (released) return;
          released = true;
          this.releaseHandle(acquired, inFlight);
        },
      });
      entries.push(this.toEntry(record, now));
    }

    this.notify();
    return { ok: true, leases: handles, entries };
  }

  acquire(
    clientId: string | undefined,
    clientAlias: string,
    target: LeaseTarget,
    options: { inFlight?: boolean } = {},
  ): AcquireLeasesResult {
    return this.acquireMany(clientId, clientAlias, [target], options);
  }

  releaseByClient(clientId: string): number {
    return this.releaseLeases({ clientId });
  }

  releaseByKey(scope: WriteLeaseScope, path?: string): number {
    return this.releaseLeases({ scope, ...(path ? { path } : {}) });
  }

  /** Release leases matching the given filter; an empty filter releases every lease. */
  releaseLeases(filter: ReleaseLeaseFilter = {}): number {
    const clientId = typeof filter.clientId === "string" ? filter.clientId.trim() : "";
    const scope = filter.scope === "file" || filter.scope === "workspace" ? filter.scope : undefined;
    const rawPath = typeof filter.path === "string" ? filter.path.trim() : "";
    const pathKey = rawPath ? fileKey(rawPath) : "";
    const hasFilter = Boolean(clientId || scope || pathKey);
    const now = Date.now();
    this.pruneExpired(now);

    let removed = 0;
    for (const [key, record] of [...this.records.entries()]) {
      if (hasFilter) {
        if (clientId && record.holderClientId !== clientId) continue;
        if (pathKey) {
          if (record.scope !== "file" || key !== pathKey) continue;
        } else if (scope && record.scope !== scope) {
          continue;
        }
      }
      this.records.delete(key);
      removed += 1;
    }
    if (removed > 0) this.notify();
    return removed;
  }

  /** Compatibility API: release every active lease and return the highest-priority one removed. */
  forceRelease(): WriteLeaseInfo | null {
    const now = Date.now();
    this.pruneExpired(now);
    const sorted = [...this.records.values()].sort(comparePriority);
    const primary = sorted[0];
    if (!primary) return null;
    const result: WriteLeaseInfo = {
      holderClientId: primary.holderClientId,
      holderAlias: primary.holderAlias,
      acquiredAt: new Date(primary.acquiredAtMs).toISOString(),
      expiresAt: this.expiryFor(primary, now),
    };
    this.records.clear();
    this.notify();
    return result;
  }

  /** Compatibility API: return the latest / highest-priority active lease. */
  getLease(now = Date.now()): WriteLeaseInfo | null {
    this.pruneExpired(now);
    const primary = [...this.records.values()].sort(comparePriority)[0];
    if (!primary) return null;
    return {
      holderClientId: primary.holderClientId,
      holderAlias: primary.holderAlias,
      acquiredAt: new Date(primary.acquiredAtMs).toISOString(),
      expiresAt: this.expiryFor(primary, now),
    };
  }

  getLeases(now = Date.now()): WriteLeaseEntry[] {
    this.pruneExpired(now);
    return [...this.records.values()].sort(comparePriority).map((record) => this.toEntry(record, now));
  }

  /** Drop expired protection windows. Active (`inFlight`) leases never expire. */
  pruneExpired(now = Date.now()): boolean {
    let changed = false;
    for (const [key, record] of [...this.records.entries()]) {
      if (record.inFlightCount === 0 && now >= record.expiresAtMs) {
        this.records.delete(key);
        changed = true;
      }
    }
    return changed;
  }

  private releaseHandle(record: LeaseRecord, wasInFlight: boolean): void {
    if (this.records.get(record.key) !== record) return;
    const now = Date.now();
    if (wasInFlight) {
      record.inFlightCount = Math.max(0, record.inFlightCount - 1);
      if (record.inFlightCount === 0) {
        record.expiresAtMs = now + this.ttlMs;
      }
    } else if (record.inFlightCount === 0) {
      record.expiresAtMs = now + this.ttlMs;
    }
    this.notify();
  }

  private expiryFor(record: LeaseRecord, now: number): string {
    const ms = record.inFlightCount > 0
      ? Math.max(record.expiresAtMs, now + this.ttlMs)
      : record.expiresAtMs;
    return new Date(ms).toISOString();
  }

  private toEntry(record: LeaseRecord, now: number): WriteLeaseEntry {
    return {
      scope: record.scope,
      ...(record.path ? { path: record.path } : {}),
      holderClientId: record.holderClientId,
      holderAlias: record.holderAlias,
      acquiredAt: new Date(record.acquiredAtMs).toISOString(),
      expiresAt: this.expiryFor(record, now),
      inFlight: record.inFlightCount > 0,
    };
  }

  private leaseInfoFromConflict(conflict: LeaseConflict): WriteLeaseInfo {
    return {
      holderClientId: conflict.holderClientId,
      holderAlias: conflict.holderAlias,
      acquiredAt: new Date(Date.parse(conflict.expiresAt) - this.ttlMs).toISOString(),
      expiresAt: conflict.expiresAt,
    };
  }

  private notify(): void {
    if (!this.onChange) return;
    try {
      this.onChange(this.getLeases());
    } catch {
      // Listener failures must never break lease bookkeeping.
    }
  }
}
