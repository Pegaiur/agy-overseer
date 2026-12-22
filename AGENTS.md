# agy-overseer — 项目代理指南

> 仅当用户明确要求安装、升级或检查正式发行版 OVSR 时，先读仓根 [INSTALL.md](./INSTALL.md)，跳过下方开发构建与联调命令。

## 项目概述

**agy-overseer** 是面向 **Antigravity Desktop App** 的中立、无感安装、纯竞态治理的多代理异构协作编排插件仓库（现行 **v4.0 精简协作架构**，`Case + Workspace + Run + Post` 四表三态）：
- 技术栈：Node.js >= 22.13.0（ESM、内置免标志 `node:sqlite`、`node:test`）、pnpm、`esbuild`（单文件 MCP App 看板 HTML 与自包含 ESM 运行入口）。零原生 `.NET` 编译链、零运行期 `node_modules`。
- 权威工程契约：[docs/impl-contract.md](docs/impl-contract.md)；宿主能力核实档案：[docs/agy-api-dossier.md](docs/agy-api-dossier.md)；安装与升级：[INSTALL.md](INSTALL.md)。
- **诚实声明**：① 当前版本为 **`4.3.0`**，后续发版统一通过 `pnpm run version:bump` 管理；② **Hermes ACP 驱动已完成 Windows 实机与全链路验证（默认继承用户 Hermes home + 注入 `HERMES_IGNORE_RULES=1` / `HERMES_ACCEPT_HOOKS=1` 会话级隔离与逻辑 `memoryKey` 互斥，仅显式指定 `hermesHome` 时覆写 `HERMES_HOME`）**；③ Windows Antigravity Desktop App 为首要验证平台，**非 Windows 平台尚未实机验证**。

## 核心规则

1. **中文注释与提交**：代码注释、文档与 Git 提交信息默认使用中文（Conventional Commits）。
2. **绝不触碰历史环境**：禁止修改 `~/.codex` 现有配置或 `~/.gemini/config/config.json`；插件安装仅限 `%USERPROFILE%\.gemini\config\plugins\agy-overseer`。
3. **敏感信息脱敏**：绝不读取或打印 `~/.codex/auth.json`、任何 API Key 或 `ANTIGRAVITY_CSRF_TOKEN` 原值。
4. **纯竞态内核与仅保留两项非权限防呆**：宿主 Harness 负责一切权限与审批；OVSR 仅守并发与竞态（独立 `overseer-v4.sqlite` 单写锁、幂等、`BUSY`、`STALE_CONTROL`、盲审齐卷广播可见性、进程树诚实停稳）以及两项非权限防呆：① 非空 `AGY_OVERSEER_WORKER_ROLE`（空串/纯空白不拦截，且 `--mode=peer` 仅暴露单工具 `ask_peer`）防递归；② 本地 IPC `instanceId` 防轮换串台。
5. **`worktree` 新建硬边界**：同检出活跃写冲突一律返回 `BUSY`，严禁静默自动建 `worktree`；新建 `worktree` 必须经用户明确授权，禁自动清理、合并或推送；`review_loop`/`consult` 支持既有工作树原树重挂（`reuse`）。
6. **单向依赖分层**：`shared → platform → store → adapters → ctl → sidecar → mcp → ui`；跨层复用同一逻辑时先找依赖方向允许的归属，避免原地复制。
   - `src/shared/`（纯常量、Schema、`case.mjs`、`peer.mjs`、状态机、`workers.mjs` v2、工作区词法，除 `paths.mjs` 仅用 `node:path` 外零 Node 内置依赖、零 I/O 副作用）
   - `src/platform/`（无状态 OS/FS 常规 I/O、黑名单环境清洗、可执行探测 `discovery.mjs`/`hermes-exe.mjs`、Git 工作区探测 `workspace.mjs`、纯 Node + `taskkill /T /F` 进程树停稳 `process-tree.mjs` 与 `codex-stdio.mjs`，仅依赖 `src/shared/`）
   - `src/store/`（独立 `overseer-v4.sqlite` `SCHEMA_VERSION = 5` 四表 `cases`/`workspaces`/`runs`/`posts` 单写者账本与盲审可见性过滤 `visibility.mjs`）
   - `src/adapters/`（公共 `acp-transport.mjs`/`acp-session.mjs`、`driver-registry.mjs`、平级驱动 `agy-acp*` / `codex-gpt*` / `hermes-acp.mjs`、`worktrees.mjs` 原树重挂与 `scope` 裁剪、`source-context.mjs` 中性材料装配）
   - `src/ctl/`（`workers.mjs`、`doctor.mjs` 只读诊断、`sidecar-client.mjs`、`errors.mjs`）
   - `src/sidecar/`（本地按需单实例常驻进程：`case-engine.mjs`/`case-advance.mjs`/`case-dispatch.mjs`/`case-settlement.mjs`/`peer.mjs`、`ipcMajor: 4` 兼容旧代 v3、`activeHttpRequests` 原子排空、`workers.json` v2 按需热读、信号）
   - `src/mcp/`（薄 MCP Server：恒列 10 工具、5 无头核心 + Desktop 增配、双向 `roots/list`、按需单飞懒拉起、`peer-server.mjs` 可选轮内单工具服务、`wait-*` 与 `ui://` 资源服务）
   - `src/ui/`（8 模块纯浏览器无环源码：`case-card.mjs` 替代 `salon-card.mjs`，`markdown.mjs` 零改动；严禁导入 `contract.mjs`/`tool-defs.mjs`/`case.mjs`/`peer.mjs`/`paths.mjs`）
   - `plugin/`（插件清单、`mcp_config.json`、精简 `rules/AGENTS.md` 与 `skills/overseer/SKILL.md`、打包入口包装 `run-mcp.mjs --mode=peer` / `run-sidecar.mjs`）
