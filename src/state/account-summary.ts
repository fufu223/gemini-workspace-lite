import { shortClientId } from "../engine/client-id.js";
import type {
  AccountHeldLease,
  AccountStatus,
  AccountSummary,
  InFlightToolInfo,
  SessionRosterStatus,
  SessionSummary,
  WriteLeaseScope,
} from "../types.js";

export const ACCOUNT_RECENT_WINDOW_MS = 45_000;

export interface RegisteredClientInfo {
  clientId: string;
  clientName?: string;
  redirectUris?: string[];
  issuedAt: string;
  hasValidToken?: boolean;
}

export interface ClientActivityStat {
  clientId: string;
  calls: number;
  errors: number;
  lastAt: string;
  lastTool: string;
  lastText: string;
}

export interface AccountLeaseLike {
  holderClientId: string;
  holderAlias?: string;
  scope: WriteLeaseScope;
  path?: string;
  expiresAt: string;
  inFlight?: boolean;
}

export interface AccountSummaryBuildInput {
  registered: readonly RegisteredClientInfo[];
  activityStats: readonly ClientActivityStat[];
  sessions: readonly SessionSummary[];
  leases: readonly AccountLeaseLike[];
  openSessionIds: Iterable<string>;
  clientAliases: Record<string, string>;
  now: number;
  knownClientIds?: Iterable<string>;
  stopped?: boolean;
  activeWindowMs?: number;
}

const SESSION_RANK: Record<SessionRosterStatus, number> = {
  running: 0,
  recent: 1,
  connected: 2,
  idle: 3,
};

const ACCOUNT_RANK: Record<AccountStatus, number> = {
  running: 0,
  recent: 1,
  connected: 2,
  offline: 3,
};

