export const DEFAULT_MCP_PORT = 7676;
export const DEFAULT_CONSOLE_PORT = 17890;
export const LITE_VERSION = "1.0.0";

export type WorkspaceStatus = "running" | "idle" | "stopped";

export interface WorkspaceConfig {
  id: string;
  name: string;
  path: string;
  host: string;
  aliasHosts?: string[];
  skillPaths: string[];
  disabledSkills?: string[];
  codeMode?: boolean;
  readOnly?: boolean;
  pathJail?: boolean;
  writeLeaseTtlMs?: number;
  autoStart?: boolean;
  clientAliases?: Record<string, string>;
  sessionAliases?: Record<string, string>;
  createdAt: string;
}

export interface GlobalConfig {
  configVersion: 1;
  mcpPort: number;
  consolePort: number;
  tunnelConfigPath: string;
  cloudflaredBin: string;
  workspaces: WorkspaceConfig[];
}

export interface TodoItem {
  text: string;
  status: "done" | "doing" | "todo";
}

export interface JobRecord {
  id: string;
  command: string;
  toolSummary: string;
  running: boolean;
  status: "RUNNING" | "DONE" | "CANCELED";
  startedAt: string;
  elapsed: string;
  exitCode: number | null;
  logPath: string;
  outputTail?: string;
}

export type ActivityMetaKind = "read" | "edit" | "search" | "shell" | "script" | "handoff" | "generic";

export interface ActivityDiffLine {
  type: "ctx" | "add" | "del";
  text: string;
}

export interface ActivityFileChange {
  path: string;
  mode: "edit" | "create" | "overwrite" | "append";
  added: number;
  removed: number;
  diffLines: ActivityDiffLine[];
  diffTruncated?: boolean;
}

export interface ActivityReadMeta {
  kind: "read";
  path?: string;
  paths?: string[];
  startLine?: number;
  endLine?: number;
  totalLines?: number;
  lineCount?: number;
}

export interface ActivityEditMeta {
  kind: "edit";
  files: ActivityFileChange[];
  dryRun?: boolean;
}

export interface ActivitySearchMeta {
  kind: "search";
  cwd?: string;
  queries: Array<{ type: string; pattern: string }>;
  matchCount?: number;
  fileCount?: number;
}

export interface ActivityShellMeta {
  kind: "shell";
  summary: string;
  cleanCommand: string;
  rawCommand: string;
  exitCode?: number;
  isBackground?: boolean;
}

export interface ActivityScriptMeta {
  kind: "script";
  executionId?: string;
  childCount: number;
  logsPreview?: string;
}

export interface ActivityHandoffMeta {
  kind: "handoff";
  title?: string;
  todosCount?: number;
  doneCount?: number;
}

export interface ActivityGenericMeta {
  kind: "generic";
}

export type ActivityMeta =
  | ActivityReadMeta
  | ActivityEditMeta
  | ActivitySearchMeta
  | ActivityShellMeta
  | ActivityScriptMeta
  | ActivityHandoffMeta
  | ActivityGenericMeta;

export interface ActivityItem {
  id: string;
  callId?: string;
  parentCallId?: string;
  threadId?: string;
  userPrompt?: string;
  intent?: string;
  time: string;
  createdAt: string;
  tool: string;
  icon: string;
  session: string;
  clientId?: string;
  clientAlias?: string;
  text: string;
  state: "ok" | "warn" | "run";
  meta: ActivityMeta;
  detail: string;
  argsPreview?: string;
  outputPreview?: string;
  durationMs: number;
  isError: boolean;
  /** Present on live SSE payloads (start/finish); never persisted. */
  phase?: "start" | "finish";
}

export interface ThreadSummary {
  id: string;
  clientId: string;
  title: string;
  webChatId?: string;
  mirrorStreaming?: boolean;
  kind?: "main" | "subagent";
  parentThreadId?: string;
  agentRole?: string;
  status: "active" | "archived";
  createdAt: string;
  updatedAt: string;
  running: boolean;
}

export interface MirrorTurn {
  id: number;
  threadId: string;
  webChatId: string;
  turnIndex: number;
  userText: string;
  thoughtsText: string;
  assistantText: string;
  streaming: boolean;
  startedAt: string;
  updatedAt: string;
}

export interface MirrorTurnInput {
  turnIndex: number;
  userText: string;
  thoughtsText?: string;
  assistantText?: string;
  streaming?: boolean;
}

