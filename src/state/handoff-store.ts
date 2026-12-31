import { execFile } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { StatementSync } from "node:sqlite";
import type { ActivityStore } from "../engine/activity-store.js";
import type {
  ManagedTaskRecord,
  WorkspaceTaskRegistry,
} from "../engine/agy-command-runner.js";
import { transaction, type DatabaseHandle } from "../engine/db/client.js";
import { redactSecrets } from "../engine/sanitize.js";
import type {
  ActivityItem,
  ArchivedTaskItem,
  HandoffRecord,
  JobRecord,
  TodoItem,
} from "../types.js";

export interface AutoSnapshot {
  branch: string;
  changedFiles: string[];
  diffStat: string;
  autoState: string;
}

export interface HandoffStoreOptions {
  workspaceDir: string;
  workspaceName: string;
  db: DatabaseHandle;
  taskRegistry: WorkspaceTaskRegistry;
  activityStore: ActivityStore;
  clientAliases?: Record<string, string>;
  onJobChange?: (job: JobRecord) => void;
}

export interface SaveHandoffInput {
  title?: string;
  summary: string;
  nextSteps?: string[];
  decisions?: string[];
  openQuestions?: string[];
  plan?: TodoItem[];
  status?: "in_progress" | "done";
}

interface LastClientMeta {
  lastClientId: string;
  lastTool: string;
  updatedAt?: string;
}

const META_AUTO_SNAPSHOT = "auto_snapshot";
const META_LAST_CLIENT = "last_client";

const SNAPSHOT_THROTTLE_MS = 2_000;
const GIT_TIMEOUT_MS = 3_000;
const MAX_SUMMARY_CHARS = 2_000;
const MAX_TITLE_CHARS = 200;
const MAX_LIST_ITEMS = 20;
const MAX_TODO_ITEMS = 30;
const MAX_LIST_ITEM_CHARS = 300;
const MAX_JOB_TAIL_CHARS = 600;
const MAX_JOB_ROWS = 12;
const MAX_RESUME_CHARS = 7_500;
const MAX_FALLBACK_FILES = 10;

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  ".next",
  ".turbo",
  ".cache",
  ".gemini-workspace",
]);

function decodeProcessOutput(buf: Buffer): string {
  if (buf.length === 0) return "";
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    try {
      return new TextDecoder("gb18030").decode(buf);
    } catch {
      return new TextDecoder("utf-8", { fatal: false }).decode(buf);
    }
  }
}

function runGit(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      {
        cwd,
        timeout: GIT_TIMEOUT_MS,
        windowsHide: true,
        encoding: "buffer",
        maxBuffer: 256 * 1024,
      },
      (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? ""), "utf8");
        resolve(decodeProcessOutput(buf).trim());
      },
    );
  });
}

