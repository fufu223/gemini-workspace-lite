# Gemini Workspace Lite — DESIGN.md（设计契约）

> 版本：v1.0.0+ · Codex 折叠对话流 / 按需右侧检查器 / 细粒度租约 / 多账户看板 · 2027-01-02  
> 使用与部署文档：[README.md](README.md) · [English](README.en.md)  
> 拍板预览：[B 方案定稿预览](docs/ui-redesign/preview/design-preview.html)  
> 定稿方向：**B · 柔光工坊（Lumen Atelier）**。A / C 仅保留作历史参考，不进入正式实现。

## 0. 业务不可破坏基线（最高优先级）

### 0.1 接口契约与数据流

- **形态**：零构建单页控制台（原生 HTML + CSS + ESM JS）+ **单 Node 24 进程** + 单 `cloudflared` 子进程；不使用 Svelte / Vite / Electron / Docker。
- **单实例互斥锁**：启动监听前调用 `acquireInstanceLock(dataDir, { consolePort, mcpPort })`；若检测到同数据目录已有存活实例，终端输出中文提示（含 PID 与控制台地址）并以退出码 `0` 退出；退出或 `process.once('exit')` 时自动释放锁。
- **本地控制台与安全防护**：仅监听 `http://127.0.0.1:17890`；静态资源 + HTTP API + SSE。
  - **Host / Origin 防护**（防 DNS Rebinding 与 CSRF）：所有请求校验 `Host` 主机名必须属于 `{"127.0.0.1", "localhost", "[::1]"}`，否则返回 `403`；`/api/*` 若携带 `Origin` 头，必须解析为同回环主机名集合，否则返回 `403 { error: "拒绝跨站请求。" }`。
  - **可选访问令牌保护（`LITE_CONSOLE_AUTH=1`）**：默认本机免登录直达；开启后启动时随机生成 `consoleAuthToken`（32 字节 `base64url`），仅在终端启动横幅打印一次性本地登录链接 `http://127.0.0.1:<port>/?token=<token>`（不落盘、不写日志）。`GET /?token=<match>` 使用 `timingSafeEqual` 校验成功后下发 `lite_console_session=<token>; HttpOnly; SameSite=Strict; Path=/` 并 `302` 重定向至 `/`；`/api/*` 与 `/` 校验 Cookie、`x-lite-token` 或 `Authorization: Bearer <token>`，失败返回 `401`（HTML 登录提示页或 `{ error: "需要控制台访问令牌。" }`）。
- **MCP 统一入口**：所有工作区共享 `127.0.0.1:7676` 一个本地端口，由请求 `Host`（支持主域 `host` 与多个别名子域 `aliasHosts`）分发到各自的 `WorkspaceRuntime`；每个工作区独立 `auth.json`、`gemini-workspace.sqlite`、技能与任务状态。OAuth 授权表单在 `Owner password` 下方提供可选 `account_label`（label：`账号名称 / 备注（可选，用于在控制台区分多账号）`，placeholder：`例如：主号 Pro · alice@gmail.com`）；密码校验通过且填写时，服务端自动持久化到 `client_aliases` 并热更新运行时与 SSE，不重启工作区。
- **控制台状态流**：前端通过 SSE 接收 `state` / `workspace` / `activity` / `job` / `tunnel` 增量事件；活动流到达前端目标 ≤ 50ms，DOM 只保留最近 300 条。修改或启停操作遵循“请求成功 → 服务端广播 → 界面更新”；乐观反馈只在必要时使用，失败要回滚并显示中文原因。
- **端口规则**：工作区没有独立端口字段；新增 / 编辑 / 启停工作区都只变动 Host 路由实例，**不重启 cloudflared，不打断其他工作区中的 Gemini Task**。
- **状态真相**：服务端无法读取 Google 额度、无法知道用户何时切换 Google 账号；界面只显示可观测状态：`运行中`、`待续接`、`已停止`。
- **账号信息**：只显示服务端可见的 OAuth `clientId` 短 ID（示例 `client-a8f2`）与可选自定义别名；不猜测或展示 Google 邮箱。Gemini 聊天历史不会也不应共享。

v1.0.0 控制台 API 契约：

| 方法 | 路径 | 语义 |
|---|---|---|
| GET | `/api/state` | 返回全局配置（不含 Owner Password 明文）、工作区快照（含 `aliasHosts`、`readOnly`、`pathJail`、`codeMode`、`writeLease`、`writeLeases`、`accountSummaries`、`archivedCount`、`sessionSummaries`）、隧道状态、版本 `1.0.0` |
| GET | `/api/workspaces/:id/owner-password` | 仅本地回环按需读取指定工作区 Owner Password（供点击显示或一键复制使用，不入日志） |
| GET | `/api/events` | SSE：实时推送状态与活动增量（`state` / `workspace` / `activity` / `job` / `tunnel`） |
| POST | `/api/workspaces` | 新增工作区：`name`、`path`、`host`（可选 `aliasHosts`、`skillPaths`、`disabledSkills`、`readOnly`、`pathJail`、`codeMode`、`writeLeaseTtlMs`）；本地端口恒为 `mcpPort` |
| PATCH | `/api/workspaces/:id` | 编辑名称 / 路径 / 主域 / `aliasHosts` / `skillPaths` / `disabledSkills` / `readOnly` / `pathJail` / `codeMode` / `writeLeaseTtlMs` / `autoStart` |
| DELETE | `/api/workspaces/:id` | 移除工作区配置与路由；不直接删除业务仓库文件（至少保留一个工作区） |
| POST | `/api/workspaces/:id/start` · `/stop` | 挂载 / 卸载该工作区的 Host 路由与运行时；停止时终止该工作区后台任务 |
| POST | `/api/workspaces/:id/archive` | 归档当前任务：清空当前交接摘要与待办，归档记录入历史表，历史活动保留 |
| GET | `/api/workspaces/:id/tasks` | 读取工作区历史归档任务列表 `{ archived: ArchivedTaskItem[] }`（支持可选 `?limit=`） |
| GET | `/api/workspaces/:id/activities` | 读取工作区最近活动历史 `{ activities: ActivityItem[] }`（支持可选 `?limit=`，默认 300、上限 500；活动页进入时懒加载，快照仅内嵌最近 40 条与 `activityTotal`） |
| POST | `/api/workspaces/:id/tasks/:taskId/restore` | 恢复指定历史归档任务至当前活跃状态（任务不存在返回 `404`，工作区已停返回 `409`） |
| POST | `/api/workspaces/:id/lease/release` | 释放写入租约（工作区已停返回 `409`）。请求体可选：`{ clientId?: string, path?: string, scope?: "file" \| "workspace" }`；传 `path` 精准释放该路径文件租约，传 `clientId` 释放该账号全部租约，传 `scope: "workspace"` 仅释放工作区级租约；空请求体保留「释放该工作区全部租约」语义 |
| POST | `/api/workspaces/:id/jobs/:jobId/terminate` | 终止指定的跨会话后台命令 |
| POST | `/api/workspaces/:id/client-alias` | 设置任意指定 `clientId` 的本地别名（最长 60 字，空值恢复自动短标识）；仅改配置并热更新运行时与 SSE，不重启工作区 |
| POST | `/api/workspaces/:id/session-alias` | 设置指定 MCP 会话（`sessionId`）的本地显示名（最长 24 字，空值清除；上限 200 条；`stateless` 拒绝）；仅改配置不重启工作区 |
| POST | `/api/workspaces/:id/threads/new` | 为指定账户（`clientId`）手动新开逻辑对话线程，并将该账户先前的活跃线程归档；返回 `{ thread, workspace }` 并广播 SSE |
| POST | `/api/workspaces/:id/threads/:threadId/rename` | 重命名指定逻辑对话线程（`title`，最长 80 字，空值恢复默认标题）；返回 `{ thread, workspace }` 并广播 SSE |
| GET | `/api/diagnostics` | 返回脱敏诊断 JSON（`version`、`mcpPort`、`consolePort`、`platform`、`nodeVersion`、`uptimeSec`、`tunnel` 摘要、`gateway` 诊断）；传 `?download=1` 附加 `Content-Disposition: attachment; filename="lite-diagnostics.json"`，绝不包含 `ownerToken` 或任何凭据 |
| POST | `/api/tunnel/start` · `/stop` | 启动 / 停止 Lite 托管的 cloudflared 子进程并记录末尾日志 |
| POST | `/api/exit-all` | 停止全部工作区与后台任务、停止隧道并释放实例锁后退出 Lite |

