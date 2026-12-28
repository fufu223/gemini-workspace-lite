import type { WriteLeaseInfo } from "../types.js";

export interface WriteLeaseOptions {
  ttlMs?: number;
  onChange?: (lease: WriteLeaseInfo | null) => void;
}

export type AcquireLeaseResult =
  | { ok: true; lease: WriteLeaseInfo }
  | { ok: false; holder: WriteLeaseInfo };

const DEFAULT_TTL_MS = 120_000;

/**
 * Coordinates workspace write access strictly per OAuth `clientId` (account level),
 * never `mcpSessionId`, so parallel subagents spawned by the same account share the lease.
 */
export class WriteLeaseManager {
  private readonly ttlMs: number;
  private readonly onChange?: (lease: WriteLeaseInfo | null) => void;
  private activeLease: WriteLeaseInfo | null = null;

  constructor(options: WriteLeaseOptions = {}) {
    const rawTtl = options.ttlMs;
    this.ttlMs =
      typeof rawTtl === "number" && Number.isFinite(rawTtl) && rawTtl > 0
        ? Math.trunc(rawTtl)
        : DEFAULT_TTL_MS;
    this.onChange = options.onChange;
  }

  acquireOrCheck(clientId: string | undefined, clientAlias: string): AcquireLeaseResult {
    const id = (clientId ?? "").trim() || "anonymous";
    const trimmedAlias = clientAlias.trim();
    const now = Date.now();

    if (this.activeLease) {
      const expiresMs = Date.parse(this.activeLease.expiresAt);
      if (!Number.isFinite(expiresMs) || now >= expiresMs) {
        this.activeLease = null;
      }
    }

    if (!this.activeLease || this.activeLease.holderClientId === id) {
      const newlyAcquired = this.activeLease === null;
      const acquiredAt = newlyAcquired
        ? new Date(now).toISOString()
        : this.activeLease!.acquiredAt;
      const holderAlias = newlyAcquired
        ? trimmedAlias || id
        : trimmedAlias || this.activeLease!.holderAlias;

      this.activeLease = {
        holderClientId: id,
        holderAlias,
        acquiredAt,
        expiresAt: new Date(now + this.ttlMs).toISOString(),
      };

      const copy: WriteLeaseInfo = { ...this.activeLease };
      if (newlyAcquired) {
        this.onChange?.({ ...copy });
      }
      return { ok: true, lease: copy };
    }

    return { ok: false, holder: { ...this.activeLease } };
  }

  forceRelease(): WriteLeaseInfo | null {
    if (!this.activeLease) return null;
    const prev: WriteLeaseInfo = { ...this.activeLease };
    this.activeLease = null;
    this.onChange?.(null);
    return prev;
  }

  getLease(now = Date.now()): WriteLeaseInfo | null {
    if (!this.activeLease) return null;
    const expiresMs = Date.parse(this.activeLease.expiresAt);
    if (!Number.isFinite(expiresMs) || now >= expiresMs) {
      this.activeLease = null;
      return null;
    }
    return { ...this.activeLease };
  }
}
