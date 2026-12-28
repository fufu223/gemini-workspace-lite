import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { AgyToolExecutionError } from "./agy-tool-schemas.js";
import { expandHomePath } from "./path-utils.js";

export interface PathJailPolicy {
  enabled: boolean;
  workspaceRoot: string;
  readOnlyDirs: string[];
  deniedPaths: string[];
}

const IS_WIN32 = process.platform === "win32";
const MAX_SYMLINK_DEPTH = 16;

function normalizeForCompare(inputPath: string): string {
  let normalized = inputPath.replace(/\\/g, "/");
  if (IS_WIN32) {
    normalized = normalized.toLowerCase();
  }
  // Collapse redundant slashes except leading UNC prefix //server/share
  if (!normalized.startsWith("//")) {
    normalized = normalized.replace(/\/+/g, "/");
  } else {
    normalized = "//" + normalized.slice(2).replace(/\/+/g, "/");
  }
  while (normalized.length > 1 && normalized.endsWith("/")) {
    if (IS_WIN32 && /^[a-z]:\/$/.test(normalized)) {
      break;
    }
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function isWithin(candidateNorm: string, rootNorm: string): boolean {
  if (!rootNorm) return false;
  if (rootNorm === "/") {
    return candidateNorm.startsWith("/");
  }
  if (IS_WIN32 && /^[a-z]:\/$/.test(rootNorm)) {
    return candidateNorm.startsWith(rootNorm);
  }
  return candidateNorm === rootNorm || candidateNorm.startsWith(rootNorm + "/");
}

function resolveCanonicalPath(rawPath: string, depth = 0): string {
  const absolute = resolve(expandHomePath(rawPath));
  try {
    return realpathSync(absolute);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      // Fallback: walk up to nearest resolvable ancestor
    }
  }

  // Handle dangling symlinks by resolving the link target relative to its parent.
  if (depth < MAX_SYMLINK_DEPTH) {
    try {
      const lst = lstatSync(absolute);
      if (lst.isSymbolicLink()) {
        const linkTarget = readlinkSync(absolute);
        const nextTarget = isAbsolute(linkTarget)
          ? linkTarget
          : resolve(dirname(absolute), linkTarget);
        return resolveCanonicalPath(nextTarget, depth + 1);
      }
    } catch {
      // Not a dangling symlink; walk up below.
    }
  }

  const missingSegments: string[] = [];
  let cursor = absolute;
  while (true) {
    const parent = dirname(cursor);
    if (parent === cursor) {
      return absolute;
    }
    missingSegments.unshift(basename(cursor));
    cursor = parent;
    try {
      const realAncestor = realpathSync(cursor);
      return join(realAncestor, ...missingSegments);
    } catch {
      // Keep walking up until an existing ancestor is found.
    }
  }
}

function isSensitiveAuthJson(normPath: string): boolean {
  const base = normPath.slice(normPath.lastIndexOf("/") + 1);
  if (base.toLowerCase() !== "auth.json") return false;
  return /(?:^|\/)(?:\.gemini-workspace|data|\.cloudflared|\.ssh)(?:\/|$)/i.test(normPath);
}

export function buildDefaultDeniedPaths(extraDenied: string[] = []): string[] {
  const home = homedir();
  const raw = [
    join(home, ".cloudflared"),
    join(home, ".ssh"),
    ...extraDenied,
  ];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of raw) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const normalized = resolve(expandHomePath(trimmed));
    const key = normalizeForCompare(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(normalized);
  }
  return result;
}

export function assertPathAllowed(
  targetPath: string,
  mode: "read" | "write",
  policy?: PathJailPolicy,
): string {
  const rawResolved = resolve(expandHomePath(targetPath));
  if (!policy || !policy.enabled) {
    return rawResolved;
  }

  const realPath = resolveCanonicalPath(rawResolved);
  const realNorm = normalizeForCompare(realPath);
  const rawNorm = normalizeForCompare(rawResolved);

  // 1. Check deniedPaths FIRST (even inside workspaceRoot or readOnlyDirs).
  for (const denied of policy.deniedPaths) {
    if (!denied.trim()) continue;
    const deniedNorm = normalizeForCompare(resolveCanonicalPath(denied));
    const deniedRawNorm = normalizeForCompare(resolve(expandHomePath(denied)));
    if (
      isWithin(realNorm, deniedNorm)
      || isWithin(realNorm, deniedRawNorm)
      || isWithin(rawNorm, deniedNorm)
      || isWithin(rawNorm, deniedRawNorm)
    ) {
      throw new AgyToolExecutionError(
        `Access denied by path jail: ${targetPath} is in a denied path`,
      );
    }
  }

  if (isSensitiveAuthJson(realNorm) || isSensitiveAuthJson(rawNorm)) {
    throw new AgyToolExecutionError(
      `Access denied by path jail: access to sensitive auth file is forbidden (${targetPath})`,
    );
  }

  // 2. Allow read/write inside workspaceRoot.
  const workspaceNorm = normalizeForCompare(resolveCanonicalPath(policy.workspaceRoot));
  if (isWithin(realNorm, workspaceNorm)) {
    return realPath;
  }

  // 3. Check readOnlyDirs (read allowed, write denied).
  for (const roDir of policy.readOnlyDirs) {
    if (!roDir.trim()) continue;
    const roNorm = normalizeForCompare(resolveCanonicalPath(roDir));
    if (isWithin(realNorm, roNorm)) {
      if (mode === "read") {
        return realPath;
      }
      throw new AgyToolExecutionError(
        `Path is in a read-only directory: ${targetPath}`,
      );
    }
  }

  // 4. Outside workspaceRoot and all readOnlyDirs.
  throw new AgyToolExecutionError(
    `Access denied by path jail: ${targetPath} is outside workspace root`,
  );
}