复制类操作在控制台内完成，不产生写接口：

- `https://<host>/mcp`（MCP 地址）
- 当前工作区 Owner Password（默认遮罩，支持未显示明文直接一键复制防肩窥，或点击眼睛图标显示；不进入日志、不进入续接指令）
- `buildPrompt(workspace)` 生成的续接指令（确定性模板，**点名 `resume_work`、`update_plan`、`save_handoff` 三个真实交接工具**）

### 0.2 状态与持久化 Key

**工作区（服务端 model，前端镜像）**

`id, name, path, host, aliasHosts[], status('running'|'idle'|'stopped'), sessions, subagents（兼容字段，等于 activeSessions）, activeSessions, runningJobs, updated, lastClient, clientAlias, lastTool, autoState, branch, progress(0..1), progressText, taskTitle, handoff, todos[], jobs[], skills[], activities[], activityTotal, readOnly, pathJail, codeMode, writeLease, writeLeases[], archivedCount, sessionSummaries[], accountSummaries[], threads[]`

- `threads[]`：`{ id, clientId, title, webChatId?, mirrorStreaming?, status('active'|'archived'), createdAt, updatedAt, running }`；支持两种多对话自动分卡机制：
  1. **被动浏览器镜像精确归并（方案 B）**：本地极简 MV3 扩展（`extension/`，仅申请 `storage` + 本机回环 `host_permissions`，被动只读 `gemini.google.com` 已渲染 DOM，不碰 Cookie、不拦截网络请求）通过回环 `POST /api/mirror/sync`（强制校验 `X-Lite-Mirror-Token` + 回环/`chrome-extension://` Origin，绝不开放 `*` CORS）同步真实 `webChatId` 与单轮 `userText` / `thoughtsText` / `assistantText` / `streaming` 至 `lite_mirror_turns` 表，并通过 SSE `type:"mirror"` 实时广播；当账号存在 `streaming=1` 的镜像线程时，后续未显式传 `chat_title` 的 MCP 工具调用自动配对归入该网页对话线程。
  2. **纯 MCP 主题路由兜底**：核心工具支持可选参数 `chat_title`（6–18 字固定对话主题，经脱敏并写入 `lite_threads.topic_key`），按 `(clientId, 归一化 topic_key)` 拆分并行对话卡；漏传时优先继承当前 `mcp_session_id` 上一次绑定的活跃线程，再兜底归入该账号最近活跃线程；点击控制台「+ 新对话」可手动归档旧线程并新开空白线程。
- `mirrorTurns[]`（随 `GET /api/workspaces/:id/activities` 返回，停机工作区同样可读）：`{ id, threadId, webChatId, turnIndex, userText, thoughtsText, assistantText, streaming, startedAt, updatedAt }`，所有文本落库前均经 `redactSecrets` 脱敏。
- `sessions`：仍处于打开状态的 MCP 连接数；`activeSessions`：正在执行工具或近 45 秒内调用过工具的 MCP 会话数；`runningJobs`：运行中的后台任务数（与 `activeSessions` 分开统计，不再取 `max` 混算）
- `writeLease`（兼容字段）：`null` 或 `{ holderClientId, holderAlias, acquiredAt, expiresAt }`，取当前最高优先级（workspace 优先、其次 inFlight、再按到期时间）的一条租约
- `writeLeases[]`：`{ scope('file'|'workspace'), path?, holderClientId, holderAlias, acquiredAt, expiresAt, inFlight }`；文件租约按 `path.resolve` 规范化（Windows key 统一小写）；`inFlight=true` 表示正在执行写入工具，结束后自动转为短保护窗口（默认 25 秒，工作区 `writeLeaseTtlMs` 可覆盖），窗口内仍阻止其他账号写入相同路径；同一账号可重入并刷新
- `sessionSummaries[]`：`{ sessionId, clientId, clientAlias, calls, errors, lastAt, active（running|recent）, label, labelSource('manual'|'auto'), status('running'|'recent'|'connected'|'idle'), inFlight, currentTools[{tool, summary, startedAt}], lastTool, lastText, clientName?, clientVersion? }`；名称优先级：手动别名 > `会话 N · 短ID`（N 为运行时内初始化序号）> `会话 · 短ID`，`stateless` 显示「无会话 ID」；`lastText` 优先取 `run_command.toolSummary`
- `accountSummaries[]`：按 `clientId` 合并已注册 OAuth 客户端、在线 MCP 会话、`sessionActivity` 实时调用、历史活动统计与 `writeLeases`；字段：`{ clientId, label, labelSource('manual'|'auto'), clientName?, status('running'|'recent'|'connected'|'offline'), openSessions, activeSessions, calls, errors, lastAt, currentTools[], lastTool, lastText, heldLeases[{ scope, path?, expiresAt }], sessions[] }`
  - 状态定义：`running` = 有工具执行中；`recent` = 45 秒内有工具调用但当前空闲；`connected` = 有打开的 MCP 会话但近 45 秒无调用；`offline` = 无打开会话且无近期调用（含已授权未连接账号与历史账号）。仅建立空会话不算 `recent`
  - 标签来源：`config.clientAliases[clientId]`（手动/OAuth 授权填写）> `shortClientId(clientId)`；短 ID 会剥离 `gemini-workspace-` 等固定前缀并取 UUID 前 6 位（如 `#a3f2c1`），不再截断成相同前缀
  - 空壳客户端过滤：仅完成 DCR `/register` 但未获得有效 Token（`hasValidToken=false`）、无调用记录、无活跃会话、无租约且无自定义别名的空壳注册记录不会进入 `accountSummaries`；对同一 `user_bound_` 回调地址（如 Google 沙盒用户绑定回调）产生的新授权，早先被替代的 0 调用旧客户端亦自动隐藏
  - `readStoppedSnapshot` 同步基于 `oauth_clients`（含 Token 有效性检测）与历史活动聚合 `accountSummaries`，所有账号状态为 `offline`，`writeLeases=[]`
