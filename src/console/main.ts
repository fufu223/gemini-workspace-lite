import { randomBytes } from "node:crypto";
import type { Server } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigStore } from "../runtime/config-store.js";
import { acquireInstanceLock } from "../runtime/instance-lock.js";
import { McpGateway } from "../runtime/mcp-gateway.js";
import { TunnelManager } from "../runtime/tunnel-manager.js";
import {
  DEFAULT_CONSOLE_PORT,
  DEFAULT_MCP_PORT,
  LITE_VERSION,
  type ConsoleSseEvent,
  type TunnelSnapshot,
} from "../types.js";
import { createConsoleServer } from "./console-server.js";

function parsePortEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw || !raw.trim()) return fallback;
  const num = Number(raw.trim());
  if (!Number.isInteger(num) || num < 1 || num > 65_535) {
    throw new Error(`环境变量 ${name} 端口无效：“${raw}”（需要 1~65535 之间的整数）。`);
  }
  return num;
}

function listenServer(
  listener: { listen: (port: number, host: string, cb: () => void) => Server },
  port: number,
  host: string,
): Promise<Server> {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = listener.listen(port, host, () => {
      server.removeListener("error", onError);
      resolvePromise(server);
    });
    const onError = (err: Error): void => {
      rejectPromise(err);
    };
    server.once("error", onError);
  });
}

function closeHttpServer(server: Server | undefined): Promise<void> {
  if (!server) return Promise.resolve();
  return new Promise((resolvePromise) => {
    server.close(() => resolvePromise());
  });
}

function formatListenError(err: unknown, role: "MCP" | "控制台", port: number): string {
  const code = err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
  if (code === "EADDRINUSE") {
    if (role === "MCP" && port === 7676) {
      return `端口 7676 已被占用（可能正在运行旧版 Docker 服务）。如需并行预览测试，请改用 start-preview.bat（使用端口 7678）。`;
    }
    return `${role} 端口 ${port} 已被占用，请先关闭占用进程或通过环境变量更换端口（LITE_MCP_PORT / LITE_CONSOLE_PORT）。`;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return `${role} 服务监听失败（127.0.0.1:${port}）：${msg}`;
}

async function main(): Promise<void> {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const rootDir = resolve(currentDir, "..", "..");
  const publicDir = resolve(rootDir, "public");
  const dataDir = process.env.LITE_DATA_DIR?.trim()
    ? resolve(process.env.LITE_DATA_DIR.trim())
    : resolve(rootDir, "data");

  const configStore = new ConfigStore(dataDir);
  const savedConfig = configStore.getConfig();
  const mcpPort = parsePortEnv("LITE_MCP_PORT", savedConfig.mcpPort || DEFAULT_MCP_PORT);
  const consolePort = parsePortEnv("LITE_CONSOLE_PORT", savedConfig.consolePort || DEFAULT_CONSOLE_PORT);

  const lock = acquireInstanceLock(dataDir, { consolePort, mcpPort });
  if (!lock.acquired) {
    console.log(
      `Gemini Workspace Lite 已在运行（PID ${lock.existing.pid}，控制台 http://127.0.0.1:${lock.existing.consolePort}）。`,
    );
    process.exit(0);
    return;
  }

  let lockReleased = false;
  const releaseLock = (): void => {
    if (lockReleased) return;
    lockReleased = true;
    try {
      lock.release();
    } catch {
      // Ignore lock release errors during shutdown.
    }
  };
  process.once("exit", releaseLock);

  configStore.setPorts(mcpPort, consolePort);

  const consoleAuthToken =
    process.env.LITE_CONSOLE_AUTH === "1"
      ? randomBytes(32).toString("base64url")
      : undefined;

  let broadcastFn: ((ev: ConsoleSseEvent) => void) | undefined;

  const gateway = new McpGateway({
    getWorkspaceDataDir: (id: string) => configStore.getWorkspaceDataDir(id),
    getOwnerToken: (id: string) => configStore.getOwnerToken(id),
    getMcpPort: () => configStore.getPorts().mcpPort,
    listWorkspaces: () => configStore.listWorkspaces(),
    setClientAlias: (id, clientId, alias) => {
      configStore.setClientAlias(id, clientId, alias);
    },
    onEvent: (ev: ConsoleSseEvent) => {
      broadcastFn?.(ev);
    },
  });

  const tunnel = new TunnelManager({
    binPath: savedConfig.cloudflaredBin,
    configPath: savedConfig.tunnelConfigPath,
    onChange: (snapshot: TunnelSnapshot) => {
      broadcastFn?.({
        type: "tunnel",
        payload: snapshot,
        ts: new Date().toISOString(),
      });
    },
  });

  let consoleHttpServer: Server | undefined;
  let shuttingDown = false;

  const shutdown = async (reason: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n正在退出 Gemini Workspace Lite（原因：${reason}）...`);
    try {
      consoleServer.closeSseClients();
    } catch {
      // Ignore SSE close errors.
    }
    try {
      await closeHttpServer(consoleHttpServer);
    } catch {
      // Ignore HTTP server close errors.
    }
    try {
      await gateway.stopAll();
    } catch {
      // Ignore workspace stop errors.
    }
    try {
      await gateway.close();
    } catch {
      // Ignore gateway close errors.
    }
    try {
      await tunnel.stop();
    } catch {
      // Ignore tunnel stop errors.
    }
    releaseLock();
    console.log("已安全退出。");
    process.exit(0);
  };

  const extensionDir = resolve(rootDir, "extension");
  const consoleServer = createConsoleServer({
    configStore,
    gateway,
    tunnel,
    publicDir,
    extensionDir,
    ...(consoleAuthToken ? { consoleAuthToken } : {}),
    onExitAll: () => {
      void shutdown("控制台请求退出");
    },
  });
  broadcastFn = consoleServer.broadcast;

  process.once("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
  });

  try {
    await gateway.listen(mcpPort, "127.0.0.1");
  } catch (err) {
    console.error(formatListenError(err, "MCP", mcpPort));
    await tunnel.stop().catch(() => undefined);
    releaseLock();
    process.exit(1);
    return;
  }

  try {
    consoleHttpServer = await listenServer(consoleServer.app, consolePort, "127.0.0.1");
  } catch (err) {
    console.error(formatListenError(err, "控制台", consolePort));
    await gateway.stopAll().catch(() => undefined);
    await gateway.close().catch(() => undefined);
    await tunnel.stop().catch(() => undefined);
    releaseLock();
    process.exit(1);
    return;
  }

  console.log("");
  console.log(`Gemini Workspace Lite v${LITE_VERSION}`);
  console.log(`  控制台地址：http://127.0.0.1:${consolePort}`);
  if (consoleAuthToken) {
    console.log(`  登录链接：  http://127.0.0.1:${consolePort}/?token=${consoleAuthToken}`);
  }
  console.log(`  MCP 网关：  http://127.0.0.1:${mcpPort}`);
  console.log(`  数据目录：  ${dataDir}`);
  console.log("");
}

main().catch((err) => {
  console.error("启动失败：", err instanceof Error ? err.message : err);
  process.exit(1);
});
