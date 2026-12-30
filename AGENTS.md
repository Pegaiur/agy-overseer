# AGY Overseer — 项目代理指南

## 项目定位

**AGY Overseer（OVSR）v6（Worker-First）** 是面向 **Antigravity Desktop App** 的多代理异构协作插件的 7 包 TypeScript workspace 净室实现（`Pegaiur/agy-overseer`）。

- **技术栈基线**：
  - 开发 / CI：Node.js `>=22.18.0`（原生 Type Stripping 免构建直跑 `.ts` + `node:test`）、pnpm workspace、`typescript >=5.8`（`tsc --noEmit`）
  - 终端用户发行包：13 文件纯静态单层插件包、服务端运行期零 `node_modules`（仅依赖 `node:*`）、终端用户运行基线 Node.js `>=22.13.0`

## 核心红线

1. **中文注释与提交**：代码注释、文档与 Git 提交信息默认使用中文（Conventional Commits）。
2. **并行零干扰红线**：开发与测试一律使用独立隔离目录与 `next` profile，严禁覆写 `%USERPROFILE%\.gemini\config\plugins\agy-overseer`，严禁干扰现役 Sidecar 或读写现役 `overseer-v4.sqlite`；仅在用户明确指令本机正式通道刷新时，方可经独立脚本 `node scripts/install-release.ts --apply` 执行（且严格不绑定升版/CHANGELOG/Tag/GitHub Release）；严禁修改 `~/.codex` 或 `~/.gemini/config/config.json`。
3. **敏感信息脱敏**：绝不读取或打印 `~/.codex/auth.json`、任何 API Key 或 `ANTIGRAVITY_CSRF_TOKEN` 原值；严禁在仓内代码、测试或发行产物中泄漏个人本机绝对路径。
4. **纯竞态内核**：目录访问、文件读写与工具审批归宿主 Harness；OVSR 仅守并发竞态、状态真实性、防递归与本地 IPC 防串台。
5. **防滑向 Orca 红线**：禁止引入通用 CLI 模板、命令透传、PTY 终端、聊天框、自动调度队列、依赖图或自动 `git merge/push`。
6. **TypeScript 原生擦除与单文件纪律**：
   - 启用 `strict`、`noEmit`、`erasableSyntaxOnly`、`verbatimModuleSyntax`、`allowImportingTsExtensions`；
   - 禁 `enum`、参数属性、运行期 `namespace` 与自定义路径别名；其余 6 包与 Node 侧保持纯 `.ts` 且相对导入写磁盘真实 `.ts` 后缀，`@ovsr/ui` 启用 `jsx: "react-jsx"`（保持 `types: []`，禁隐式 `@types/node` 泄漏）并允许显式 `.tsx` 相对导入；
   - 不设单文件行数硬上限（按职责内聚拆分；默认 ~800 行仅作非阻塞软参考，严禁以压缩排版、删注释或机械续篇凑行数）。

## 活体 Spec 索引

> 采用 **Concliude-Lite 轻量活体 Spec**（先轻后重，不够再加）。3 列常青表**不设版本列与日期列**，避免双写漂移；本表与 `docs/specs/*.md` 由 [spec-guard.test.ts](tests/architecture/spec-guard.test.ts) 双向校验。
> Spec 内用路径与符号锚定替代整段代码拷贝（如 `packages/protocol/src/case-plan.ts#compileCasePlan`），重大架构决策记入所属 Spec 文末 `## 变更决策与待偿债务`。

| Spec | 覆盖范围 | 何时必读 |
| :--- | :--- | :--- |
| [runtime-packaging.md](docs/specs/runtime-packaging.md) | `PLUGIN_IDENTITY`、7 包 DAG、TS 三分层、`RuntimeLayout`、双入口零自启与静态包 `metafile`/AST 断言 | 修改包拆分、`tsconfig`、路径布局、IPC 身份隔离、构建打包或架构守卫前必读 |
| [kernel-store.md](docs/specs/kernel-store.md) | 协议核心、`overseer-v4.sqlite` 4 表 `STRICT` Schema、单事务写路径、`unknown`/`release`、`recover()`、8s 停稳与环境清洗 | 修改错误码/意图/结算决策、SQLite Schema/事务/锁、崩溃恢复、进程树停稳或 `.done` 信号前必读 |
| [drivers.md](docs/specs/drivers.md) | 驱动注册表、公共 ACP、`agy-acp`、图片/Wire 用量、`worktrees`/`ReviewBasis` 三态、统一 `source-context` 与投递记账 | 修改驱动能力/ACP 协议、`agy-acp`、`worktrees`、`source-context` 或 Sidecar 派发装配前必读 |
| [case-protocol.md](docs/specs/case-protocol.md) | V6 Worker-First 与协作房间状态机、`TurnContext`、`ReviewBasis` 三态、Review 5 级仲裁、轮转收敛、`ovsr-action`/`ask_peer`/`peer-mcp`、`resolveStepPlan`、单轨 10 工具/11 视图与看板投影 | 修改 Worker/房间协作状态机、盲审隔离、`ovsr-action`、轮内 `peer-mcp`、`overseer_dispatch`/`overseer_case`/`overseer_query` 或看板 UI 前必读 |