- `skills[]`：`{ name, description, path, source?, enabled? }`
- `activities[]`：`{ id, callId?, parentCallId?, threadId?, userPrompt?, intent?, time, createdAt, tool, icon, session, clientId?, clientAlias?, text, state('ok'|'warn'|'run'), meta, detail, argsPreview?, outputPreview?, durationMs, isError, phase? }`
  - `meta` 为脱敏且限长的结构化对象，按 `kind` 区分：`read`（`path`/`paths`、`startLine`、`endLine`、`totalLines`、`lineCount`）、`edit`（`files[{ path, mode('edit'|'create'|'overwrite'|'append'), added, removed, diffLines[{type:'ctx'|'add'|'del', text}], diffTruncated? }]`，单文件最多 60 行 Diff、行宽 260 字，整包 JSON 上限约 20KB）、`search`（`cwd`、`queries[{type, pattern}]`、`matchCount?`、`fileCount?`）、`shell`（`summary`、`cleanCommand`、`rawCommand`、`exitCode?`、`isBackground?`）、`script`（`executionId?`、`childCount`、`logsPreview?`）、`handoff`（`title?`、`todosCount?`、`doneCount?`）或 `generic`
  - `argsPreview` 与 `outputPreview` 独立保留（均经 `redactSecrets`），不再互相覆盖；`intent`（限长 80 字）与 `userPrompt`（限长 240 字，均经脱敏）为工具可选参数
  - 实时 SSE `type:"activity"` 负载：`phase:"start"` 携带 `id:"live:<callId>"`、`callId`、`parentCallId?`、`threadId?`、`userPrompt?`、`state:"run"`、`meta`；完成时 `phase:"finish"` 携带最终 `id`、`durationMs`、`state`、`meta`、`detail`；前端按 `callId` 原地合并，不产生重复行
- `jobs[]`：`id, command, toolSummary, running, status, startedAt, elapsed, exitCode, logPath, outputTail?`
- `todos[]`：`text, status('done'|'doing'|'todo')`
- 持久化：`data/workspaces.json`（工作区清单、全局选项、`clientAliases`、`sessionAliases`）；`data/mirror-token.json`（本机浏览器镜像专属 32 字节随机令牌，`0o600` 原子写入，支持通过 `POST /api/mirror/token/rotate` 轮换）；`data/workspaces/<id>/auth.json`、`data/workspaces/<id>/gemini-workspace.sqlite`、`logs/`、`data/.lite.lock`；SQLite 新增 `lite_threads`（含 `topic_key`、`web_chat_id`）与 `lite_mirror_turns` 表，并在 `mcp_activity_calls` 通过幂等 `ALTER TABLE` 增量增加 `call_id`、`parent_call_id`、`intent`、`meta_json`、`thread_id`、`user_prompt` 列，兼容旧库存量行；**Owner Password、`mirrorToken` 与 `consoleAuthToken` 只留在本地敏感文件或当前启动终端横幅，不写入 `/api/state`、诊断包或续接指令**。

**全局 UI 状态（仅前端）**

`theme='daylight'`（锁定 B）、`activeId`、`tab('workspace'|'activity'|'skills'|'tunnel')`、`overlay(null|'prompt'|'history'|'mirror-setup'|'add'|'edit-ws'|'edit-alias'|'edit-session-alias'|'edit-thread-title'|'ws-actions'|'confirm-delete'|'confirm-exit'|'confirm-archive'|'confirm-release-lease'|'confirm-release-path-lease')`、`editingClientId`、`editingLease`、`streamShowOutputs(true)`、`showDoneTodos(false)`、`actFilterStatus('all'|'ok'|'err')`、`actFilterTool('')`、`actFilterQuery('')`、`actClientFilter('')`、`actSessionFilter('')`、`focusCallId('')`、`liveActivities(Map)`、`collapsedChildren(Set)`、`activityLog`、`mirrorCache(Map)`、`mirrorSetup`、`archivedTasks[]`、`expandedActs(Set)`、`revealedOwners(Map)`、`tunnel`、`workspaces[]`。

### 0.3 必须保留的业务入口（DOM `data-action` / 操作契约）

原型中的 `data-action` 是交互契约；正式实现保留同等功能入口即可，但不得缺失：