function safeJsonParse<T>(raw: string | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function boundStringList(items: string[] | undefined): string[] {
  if (!items) return [];
  const out: string[] = [];
  for (const item of items) {
    const trimmed = String(item).trim();
    if (!trimmed) continue;
    out.push(trimmed.slice(0, MAX_LIST_ITEM_CHARS));
    if (out.length >= MAX_LIST_ITEMS) break;
  }
  return out;
}

function boundTodoList(items: TodoItem[] | undefined, maxItems = MAX_TODO_ITEMS): TodoItem[] {
  if (!items) return [];
  const out: TodoItem[] = [];
  for (const item of items) {
    const text = String(item.text ?? "").trim();
    if (!text) continue;
    const status: TodoItem["status"] =
      item.status === "done" || item.status === "doing" || item.status === "todo"
        ? item.status
        : "todo";
    out.push({ text: text.slice(0, MAX_LIST_ITEM_CHARS), status });
    if (out.length >= maxItems) break;
  }
  return out;
}

function extractTailChars(chunks: Buffer[], maxChars: number): string {
  if (chunks.length === 0) return "";
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (text.length <= maxChars) return text;
  return text.slice(text.length - maxChars);
}

function formatElapsedSafe(startedAtIso: string, endedAtIso?: string | null): string {
  const startMs = Date.parse(startedAtIso);
  if (!Number.isFinite(startMs)) return "0s";
  const parsedEnd = endedAtIso ? Date.parse(endedAtIso) : Date.now();
  const endMs = Number.isFinite(parsedEnd) ? parsedEnd : Date.now();
  const secsInt = Math.max(0, Math.floor((endMs - startMs) / 1_000));
  if (secsInt < 60) return `${secsInt}s`;
  const hours = Math.floor(secsInt / 3_600);
  const mins = Math.floor((secsInt % 3_600) / 60);
  const secs = secsInt % 60;
  if (hours > 0) return `${hours}h${mins}m${secs}s`;
  return `${mins}m${secs}s`;
}

function classifyCommandLabel(command: string): string {
  const lower = command.toLowerCase();
  if (/\b(test|vitest|jest|mocha|pytest|cargo test|go test)\b/.test(lower)) return "单测";
  if (/\b(build|tsc|vite build|webpack|esbuild|cargo build)\b/.test(lower)) return "构建";
  if (/\b(lint|eslint|biome|ruff|flake8)\b/.test(lower)) return "lint";
  return "命令";
}

function scanRecentShallowFiles(rootDir: string, limit = MAX_FALLBACK_FILES): string[] {
  const collected: Array<{ path: string; mtimeMs: number }> = [];
  const maxEntriesScanned = 400;
  let scanned = 0;

  const visit = (dir: string, depth: number) => {
    if (scanned >= maxEntriesScanned || depth > 2) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (scanned >= maxEntriesScanned) break;
      scanned += 1;
      if (IGNORED_DIRS.has(entry.name)) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < 2) visit(fullPath, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        const st = statSync(fullPath);
        collected.push({
          path: relative(rootDir, fullPath).replaceAll("\\", "/"),
          mtimeMs: st.mtimeMs,
        });
      } catch {
        // ignore unreadable entries
      }
    }
  };

  visit(rootDir, 0);
  collected.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return collected.slice(0, limit).map((f) => f.path);
}

function parseGitStatusFiles(porcelain: string): string[] {
  if (!porcelain) return [];
  const files: string[] = [];
  for (const rawLine of porcelain.split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    const entry = rawLine.slice(3).trim();
    if (!entry) continue;
    const arrowIdx = entry.indexOf(" -> ");
    files.push(arrowIdx >= 0 ? entry.slice(arrowIdx + 4).trim() : entry);
  }
  return files;
}

