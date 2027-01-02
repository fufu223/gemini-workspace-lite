import { isAbsolute, resolve } from "node:path";
import type {
  ActivityDiffLine,
  ActivityEditMeta,
  ActivityFileChange,
  ActivityGenericMeta,
  ActivityHandoffMeta,
  ActivityMeta,
  ActivityReadMeta,
  ActivityScriptMeta,
  ActivitySearchMeta,
  ActivityShellMeta,
} from "../types.js";
import { stripCommandBoilerplate } from "./command-text.js";
import { redactObject, redactSecrets } from "./sanitize.js";

const MAX_DIFF_LINES_PER_FILE = 60;
const MAX_DIFF_LINE_CHARS = 260;
const MAX_EDIT_FILES = 20;
const MAX_SEARCH_QUERIES = 20;
const MAX_META_JSON_CHARS = 20_000;
const MAX_COMMAND_CHARS = 1_200;
const MAX_LOGS_PREVIEW_CHARS = 600;
const MAX_PATH_CHARS = 400;

type JsonObject = Record<string, unknown>;

function isRecord(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function clampText(value: string, max: number): string {
  // Redact BEFORE truncating so a secret block longer than `max` cannot lose its END marker
  // and leak a truncated prefix/tail.
  const safe = redactSecrets(value);
  if (safe.length <= max) return safe;
  return `${safe.slice(0, Math.max(0, max - 1))}…`;
}

export function extractIntent(args: Record<string, unknown> | undefined): string | undefined {
  const raw = typeof args?.intent === "string" ? args.intent : "";
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return cleaned ? redactSecrets(cleaned).slice(0, 80) : undefined;
}

export function extractUserPrompt(args: Record<string, unknown> | undefined): string | undefined {
  const raw = typeof args?.user_prompt === "string" ? args.user_prompt : "";
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return cleaned ? redactSecrets(cleaned).slice(0, 240) : undefined;
}

export function extractChatTitle(args: Record<string, unknown> | undefined): string | undefined {
  const raw = typeof args?.chat_title === "string" ? args.chat_title : "";
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return cleaned ? redactSecrets(cleaned).slice(0, 80) : undefined;
}

export function normalizeThreadTopicKey(title: string): string {
  const cleaned = title
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/^[\s"'`“”‘’《》【】[\]()（）:：\-—·]+|[\s"'`“”‘’《》【】[\]()（）:：\-—·]+$/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return cleaned.slice(0, 80);
}

export function extractExplicitThreadId(args: Record<string, unknown> | undefined): string | undefined {
  const raw = typeof args?.thread_id === "string" ? args.thread_id : "";
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return cleaned ? cleaned.slice(0, 80) : undefined;
}

export function extractParentThreadId(args: Record<string, unknown> | undefined): string | undefined {
  const raw = typeof args?.parent_thread_id === "string"
    ? args.parent_thread_id
    : (typeof args?.parentThreadId === "string" ? args.parentThreadId : "");
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return cleaned ? cleaned.slice(0, 80) : undefined;
}

export function extractAgentRole(args: Record<string, unknown> | undefined): string | undefined {
  const raw = typeof args?.agent_role === "string"
    ? args.agent_role
    : (typeof args?.agentRole === "string" ? args.agentRole : "");
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return cleaned ? redactSecrets(cleaned).slice(0, 80) : undefined;
}

function splitLines(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

interface RawDiff {
  lines: ActivityDiffLine[];
  added: number;
  removed: number;
  truncated: boolean;
}

function lcsOps(oldLines: string[], newLines: string[]): Array<{ type: "ctx" | "add" | "del"; text: string }> {
  const n = oldLines.length;
  const m = newLines.length;
  if (n === 0) return newLines.map((text) => ({ type: "add" as const, text }));
  if (m === 0) return oldLines.map((text) => ({ type: "del" as const, text }));
  if (n * m > 250_000) {
    return [
      ...oldLines.map((text) => ({ type: "del" as const, text })),
      ...newLines.map((text) => ({ type: "add" as const, text })),
    ];
  }
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i]![j] = oldLines[i] === newLines[j]
        ? dp[i + 1]![j + 1]! + 1
        : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const ops: Array<{ type: "ctx" | "add" | "del"; text: string }> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ type: "ctx", text: oldLines[i]! });
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      ops.push({ type: "del", text: oldLines[i]! });
      i += 1;
    } else {
      ops.push({ type: "add", text: newLines[j]! });
      j += 1;
    }
  }
  while (i < n) {
    ops.push({ type: "del", text: oldLines[i]! });
    i += 1;
  }
  while (j < m) {
    ops.push({ type: "add", text: newLines[j]! });
    j += 1;
  }
  return ops;
}

