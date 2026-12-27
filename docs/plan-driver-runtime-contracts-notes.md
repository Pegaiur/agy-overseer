# plan-driver-runtime-contracts-notes

## 待跟进

<!-- 施工期非阻塞审查意见唯一清算口，收口前须全部清零 -->

## 偏离与调整

- [方案单盲评审吸收] 根据 `plan-reviewer-gpt`（`run-d278b706`）单盲审 M1–M6 与 Should-Fix #1–#7 修订 Plan：
  - 将 `writes-advance.ts`（797 行）辅助迁出与跨成员本段故障推进阻断提前至 Wave 1；
  - 锁定 `next: 'retry'` + `resume:retry` 建议动作作为 `write_delivery_unverified` 的唯一显式受控原阶段重试契约（独立于既有裸 `retry` 兼容别名），并在 Wave 4 同波贯通 Schema/校验/Store/Wait/UI；
  - 明确 `configDiagnostics` 仅在 `binding_json` 单源存储、`allowedValues` `32×64` 仅用于展示/存储截断而策略匹配基于内存完整列表；
  - 明确 Codex 只读降级仅限确证参数不支持且未受理，发送结果不明严守 `unknown` 留锁；
  - 补齐 5 处既有单测/集成测试同波更新清单，且新增回归落位独立测试文件避开 794/786 行临界测试文件。

## 债务记录

<!-- 文件#符号 + 偿还条件 -->

## 意外发现

## 阻塞根因
