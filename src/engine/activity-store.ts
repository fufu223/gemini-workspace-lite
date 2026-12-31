import { randomUUID } from "node:crypto";
import type { StatementSync } from "node:sqlite";
import type { ActivityItem, ActivityMeta, SessionSummary, ThreadSummary } from "../types.js";
import { buildActivityMeta, extractIntent, extractUserPrompt, parseActivityMeta } from "./activity-meta.js";
import { singleLine, stripCommandBoilerplate } from "./command-text.js";
import { openDatabase, type DatabaseHandle } from "./db/client.js";
import { redactObject, redactSecrets } from "./sanitize.js";

export { stripCommandBoilerplate };

/** Upper bound of activity history exposed to the console (matches the UI's DOM cap). */
export const ACTIVITY_HISTORY_LIMIT = 300;
const UNASSIGNED_CLIENT_KEY = "__unassigned__";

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
  callId?: string;
  parentCallId?: string;
  threadId?: string;
  userPrompt?: string;
  intent?: string;
  metaJson?: string;
}

export interface ClientActivityStatRecord {
  clientId: string;
  calls: number;
  errors: number;
  lastAt: string;
  lastTool: string;
  lastText: string;
}

export interface ActivitySessionSummary {
  mcpSessionId: string;
  callCount: number;
  errorCount: number;
  lastCallAt: string;
}

export const MAX_ARGS_CHARS = 8_000;
const MAX_OUTPUT_CHARS = 8_000;
const ARG_VALUE_PREVIEW_CHARS = 240;
const ARG_VALUE_MIN_PREVIEW_CHARS = 24;

/** Short metadata/summary fields that should survive argument truncation whenever possible. */
const PRIORITY_ARG_KEYS = new Set([
  "Path",
  "toolSummary",
  "CommandLine",
  "Action",
  "TaskId",
  "task_title",
  "title",
  "cwd",
  "execution_id",
  "Overwrite",
  "Append",
  "intent",
  "user_prompt",
  "thread_id",
]);

function truncationMarker(omitted: number): string {
  return `…[truncated ${omitted} chars]`;
}

function truncateArgString(text: string, keepChars: number): string {
  const keep = Math.max(0, Math.floor(keepChars));
  if (text.length <= keep) return text;
  const marker = truncationMarker(text.length - keep);
  if (text.length <= keep + marker.length + 8) return text;
  return `${text.slice(0, keep)}${marker}`;
}

function shrinkArgValue(value: unknown, keepChars: number): unknown {
  if (typeof value === "string") {
    return truncateArgString(value, keepChars);
  }
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return "[unserializable]";
  }
  if (serialized === undefined || serialized.length <= keepChars) return value;
  return truncateArgString(serialized, keepChars);
}

function shrinkStringFurther(text: string): string {
  const keep = Math.max(0, Math.floor(text.length / 2) - 20);
  if (keep > 0) {
    const next = `${text.slice(0, keep)}${truncationMarker(text.length - keep)}`;
    if (next.length < text.length) return next;
  }
  return truncationMarker(text.length);
}

/**
 * Serialize tool arguments for storage: always valid JSON, redacted, and <= MAX_ARGS_CHARS.
 * Short metadata fields (Path / toolSummary / CommandLine / ...) are kept intact; oversized
 * body values (Content / code / edits / ...) are truncated at value level with an omitted-length
 * marker, so a huge leading `Content` can never push `Path` out of the stored JSON.
 */