> **防腐铁律**：契约变更须原位更新对应 Spec 正文并淘汰被取代旧句，文末 `## 变更决策与待偿债务` 仅保留取舍理由/防回退坑与未偿债务，不堆砌施工流水账。

## 轻量文档准入（Tier 0 / 1 / 2）

- **需求入口**：尚未立项的新需求、痛点与延后想法统一记入 [docs/inbox.md](docs/inbox.md)（仅分 `待办` / `暂缓`，不维护现状副本，立项转入 Plan 或完工即删）。
- **分支节奏（面向 `next` 主线）**：仅 Tier 2 多波 / 跨层 / 跨会话任务在 `next` 之上建立 `plan/<topic>` 分支（与 `docs/plan-<topic>.md` 同名）；Tier 0 / Tier 1 小修直接提交 `next`。
- **Tier 0 · 日常小修**（单模块 bugfix / 补测试）：**零文档仪式**，不改 Spec、不建 `plan/notes`。
- **Tier 1 · 单波契约改动**：同提交更新 1 份对应域 Spec，并全查所有同类消费点。
- **Tier 2 · 多波跨层 / 跨会话 / 需分阶段审批**：
  - 立项先建 `docs/plan-<topic>.md`（约定 `topic` 不以 `-notes` 结尾），正文含**唯一**整行状态声明 `> 状态：评审中` 或 `> 状态：施工中`、目标与非目标、分波清单（checkbox）、验收标准（自动验证与人工确认单列）。
  - 批准开工切换为 `> 状态：施工中` 后，再建配对 `docs/plan-<topic>-notes.md`（顶部 `## 待跟进` 作为施工期非阻塞审查意见唯一清算口，下接原有 4 段：`## 偏离与调整`、`## 债务记录`、`## 意外发现`、`## 阻塞根因`）。
  - 活动 `plan` 与 `notes` 的状态及配对由 [spec-guard.test.ts](tests/architecture/spec-guard.test.ts) 校验；不设 `docs/rules/`、`docs/templates/`、`docs/adr/`、`docs/archive/`。
- **收口与追溯**：自动验证与约定人工确认均通过后，将长期架构决策与未偿残债（附 `文件#符号` 锚点与偿还条件）回写所属域 Spec 文末 `## 变更决策与待偿债务`；确认施工正文已入 Git 历史后，通过**独立收尾提交** `git rm` 删除 `plan` 与 `notes`（commit body 简记 3–5 行交付结论 / 关键偏离 / 迁出项；历史正文经 `git log --diff-filter=D -- "docs/plan-*.md"` 与 `git show <删除提交>^:<路径>` 查回；若采用 squash 合并须留意保留过程记录）。

```markdown
<!-- Tier 2 plan/notes 最小骨架（按需选用） -->
# plan-<topic>
> 状态：评审中

## 目标与非目标
## 分波清单（checkbox）
## 验收标准（自动验证 / 人工确认单列）

# plan-<topic>-notes（开工切为「施工中」后创建，完工回写 Spec 后 git rm）
## 待跟进
## 偏离与调整
## 债务记录（文件#符号 + 偿还条件）
## 意外发现
## 阻塞根因
```

## 变更前预检（以预防为主，零额外表单）

> 适用于全部 Tier 改动与返工，按实际影响触发（`spec-guard` 不校验预检文案）。改前可用 `pnpm run check:capacity -- <文件...>`（或无参查当前变更）查看非阻塞单文件行数余量。

- **结构归属**：触达大文件或新增独立职责时，确认现有容量、职责归属与可迁出单元；参考线 ~800 行仅作非阻塞提示，按职责内聚决定是否拆分，严禁以压缩排版、删注释或机械续篇凑行数。
- **契约归属**：新增或变更共享规则时，确定唯一权威实现及实际消费点，优先复用或派生，删除被替代的重复实现。
- **测试归属**：新增回归按能力与行为场景落位，优先复用现有夹具；返工扩大范围时仅重新检查新增影响。
- **零额外表单**：Tier 0 不新增文档；Tier 1 沿用对应 Spec；Tier 2 仅将实际需决策项写入既有分波清单。

## 原型预审触发线

> 与文档 Tier 解耦，按改动性质按需触发。

- **UI 改动（布局 / 信息架构 / 新交互决策）**：强制先看样确认。常态 UI 迭代运行 `pnpm run ui:preview`（`scripts/ui-preview.ts`）生成 `dev-temp/board-preview.html`，基于正式 `mountReactBoard` 离线 Mock 看样验证；颠覆性新布局或 A-B 方向探索允许在 `dev-temp/ui-prototypes/<topic>.html` 写一次性单文件 HTML 样板，拍板转正式代码后即废弃，不建常驻 `docs/ui-prototypes/`。
- **非 UI 协议 / 状态机改动**：先写「输入 / 预期转移 / 禁止行为」契约表（内联进 Plan 或 `dev-temp/contracts/`）并配合 `node:test` 单测预审。