| 入口 | 契约 | 说明 |
|---|---|---|
| 工作区切换 | `select`（胶囊） | 切换 active workspace；重置展开状态；保留当前页签语义 |
| 启动 / 停止工作区 | `toggle` | **B 定稿必须出现在 Hero 操作组**；已停止时显示「启动工作区」，运行中 / 空闲时显示「停止工作区」；停止后禁用复制续接指令，启动后可恢复 |
| 复制续接指令 | `copy` → `prompt` 抽屉 + `copy-prompt` | **仅在已停止或完全无任何任务/待办/活动/自动兜底状态时禁用**（即使模型爆额度未调 `save_handoff`，有自动采集快照仍可复制）；抽屉含提示词全文、`0 token`、不含凭据；`Esc` / 遮罩 / 关闭按钮均可退出 |
| 复制 MCP 地址 | `copy-url` | 复制 `https://<host>/mcp`，toast 回执 |
| 查看 / 复制 Owner Password | `toggle-owner`、`copy-owner` | 默认遮罩；仅点击显示后可见；复制后 toast |
| 顶栏页签 | `set-tab` | 四个页签 `工作区 / 活动 / 技能 / 隧道` 全部可点击并渲染真实子视图；「查看全部」切到 `activity` |
| 隧道状态胶囊 | `set-tab` 到 `tunnel` | 顶部点击进入隧道页：状态、启动 / 停止、最后日志；离线时胶囊有明确 off 状态 |
| 全部停止并退出 | `exit-all` → `confirm-exit` | 低调图标按钮；弹出确认；确认后全部工作区停止、后台任务终止、隧道停止 |
| 工作区操作菜单 | `open-ws-actions` → `open-edit` / `open-delete` | Hero 右上角 `···`；编辑表单与新增共用校验；删除前确认，至少保留一个工作区 |
| 活动展开与富媒体预览 | `toggle-act`、`toggle-children`、`locate-activity` | 点击调用卡片展开分型预览：读取（文件图标 + 行号胶囊 + 带行号代码）、编辑（路径 + `+N/-M` 徽章 + 红绿 Unified Diff）、搜索（查询胶囊 + 命中/文件统计 + 关键词高亮）、命令（摘要 + 剥离 PowerShell 样板后的 `cleanCommand` + exit 徽章 + 深色终端，可展开原始命令行）、交接（任务标题/待办进度）与脚本日志；`execute` 卡片下方缩进嵌套子调用并可一键折叠；同一会话相邻 ≤30 秒调用自动串联为左侧时间轴调用链，链头显示账号真实名称、会话标签、步数、总耗时与改动文件数；`intent` 在卡片顶部显示为柔光气泡 |
| 首页最近调用 | `toggle-act`、`locate-activity` | 展示最近 5 条调用（含实时执行中步骤、分型徽章、Diff 统计与 exit 徽章）；点击卡片展开预览，“在活动页定位链路”跳转活动页、自动展开并高亮该调用 |
| 在线账户看板 | `select-account`、`open-account-alias` → `save-alias`、`open-release-path-lease` → `confirm-release-path-lease` | 工作区主列展示「在线账户」；头部显示「在线 X / 共 Y 个账号 · N 个执行中」；每卡含状态呼吸灯与中文徽章（执行中 / 刚活跃 / 在线待命 / 离线）、真实名称（手动别名或 `#xxxxxx`）、实时动作摘要（执行中显示 `正在执行 <tool> · <摘要>`，空闲显示最近动作与相对时间）、持有写入锁胶囊（悬浮完整路径，点击二次确认单独释放）及编辑名称按钮（支持任意 `clientId`，不限于 `ws.lastClient`）；点击账户卡片跳活动页并按该账号筛选 |
| 终止后台任务 | `terminate-job` | 有一段运行中后台任务时置顶状态条；点击「终止」后更新任务状态、追加一条活动并 toast |
| 归档 / 历史任务恢复 | `archive-task` → `confirm-archive`；`open-history` → `restore-task` | 交接卡右上角并列「历史（含计数）」与「归档」；历史抽屉读取 `GET /api/workspaces/:id/tasks`，支持点击「恢复」调用 `POST /api/workspaces/:id/tasks/:taskId/restore`（已停止时禁用恢复） |
| 写入租约释放 | `open-release-lease` → `confirm-release-lease`；`open-release-path-lease` → `confirm-release-path-lease` | Hero 操作组在存在租约时显示 `写入：<主持有者> 等 N 项` 胶囊，点击弹二次确认后调用 `POST /api/workspaces/:id/lease/release`（空体释放全部）；在线账户卡内每个锁胶囊可精准释放单条文件/工作区租约 |
| 只读 / 路径边界 / Code Mode | `wsReadOnly`、`wsPathJail`、`wsCodeMode` | 新增 / 编辑弹窗提供紧凑开关组；`pathJail` 默认开启；开启 `readOnly` 时自动取消并禁用 `codeMode` 并显示中文提示；Hero 状态旁显示 `只读` 标签 |
| 别名子域与附加技能目录 | `wsAliasHosts`、`wsSkillPaths` | 新增 / 编辑弹窗可选逗号分隔填写；隧道页同时列出主 `host` 与全部 `aliasHosts`（附「别名」标识）映射至 `:${mcpPort}` |
| 技能启停 | `toggle-skill` | 技能页每张卡片展示来源徽章（`workspace` / `custom` 等）与启停按钮，调用 `PATCH /api/workspaces/:id` 更新 `disabledSkills` |
| 活动筛选与诊断导出 | `#actSearchInput`、`#actClientSelect`、`export-diagnostics` | 活动页头部收敛为单行轻顶条（标题 + 计数 + 关键词搜索 + 多账号时按需显示的账号下拉 +「浏览器镜像」+「导出诊断」），移除「全部/成功/失败」与原始工具名下拉等低频日志噪声；卡片副行显示 `时间 · 账号 · 会话名 · 耗时`，展开后可查看参数/输出原文（`argsPreview` / `outputPreview` 分栏） |
| 会话名册与按会话筛选 | `toggle-session-roster`、`select-session`、`open-session-alias` → `save-session-alias`、`clear-act-session` | 环卡下方列出会话名册：名称 = 手动别名 > `会话 N · 短ID`；状态点区分执行中（inFlight）/ 刚活跃（45 秒窗口）/ 已连接·空闲 / 历史会话；显示账号、当前或最近工具 + 摘要、调用次数与相对时间；点击行切到活动页并按该 `sessionId` 筛选（筛选栏出现可清除的会话 chip）；铅笔按钮弹出重命名弹窗调用 `POST /api/workspaces/:id/session-alias`；默认展示全部执行中 / 刚活跃会话，其余补足到最多 3 条（活跃会话超过 3 条时全部保留），`.roster-list` 限高约 200px 内部滚动（展开态放宽至约 264px），其余折叠为「展开其余 N 个会话」/「收起」，保证首屏不被名册挤出「交接」与「连接」卡片 |
| 新增工作区 | `open-add` → `add-workspace` | 表单无端口字段；必填名称、Windows 绝对路径、主公网子域；校验 `host` 与 `aliasHosts` 格式、跨工作区重复与路径重复 |
| 编辑工作区 | `save-edit` | 同新增校验；路径 / 主域 / 别名子域不得与其他工作区冲突 |
| 删除工作区 | `confirm-delete` | 二次确认；移除配置与路由；不删除业务仓库文件 |
| 浏览器镜像与 Codex 混合舞台 | `open-mirror-setup`、`toggle-work-fold`、`open-file-preview`、`open-subagent`、`toggle-stream-outputs` | 活动页及侧边栏底部提供「浏览器镜像」抽屉入口，按需读取本机 `GET /api/mirror/token`；右侧流式舞台将 `mirrorTurns` 与 MCP `activities` 按回合严格单调隔离融合，服务端通过 `turnIndexOffset` 防止网页虚拟滚动导致旧轮下标漂移；进行中采用「温润三点」等待动效与 `patchStreamPaneInPlace` 就地 DOM 差分（不重置动画、不卡顿），完成后自动合并折叠为单行 `已工作 Xm · 思考 + N 步 >`；仅本轮真实修改文件或末尾显式产物行展示交付卡片；子代理仅展示显式 `kind==="subagent"` 线程；右侧检查器按需切换子代理详情与无损 HTML 沙盒 / Markdown / 代码 / Diff 文件预览 |
| 状态演示 | `cycle-phase` | 正式版由服务端事件驱动文案，不伪造进度 |

**版本约束（v1.0.0 定稿）**

- 不出现独立的“演示状态”按钮占用 Hero 操作位：Hero 操作聚焦「复制续接指令」、「启动 / 停止工作区」、按需出现的写入租约胶囊与上次活跃客户端别名。
- 不出现 Google 额度判断或“账号 A 已暂停 / 账号 B 待接力”之类的服务端不可知状态；改由「上次活跃：client-a8f2（可自定义别名）→ 另一账号：随时粘贴续接指令」表达手动接力。
- 不出现按工作区分端口 / 输入端口 / 端口冲突校验；统一动态显示 `:${mcpPort}`。
- 续接指令模板必须完整点名 `resume_work`、`update_plan`、`save_handoff` 三个真实交接工具。
- 诊断包与任何 API（除本地回环按需读取的 `/api/workspaces/:id/owner-password` 与 `/api/mirror/token` 外）不得包含 `ownerToken`、`mirrorToken`、`consoleAuthToken` 或任何凭据。
- THINKING ORBIT 圆环必须由 `progress` 驱动，环心显示活跃会话数，环底显示服务端自动兜底摘要；运行中的后台任务单独显示「后台任务 N 个运行中」，不与活跃会话混算。

