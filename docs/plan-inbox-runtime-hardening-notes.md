# plan-inbox-runtime-hardening-notes — 施工过程记录与待跟进清算

## 待跟进

<!-- 施工期非阻塞审查意见唯一清算口；Wave 5 完工前须全部清零 -->
- （暂无未清算项）

## 偏离与调整

- **2026-12-26（Wave 0 定稿）**：合入 `gpt-expert` 单盲评审全部 5 项 P1 + 5 项 P2 意见，并并入 v4→v5 全仓对照审计强耦合项 P0-1（AGY `call_mcp_tool` 嵌套载荷 + `toolCallMetaById` 缓存）、P0-2（送达确认后无 RPC 响应崩退落 `unknown/missing_terminal_frame` 区分空响应 `{}`）、P0-3（`listAllDesktopProjects` 补 `data`/`roots[]`/`root` + worktree `sourceCheckoutRoot` 映射）与 P1-20 子点（`diffBytes: 0` 防毒化 `deriveRunDiffTabMode`）。

## 债务记录

- `packages/drivers/src/worktree-git-exec.ts#isGitStopConfirmed`：经单盲评审确认维持现状（仅用于 Git 辅助短命令超时失败诊断，不参与主 Run 锁释放），本轮不扩大变更面。

## 意外发现

- **2026-12-26（Wave 2 前置隔离实机探针结论）**：在独立空临时目录 + 临时 `--gemini-dir` 下实测双端 ACP `session/request_permission` 与 `selected(reject_once)` 行为（零文件写入、未触碰现役环境）：
  - `hermes-agent 1.1.1`（`edit_approval_policy="ask"`）：`toolCall` 含 `kind: "edit"`、`title: "Approve edit: ..."`、`rawInput: { tool: "write_file", arguments: ... }`，`options` 精确提供 `allow_once` 与 `reject_once`（`optionId: "deny"`，无 `reject_always`）；回复 `{ outcome: { outcome: "selected", optionId: "deny" } }` 后 `fileCreated: false`、工具标 `failed` 并反馈 `"Edit approval denied by ACP client; file was not modified"`，模型继续完成至 `stopReason: "end_turn"`。
  - `Antigravity ACP Server 1.6.1`（`mode="default"`）：`toolCall` 同时含机器名 `name: "write_file"`、`kind: "edit"`、展示性 `title: "File probe.txt"`、`args` 与 `rawInput`，`options` 精确提供 `allow_once` 与 `reject_once`（`optionId: "deny"`）；回复 `selected("deny")` 后 `fileCreated: false`、工具标 `failed` 并正常 `stopReason: "end_turn"`。
  - **结论**：Wave 2 契约表中「首版仅采用 `kind === 'reject_once'` 在途局部拒绝 + 熔断上限」及「机器名 `name` 优先于展示性 `title` + 拒绝 `toolCall.kind ∈ {edit, delete, move, execute}`」均获实机 100% 证实。

## 阻塞根因

- （暂无）