export interface MirrorSyncPayload {
  workspaceId: string;
  clientId?: string;
  webChatId: string;
  title?: string;
  url?: string;
  turns: MirrorTurnInput[];
}

export interface MirrorSyncResult {
  thread: ThreadSummary;
  turns: MirrorTurn[];
  changed: boolean;
}

export interface HandoffRecord {
  taskTitle: string;
  summary: string;
  nextSteps: string[];
  decisions: string[];
  openQuestions: string[];
  todos: TodoItem[];
  status: "in_progress" | "done";
  updatedAt: string;
}

export interface ArchivedTaskItem {
  id: number;
  title: string;
  summary: string;
  todosCount: number;
  doneCount: number;
  status: string;
  updatedAt: string;
}

export type WriteLeaseScope = "file" | "workspace";

export interface WriteLeaseInfo {
  holderClientId: string;
  holderAlias: string;
  acquiredAt: string;
  expiresAt: string;
}

export interface WriteLeaseEntry extends WriteLeaseInfo {
  scope: WriteLeaseScope;
  path?: string;
  inFlight: boolean;
}

export type AccountStatus = "running" | "recent" | "connected" | "offline";

export interface AccountHeldLease {
  scope: WriteLeaseScope;
  path?: string;
  expiresAt: string;
}

export type SessionRosterStatus = "running" | "recent" | "connected" | "idle";

export interface InFlightToolInfo {
  tool: string;
  summary: string;
  startedAt: string;
}

export interface SessionSummary {
  sessionId: string;
  clientId: string;
  clientAlias: string;
  calls: number;
  errors: number;
  lastAt: string;
  /** True when the session is running or called a tool within the active window. */
  active: boolean;
  label: string;
  labelSource: "manual" | "auto";
  status: SessionRosterStatus;
  inFlight: number;
  currentTools: InFlightToolInfo[];
  lastTool: string;
  lastText: string;
  /** Initialize clientInfo captured from the live MCP session, when available. */
  clientName?: string;
  clientVersion?: string;
}

export interface AccountSummary {
  clientId: string;
  label: string;
  labelSource: "manual" | "auto";
  clientName?: string;
  status: AccountStatus;
  openSessions: number;
  activeSessions: number;
  calls: number;
  errors: number;
  lastAt: string;
  currentTools: InFlightToolInfo[];
  lastTool: string;
  lastText: string;
  heldLeases: AccountHeldLease[];
  sessions: SessionSummary[];
}

export interface SkillSummary {
  name: string;
  description: string;
  path: string;
  source?: string;
  enabled?: boolean;
}

export interface WorkspaceSnapshot {
  id: string;
  name: string;
  path: string;
  host: string;
  aliasHosts: string[];
  status: WorkspaceStatus;
  /** Open MCP connections (initialize → close). */
  sessions: number;
  /** Legacy alias of activeSessions. */
  subagents: number;
  /** MCP sessions currently executing a tool or active within the recent window. */
  activeSessions: number;
  /** Running background jobs (kept separate from activeSessions). */
  runningJobs: number;
  updated: string;
  lastClient: string;
  clientAlias: string;
  lastTool: string;
  autoState: string;
  branch: string;
  taskTitle: string;
  handoff: string;
  todos: TodoItem[];
  jobs: JobRecord[];
  skills: SkillSummary[];
  activities: ActivityItem[];
  activityTotal: number;
  progress: number;
  progressText: string;
  readOnly: boolean;
  pathJail: boolean;
  codeMode: boolean;
  writeLease: WriteLeaseInfo | null;
  writeLeases: WriteLeaseEntry[];
  archivedCount: number;
  sessionSummaries: SessionSummary[];
  accountSummaries: AccountSummary[];
  threads: ThreadSummary[];
}

export interface TunnelSnapshot {
  running: boolean;
  configPath: string;
  binExists: boolean;
  pid: number | null;
  logs: string[];
  lastError?: string;
}

export interface ConsoleStateResponse {
  version: string;
  mcpPort: number;
  consolePort: number;
  workspaces: WorkspaceSnapshot[];
  tunnel: TunnelSnapshot;
}

export type ConsoleSseEventType = "state" | "workspace" | "activity" | "mirror" | "job" | "tunnel";

export interface ConsoleSseEvent {
  type: ConsoleSseEventType;
  workspaceId?: string;
  payload: unknown;
  ts: string;
}