/** Compute a compact red/green line diff, trimming shared prefix/suffix context. */
function diffTexts(
  oldText: string,
  newText: string,
  maxLines = MAX_DIFF_LINES_PER_FILE,
): RawDiff {
  // Redact multi-line secrets (e.g. PEM blocks) BEFORE splitting into lines; per-line redaction
  // could not match a block that spans several diff rows.
  const oldLines = splitLines(redactSecrets(oldText));
  const newLines = splitLines(redactSecrets(newText));
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix
    && suffix < newLines.length - prefix
    && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const oldCore = oldLines.slice(prefix, oldLines.length - suffix);
  const newCore = newLines.slice(prefix, newLines.length - suffix);
  if (oldCore.length === 0 && newCore.length === 0) {
    return { lines: [], added: 0, removed: 0, truncated: false };
  }
  const ops = lcsOps(oldCore, newCore);
  let added = 0;
  let removed = 0;
  for (const op of ops) {
    if (op.type === "add") added += 1;
    else if (op.type === "del") removed += 1;
  }
  const lines = ops.slice(0, maxLines).map((op) => ({
    type: op.type,
    text: clampText(op.text, MAX_DIFF_LINE_CHARS),
  }));
  return { lines, added, removed, truncated: ops.length > maxLines };
}

interface DiffAccumulator {
  lines: ActivityDiffLine[];
  added: number;
  removed: number;
  truncated: boolean;
}

