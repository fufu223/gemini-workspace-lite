import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { redactSecrets } from "../engine/sanitize.js";
import type { TunnelSnapshot } from "../types.js";

const execFileAsync = promisify(execFile);
const MAX_LOG_LINES = 120;
const LOG_NOTIFY_THROTTLE_MS = 250;

export interface TunnelManagerOptions {
  binPath: string;
  configPath: string;
  onChange?: (snapshot: TunnelSnapshot) => void;
}

function formatLogTimestamp(date = new Date()): string {
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function decodeOutputChunk(chunk: Buffer | string): string {
  if (typeof chunk === "string") return chunk;
  try {
    const utf8 = new TextDecoder("utf-8", { fatal: true }).decode(chunk);
    return utf8;
  } catch {
    try {
      return new TextDecoder("gbk").decode(chunk);
    } catch {
      return chunk.toString("utf8");
    }
  }
}

export class TunnelManager {
  private readonly binPath: string;
  private readonly configPath: string;
  private readonly onChange?: (snapshot: TunnelSnapshot) => void;

  private child: ChildProcess | null = null;
  private logs: string[] = [];
  private lastError?: string;
  private stdoutRemainder = "";
  private stderrRemainder = "";
  private emitTimer?: NodeJS.Timeout;
  private stopping = false;

  constructor(options: TunnelManagerOptions) {
    this.binPath = options.binPath;
    this.configPath = options.configPath;
    this.onChange = options.onChange;
  }

  getSnapshot(): TunnelSnapshot {
    const running = Boolean(this.child && this.child.exitCode === null && !this.child.killed);
    return {
      running,
      configPath: this.configPath,
      binExists: existsSync(this.binPath),
      pid: running ? (this.child?.pid ?? null) : null,
      logs: [...this.logs],
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  isRunning(): boolean {
    return Boolean(this.child && this.child.exitCode === null && !this.child.killed);
  }

  async start(): Promise<TunnelSnapshot> {
    if (this.isRunning()) {
      return this.getSnapshot();
    }

    if (!existsSync(this.binPath)) {
      this.setLastError(`未找到 cloudflared 可执行文件：${this.binPath}`);
      this.pushLine("error", this.lastError!);
      this.emitNow();
      throw new Error(this.lastError);
    }

    if (!existsSync(this.configPath)) {
      this.setLastError(`未找到隧道配置文件：${this.configPath}`);
      this.pushLine("error", this.lastError!);
      this.emitNow();
      throw new Error(this.lastError);
    }

    this.stopping = false;
    this.lastError = undefined;
    this.stdoutRemainder = "";
    this.stderrRemainder = "";

    const child = spawn(this.binPath, ["tunnel", "--config", this.configPath, "run"], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    this.child = child;
    this.pushLine("info", `已启动 cloudflared (PID ${child.pid ?? "?"})`);
    this.emitNow();

    child.stdout?.on("data", (chunk: Buffer | string) => {
      this.handleStreamChunk("stdout", chunk);
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      this.handleStreamChunk("stderr", chunk);
    });

    child.once("error", (err) => {
      this.setLastError(`cloudflared 启动失败：${err.message}`);
      this.pushLine("error", this.lastError!);
      if (this.child === child) {
        this.child = null;
      }
      this.emitNow();
    });

    child.once("exit", (code, signal) => {
      this.flushRemainders();
      const reason = signal ? `信号 ${signal}` : `退出码 ${code ?? "unknown"}`;
      this.pushLine(this.stopping || code === 0 ? "info" : "warn", `cloudflared 已退出（${reason}）`);
      if (!this.stopping && code !== 0 && code !== null) {
        this.setLastError(`cloudflared 异常退出（${reason}）`);
      }
      if (this.child === child) {
        this.child = null;
      }
      this.stopping = false;
      this.emitNow();
    });

    return this.getSnapshot();
  }

  async stop(): Promise<TunnelSnapshot> {
    const child = this.child;
    if (!child || child.exitCode !== null) {
      this.child = null;
      this.emitNow();
      return this.getSnapshot();
    }

    this.stopping = true;
    const pid = child.pid;
    const exited = new Promise<void>((resolve) => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, 4_000);
      timer.unref();
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });

    if (process.platform === "win32" && typeof pid === "number") {
      try {
        await execFileAsync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
          windowsHide: true,
          timeout: 5_000,
        });
      } catch {
        try {
          child.kill();
        } catch {
          // Process may have already exited.
        }
      }
    } else {
      try {
        child.kill("SIGTERM");
      } catch {
        // Process may have already exited.
      }
    }

    await exited;
    if (this.child === child) {
      this.child = null;
    }
    this.stopping = false;
    this.emitNow();
    return this.getSnapshot();
  }

  private setLastError(message: string): void {
    this.lastError = redactSecrets(message);
  }

  private handleStreamChunk(source: "stdout" | "stderr", chunk: Buffer | string): void {
    const decoded = decodeOutputChunk(chunk).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const combined = (source === "stdout" ? this.stdoutRemainder : this.stderrRemainder) + decoded;
    const lines = combined.split("\n");
    const remainder = lines.pop() ?? "";
    if (source === "stdout") {
      this.stdoutRemainder = remainder;
    } else {
      this.stderrRemainder = remainder;
    }

    let appended = false;
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      this.pushLine(source, line);
      appended = true;
    }
    if (appended) {
      this.scheduleEmit();
    }
  }

  private flushRemainders(): void {
    if (this.stdoutRemainder.trim()) {
      this.pushLine("stdout", this.stdoutRemainder.trim());
      this.stdoutRemainder = "";
    }
    if (this.stderrRemainder.trim()) {
      this.pushLine("stderr", this.stderrRemainder.trim());
      this.stderrRemainder = "";
    }
  }

  private pushLine(tag: string, message: string): void {
    const sanitized = redactSecrets(message);
    const entry = `[${formatLogTimestamp()}] [${tag}] ${sanitized}`;
    this.logs.push(entry);
    if (this.logs.length > MAX_LOG_LINES) {
      this.logs.splice(0, this.logs.length - MAX_LOG_LINES);
    }
  }

  private scheduleEmit(): void {
    if (!this.onChange || this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = undefined;
      this.onChange?.(this.getSnapshot());
    }, LOG_NOTIFY_THROTTLE_MS);
    this.emitTimer.unref();
  }

  private emitNow(): void {
    if (this.emitTimer) {
      clearTimeout(this.emitTimer);
      this.emitTimer = undefined;
    }
    this.onChange?.(this.getSnapshot());
  }
}
