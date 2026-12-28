# 贡献指南（Contributing）

欢迎向 **Gemini Workspace Lite** 提交缺陷修复、文档改进或安全增强。

## 仓库结构

- `src/console/`：本地控制台 HTTP / SSE 服务与启动入口
- `src/runtime/`：配置存储、单实例锁、多工作区 `Host` 网关、隧道管理与运行时生命周期
- `src/engine/`：MCP 工具桥接、快速工具、Code Mode 沙箱、OAuth 2.1、Path Jail、脱敏与技能发现
- `src/state/`：任务交接存储、`resume_work` / `update_plan` / `save_handoff` 工具与账号级写入租约
- `src/tests/`：基于 `node:test` 的单元测试、安全测试与运维脚本测试
- `public/`：零构建原生 HTML / CSS / ESM 控制台页面
- `scripts/`：隧道槽位、桌面快捷方式、托盘启动与迁移辅助脚本
- `docs/ui-redesign/preview/`：B 方案（柔光工坊）设计预览

## 本地开发与验证

需要 Node.js `>= 22.19 < 27`（推荐 Node 24）与 `pnpm`：

```powershell
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm run build
pnpm test
```

## 提交前必检清单

1. **严禁提交隐私或本机信息**：不要包含个人绝对路径、真实域名、Cloudflare Tunnel ID、`auth.json`、`*.sqlite`、`*.log`、`.lite-env.bat` 或任何令牌/密码。
2. **测试域名统一使用保留域**：测试与示例统一使用 `example.com`（如 `ws5.example.com`）。
3. **保持安全边界**：改动工具执行或文件路径逻辑时，必须经过 `assertPathAllowed` 并补充相应测试用例；不得重新开放 Code Mode 的网络请求能力。
4. **保持控制台零构建与轻量**：不引入重型前端构建链或外部 CDN 资源。
5. **全量通过构建与测试**：提交 Pull Request 前确认 `pnpm run build` 与 `pnpm test` 全部通过。