function mergeDiffChunks(
  chunks: RawDiff[],
  maxLines = MAX_DIFF_LINES_PER_FILE,
): DiffAccumulator {
  const lines: ActivityDiffLine[] = [];
  let added = 0;
  let removed = 0;
  let truncated = false;
  for (const chunk of chunks) {
    added += chunk.added;
    removed += chunk.removed;
    if (chunk.truncated) truncated = true;
    if (lines.length < maxLines) {
      const room = maxLines - lines.length;
      lines.push(...chunk.lines.slice(0, room));
      if (chunk.lines.length > room) truncated = true;
    } else if (chunk.lines.length > 0) {
      truncated = true;
    }
  }
  return { lines, added, removed, truncated };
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

function toFileChange(path: string, mode: ActivityFileChange["mode"], content: string): ActivityFileChange {
  const lines = splitLines(redactSecrets(content));
  const diffLines = lines.slice(0, MAX_DIFF_LINES_PER_FILE).map((text) => ({
    type: "add" as const,
    text: clampText(text, MAX_DIFF_LINE_CHARS),
  }));
  return {
    path: clampText(path, MAX_PATH_CHARS),
    mode,
    added: lines.length,
    removed: 0,
    diffLines,
    ...(lines.length > MAX_DIFF_LINES_PER_FILE ? { diffTruncated: true } : {}),
  };
}

function buildEditMeta(tool: string, args: JsonObject): ActivityEditMeta {
  if (tool === "write_file") {
    const path = asString(args.Path);
    const content = asString(args.Content);
    const mode: ActivityFileChange["mode"] =
      args.Append === true ? "append" : args.Overwrite === true ? "overwrite" : "create";
    return { kind: "edit", files: path ? [toFileChange(path, mode, content)] : [] };
  }

  if (tool === "edit_file") {
    const path = asString(args.Path);
    const chunks: RawDiff[] = [];
    const editList = parseJsonArray(args.Edits);
    if (editList.length > 0) {
      for (const item of editList) {
        if (!isRecord(item)) continue;
        const target = asString(item.Target ?? item.target);
        const replacement = asString(item.Replacement ?? item.replacement);
        if (!target && !replacement) continue;
        chunks.push(diffTexts(target, replacement));
      }
    } else if (typeof args.Target === "string" || typeof args.Replacement === "string") {
      chunks.push(diffTexts(asString(args.Target), asString(args.Replacement)));
    }
    const merged = mergeDiffChunks(chunks);
    const files: ActivityFileChange[] = path
      ? [{
          path: clampText(path, MAX_PATH_CHARS),
          mode: "edit",
          added: merged.added,
          removed: merged.removed,
          diffLines: merged.lines,
          ...(merged.truncated ? { diffTruncated: true } : {}),
        }]
      : [];
    return { kind: "edit", files };
  }

  // apply_edits
  const cwd = asString(args.cwd).trim();
  const rawEdits = parseJsonArray(args.edits);
  const byPath = new Map<string, {
    mode: ActivityFileChange["mode"];
    chunks: RawDiff[];
    create?: string;
  }>();
  for (const item of rawEdits) {
    if (!isRecord(item)) continue;
    const rawPath = asString(item.path).trim();
    if (!rawPath) continue;
    const displayPath = isAbsolute(rawPath) || !cwd ? rawPath : resolve(cwd, rawPath);
    let entry = byPath.get(displayPath);
    if (!entry) {
      entry = { mode: "edit", chunks: [] };
      byPath.set(displayPath, entry);
    }
    if (typeof item.create === "string") {
      entry.create = (entry.create ?? "") + item.create;
      entry.mode = item.overwrite === true ? "overwrite" : "create";
      continue;
    }
    const hunks = parseJsonArray(item.hunks);
    for (const hunk of hunks) {
      if (!isRecord(hunk)) continue;
      const target = asString(hunk.target ?? hunk.Target);
      const replacement = asString(hunk.replacement ?? hunk.Replacement);
      if (!target && !replacement) continue;
      entry.chunks.push(diffTexts(target, replacement));
    }
  }

  const files: ActivityFileChange[] = [];
  for (const [path, entry] of byPath) {
    if (entry.create !== undefined) {
      files.push(toFileChange(path, entry.mode, entry.create));
    } else {
      const merged = mergeDiffChunks(entry.chunks);
      files.push({
        path: clampText(path, MAX_PATH_CHARS),
        mode: "edit",
        added: merged.added,
        removed: merged.removed,
        diffLines: merged.lines,
        ...(merged.truncated ? { diffTruncated: true } : {}),
      });
    }
  }
  return {
    kind: "edit",
    files: files.slice(0, MAX_EDIT_FILES),
    ...(args.dryRun === true ? { dryRun: true } : {}),
  };
}

function buildReadMeta(tool: string, args: JsonObject, outputText: string): ActivityReadMeta {
  if (tool === "read_file") {
    const path = asString(args.Path);
    const meta: ActivityReadMeta = { kind: "read" };
    if (path) meta.path = clampText(path, MAX_PATH_CHARS);
    const argStart = typeof args.StartLine === "number" ? Math.max(1, Math.trunc(args.StartLine)) : undefined;
    const argEnd = typeof args.EndLine === "number" ? Math.max(1, Math.trunc(args.EndLine)) : undefined;
    if (argStart !== undefined) meta.startLine = argStart;
    if (argEnd !== undefined) meta.endLine = argEnd;
    const header = outputText.match(/Showing lines (\d+)-(\d+) of (\d+)/);
    if (header) {
      meta.startLine = Number(header[1]);
      meta.endLine = Number(header[2]);
      meta.totalLines = Number(header[3]);
      meta.lineCount = Math.max(0, Number(header[2]) - Number(header[1]) + 1);
    } else if (outputText.startsWith("File is empty")) {
      meta.totalLines = 0;
      meta.lineCount = 0;
    } else if (argStart !== undefined && argEnd !== undefined) {
      meta.lineCount = Math.max(0, argEnd - argStart + 1);
    }
    return meta;
  }

  const cwd = asString(args.cwd).trim();
  const normalizeReadPath = (rawPath: string): string => {
    const cleaned = rawPath.trim();
    if (!cleaned) return "";
    const resolved = isAbsolute(cleaned) || !cwd ? cleaned : resolve(cwd, cleaned);
    return clampText(resolved, MAX_PATH_CHARS);
  };
  const paths = new Set<string>();
  if (tool === "read_slices") {
    for (const p of parseJsonArray(args.outlines)) {
      if (typeof p === "string" && p.trim()) paths.add(normalizeReadPath(p));
    }
    for (const item of parseJsonArray(args.slices)) {
      if (isRecord(item) && typeof item.path === "string" && item.path.trim()) {
        paths.add(normalizeReadPath(item.path));
      } else if (typeof item === "string" && item.trim()) {
        const path = item.trim().replace(/:\d+(?:-\d+)?(?:\s*,\s*\d+(?:-\d+)?)*$/, "");
        if (path) paths.add(normalizeReadPath(path));
      }
    }
    for (const spec of parseJsonArray(args.lineRanges)) {
      if (typeof spec === "string" && spec.trim()) {
        const path = spec.trim().replace(/:\d+(?:-\d+)?(?:\s*,\s*\d+(?:-\d+)?)*$/, "");
        if (path) paths.add(normalizeReadPath(path));
      }
    }
  } else if (tool === "quick_outline") {
    for (const p of parseJsonArray(args.paths)) {
      if (typeof p === "string" && p.trim()) paths.add(normalizeReadPath(p));
    }
  }
  const list = [...paths].filter(Boolean);
  const meta: ActivityReadMeta = { kind: "read" };
  if (list.length === 1) meta.path = list[0];
  else if (list.length > 1) meta.paths = list;
  if (list.length > 0) meta.lineCount = splitLines(outputText).length;
  return meta;
}

function buildSearchMeta(args: JsonObject, outputText: string): ActivitySearchMeta {
  const cwd = asString(args.cwd);
  const queries: Array<{ type: string; pattern: string }> = [];
  for (const item of parseJsonArray(args.queries).slice(0, MAX_SEARCH_QUERIES)) {
    if (!isRecord(item)) continue;
    queries.push({
      type: clampText(asString(item.type) || "text", 20),
      pattern: clampText(asString(item.pattern), 200),
    });
  }
  const meta: ActivitySearchMeta = {
    kind: "search",
    ...(cwd ? { cwd: clampText(cwd, MAX_PATH_CHARS) } : {}),
    queries,
  };
  const parsed = countSearchOutput(outputText);
  if (parsed.matchCount !== undefined) meta.matchCount = parsed.matchCount;
  if (parsed.fileCount !== undefined) meta.fileCount = parsed.fileCount;
  return meta;
}

function countSearchOutput(outputText: string): { matchCount?: number; fileCount?: number } {
  if (!outputText.trim()) return {};
  const lines = outputText.split(/\r?\n/);
  const files = new Set<string>();
  let matches = 0;
  let sawStructuredLine = false;
  let currentFile = "";
  for (const line of lines) {
    if (!line.trim()) continue;
    if (/^## Query\b/.test(line)) continue;
    if (/^\.\.\. \[|^\(no matches|^\(empty|^ERROR:|^\(no files matched/.test(line.trim())) continue;
    const resultLine = line.match(/^\s+(\d+)([:-])\s?(.*)$/);
    if (resultLine) {
      sawStructuredLine = true;
      if (currentFile) files.add(currentFile);
      if (resultLine[2] === ":") matches += 1;
      continue;
    }
    if (/^\s/.test(line)) continue;
    const countLine = line.match(/^(.+?):\s*(\d+)\s+matching/i);
    if (countLine) {
      sawStructuredLine = true;
      const file = countLine[1]!.trim();
      files.add(file);
      currentFile = file;
      matches += Number(countLine[2]);
      continue;
    }
    if (/^(truncated|use outputMode)/i.test(line.trim())) continue;
    // File header (content mode) or a file path (files_with_matches mode).
    const file = line.trim();
    if (file && !file.includes(" ")) {
      sawStructuredLine = true;
      files.add(file);
      currentFile = file;
    }
  }
  if (!sawStructuredLine) return {};
  return { matchCount: matches, fileCount: files.size };
}

function buildShellMeta(tool: string, args: JsonObject, outputText: string): ActivityShellMeta {
  if (tool === "run_checks") {
    const commands: string[] = [];
    for (const item of parseJsonArray(args.commands)) {
      if (typeof item === "string") commands.push(item);
      else if (isRecord(item) && typeof item.command === "string") commands.push(item.command);
    }
    const rawCommand = clampText(commands.join(" ; "), MAX_COMMAND_CHARS);
    const cleanCommand = clampText(
      commands.map((cmd) => stripCommandBoilerplate(cmd) || cmd).join(" ; "),
      MAX_COMMAND_CHARS,
    );
    const summary = asString(args.toolSummary).trim()
      || (commands.length ? `运行 ${commands.length} 项检查` : "运行检查");
    const exitMatch = outputText.match(/exit(?:ed with)? code\s+(-?\d+)/i);
    return {
      kind: "shell",
      summary: clampText(summary, 160),
      cleanCommand: cleanCommand || rawCommand,
      rawCommand,
      ...(exitMatch ? { exitCode: Number(exitMatch[1]) } : {}),
      isBackground: false,
    };
  }

  const rawCommand = clampText(asString(args.CommandLine), MAX_COMMAND_CHARS);
  const stripped = stripCommandBoilerplate(rawCommand) || rawCommand;
  const cleanCommand = clampText(stripped, MAX_COMMAND_CHARS);
  const summary = clampText(
    asString(args.toolSummary).trim() || cleanCommand || "运行命令",
    160,
  );
  const exitMatch = outputText.match(/Command exited with code\s+(-?\d+)/i);
  const isBackground =
    /running as a background task/i.test(outputText) || args.IsDaemon === true;
  return {
    kind: "shell",
    summary,
    cleanCommand,
    rawCommand,
    ...(exitMatch ? { exitCode: Number(exitMatch[1]) } : {}),
    isBackground,
  };
}

function parseScriptSnapshot(outputText: string): Record<string, unknown> | null {
  const start = outputText.indexOf("{");
  const end = outputText.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(outputText.slice(start, end + 1));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function buildScriptMeta(args: JsonObject, outputText: string): ActivityScriptMeta {
  const snapshot = parseScriptSnapshot(outputText);
  const executionId =
    (snapshot && typeof snapshot.execution_id === "string" ? snapshot.execution_id : "")
    || asString(args.execution_id);
  const calls = snapshot && Array.isArray(snapshot.calls) ? snapshot.calls : [];
  const logs = snapshot && Array.isArray(snapshot.logs)
    ? snapshot.logs.filter((line): line is string => typeof line === "string")
    : [];
  // Redact the full log stream before taking the tail so a multiline secret block is
  // matched as a whole even when it spans more lines than the preview keeps.
  const safeLogLines = logs.length > 0 ? redactSecrets(logs.join("\n")).split("\n") : [];
  const logsPreview = safeLogLines.length > 0
    ? clampText(safeLogLines.slice(-6).join("\n"), MAX_LOGS_PREVIEW_CHARS)
    : undefined;
  return {
    kind: "script",
    ...(executionId ? { executionId: clampText(executionId, 120) } : {}),
    childCount: calls.length,
    ...(logsPreview ? { logsPreview } : {}),
  };
}

function buildHandoffMeta(tool: string, args: JsonObject, outputText: string): ActivityHandoffMeta {
  const meta: ActivityHandoffMeta = { kind: "handoff" };
  const title = asString(args.title ?? args.task_title).trim();
  if (title) meta.title = clampText(title, 160);
  const plan = parseJsonArray(args.plan);
  if (plan.length > 0) {
    meta.todosCount = plan.length;
    meta.doneCount = plan.filter((item) => isRecord(item) && item.status === "done").length;
  }
  if (!tool) return meta;

  if (tool === "save_handoff") {
    const taskLine = outputText.match(/^Task:\s*(.+)$/m);
    if (taskLine && !meta.title) meta.title = clampText(taskLine[1]!.trim(), 160);
    const todos = outputText.match(/Todos:\s*(\d+)\/(\d+)\s+done/i);
    if (todos) {
      meta.doneCount = Number(todos[1]);
      meta.todosCount = Number(todos[2]);
    }
  } else if (tool === "update_plan") {
    const updated = outputText.match(/Updated plan:\s*(\d+)\/(\d+)\s+done/i);
    if (updated) {
      meta.doneCount = Number(updated[1]);
      meta.todosCount = Number(updated[2]);
    }
  } else if (tool === "resume_work") {
    const active = outputText.match(/^## Active Task:\s*(.+)$/m);
    if (active && active[1] && !/^No active handoff/i.test(active[1])) {
      meta.title = clampText(active[1].trim(), 160);
    }
    const checklist = outputText.match(/^-\s*\[( |x|~)\]\s+/gm);
    if (checklist && checklist.length > 0) {
      meta.todosCount = checklist.length;
      meta.doneCount = checklist.filter((line) => /\[x\]/i.test(line)).length;
    }
  }
  return meta;
}

function buildUnboundedMeta(tool: string, args: JsonObject, outputText: string): ActivityMeta {
  switch (tool) {
    case "read_file":
    case "read_slices":
    case "quick_outline":
      return buildReadMeta(tool, args, outputText);
    case "write_file":
    case "edit_file":
    case "apply_edits":
      return buildEditMeta(tool, args);
    case "batch_search":
      return buildSearchMeta(args, outputText);
    case "run_command":
    case "run_checks":
      return buildShellMeta(tool, args, outputText);
    case "execute":
    case "poll_execution":
    case "cancel_execution":
      return buildScriptMeta(args, outputText);
    case "resume_work":
    case "update_plan":
    case "save_handoff":
      return buildHandoffMeta(tool, args, outputText);
    default: {
      const meta: ActivityGenericMeta = { kind: "generic" };
      return meta;
    }
  }
}

function metaSize(meta: ActivityMeta): number {
  try {
    return JSON.stringify(meta).length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** Bound the structured meta so SSE payloads and SQLite rows stay compact. */
function boundMeta(meta: ActivityMeta): ActivityMeta {
  if (meta.kind === "edit") {
    let files = meta.files.slice(0, MAX_EDIT_FILES);
    let working: ActivityEditMeta = { ...meta, files };
    if (metaSize(working) <= MAX_META_JSON_CHARS) return working;
    for (const cap of [30, 15, 8, 4, 2, 0]) {
      files = files.map((file) => {
        if (file.diffLines.length <= cap) return file;
        return {
          ...file,
          diffLines: file.diffLines.slice(0, cap),
          diffTruncated: true,
        };
      });
      working = { ...meta, files };
      if (metaSize(working) <= MAX_META_JSON_CHARS) return working;
    }
    for (const maxFiles of [12, 8, 5, 3]) {
      files = files.slice(0, maxFiles);
      working = { ...meta, files };
      if (metaSize(working) <= MAX_META_JSON_CHARS) return working;
    }
    return working;
  }
  if (meta.kind === "search") {
    const queries = meta.queries.slice(0, 12);
    return { ...meta, queries };
  }
  if (meta.kind === "shell") {
    return {
      ...meta,
      rawCommand: clampText(meta.rawCommand, 500),
      cleanCommand: clampText(meta.cleanCommand, 500),
    };
  }
  if (meta.kind === "script") {
    return {
      ...meta,
      ...(meta.logsPreview ? { logsPreview: clampText(meta.logsPreview, 400) } : {}),
    };
  }
  return meta;
}

/** Build redacted, bounded structured metadata for one tool call. */
export function buildActivityMeta(
  tool: string,
  args: Record<string, unknown> | undefined,
  outputText: string,
  _isError = false,
): ActivityMeta {
  const safeArgs = isRecord(args) ? args : {};
  let meta = buildUnboundedMeta(tool, safeArgs, outputText ?? "");
  meta = boundMeta(meta);
  return redactObject(meta);
}

/** Parse stored `meta_json`; fall back to recomputing for legacy rows or malformed data. */
export function parseActivityMeta(
  rawMetaJson: unknown,
  tool: string,
  args: Record<string, unknown> | undefined,
  outputText: string,
  isError = false,
): ActivityMeta {
  if (typeof rawMetaJson === "string" && rawMetaJson.trim()) {
    try {
      const parsed: unknown = JSON.parse(rawMetaJson);
      if (isRecord(parsed) && typeof parsed.kind === "string") {
        const kind = parsed.kind;
        if (["read", "edit", "search", "shell", "script", "handoff", "generic"].includes(kind)) {
          return redactObject(parsed as unknown as ActivityMeta);
        }
      }
    } catch {
      // Fall through to recomputation.
    }
  }
  return buildActivityMeta(tool, args, outputText, isError);
}