### 0.4 回归验证命令与当前证据（2027-01-02）

- **正式实现验证（本轮改造后复跑）**：
  - `npm run typecheck`（`tsc -p tsconfig.json --noEmit`）→ 通过（exit 0）。
  - `npm run build`（`tsc -p tsconfig.json`）→ 构建通过（exit 0）。
  - `npm test` → **31 pass / 0 fail**（覆盖端到端、多子代理、浏览器镜像、HTML 沙盒预览、路径级租约、安全边界与运维脚本）。
  - `node --check extension/content.js` 与 `public/index.html` 内联 JS 语法校验 → 均通过；无头 Edge 实机访问 `http://127.0.0.1:17890/` 验证 Codex 折叠态、就地 DOM 差分、多轮隔离与 0 控制台/运行时错误。
  - 测试覆盖（在原有 17 项基础上新增 P0/P1/P2 验收）：Host 路由与 `/web` 阻断、16 工具 schema（含 8 个工具的 `intent` 可选字段）、中文输出与后台任务接管、工作区别名 / 会话名册与别名、CRUD 校验、SSE 初始状态与双阶段 `start`/`finish` 事件、活动摘要与活动历史、大参数结构化截断与历史脏数据兜底、已停工作区遗留 `RUNNING` 任务映射、已停快照历史 `accountSummaries`、Path Jail（含 agy-fast spill 目录）/ 只读 / Code Mode 去 `fetch`、路径级多租约（不同文件并发、同文件冲突文案、workspace 互斥、单路径/clientId/全量释放、`save_handoff` 与末会话关闭自动释放、只读命令/dryRun/只读 execute 不抢锁、execute 写文件按路径抢锁）、命令意图分类、OAuth `account_label` 持久化与热更新、`shortClientId` 防撞名、多账户状态/实时工具/持有租约聚合、任意 `clientId` 改名不重启、结构化 Diff 脱敏、Code Mode 子调用 `parentCallId` 落库、旧 SQLite 幂等迁移、脱敏、单实例锁与隧道槽位脚本 dry-run。
- **浏览器验证（Headless Chrome 159，真实 SSE 服务）**：
  - 桌面 1440×900 与移动端 390×844：工作区首页、活动页、账户看板、编辑 Diff 展开均无横向溢出；控制台无 JS 报错/异常。
  - 真实 SSE：`run_command` 运行期间账户卡实时显示 `执行中`、`正在执行 run_command · <摘要>`、"工作区级写入锁"胶囊与头部执行中人数；活动页即时插入 `live` 脉冲卡片，完成后按 `callId` 原地更新为 `exit 0` 终态且无重复行。
  - 交互：任意账号重命名（不重启）、账号卡路径锁胶囊二次确认单条释放、点击账户跳转并筛选活动、首页“在活动页定位链路”自动展开并高亮、Code Mode 子调用折叠/展开、读取/搜索/命令/交接/编辑 Diff 分型展开均通过。
- **预览阶段（历史证据，设计文件保留在 `docs/ui-redesign/preview/`）**：
  - `node --check` 通过；1440×900 与 390×844 真实渲染截图均无横向溢出；Headless Chrome 业务交互回归通过。
  - 已知环境限制：无头 Chrome 对 `file://` 剪贴板写入返回拒绝；正式 v1.0.0 控制台的复制入口由真实浏览器验证（见 CHANGELOG 的真实环境 E2E 记录）。

### 0.5 细粒度租约、多账户看板与反重力风格调用链路（2026-12-30）

**P0 · 路径级写入租约**

- `WriteLeaseManager`（`src/state/write-lease.ts`）由单槽独占锁升级为路径级多租约：`scope:"file"` 按 `path.resolve` 规范化（Windows key 统一小写），`scope:"workspace"` 仅用于高危/未知全局命令。同一 `clientId` 可重入并刷新；不同账号修改不同文件完全放行；目标路径重叠、任一方为工作区级租约、或请求工作区级而存在其他账号任意租约时拒绝。冲突文本包含持有者别名与 `clientId`、冲突路径/作用域、剩余保护时间与释放提示。
- 工具执行期间租约 `inFlight=true`；结束后自动降为短保护窗口（默认 25 秒；若配置了 `writeLeaseTtlMs` 则使用该值）。`save_handoff` 成功、该账号在当前工作区的最后一个活跃 MCP 会话关闭、控制台手动释放或保护窗口到期时释放；`releaseByClient` / `releaseByKey` / `releaseLeases(filter)` 均可用。
- 命令意图分类（`src/state/command-intent.ts`）剥离 `powershell -Command` / `cmd /c` 与编码/区域设置样板后分类：
  - `read`（不抢租约）：`git status/log/diff/show/branch`（只读参数）、`ls/dir/pwd/tree/which/where`、`cat/type/head/tail/wc/rg/grep/findstr`、`node -v`、`npm -v`、`tsc --noEmit`、不带 `--fix` 的 `eslint` 等，且无输出重定向、命令替换或未知分段。
  - `file_write`（按解析出的绝对路径申请文件租约）：只读命令配合可静态解析的输出重定向（`>`/`>>`）、`tee`、`Set-Content`/`Out-File` 等；多条安全输出重定向可一次性原子申请多个路径。无法解析的目标回落为 `workspace_write`。
  - `workspace_write`：`git checkout/switch/reset/rebase/merge/pull/stash/clean`、包管理器 `install/add/remove/update`、`rm/mv/cp` 等删除移动、`node script.js` / 脚本执行、`&&`/`||`/`;` 中包含未知命令或其他写入命令等。
- 工具接入：`write_file`/`edit_file` 按 `args.Path` 文件租约；`apply_edits` 的 `dryRun:true` 不抢锁，否则批量原子申请 `args.edits[].path` 并按命令分类追加 `args.verify` 的租约；`run_command`/`run_checks` 按命令分类申请；`execute` 顶层不再一刀切抢锁，改由 `CodeModeManager` 的 `beforeToolCall(clientId, toolName, toolArgs)` 守卫在每个 `tools.*` 子调用前按实际工具/路径申请、调用后释放。只读模式下不产生任何租约。

**P1 · 多账户真实命名与在线看板**

