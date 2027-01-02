# Gemini Workspace Lite

![License](https://img.shields.io/badge/License-MIT-green?style=flat-square)
![Version](https://img.shields.io/badge/Version-1.0.0-1f6b54?style=flat-square)
![Node](https://img.shields.io/badge/Node-%3E%3D22.19-339933?style=flat-square)
![Platform](https://img.shields.io/badge/Platform-Windows_11-0078d4?style=flat-square)
![Protocol](https://img.shields.io/badge/MCP-Streamable_HTTP_%2B_OAuth_2.1-f07a5a?style=flat-square)

**简体中文** · [English](README.en.md)

**让网页版 Gemini 直接读写你电脑上的本地文件、运行命令做开发，并支持多个子代理并行协作。**

Gemini Workspace Lite 是运行在 Windows 11 本机的轻量级 MCP 服务与多工作区控制台。它通过 **Google Gemini 网页版官方自定义连接器**，把本地代码仓库的文件读取、搜索编辑与命令执行能力交给 Gemini：网页版 Gemini 不只是给出建议，而是能直接读代码、改代码、跑测试完成开发；在 Gemini 任务模式下，多个云端子代理还能各自建立独立 MCP 会话，并行调用同一个本地工作区。共享的 SQLite 状态保存任务进度、待办、交接摘要和后台任务，让不同的 Gemini 账号也可以手动接续同一项工作。

它同时适合需要在本地以较低资源开销管理多个仓库、精细控制访问边界，并经常在多个 Google 账号之间切换继续任务的开发者。

> **合规边界**：本项目仅通过官方 Custom Connectors（Streamable HTTP + OAuth 2.1）与 Cloudflare Named Tunnel 接入 Gemini 网页版。**不使用 Gemini API Key、不做逆向工程、不抓 Cookie、不自动操作浏览器、不自动切换账号。** Gemini 账号中的聊天历史不会被读取、迁移或共享。

## 目录

- [核心特性](#核心特性)
- [架构](#架构)
- [环境要求](#环境要求)
- [安装与启动](#安装与启动)
- [在 Gemini 网页版中连接](#在-gemini-网页版中连接)
- [使用说明](#使用说明)
- [部署方案与 Docker 迁移](#部署方案与-docker-迁移)
- [MCP 工具](#mcp-工具)
- [安全模型](#安全模型)
- [环境变量](#环境变量)
- [运维脚本](#运维脚本)
- [常见问题](#常见问题)
- [文档](#文档)
- [贡献与许可证](#贡献与许可证)

## 核心特性

- **网页版 Gemini 直连本地工作区**：通过官方 Custom Connector，Gemini 网页版可以真正读取本地仓库文件、检索代码、编辑文件并执行命令与测试，把「给建议」变成「直接开发」。
- **原生支持多个并行子代理**：Gemini 任务模式（Task）可同时派生多个云端子代理；每个子代理拥有独立的 MCP 会话、后台任务与通知队列，并发调用同一工作区不串台。写入租约按 OAuth `clientId` 账号级隔离，同账号下的并行子代理共享写入权限。
- **多账号手动接力**：`resume_work`、`update_plan`、`save_handoff` 读写同一工作区的 SQLite 状态；控制台一键生成续接指令，换号后可从待办、交接摘要、Git 状态与最近失败命令继续。
- **单进程、零 Docker 依赖**：一个 Node.js 进程承载 MCP 网关与本地控制台，并托管一个 `cloudflared` 子进程；使用内置 `node:sqlite`，不需要 WSL、Electron 或额外数据库。
- **单端口多工作区**：所有工作区共享 `127.0.0.1:7676`，按请求 `Host` 与可选的 `aliasHosts` 分发；新增、编辑、启动或停止工作区都不会重启隧道。
- **完整 MCP 工具集**：保留并整合文件读写、命令执行、跨会话后台任务、批量检索／编辑／校验、Code Mode 与任务交接，共 16 个 Gemini 安全工具。
- **实时本地控制台（Codex 风格对话流 + 按需检查器）**：零构建原生单页，通过 SSE + `rAF` 合并与就地 DOM 差分实时推送活动与状态；支持可选本机只读浏览器镜像扩展（`extension/`），将思考过程、MCP 工具调用与最终回复按轮严格隔离呈现：进行中以「温润三点」动效实时展开，完成后自动合并折叠为单行 **`已工作 Xm >`**；右侧按需切换显式子代理详情与无损 HTML 沙盒 / Markdown / 代码 / Diff 文件预览。
- **可配置的安全边界**：Path Jail 路径边界、只读模式、按 OAuth `clientId` 作用域的写入租约、控制台 Host/Origin 校验，以及日志与诊断脱敏。
- **Windows 开箱运维**：`start.bat` 一键启动、单实例互斥锁、隧道槽位脚本、桌面快捷方式、系统托盘脚本与旧 Docker 数据迁移脚本。

## 架构

```mermaid
flowchart LR
  A["Gemini 网页版<br/>(账号 A / 账号 B)"] -->|"Streamable HTTP<br/>+ OAuth 2.1"| B["Cloudflare Named Tunnel<br/>(ws5.example.com)"]
  B -->|"Host 路由"| C["MCP 网关<br/>(127.0.0.1:7676)"]
  C --> D["工作区运行时 A<br/>(SQLite + auth.json)"]
  C --> E["工作区运行时 B<br/>(SQLite + auth.json)"]
  F["本地控制台<br/>(127.0.0.1:17890)"] <-->|"HTTP API + SSE"| C
```

- **MCP 网关**：只暴露 `/mcp`、OAuth 2.1 端点与 `/healthz`；每个工作区是独立运行时，拥有自己的 `auth.json`、`gemini-workspace.sqlite`、技能列表、交接状态与写入租约。
- **本地控制台**：仅绑定回环地址 `127.0.0.1:17890`，不经过公网隧道；前端是原生 HTML / CSS / ESM，无构建步骤与外网 CDN 依赖。
- **Cloudflare Tunnel**：一条 Named Tunnel 承接多个一级子域，全部 ingress 指向同一个 `http://127.0.0.1:7676`。
- **数据目录**：默认位于仓库下的 `data/`（可用 `LITE_DATA_DIR` 修改），不会写入被托管的业务仓库。

## 环境要求

| 项目 | 要求 |
|---|---|
| 操作系统 | Windows 11（其他平台未做全面实测） |
| Node.js | `>= 22.19 < 27`，推荐 Node 24（使用内置 `node:sqlite`） |
| 包管理器 | `pnpm`（推荐）或 `npm` |
| 公网隧道 | [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) 与托管在 Cloudflare 的域名 |
| 浏览器 | 支持 SSE 的现代桌面浏览器（推荐最新版 Chrome / Edge） |

> 如果系统默认 `node` 版本低于 22.19，可在仓库根目录创建 `.lite-env.bat`（已被 `.gitignore` 忽略）指定 Node 24 路径，`start.bat` 会自动加载：
>
> ```bat
> @echo off
> set "NODE_EXE=C:\path\to\node24\node.exe"
> ```

## 安装与启动

### 1. 获取源码并构建

```powershell
git clone https://github.com/fufu223/gemini-workspace-lite.git
cd gemini-workspace-lite

pnpm install --frozen-lockfile
pnpm run build
pnpm test
```

期望结果：构建通过，测试全部通过（当前为 31 项，覆盖端到端、浏览器镜像、子代理隔离、安全边界与运维脚本）。

### 2. 配置 Cloudflare Named Tunnel

使用 Cloudflare 托管域名创建 Named Tunnel 后，编辑 `%USERPROFILE%\.cloudflared\gemini-workspace.yml`（将占位符替换为你的隧道名称、凭据文件与一级子域）：

```yaml
tunnel: <your-tunnel-name-or-id>
credentials-file: C:/Users/<USER>/.cloudflared/<tunnel-id>.json

ingress:
  - hostname: ws5.example.com
    service: http://127.0.0.1:7676
  - service: http_status:404
```

> 若使用 Cloudflare 免费 Universal SSL，请使用一级子域（如 `ws5.example.com`），不要使用 `*.lite.example.com` 这类二级通配符。新增工作区前，可先运行 `node scripts/setup-tunnel-slots.mjs --domain example.com --dry-run` 预览 `ws6`–`ws10` 槽位配置。

### 3. 启动控制台

- **方式 A**：双击 [start.bat](start.bat)；脚本会自动打开 `http://127.0.0.1:17890`。
- **方式 B**：在仓库根目录运行 `pnpm start`。

首次使用可以跳过 Cloudflare，仅在本地验证：

1. 点击 **「+ 新增」** 创建工作区，填写名称、本地绝对路径与一级子域（例如 `ws5.example.com`）。
2. 按需开启路径边界、只读模式或 Code Mode；在高级选项中可配置别名子域 `aliasHosts`、附加技能目录与写入租约 TTL。
3. 启动工作区，再点击右上角隧道胶囊进入 **「隧道」** 页启动 `cloudflared`。
4. 访问 `https://ws5.example.com/healthz`，确认返回 `{"ok":true,...,"toolsCount":16}`。

## 在 Gemini 网页版中连接

1. 打开 Gemini 网页版 **自定义 → 关联应用 → + 自定义**。
2. 填写 MCP 地址：`https://ws5.example.com/mcp`，确认提示并点击 **关联**。
3. 将重定向到本地网关的 OAuth 授权页 `Connect Gemini Workspace`，粘贴控制台中复制的 **Owner password** 并提交。
   - 建议先在控制台点「复制密码」再到授权页粘贴；Google 侧 OAuth 会话约 1 分钟后可能过期，超时后重新发起关联即可。
4. 授权成功后，在 Gemini 网页版新建任务对话即可调用该连接器的工具。不同 Google 账号可分别授权同一个 MCP 地址。

> 如果已有连接器升级到 v1.0.0 后没有显示新的 `update_plan` 工具，请在 Gemini 的自定义连接器设置中刷新或重连一次。

## 使用说明

### 本地控制台

控制台提供以下常用操作：

- 查看工作区运行状态、活跃 MCP 会话数、待办进度与交接摘要；
- 启动 / 停止 / 编辑 / 删除工作区，配置别名子域、只读模式、Code Mode 与技能目录；
- 一键复制 MCP 地址、Owner password 与续接指令；Owner password 默认遮罩，可显示后复制；
- 在活动页以 Codex 风格按轮查看对话流：进行中实时展开思考过程与工具步骤（搭配「温润三点」等待动效与就地 DOM 差分防卡顿），每轮结束后自动合并折叠为单行 `已工作 Xm >`；
- 仅在某轮真实修改/创建文件或产生显式产物时展示底部交付文件卡片，点击即可在右侧检查器按需打开无损 HTML 沙盒、Markdown、代码或 Diff 预览；存在显式子代理时可在右侧切换查看子代理执行详情；
- 可选加载本机只读浏览器镜像扩展（`extension/`，仅被动读取已渲染 DOM，不碰 Cookie），实时同步网页版 Gemini 的思考过程与回复，并在对话结束后自动收束状态；
- 将当前任务归档为历史任务，并在需要时从历史记录恢复；
- 按 `clientId` 设置账号别名、查看并手动释放当前写入租约；
- 启停隧道、查看最后日志，或使用「全部停止并退出」统一收尾。

### 多账号手动接力

1. 两个 Google 账号分别在同一工作区的自定义连接器中完成 OAuth 授权（同一 MCP 地址即可）。
2. 账号 A 开始任务后，模型可调用 `update_plan` 维护待办，并在结束前调用 `save_handoff` 保存摘要、决策与下一步；即使模型未及时保存，服务端仍会自动保留工具流水、Git 状态快照与后台任务记录。
3. 切换到账号 B，复制控制台的 **「复制续接指令」** 到新任务对话中。指令只要求 B 调用 `resume_work`、`update_plan`、`save_handoff`，不包含任何凭据。
4. 账号 B 调用 `resume_work` 读取同一工作区的最新交接、待办、Git 快照、最近失败命令与活动记录后继续执行。
5. 写入租约默认 120 秒、按 OAuth `clientId` 作用域生效：同一账号下的并行子代理共享权限，另一账号同时写入会被拦截并提示等待或由控制台手动释放。

> 共享的是本地工作区状态，不是 Google 账号里的聊天记录、消息上下文或隐藏推理。

## 部署方案与 Docker 迁移

Lite 的默认部署方式就是上面的 **本机 Node 进程 + 托管 `cloudflared` 子进程**，推荐日常使用这种方式。下面保留与 Docker Desktop 部署方式的对比和旧数据迁移说明，供已有 Docker 环境时参考。

### 与 Docker Desktop 部署方式对比

| 维度 | 本机直连部署（Lite 默认） | Docker Desktop 部署（旧版兼容方式） |
|---|---|---|
| 运行形态 | 一个 Node 进程 + 一个托管的 `cloudflared` 子进程 | Docker Desktop + WSL2 + 容器进程 |
| 多工作区 | 同端口按 `Host` / `aliasHosts` 分发，启停无需重启隧道 | 通常每工作区独立容器、端口和 ingress 配置 |
| 状态持久化 | `data/workspaces/<id>/` 下的 SQLite 与 `auth.json` | 绑定挂载卷到容器 |
| 资源开销 | 显著低于完整 Docker Desktop；具体占用取决于工作区活动与 cloudflared | 本机开发环境实测约 1.5 GB（随镜像、WSL 与容器数量变化） |
| 安装与升级 | `pnpm install && pnpm run build` 后由 `start.bat` 启动 | 需维护 Dockerfile、Compose、镜像重建与容器生命周期 |
| 控制台 | 内置零构建本地控制台，SSE 实时更新 | 上游镜像自带的简单活动页，功能有限；Lite 功能不可用 |

Docker 方式目前作为旧环境或回退兼容保留；新部署不需要安装 Docker Desktop 或 WSL。

### 从旧 Docker 版迁移工作区

仓库提供 [scripts/migrate-ws5.mjs](scripts/migrate-ws5.mjs)，可从旧 Docker 项目复制 `gemini-workspace.sqlite`（含 WAL/SHM）与 `auth.json` 到 Lite 工作区目录：

```powershell
# 1. 先停止旧 Docker 容器，避免 SQLite WAL 数据不一致
# 2. 将旧数据复制到 Lite 的工作区目录
node scripts/migrate-ws5.mjs --from D:\path\to\gemini-workspace-docker --to .\data\workspaces\ws5
```

迁移注意事项：

- 脚本会检查本地 `7676` 端口是否仍在监听；若原容器未停会拒绝复制。仅在确认数据一致性风险后使用 `--force`。
- 脚本不会读取或打印任何凭据 / 令牌内容；迁移文件保留本地敏感权限。
- 为延续原连接器的 OAuth 授权，迁移后工作区的公网地址应与旧环境一致（例如继续保持 `https://ws5.example.com`）；随后在 Lite 控制台用相同子域与路径添加工作区并启动。
- Docker 容器与 Lite 实例不要同时监听同一本地端口和同一公网子域。

## MCP 工具

当前共 **16 个** Gemini 安全 MCP 工具：

| 分组 | 数量 | 工具名 | 用途 |
|---|---:|---|---|
| 核心工作区工具 | 5 | `read_file`、`write_file`、`edit_file`、`run_command`、`manage_task` | 文件读写编辑、命令执行与跨会话后台任务管理 |
| 高速读取与检查 | 5 | `read_slices`、`quick_outline`、`batch_search`、`apply_edits`、`run_checks` | 大文件切片、符号大纲、批量检索、模糊编辑与校验 |
| Code Mode 沙箱 | 3 | `execute`、`status`、`cancel` | Node VM 批量编排；已移除 `fetch`，只读模式下自动关闭 |
| 任务交接工具 | 3 | `resume_work`、`update_plan`、`save_handoff` | 跨会话／跨账号恢复、待办更新与交接归档 |

## 安全模型

1. **Path Jail 路径边界（默认开启）**：基于 `realpathSync` 校验真实路径，拦截 `..` 穿越与符号链接／Junction 逃逸；默认拒绝 `~/.cloudflared`、`~/.ssh`、Lite `data/` 目录及敏感 `auth.json`；技能目录强制只读。
2. **只读模式（`readOnly`）**：拦截 `write_file`、`edit_file`、`apply_edits`、`run_command`、`run_checks`、`execute`，并自动禁用 Code Mode。
3. **OAuth 2.1 与账号级写入租约**：公网仅暴露 `/mcp`、OAuth 元数据与 `/healthz`，不暴露本地控制台或 `/web`；默认 120 秒租约按 `clientId` 作用域加锁，支持控制台手动释放。
4. **本地控制台防护**：仅监听 `127.0.0.1`，校验 `Host` / `Origin` 防 DNS Rebinding 与 CSRF；可选 `LITE_CONSOLE_AUTH=1` 启用一次性终端令牌、`HttpOnly; SameSite=Strict` Cookie。
5. **敏感信息脱敏**：活动流、日志、隧道日志与脱敏诊断导出会去除 Bearer Token、私钥块、`ownerToken`、`refresh_token` 等字段。

完整威胁边界与漏洞报告方式见 [SECURITY.md](SECURITY.md)。

## 环境变量

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `LITE_MCP_PORT` | `7676` | 统一 MCP 网关监听端口；Windows 请避开系统保留端口 `7680` |
| `LITE_CONSOLE_PORT` | `17890` | 本地控制台 HTTP / SSE 端口（仅绑定 `127.0.0.1`） |
| `LITE_DATA_DIR` | `./data` | 运行时数据目录（含 `workspaces.json`、SQLite 与 `auth.json`） |
| `LITE_CONSOLE_AUTH` | 未启用 | 设为 `1` 时启用控制台访问令牌保护；一次性登录链接只打印在启动终端 |

## 运维脚本

| 脚本 | 用法示例 | 说明 |
|---|---|---|
| [scripts/setup-tunnel-slots.mjs](scripts/setup-tunnel-slots.mjs) | `node scripts/setup-tunnel-slots.mjs --domain example.com --dry-run` | 预览或批量添加 `ws6`–`ws10.<domain>` 隧道槽位；`--apply` 先生成 `.bak` 备份，拒绝修改 `ws1`–`ws4` 保留槽位 |
| [scripts/install-shortcut.ps1](scripts/install-shortcut.ps1) | `powershell -File scripts/install-shortcut.ps1` | 在桌面创建启动快捷方式；可用 `-AutoStart` / `-RemoveAutoStart` 管理开机自启 |
| [scripts/tray-launcher.ps1](scripts/tray-launcher.ps1) | `powershell -File scripts/tray-launcher.ps1` | 启动 Windows 系统托盘快捷菜单（打开控制台 / 全部停止退出） |
| [scripts/migrate-ws5.mjs](scripts/migrate-ws5.mjs) | `node scripts/migrate-ws5.mjs --from <dockerRoot> --to ./data/workspaces/ws5` | 从旧 Docker 版迁移 SQLite 与 `auth.json`；先停止原容器再执行 |

## 常见问题

**一定要安装 Docker 吗？**  
不需要。Docker Desktop 部署只是旧环境的兼容方式，默认部署只要求 Node.js、pnpm 与 `cloudflared`。

**为什么不能使用 7680 端口？**  
Windows 11 上 `7680` 可能属于系统保留端口范围（WinNAT / DoSvc），监听会失败。统一 MCP 端口默认使用 `7676`。

**控制台打不开或显示端口占用？**  
确认没有另一个 Lite 实例占用 `LITE_CONSOLE_PORT` / `LITE_MCP_PORT`；Lite 使用单实例互斥锁，重复启动会给出已有 PID 与控制台地址后退出。

**升级后 Gemini 看不到新工具？**  
自定义连接器可能缓存工具列表，在 Gemini 自定义连接器设置中刷新或重新授权一次。

**换号后需要让 B 账号重新读聊天记录吗？**  
不需要也无法迁移 Google 聊天记录。B 账号在新任务对话中粘贴控制台生成的续接指令，调用 `resume_work` 读取本地共享状态即可。

**换号后为什么会被写入租约拦截？**  
写入租约按 OAuth `clientId` 作用域生效，默认 120 秒。等待旧租约到期，或在控制台点击写入租约胶囊手动释放后再继续。

## 文档

- [DESIGN.md](DESIGN.md) — 界面与交互设计契约（B 方案 · 柔光工坊）
- [SECURITY.md](SECURITY.md) — 安全模型、敏感文件清单与漏洞报告
- [CONTRIBUTING.md](CONTRIBUTING.md) — 开发、测试与提交规范
- [CHANGELOG.md](CHANGELOG.md) — 版本变更记录
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) — 上游来源与第三方许可声明

## 贡献与许可证

欢迎提交问题与改进建议，提交前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。安全问题请按 [SECURITY.md](SECURITY.md) 私下报告，不要在公开 Issue 中粘贴凭据或利用细节。

本项目基于并参考以下开源项目，完整归属说明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)：

- [cunninghamcard-bit/gemini-workspace](https://github.com/cunninghamcard-bit/gemini-workspace)
- [INK-Q/agy-fast](https://github.com/INK-Q/agy-fast)
- [@waishnav/devspace](https://www.npmjs.com/package/@waishnav/devspace)

本项目采用 [MIT License](LICENSE)。