export function serializeArgsForStorage(args: Record<string, unknown> | undefined): string {
  let redacted: Record<string, unknown>;
  try {
    const sanitized = redactObject(args ?? {});
    redacted = sanitized && typeof sanitized === "object" && !Array.isArray(sanitized)
      ? (sanitized as Record<string, unknown>)
      : {};
  } catch {
    return "{}";
  }
  const entries = Object.entries(redacted);
  if (entries.length === 0) return "{}";

  // Fast path: small args keep their exact shape.
  try {
    const full = JSON.stringify(redacted);
    if (typeof full === "string" && full.length <= MAX_ARGS_CHARS) return full;
  } catch {
    // Fall through to the structured shrinker below.
  }

  // 1) Value-level previews: priority metadata stays intact (bounded later only if still too big);
  //    every other value is capped to a compact preview with an explicit omitted-length marker.
  const working = new Map<string, unknown>();
  for (const [key, value] of entries) {
    if (PRIORITY_ARG_KEYS.has(key)) {
      working.set(key, value);
    } else {
      working.set(key, shrinkArgValue(value, ARG_VALUE_PREVIEW_CHARS));
    }
  }
  // Priority keys come first so they survive any later structural trimming.
  const order = [
    ...entries.map(([key]) => key).filter((key) => PRIORITY_ARG_KEYS.has(key)),
    ...entries.map(([key]) => key).filter((key) => !PRIORITY_ARG_KEYS.has(key)),
  ];
  const build = (): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const key of order) {
      if (working.has(key)) out[key] = working.get(key);
    }
    return out;
  };
  const lengthOf = (obj: Record<string, unknown>): number => {
    try {
      return JSON.stringify(obj).length;
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  };

  let obj = build();
  // 2) Still too large (e.g. an enormous CommandLine or hundreds of keys): repeatedly halve the
  //    largest shrinkable value (non-priority values first), then drop trailing keys as a last resort.
  let guard = 0;
  while (lengthOf(obj) > MAX_ARGS_CHARS && guard < 400) {
    guard += 1;
    let bestKey = "";
    let bestLen = 0;
    let bestPriority = false;
    for (const [key, value] of Object.entries(obj)) {
      let len = 0;
      if (typeof value === "string") {
        len = value.length;
      } else {
        try {
          len = JSON.stringify(value)?.length ?? 0;
        } catch {
          len = Number.POSITIVE_INFINITY;
        }
      }
      if (len <= ARG_VALUE_MIN_PREVIEW_CHARS) continue;
      const isPriority = PRIORITY_ARG_KEYS.has(key);
      const better = bestKey === ""
        ? true
        : (!isPriority && bestPriority) || (isPriority === bestPriority && len > bestLen);
      if (better) {
        bestKey = key;
        bestLen = len;
        bestPriority = isPriority;
      }
    }
    if (bestKey) {
      const cur = obj[bestKey];
      working.set(bestKey, typeof cur === "string" ? shrinkStringFurther(cur) : shrinkArgValue(cur, Math.max(ARG_VALUE_MIN_PREVIEW_CHARS, Math.floor(bestLen / 2) - 20)));
      obj = build();
      continue;
    }
    // Nothing shrinkable left: drop the last non-priority key, then the last remaining key.
    const dropOrder = [...order].reverse();
    const dropKey = dropOrder.find((k) => working.has(k) && !PRIORITY_ARG_KEYS.has(k))
      ?? dropOrder.find((k) => working.has(k));
    if (!dropKey) break;
    working.delete(dropKey);
    obj = build();
  }
  const result = build();
  try {
    const finalJson = JSON.stringify(result);
    if (typeof finalJson === "string" && finalJson.length <= MAX_ARGS_CHARS) return finalJson;
  } catch {
    // Fall through to the minimal JSON below.
  }
  // Last-resort guarantee: valid JSON <= MAX_ARGS_CHARS that still keeps as many priority fields as fit.
  const minimal: Record<string, unknown> = {};
  const fits = (candidate: Record<string, unknown>): boolean => {
    try {
      return JSON.stringify(candidate).length <= MAX_ARGS_CHARS;
    } catch {
      return false;
    }
  };
  for (const key of order) {
    if (!PRIORITY_ARG_KEYS.has(key) || !working.has(key)) continue;
    const value = shrinkArgValue(working.get(key), ARG_VALUE_PREVIEW_CHARS);
    const candidate = { ...minimal, [key]: value };
    if (fits(candidate)) minimal[key] = value;
  }
  try {
    const minimalJson = JSON.stringify(minimal);
    if (typeof minimalJson === "string" && minimalJson.length <= MAX_ARGS_CHARS) return minimalJson;
  } catch {
    // Ignore and fall back to an empty object below.
  }
  return "{}";
}

export function mapToolIcon(tool: string): string {
  switch (tool) {
    case "save_handoff":
    case "update_plan":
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
    case "status":
    case "cancel":
      return "activity";
    default:
      return "activity";
  }
}

