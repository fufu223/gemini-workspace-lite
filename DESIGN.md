# Gemini Workspace Lite — DESIGN.md（设计契约）

> 版本：v1.0.0 · 完整安全与协作控制台版 · 2026-12-28  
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
- **MCP 统一入口**：所有工作区共享 `127.0.0.1:7676` 一个本地端口，由请求 `Host`（支持主域 `host` 与多个别名子域 `aliasHosts`）分发到各自的 `WorkspaceRuntime`；每个工作区独立 `auth.json`、`gemini-workspace.sqlite`、技能与任务状态。
- **控制台状态流**：前端通过 SSE 接收 `state` / `workspace` / `activity` / `job` / `tunnel` 增量事件；活动流到达前端目标 ≤ 50ms，DOM 只保留最近 300 条。修改或启停操作遵循“请求成功 → 服务端广播 → 界面更新”；乐观反馈只在必要时使用，失败要回滚并显示中文原因。
- **端口规则**：工作区没有独立端口字段；新增 / 编辑 / 启停工作区都只变动 Host 路由实例，**不重启 cloudflared，不打断其他工作区中的 Gemini Task**。
- **状态真相**：服务端无法读取 Google 额度、无法知道用户何时切换 Google 账号；界面只显示可观测状态：`运行中`、`待续接`、`已停止`。
- **账号信息**：只显示服务端可见的 OAuth `clientId` 短 ID（示例 `client-a8f2`）与可选自定义别名；不猜测或展示 Google 邮箱。Gemini 聊天历史不会也不应共享。

v1.0.0 控制台 API 契约：

| 方法 | 路径 | 语义 |
|---|---|---|
| GET | `/api/state` | 返回全局配置（不含 Owner Password 明文）、工作区快照（含 `aliasHosts`、`readOnly`、`pathJail`、`codeMode`、`writeLease`、`archivedCount`、`sessionSummaries`）、隧道状态、版本 `1.0.0` |
| GET | `/api/workspaces/:id/owner-password` | 仅本地回环按需读取指定工作区 Owner Password（供点击显示或一键复制使用，不入日志） |
| GET | `/api/events` | SSE：实时推送状态与活动增量（`state` / `workspace` / `activity` / `job` / `tunnel`） |
| POST | `/api/workspaces` | 新增工作区：`name`、`path`、`host`（可选 `aliasHosts`、`skillPaths`、`disabledSkills`、`readOnly`、`pathJail`、`codeMode`、`writeLeaseTtlMs`）；本地端口恒为 `mcpPort` |
| PATCH | `/api/workspaces/:id` | 编辑名称 / 路径 / 主域 / `aliasHosts` / `skillPaths` / `disabledSkills` / `readOnly` / `pathJail` / `codeMode` / `writeLeaseTtlMs` / `autoStart` |
| DELETE | `/api/workspaces/:id` | 移除工作区配置与路由；不直接删除业务仓库文件（至少保留一个工作区） |
| POST | `/api/workspaces/:id/start` · `/stop` | 挂载 / 卸载该工作区的 Host 路由与运行时；停止时终止该工作区后台任务 |
| POST | `/api/workspaces/:id/archive` | 归档当前任务：清空当前交接摘要与待办，归档记录入历史表，历史活动保留 |
| GET | `/api/workspaces/:id/tasks` | 读取工作区历史归档任务列表 `{ archived: ArchivedTaskItem[] }`（支持可选 `?limit=`） |
| POST | `/api/workspaces/:id/tasks/:taskId/restore` | 恢复指定历史归档任务至当前活跃状态（任务不存在返回 `404`，工作区已停返回 `409`） |
| POST | `/api/workspaces/:id/lease/release` | 手动释放当前工作区的 `clientId` 作用域写入租约（工作区已停返回 `409`） |
| POST | `/api/workspaces/:id/jobs/:jobId/terminate` | 终止指定的跨会话后台命令 |
| POST | `/api/workspaces/:id/client-alias` | 设置指定 `clientId` 的本地别名 |
| GET | `/api/diagnostics` | 返回脱敏诊断 JSON（`version`、`mcpPort`、`consolePort`、`platform`、`nodeVersion`、`uptimeSec`、`tunnel` 摘要、`gateway` 诊断）；传 `?download=1` 附加 `Content-Disposition: attachment; filename="lite-diagnostics.json"`，绝不包含 `ownerToken` 或任何凭据 |
| POST | `/api/tunnel/start` · `/stop` | 启动 / 停止 Lite 托管的 cloudflared 子进程并记录末尾日志 |
| POST | `/api/exit-all` | 停止全部工作区与后台任务、停止隧道并释放实例锁后退出 Lite |

