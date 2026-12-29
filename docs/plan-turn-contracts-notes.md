# plan-turn-contracts-notes

## 待跟进

<!-- 施工期非阻塞审查意见唯一清算口 -->

## 偏离与调整

- **W4 · `salon_blind` vs `review`/`consult` 隔离盲审绑定边界**：`salon` 首轮盲写（`salon_blind`）在次轮 `salon_turn` 直接复用同一公开持久线程，按既有 [gate4-workers-ephemeral.test.ts](tests/integration/gate4-workers-ephemeral.test.ts) 契约保留其离线 `reconcile` 能力；仅独立盲审 `review` / `consult` 的隔离持久 seed 及整条 `self_only` 续聊链实施 `isolatedBlindSeed` 外部脱敏（含 `binding`/`input`/`result.evidence` 的 `codex://threads/` URI）并拦截外部 `reconcile`。
- **W4 · `control` 帖不开放跨案 `sources: [{ postId }]` 引用**：协调者指令已由 W3 一等化并受 `turn`/`public`/`brief` 作用域约束，`source-freeze.ts` 保持拒绝 `control` 帖作为跨案来源，防止私有 `turn` 指令跨案外泄；`question`/`note` 帖统一按自身正文读取，不误拉发问者 `report.md`。

## 债务记录

<!-- 文件#符号 + 偿还条件 -->

## 意外发现

<!-- 施工中暴露的既有隐患或边界事实 -->

## 阻塞根因

<!-- 若出现阻塞，记录根因与处置方案 -->
