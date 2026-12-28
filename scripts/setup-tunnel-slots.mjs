import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const DEFAULT_CONFIG_PATH = join(homedir(), ".cloudflared", "gemini-workspace.yml");
const DEFAULT_CLOUDFLARED_BIN = "C:\\Program Files (x86)\\cloudflared\\cloudflared.exe";
const TARGET_SERVICE = "http://127.0.0.1:7676";
const DEFAULT_DOMAIN = "example.com";

function parseArgs(argv) {
  let apply = false;
  let dns = false;
  let configPath = DEFAULT_CONFIG_PATH;
  let binPath = DEFAULT_CLOUDFLARED_BIN;
  let service = TARGET_SERVICE;
  let domain = DEFAULT_DOMAIN;
  const hosts = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--apply") {
      apply = true;
    } else if (arg === "--dry-run") {
      apply = false;
    } else if (arg === "--dns") {
      dns = true;
    } else if (arg === "--config" && i + 1 < argv.length) {
      configPath = resolve(argv[++i]);
    } else if (arg === "--bin" && i + 1 < argv.length) {
      binPath = argv[++i];
    } else if (arg === "--service" && i + 1 < argv.length) {
      service = argv[++i];
    } else if (arg === "--domain" && i + 1 < argv.length) {
      domain = argv[++i].trim().toLowerCase().replace(/^\.+|\.+$/g, "");
    } else if (arg === "--host" && i + 1 < argv.length) {
      hosts.push(argv[++i].trim().toLowerCase());
    } else if (arg === "--help" || arg === "-h") {
      printUsage();
      process.exit(0);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }

  const defaultSlots = [6, 7, 8, 9, 10].map((n) => `ws${n}.${domain}`);
  const targetHosts = hosts.length > 0 ? [...new Set(hosts)] : defaultSlots;
  for (const h of targetHosts) {
    if (/^ws[1-4](?:[-.]|$)/i.test(h)) {
      throw new Error(`拒绝修改受保护的保留域名槽位：${h}`);
    }
  }

  return { apply, dns, configPath, binPath, service, domain, targetHosts };
}

function printUsage() {
  console.log(
    "用法: node scripts/setup-tunnel-slots.mjs [--dry-run | --apply] [--dns] [--domain example.com] [--host <fqdn>] [--config <yml>] [--bin <cloudflared.exe>]",
  );
  console.log(
    "说明: 默认仅 --dry-run 预览；使用 --apply 会先生成 .bak 备份再写入 ws6-ws10.<domain> -> http://127.0.0.1:7676。",
  );
  console.log("      拒绝触碰 ws1-ws4 保留槽位，且不会打印任何 tunnel ID 或 credentials-file 内容。");
}

function detectEol(content) {
  return content.includes("\r\n") ? "\r\n" : "\n";
}

function extractExistingHostnames(lines) {
  const hosts = new Set();
  for (const line of lines) {
    const match = line.match(/^\s*-\s*hostname:\s*["']?([^"'\s#]+)["']?/i);
    if (match) {
      hosts.add(match[1].trim().toLowerCase());
    }
  }
  return hosts;
}

function extractTunnelIdSilently(lines) {
  for (const line of lines) {
    const match = line.match(/^\s*tunnel:\s*["']?([^"'\s#]+)["']?/i);
    if (match) return match[1].trim();
  }
  return null;
}

function findIngressRange(lines) {
  const ingressIdx = lines.findIndex((line) => /^\s*ingress:\s*(?:#.*)?$/i.test(line));
  if (ingressIdx < 0) {
    throw new Error("未在配置文件中找到 ingress: 段。");
  }

  let catchAllIdx = -1;
  for (let i = ingressIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\S/.test(line) && !/^\s*#/.test(line)) {
      break;
    }
    if (/^\s*-\s*service:\s*["']?http_status:404["']?\s*(?:#.*)?$/i.test(line)) {
      catchAllIdx = i;
    }
  }

  if (catchAllIdx < 0) {
    throw new Error("未找到最终 catch-all 规则（- service: http_status:404），为安全起见中止修改。");
  }

  const indentMatch = lines[catchAllIdx].match(/^(\s*)-\s*service:/i);
  const itemIndent = indentMatch ? indentMatch[1] : "  ";
  return { ingressIdx, catchAllIdx, itemIndent };
}

function buildRuleLines(host, service, itemIndent) {
  return [
    `${itemIndent}- hostname: ${host}`,
    `${itemIndent}  service: ${service}`,
  ];
}

function timestampSuffix() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!existsSync(opts.configPath)) {
    throw new Error(`未找到隧道配置文件：${opts.configPath}`);
  }

  const raw = readFileSync(opts.configPath, "utf8");
  const eol = detectEol(raw);
  const lines = raw.split(/\r?\n/);

  const existingHosts = extractExistingHostnames(lines);
  const { catchAllIdx, itemIndent } = findIngressRange(lines);
  const missingHosts = opts.targetHosts.filter((h) => !existingHosts.has(h));

  console.log(`[setup-tunnel-slots] 配置文件：${opts.configPath}`);
  console.log(`[setup-tunnel-slots] 模式：${opts.apply ? "APPLY（将备份并写入）" : "DRY-RUN（仅预览）"}`);
  console.log(`[setup-tunnel-slots] 已存在目标槽位：${opts.targetHosts.filter((h) => existingHosts.has(h)).join(", ") || "（无）"}`);

  if (missingHosts.length === 0) {
    console.log("[setup-tunnel-slots] 所有目标槽位均已存在，无需修改 YAML。");
  } else {
    console.log("[setup-tunnel-slots] 待插入 ingress 规则（位于 catch-all 404 之前）：");
    for (const host of missingHosts) {
      console.log(`  + ${host} -> ${opts.service}`);
    }

    if (opts.apply) {
      const backupPath = `${opts.configPath}.bak.${timestampSuffix()}`;
      copyFileSync(opts.configPath, backupPath);
      console.log(`[setup-tunnel-slots] 已创建备份：${backupPath}`);

      const insertLines = [];
      for (const host of missingHosts) {
        insertLines.push(...buildRuleLines(host, opts.service, itemIndent));
      }

      const updatedLines = [
        ...lines.slice(0, catchAllIdx),
        ...insertLines,
        ...lines.slice(catchAllIdx),
      ];
      writeFileSync(opts.configPath, updatedLines.join(eol), "utf8");
      console.log(`[setup-tunnel-slots] 已写入 ${missingHosts.length} 条槽位规则。`);
    }
  }

  if (opts.dns) {
    if (!opts.apply) {
      console.log("[setup-tunnel-slots] DRY-RUN 跳过 DNS 路由命令；请配合 --apply --dns 执行。");
      return;
    }
    if (!existsSync(opts.binPath)) {
      throw new Error(`未找到 cloudflared 可执行文件：${opts.binPath}`);
    }
    const tunnelId = extractTunnelIdSilently(lines);
    if (!tunnelId) {
      throw new Error("未能在配置中识别 tunnel 标识，无法执行 route dns。");
    }
    for (const host of missingHosts) {
      console.log(`[setup-tunnel-slots] 配置 DNS 路由：${host}`);
      execFileSync(opts.binPath, ["tunnel", "route", "dns", tunnelId, host], {
        stdio: "inherit",
        windowsHide: true,
      });
    }
  }
}

try {
  main();
} catch (err) {
  console.error("[setup-tunnel-slots] 失败：", err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