复制类操作在控制台内完成，不产生写接口：

- `https://<host>/mcp`（MCP 地址）
- 当前工作区 Owner Password（默认遮罩，支持未显示明文直接一键复制防肩窥，或点击眼睛图标显示；不进入日志、不进入续接指令）
- `buildPrompt(workspace)` 生成的续接指令（确定性模板，**点名 `resume_work`、`update_plan`、`save_handoff` 三个真实交接工具**）

### 0.2 状态与持久化 Key

**工作区（服务端 model，前端镜像）**

`id, name, path, host, aliasHosts[], status('running'|'idle'|'stopped'), sessions, subagents, updated, lastClient, clientAlias, lastTool, autoState, branch, progress(0..1), progressText, taskTitle, handoff, todos[], jobs[], skills[], activities[], readOnly, pathJail, codeMode, writeLease, archivedCount, sessionSummaries[]`

- `writeLease`：`null` 或 `{ holderClientId, holderAlias, acquiredAt, expiresAt }`（按 `clientId` 作用域加锁，支持控制台手动确认释放）
- `sessionSummaries[]`：`{ sessionId, clientId, clientAlias, calls, errors, lastAt, active }`
- `skills[]`：`{ name, description, path, source?, enabled? }`
- `activities[]`：`id, time, createdAt, tool, icon, session, clientId?, text, state('ok'|'warn'|'run'), meta, detail, durationMs, isError`
- `jobs[]`：`id, command, toolSummary, running, status, startedAt, elapsed, exitCode, logPath, outputTail?`
- `todos[]`：`text, status('done'|'doing'|'todo')`
- 持久化：`data/workspaces.json`（工作区清单与全局选项）；`data/workspaces/<id>/auth.json`、`data/workspaces/<id>/gemini-workspace.sqlite`、`logs/`、`data/.lite-instance.lock`；**Owner Password 与 `consoleAuthToken` 只留在本地敏感文件或当前启动终端横幅，不写入本契约、诊断包或续接指令**。

**全局 UI 状态（仅前端）**

