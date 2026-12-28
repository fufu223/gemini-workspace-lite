import {
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export interface InstanceLockInfo {
  pid: number;
  consolePort: number;
  mcpPort: number;
  startedAt: string;
}

export type AcquireInstanceLockResult =
  | { acquired: true; release: () => void }
  | { acquired: false; existing: InstanceLockInfo };

const LOCK_FILENAME = ".lite.lock";

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EPERM") {
      // Process exists but belongs to another user or restricted context.
      return true;
    }
    return false;
  }
}

function parseLockFile(lockPath: string): InstanceLockInfo | null {
  try {
    const raw = readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    const pid = obj.pid;
    const consolePort = obj.consolePort;
    const mcpPort = obj.mcpPort;
    const startedAt = obj.startedAt;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
      return null;
    }
    return {
      pid,
      consolePort: typeof consolePort === "number" && Number.isFinite(consolePort) ? consolePort : 0,
      mcpPort: typeof mcpPort === "number" && Number.isFinite(mcpPort) ? mcpPort : 0,
      startedAt: typeof startedAt === "string" ? startedAt : "",
    };
  } catch {
    return null;
  }
}

function removeStaleLock(lockPath: string): void {
  try {
    unlinkSync(lockPath);
  } catch {
    // Already removed or inaccessible.
  }
}

export function acquireInstanceLock(
  dataDir: string,
  info: { consolePort: number; mcpPort: number },
): AcquireInstanceLockResult {
  mkdirSync(dataDir, { recursive: true });
  const lockPath = join(dataDir, LOCK_FILENAME);

  const payload: InstanceLockInfo = {
    pid: process.pid,
    consolePort: info.consolePort,
    mcpPort: info.mcpPort,
    startedAt: new Date().toISOString(),
  };
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (existsSync(lockPath)) {
      const existing = parseLockFile(lockPath);
      if (existing && existing.pid !== process.pid && isProcessAlive(existing.pid)) {
        return { acquired: false, existing };
      }
      // Dead, corrupt, or owned by this same PID — remove stale lock before re-creating.
      removeStaleLock(lockPath);
    }

    try {
      writeFileSync(lockPath, serialized, { encoding: "utf8", flag: "wx" });
      let released = false;
      const release = (): void => {
        if (released) return;
        released = true;
        if (!existsSync(lockPath)) return;
        const current = parseLockFile(lockPath);
        if (current && current.pid === process.pid) {
          removeStaleLock(lockPath);
        }
      };
      return { acquired: true, release };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "EEXIST" && attempt === 0) {
        continue;
      }
      if (code === "EEXIST") {
        const existing = parseLockFile(lockPath);
        if (existing) {
          return { acquired: false, existing };
        }
      }
      throw err;
    }
  }

  return {
    acquired: false,
    existing: parseLockFile(lockPath) ?? {
      pid: 0,
      consolePort: 0,
      mcpPort: 0,
      startedAt: "",
    },
  };
}
