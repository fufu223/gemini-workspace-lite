# Gemini Workspace Lite

![License](https://img.shields.io/badge/License-MIT-green?style=flat-square)
![Version](https://img.shields.io/badge/Version-1.0.0-1f6b54?style=flat-square)
![Node](https://img.shields.io/badge/Node-%3E%3D22.19-339933?style=flat-square)
![Platform](https://img.shields.io/badge/Platform-Windows_11-0078d4?style=flat-square)
![Protocol](https://img.shields.io/badge/MCP-Streamable_HTTP_%2B_OAuth_2.1-f07a5a?style=flat-square)

**简体中文** · [English](README.en.md)

**Gemini Workspace Lite** 是面向 **Google Gemini 网页版自定义连接器（Custom Connectors）** 的轻量级 Windows 单进程多工作区 MCP 宿主与多账号手动接力控制台。

它用 **单个 Node.js 进程 + 单端口 Host 路由 + 零构建原生控制台** 替代笨重的 Docker Desktop 方案，并内置 **任务交接状态机、跨账号写入租约互斥、Path Jail 路径边界与只读模式**，让多个 Gemini 订阅账号可以安全、无缝地在同一本地代码仓库上接力协作。

> **合规边界**：本项目仅通过官方 Custom Connectors（Streamable HTTP + OAuth 2.1）与 Cloudflare Named Tunnel 接入 Gemini 网页版。**不使用 Gemini API Key、不做逆向工程、不抓 Cookie、不自动操作浏览器、不自动切换账号。**

---

## 核心优势（对比 Docker 方案）

| 维度 | 传统 Docker 方案 | Gemini Workspace Lite `v1.0.0` |
|---|---|---|
| 运行形态 | Docker Desktop + WSL2（约 1.5 GB 内存） | 单 Node 24 进程（免 Docker，轻量常驻） |
| 多工作区路由 | 每工作区独立容器与端口 | 单本地端口 `127.0.0.1:7676`，按 `Host` / `aliasHosts` 路由 |
| 多账号额度接力 | 依赖手工复制聊天记录 | 内置 `resume_work` / `update_plan` / `save_handoff` 共享 SQLite 状态 |
| 并发子代理观测 | 无实时视图 | 45s 滑动窗口追踪活跃 MCP 会话与 `subagents` 轨道环 |
| 安全防护 | 依赖容器挂载边界 | `Path Jail` + 只读模式 + `clientId` 写租约 + CSRF/Host 校验 + 日志脱敏 |
| 本地控制台 | 无或单工作区简易页 | 柔光工坊（Lumen Atelier）零构建单页，支持 SSE 实时推送与归档恢复 |

---

## 架构总览

```mermaid
flowchart LR
  A["Gemini 网页版<br/>(账号 A / 账号 B)"] -->|"Streamable HTTP<br/>+ OAuth 2.1"| B["Cloudflare Named Tunnel<br/>(ws5.example.com)"]
  B -->|"Host 路由"| C["MCP 网关<br/>(127.0.0.1:7676)"]
  C --> D["工作区运行时 A<br/>(SQLite + auth.json)"]
  C --> E["工作区运行时 B<br/>(SQLite + auth.json)"]
  F["本地控制台<br/>(127.0.0.1:17890)"] <-->|"HTTP API + SSE"| C
```

- 每个工作区完全隔离：`data/workspaces/<id>/auth.json`、`gemini-workspace.sqlite`、技能发现结果、写入租约与任务交接记录互不串扰。
- 新增 / 编辑 / 启停工作区仅动态挂载或卸载对应的 Host 路由，**无需重启 `cloudflared`**。
- 若使用免费 Cloudflare Universal SSL，请使用**一级子域**（如 `ws5.example.com`），避免二级通配符（`*.lite.example.com`）证书不匹配。

---

## 内置 16 个 MCP 工具

| 分组 | 数量 | 工具名 | 用途 |
|---|---:|---|---|
| **核心工作区工具** | 5 | `read_file`、`write_file`、`edit_file`、`run_command`、`manage_task` | 文件读写编辑、命令执行与跨会话后台任务管理 |
| **高速读取与检查** | 5 | `read_slices`、`quick_outline`、`batch_search`、`apply_edits`、`run_checks` | 大文件切片、符号大纲、批量检索、模糊编辑与校验 |
| **Code Mode 沙箱** | 3 | `execute`、`status`、`cancel` | Node VM 批量编排（已禁用 `fetch`，只读模式自动关闭） |
| **任务交接工具** | 3 | `resume_work`、`update_plan`、`save_handoff` | 跨会话/跨账号断点恢复、待办进度更新与交接归档 |

> 当旧连接器升级到 `v1.0.0` 后，如果 Gemini 网页端未显示新增的 `update_plan`，在自定义连接器设置中刷新/重连一次即可。

---

## 多账号手动接力流程

1. 两个 Google 账号均在 Gemini 网页版 **自定义连接器** 中绑定同一 MCP 地址（如 `https://ws5.example.com/mcp`），使用工作区 `Owner password` 完成各自 OAuth 2.1 授权。
2. 账号 A 开始任务时调用 `update_plan`，结束前调用 `save_handoff` 保存进度摘要、决策与下一步；也可在控制台点击 **「复制续接指令」** 一键生成交接提示词。
3. 切换至账号 B 后发送续接指令，账号 B 调用 `resume_work` 读取 SQLite 中的最新交接、待办、Git 状态、失败后台任务与最近调用记录，无缝续跑。
4. 控制台 **「设置别名」** 可为不同 OAuth `clientId` 备注可读名称（如 `账号 A`、`账号 B`）；写入租约严格按 **OAuth `clientId` 账号级** 互斥（默认 120s TTL），同账号并行的多个子代理共享写入权限，跨账号同时写入将被拦截并提示前往控制台手动释放或等待到期。

---

## 安全模型（5 层防护）

1. **Path Jail 路径边界**（默认开启）：基于 `realpathSync` 校验真实路径，拦截路径穿越、符号链接/Junction 逃逸，默认拒绝 `~/.cloudflared`、`~/.ssh`、Lite `data/` 目录及敏感 `auth.json`；技能目录强制只读。
2. **只读模式（`readOnly`）**：启用后拦截 `write_file`、`edit_file`、`apply_edits`、`run_command`、`run_checks`、`execute`，并自动禁用 Code Mode。
3. **OAuth 2.1 + 账号级写租约**：公网仅暴露 `/mcp`、OAuth 元数据与 `/healthz`（绝不暴露本地控制台或 `/web`）；支持在控制台一键释放活跃租约。
4. **本地控制台防护**：仅监听 `127.0.0.1`，校验 `Host` 与 `Origin` 阻止 DNS Rebinding 与 CSRF（返回 `403`）；可选设置 `LITE_CONSOLE_AUTH=1` 启用一次性终端令牌与 `HttpOnly; SameSite=Strict` Cookie 保护。
5. **敏感信息脱敏**：活动流、诊断包与隧道日志自动脱敏 `Bearer` Token、私钥块及 `ownerToken` / `refresh_token` 等字段。

详见 [SECURITY.md](SECURITY.md)。

---

## 快速开始

### 环境要求

- **操作系统**：Windows 11（其他平台未做全面实测）
- **Node.js**：`>= 22.19 < 27`（推荐 Node 24，使用内置 `node:sqlite`）
- **包管理器**：`pnpm`（推荐）或 `npm`
- **公网隧道**：[cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) 与一个托管在 Cloudflare 的域名

### 1. 安装与构建

```powershell
git clone https://github.com/fufu223/gemini-workspace-lite.git
cd gemini-workspace-lite

pnpm install --frozen-lockfile
pnpm run build
pnpm test
```

> 若系统默认 `node` 版本低于 `22.19`（例如同时装有旧版 Node 20），可在仓库根目录创建 `.lite-env.bat`（已被 `.gitignore` 忽略）指定 Node 24 路径，[start.bat](start.bat) 会自动读取：
> ```bat
> @echo off
> set "NODE_EXE=C:\path\to\node24\node.exe"
> ```

### 2. 配置 Cloudflare Named Tunnel

在 `%USERPROFILE%\.cloudflared\gemini-workspace.yml` 中配置隧道（请替换为你的实际隧道名称、凭据文件与一级子域）：

```yaml
tunnel: <your-tunnel-name-or-id>
credentials-file: C:/Users/<USER>/.cloudflared/<tunnel-id>.json

ingress:
  - hostname: ws5.example.com
    service: http://127.0.0.1:7676
  - service: http_status:404
```

### 3. 启动控制台与工作区

- 方式 A：双击 [start.bat](start.bat)（自动打开 `http://127.0.0.1:17890`）。
- 方式 B：命令行启动 `pnpm start`。

在控制台中：

1. 点击 **「+ 新增」**，填写工作区名称、本地绝对路径与公网一级子域（如 `ws5.example.com`），按需开启 `路径边界`、`只读模式`、`Code Mode` 或配置 `aliasHosts` 备用域名。
2. 点击 **「启动工作区」** 与右上角隧道胶囊进入 **「隧道」** 页启动 `cloudflared`。
3. 确认 `https://ws5.example.com/healthz` 返回 `{"ok":true,...,"toolsCount":16}`。

### 4. 在 Gemini 网页版添加自定义连接器

1. 打开 Gemini 网页版 **自定义 → 关联应用 → + 自定义**。
2. 填入 MCP 地址：`https://ws5.example.com/mcp`，勾选风险确认并点击 **关联**。
3. 在弹出的 `Connect Gemini Workspace` 授权页中，粘贴本地控制台复制的 **Owner password** 并提交授权（建议先复制密码并在 1 分钟内提交，避免 Google 侧 OAuth 会话超时）。

---

## 环境变量

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `LITE_MCP_PORT` | `7676` | 统一 MCP 网关监听端口（Windows 请避开系统保留端口 `7680`） |
| `LITE_CONSOLE_PORT` | `17890` | 本地控制台 HTTP / SSE 端口（仅绑定 `127.0.0.1`） |
| `LITE_DATA_DIR` | `./data` | 运行时数据目录（含 `workspaces.json`、SQLite 与 `auth.json`） |
| `LITE_CONSOLE_AUTH` | 未启用 | 设为 `1` 时启用控制台访问令牌保护（一次性登录链接仅打印在终端） |

---

## 常用运维脚本

| 脚本 | 用法示例 | 说明 |
|---|---|---|
| [`scripts/setup-tunnel-slots.mjs`](scripts/setup-tunnel-slots.mjs) | `node scripts/setup-tunnel-slots.mjs --domain example.com --dry-run` | 预览或批量添加 `ws6`–`ws10.<domain>` 隧道槽位（`--apply` 会先生成 `.bak` 备份；拒绝修改 `ws1`–`ws4` 保留槽位） |
| [`scripts/install-shortcut.ps1`](scripts/install-shortcut.ps1) | `powershell -File scripts/install-shortcut.ps1` | 在桌面创建启动快捷方式（可选 `-AutoStart` / `-RemoveAutoStart` 管理开机自启） |
| [`scripts/tray-launcher.ps1`](scripts/tray-launcher.ps1) | `powershell -File scripts/tray-launcher.ps1` | 启动 Windows 系统托盘快捷菜单（打开控制台 / 全部停止退出） |
| [`scripts/migrate-ws5.mjs`](scripts/migrate-ws5.mjs) | `node scripts/migrate-ws5.mjs --from <dockerRoot> --to ./data/workspaces/ws5` | 从旧 Docker 版迁移 `gemini-workspace.sqlite` 与 `auth.json`（先停原容器再执行） |

---

## 文档导航

- [DESIGN.md](DESIGN.md) — 界面与交互设计契约（B 方案 · 柔光工坊）
- [SECURITY.md](SECURITY.md) — 安全模型、威胁边界与漏洞报告方式
- [CONTRIBUTING.md](CONTRIBUTING.md) — 开发、测试与提交规范
- [CHANGELOG.md](CHANGELOG.md) — 版本变更记录
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) — 上游来源与第三方组件许可声明
- [LICENSE](LICENSE) — MIT 许可证

---

## 致谢

本项目基于并参考了以下 MIT 开源项目：

- [`cunninghamcard-bit/gemini-workspace`](https://github.com/cunninghamcard-bit/gemini-workspace)
- [`INK-Q/agy-fast`](https://github.com/INK-Q/agy-fast)
- [`@waishnav/devspace`](https://www.npmjs.com/package/@waishnav/devspace)

完整归属说明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