`theme='daylight'`（锁定 B）、`activeId`、`tab('workspace'|'activity'|'skills'|'tunnel')`、`overlay(null|'prompt'|'history'|'add'|'edit-ws'|'edit-alias'|'ws-actions'|'confirm-delete'|'confirm-exit'|'confirm-archive'|'confirm-release-lease')`、`showDoneTodos(false)`、`actFilterStatus('all'|'ok'|'err')`、`actFilterTool('')`、`actFilterQuery('')`、`archivedTasks[]`、`expandedActs(Set)`、`revealedOwners(Map)`、`tunnel`、`workspaces[]`。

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
| 活动展开 | `toggle-act` | 点击单条活动展开参数 / 输出尾段 / exit code；`aria-expanded` 同步；支持键盘 Enter / Space |
| 终止后台任务 | `terminate-job` | 有一段运行中后台任务时置顶状态条；点击「终止」后更新任务状态、追加一条活动并 toast |
| 归档 / 历史任务恢复 | `archive-task` → `confirm-archive`；`open-history` → `restore-task` | 交接卡右上角并列「历史（含计数）」与「归档」；历史抽屉读取 `GET /api/workspaces/:id/tasks`，支持点击「恢复」调用 `POST /api/workspaces/:id/tasks/:taskId/restore`（已停止时禁用恢复） |
| 写入租约释放 | `open-release-lease` → `confirm-release-lease` | 存在 `writeLease` 时在 Hero 操作组显示 `写入：<别名/短ID>` 胶囊，点击弹二次确认后调用 `POST /api/workspaces/:id/lease/release` |
| 只读 / 路径边界 / Code Mode | `wsReadOnly`、`wsPathJail`、`wsCodeMode` | 新增 / 编辑弹窗提供紧凑开关组；`pathJail` 默认开启；开启 `readOnly` 时自动取消并禁用 `codeMode` 并显示中文提示；Hero 状态旁显示 `只读` 标签 |
| 别名子域与附加技能目录 | `wsAliasHosts`、`wsSkillPaths` | 新增 / 编辑弹窗可选逗号分隔填写；隧道页同时列出主 `host` 与全部 `aliasHosts`（附「别名」标识）映射至 `:${mcpPort}` |
| 技能启停 | `toggle-skill` | 技能页每张卡片展示来源徽章（`workspace` / `custom` 等）与启停按钮，调用 `PATCH /api/workspaces/:id` 更新 `disabledSkills` |
| 活动筛选与诊断导出 | `set-act-status`、`#actToolSelect`、`#actSearchInput`、`export-diagnostics` | 活动页顶部提供会话摘要胶囊（别名、调用次数、错误数、活跃点）、单行筛选栏（全部/成功/失败 + 工具下拉 + 关键词搜索）及右上「导出诊断」按钮 |
| 新增工作区 | `open-add` → `add-workspace` | 表单无端口字段；必填名称、Windows 绝对路径、主公网子域；校验 `host` 与 `aliasHosts` 格式、跨工作区重复与路径重复 |
| 编辑工作区 | `save-edit` | 同新增校验；路径 / 主域 / 别名子域不得与其他工作区冲突 |
| 删除工作区 | `confirm-delete` | 二次确认；移除配置与路由；不删除业务仓库文件 |
| 状态演示 | `cycle-phase` | 正式版由服务端事件驱动文案，不伪造进度 |

**版本约束（v1.0.0 定稿）**

- 不出现独立的“演示状态”按钮占用 Hero 操作位：Hero 操作聚焦「复制续接指令」、「启动 / 停止工作区」、按需出现的写入租约胶囊与上次活跃客户端别名。
- 不出现 Google 额度判断或“账号 A 已暂停 / 账号 B 待接力”之类的服务端不可知状态；改由「上次活跃：client-a8f2（可自定义别名）→ 另一账号：随时粘贴续接指令」表达手动接力。
- 不出现按工作区分端口 / 输入端口 / 端口冲突校验；统一动态显示 `:${mcpPort}`。
- 续接指令模板必须完整点名 `resume_work`、`update_plan`、`save_handoff` 三个真实交接工具。
- 诊断包与任何 API（除本地回环按需读取的 `/api/workspaces/:id/owner-password` 外）不得包含 `ownerToken`、`consoleAuthToken` 或任何凭据。
- THINKING ORBIT 圆环必须由 `progress` 驱动，环心显示活跃子代理数，环底显示服务端自动兜底摘要。

### 0.4 回归验证命令与当前证据（v1.0.0 · 2026-12-28）

- **正式实现验证（本次发布前复跑，Node `v24.22.3`）**：
  - `node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit` → 通过（exit 0）。
  - `node node_modules/typescript/bin/tsc -p tsconfig.json` → 构建通过（exit 0）。
  - `node --import ./bin/silence-sqlite-warning.js --test dist/tests/lite.test.js dist/tests/ops.test.js dist/tests/security.test.js` → **10 pass / 0 fail / 3 suites**。
  - 测试覆盖：Host 路由与 `/web` 阻断、双 OAuth client 与 16 工具 schema、中文输出与后台任务接管、工作区别名校验与 CRUD、SSE 初始状态、Path Jail / 只读 / Code Mode 去 `fetch` / `clientId` 写入租约、脱敏、单实例锁与隧道槽位脚本 dry-run。
