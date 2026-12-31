import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expandHomePath } from "../engine/path-utils.js";
import {
  classifyCommand,
  classifyCommandList,
} from "./command-intent.js";
import type { LeaseTarget } from "./write-lease.js";

export interface ToolLeasePlan {
  targets: LeaseTarget[];
  reason: string;
}

function parseJsonArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function resolveToolPath(rawPath: string, baseDir: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("file://")) {
    try {
      return resolve(fileURLToPath(trimmed));
    } catch {
      return null;
    }
  }
  const expanded = expandHomePath(trimmed);
  return isAbsolute(expanded) ? resolve(expanded) : resolve(baseDir, expanded);
}

function resolveBaseCwd(value: unknown, workspaceRoot: string): string {
  if (typeof value === "string" && value.trim()) {
    const expanded = expandHomePath(value.trim());
    return isAbsolute(expanded) ? resolve(expanded) : resolve(workspaceRoot, expanded);
  }
  return resolve(workspaceRoot);
}

function commandPlan(command: string, cwd: string): ToolLeasePlan | null {
  const intent = classifyCommand(command, cwd);
  if (intent.kind === "read") return null;
  if (intent.kind === "file_write") {
    if (intent.paths.length === 0) {
      return { targets: [{ scope: "workspace" }], reason: intent.reason };
    }
    return {
      targets: intent.paths.map((path) => ({ scope: "file" as const, path })),
      reason: intent.reason,
    };
  }
  return { targets: [{ scope: "workspace" }], reason: intent.reason };
}

/**
 * Decide which write leases a top-level or Code-Mode child tool call must acquire.
 * Returns null when the call is read-only and needs no lease.
 */
export function planToolLease(
  toolName: string,
  args: Record<string, unknown> | undefined,
  workspaceRoot: string,
): ToolLeasePlan | null {
  const a = args ?? {};

  if (toolName === "write_file" || toolName === "edit_file") {
    const rawPath = typeof a.Path === "string" ? a.Path : "";
    const target = rawPath ? resolveToolPath(rawPath, workspaceRoot) : null;
    if (!target) return null;
    return {
      targets: [{ scope: "file", path: target }],
      reason: `${toolName} 写入指定文件`,
    };
  }

  if (toolName === "apply_edits") {
    if (a.dryRun === true) return null;
    const baseCwd = resolveBaseCwd(a.cwd, workspaceRoot);
    const targets: LeaseTarget[] = [];
    const reasons: string[] = [];
    const seen = new Set<string>();
    const addFile = (path: string) => {
      if (seen.has(path)) return;
      seen.add(path);
      targets.push({ scope: "file", path });
    };

    for (const item of parseJsonArray(a.edits)) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rawPath = (item as Record<string, unknown>).path;
      if (typeof rawPath !== "string" || !rawPath.trim()) continue;
      const resolved = resolveToolPath(rawPath, baseCwd);
      if (resolved) addFile(resolved);
    }
    if (targets.length > 0) reasons.push("apply_edits 批量修改目标文件");

    const verify = a.verify;
    let verifyCommand = "";
    let verifyCwd = baseCwd;
    if (typeof verify === "string") {
      verifyCommand = verify.trim();
    } else if (verify && typeof verify === "object" && !Array.isArray(verify)) {
      const obj = verify as Record<string, unknown>;
      if (typeof obj.command === "string") verifyCommand = obj.command.trim();
      if (typeof obj.cwd === "string" && obj.cwd.trim()) {
        verifyCwd = resolveBaseCwd(obj.cwd, baseCwd);
      }
    }
    if (verifyCommand) {
      const verifyIntent = classifyCommand(verifyCommand, verifyCwd);
      if (verifyIntent.kind === "workspace_write") {
        return { targets: [{ scope: "workspace" }], reason: `verify: ${verifyIntent.reason}` };
      }
      if (verifyIntent.kind === "file_write") {
        for (const p of verifyIntent.paths) addFile(p);
        reasons.push(`verify: ${verifyIntent.reason}`);
      }
    }

    if (targets.length === 0) return null;
    return { targets, reason: reasons.join("；") || "apply_edits 写入" };
  }

  if (toolName === "run_command") {
    const command = typeof a.CommandLine === "string" ? a.CommandLine : "";
    if (!command.trim()) return null;
    return commandPlan(command, resolve(workspaceRoot));
  }

  if (toolName === "run_checks") {
    const commands: string[] = [];
    for (const item of parseJsonArray(a.commands)) {
      if (typeof item === "string") commands.push(item);
      else if (item && typeof item === "object" && !Array.isArray(item)) {
        const cmd = (item as Record<string, unknown>).command;
        if (typeof cmd === "string") commands.push(cmd);
      }
    }
    if (commands.length === 0) return null;
    const baseCwd = resolveBaseCwd(a.cwd, workspaceRoot);
    const combined = classifyCommandList(commands, baseCwd);
    if (combined.kind === "read") return null;
    if (combined.kind === "workspace_write") {
      return { targets: [{ scope: "workspace" }], reason: combined.reason };
    }
    if (combined.paths.length === 0) {
      return { targets: [{ scope: "workspace" }], reason: combined.reason };
    }
    return {
      targets: combined.paths.map((path) => ({ scope: "file" as const, path })),
      reason: combined.reason,
    };
  }

  return null;
}