- 前后端统一 `shortClientId()`：剥离 `gemini-workspace-`、`devspace-`、`gemini-`、`client-` 等固定前缀后取 UUID 前 6 位（如 `#a3f2c1`）；若两个自动短标识碰撞，后端 `accountSummaries` 会确定性延长到 8/12/16 位。
- OAuth `/authorize` 表单新增可选 `account_label`；`SingleUserOAuthProvider` 的 `onClientAuthorized(clientId, accountLabel)` 在 Owner Password 校验通过且名称非空时触发，经 `WorkspaceRuntime` → `ConfigStore.setClientAlias` 持久化并热更新运行时别名、交接摘要与 SSE，不重启工作区。`SqliteOAuthStore.listRegisteredClients()` 提供只读注册目录（含 `clientName`、`issuedAt`、`hasValidToken`）。
- `accountSummaries` 合并注册客户端、实时会话、`sessionActivity`、历史统计与租约；空会话（未调用工具）视为 `connected` 而非 `recent`；`running` 携带 `currentTools` 与 `heldLeases`。已停快照同样输出离线 `accountSummaries`。

**P2 · 反重力风格调用链路与实时状态流**

- 8 个核心工具（`read_file`、`write_file`、`edit_file`、`apply_edits`、`batch_search`、`read_slices`、`quick_outline`、`execute`）新增可选 `intent`；`buildServerInstructions` 提示模型可填写 ≤30 字意图。
- SQLite `mcp_activity_calls` 幂等增量加列 `call_id` / `parent_call_id` / `intent` / `meta_json`，旧库老行保留并在读取时按 `args_json`/`output_preview` 推导 `meta`。`meta` 按 `kind` 结构化并脱敏限长；`argsPreview` 与 `outputPreview` 独立保留。
- `CodeModeManager` 新增 `onChildToolStart` / `onChildToolFinish` 钩子：脚本内每次 `tools.*` 调用都生成独立 `callId`、携带 `parentCallId`（外层 `execute` 的 `callId`）落库并广播 SSE，同时复用统一租约守卫。
- 工具开始时广播 `phase:"start"`（`id:"live:<callId>"`、`state:"run"`、`meta`），结束时广播 `phase:"finish"`（最终 `id`、`durationMs`、`exitCode` 等）；前端收到 `start` 立即插入脉冲卡片，收到同 `callId` 的 `finish` 原地替换，不重复。前端把同一 `session` 且相邻间隔 ≤30 秒的调用串联为带左侧时间轴竖线的链块，`execute` 子调用缩进嵌套且可折叠；`intent` 以柔光气泡显示。

## 1. 风格定位与来源

- **产品名称与类型**：Gemini Workspace Lite — 本地多工作区控制台 / 多账号手动接力指挥台（应用型）。
- **任务模式**：新建（Greenfield），关键项目走两阶段门控；当前已完成 Stage A 拍板，进入 Stage B。
- **归类**：应用型（开发者工具 / 本地运维控制台）。
- **拍板预览来源**：[design-preview.html — B 方案定稿补丁版](docs/ui-redesign/preview/design-preview.html)。
- **主风格名称与来源**：**柔光工坊（Lumen Atelier）** — 暖纸底 + 柔和有机渐变 + 圆润轻浮工作岛 + 森林绿主色 + 珊瑚橙接力强调。
- **辅助参考**：仅借鉴 Celtic/Soft UI 式“大圆角容器 + 轻阴影分层”；不使用 A 的黑底、C 的衬线排版。
- **旧版结构病灶与新骨架映射**：
  1. 当前 Docker / 上游 `/web/` 只有单工作区与单端口；新版以 **顶部工作区胶囊 + 单端口 Host 路由** 映射多工作区，信息密度变为“可横向滚动胶囊 + 工作区主卡”。
  2. 旧方案没有任务级共享状态，换号后靠复制聊天记录；新版以 **Hero 额度接力流程 + NEXT STEPS 待办 + HANDOFF NOTE 交接摘要 + 续接指令抽屉** 四个层次呈现共享状态。
  3. 旧活动只是工具流水；新版以 **LIVE TRACE 可展开行 + 后台任务状态条 + 独立活动页签** 分层呈现，错误尾段可原位查看。
  4. 旧配置靠命令行 / 文件；新版将 **工作区 CRUD、MCP 地址、Owner Password、隧道控制、全部退出** 收敛进一个 64px 顶栏 + Hero / 右侧卡片。

## 2. 7 类组件与交互精细化改造对照表

| 类别 | 旧方案痛点 | 新版现代化设计（B · 柔光工坊定稿） | 业务逻辑保持说明 |
|---|---|---|---|
| **1. 导航与上下文** | Docker / 命令行需记多个端口与进程；上游 `/web/` 没有全局视图 | 58px 吸顶顶栏：左侧 `Lite / [🟢 工作区 ▾]` 下拉切换器（内置工作区列表、状态副文与「+ 新增工作区」）+ 四个可点页签（工作区 / 活动 / 技能 / 隧道）+ 右侧可点击隧道状态胶囊「隧道正常 / 隧道已停」+ 低调电源图标「全部停止并退出」；取消页面上方重复的工作区卡片条与重复新建按钮 | 保留全部入口；顶部非内容区仅 58px 吸顶顶栏（远低于 160px 上限）；页签真实切换子视图 |
| **2. 空态设计** | 无工作区 / 已停止 / 无活动时没有引导，复制按钮失效原因不清 | 已停止时 Hero 显示明确「已停止」标签 + 主按钮变「启动工作区」；无活跃任务时 Handoff 卡片给单一引导文案，禁用复制并给出 tooltip 原因；活动为空显示“向连接器发出第一个任务后实时出现”；无技能给兜底卡片 | 保留全部空态、禁用态与原因说明；归档后自动回到“等待新任务”空态，历史活动不丢 |
| **3. 加载 / 思考态** | 上游仅工具日志，网页只显示一句话；圆环容易沦为装饰 | **THINKING ORBIT**：conic-gradient 圆环由 `progress` 驱动（3/4=75%）；环心显示活跃会话数（执行中或近 45 秒内有工具调用的 MCP 会话）；环底显示服务端自动兜底摘要（如 `Git 已改 2 文件 · 上次测试 exit 1`）；环卡下方为**会话名册**（每行：状态点 + 名称 + 账号别名 + 当前/最近工具与一行摘要 + 调用次数与相对时间，可重命名、点击按会话筛选活动页），后台任务单独成条；主列「在线账户」看板展示每个账号的 4 级状态、实时动作与持有路径锁，活动页用双阶段 SSE 先插入执行中脉冲卡片再原地更新，并把同会话相邻调用串成左侧时间轴调用链，`execute` 子调用缩进嵌套；LIVE TRACE 右侧状态文字由 SSE 阶段驱动并支持点击演示 | 进度来自服务端任务完成度，不伪造百分比；不宣称协议不可知的“子代理名称”，会话名只能是手动别名或派生默认名；阶段文案与副标题可切换；无数据时显示 `0` 与 `—`；强制尊重 `prefers-reduced-motion` |
| **4. 列表 / 索引** | 无工作区主从列表，多工作区只能靠端口号辨认 | 顶栏左侧统一工作区下拉器（支持点击切换、展示运行状态与活跃会话/任务计数、底部直达「+ 新增工作区」，按 `Esc` 或点击外部关闭），全站不再于子视图顶部堆叠工作区卡片条 | 保留名称、状态、运行中会话数；选中切换 active workspace 并刷新全部上下文 |
| **5. 核心数据 / 差异** | 看不到已完成步骤、待办、Git 分支、改动与报错；换号不知从哪继续 | **极简低噪声布局（v0.2.1）**：去掉所有英文全大写 Kicker 与科普 `<small>` 注释；Hero 精简为 3 行（标题+状态+`···` / 路径+分支 / 主次按钮+`上次：别名`）；**待办默认折叠已完成项**（`▸ 已完成 N 项`）；**交接摘要限 2 行**；**连接卡只留 URL 与密码两行**（技能移至顶栏独立「技能」页签）；调用卡片按 `meta.kind` 分型呈现：读取带行号预览、编辑展示红绿 Unified Diff 与 `+N/-M` 徽章、搜索高亮命中、命令剥离 PowerShell 样板并展示 exit 徽章与深色终端、交接显示任务标题/待办进度；`intent` 以柔光气泡置于卡片顶部；活动点击展开参数/输出原文（分栏保留 `argsPreview` / `outputPreview`） | 保留全部字段与真实数据；归档仅清当前任务，不删历史活动与运行中后台任务；圆环旋转仅在 `status==='running' && subagents>0` 时触发 |
| **6. 抽屉 / 弹层 / 浮层** | 续接靠手工复制模板；新增 / 编辑 / 删除靠改配置文件 | 续接指令抽屉从右滑入（280ms `cubic-bezier(.2,.8,.2,1)`，遮罩淡入）；新增 / 编辑工作区居中弹窗（240ms 缩放进场）；`···` 工作区操作菜单；删除 / 全部退出 / 归档确认弹窗；所有弹层支持遮罩、关闭按钮、`Esc`、焦点落点（新增表单自动聚焦名称） | 保留原有动作结果与校验；复制 / 新增 / 编辑 / 删除后 toast 回执；关闭后回到工作区，不丢当前页签与展开状态 |
| **7. 按钮 / 表单 / 微反馈** | 启停 / 新增依赖命令行，操作后无统一反馈 | 按钮统一高 38–40px：森林绿主 CTA、浅绿 ghost、珊瑚色 destructive；Hover 上浮 1px、Active 按压缩放；禁用态透明度 + `cursor:not-allowed`；新增表单去掉端口字段（仅名称 / 路径 / 子域），错误信息中文置底；复制后 toast；活动行、胶囊、圆环 hover / focus 清晰 | 保留必填、Windows 绝对路径、host 格式、host / 路径重复校验；至少保留一个工作区；确认弹窗防止误删；删除与退出不误删业务仓库文件 |

