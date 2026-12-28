import type { StatementSync } from "node:sqlite";
import type { ActivityItem, SessionSummary } from "../types.js";
import { openDatabase, type DatabaseHandle } from "./db/client.js";
import { redactSecrets } from "./sanitize.js";

export interface ActivityCallRecord {
  id: number;
  createdAt: string;
  mcpSessionId: string;
  clientId?: string;
  tool: string;
  argsJson: string;
  outputPreview: string;
  durationMs: number;
  isError: boolean;
}

export interface ActivitySessionSummary {
  mcpSessionId: string;
  callCount: number;
  errorCount: number;
  lastCallAt: string;
}

const MAX_ARGS_CHARS = 8_000;
const MAX_OUTPUT_CHARS = 8_000;

function mapToolIcon(tool: string): string {
  switch (tool) {
    case "save_handoff":
      return "bookmark";
    case "resume_work":
      return "orbit";
    case "run_command":
    case "run_checks":
      return "terminal";
    case "edit_file":
    case "write_file":
    case "apply_edits":
      return "filePen";
    case "read_file":
    case "read_slices":
    case "quick_outline":
    case "batch_search":
      return "fileText";
    case "manage_task":
      return "stop";
    case "execute":
    case "poll_execution":
    case "cancel_execution":
      return "activity";
    default:
      return "activity";
  }
}

function formatLocalTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(11, 19) || "00:00:00";
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function singleLine(text: string, maxLen = 140): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length > maxLen ? `${compact.slice(0, maxLen - 1)}…` : compact;
}

function summarizeActivityText(tool: string, argsJson: string): string {
  let args: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(argsJson);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      args = parsed as Record<string, unknown>;
    }
  } catch {
    return tool;
  }

  if (typeof args.Path === "string" && args.Path) {
    return `${tool} ${singleLine(args.Path, 100)}`;
  }
  if (typeof args.CommandLine === "string" && args.CommandLine) {
    return `${tool} ${singleLine(args.CommandLine, 100)}`;
  }
  if (tool === "manage_task") {
    const action = typeof args.Action === "string" ? args.Action : "";
    const taskId = typeof args.TaskId === "string" ? args.TaskId : "";
    return singleLine(`manage_task ${action} ${taskId}`, 110);
  }
  if (typeof args.task_title === "string" && args.task_title) {
    return `${tool} ${singleLine(args.task_title, 100)}`;
  }
  if (typeof args.title === "string" && args.title) {
    return `${tool} ${singleLine(args.title, 100)}`;
  }
  if (typeof args.cwd === "string" && args.cwd) {
    return `${tool} (${singleLine(args.cwd, 80)})`;
  }
  if (typeof args.code === "string" && args.code) {
    return `${tool} ${singleLine(args.code, 90)}`;
  }
  if (typeof args.execution_id === "string" && args.execution_id) {
    return `${tool} ${singleLine(args.execution_id, 80)}`;
  }
  return tool;
}

function toActivityItem(record: ActivityCallRecord): ActivityItem {
  const isBackgroundLaunch =
    !record.isError
    && record.tool === "run_command"
    && record.outputPreview.startsWith("Tool is running as a background task");
  const state: ActivityItem["state"] = record.isError
    ? "warn"
    : isBackgroundLaunch
      ? "run"
      : "ok";
  const detailSource = record.outputPreview.trim() || record.argsJson;
  const item: ActivityItem = {
    id: String(record.id),
    time: formatLocalTime(record.createdAt),
    createdAt: record.createdAt,
    tool: record.tool,
    icon: mapToolIcon(record.tool),
    session: record.mcpSessionId,
    text: summarizeActivityText(record.tool, record.argsJson),
    state,
    meta: `${record.durationMs}ms`,
    detail: detailSource.slice(0, 600),
    durationMs: record.durationMs,
    isError: record.isError,
  };
  if (record.clientId) {
    item.clientId = record.clientId;
  }
  return item;
}

export class ActivityStore {
  private readonly database: DatabaseHandle;
  private readonly insertStmt: StatementSync;
  private readonly pruneStmt: StatementSync;
  private readonly listSessionsStmt: StatementSync;
  private readonly listSessionSummariesStmt: StatementSync;
  private readonly listCallsBySessionStmt: StatementSync;
  private readonly listCallsAllStmt: StatementSync;
  private insertCount = 0;

