# plan-driver-prompt-and-mode-hardening 施工笔记

## 待跟进

- （来自计划单盲审 #694，已纳入对应波次清单追踪）Wave 1 权限诊断需兼顾整轮仅有晚到权限事件（`totalDenied === 0`）的脱敏可追溯性。
- （来自计划单盲审 #694，已纳入对应波次清单追踪）Wave 2 严格区分 `reserve` 预留期策略检查与 `launch` 启动期完整指纹比较，不向事务内扩张文件系统 `cwd` 访问，且新增结构化模式决策字段暂不扩入 `queries-row-mappers.ts` / `wait-projection.ts` 对外投影白名单。

## 偏离与调整

- （尚无）

## 债务记录

- （尚无）

## 意外发现

- 本机 Hermes Agent v1.1.2 实机测试发现：`edit_approval_policy="ask"` 仅拦文件编辑，不拦一般 `terminal` 命令；`acp_adapter/gateway_reply.py` 确认重发无传输层替换标记；空白临时 `HERMES_HOME` 在插件扫描后 `session/new` 25s 超时；原始探针对权限回复 `cancelled` 后对端 45s 未返 `session/prompt` 终帧。

## 阻塞根因

- 计划评审阶段单盲（`#694`、`#702`）拦截了 7 处契约缝隙（`ask_peer`/历史指令防来源混淆、窄放行优先级、受控跳过与运行期漂移解耦、历史缺新字段双向兼容、旧快照 `mode: null` 兼容与 `case-plan.ts`/`hermes-acp.ts` 闭环、`write_host_mode_plan` 诚实边界、正常写轮复用与 `prior_blocked` 终态优先级），均已在动工前闭环并通过 R3 确认（`#707`）。
