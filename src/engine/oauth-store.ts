import { randomUUID } from "node:crypto";
import type { StatementSync } from "node:sqlite";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import { InvalidRequestError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import { openDatabase, transaction, type DatabaseHandle } from "./db/client.js";

export interface PersistedAccessTokenRecord {
  clientId: string;
  scopes: string[];
  expiresAt: number;
  resource?: string;
}

export interface PersistedRefreshTokenRecord {
  clientId: string;
  scopes: string[];
  expiresAt: number;
  resource?: string;
}

export interface PersistedTokenPair {
  accessTokenHash: string;
  accessToken: PersistedAccessTokenRecord;
  refreshTokenHash: string;
  refreshToken: PersistedRefreshTokenRecord;
}

export interface RegisteredOAuthClientRecord {
  clientId: string;
  clientName?: string;
  redirectUris?: string[];
  issuedAt: string;
  hasValidToken: boolean;
}

function redirectHostAllowed(redirectUri: string, allowedHosts: string[]): boolean {
  let parsed: URL;

  try {
    parsed = new URL(redirectUri);
  } catch {
    return false;
  }

  if (["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)) return true;

  return allowedHosts.includes(parsed.hostname);
}

export class SqliteOAuthStore {
  private readonly database: DatabaseHandle;
  private readonly getClientStmt: StatementSync;
  private readonly getAccessTokenStmt: StatementSync;
  private readonly getRefreshTokenStmt: StatementSync;
  private readonly deleteAccessTokenStmt: StatementSync;
  private readonly deleteRefreshTokenStmt: StatementSync;
  private readonly listClientsStmt: StatementSync;

  constructor(stateDir: string, private readonly refreshTokenGraceSeconds = 0) {
    this.database = openDatabase(stateDir);
    this.getClientStmt = this.database.sqlite.prepare(
      "select client_json from oauth_clients where client_id = ?",
    );
    this.getAccessTokenStmt = this.database.sqlite.prepare(
      "select client_id, scopes_json, expires_at, resource from oauth_access_tokens where token_hash = ?",
    );
    this.getRefreshTokenStmt = this.database.sqlite.prepare(
      "select client_id, scopes_json, expires_at, resource from oauth_refresh_tokens where token_hash = ?",
    );
    this.deleteAccessTokenStmt = this.database.sqlite.prepare(
      "delete from oauth_access_tokens where token_hash = ?",
    );
    this.deleteRefreshTokenStmt = this.database.sqlite.prepare(
      "delete from oauth_refresh_tokens where token_hash = ?",
    );
    this.listClientsStmt = this.database.sqlite.prepare(
      `select
         c.client_id,
         c.client_json,
         c.issued_at,
         exists(select 1 from oauth_access_tokens a where a.client_id = c.client_id and a.expires_at >= ?) as has_access,
         exists(select 1 from oauth_refresh_tokens r where r.client_id = c.client_id and r.expires_at >= ?) as has_refresh
       from oauth_clients c
       order by c.issued_at desc, c.client_id asc`,
    );
    this.deleteExpiredTokens(Math.floor(Date.now() / 1000));
  }

  getClient(clientId: string): OAuthClientInformationFull | undefined {
    // SAFETY: The surrounding checks or construction already match this type.
    const row = this.getClientStmt.get(clientId) as { client_json: string } | undefined;

    // SAFETY: The surrounding checks or construction already match this type.
    return row ? (JSON.parse(row.client_json) as OAuthClientInformationFull) : undefined;
  }

  /** Read-only directory of registered OAuth clients for the multi-account dashboard. */
  listRegisteredClients(nowSec = Math.floor(Date.now() / 1000)): RegisteredOAuthClientRecord[] {
    const rows = this.listClientsStmt.all(nowSec, nowSec) as Array<{
      client_id: string;
      client_json: string;
      issued_at: number;
      has_access: number;
      has_refresh: number;
    }>;
    return rows.map((row) => {
      let clientName: string | undefined;
      let redirectUris: string[] | undefined;
      try {
        const parsed = JSON.parse(row.client_json) as {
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
        // Ignore malformed legacy client metadata; keep the client listed by id.
      }
      const issuedSec = Number(row.issued_at);
      const issuedAt = Number.isFinite(issuedSec) && issuedSec > 0
        ? new Date(issuedSec * 1000).toISOString()
        : "";
      return {
        clientId: String(row.client_id ?? ""),
        ...(clientName ? { clientName } : {}),
        ...(redirectUris ? { redirectUris } : {}),
        issuedAt,
        hasValidToken: Number(row.has_access) !== 0 || Number(row.has_refresh) !== 0,
      };
    });
  }

  registerClient(
    client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">,
    allowedRedirectHosts: string[],
  ): OAuthClientInformationFull {
    if (!client.redirect_uris.every((uri) => redirectHostAllowed(String(uri), allowedRedirectHosts))) {
      throw new InvalidRequestError("Client redirect_uri is not allowed for this Gemini Workspace server");
    }

    const now = Math.floor(Date.now() / 1000);

    const registered: OAuthClientInformationFull = {
      ...client,
      client_id: `gemini-workspace-${randomUUID()}`,
      client_id_issued_at: now,
      token_endpoint_auth_method: client.token_endpoint_auth_method ?? "none",
      grant_types: client.grant_types ?? ["authorization_code", "refresh_token"],
      response_types: client.response_types ?? ["code"],
    };

    this.database.sqlite
      .prepare("insert into oauth_clients (client_id, client_json, issued_at) values (?, ?, ?)")
      .run(registered.client_id, JSON.stringify(registered), now);

    return registered;
  }

  saveAccessToken(tokenHash: string, record: PersistedAccessTokenRecord): void {
    this.database.sqlite
      .prepare(
        `insert into oauth_access_tokens (token_hash, client_id, scopes_json, expires_at, resource)
         values (?, ?, ?, ?, ?)
         on conflict(token_hash) do update set
           client_id = excluded.client_id,
           scopes_json = excluded.scopes_json,
           expires_at = excluded.expires_at,
           resource = excluded.resource`,
      )
      .run(
        tokenHash,
        record.clientId,
        JSON.stringify(record.scopes),
        record.expiresAt,
        record.resource ?? null,
      );
  }

  getAccessToken(tokenHash: string): PersistedAccessTokenRecord | undefined {
    // SAFETY: The surrounding checks or construction already match this type.
    const row = this.getAccessTokenStmt.get(tokenHash) as
      | {
          client_id: string;
          scopes_json: string;
          expires_at: number;
          resource: string | null;
        }
      | undefined;

    return row ? rowToAccessTokenRecord(row) : undefined;
  }

  deleteAccessToken(tokenHash: string): void {
    this.deleteAccessTokenStmt.run(tokenHash);
  }

  saveRefreshToken(tokenHash: string, record: PersistedRefreshTokenRecord): void {
    this.database.sqlite
      .prepare(
        `insert into oauth_refresh_tokens (token_hash, client_id, scopes_json, expires_at, resource)
         values (?, ?, ?, ?, ?)
         on conflict(token_hash) do update set
           client_id = excluded.client_id,
           scopes_json = excluded.scopes_json,
           expires_at = excluded.expires_at,
           resource = excluded.resource`,
      )
      .run(
        tokenHash,
        record.clientId,
        JSON.stringify(record.scopes),
        record.expiresAt,
        record.resource ?? null,
      );
  }

  saveTokenPair(pair: PersistedTokenPair, consumedRefreshTokenHash?: string): boolean {
    return transaction(this.database.sqlite, () => {
      if (consumedRefreshTokenHash) {
        const now = Math.floor(Date.now() / 1000);

        // Retried rotations must not extend the original grace deadline or TTL.
        const result = this.refreshTokenGraceSeconds > 0
          ? this.database.sqlite
              .prepare("update oauth_refresh_tokens set expires_at = min(expires_at, ?) where token_hash = ? and expires_at >= ?")
              .run(now + this.refreshTokenGraceSeconds, consumedRefreshTokenHash, now)
          : this.database.sqlite
              .prepare("delete from oauth_refresh_tokens where token_hash = ?")
              .run(consumedRefreshTokenHash);

        if (result.changes !== 1) return false;
      }

      this.saveAccessToken(pair.accessTokenHash, pair.accessToken);
      this.saveRefreshToken(pair.refreshTokenHash, pair.refreshToken);

      return true;
    }, "immediate");
  }

  getRefreshToken(tokenHash: string): PersistedRefreshTokenRecord | undefined {
    // SAFETY: The surrounding checks or construction already match this type.
    const row = this.getRefreshTokenStmt.get(tokenHash) as
      | {
          client_id: string;
          scopes_json: string;
          expires_at: number;
          resource: string | null;
        }
      | undefined;

    return row ? rowToRefreshTokenRecord(row) : undefined;
  }

  deleteRefreshToken(tokenHash: string): void {
    this.deleteRefreshTokenStmt.run(tokenHash);
  }

  close(): void {
    this.database.close();
  }

  private deleteExpiredTokens(nowSeconds: number): void {
    this.database.sqlite.prepare("delete from oauth_access_tokens where expires_at < ?").run(nowSeconds);
    this.database.sqlite.prepare("delete from oauth_refresh_tokens where expires_at < ?").run(nowSeconds);
  }
}

export class SqliteOAuthClientsStore implements OAuthRegisteredClientsStore {
  constructor(
    private readonly store: SqliteOAuthStore,
    private readonly allowedRedirectHosts: string[],
  ) {}

  getClient(clientId: string): OAuthClientInformationFull | undefined {
    return this.store.getClient(clientId);
  }

  registerClient(
    client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">,
  ): OAuthClientInformationFull {
    return this.store.registerClient(client, this.allowedRedirectHosts);
  }
}

function rowToAccessTokenRecord(row: {
  client_id: string;
  scopes_json: string;
  expires_at: number;
  resource: string | null;
}): PersistedAccessTokenRecord {
  return {
    clientId: row.client_id,
    // SAFETY: The surrounding checks or construction already match this type.
    scopes: JSON.parse(row.scopes_json) as string[],
    expiresAt: row.expires_at,
    resource: row.resource ?? undefined,
  };
}

function rowToRefreshTokenRecord(row: {
  client_id: string;
  scopes_json: string;
  expires_at: number;
  resource: string | null;
}): PersistedRefreshTokenRecord {
  return {
    clientId: row.client_id,
    // SAFETY: The surrounding checks or construction already match this type.
    scopes: JSON.parse(row.scopes_json) as string[],
    expiresAt: row.expires_at,
    resource: row.resource ?? undefined,
  };
}