## 发版流程

1. **梳理用户可感知变更**：发版前须派发只读 Worker，基于上一版本以来的提交梳理并撰写 `CHANGELOG.md`；内容**仅包含用户可感知变更**，排除内部重构、测试与代码细节。
2. **同步版本号源**：统一更新根 `package.json`、7 个子包 `package.json`、`packages/protocol/src/version.ts` 与 `plugin/plugin.json`（含 `description` 版本前缀），并按需同步文档与测试中的版本引用，确保 `pnpm run version:check` 通过。
3. **执行发版门禁**：依次跑通 `pnpm run verify`、`pnpm run test:all` 与 `pnpm run release`（生成并校验发行 ZIP 与 `.sha256`）。
4. **合并与打 Tag 推送**：按需合并至主干并打 `v<version>` Tag 推送（推送 `v*.*.*` Tag 将触发 `.github/workflows/release.yml` 自动发布 GitHub Release）；本机正式通道刷新（`node scripts/install-release.ts --apply`）继续与升版、CHANGELOG、Tag 和 GitHub Release **严格解耦**，仅在用户明确指令时单独执行。

## 目录结构

```text
agy-overseer/
├── AGENTS.md                 # 本文件（核心红线 + 活体 Spec 索引 + 轻量准入）
├── README.md / README.zh-CN.md / INSTALL.md / CHANGELOG.md / CONTRIBUTING.md / SECURITY.md
├── LICENSE / NOTICE          # MIT 许可证与第三方内联依赖声明
├── package.json              # 根 pnpm workspace 配置与校验脚本
├── pnpm-workspace.yaml       # packages/* 工作区声明
├── tsconfig.base.json / tsconfig.node.json / tsconfig.json
├── .github/                  # CI、Release 工作流与 Issue/PR 模板
├── docs/                     # inbox.md（需求收件箱）与 specs/（4 份活体域 Spec，与本表双向守卫）
├── plugin/                   # 插件静态源资产（plugin.json / mcp_config.json / rules / skills）
├── packages/                 # 7 包单向 DAG workspace
│   ├── protocol/             # @ovsr/protocol（零 node:* / 零 DOM；含 ./ui 与 ./tools）
│   ├── platform/             # @ovsr/platform（路径/进程树/IPC/CLI 探测/doctor）
│   ├── store/                # @ovsr/store（动态 node:sqlite、4 表 STRICT 账本与迁移）
│   ├── drivers/              # @ovsr/drivers（agy-acp / codex-gpt / hermes-acp / worktrees / source-context）
│   ├── sidecar/              # @ovsr/sidecar（CaseEngine / SidecarService / peer-inline / entry & bin）
│   ├── mcp/                  # @ovsr/mcp（stdio MCP Server / wait / submit_wait / peer-server / entry & bin）
│   └── ui/                   # @ovsr/ui（React 19 最小渲染层 + 纯 .ts 逻辑内核，独立 browser tsconfig）
├── scripts/                  # build.ts / check-capacity.ts / ui-preview.ts / release.ts / version.ts / zip.ts / refresh-next.ts / install-release.ts / local-install-*.ts / live.ts / replica-audit.ts / takeover-rehearsal.ts
└── tests/                    # architecture / unit / integration / system / live / support
```

## 常用验证命令

```bash
pnpm run typecheck      # 三分层 tsc --noEmit 全仓类型检查
pnpm run version:check  # 根/协议/7 子包/plugin.json 版本同步与规范键校验
pnpm run check:capacity # 变更前非阻塞单文件行数余量提示（可传文件路径或默认查当前改动）
pnpm run test:spec      # 活体 Spec 索引、活动 Plan/Notes 与路径/链接守卫
pnpm run test:portable  # 跨平台纯逻辑单测（protocol + ui）
pnpm test               # 架构守卫 + 全部单元测试（离线）
pnpm run test:all       # 全量离线测试（architecture + unit + integration + system）
pnpm run build          # 静态打包双运行入口、board.html 与 13 文件单层包（默认 next）
pnpm run ui:preview     # 基于正式 mountReactBoard 生成离线看板原型预览页（dev-temp/board-preview.html）
pnpm run release        # 组装并严格校验 release 发行 ZIP 与 .sha256（dist/release/）
pnpm run verify         # 串联 typecheck → version:check → test → build（仅含架构/单测，不含 integration/system；完整校验跑 pnpm run test:all）
node scripts/release.ts # 组装并校验正式通道 ZIP（本地刷新不绑定发版）
node scripts/refresh-next.ts [--apply]    # 物理隔离 next 通道本机刷新（默认干跑；运行入口变更建议维护窗口停用/重开）
node scripts/install-release.ts [--apply] # 物理隔离正式通道本机刷新（仅消费已验包 ZIP，默认干跑；不绑定升版/发版，运行入口变更建议维护窗口停用/重开）
pnpm run live           # 隔离实机联调（仅 --profile=next，独立于离线 CI）
```