export function formatLocalTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(11, 19) || "00:00:00";
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

const FALLBACK_ARG_STRING_KEYS = [
  "toolSummary",
  "Path",
  "CommandLine",
  "Action",
  "TaskId",
  "task_title",
  "title",
  "cwd",
  "execution_id",
] as const;

/**
 * Parse stored args JSON. Historical rows may contain hard-truncated (invalid) JSON, so on parse
 * failure salvage leading short string fields (toolSummary / Path / CommandLine / ...) instead of
 * giving up and showing only the bare tool name.
 */
function parseArgsForSummary(argsJson: string): Record<string, unknown> | null {
  if (!argsJson) return null;
  try {
    const parsed: unknown = JSON.parse(argsJson);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    const salvaged: Record<string, unknown> = {};
    let found = false;
    for (const key of FALLBACK_ARG_STRING_KEYS) {
      const re = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`);
      const match = argsJson.match(re);
      if (!match) continue;
      let value = match[1] ?? "";
      try {
        value = JSON.parse(`"${value}"`) as string;
      } catch {
        // Keep the raw captured text when the escape sequence itself was cut off.
      }
      if (typeof value === "string" && value) {
        salvaged[key] = value;
        found = true;
      }
    }
    return found ? salvaged : null;
  }
}

/** One-line description of what a tool call is doing, preferring the model-supplied `toolSummary`. */
export function summarizeActionDetail(tool: string, argsJson: string): string {
  const args = parseArgsForSummary(argsJson);
  if (!args) return "";
  if (typeof args.toolSummary === "string" && args.toolSummary.trim()) {
    return singleLine(args.toolSummary, 90);
  }
  const full = summarizeActivityText(tool, argsJson);
  return full.startsWith(`${tool} `) ? full.slice(tool.length + 1) : full;
}

/** Short human-readable session tag derived from the server-generated session UUID. */
export function shortSessionId(sessionId: string): string {
  const s = sessionId.trim();
  if (!s || s === "stateless") return "";
  return s.slice(0, 4);
}

/** Display name for a session: manual alias > "会话 N · 短ID" > "会话 · 短ID" (or 无会话 ID). */
export function buildSessionLabel(
  sessionId: string,
  alias?: string,
  ordinal?: number,
): { label: string; labelSource: "manual" | "auto" } {
  const clean = (alias ?? "").trim();
  if (clean) return { label: clean, labelSource: "manual" };
  if (!sessionId || sessionId === "stateless") return { label: "无会话 ID", labelSource: "auto" };
  const short = shortSessionId(sessionId);
  return {
    label: ordinal ? `会话 ${ordinal} · ${short}` : `会话 · ${short}`,
    labelSource: "auto",
  };
}

export function summarizeActivityText(tool: string, argsJson: string): string {
  const args = parseArgsForSummary(argsJson);
  if (!args) return tool;

  if (typeof args.Path === "string" && args.Path) {
    return `${tool} ${singleLine(args.Path, 100)}`;
  }
  if (typeof args.CommandLine === "string" && args.CommandLine) {
    const cleaned = stripCommandBoilerplate(args.CommandLine) || args.CommandLine;
    return `${tool} ${singleLine(cleaned, 110)}`;
  }
  if (tool === "read_slices" || tool === "quick_outline") {
    const meta = buildActivityMeta(tool, args, "", false);
    if (meta.kind === "read") {
      const list = meta.paths ?? (meta.path ? [meta.path] : []);
      if (list.length === 1) return singleLine(list[0]!, 100);
      if (list.length > 1) return singleLine(`${list[0]!} 等 ${list.length} 个文件`, 100);
    }
  }
  if (tool === "batch_search") {
    const meta = buildActivityMeta(tool, args, "", false);
    if (meta.kind === "search" && meta.queries.length > 0) {
      const joined = meta.queries.map((q) => q.pattern).filter(Boolean).slice(0, 3).join(" · ");
      if (joined) return singleLine(joined, 100);
    }
  }
  if (tool === "apply_edits") {
    const meta = buildActivityMeta(tool, args, "", false);
    if (meta.kind === "edit" && meta.files.length > 0) {
      const first = meta.files[0]!.path;
      return singleLine(meta.files.length > 1 ? `${first} 等 ${meta.files.length} 个文件` : first, 100);
    }
  }
  if (tool === "run_checks") {
    const meta = buildActivityMeta(tool, args, "", false);
    if (meta.kind === "shell" && meta.summary) {
      return singleLine(meta.summary, 100);
    }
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

function toActivityItem(record: ActivityCallRecord, alias?: string): ActivityItem {
  const isBackgroundLaunch =
    !record.isError
    && record.tool === "run_command"
    && record.outputPreview.startsWith("Tool is running as a background task");
  const state: ActivityItem["state"] = record.isError
    ? "warn"
    : isBackgroundLaunch
      ? "run"
      : "ok";
  const parsedArgs = parseArgsForSummary(record.argsJson) ?? {};
  const intent = (record.intent ?? "").trim() || extractIntent(parsedArgs);
  const userPrompt = (record.userPrompt ?? "").trim() || extractUserPrompt(parsedArgs);
  const meta: ActivityMeta = parseActivityMeta(
    record.metaJson ?? null,
    record.tool,
    parsedArgs,
    record.outputPreview,
    record.isError,
  );
  const argsPreview = redactSecrets(record.argsJson).slice(0, 4_000);
  const outputPreview = redactSecrets(record.outputPreview).slice(0, MAX_OUTPUT_CHARS);
  const detailSource = outputPreview.trim() || argsPreview;
  const item: ActivityItem = {
    id: String(record.id),
    callId: record.callId?.trim() || String(record.id),
    ...(record.parentCallId?.trim() ? { parentCallId: record.parentCallId.trim() } : {}),
    ...(record.threadId?.trim() ? { threadId: record.threadId.trim() } : {}),
    ...(userPrompt ? { userPrompt } : {}),
    ...(intent ? { intent } : {}),
    time: formatLocalTime(record.createdAt),
    createdAt: record.createdAt,
    tool: record.tool,
    icon: mapToolIcon(record.tool),
    session: record.mcpSessionId,
    text: summarizeActivityText(record.tool, record.argsJson),
    state,
    meta,
    detail: detailSource.slice(0, 600),
    argsPreview,
    outputPreview,
    durationMs: record.durationMs,
    isError: record.isError,
  };
  if (record.clientId) {
    item.clientId = record.clientId;
    const cleanAlias = (alias ?? "").trim();
    if (cleanAlias && cleanAlias !== record.clientId) {
      item.clientAlias = cleanAlias;
    }
  }
  return item;
}

/** Build an ActivityItem from a raw `mcp_activity_calls` row (used for stopped-workspace snapshots). */
export function activityItemFromRow(
  row: Record<string, unknown>,
  clientAliases?: Record<string, string>,
): ActivityItem {
  const createdAt = String(row.created_at ?? "");
  const clientId = row.client_id != null && String(row.client_id) !== "" ? String(row.client_id) : "";
  return toActivityItem(
    {
      id: Number(row.id ?? 0),
      createdAt,
      mcpSessionId: String(row.mcp_session_id ?? "stateless"),
      ...(clientId ? { clientId } : {}),
      tool: String(row.tool ?? ""),
      argsJson: String(row.args_json ?? "{}"),
      outputPreview: String(row.output_preview ?? ""),
      durationMs: Number(row.duration_ms ?? 0),
      isError: Number(row.is_error ?? 0) !== 0,
      ...(row.call_id != null && String(row.call_id) !== "" ? { callId: String(row.call_id) } : {}),
      ...(row.parent_call_id != null && String(row.parent_call_id) !== "" ? { parentCallId: String(row.parent_call_id) } : {}),
      ...(row.thread_id != null && String(row.thread_id) !== "" ? { threadId: String(row.thread_id) } : {}),
      ...(row.user_prompt != null && String(row.user_prompt) !== "" ? { userPrompt: String(row.user_prompt) } : {}),
      ...(row.intent != null && String(row.intent) !== "" ? { intent: String(row.intent) } : {}),
      ...(row.meta_json != null && String(row.meta_json) !== "" ? { metaJson: String(row.meta_json) } : {}),
    },
    clientId ? clientAliases?.[clientId] : undefined,
  );
}

export class ActivityStore {
  private readonly database: DatabaseHandle;
  private readonly insertStmt: StatementSync;
  private readonly pruneStmt: StatementSync;
  private readonly listSessionsStmt: StatementSync;
  private readonly listSessionSummariesStmt: StatementSync;
  private readonly listCallsBySessionStmt: StatementSync;
  private readonly listCallsAllStmt: StatementSync;
  private readonly countStmt: StatementSync;
  private readonly listClientStatsStmt: StatementSync;
  private readonly getActiveThreadByClientStmt: StatementSync;
  private readonly getThreadByIdStmt: StatementSync;
  private readonly insertThreadStmt: StatementSync;
  private readonly touchThreadStmt: StatementSync;
  private readonly touchThreadWithTitleStmt: StatementSync;
  private readonly archiveActiveThreadsStmt: StatementSync;
  private readonly renameThreadStmt: StatementSync;
  private readonly listThreadsStmt: StatementSync;
  private insertCount = 0;

  constructor(
    stateDir: string,
    private readonly maxCalls = 500,
  ) {
    this.database = openDatabase(stateDir);
    this.insertStmt = this.database.sqlite.prepare(
      `insert into mcp_activity_calls
        (created_at, mcp_session_id, client_id, tool, args_json, output_preview, duration_ms, is_error,
         call_id, parent_call_id, intent, meta_json, thread_id, user_prompt)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
         max(c1.created_at) as last_at,
         coalesce(
           (select c3.tool
            from mcp_activity_calls c3
            where c3.mcp_session_id = c1.mcp_session_id
            order by c3.id desc
            limit 1),
           ''
         ) as last_tool,
         coalesce(
           (select c3.args_json
            from mcp_activity_calls c3
            where c3.mcp_session_id = c1.mcp_session_id
            order by c3.id desc
            limit 1),
           '{}'
         ) as last_args
       from mcp_activity_calls c1
       group by c1.mcp_session_id
       order by last_at desc
       limit 30`,
    );
    this.listCallsBySessionStmt = this.database.sqlite.prepare(
      `select id, created_at, mcp_session_id, client_id, tool, args_json, output_preview, duration_ms, is_error,
              call_id, parent_call_id, intent, meta_json, thread_id, user_prompt
       from mcp_activity_calls
       where mcp_session_id = ?
       order by id desc
       limit ?`,
    );
    this.listCallsAllStmt = this.database.sqlite.prepare(
      `select id, created_at, mcp_session_id, client_id, tool, args_json, output_preview, duration_ms, is_error,
              call_id, parent_call_id, intent, meta_json, thread_id, user_prompt
       from mcp_activity_calls
       order by id desc
       limit ?`,
    );
    this.countStmt = this.database.sqlite.prepare(`select count(*) as n from mcp_activity_calls`);
    this.listClientStatsStmt = this.database.sqlite.prepare(
      `select
         g.client_id,
         g.calls,
         g.errors,
         g.last_at,
         coalesce(
           (select c2.tool from mcp_activity_calls c2
            where c2.client_id = g.client_id
            order by c2.id desc limit 1),
           ''
         ) as last_tool,
         coalesce(
           (select c2.args_json from mcp_activity_calls c2
            where c2.client_id = g.client_id
            order by c2.id desc limit 1),
           '{}'
         ) as last_args
       from (
         select client_id, count(*) as calls, sum(is_error) as errors, max(created_at) as last_at
         from mcp_activity_calls
         where client_id is not null and client_id != ''
         group by client_id
       ) g
       order by g.last_at desc`,
    );
    this.getActiveThreadByClientStmt = this.database.sqlite.prepare(
      `select id, client_id, title, status, created_at, updated_at
       from lite_threads
       where client_id = ? and status = 'active'
       order by updated_at desc
       limit 1`,
    );
    this.getThreadByIdStmt = this.database.sqlite.prepare(
      `select id, client_id, title, status, created_at, updated_at
       from lite_threads
       where id = ?`,
    );
    this.insertThreadStmt = this.database.sqlite.prepare(
      `insert into lite_threads (id, client_id, title, status, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?)`,
    );
    this.touchThreadStmt = this.database.sqlite.prepare(
      `update lite_threads set updated_at = ? where id = ?`,
    );
    this.touchThreadWithTitleStmt = this.database.sqlite.prepare(
      `update lite_threads
       set updated_at = ?,
           title = case when trim(title) = '' then ? else title end
       where id = ?`,
    );
    this.archiveActiveThreadsStmt = this.database.sqlite.prepare(
      `update lite_threads set status = 'archived' where client_id = ? and status = 'active'`,
    );
    this.renameThreadStmt = this.database.sqlite.prepare(
      `update lite_threads set title = ? where id = ?`,
    );
    this.listThreadsStmt = this.database.sqlite.prepare(
      `select id, client_id, title, status, created_at, updated_at
       from lite_threads
       order by case when status = 'active' then 0 else 1 end, updated_at desc
       limit 60`,
    );
    this.backfillLegacyThreads();
  }

  private normalizeClientKey(clientId?: string): string {
    const trimmed = (clientId ?? "").trim();
    return trimmed || UNASSIGNED_CLIENT_KEY;
  }

  private backfillLegacyThreads(): void {
    const hasMissing = this.database.sqlite
      .prepare("select 1 from mcp_activity_calls where thread_id is null or thread_id = '' limit 1")
      .get();
    if (!hasMissing) return;

    const groups = this.database.sqlite
      .prepare(
        `select coalesce(nullif(trim(client_id), ''), ?) as ck,
                min(created_at) as first_at,
                max(created_at) as last_at
         from mcp_activity_calls
         where thread_id is null or thread_id = ''
         group by ck`,
      )
      .all(UNASSIGNED_CLIENT_KEY) as Array<{ ck: string; first_at: string; last_at: string }>;

    const updateUnassigned = this.database.sqlite.prepare(
      `update mcp_activity_calls
       set thread_id = ?
       where (thread_id is null or thread_id = '')
         and coalesce(nullif(trim(client_id), ''), ?) = ?`,
    );

    const nowIso = new Date().toISOString();
    for (const group of groups) {
      const existing = this.getActiveThreadByClientStmt.get(group.ck) as { id?: string } | undefined;
      let threadId = existing?.id;
      if (!threadId) {
        threadId = `thr_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
        this.insertThreadStmt.run(
          threadId,
          group.ck,
          "",
          "active",
          group.first_at || nowIso,
          group.last_at || nowIso,
        );
      }
      updateUnassigned.run(threadId, UNASSIGNED_CLIENT_KEY, group.ck);
    }
  }

  private toThreadSummary(
    row: { id: string; client_id: string; title: string; status: string; created_at: string; updated_at: string },
    runningThreadIds?: ReadonlySet<string>,
  ): ThreadSummary {
    const id = String(row.id);
    const clientId = row.client_id === UNASSIGNED_CLIENT_KEY ? "" : String(row.client_id ?? "");
    return {
      id,
      clientId,
      title: String(row.title ?? ""),
      status: row.status === "archived" ? "archived" : "active",
      createdAt: String(row.created_at ?? ""),
      updatedAt: String(row.updated_at ?? ""),
      running: Boolean(runningThreadIds?.has(id)),
    };
  }

  /**
   * Resolve the persistent logical conversation thread for an account.
   * Unlike MCP transport sessions (which rotate across cloud connection pools),
   * an account stays on its active logical thread indefinitely until the user
   * explicitly starts a new thread or passes an explicit `threadId`.
   */
  resolveOrCreateThread(
    clientId?: string,
    options: { explicitThreadId?: string; defaultTitle?: string; at?: string } = {},
  ): string {
    const clientKey = this.normalizeClientKey(clientId);
    const nowIso = options.at || new Date().toISOString();
    const cleanTitle = (options.defaultTitle ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);

    const explicit = (options.explicitThreadId ?? "").trim();
    if (explicit) {
      const hit = this.getThreadByIdStmt.get(explicit) as { id?: string } | undefined;
      if (hit?.id) {
        if (cleanTitle) this.touchThreadWithTitleStmt.run(nowIso, cleanTitle, hit.id);
        else this.touchThreadStmt.run(nowIso, hit.id);
        return hit.id;
      }
      this.insertThreadStmt.run(explicit, clientKey, cleanTitle, "active", nowIso, nowIso);
      return explicit;
    }

    const active = this.getActiveThreadByClientStmt.get(clientKey) as { id?: string } | undefined;
    if (active?.id) {
      if (cleanTitle) this.touchThreadWithTitleStmt.run(nowIso, cleanTitle, active.id);
      else this.touchThreadStmt.run(nowIso, active.id);
      return active.id;
    }

    const newId = `thr_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    this.insertThreadStmt.run(newId, clientKey, cleanTitle, "active", nowIso, nowIso);
    return newId;
  }

  /** Start a fresh logical conversation thread for an account, archiving its previous active thread. */
  createNewThread(clientId: string, title = ""): ThreadSummary {
    const clientKey = this.normalizeClientKey(clientId);
    const cleanTitle = title.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
    const nowIso = new Date().toISOString();
    const newId = `thr_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    this.archiveActiveThreadsStmt.run(clientKey);
    this.insertThreadStmt.run(newId, clientKey, cleanTitle, "active", nowIso, nowIso);
    return {
      id: newId,
      clientId: clientKey === UNASSIGNED_CLIENT_KEY ? "" : clientKey,
      title: cleanTitle,
      status: "active",
      createdAt: nowIso,
      updatedAt: nowIso,
      running: false,
    };
  }

  renameThread(threadId: string, title: string, runningThreadIds?: ReadonlySet<string>): ThreadSummary | null {
    const id = threadId.trim();
    if (!id) return null;
    const existing = this.getThreadByIdStmt.get(id) as
      | { id: string; client_id: string; title: string; status: string; created_at: string; updated_at: string }
      | undefined;
    if (!existing) return null;
    const cleanTitle = title.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
    this.renameThreadStmt.run(cleanTitle, id);
    return this.toThreadSummary({ ...existing, title: cleanTitle }, runningThreadIds);
  }

  listThreads(runningThreadIds?: ReadonlySet<string>): ThreadSummary[] {
    const rows = this.listThreadsStmt.all() as Array<{
      id: string;
      client_id: string;
      title: string;
      status: string;
      created_at: string;
      updated_at: string;
    }>;
    return rows.map((row) => this.toThreadSummary(row, runningThreadIds));
  }

  recordCall(entry: {
    mcpSessionId: string | undefined;
    clientId?: string;
    clientAlias?: string;
    tool: string;
    args: Record<string, unknown> | undefined;
    outputText: string;
    durationMs: number;
    isError: boolean;
    callId?: string;
    parentCallId?: string;
    threadId?: string;
    userPrompt?: string;
    intent?: string;
  }): ActivityItem {
    const sessionId = entry.mcpSessionId?.trim() || "stateless";
    const clientId = entry.clientId?.trim() || null;
    const createdAt = new Date().toISOString();
    const argsJson = serializeArgsForStorage(entry.args);
    const outputPreview = redactSecrets(entry.outputText).slice(0, MAX_OUTPUT_CHARS);
    const durationMs = Math.max(0, Math.round(entry.durationMs));
    const callId = entry.callId?.trim() || randomUUID();
    const parentCallId = entry.parentCallId?.trim() || null;
    const intent = (entry.intent ?? "").trim() || extractIntent(entry.args) || null;
    const userPrompt = (entry.userPrompt ?? "").trim() || extractUserPrompt(entry.args) || null;
    const threadId = this.resolveOrCreateThread(clientId ?? undefined, {
      ...(entry.threadId?.trim() ? { explicitThreadId: entry.threadId.trim() } : {}),
      ...(userPrompt ? { defaultTitle: userPrompt } : {}),
      at: createdAt,
    });
    const meta = buildActivityMeta(entry.tool, entry.args, entry.outputText, entry.isError);
    const metaJson = JSON.stringify(meta);

    const result = this.insertStmt.run(
      createdAt,
      sessionId,
      clientId,
      entry.tool,
      argsJson,
      outputPreview,
      durationMs,
      entry.isError ? 1 : 0,
      callId,
      parentCallId,
      intent,
      metaJson,
      threadId,
      userPrompt,
    );

    // Keep table bounded to maxCalls rows without scanning on every single call
    this.insertCount += 1;
    const pruneEvery = Math.max(1, Math.min(50, Math.floor(this.maxCalls / 4)));
    if (this.insertCount % pruneEvery === 0) {
      this.pruneStmt.run(Math.max(0, this.maxCalls - 1));
    }

    return toActivityItem(
      {
        id: Number(result.lastInsertRowid),
        createdAt,
        mcpSessionId: sessionId,
        ...(clientId ? { clientId } : {}),
        tool: entry.tool,
        argsJson,
        outputPreview,
        durationMs,
        isError: entry.isError,
        callId,
        ...(parentCallId ? { parentCallId } : {}),
        threadId,
        ...(userPrompt ? { userPrompt } : {}),
        ...(intent ? { intent } : {}),
        metaJson,
      },
      entry.clientAlias,
    );
  }

  /** Per-account aggregate of historical activity (used by the account dashboard). */
  getClientStats(): ClientActivityStatRecord[] {
    const rows = this.listClientStatsStmt.all() as Array<{
      client_id: string;
      calls: number;
      errors: number | null;
      last_at: string;
      last_tool: string;
      last_args: string;
    }>;
    return rows.map((row) => {
      const lastTool = String(row.last_tool ?? "");
      return {
        clientId: String(row.client_id ?? ""),
        calls: Number(row.calls ?? 0),
        errors: Number(row.errors ?? 0),
        lastAt: String(row.last_at ?? ""),
        lastTool,
        lastText: lastTool ? summarizeActionDetail(lastTool, String(row.last_args ?? "{}")) : "",
      };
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
    sessionAliases: Record<string, string> = {},
  ): SessionSummary[] {
    const rows = this.listSessionSummariesStmt.all() as Array<{
      mcp_session_id: string;
      client_id: string;
      calls: number;
      errors: number | null;
      last_at: string;
      last_tool: string;
      last_args: string;
    }>;

    return rows.map((r) => {
      const sessionId = String(r.mcp_session_id);
      const clientId = String(r.client_id ?? "");
      const clientAlias = (clientId && clientAliases[clientId]) ? clientAliases[clientId]! : clientId;
      const lastTool = String(r.last_tool ?? "");
      const lastText = lastTool ? summarizeActionDetail(lastTool, String(r.last_args ?? "{}")) : "";
      const { label, labelSource } = buildSessionLabel(sessionId, sessionAliases[sessionId]);
      const active = activeSessionIds.has(sessionId);
      return {
        sessionId,
        clientId,
        clientAlias,
        calls: Number(r.calls),
        errors: Number(r.errors ?? 0),
        lastAt: String(r.last_at),
        active,
        label,
        labelSource,
        status: active ? "connected" : "idle",
        inFlight: 0,
        currentTools: [],
        lastTool,
        lastText,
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
      ...(r.call_id != null && String(r.call_id) !== "" ? { callId: String(r.call_id) } : {}),
      ...(r.parent_call_id != null && String(r.parent_call_id) !== "" ? { parentCallId: String(r.parent_call_id) } : {}),
      ...(r.thread_id != null && String(r.thread_id) !== "" ? { threadId: String(r.thread_id) } : {}),
      ...(r.user_prompt != null && String(r.user_prompt) !== "" ? { userPrompt: String(r.user_prompt) } : {}),
      ...(r.intent != null && String(r.intent) !== "" ? { intent: String(r.intent) } : {}),
      ...(r.meta_json != null && String(r.meta_json) !== "" ? { metaJson: String(r.meta_json) } : {}),
    }));
  }

  toActivityItems(limit = 100, clientAliases?: Record<string, string>): ActivityItem[] {
    return this.listCalls({ limit }).map((record) =>
      toActivityItem(record, record.clientId ? clientAliases?.[record.clientId] : undefined),
    );
  }

  countCalls(): number {
    const row = this.countStmt.get() as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }

  close(): void {
    this.database.close();
  }
}
