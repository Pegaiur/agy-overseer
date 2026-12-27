# plan-collaboration-portability-notes

## 待跟进

- [ ] [单盲计划评审 P2-1] `tests/support/fake-acp-worker.ts`（L351–365、397–430）：让 `session/resume` 共用 `session/new` 的 MCP 服务提取逻辑，并按 `result.outcome` 严格核验选项及拒绝后零子 Run（Wave 1.1 清算）
- [ ] [单盲计划评审 P2-2] `packages/mcp/src/validation-primitives.ts#assertOptionalStringArray`（L308–311）：在提前 `trim` 之前对原值校验控制字符，区分纯空白与合法含空格路径；保留 ACP 握手失败与非法图片 `preStartBlocked`（Wave 2.1 清算）
- [ ] [单盲计划评审 P2-3] `packages/sidecar/src/peer-inline.ts`（L213）：核对实探有效能力防止目录与实际轮内直连漂移；非 Git 子目录显式回溯复用 `tests/integration/w2a-rework-regressions.test.ts`（L339–374）驱动直连思路新建测试（Wave 2.2 清算）
- [ ] [单盲计划评审 P2-4] 高危测试文件容量守卫：`tests/unit/drivers/wave2-3-acp-hardening.test.ts`（792）、`tests/integration/inbox-cleanup-wave3.test.ts`（794）、`tests/unit/sidecar/wave1-runtime-hardening.test.ts`（784）与 `tests/integration/wave1-runtime-hardening.test.ts`（782）仅做就地语义调整，新场景统一新建测试文件（全波执行）
- [ ] [单盲计划评审 P2-5] `plugin/rules/AGENTS.md` 压缩保留 `scripts/build.ts#buildBundledRulesAgents` 与 `tests/system/gate6-release-and-takeover.test.ts`（L216–228）双通道标识约束；`plugin-surface-guard` 检查真实 `tools/list` 各分支字段；收尾清理 `docs/inbox.md` 中已完成的远程 `file://host/` 子项（Wave 3 清算）

## 偏离与调整

- （施工期按实际波次记录）

## 债务记录

- （如新增残债，附 `文件#符号` 锚点与偿还条件）

## 意外发现

- （Wave 1.1 隔离实机 `agy acp` 脱敏线缆载荷将记录于此）

## 阻塞根因

- （若遇阻塞记录根因与处置）