function truncateLine(text: string, maxLen: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, Math.max(0, maxLen - 1))}…`;
}

export class HandoffStore {
  private readonly workspaceDir: string;
  private readonly workspaceName: string;
  private readonly db: DatabaseHandle;
  private readonly taskRegistry: WorkspaceTaskRegistry;
  private readonly activityStore: ActivityStore;
  private readonly onJobChange?: (job: JobRecord) => void;
  private clientAliases: Record<string, string>;

  private readonly selectActiveTaskStmt: StatementSync;
  private readonly selectTaskByIdStmt: StatementSync;
  private readonly insertTaskStmt: StatementSync;
  private readonly updateTaskStmt: StatementSync;
  private readonly updateTaskTodosStmt: StatementSync;
  private readonly updateTaskTodosAndTitleStmt: StatementSync;
  private readonly archiveTasksStmt: StatementSync;
  private readonly listArchivedTasksStmt: StatementSync;
  private readonly countArchivedTasksStmt: StatementSync;
  private readonly restoreArchivedTaskStmt: StatementSync;
  private readonly upsertJobStmt: StatementSync;
  private readonly listJobsStmt: StatementSync;
  private readonly getMetaStmt: StatementSync;
  private readonly upsertMetaStmt: StatementSync;

  private readonly unsubscribeTaskChange: () => void;
  private cachedSnapshot: AutoSnapshot | null = null;
  private lastSnapshotAt = 0;
  private inFlightRefresh: Promise<AutoSnapshot> | null = null;

  constructor(options: HandoffStoreOptions) {
    this.workspaceDir = options.workspaceDir;
    this.workspaceName = options.workspaceName;
    this.db = options.db;
    this.taskRegistry = options.taskRegistry;
    this.activityStore = options.activityStore;
    this.onJobChange = options.onJobChange;
    this.clientAliases = { ...(options.clientAliases ?? {}) };

    // Ensure Lite tables exist even when opened in standalone unit tests.
    this.db.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS lite_tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        next_steps_json TEXT NOT NULL,
        decisions_json TEXT NOT NULL,
        open_questions_json TEXT NOT NULL,
        todos_json TEXT NOT NULL,
        status TEXT NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS lite_jobs (
        id TEXT PRIMARY KEY,
        command TEXT NOT NULL,
        tool_summary TEXT NOT NULL,
        status TEXT NOT NULL,
        exit_code INTEGER,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        log_path TEXT NOT NULL,
        output_tail TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS lite_meta (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );
    `);

    this.selectActiveTaskStmt = this.db.sqlite.prepare(
      `SELECT id, title, summary, next_steps_json, decisions_json, open_questions_json, todos_json, status, updated_at
       FROM lite_tasks
       WHERE archived = 0
       ORDER BY id DESC
       LIMIT 1`,
    );
    this.selectTaskByIdStmt = this.db.sqlite.prepare(
      `SELECT id, title, summary, next_steps_json, decisions_json, open_questions_json, todos_json, status, archived, updated_at
       FROM lite_tasks
       WHERE id = ?
       LIMIT 1`,
    );
    this.insertTaskStmt = this.db.sqlite.prepare(
      `INSERT INTO lite_tasks
        (title, summary, next_steps_json, decisions_json, open_questions_json, todos_json, status, archived, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    );
    this.updateTaskStmt = this.db.sqlite.prepare(
      `UPDATE lite_tasks
       SET title = ?, summary = ?, next_steps_json = ?, decisions_json = ?, open_questions_json = ?, todos_json = ?, status = ?, updated_at = ?
       WHERE id = ?`,
    );
    this.updateTaskTodosStmt = this.db.sqlite.prepare(
      `UPDATE lite_tasks
       SET todos_json = ?, updated_at = ?
       WHERE id = ?`,
    );
    this.updateTaskTodosAndTitleStmt = this.db.sqlite.prepare(
      `UPDATE lite_tasks
       SET title = ?, todos_json = ?, updated_at = ?
       WHERE id = ?`,
    );
    this.archiveTasksStmt = this.db.sqlite.prepare(
      `UPDATE lite_tasks SET archived = 1 WHERE archived = 0`,
    );
    this.listArchivedTasksStmt = this.db.sqlite.prepare(
      `SELECT id, title, summary, todos_json, status, updated_at
       FROM lite_tasks
       WHERE archived = 1
       ORDER BY updated_at DESC, id DESC
       LIMIT ?`,
    );
    this.countArchivedTasksStmt = this.db.sqlite.prepare(
      `SELECT count(*) AS n FROM lite_tasks WHERE archived = 1`,
    );
    this.restoreArchivedTaskStmt = this.db.sqlite.prepare(
      `UPDATE lite_tasks SET archived = 0, updated_at = ? WHERE id = ?`,
    );
    this.upsertJobStmt = this.db.sqlite.prepare(
      `INSERT INTO lite_jobs
        (id, command, tool_summary, status, exit_code, started_at, ended_at, log_path, output_tail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
        command = excluded.command,
        tool_summary = excluded.tool_summary,
        status = excluded.status,
        exit_code = excluded.exit_code,
        started_at = excluded.started_at,
        ended_at = excluded.ended_at,
        log_path = excluded.log_path,
        output_tail = excluded.output_tail`,
    );
    this.listJobsStmt = this.db.sqlite.prepare(
      `SELECT id, command, tool_summary, status, exit_code, started_at, ended_at, log_path, output_tail
       FROM lite_jobs
       ORDER BY CASE WHEN status = 'RUNNING' THEN 0 ELSE 1 END ASC, started_at DESC
       LIMIT ?`,
    );
    this.getMetaStmt = this.db.sqlite.prepare(
      `SELECT value_json FROM lite_meta WHERE key = ?`,
    );
    this.upsertMetaStmt = this.db.sqlite.prepare(
      `INSERT INTO lite_meta (key, value_json)
       VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
    );

    this.unsubscribeTaskChange = this.taskRegistry.onChange((record) => {
      this.handleTaskChange(record);
    });
  }

  getActiveTask(): HandoffRecord | null {
    const row = this.selectActiveTaskStmt.get() as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.rowToHandoff(row);
  }

  saveHandoff(input: SaveHandoffInput): HandoffRecord {
    const existingRow = this.selectActiveTaskStmt.get() as Record<string, unknown> | undefined;
    const now = new Date().toISOString();
    const summary = String(input.summary ?? "").trim().slice(0, MAX_SUMMARY_CHARS);

    if (existingRow) {
      const existing = this.rowToHandoff(existingRow);
      const title =
        input.title !== undefined
          ? (input.title.trim() || existing.taskTitle).slice(0, MAX_TITLE_CHARS)
          : existing.taskTitle;
      const nextSteps =
        input.nextSteps !== undefined ? boundStringList(input.nextSteps) : existing.nextSteps;
      const decisions =
        input.decisions !== undefined ? boundStringList(input.decisions) : existing.decisions;
      const openQuestions =
        input.openQuestions !== undefined ? boundStringList(input.openQuestions) : existing.openQuestions;
      const todos =
        input.plan !== undefined ? boundTodoList(input.plan) : existing.todos;
      const status: "in_progress" | "done" = input.status ?? existing.status;

      this.updateTaskStmt.run(
        title,
        summary,
        JSON.stringify(nextSteps),
        JSON.stringify(decisions),
        JSON.stringify(openQuestions),
        JSON.stringify(todos),
        status,
        now,
        Number(existingRow.id),
      );

      return {
        taskTitle: title,
        summary,
        nextSteps,
        decisions,
        openQuestions,
        todos,
        status,
        updatedAt: now,
      };
    }

    const title = (input.title?.trim() || `${this.workspaceName} 任务`).slice(0, MAX_TITLE_CHARS);
    const nextSteps = boundStringList(input.nextSteps);
    const decisions = boundStringList(input.decisions);
    const openQuestions = boundStringList(input.openQuestions);
    const todos = boundTodoList(input.plan);
    const status: "in_progress" | "done" = input.status ?? "in_progress";

    this.insertTaskStmt.run(
      title,
      summary,
      JSON.stringify(nextSteps),
      JSON.stringify(decisions),
      JSON.stringify(openQuestions),
      JSON.stringify(todos),
      status,
      now,
    );

    return {
      taskTitle: title,
      summary,
      nextSteps,
      decisions,
      openQuestions,
      todos,
      status,
      updatedAt: now,
    };
  }

  updatePlan(plan: TodoItem[], title?: string): HandoffRecord {
    const todos = boundTodoList(plan, MAX_TODO_ITEMS);
    const trimmedTitle = title !== undefined ? title.trim().slice(0, MAX_TITLE_CHARS) : "";
    const now = new Date().toISOString();
    const existingRow = this.selectActiveTaskStmt.get() as Record<string, unknown> | undefined;

    if (existingRow) {
      const existing = this.rowToHandoff(existingRow);
      const nextTitle = trimmedTitle || existing.taskTitle;
      const taskId = Number(existingRow.id);

      if (trimmedTitle) {
        this.updateTaskTodosAndTitleStmt.run(nextTitle, JSON.stringify(todos), now, taskId);
      } else {
        this.updateTaskTodosStmt.run(JSON.stringify(todos), now, taskId);
      }

      return {
        ...existing,
        taskTitle: nextTitle,
        todos,
        updatedAt: now,
      };
    }

    const nextTitle = trimmedTitle || "进行中任务";
    this.insertTaskStmt.run(
      nextTitle,
      "",
      "[]",
      "[]",
      "[]",
      JSON.stringify(todos),
      "in_progress",
      now,
    );

    return {
      taskTitle: nextTitle,
      summary: "",
      nextSteps: [],
      decisions: [],
      openQuestions: [],
      todos,
      status: "in_progress",
      updatedAt: now,
    };
  }

  archiveActiveTask(): void {
    // Deliberately leaves mcp_activity_calls and running jobs in lite_jobs/taskRegistry untouched.
    this.archiveTasksStmt.run();
  }

  listArchivedTasks(limit = 20): ArchivedTaskItem[] {
    const clampedLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    const rows = this.listArchivedTasksStmt.all(clampedLimit) as Array<Record<string, unknown>>;
    return rows.map((row) => {
      const todos = boundTodoList(safeJsonParse<TodoItem[]>(String(row.todos_json ?? "[]"), []));
      const doneCount = todos.filter((t) => t.status === "done").length;
      return {
        id: Number(row.id),
        title: String(row.title),
        summary: String(row.summary),
        todosCount: todos.length,
        doneCount,
        status: String(row.status),
        updatedAt: String(row.updated_at),
      };
    });
  }

  countArchivedTasks(): number {
    const row = this.countArchivedTasksStmt.get() as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }

  restoreArchivedTask(taskId: number): HandoffRecord | null {
    if (!Number.isInteger(taskId) || taskId <= 0) return null;
    return transaction(this.db.sqlite, () => {
      const row = this.selectTaskByIdStmt.get(taskId) as Record<string, unknown> | undefined;
      if (!row) return null;
      const now = new Date().toISOString();
      this.archiveTasksStmt.run();
      this.restoreArchivedTaskStmt.run(now, taskId);
      return this.rowToHandoff({ ...row, updated_at: now });
    });
  }

  async refreshAutoSnapshot(force = false): Promise<AutoSnapshot> {
    const now = Date.now();
    if (!force && this.cachedSnapshot && now - this.lastSnapshotAt < SNAPSHOT_THROTTLE_MS) {
      return this.cachedSnapshot;
    }
    if (!force && this.inFlightRefresh) {
      return this.inFlightRefresh;
    }

    const run = async (): Promise<AutoSnapshot> => {
      const [branchOut, statusOut, diffOut] = await Promise.all([
        runGit(this.workspaceDir, ["rev-parse", "--abbrev-ref", "HEAD"]),
        runGit(this.workspaceDir, ["status", "--porcelain"]),
        runGit(this.workspaceDir, ["diff", "--stat"]),
      ]);

      let branch = "";
      let changedFiles: string[] = [];
      let diffStat = "";

      if (branchOut !== null || statusOut !== null) {
        branch = branchOut ?? "";
        changedFiles = parseGitStatusFiles(statusOut ?? "");
        diffStat = (diffOut ?? "").slice(0, 1_500);
      } else {
        branch = "";
        changedFiles = scanRecentShallowFiles(this.workspaceDir, MAX_FALLBACK_FILES);
        diffStat = "";
      }

      const autoState = this.computeAutoState(changedFiles.length);
      const snapshot: AutoSnapshot = {
        branch,
        changedFiles,
        diffStat,
        autoState,
      };

      this.cachedSnapshot = snapshot;
      this.lastSnapshotAt = Date.now();
      this.writeMeta(META_AUTO_SNAPSHOT, snapshot);
      return snapshot;
    };

    const promise = run().finally(() => {
      if (this.inFlightRefresh === promise) {
        this.inFlightRefresh = null;
      }
    });
    this.inFlightRefresh = promise;
    return promise;
  }

  getCachedAutoSnapshot(): AutoSnapshot {
    if (this.cachedSnapshot) return this.cachedSnapshot;
    const saved = this.readMeta<Partial<AutoSnapshot>>(META_AUTO_SNAPSHOT);
    if (saved) {
      const snapshot: AutoSnapshot = {
        branch: typeof saved.branch === "string" ? saved.branch : "",
        changedFiles: Array.isArray(saved.changedFiles)
          ? saved.changedFiles.filter((f): f is string => typeof f === "string")
          : [],
        diffStat: typeof saved.diffStat === "string" ? saved.diffStat : "",
        autoState: typeof saved.autoState === "string" ? saved.autoState : "暂无活动",
      };
      this.cachedSnapshot = snapshot;
      return snapshot;
    }
    return {
      branch: "",
      changedFiles: [],
      diffStat: "",
      autoState: "暂无活动",
    };
  }

  recordClientActivity(clientId: string | undefined, toolName: string): void {
    const meta: LastClientMeta = {
      lastClientId: (clientId ?? "").trim(),
      lastTool: toolName,
      updatedAt: new Date().toISOString(),
    };
    this.writeMeta(META_LAST_CLIENT, meta);
  }

  getLastClient(): { clientId: string; clientAlias: string; lastTool: string } {
    const meta = this.readMeta<Partial<LastClientMeta>>(META_LAST_CLIENT);
    const clientId = typeof meta?.lastClientId === "string" ? meta.lastClientId : "";
    const lastTool = typeof meta?.lastTool === "string" ? meta.lastTool : "";
    const clientAlias = clientId ? (this.clientAliases[clientId] ?? clientId) : "";
    return { clientId, clientAlias, lastTool };
  }

  setClientAliases(aliases: Record<string, string>): void {
    this.clientAliases = { ...aliases };
  }

  getJobs(): JobRecord[] {
    const merged = new Map<string, JobRecord>();
    for (const liveJob of this.taskRegistry.toJobRecords()) {
      merged.set(liveJob.id, liveJob);
    }

    const liveJobIds = new Set(merged.keys());
    const dbRows = this.listJobsStmt.all(MAX_JOB_ROWS * 2) as Array<Record<string, unknown>>;
    for (const row of dbRows) {
      const id = String(row.id);
      if (merged.has(id)) continue;
      const statusRaw = String(row.status);
      // A RUNNING row without a live task-registry entry belongs to a previous process
      // that exited before the job finished; treat it as interrupted instead of running.
      const status: JobRecord["status"] =
        statusRaw === "RUNNING"
          ? liveJobIds.has(id)
            ? "RUNNING"
            : "CANCELED"
          : statusRaw === "DONE" || statusRaw === "CANCELED"
            ? statusRaw
            : "DONE";
      const startedAt = String(row.started_at);
      const endedAt = typeof row.ended_at === "string" && row.ended_at ? row.ended_at : null;
      const exitCode =
        typeof row.exit_code === "number" && Number.isFinite(row.exit_code)
          ? row.exit_code
          : null;
      const outputTail = typeof row.output_tail === "string" ? row.output_tail : undefined;

      merged.set(id, {
        id,
        command: String(row.command),
        toolSummary: String(row.tool_summary ?? ""),
        running: status === "RUNNING",
        status,
        startedAt,
        elapsed: formatElapsedSafe(startedAt, endedAt),
        exitCode,
        logPath: String(row.log_path ?? ""),
        ...(outputTail ? { outputTail } : {}),
      });
    }

    return [...merged.values()]
      .sort((a, b) => {
        if (a.running !== b.running) return a.running ? -1 : 1;
        return Date.parse(b.startedAt) - Date.parse(a.startedAt);
      })
      .slice(0, MAX_JOB_ROWS);
  }

  buildHandoffHint(): string {
    const active = this.getActiveTask();
    const snapshot = this.getCachedAutoSnapshot();
    const jobs = this.getJobs();
    const runningCount = jobs.filter((j) => j.running).length;
    const failedCount = jobs.filter((j) => !j.running && j.exitCode !== null && j.exitCode !== 0).length;

    const signals: string[] = [];
    if (active) {
      signals.push(`active task "${active.taskTitle}" (${active.status})`);
    }
    if (snapshot.changedFiles.length > 0) {
      signals.push(`${snapshot.changedFiles.length} changed file(s)`);
    }
    if (runningCount > 0) {
      signals.push(`${runningCount} running background job(s)`);
    }
    if (failedCount > 0) {
      signals.push(`${failedCount} recent failed job(s)`);
    }

    if (signals.length === 0) return "";
    return `Workspace "${this.workspaceName}" has ongoing state (${signals.join(", ")}). Call resume_work first before making edits, use update_plan to keep todos current, and call save_handoff before ending your turn.`;
  }

  buildResumeMarkdown(includeRecentCalls = 15): string {
    const active = this.getActiveTask();
    const snapshot = this.getCachedAutoSnapshot();
    const jobs = this.getJobs();
    const runningJobs = jobs.filter((j) => j.running);
    const failedJobs = this.getRecentFailedJobs(5);
    const clampedCalls = Math.max(0, Math.min(30, Math.trunc(includeRecentCalls)));
    const recentCalls: ActivityItem[] =
      clampedCalls > 0 ? this.activityStore.toActivityItems(clampedCalls) : [];

    const hasAnything =
      active !== null ||
      snapshot.changedFiles.length > 0 ||
      runningJobs.length > 0 ||
      failedJobs.length > 0 ||
      recentCalls.length > 0;

    if (!hasAnything) {
      const branchLine = snapshot.branch ? ` (branch: \`${snapshot.branch}\`)` : "";
      return [
        `# Workspace: ${this.workspaceName}${branchLine}`,
        "",
        "Workspace is clean and ready for a new task. No active handoff, changed files, running/failed jobs, or recent tool calls were found.",
        "",
        "Use `update_plan` to track todos, `save_handoff` before ending your turn, and `resume_work` when resuming later.",
      ].join("\n");
    }

    const sections: string[] = [];

    const branchText = snapshot.branch ? ` · Branch: \`${snapshot.branch}\`` : "";
    const stateText = snapshot.autoState ? ` · State: ${snapshot.autoState}` : "";
    sections.push(
      [
        `# Workspace: ${this.workspaceName}${branchText}${stateText}`,
        "",
        "> Tip: Use `resume_work` after context switches, `update_plan` to update todos without overwriting notes, and `save_handoff` before ending your turn.",
      ].join("\n"),
    );

    if (active) {
      const taskLines: string[] = [
        `## Active Task: ${active.taskTitle}`,
        `- Status: \`${active.status}\` · Updated: ${active.updatedAt}`,
      ];
      if (active.summary) {
        taskLines.push("", "### Summary", active.summary);
      }
      if (active.decisions.length > 0) {
        taskLines.push("", "### Decisions", ...active.decisions.map((d) => `- ${d}`));
      }
      if (active.nextSteps.length > 0) {
        taskLines.push("", "### Next Steps", ...active.nextSteps.map((s) => `- ${s}`));
      }
      if (active.openQuestions.length > 0) {
        taskLines.push("", "### Open Questions", ...active.openQuestions.map((q) => `- ${q}`));
      }
      if (active.todos.length > 0) {
        taskLines.push(
          "",
          "### Todos",
          ...active.todos.map((t) => {
            const mark = t.status === "done" ? "x" : t.status === "doing" ? "~" : " ";
            return `- [${mark}] ${t.text}`;
          }),
        );
      }
      sections.push(taskLines.join("\n"));
    } else {
      sections.push("## Active Task\nNo active handoff saved yet.");
    }

    if (snapshot.changedFiles.length > 0 || snapshot.diffStat) {
      const gitHeading = snapshot.branch ? "## Git Changes" : "## Recently Modified Files";
      const gitLines: string[] = [gitHeading];
      if (snapshot.changedFiles.length > 0) {
        const shown = snapshot.changedFiles.slice(0, 30);
        gitLines.push(...shown.map((f) => `- \`${f}\``));
        if (snapshot.changedFiles.length > shown.length) {
          gitLines.push(`- ... and ${snapshot.changedFiles.length - shown.length} more file(s)`);
        }
      }
      if (snapshot.diffStat) {
        const statTrimmed = snapshot.diffStat.slice(0, 800);
        gitLines.push("", "```", statTrimmed, "```");
      }
      sections.push(gitLines.join("\n"));
    }

    if (runningJobs.length > 0 || failedJobs.length > 0) {
      const jobLines: string[] = ["## Background Jobs"];
      if (runningJobs.length > 0) {
        jobLines.push("### Running");
        for (const job of runningJobs) {
          jobLines.push(`- \`${job.id}\` (${job.elapsed}) — \`${truncateLine(job.command, 120)}\``);
          if (job.outputTail) {
            jobLines.push(`  - tail: \`${truncateLine(job.outputTail, 200)}\``);
          }
        }
      }
      if (failedJobs.length > 0) {
        jobLines.push("### Recent Failed");
        for (const job of failedJobs) {
          jobLines.push(
            `- \`${job.id}\` exit \`${job.exitCode}\` (${job.endedAt}) — \`${truncateLine(job.command, 120)}\``,
          );
          if (job.outputTail) {
            jobLines.push(`  - tail: \`${truncateLine(job.outputTail, 240)}\``);
          }
        }
      }
      sections.push(jobLines.join("\n"));
    }

    if (recentCalls.length > 0) {
      const callLines: string[] = [`## Recent Tool Calls (${recentCalls.length})`];
      for (const call of recentCalls) {
        const flag = call.isError ? "ERR" : "OK";
        const detail = truncateLine(call.text || call.detail || "", 120);
        callLines.push(`- [${call.time}] \`${call.tool}\` (${flag}, ${call.durationMs}ms) ${detail}`);
      }
      sections.push(callLines.join("\n"));
    }

    const joined = sections.join("\n\n");
    if (joined.length <= MAX_RESUME_CHARS) return joined;
    const suffix = "\n\n... (truncated to keep snapshot compact)";
    return joined.slice(0, MAX_RESUME_CHARS - suffix.length) + suffix;
  }

  close(): void {
    this.unsubscribeTaskChange();
  }

  private handleTaskChange(record: ManagedTaskRecord): void {
    const rawTail = extractTailChars(record.cleanChunks, MAX_JOB_TAIL_CHARS);
    const outputTail = rawTail ? redactSecrets(rawTail) : "";
    const isRunning = record.status === "RUNNING";
    const exitCode = isRunning ? null : record.exitCode;
    const endedAt = isRunning ? null : (record.endedAtIsoUtc ?? new Date().toISOString());

    this.upsertJobStmt.run(
      record.taskId,
      record.commandLine,
      record.toolSummary,
      record.status,
      exitCode,
      record.startTimeIsoUtc,
      endedAt,
      record.logPath,
      outputTail,
    );

    if (this.onJobChange) {
      const job: JobRecord = {
        id: record.taskId,
        command: record.commandLine,
        toolSummary: record.toolSummary,
        running: isRunning,
        status: record.status,
        startedAt: record.startTimeIsoUtc,
        elapsed: formatElapsedSafe(record.startTimeIsoUtc, endedAt),
        exitCode,
        logPath: record.logPath,
        ...(outputTail ? { outputTail } : {}),
      };
      this.onJobChange(job);
    }
  }

  private getRecentFailedJobs(limit: number): Array<{
    id: string;
    command: string;
    exitCode: number;
    outputTail: string;
    endedAt: string;
  }> {
    const byId = new Map<
      string,
      { id: string; command: string; exitCode: number; outputTail: string; endedAt: string }
    >();

    for (const f of this.taskRegistry.getRecentFailed(limit)) {
      byId.set(f.id, f);
    }

    const dbRows = this.listJobsStmt.all(MAX_JOB_ROWS * 2) as Array<Record<string, unknown>>;
    for (const row of dbRows) {
      const id = String(row.id);
      if (byId.has(id)) continue;
      if (String(row.status) === "RUNNING") continue;
      const exitCode = typeof row.exit_code === "number" ? row.exit_code : 0;
      if (exitCode === 0) continue;
      byId.set(id, {
        id,
        command: String(row.command),
        exitCode,
        outputTail: typeof row.output_tail === "string" ? row.output_tail : "",
        endedAt: typeof row.ended_at === "string" ? row.ended_at : String(row.started_at),
      });
    }

    return [...byId.values()]
      .sort((a, b) => Date.parse(b.endedAt) - Date.parse(a.endedAt))
      .slice(0, limit);
  }

  private computeAutoState(changedCount: number): string {
    const parts: string[] = [];
    if (changedCount > 0) {
      parts.push(`改 ${changedCount} 文件`);
    }

    const runningCount = this.taskRegistry.toJobRecords().filter((j) => j.running).length;
    if (runningCount > 0) {
      parts.push(`后台 ${runningCount} 个`);
    } else {
      const latestFailed = this.getRecentFailedJobs(1)[0];
      if (latestFailed) {
        parts.push(`${classifyCommandLabel(latestFailed.command)} exit ${latestFailed.exitCode}`);
      }
    }

    return parts.length > 0 ? parts.join(" · ") : "暂无活动";
  }

  private rowToHandoff(row: Record<string, unknown>): HandoffRecord {
    const statusRaw = String(row.status);
    const status: "in_progress" | "done" = statusRaw === "done" ? "done" : "in_progress";
    return {
      taskTitle: String(row.title),
      summary: String(row.summary),
      nextSteps: boundStringList(safeJsonParse<string[]>(String(row.next_steps_json ?? "[]"), [])),
      decisions: boundStringList(safeJsonParse<string[]>(String(row.decisions_json ?? "[]"), [])),
      openQuestions: boundStringList(safeJsonParse<string[]>(String(row.open_questions_json ?? "[]"), [])),
      todos: boundTodoList(safeJsonParse<TodoItem[]>(String(row.todos_json ?? "[]"), [])),
      status,
      updatedAt: String(row.updated_at),
    };
  }

  private readMeta<T>(key: string): T | null {
    const row = this.getMetaStmt.get(key) as { value_json: string } | undefined;
    if (!row?.value_json) return null;
    return safeJsonParse<T | null>(row.value_json, null);
  }

  private writeMeta(key: string, value: unknown): void {
    this.upsertMetaStmt.run(key, JSON.stringify(value));
  }
}
