import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import net from "node:net";
import { join, resolve } from "node:path";

function parseArgs(argv) {
  let force = false;
  let dockerRoot = resolve("gemini-workspace-docker");
  let targetDir = resolve("data", "workspaces", "ws5");
  let checkPort = 7676;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--force") {
      force = true;
    } else if (arg === "--from" && i + 1 < argv.length) {
      dockerRoot = resolve(argv[++i]);
    } else if (arg === "--to" && i + 1 < argv.length) {
      targetDir = resolve(argv[++i]);
    } else if (arg === "--port" && i + 1 < argv.length) {
      const parsed = Number(argv[++i]);
      if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65_535) {
        throw new Error(`无效端口：${argv[i]}`);
      }
      checkPort = parsed;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "用法: node scripts/migrate-ws5.mjs [--from <dockerRoot>] [--to <targetDir>] [--port <7676>] [--force]",
      );
      process.exit(0);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }

  return { force, dockerRoot, targetDir, checkPort };
}

function isPortListening(port, host = "127.0.0.1", timeoutMs = 800) {
  return new Promise((resolvePromise) => {
    const socket = net.createConnection({ port, host });
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolvePromise(result);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

function copyIfExists(srcPath, destPath) {
  if (!existsSync(srcPath)) {
    return null;
  }
  copyFileSync(srcPath, destPath);
  const size = statSync(destPath).size;
  return { srcPath, destPath, size };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  const listening = await isPortListening(opts.checkPort);
  if (listening && !opts.force) {
    console.error(`[migrate-ws5] 检测到本地端口 ${opts.checkPort} 正在监听。`);
    console.error(
      "[migrate-ws5] 请先停止原 Docker 容器再迁移，以避免 SQLite WAL 数据不一致；若确认要强行复制，请附加 --force 参数。",
    );
    process.exitCode = 1;
    return;
  }

  if (listening && opts.force) {
    console.warn(`[migrate-ws5] 警告：端口 ${opts.checkPort} 仍在监听，已按 --force 继续复制。`);
  }

  const stateDir = join(opts.dockerRoot, "state");
  const dataDir = join(opts.dockerRoot, "data");
  mkdirSync(opts.targetDir, { recursive: true, mode: 0o700 });

  const candidates = [
    ["gemini-workspace.sqlite", join(stateDir, "gemini-workspace.sqlite")],
    ["gemini-workspace.sqlite-wal", join(stateDir, "gemini-workspace.sqlite-wal")],
    ["gemini-workspace.sqlite-shm", join(stateDir, "gemini-workspace.sqlite-shm")],
    ["auth.json", join(dataDir, "auth.json")],
  ];

  const copied = [];
  for (const [filename, srcPath] of candidates) {
    const destPath = join(opts.targetDir, filename);
    const result = copyIfExists(srcPath, destPath);
    if (result) {
      copied.push({ filename, size: result.size });
    } else {
      console.log(`[migrate-ws5] 跳过（不存在）：${filename}`);
    }
  }

  if (copied.length === 0) {
    console.warn(`[migrate-ws5] 未找到可迁移的文件，请检查源目录：${opts.dockerRoot}`);
    process.exitCode = 1;
    return;
  }

  console.log(`[migrate-ws5] 已迁移至：${opts.targetDir}`);
  for (const item of copied) {
    console.log(`  - ${item.filename} (${item.size} bytes)`);
  }
  console.log("[migrate-ws5] 出于安全考虑，未读取或打印任何凭据/令牌内容。");
  console.log("[migrate-ws5] 下一步：");
  console.log(`  1. 确认原 Docker 容器已停止且未占用 ${opts.checkPort} 端口；`);
  console.log("  2. 启动 Gemini Workspace Lite：pnpm start；");
  console.log("  3. 在控制台确认工作区状态后，按需启动 MCP 与 Cloudflare Tunnel。");
}

main().catch((err) => {
  console.error("[migrate-ws5] 执行失败：", err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