## 3. 颜色 Token（含语义色）

> 正式实现必须把以下 Token 放进统一 CSS 变量；组件内不得新增未登记颜色。预览文件为离线自包含已内联同名色值。

| 角色 | Token 名 | Light 值（B 定稿唯一主题） | 用途说明 |
|---|---|---|---|
| 主背景 | `--bg-canvas` | `#F5F1EA` | 暖纸最底层画布 |
| 表面容器 | `--bg-surface` | `#FFFDF8` | Hero、卡片、弹层、抽屉背景 |
| 次级表面 | `--bg-subtle` | `#F5F0E7` | 复制字段、代码字段、标签、禁用底 |
| 墨绿反色表面 | `--bg-ink` | `#1C2A25` | 后台任务条、隧道日志、深色标签 |
| 主文字 | `--text-primary` | `#1C2A25`（Hero 标题 `#16241F`） | 标题与核心正文 |
| 次要文字 | `--text-secondary` | `#6F7D73` | 辅助说明、摘要 |
| 弱化文字 | `--text-muted` | `#948879` | 时间戳、占位符、元信息 |
| 边框 | `--border-default` | `rgba(28,42,37,.08)`；强边框 `rgba(28,42,37,.25)` | 卡片描边、分隔线 |
| 品牌主色 | `--accent-primary` | `#1F6B54` | 主 CTA、选中文字、链接 |
| 强调反色 | `--accent-foreground` | `#FFFDF8` | 主色按钮上的文字 |
| 接力强调色 | `--accent-coral` | `#F07A5A`（深字 `#B35D43`） | 圆环进度、接力箭头、进行中语义 |
| **语义色：成功** | `--status-success` | `#3C9D7A`（深字 `#1F6B54`） | 已连接、启动成功、复制回执 |
| **语义色：警告** | `--status-warning` | `#B35D43`（浅底 `#FFE4D7`） | 进行中 / 待验证、受限提醒 |
| **语义色：错误** | `--status-error` | `#B64D2C`（浅底 `#FFE7DB`） | 校验失败、失败测试、破坏性按钮 |
| **语义色：信息** | `--status-info` | `#3E7C64` | 工具调用元信息、运行中文字 |

补充：主背景允许唯一一种“氛围层”：`radial-gradient(1050px 620px at 8% -12%, #FFE6D5, transparent 60%), radial-gradient(900px 600px at 105% 4%, #DCEFE5, transparent 55%)` 叠在 `#F5F1EA` 上；这是本页唯一持续氛围特效，不再叠玻璃拟态 / 发光描边 / 纹理。

## 4. 字体与字号阶梯（v0.2.1 思源黑体修正）

- **标题与正文字体**：`Segoe UI Variable Text` → `Noto Sans SC` → `Microsoft YaHei UI` → `sans-serif`（本机已自带完整字重 `Noto Sans SC`，零下载避免回退到发扁发硬的微软雅黑）。
- **等宽字体**：`Cascadia Code` → `Cascadia Mono` → `Noto Sans SC` → `monospace`（路径、分支、URL、时间、退出码、密码、代码）。
- **中文排版铁律**：中文标题 **严禁使用负字距**（统一 `letter-spacing: 0`），字重采用柔和清晰的 `600`（标题）/ `500`（按钮与标签）/ `400`（正文）；**全站禁止小于 `11.5px` 的字号**。

| 层级 | 字号 / 行高 | 字重 | 字距 | 适用场景 |
|---|---|---|---|---|
| `hero-title` | 22px / 1.3（移动 20px） | 600 | 0 | Hero 任务标题 |
| `h1`（子视图） | 20px / 1.3 | 600 | 0 | 全部活动 / 已发现技能 / 隧道 |
| `h2` / `h3` | 15px / 1.3 | 600 | 0 | 卡片标题：待办 / 最近调用 / 交接 / 连接 |
| `body` | 13px / 1.6 | 400–500 | 0 | 待办、交接正文、活动文本、按钮 |
| `meta` | 12px / 1.5 | 400–500 | 0 | 路径、分支、状态胶囊、密码、代码 |
| `caption` | 11.5px / 1.4 | 400–500 | 0 | 胶囊副标、耗时、小标签（最低底线） |
| `orbit-number` | 32px / 1 | 600 | -0.03em | 圆环内活跃会话纯数字 |

## 5. 间距、圆角与阴影