- **预览阶段（历史证据，设计文件保留在 `docs/ui-redesign/preview/`）**：
  - `node --check` 通过；1440×900 与 390×844 真实渲染截图均无横向溢出；Headless Chrome 业务交互回归通过。
  - 已知环境限制：无头 Chrome 对 `file://` 剪贴板写入返回拒绝；正式 v1.0.0 控制台的复制入口由真实浏览器验证（见 CHANGELOG 的真实环境 E2E 记录）。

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
| **1. 导航与上下文** | Docker / 命令行需记多个端口与进程；上游 `/web/` 没有全局视图 | 64px 顶栏：品牌 + 四个可点页签（工作区 / 活动 / 技能 / 隧道）+ 可点击隧道状态胶囊「已连接 / 已停止」+ 新增工作区 + 低调电源图标「全部停止并退出」；工作区切换用横向可滚动胶囊 | 保留全部入口；顶部非内容区（顶栏 + 胶囊 ≤ 118px）不超过 160px；页签真实切换子视图 |
| **2. 空态设计** | 无工作区 / 已停止 / 无活动时没有引导，复制按钮失效原因不清 | 已停止时 Hero 显示明确「已停止」标签 + 主按钮变「启动工作区」；无活跃任务时 Handoff 卡片给单一引导文案，禁用复制并给出 tooltip 原因；活动为空显示“向连接器发出第一个任务后实时出现”；无技能给兜底卡片 | 保留全部空态、禁用态与原因说明；归档后自动回到“等待新任务”空态，历史活动不丢 |
| **3. 加载 / 思考态** | 上游仅工具日志，网页只显示一句话；圆环容易沦为装饰 | **THINKING ORBIT**：conic-gradient 圆环由 `progress` 驱动（3/4=75%）；环心显示活跃子代理数 + 最后工具名；环底显示服务端自动兜底摘要（如 `Git 已改 2 文件 · 上次测试 exit 1`）；LIVE TRACE 右侧状态文字由 SSE 阶段驱动并支持点击演示 | 进度来自服务端任务完成度，不伪造百分比；阶段文案与副标题可切换；无数据时显示 `0` 与 `—`；强制尊重 `prefers-reduced-motion` |
| **4. 列表 / 索引** | 无工作区主从列表，多工作区只能靠端口号辨认 | 顶栏下 1 行圆角胶囊（**`工作区 / 活动 / 技能` 三个页签均保留显示**，仅 `隧道` 全局页隐藏），选中态发光浮起 + 状态圆点；横向可滚动（不撑破页面）；保留键盘 focus 环 | 保留名称、状态、运行中会话数；选中切换 active workspace 并刷新全部上下文 |
| **5. 核心数据 / 差异** | 看不到已完成步骤、待办、Git 分支、改动与报错；换号不知从哪继续 | **极简低噪声布局（v0.2.1）**：去掉所有英文全大写 Kicker 与科普 `<small>` 注释；Hero 精简为 3 行（标题+状态+`···` / 路径+分支 / 主次按钮+`上次：别名`）；**待办默认折叠已完成项**（`▸ 已完成 N 项`）；**交接摘要限 2 行**；**连接卡只留 URL 与密码两行**（技能移至顶栏独立「技能」页签）；活动点击展开详情 | 保留全部字段与真实数据；归档仅清当前任务，不删历史活动与运行中后台任务；圆环旋转仅在 `status==='running' && subagents>0` 时触发 |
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
| `orbit-number` | 32px / 1 | 600 | -0.03em | 圆环内活跃子代理纯数字 |

## 5. 间距、圆角与阴影

- **基础间距基准**：8px（4px 用于紧凑内间距）；卡片间距 13–15px，卡片内边距 12–21px，页面左右 32px（≤900px 时 16px）。
- **桌面顶部 chrome 总高**：顶栏 64px + 工作区胶囊行约 46px ≈ **110px**（≤160px 目标）；390px 下两行顶栏自适应。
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