function timeMs(value: string | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function latestIso(values: Array<string | undefined>): string {
  let best = "";
  let bestMs = 0;
  for (const value of values) {
    if (!value) continue;
    const ms = timeMs(value);
    if (ms >= bestMs && value) {
      best = value;
      bestMs = ms;
    }
  }
  return best || values.find((v) => Boolean(v)) || "";
}

function pickLatestTool(
  sessions: SessionSummary[],
  stat: ClientActivityStat | undefined,
  runningTools: InFlightToolInfo[],
): { lastTool: string; lastText: string } {
  if (runningTools.length > 0) {
    const first = runningTools[0]!;
    return { lastTool: first.tool, lastText: first.summary };
  }
  const runningSession = sessions.find((s) => s.status === "running" && (s.lastTool || s.currentTools.length > 0));
  if (runningSession) {
    return {
      lastTool: runningSession.lastTool || runningSession.currentTools[0]?.tool || "",
      lastText: runningSession.lastText || runningSession.currentTools[0]?.summary || "",
    };
  }
  const latestSession = [...sessions]
    .filter((s) => s.lastTool)
    .sort((a, b) => timeMs(b.lastAt) - timeMs(a.lastAt))[0];
  if (stat && stat.lastTool) {
    if (!latestSession || timeMs(stat.lastAt) >= timeMs(latestSession.lastAt)) {
      return { lastTool: stat.lastTool, lastText: stat.lastText };
    }
  }
  if (latestSession) {
    return { lastTool: latestSession.lastTool, lastText: latestSession.lastText };
  }
  if (stat) return { lastTool: stat.lastTool, lastText: stat.lastText };
  return { lastTool: "", lastText: "" };
}

/**
 * Merge registered OAuth clients, historical activity stats, live MCP sessions, session
 * activity and write leases into one account-level roster. Pure and shared by live snapshots
 * and stopped-workspace snapshots.
 */
export function buildAccountSummaries(input: AccountSummaryBuildInput): AccountSummary[] {
  const now = input.now;
  const activeWindowMs = input.activeWindowMs ?? ACCOUNT_RECENT_WINDOW_MS;
  const stopped = Boolean(input.stopped);
  const openSessionIds = new Set(input.openSessionIds);
  const clientAliases = input.clientAliases ?? {};

  const registeredBy = new Map<string, RegisteredClientInfo>();
  for (const item of input.registered) {
    if (item.clientId) registeredBy.set(item.clientId, item);
  }
  const statsBy = new Map<string, ClientActivityStat>();
  for (const stat of input.activityStats) {
    if (stat.clientId) statsBy.set(stat.clientId, stat);
  }
  const sessionsBy = new Map<string, SessionSummary[]>();
  for (const session of input.sessions) {
    if (!session.clientId) continue;
    const list = sessionsBy.get(session.clientId) ?? [];
    list.push(session);
    sessionsBy.set(session.clientId, list);
  }
  const leasesBy = new Map<string, AccountLeaseLike[]>();
  for (const lease of input.leases) {
    if (!lease.holderClientId) continue;
    const list = leasesBy.get(lease.holderClientId) ?? [];
    list.push(lease);
    leasesBy.set(lease.holderClientId, list);
  }

  const knownSet = new Set<string>();
  for (const id of input.knownClientIds ?? []) if (id) knownSet.add(id);

  const ids = new Set<string>();
  for (const id of registeredBy.keys()) ids.add(id);
  for (const id of statsBy.keys()) ids.add(id);
  for (const id of sessionsBy.keys()) ids.add(id);
  for (const id of leasesBy.keys()) ids.add(id);
  for (const id of knownSet) ids.add(id);

  const hasUsageFor = (clientId: string): boolean => {
    const stat = statsBy.get(clientId);
    const sess = sessionsBy.get(clientId);
    const leases = leasesBy.get(clientId);
    return Boolean(
      (stat && stat.calls > 0)
      || (sess && sess.length > 0)
      || (leases && leases.length > 0)
      || knownSet.has(clientId),
    );
  };

  // Track the winning client per user-bound redirect URI (e.g. Google's `/r/user_bound_...`)
  // so older zero-call re-registration retries for the same user-bound connector stay hidden.
  const boundRedirectWinner = new Map<string, { clientId: string; issuedMs: number; hasUsage: boolean }>();
  const extractUserBoundUris = (uris?: readonly string[]): string[] =>
    (uris ?? [])
      .map((u) => u.trim())
      .filter((u) => /\/user_bound_/i.test(u));

  for (const reg of registeredBy.values()) {
    const used = hasUsageFor(reg.clientId);
    if (!used && reg.hasValidToken === false) continue;
    const issuedMs = timeMs(reg.issuedAt);
    for (const uri of extractUserBoundUris(reg.redirectUris)) {
      const prev = boundRedirectWinner.get(uri);
      const better = !prev
        || (used && !prev.hasUsage)
        || (used === prev.hasUsage && issuedMs > prev.issuedMs);
      if (better) {
        boundRedirectWinner.set(uri, { clientId: reg.clientId, issuedMs, hasUsage: used });
      }
    }
  }

  const accounts: AccountSummary[] = [];
  for (const clientId of ids) {
    const registered = registeredBy.get(clientId);
    const stat = statsBy.get(clientId);
    const sessions = [...(sessionsBy.get(clientId) ?? [])].sort(
      (a, b) => SESSION_RANK[a.status] - SESSION_RANK[b.status] || timeMs(b.lastAt) - timeMs(a.lastAt),
    );
    const manualAlias = (clientAliases[clientId] ?? "").trim();
    const hasUsage = hasUsageFor(clientId);

    // Filter out incomplete/abandoned OAuth DCR shell clients (no valid token, no activity, no alias).
    if (!hasUsage && !manualAlias && registered) {
      if (registered.hasValidToken === false) continue;
      const myIssuedMs = timeMs(registered.issuedAt);
      const superseded = extractUserBoundUris(registered.redirectUris).some((uri) => {
        const winner = boundRedirectWinner.get(uri);
        return Boolean(winner && winner.clientId !== clientId && (winner.hasUsage || winner.issuedMs > myIssuedMs));
      });
      if (superseded) continue;
    }

    const running = !stopped && sessions.some(
      (s) => s.status === "running" || s.inFlight > 0 || s.currentTools.length > 0,
    );
    const currentTools = stopped
      ? []
      : sessions.flatMap((s) => (s.status === "running" ? s.currentTools : []));
    const runningTools = currentTools;
    // A bare open session (no tool calls yet) has `lastAt = createdAt`; it is connected,
    // not "recently active". Only completed/in-flight tool activity feeds the recent window.
    const sessionActivityLastAt = latestIso(
      sessions
        .filter((s) => s.calls > 0 || Boolean(s.lastTool) || s.status === "running" || s.status === "recent")
        .map((s) => s.lastAt),
    );
    const activityLastAt = stat?.lastAt || sessionActivityLastAt;
    const activityLastMs = timeMs(activityLastAt);
    const toolStartAt = latestIso(currentTools.map((t) => t.startedAt));
    const recent = !stopped
      && !running
      && (
        sessions.some((s) => s.status === "recent")
        || (activityLastMs > 0 && now - activityLastMs <= activeWindowMs)
      );
    const openSessions = stopped
      ? 0
      : sessions.filter((s) => openSessionIds.has(s.sessionId)).length;
    const status: AccountStatus = stopped
      ? "offline"
      : running
        ? "running"
        : recent
          ? "recent"
          : openSessions > 0
            ? "connected"
            : "offline";

    const activeSessions = stopped
      ? 0
      : sessions.filter((s) => s.status === "running" || s.status === "recent").length;
    const calls = stat ? stat.calls : sessions.reduce((sum, s) => sum + s.calls, 0);
    const errors = stat ? stat.errors : sessions.reduce((sum, s) => sum + s.errors, 0);
    const lastAt = stopped
      ? latestIso([activityLastAt, registered?.issuedAt])
      : latestIso([activityLastAt, toolStartAt, registered?.issuedAt]);
    const picked = stopped
      ? { lastTool: stat?.lastTool || sessions.find((s) => s.lastTool)?.lastTool || "", lastText: stat?.lastText || sessions.find((s) => s.lastText)?.lastText || "" }
      : pickLatestTool(sessions, stat, runningTools);

    const heldLeases: AccountHeldLease[] = stopped
      ? []
      : (leasesBy.get(clientId) ?? []).map((lease) => ({
          scope: lease.scope,
          ...(lease.path ? { path: lease.path } : {}),
          expiresAt: lease.expiresAt,
        }));
    const latestClientName = sessions.find((s) => s.clientName)?.clientName;

    accounts.push({
      clientId,
      label: manualAlias || shortClientId(clientId),
      labelSource: manualAlias ? "manual" : "auto",
      ...(registered?.clientName || latestClientName
        ? { clientName: registered?.clientName || latestClientName }
        : {}),
      status,
      openSessions,
      activeSessions,
      calls,
      errors,
      lastAt,
      currentTools,
      lastTool: picked.lastTool,
      lastText: picked.lastText,
      heldLeases,
      sessions,
    });
  }

  // If two auto-derived short labels collide, lengthen the colliding labels deterministically.
  const autoGroups = new Map<string, AccountSummary[]>();
  for (const account of accounts) {
    if (account.labelSource !== "auto") continue;
    const list = autoGroups.get(account.label) ?? [];
    list.push(account);
    autoGroups.set(account.label, list);
  }
  for (const group of autoGroups.values()) {
    if (group.length <= 1) continue;
    for (const account of group) {
      for (const length of [8, 12, 16, 32]) {
        const candidate = shortClientId(account.clientId, length);
        if (!accounts.some((other) => other !== account && other.label === candidate)) {
          account.label = candidate;
          break;
        }
      }
    }
  }

  accounts.sort(
    (a, b) =>
      ACCOUNT_RANK[a.status] - ACCOUNT_RANK[b.status]
      || timeMs(b.lastAt) - timeMs(a.lastAt)
      || a.label.localeCompare(b.label),
  );
  return accounts;
}
