# plan-inbox-runtime-hardening-notes — 施工过程记录与待跟进清算

## 待跟进

<!-- 施工期非阻塞审查意见唯一清算口；Wave 5 完工前须全部清零 -->
- （暂无未清算项）

## 偏离与调整

- **2026-12-26（Wave 0 定稿）**：合入 `gpt-expert` 单盲评审全部 5 项 P1 + 5 项 P2 意见，并并入 v4→v5 全仓对照审计强耦合项 P0-1（AGY `call_mcp_tool` 嵌套载荷 + `toolCallMetaById` 缓存）、P0-2（送达确认后无 RPC 响应崩退落 `unknown/missing_terminal_frame` 区分空响应 `{}`）、P0-3（`listAllDesktopProjects` 补 `data`/`roots[]`/`root` + worktree `sourceCheckoutRoot` 映射）与 P1-20 子点（`diffBytes: 0` 防毒化 `deriveRunDiffTabMode`）。
- **2026-12-26（Wave 4 抽离与看样）**：将 `mergeListRunIntoCachedDetail` / `buildActiveCaseRunsFingerprint` 独立抽至 `packages/ui/src/run-merge.ts` 保持 `state-merge.ts <= 800` 行，并维持 `@ovsr/ui` 精确 29 项公共导出；经 `pnpm run ui:preview` 与内置浏览器看样核验实时活动推进、工具轨迹与 `unknown` 原始诊断展示（盲审二次遮罩与宽窄栏正常）。
- **2026-12-26（两轮异构单盲代码复审清零）**：
  - Wave 1 + Wave 4 单盲审查（`case-5bb18885`，`gpt-expert` / `gpt-6.3-astra/xhigh`）：0 P0 / 2 P1 / 5 P2，于提交 `e896472` 全部清零并补齐回归；
  - Wave 2 + Wave 3 增量单盲审查（`case-020ecafd`，`gpt-expert` / `gpt-6.3-astra/xhigh`）：1 P0 / 3 P1 / 4 P2，于提交 `235cee2` 全部清零并补齐回归（同时将 `validateCodexThreadReadState` / `raceCodexProbeWithWake` / `parseCodexTurnCompletedNotification` / `waitForCodexWakeOrTimeout` 收拢至 `packages/drivers/src/codex-gpt-connection.ts`，确保全仓源码与测试单文件严格 `<= 800` 行）。
  - 全部 4 个临时 worktree（`wt-b4f1e54c9880`、`wt-e41b7a01968d`、`wt-2a9fc50c3f82`、`wt-6fc1e2b5b192`）均于合入后即时清理完毕。

## 债务记录

- `packages/drivers/src/worktree-git-exec.ts#isGitStopConfirmed`：经单盲评审确认维持现状（仅用于 Git 辅助短命令超时失败诊断，不参与主 Run 锁释放），本轮不扩大变更面。

## 意外发现

- **2026-12-26（Wave 2 前置隔离实机探针结论）**：在独立空临时目录 + 临时 `--gemini-dir` 下实测双端 ACP `session/request_permission` 与 `selected(reject_once)` 行为（零文件写入、未触碰现役环境）：
  - `hermes-agent 1.1.1`（`edit_approval_policy="ask"`）：`toolCall` 含 `kind: "edit"`、`title: "Approve edit: ..."`、`rawInput: { tool: "write_file", arguments: ... }`，`options` 精确提供 `allow_once` 与 `reject_once`（`optionId: "deny"`，无 `reject_always`）；回复 `{ outcome: { outcome: "selected", optionId: "deny" } }` 后 `fileCreated: false`、工具标 `failed` 并反馈 `"Edit approval denied by ACP client; file was not modified"`，模型继续完成至 `stopReason: "end_turn"`。
  - `Antigravity ACP Server 1.6.1`（`mode="default"`）：`toolCall` 同时含机器名 `name: "write_file"`、`kind: "edit"`、展示性 `title: "File probe.txt"`、`args` 与 `rawInput`，`options` 精确提供 `allow_once` 与 `reject_once`（`optionId: "deny"`）；回复 `selected("deny")` 后 `fileCreated: false`、工具标 `failed` 并正常 `stopReason: "end_turn"`。
  - **结论**：Wave 2 契约表中「首版仅采用 `kind === 'reject_once'` 在途局部拒绝 + 熔断上限」及「机器名 `name` 优先于展示性 `title` + 拒绝 `toolCall.kind ∈ {edit, delete, move, execute}`」均获实机 100% 证实。

## 阻塞根因

- （暂无）
