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

export interface ActivityItem {
  id: string;
  time: string;
  createdAt: string;
  tool: string;
  icon: string;
  session: string;
  clientId?: string;
  text: string;
  state: "ok" | "warn" | "run";
  meta: string;
  detail: string;
  durationMs: number;
  isError: boolean;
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

export interface WriteLeaseInfo {
  holderClientId: string;
  holderAlias: string;
  acquiredAt: string;
  expiresAt: string;
}

export interface SessionSummary {
  sessionId: string;
  clientId: string;
  clientAlias: string;
  calls: number;
  errors: number;
  lastAt: string;
  active: boolean;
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
  sessions: number;
  subagents: number;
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
  progress: number;
  progressText: string;
  readOnly: boolean;
  pathJail: boolean;
  codeMode: boolean;
  writeLease: WriteLeaseInfo | null;
  archivedCount: number;
  sessionSummaries: SessionSummary[];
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

export type ConsoleSseEventType = "state" | "workspace" | "activity" | "job" | "tunnel";

export interface ConsoleSseEvent {
  type: ConsoleSseEventType;
  workspaceId?: string;
  payload: unknown;
  ts: string;
}
