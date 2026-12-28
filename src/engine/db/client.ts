import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { migrateDatabase } from "./migrations.js";
import { openSqlite, type SqliteDatabase } from "./sqlite.js";

export { transaction, type SqliteDatabase } from "./sqlite.js";

export interface DatabaseHandle {
  sqlite: SqliteDatabase;
  close(): void;
}

export function databasePath(stateDir: string): string {
  return join(stateDir, "gemini-workspace.sqlite");
}

export function openDatabase(stateDir: string): DatabaseHandle {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(stateDir, 0o700);
  } catch {
    // Windows ACLs ignore POSIX chmod
  }
  const path = databasePath(stateDir);
  const sqlite = openSqlite(path);
  try {
    chmodSync(path, 0o600);
  } catch {
    // Windows ACLs ignore POSIX chmod
  }
  sqlite.exec(`
    pragma journal_mode = WAL;
    pragma synchronous = NORMAL;
    pragma busy_timeout = 5000;
    pragma foreign_keys = ON;
  `);
  migrateDatabase(sqlite);

  return {
    sqlite,
    close: () => sqlite.close(),
  };
}