- **基础间距基准**：8px（4px 用于紧凑内间距）；卡片间距 13–15px，卡片内边距 12–21px，页面左右 32px（≤900px 时 16px）。
- **桌面顶部 chrome 总高**：单行吸顶顶栏 **58px**（工作区切换已收进顶栏下拉，远低于 160px 目标）；390px 下顶栏紧凑自适应。
- **圆角体系**：`radius-xs 6px` · `radius-sm 9px` · `radius-md 13–14px` · `radius-lg 20–23px` · `radius-xl 26–28px` · `radius-pill 999px`；圆、胶囊优先（大圆角是 B 的视觉签名）。
- **阴影体系**：只用低对比暖色阴影营造纸面浮起：`0 20px 55px rgba(92,72,44,.065)`（Hero）、`0 12px 32px rgba(92,72,44,.035)`（普通卡片）、`0 10px 24px rgba(31,107,84,.18)`（绿主 CTA）；禁止重投影和霓虹光晕。
- **层级**：暖纸底 → 半透明乳白卡片（约 82% `#FFFDF8`）→ 白色浮岛抽屉 / 弹窗（`#FFFDF8`）→ 墨绿状态条 / 深色代码块。

## 6. 动效时长与缓动

- **微交互 Hover / Focus / Toggle / 按压**：150–190ms；常用 `cubic-bezier(.2,.8,.2,1)`，Hover 仅 `translateY(-1px)`，Active `scale(.985)`。
- **容器展开 / 弹层 / 抽屉**：抽屉 280ms 右滑 + 遮罩 220ms 淡入；弹窗 240ms 缩放淡入（`translate(-50%,-50%) scale(.985) → 1`）；活动详情展开 220ms（`dlDetail`）；Toast 240ms 上移 + 淡入。
- **唯一允许的持续特效**：`radial-gradient` 暖纸柔光背景 + **数据驱动的圆形进度环**（conic-gradient）。旋转的小珊瑚点仅在思考 / 运行中旋转；不叠光晕、粒子、玻璃模糊、字符画。
- **可访问性**：全局 `@media (prefers-reduced-motion: reduce)` 下所有动画 / 过渡时长压至 0.001ms，迭代 1 次；按钮、胶囊、输入框、关闭键有清晰 `:focus-visible` 描边（2px 高对比 + 3px offset）；`role=dialog`、`aria-modal`、`aria-labelledby`、`aria-expanded`、`aria-label` 齐备。

## 7. 组件选型与禁用项

- **基础组件库**：原生 HTML / CSS / ESM JS（零构建），按本契约手写 B 方案组件；不引入 TDesign / shadcn/ui 等外部 UI 包。
- **动效组件库**：原生 CSS transitions + WAAPI（仅用于阶段文字切换的轻淡入）；不引入 Motion / Magic UI / GSAP。
- **图标库**：内联 Lucide 风格 SVG（单一 `stroke-width:1.8`、`currentColor`、24×24 viewBox），无 icon font、无外链 CDN。
- **禁用项**：禁止 emoji 充当图标；禁止 CSS/SVG 硬画复杂插画或纹理；禁止混用组件库外观；禁止把 Owner Password、token、cookie 或真实 OAuth 凭据写入预览 / 文档 / 续接指令；禁止为“界面清爽”删减功能入口；禁止服务器不可知状态（Google 额度、邮箱、聊天历史）被写成事实。

---

## 附：B 方案定稿补丁验收清单（用户评审 12 项）

| # | 评审项 | 定稿实现 | 验证 |
|---|---|---|---|
| 1 | 启停工作区按钮缺失 | Hero 操作组：「复制续接指令」+「启动工作区 / 停止工作区」（不再有“演示状态”按钮） | 停止态复制禁用、点击启动恢复可复制；启动/停止 toast 与状态标签更新 |
| 2 | 一键复制 MCP URL + Owner Password | 右下 MCP ENDPOINT 按钮复制 `https://<host>/mcp`；Owner Password 行默认 `••••••••`，显示/隐藏切换 + 复制按钮 | 地址、遮罩显示、显示后复制均已点测；真实剪贴板见 §0.4 说明 |
| 3 | 隧道启停 + 全部退出 | 顶栏隧道胶囊可点，进入隧道页；状态、启动/停止按钮、ingress 映射与末尾日志；电源图标打开「全部停止并退出？」确认 | 停 / 启隧道、pill off 状态、日志追加、全部停止退出均通过 |
| 4 | 本地路径 / Git 分支 / 编辑删除 | Hero 标题下等宽路径 + 分支；右上 `···` → 工作区操作 → 编辑（名称/路径/子域）与删除确认 | 新增、编辑名称与 host、删除、至少保留一个校验均通过 |
| 5 | 活动展开 / 后台任务条 / 四个 Tab | 单行点击展开 `detail`（输出尾段、exit code）；后台任务置顶墨绿条 + 终止；工作区 / 活动 / 技能 / 隧道均可点，查看全部切活动页 | 展开、活动页签、终止 job 追加活动、技能卡片、隧道页均通过 |
| 6 | 归档 / 新任务 | HANDOFF NOTE 右上角「归档 / 新任务」→ 确认弹窗 → 清空 handoff / todos / 当前任务并禁用复制，历史活动保留 | 归档确认、空态、复制禁用、按钮消失均通过 |
| 7 | 服务器不感知账号额度 | 移除“额度已用尽 / 暂停”；状态改为运行中 / 空闲 · 待续接 / 已停止；接力流程展示 `上次活跃：client-a8f2（可自定义别名）→ 另一账号：随时粘贴续接指令` | 默认态、运行态、停止态、W1 空闲态截图与断言通过 |
| 8 | 单端口 Host 路由 | 删除所有每工作区端口字段与冲突校验；新增表单仅名称/路径/一级子域；接口卡显示 MCP URL → `:7676` | 新增弹窗输入项断言（无端口）、host 默认槽位、state 通过 |
| 9 | 圆环接真实数据 | `--p:75%`（3/4）驱动进度环；环心 `ACTIVE SUBAGENTS` 数字 + `最后工具 · save_handoff`；环底 `服务端自动兜底：Git 已改 2 文件 · 上次测试 exit 1` | 默认态 `style="--p:75%"`、圆环数字与后缀文案断言通过 |
| 10 | chips 横向滚动 | `.dl-chips` `flex-wrap:nowrap; overflow-x:auto`；`.dl-chip{flex:none}`；滚动条隐藏 | 390px 与桌面 10 个工作区时内部滚动、页面无横向溢出通过 |
| 11 | 续接指令点名全部三个真实工具 | `buildPrompt()` 点名 `resume_work`、`update_plan`、`save_handoff` | v1.0.0 抽屉提示词断言三者均出现 |
| 12 | 资料真相与原型边界 | 所有数据标注示例；Owner Password 为演示值；状态、权限与文案只承诺 Phase 1 可实现范围 | 预览页顶栏/文档/正文均说明示例数据与原型演示边界 |