  constructor(
    stateDir: string,
    private readonly maxCalls = 500,
  ) {
    this.database = openDatabase(stateDir);
    this.insertStmt = this.database.sqlite.prepare(
      `insert into mcp_activity_calls
        (created_at, mcp_session_id, client_id, tool, args_json, output_preview, duration_ms, is_error)
       values (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.pruneStmt = this.database.sqlite.prepare(
      `delete from mcp_activity_calls
       where id < (
         select id from mcp_activity_calls order by id desc limit 1 offset ?
       )`,
    );
    this.listSessionsStmt = this.database.sqlite.prepare(
      `select
         mcp_session_id,
         count(*) as call_count,
         sum(is_error) as error_count,
         max(created_at) as last_call_at
       from mcp_activity_calls
       group by mcp_session_id
       order by last_call_at desc`,
    );
    this.listSessionSummariesStmt = this.database.sqlite.prepare(
      `select
         c1.mcp_session_id,
         coalesce(
           (select c2.client_id
            from mcp_activity_calls c2
            where c2.mcp_session_id = c1.mcp_session_id
              and c2.client_id is not null
              and c2.client_id != ''
            order by c2.id desc
            limit 1),
           ''
         ) as client_id,
         count(*) as calls,
         sum(c1.is_error) as errors,
         max(c1.created_at) as last_at
       from mcp_activity_calls c1
       group by c1.mcp_session_id
       order by last_at desc
       limit 20`,
    );
    this.listCallsBySessionStmt = this.database.sqlite.prepare(
      `select id, created_at, mcp_session_id, client_id, tool, args_json, output_preview, duration_ms, is_error
       from mcp_activity_calls
       where mcp_session_id = ?
       order by id desc
       limit ?`,
    );
    this.listCallsAllStmt = this.database.sqlite.prepare(
      `select id, created_at, mcp_session_id, client_id, tool, args_json, output_preview, duration_ms, is_error
       from mcp_activity_calls
       order by id desc
       limit ?`,
    );
  }

  recordCall(entry: {
    mcpSessionId: string | undefined;
    clientId?: string;
    tool: string;
    args: Record<string, unknown> | undefined;
    outputText: string;
    durationMs: number;
    isError: boolean;
  }): ActivityItem {
    const sessionId = entry.mcpSessionId?.trim() || "stateless";
    const clientId = entry.clientId?.trim() || null;
    const createdAt = new Date().toISOString();
    let argsJson = "{}";
    try {
      argsJson = redactSecrets(JSON.stringify(entry.args ?? {})).slice(0, MAX_ARGS_CHARS);
    } catch {
      argsJson = "{}";
    }
    const outputPreview = redactSecrets(entry.outputText).slice(0, MAX_OUTPUT_CHARS);
    const durationMs = Math.max(0, Math.round(entry.durationMs));

    const result = this.insertStmt.run(
      createdAt,
      sessionId,
      clientId,
      entry.tool,
      argsJson,
      outputPreview,
      durationMs,
      entry.isError ? 1 : 0,
    );

    // Keep table bounded to maxCalls rows without scanning on every single call
    this.insertCount += 1;
    const pruneEvery = Math.max(1, Math.min(50, Math.floor(this.maxCalls / 4)));
    if (this.insertCount % pruneEvery === 0) {
      this.pruneStmt.run(Math.max(0, this.maxCalls - 1));
    }

    return toActivityItem({
      id: Number(result.lastInsertRowid),
      createdAt,
      mcpSessionId: sessionId,
      ...(clientId ? { clientId } : {}),
      tool: entry.tool,
      argsJson,
      outputPreview,
      durationMs,
      isError: entry.isError,
    });
  }

  listSessions(): ActivitySessionSummary[] {
    const rows = this.listSessionsStmt.all() as Array<{
      mcp_session_id: string;
      call_count: number;
      error_count: number | null;
      last_call_at: string;
    }>;

    return rows.map((r) => ({
      mcpSessionId: r.mcp_session_id,
      callCount: Number(r.call_count),
      errorCount: Number(r.error_count ?? 0),
      lastCallAt: r.last_call_at,
    }));
  }

  getSessionSummaries(
    clientAliases: Record<string, string>,
    activeSessionIds: Set<string>,
  ): SessionSummary[] {
    const rows = this.listSessionSummariesStmt.all() as Array<{
      mcp_session_id: string;
      client_id: string;
      calls: number;
      errors: number | null;
      last_at: string;
    }>;

    return rows.map((r) => {
      const sessionId = String(r.mcp_session_id);
      const clientId = String(r.client_id ?? "");
      const clientAlias = (clientId && clientAliases[clientId]) ? clientAliases[clientId]! : clientId;
      return {
        sessionId,
        clientId,
        clientAlias,
        calls: Number(r.calls),
        errors: Number(r.errors ?? 0),
        lastAt: String(r.last_at),
        active: activeSessionIds.has(sessionId),
      };
    });
  }

  listCalls(options: { mcpSessionId?: string; limit?: number } = {}): ActivityCallRecord[] {
    const limit = Math.max(1, Math.min(options.limit ?? 100, 500));
    const rows = options.mcpSessionId
      ? (this.listCallsBySessionStmt.all(options.mcpSessionId, limit) as Array<Record<string, unknown>>)
      : (this.listCallsAllStmt.all(limit) as Array<Record<string, unknown>>);

    return rows.map((r) => ({
      id: Number(r.id),
      createdAt: String(r.created_at),
      mcpSessionId: String(r.mcp_session_id),
      ...(r.client_id != null && String(r.client_id) !== "" ? { clientId: String(r.client_id) } : {}),
      tool: String(r.tool),
      argsJson: String(r.args_json),
      outputPreview: String(r.output_preview),
      durationMs: Number(r.duration_ms),
      isError: Number(r.is_error) !== 0,
    }));
  }

  toActivityItems(limit = 100): ActivityItem[] {
    return this.listCalls({ limit }).map(toActivityItem);
  }

  close(): void {
    this.database.close();
  }
}
