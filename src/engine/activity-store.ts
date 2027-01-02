import { randomUUID } from "node:crypto";
import type { StatementSync } from "node:sqlite";
import type {
  ActivityItem,
  ActivityMeta,
  MirrorSyncResult,
  MirrorTurn,
  MirrorTurnInput,
  SessionSummary,
  ThreadSummary,
} from "../types.js";
import {
  buildActivityMeta,
  extractChatTitle,
  extractIntent,
  extractUserPrompt,
  normalizeThreadTopicKey,
  parseActivityMeta,
} from "./activity-meta.js";
import { singleLine, stripCommandBoilerplate } from "./command-text.js";
import { openDatabase, type DatabaseHandle } from "./db/client.js";
import { redactObject, redactSecrets } from "./sanitize.js";

export { stripCommandBoilerplate };

/** Upper bound of activity history exposed to the console (matches the UI's DOM cap). */
export const ACTIVITY_HISTORY_LIMIT = 300;
const UNASSIGNED_CLIENT_KEY = "__unassigned__";
const MAX_MIRROR_USER_CHARS = 4_000;
const MAX_MIRROR_THOUGHTS_CHARS = 16_000;
const MAX_MIRROR_ASSISTANT_CHARS = 32_000;
const MAX_MIRROR_TURNS_PER_SYNC = 80;
const MIRROR_STREAMING_STALE_MS = 20_000;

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
  "chat_title",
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
  private readonly listActiveThreadsByClientStmt: StatementSync;
  private readonly getThreadByIdStmt: StatementSync;
  private readonly getThreadByWebChatIdStmt: StatementSync;
  private readonly insertThreadStmt: StatementSync;
  private readonly insertSubagentThreadStmt: StatementSync;
  private readonly listSubagentThreadsByParentStmt: StatementSync;
  private readonly touchThreadStmt: StatementSync;
  private readonly touchThreadWithTitleStmt: StatementSync;
  private readonly claimEmptyThreadStmt: StatementSync;
  private readonly bindWebChatToThreadStmt: StatementSync;
  private readonly claimMirrorThreadClientStmt: StatementSync;
  private readonly updateMirroredThreadStmt: StatementSync;
  private readonly latestSessionThreadStmt: StatementSync;
  private readonly archiveActiveThreadsStmt: StatementSync;
  private readonly renameThreadStmt: StatementSync;
  private readonly listThreadsStmt: StatementSync;
  private readonly getMirrorTurnStmt: StatementSync;
  private readonly upsertMirrorTurnStmt: StatementSync;
  private readonly listMirrorTurnsByThreadStmt: StatementSync;
  private readonly listMirrorTurnsAllStmt: StatementSync;
  private readonly listStreamingMirrorThreadsStmt: StatementSync;
  private readonly findRecentStreamingMirrorThreadStmt: StatementSync;
  private readonly sessionThreadMap = new Map<string, string>();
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
      `select id, client_id, title, topic_key, web_chat_id, kind, parent_thread_id, agent_role, status, created_at, updated_at
       from lite_threads
       where client_id = ? and status = 'active' and coalesce(kind, 'main') != 'subagent'
       order by updated_at desc
       limit 1`,
    );
    this.listActiveThreadsByClientStmt = this.database.sqlite.prepare(
      `select id, client_id, title, topic_key, web_chat_id, kind, parent_thread_id, agent_role, status, created_at, updated_at
       from lite_threads
       where client_id = ? and status = 'active' and coalesce(kind, 'main') != 'subagent'
       order by updated_at desc
       limit 60`,
    );
    this.getThreadByIdStmt = this.database.sqlite.prepare(
      `select id, client_id, title, topic_key, web_chat_id, kind, parent_thread_id, agent_role, status, created_at, updated_at
       from lite_threads
       where id = ?`,
    );
    this.getThreadByWebChatIdStmt = this.database.sqlite.prepare(
      `select id, client_id, title, topic_key, web_chat_id, kind, parent_thread_id, agent_role, status, created_at, updated_at
       from lite_threads
       where web_chat_id = ?
       order by updated_at desc
       limit 1`,
    );
    this.insertThreadStmt = this.database.sqlite.prepare(
      `insert into lite_threads (id, client_id, title, topic_key, web_chat_id, status, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.insertSubagentThreadStmt = this.database.sqlite.prepare(
      `insert into lite_threads (id, client_id, title, topic_key, web_chat_id, kind, parent_thread_id, agent_role, status, created_at, updated_at)
       values (?, ?, ?, ?, null, 'subagent', ?, ?, 'active', ?, ?)`,
    );
    this.listSubagentThreadsByParentStmt = this.database.sqlite.prepare(
      `select id, client_id, title, topic_key, kind, parent_thread_id, agent_role, status, created_at, updated_at
       from lite_threads
       where parent_thread_id = ? and status = 'active'
       order by updated_at desc
       limit 40`,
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
    this.claimEmptyThreadStmt = this.database.sqlite.prepare(
      `update lite_threads
       set title = ?, topic_key = ?, updated_at = ?
       where id = ?`,
    );
    this.bindWebChatToThreadStmt = this.database.sqlite.prepare(
      `update lite_threads
       set web_chat_id = ?,
           title = case when ? != '' then ? else title end,
           topic_key = case when (topic_key is null or trim(topic_key) = '') and ? != '' then ? else topic_key end,
           status = 'active',
           updated_at = ?
       where id = ?`,
    );
    this.claimMirrorThreadClientStmt = this.database.sqlite.prepare(
      `update lite_threads
       set client_id = ?, updated_at = ?
       where id = ? and client_id = ?`,
    );
    this.updateMirroredThreadStmt = this.database.sqlite.prepare(
      `update lite_threads
       set client_id = case when ? != ? then ? else client_id end,
           title = case when ? != '' then ? else title end,
           topic_key = case when ? != '' then ? else topic_key end,
           status = 'active',
           updated_at = ?
       where id = ?`,
    );
    this.latestSessionThreadStmt = this.database.sqlite.prepare(
      `select thread_id
       from mcp_activity_calls
       where mcp_session_id = ?
         and coalesce(nullif(trim(client_id), ''), ?) = ?
         and thread_id is not null
         and thread_id != ''
       order by id desc
       limit 1`,
    );
    this.archiveActiveThreadsStmt = this.database.sqlite.prepare(
      `update lite_threads set status = 'archived' where client_id = ? and status = 'active'`,
    );
    this.renameThreadStmt = this.database.sqlite.prepare(
      `update lite_threads set title = ? where id = ?`,
    );
    this.listThreadsStmt = this.database.sqlite.prepare(
      `select id, client_id, title, web_chat_id, kind, parent_thread_id, agent_role, status, created_at, updated_at
       from lite_threads
       order by case when status = 'active' then 0 else 1 end, updated_at desc
       limit 120`,
    );
    this.getMirrorTurnStmt = this.database.sqlite.prepare(
      `select id, thread_id, web_chat_id, turn_index, user_text, thoughts_text, assistant_text, streaming, started_at, updated_at
       from lite_mirror_turns
       where web_chat_id = ? and turn_index = ?`,
    );
    this.upsertMirrorTurnStmt = this.database.sqlite.prepare(
      `insert into lite_mirror_turns
         (thread_id, web_chat_id, turn_index, user_text, thoughts_text, assistant_text, streaming, started_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(web_chat_id, turn_index) do update set
         thread_id = excluded.thread_id,
         user_text = case when excluded.user_text != '' then excluded.user_text else lite_mirror_turns.user_text end,
         thoughts_text = excluded.thoughts_text,
         assistant_text = excluded.assistant_text,
         streaming = excluded.streaming,
         updated_at = excluded.updated_at`,
    );
    this.listMirrorTurnsByThreadStmt = this.database.sqlite.prepare(
      `select id, thread_id, web_chat_id, turn_index, user_text, thoughts_text, assistant_text, streaming, started_at, updated_at
       from lite_mirror_turns
       where thread_id = ?
       order by turn_index asc
       limit ?`,
    );
    this.listMirrorTurnsAllStmt = this.database.sqlite.prepare(
      `select id, thread_id, web_chat_id, turn_index, user_text, thoughts_text, assistant_text, streaming, started_at, updated_at
       from lite_mirror_turns
       order by updated_at desc, turn_index desc
       limit ?`,
    );
    this.listStreamingMirrorThreadsStmt = this.database.sqlite.prepare(
      `select distinct thread_id
       from lite_mirror_turns
       where streaming = 1 and updated_at >= ?`,
    );
    this.findRecentStreamingMirrorThreadStmt = this.database.sqlite.prepare(
      `select t.id, t.client_id, t.topic_key, t.title
       from lite_threads t
       join lite_mirror_turns m on m.thread_id = t.id
       where t.status = 'active'
         and coalesce(t.kind, 'main') != 'subagent'
         and (t.client_id = ? or t.client_id = ?)
         and m.streaming = 1
         and m.updated_at >= ?
       order by case when t.client_id = ? then 0 else 1 end, m.updated_at desc
       limit 1`,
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
          null,
          null,
          "active",
          group.first_at || nowIso,
          group.last_at || nowIso,
        );
      }
      updateUnassigned.run(threadId, UNASSIGNED_CLIENT_KEY, group.ck);
    }
  }

  private toThreadSummary(
    row: {
      id: string;
      client_id: string;
      title: string;
      web_chat_id?: string | null;
      kind?: string | null;
      parent_thread_id?: string | null;
      agent_role?: string | null;
      status: string;
      created_at: string;
      updated_at: string;
    },
    runningThreadIds?: ReadonlySet<string>,
    streamingThreadIds?: ReadonlySet<string>,
  ): ThreadSummary {
    const id = String(row.id);
    const clientId = row.client_id === UNASSIGNED_CLIENT_KEY ? "" : String(row.client_id ?? "");
    const webChatId = row.web_chat_id ? String(row.web_chat_id) : "";
    const kind = row.kind === "subagent" ? "subagent" : "main";
    const parentThreadId = row.parent_thread_id ? String(row.parent_thread_id) : "";
    const agentRole = row.agent_role ? String(row.agent_role) : "";
    const mirrorStreaming = Boolean(streamingThreadIds?.has(id));
    return {
      id,
      clientId,
      title: String(row.title ?? ""),
      ...(webChatId ? { webChatId } : {}),
      ...(mirrorStreaming ? { mirrorStreaming: true } : {}),
      ...(kind === "subagent" ? { kind } : {}),
      ...(parentThreadId ? { parentThreadId } : {}),
      ...(agentRole ? { agentRole } : {}),
      status: row.status === "archived" ? "archived" : "active",
      createdAt: String(row.created_at ?? ""),
      updatedAt: String(row.updated_at ?? ""),
      running: Boolean(runningThreadIds?.has(id)) || mirrorStreaming,
    };
  }

  private toMirrorTurn(row: Record<string, unknown>, staleCutoffIso: string): MirrorTurn {
    const updatedAt = String(row.updated_at ?? "");
    const rawStreaming = Number(row.streaming ?? 0) !== 0;
    const streaming = rawStreaming && updatedAt >= staleCutoffIso;
    return {
      id: Number(row.id ?? 0),
      threadId: String(row.thread_id ?? ""),
      webChatId: String(row.web_chat_id ?? ""),
      turnIndex: Number(row.turn_index ?? 0),
      userText: String(row.user_text ?? ""),
      thoughtsText: String(row.thoughts_text ?? ""),
      assistantText: String(row.assistant_text ?? ""),
      streaming,
      startedAt: String(row.started_at ?? ""),
      updatedAt,
    };
  }

  private getStreamingMirrorThreadIds(): Set<string> {
    const cutoff = new Date(Date.now() - MIRROR_STREAMING_STALE_MS).toISOString();
    const rows = this.listStreamingMirrorThreadsStmt.all(cutoff) as Array<{ thread_id?: string }>;
    return new Set(rows.map((r) => String(r.thread_id ?? "")).filter(Boolean));
  }

  /**
   * Resolve the persistent logical conversation thread for an account.
   * - When `chatTitle` is provided, routes by `(clientId, normalizedTopicKey)` so parallel web chats
   *   under the same account automatically split into separate active cards, while calls in the same
   *   chat keep merging across rotating cloud MCP sessions (even after a manual UI rename).
   * - When `chatTitle` is omitted, prefers the active thread last used by this `mcpSessionId`,
   *   then falls back to the account's most recently updated active thread.
   */
  resolveOrCreateThread(
    clientId?: string,
    options: {
      explicitThreadId?: string;
      parentThreadId?: string;
      agentRole?: string;
      chatTitle?: string;
      mcpSessionId?: string;
      defaultTitle?: string;
      at?: string;
    } = {},
  ): string {
    const clientKey = this.normalizeClientKey(clientId);
    const nowIso = options.at || new Date().toISOString();
    const cleanChatTitle = (options.chatTitle ?? "")
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80);
    const topicKey = cleanChatTitle ? normalizeThreadTopicKey(cleanChatTitle) : "";
    const cleanDefaultTitle = (options.defaultTitle ?? "")
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80);
    const cleanAgentRole = (options.agentRole ?? "")
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80);
    const sessionRaw = (options.mcpSessionId ?? "").trim();
    const sessionKey = sessionRaw && sessionRaw !== "stateless" ? sessionRaw : "";
    const sessionMapKey = sessionKey ? `${clientKey}::${sessionKey}` : "";
    const rememberSession = (threadId: string) => {
      if (sessionMapKey) this.sessionThreadMap.set(sessionMapKey, threadId);
    };

    const resolveOrCreateChildSubagent = (parentId: string, roleLabel: string, subTitle: string): string => {
      const subTopicKey = normalizeThreadTopicKey(subTitle || roleLabel || sessionKey || "");
      if (sessionMapKey) {
        const mapped = this.sessionThreadMap.get(sessionMapKey);
        if (mapped) {
          const hit = this.getThreadByIdStmt.get(mapped) as
            | { id?: string; parent_thread_id?: string | null; status?: string }
            | undefined;
          if (hit?.id && hit.status === "active" && hit.parent_thread_id === parentId) {
            this.touchThreadStmt.run(nowIso, hit.id);
            this.touchThreadStmt.run(nowIso, parentId);
            return hit.id;
          }
        }
      }
      const existingChildren = this.listSubagentThreadsByParentStmt.all(parentId) as Array<{
        id: string;
        title: string;
        topic_key: string | null;
        agent_role: string | null;
      }>;
      if (subTopicKey) {
        const matchedChild = existingChildren.find((c) =>
          (c.topic_key && c.topic_key === subTopicKey)
          || (c.agent_role && normalizeThreadTopicKey(c.agent_role) === subTopicKey)
          || (c.title && normalizeThreadTopicKey(c.title) === subTopicKey),
        );
        if (matchedChild) {
          this.touchThreadStmt.run(nowIso, matchedChild.id);
          this.touchThreadStmt.run(nowIso, parentId);
          rememberSession(matchedChild.id);
          return matchedChild.id;
        }
      }
      const subId = `sub_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      const finalTitle = subTitle || roleLabel || cleanDefaultTitle || "子代理";
      const finalRole = roleLabel || subTitle || "SubAgent";
      this.insertSubagentThreadStmt.run(
        subId,
        clientKey,
        finalTitle,
        subTopicKey || null,
        parentId,
        finalRole,
        nowIso,
        nowIso,
      );
      this.touchThreadStmt.run(nowIso, parentId);
      rememberSession(subId);
      return subId;
    };

    const explicit = (options.explicitThreadId ?? "").trim();
    if (explicit) {
      const hit = this.getThreadByIdStmt.get(explicit) as { id?: string } | undefined;
      if (hit?.id) {
        const fallbackTitle = cleanChatTitle || cleanDefaultTitle;
        if (fallbackTitle) this.touchThreadWithTitleStmt.run(nowIso, fallbackTitle, hit.id);
        else this.touchThreadStmt.run(nowIso, hit.id);
        rememberSession(hit.id);
        return hit.id;
      }
      this.insertThreadStmt.run(
        explicit,
        clientKey,
        cleanChatTitle || cleanDefaultTitle,
        topicKey || null,
        null,
        "active",
        nowIso,
        nowIso,
      );
      rememberSession(explicit);
      return explicit;
    }

    const explicitParent = (options.parentThreadId ?? "").trim();
    if (explicitParent) {
      const parentHit = this.getThreadByIdStmt.get(explicitParent) as { id?: string } | undefined;
      if (parentHit?.id) {
        return resolveOrCreateChildSubagent(
          parentHit.id,
          cleanAgentRole || cleanChatTitle || "SubAgent",
          cleanChatTitle || cleanAgentRole || cleanDefaultTitle,
        );
      }
    }

    // Active browser-mirrored web chat takes top priority over model-guessed `chat_title` so
    // MCP tool calls and mirrored web turns always merge into one Codex thread.
    const streamingCutoff = new Date(Date.now() - MIRROR_STREAMING_STALE_MS).toISOString();
    const streamingMirror = this.findRecentStreamingMirrorThreadStmt.get(
      clientKey,
      UNASSIGNED_CLIENT_KEY,
      streamingCutoff,
      clientKey,
    ) as { id?: string; client_id?: string; topic_key?: string | null; title?: string | null } | undefined;
    if (streamingMirror?.id) {
      if (streamingMirror.client_id === UNASSIGNED_CLIENT_KEY && clientKey !== UNASSIGNED_CLIENT_KEY) {
        this.claimMirrorThreadClientStmt.run(clientKey, nowIso, streamingMirror.id, UNASSIGNED_CLIENT_KEY);
      } else {
        this.touchThreadStmt.run(nowIso, streamingMirror.id);
      }
      if (cleanAgentRole) {
        return resolveOrCreateChildSubagent(
          streamingMirror.id,
          cleanAgentRole,
          cleanChatTitle || cleanAgentRole || cleanDefaultTitle,
        );
      }
      rememberSession(streamingMirror.id);
      return streamingMirror.id;
    }

    if (topicKey) {
      const activeRows = this.listActiveThreadsByClientStmt.all(clientKey) as Array<{
        id: string;
        client_id: string;
        title: string;
        topic_key: string | null;
        web_chat_id: string | null;
        status: string;
      }>;
      const matched = activeRows.find((row) => {
        if (row.topic_key && row.topic_key === topicKey) return true;
        return Boolean(row.title && normalizeThreadTopicKey(row.title) === topicKey);
      });
      if (matched) {
        this.touchThreadStmt.run(nowIso, matched.id);
        rememberSession(matched.id);
        return matched.id;
      }
      const blank = activeRows.find((row) => !row.title.trim() && !row.topic_key);
      if (blank) {
        this.claimEmptyThreadStmt.run(cleanChatTitle, topicKey, nowIso, blank.id);
        rememberSession(blank.id);
        return blank.id;
      }
      const newId = `thr_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      this.insertThreadStmt.run(newId, clientKey, cleanChatTitle, topicKey, null, "active", nowIso, nowIso);
      rememberSession(newId);
      return newId;
    }

    if (sessionMapKey) {
      let candidateId = this.sessionThreadMap.get(sessionMapKey);
      if (!candidateId) {
        const prev = this.latestSessionThreadStmt.get(sessionKey, UNASSIGNED_CLIENT_KEY, clientKey) as
          | { thread_id?: string }
          | undefined;
        candidateId = prev?.thread_id;
      }
      if (candidateId) {
        const hit = this.getThreadByIdStmt.get(candidateId) as
          | { id?: string; client_id?: string; status?: string }
          | undefined;
        if (hit?.id && hit.status === "active" && hit.client_id === clientKey) {
          if (cleanDefaultTitle) this.touchThreadWithTitleStmt.run(nowIso, cleanDefaultTitle, hit.id);
          else this.touchThreadStmt.run(nowIso, hit.id);
          rememberSession(hit.id);
          return hit.id;
        }
      }
    }

    const active = this.getActiveThreadByClientStmt.get(clientKey) as { id?: string } | undefined;
    if (active?.id) {
      if (cleanDefaultTitle) this.touchThreadWithTitleStmt.run(nowIso, cleanDefaultTitle, active.id);
      else this.touchThreadStmt.run(nowIso, active.id);
      rememberSession(active.id);
      return active.id;
    }

    const newId = `thr_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    this.insertThreadStmt.run(newId, clientKey, cleanDefaultTitle, null, null, "active", nowIso, nowIso);
    rememberSession(newId);
    return newId;
  }

  /**
   * Upsert a passively mirrored Gemini Web conversation snapshot (from the local MV3 extension).
   * Pairs by exact `webChatId`, falling back to matching title or blank active thread, and persists
   * secret-redacted user prompts, thinking summaries, and Markdown assistant replies.
   */
  upsertMirrorChat(
    input: {
      clientId?: string;
      webChatId: string;
      title?: string;
      turns: MirrorTurnInput[];
    },
    runningThreadIds?: ReadonlySet<string>,
  ): MirrorSyncResult {
    const cleanWebChatId = input.webChatId
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .trim()
      .slice(0, 120);
    if (!cleanWebChatId) {
      throw new Error("webChatId 不能为空。");
    }
    const clientKey = this.normalizeClientKey(input.clientId);
    const nowIso = new Date().toISOString();
    const rawTitle = (input.title ?? "")
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const cleanTitle = rawTitle ? redactSecrets(rawTitle).slice(0, 80) : "";
    const topicKey = cleanTitle ? normalizeThreadTopicKey(cleanTitle) : "";

    const sanitizeText = (raw: string | undefined, max: number): string => {
      if (typeof raw !== "string") return "";
      const cleaned = raw.replace(/\r\n/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();
      return cleaned ? redactSecrets(cleaned).slice(0, max) : "";
    };

    const incomingTurns = (Array.isArray(input.turns) ? input.turns : [])
      .slice(-MAX_MIRROR_TURNS_PER_SYNC)
      .map((t, idx) => ({
        turnIndex: Number.isInteger(t.turnIndex) && t.turnIndex >= 0 ? t.turnIndex : idx,
        userText: sanitizeText(t.userText, MAX_MIRROR_USER_CHARS),
        thoughtsText: sanitizeText(t.thoughtsText, MAX_MIRROR_THOUGHTS_CHARS),
        assistantText: sanitizeText(t.assistantText, MAX_MIRROR_ASSISTANT_CHARS),
        streaming: Boolean(t.streaming),
      }))
      .filter((t) => Boolean(t.userText || t.thoughtsText || t.assistantText || t.streaming));

    const fallbackTitle = cleanTitle || (incomingTurns[0]?.userText ? incomingTurns[0].userText.slice(0, 60) : "");
    let changed = false;

    type ThreadRow = {
      id: string;
      client_id: string;
      title: string;
      topic_key: string | null;
      web_chat_id: string | null;
      status: string;
      created_at: string;
      updated_at: string;
    };

    let threadRow = this.getThreadByWebChatIdStmt.get(cleanWebChatId) as ThreadRow | undefined;
    if (!threadRow) {
      const activeRows = this.listActiveThreadsByClientStmt.all(clientKey) as ThreadRow[];
      const titleMatch = topicKey
        ? activeRows.find(
            (r) => !r.web_chat_id && (r.topic_key === topicKey || (r.title && normalizeThreadTopicKey(r.title) === topicKey)),
          )
        : undefined;
      const blankMatch = !titleMatch
        ? activeRows.find((r) => !r.web_chat_id && !r.title.trim() && !r.topic_key)
        : undefined;
      const candidate = titleMatch ?? blankMatch;
      if (candidate) {
        this.bindWebChatToThreadStmt.run(
          cleanWebChatId,
          fallbackTitle,
          fallbackTitle,
          topicKey,
          topicKey,
          nowIso,
          candidate.id,
        );
        threadRow = this.getThreadByIdStmt.get(candidate.id) as ThreadRow;
        changed = true;
      } else {
        const newId = `thr_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
        this.insertThreadStmt.run(
          newId,
          clientKey,
          fallbackTitle,
          topicKey || null,
          cleanWebChatId,
          "active",
          nowIso,
          nowIso,
        );
        threadRow = this.getThreadByIdStmt.get(newId) as ThreadRow;
        changed = true;
      }
    } else {
      const needsClientUpdate = clientKey !== UNASSIGNED_CLIENT_KEY && threadRow.client_id !== clientKey;
      const firstTurnFallback = incomingTurns[0]?.userText ? incomingTurns[0].userText.slice(0, 60) : "";
      const curTitle = threadRow.title.trim();
      const curIsFallbackPlaceholder = Boolean(
        !threadRow.topic_key &&
          firstTurnFallback &&
          (curTitle === firstTurnFallback ||
            curTitle.replace(/^(?:你说|You said)\s+/i, "") === firstTurnFallback),
      );
      const nextTitle = !curTitle
        ? fallbackTitle
        : cleanTitle && curIsFallbackPlaceholder && cleanTitle !== curTitle
          ? cleanTitle
          : "";
      const nextTopicKey = nextTitle && cleanTitle ? topicKey : "";
      const needsTitleUpdate = Boolean(nextTitle);
      if (needsClientUpdate || needsTitleUpdate) {
        this.updateMirroredThreadStmt.run(
          clientKey,
          UNASSIGNED_CLIENT_KEY,
          clientKey,
          nextTitle,
          nextTitle,
          nextTopicKey,
          nextTopicKey,
          nowIso,
          threadRow.id,
        );
        threadRow = this.getThreadByIdStmt.get(threadRow.id) as ThreadRow;
        changed = true;
      }
    }

    // Guard against Gemini web virtual scrolling dropping older top turns from the DOM
    // and shifting all remaining turn_index values left by N.
    let turnIndexOffset = 0;
    if (incomingTurns.length > 0) {
      const existingRows = this.listMirrorTurnsByThreadStmt.all(threadRow.id, MAX_MIRROR_TURNS_PER_SYNC) as Array<{
        turn_index: number;
        user_text: string;
      }>;
      const first = incomingTurns[0];
      const firstUser = first.userText.trim();
      if (firstUser && existingRows.length > 0) {
        const directRow = existingRows.find((r) => Number(r.turn_index) === first.turnIndex);
        if (!directRow || String(directRow.user_text ?? "").trim() !== firstUser) {
          const shiftedMatch = existingRows.find((r) => {
            const idx = Number(r.turn_index);
            if (idx <= first.turnIndex) return false;
            if (String(r.user_text ?? "").trim() !== firstUser) return false;
            if (incomingTurns.length > 1) {
              const secondUser = incomingTurns[1].userText.trim();
              const nextExisting = existingRows.find((e) => Number(e.turn_index) === idx + 1);
              if (nextExisting && secondUser && String(nextExisting.user_text ?? "").trim() !== secondUser) {
                return false;
              }
            }
            return true;
          });
          if (shiftedMatch) {
            turnIndexOffset = Number(shiftedMatch.turn_index) - first.turnIndex;
          }
        }
      }
    }

    for (const turn of incomingTurns) {
      const effectiveIndex = turn.turnIndex + turnIndexOffset;
      const existing = this.getMirrorTurnStmt.get(cleanWebChatId, effectiveIndex) as
        | {
            thread_id: string;
            user_text: string;
            thoughts_text: string;
            assistant_text: string;
            streaming: number;
          }
        | undefined;
      const nextUser = turn.userText || existing?.user_text || "";
      const isDifferent =
        !existing
        || existing.thread_id !== threadRow.id
        || existing.user_text !== nextUser
        || existing.thoughts_text !== turn.thoughtsText
        || existing.assistant_text !== turn.assistantText
        || (existing.streaming !== 0) !== turn.streaming;
      if (isDifferent) {
        this.upsertMirrorTurnStmt.run(
          threadRow.id,
          cleanWebChatId,
          effectiveIndex,
          turn.userText,
          turn.thoughtsText,
          turn.assistantText,
          turn.streaming ? 1 : 0,
          nowIso,
          nowIso,
        );
        changed = true;
      }
    }

    if (changed) {
      this.touchThreadStmt.run(nowIso, threadRow.id);
      threadRow = this.getThreadByIdStmt.get(threadRow.id) as ThreadRow;
    }

    const streamingSet = this.getStreamingMirrorThreadIds();
    const staleCutoff = new Date(Date.now() - MIRROR_STREAMING_STALE_MS).toISOString();
    const turnRows = this.listMirrorTurnsByThreadStmt.all(threadRow.id, MAX_MIRROR_TURNS_PER_SYNC) as Array<
      Record<string, unknown>
    >;
    return {
      thread: this.toThreadSummary(threadRow, runningThreadIds, streamingSet),
      turns: turnRows.map((r) => this.toMirrorTurn(r, staleCutoff)),
      changed,
    };
  }

  listMirrorTurns(options: { threadId?: string; limit?: number } = {}): MirrorTurn[] {
    const limit = Math.max(1, Math.min(options.limit ?? 200, 400));
    const staleCutoff = new Date(Date.now() - MIRROR_STREAMING_STALE_MS).toISOString();
    const rows = options.threadId
      ? (this.listMirrorTurnsByThreadStmt.all(options.threadId, limit) as Array<Record<string, unknown>>)
      : (this.listMirrorTurnsAllStmt.all(limit) as Array<Record<string, unknown>>);
    return rows.map((r) => this.toMirrorTurn(r, staleCutoff));
  }

  /** Start a fresh logical conversation thread for an account, archiving its previous active thread. */
  createNewThread(clientId: string, title = ""): ThreadSummary {
    const clientKey = this.normalizeClientKey(clientId);
    const cleanTitle = title.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
    const topicKey = cleanTitle ? normalizeThreadTopicKey(cleanTitle) : null;
    const nowIso = new Date().toISOString();
    const newId = `thr_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    this.archiveActiveThreadsStmt.run(clientKey);
    const prefix = `${clientKey}::`;
    for (const key of [...this.sessionThreadMap.keys()]) {
      if (key.startsWith(prefix)) this.sessionThreadMap.delete(key);
    }
    this.insertThreadStmt.run(newId, clientKey, cleanTitle, topicKey, null, "active", nowIso, nowIso);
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
      | { id: string; client_id: string; title: string; web_chat_id?: string | null; status: string; created_at: string; updated_at: string }
      | undefined;
    if (!existing) return null;
    const cleanTitle = title.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
    this.renameThreadStmt.run(cleanTitle, id);
    return this.toThreadSummary({ ...existing, title: cleanTitle }, runningThreadIds, this.getStreamingMirrorThreadIds());
  }

  listThreads(runningThreadIds?: ReadonlySet<string>): ThreadSummary[] {
    const rows = this.listThreadsStmt.all() as Array<{
      id: string;
      client_id: string;
      title: string;
      web_chat_id?: string | null;
      status: string;
      created_at: string;
      updated_at: string;
    }>;
    const streamingIds = this.getStreamingMirrorThreadIds();
    return rows.map((row) => this.toThreadSummary(row, runningThreadIds, streamingIds));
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
    chatTitle?: string;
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
    const chatTitle = (entry.chatTitle ?? "").trim() || extractChatTitle(entry.args) || undefined;
    const threadId = this.resolveOrCreateThread(clientId ?? undefined, {
      ...(entry.threadId?.trim() ? { explicitThreadId: entry.threadId.trim() } : {}),
      ...(chatTitle ? { chatTitle } : {}),
      mcpSessionId: sessionId,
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