7. **已彻底拆除模块（严禁重新引入）**：`src/shared/policy.mjs`、`src/shared/salon.mjs`、`src/ctl/config.mjs`、`src/ui/salon-card.mjs`、`native/win-acl-check.cs`、`native/win-job-runner.cs`、`src/adapters/win-job.mjs`、`src/sidecar/worktree-retention-target.mjs`、`plugin/runtime/setup.mjs`、`plugin/runtime/wait-run.mjs`、`scripts/deploy.mjs`、`scripts/lib/configure-policy.mjs` 与 `plugin/sidecars/daemon/`。
8. **信任边界与诚实状态**：仅在外部边界校验，审查按宿主负责权限与审批、OVSR 仅守竞态/状态真实性/防递归/IPC 防串台的边界判断；严禁伪造取消成功、静默降档模型或忽略缺失证据（证据不足一律落 `unknown` / 待核实，`unknown` 遗留占位须经 `release` 显式清除）。
9. **防滑向 Orca 红线**：禁止引入通用 CLI 模板、命令透传、PTY 终端、聊天框、自动调度队列、依赖图或自动 `git merge/push`。

## 统一静态包构建与版本隔离纪律

- **构建同构静态包**：`scripts/build.mjs` 使用 `esbuild` 输出单文件 `plugin/dist/board.html` 与统一 11 文件纯静态单层目录 `dist/agy-overseer/`（含随包配置手册 `skills/overseer/workers-config.md` 及仅依赖 `node:*` 的自包含 `runtime/run-mcp.mjs` 与 `runtime/run-sidecar.mjs`，零 `node_modules`、零 `.exe`、无 `disabled` 字段）。
- **发行装配与验包**：`scripts/release.mjs` 复用 `buildStaticBundle` 装配同构 `dist/release/agy-overseer-v<version>-win-local.zip` 与 `.sha256`，并强制通过 `verifyReleaseArchive`（单层白名单、零个人本机路径泄漏、零废弃文件、零非 `node:*` 外部导入）。
- **版本隔离纪律**：版本号单一真相源与同步门禁位于 `scripts/version.mjs`（测试 `tests/unit/version.test.mjs`）；`scripts/build.mjs` 与 `scripts/release.mjs` 必须保留 `buildAll`、`assembleRelease` 导出与 `checkVersionSync` fail-fast 抛错语义。常规代码变更不得擅自改动 `scripts/version.mjs` 或手动多处改写版本号；统一发版通过 `pnpm run version:bump` / `sync` 执行。

## 常用目录结构

```text
agy-overseer/
├── AGENTS.md / README.md / README.zh-CN.md / INSTALL.md
├── CHANGELOG.md / CONTRIBUTING.md / SECURITY.md / LICENSE / NOTICE
├── package.json
├── .agents/                    # 仓内开发用本地 Skills（绝不进发布包）
├── .github/                    # Issue / PR 模板
├── docs/
│   ├── impl-contract.md        # v4.0 现行工程实现契约
│   └── agy-api-dossier.md      # Antigravity Desktop 宿主能力核实档案
├── fixtures/                   # 协作验收用故意故障样例（panel-bug-app）
├── src/                        # shared / platform / store / adapters / ctl / sidecar / mcp / ui
├── plugin/                     # plugin.json / mcp_config.json / rules / skills（含 workers-config.md）/ runtime 包装
├── scripts/                    # build.mjs / release.mjs / version.mjs / live.mjs / lib/* / probes/*
└── tests/                      # architecture / unit / integration / system / support / live
```

## 常用验证命令

> 测试写作纪律：优先复用 `tests/support/` 公共搭建与 Fake（普通业务 Fake 默认省略静态 `capabilities`，由生产注册表自动补齐）；测试文件 ≤ 800 行；按行为域归位到 `architecture / unit / integration / system / live`（`unit/shared` 与 `unit/ui` 须保持跨平台洁净，禁止 `node:sqlite`/`node:http`/`node:child_process`），避免补丁式堆叠与历史前缀命名；同类情况尽量在更底层测完。

- 架构门禁 + 单元测试（沙盒内）：`pnpm test`
- 跨平台可移植单测（`shared + ui`，沙盒内）：`pnpm run test:portable`
- 集成测试（沙盒内）：`pnpm run test:integration`
- 系统测试（沙盒内）：`pnpm run test:system`
- 全量离线测试（沙盒内）：`pnpm run test:all`
- 构建单文件看板与静态单层包 `dist/agy-overseer/`：`pnpm run build`
- 装配同构发行 ZIP 并执行 `verifyReleaseArchive`：`pnpm run release`
- 版本一致性校验与推算：`pnpm run version:check` / `pnpm run version:plan` / `pnpm run version:bump`
- 实机开发安装与热重载（需越出沙盒且 Desktop 运行中）：
  - 完整刷新（构建门槛 → 同卷改名安装 → 轮换空闲 Sidecar → 刷新 MCP → L1–L3 验收）：`node scripts/live.mjs reload-dev`
  - 仅轮换空闲 Sidecar：`node scripts/live.mjs reload-sidecar`
  - 其他子命令：`node scripts/live.mjs <preflight|ls-plugins|install-plugin|uninstall-plugin|refresh-mcp|sidecar-logs|probe-script|test-live|workers-list|workers-check|workers-probe|configure-workers>`
- 只读脱敏诊断模块：`src/ctl/doctor.mjs`（导出 `runDoctor`，不作为 `live.mjs` 子命令）。
