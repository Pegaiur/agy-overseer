# plan-inbox-runtime-hardening-notes — 施工过程记录与待跟进清算

## 待跟进

<!-- 施工期非阻塞审查意见唯一清算口；Wave 5 完工前须全部清零 -->
- （暂无未清算项）

## 偏离与调整

- **2026-12-26（Wave 0 定稿）**：合入 `gpt-expert` 单盲评审全部 5 项 P1 + 5 项 P2 意见，并并入 v4→v5 全仓对照审计强耦合项 P0-1（AGY `call_mcp_tool` 嵌套载荷 + `toolCallMetaById` 缓存）、P0-2（送达确认后无 RPC 响应崩退落 `unknown/missing_terminal_frame` 区分空响应 `{}`）、P0-3（`listAllDesktopProjects` 补 `data`/`roots[]`/`root` + worktree `sourceCheckoutRoot` 映射）与 P1-20 子点（`diffBytes: 0` 防毒化 `deriveRunDiffTabMode`）。

## 债务记录

- `packages/drivers/src/worktree-git-exec.ts#isGitStopConfirmed`：经单盲评审确认维持现状（仅用于 Git 辅助短命令超时失败诊断，不参与主 Run 锁释放），本轮不扩大变更面。

## 意外发现

- （Wave 2 前置隔离实机探针实测报文与行为结论将记入此处）

## 阻塞根因

- （暂无）
