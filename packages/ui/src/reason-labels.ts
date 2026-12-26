// packages/ui/src/reason-labels.ts — 包内私有单源中文原因字典与 Case/Run 摘要格式化（零 DOM、零 React、不进 index.ts）

import {
  isTerminalRunStatus,
  type BoardCompactCaseProjection,
  type BoardRunProjection,
} from '@ovsr/protocol/ui';
import { BLIND_MASK_NOTICE } from './blind-visibility.ts';
import { resolveCaseExitDisplay } from './formatters.ts';

/** 冻结评审依据 unavailable 原因唯一权威映射表（供 review-basis.ts 复用）。 */
export const UNAVAILABLE_REASON_LABELS: Readonly<Record<string, string>> = Object.freeze({
  missing_baseline_commit: '缺少基准提交（baseline commit），无法生成冻结 Diff 快照',
  worktree_freeze_unavailable: '工作树冻结服务不可用，未能生成冻结 Diff 快照',
  freeze_delivery_failed: '工作树交付冻结失败，未能产出完整 Diff 快照',
  comparison_diff_truncated: '补丁超出大小上限被截断，无法可靠验证与上版交付是否一致',
  comparison_manifest_unreadable: '无法读取交付清单（files.json），无法与上版交付对比',
  comparison_diff_unreadable: '无法读取冻结补丁（diff.patch），无法与上版交付对比',
  comparison_added_file_missing: '新增文件归档缺失，无法与上版交付逐项核验',
  comparison_added_file_truncated: '新增文件归档被截断，无法与上版交付逐字节对比',
  comparison_added_file_unreadable: '新增文件归档不可读，无法与上版交付对比',
  comparison_unavailable: '与上一有效交付对比不可用',
});

/** 未生效交付尝试原因唯一权威映射表（供 review-basis.ts 复用，保留原码便于核对）。 */
export const DELIVERY_REASON_LABELS: Readonly<Record<string, string>> = Object.freeze({
  rework_no_change: '返工未检出实质变化（rework_no_change）',
  rework_outcome_missing: '返工缺少显式变更声明（rework_outcome_missing）',
  rework_disputed: '返工存在争议（rework_disputed）',
  review_unverified: '评审依据不可用或待核实（review_unverified）',
  ask_human: '触发人工介入（ask_human）',
  invalid_action: '结束动作非法（invalid_action）',
  action_parse_incomplete: '报告解析不完整（action_parse_incomplete）',
});

/** Case 顶层状态中文映射表。 */
export const CASE_STATE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  running: '运行中',
  waiting: '等待处理',
  closed: '已结案',
});

/** 高频 Case 出口原因（exit.reason / case.reason）中文映射表。 */
export const CASE_EXIT_REASON_LABELS: Readonly<Record<string, string>> = Object.freeze({
  single_completed: '单次任务已完成',
  consult_gathered: '会诊意见已汇齐',
  review_approved: '评审已通过',
  review_changes_requested: '评审要求返工',
  review_unverified: '评审依据不可用或待核实',
  review_incomplete: '评审回复不完整',
  review_completed: '评审已完成，待裁决',
  published: '盲审答卷已公开，待裁决',
  salon_completed: '多席沙龙已完成',
  salon_converged: '多席沙龙已达成共识',
  rework_no_change: '返工未检出实质变化',
  rework_outcome_missing: '返工缺少显式变更声明',
  rework_disputed: '返工存在争议',
  ask_human: '等待人工回复',
  awaiting_human: '等待人工决策',
  blind_review_pending: '盲审未公开，等待齐卷或人工决策',
  invalid_action: '结束动作格式无效',
  action_parse_incomplete: '结束动作解析不完整',
  max_reworks_reached: '已达返工次数上限',
  budget_exhausted: '运行预算已耗尽',
  max_rounds_reached: '已达沙龙轮次上限',
  run_blocked: '子运行被阻断',
  run_failed: '子运行执行失败',
  run_unknown: '子运行未确认停稳',
  run_cancelled: '子运行已取消',
  paused: '协作已暂停',
  manual_pause: '已手动暂停',
  manual_close: '已手动结案',
  closed: '已结案',
  user_stop: '用户主动停止',
  user_cancelled: '用户已取消',
  cancelled_before_send: '派发前已取消',
  stopped_during_settlement: '结算期间收到停止',
  handle_lost: '运行句柄丢失（进程可能异常退出）',
  sidecar_crashed_mid_transition: '协调服务状态切换中断',
  unverified_stop_hold: '停稳未证实，保留写锁占位',
  descendants_unverified: '子进程树退出未完全证实',
  workspace_busy: '工作区被其他运行占用',
  session_busy: '持久会话正忙',
  memory_busy: '会话记忆锁被占用',
  reservation_failed: '资源预占失败',
  partial_failure: '部分子运行异常',
  peer_ask_incomplete: '轮内同侪问询未完整收齐',
  needs_ruling: '等待人工裁决',
  converged: '阶段已收敛',
  fault: '执行异常阻断',
  interrupted: '协作已中断',
});

/** 高频 Run 原因（run.reason / triggerRunReason / originalReason）中文映射表。 */
export const RUN_REASON_LABELS: Readonly<Record<string, string>> = Object.freeze({
  end_turn: '正常结束回合',
  completed: '执行完成',
  interaction_unavailable: '需人工交互或权限未放行',
  permission_denied: '权限请求被拒绝',
  permission_denial_limit_exceeded: '权限拒绝次数超限',
  artifact_write_failed: '本地产物写入失败',
  missing_terminal_frame: '未收到协议终帧',
  gateway_quiescence_unverified: '网关停稳未证实',
  descendants_unverified: '子进程树退出未完全证实',
  stop_window_expired: '停稳等待窗口超时',
  stop_proof_incomplete: '停稳退出证据不完整',
  kill_timeout: '强制终止超时',
  forced_stop: '强制终止运行',
  manual_stop: '手动停止',
  user_stop: '用户主动停止',
  cancelled: '运行已取消',
  cancelled_before_send: '派发前已取消',
  unexpected_cancelled: '收到非预期取消信号',
  deadline_exceeded: '超过运行时间上限',
  turn_timeout: '回合静默超时',
  turn_failed: '远端回合执行失败',
  turn_status_unknown: '远端回合状态未知',
  prompt_failed: '提示词请求执行失败',
  prompt_delivery_unconfirmed: '提示词投递未确认',
  stdin_error: '标准输入管道写入异常',
  stdout_eof: '驱动输出流意外关闭',
  connection_lost: '与驱动连接中断',
  handle_lost: '运行句柄丢失',
  busy: '目标会话正忙',
  external_thread_activity: '检测到外部线程并发活动',
  interrupted_in_desktop: '在桌面端被手动中断',
  thread_mismatch: '线程标识不匹配',
  thread_start_missing_id: '创建线程未返回有效标识',
  ephemeral_unsupported: '驱动不支持临时会话模式',
  resume_failed: '恢复既有会话失败',
  start_record_failed: '启动状态持久化失败',
  pre_send_check_failed: '派发前会话状态校验失败',
  turn_start_failed: '启动远端回合失败',
  missing_turn_id: '启动回合未返回 turnId',
  empty_output: '驱动返回空正文',
  driver_exit_nonzero: '驱动进程非零退出',
  driver_error: '驱动执行异常',
  driver_unavailable: '目标驱动不可用',
  driver_not_found: '未注册目标驱动',
  executable_not_found: '未找到驱动可执行文件',
  agy_probe_failed: 'AGY CLI 探测失败',
  codex_probe_failed: 'Codex CLI 探测失败',
  hermes_probe_failed: 'Hermes CLI 探测失败',
  hermes_home_prepare_failed: 'Hermes 运行目录准备失败',
  model_not_found: '未匹配到指定模型',
  model_ambiguous: '模型名称匹配存在歧义',
  source_run_not_found: '未找到来源运行记录',
  source_resolver_unavailable: '来源上下文解析不可用',
});

/** 仅对这 3 类子运行异常出口拼接服务端已验证的 triggerRunReason。 */
const TRIGGER_SUBREASON_EXIT_SET: ReadonlySet<string> = new Set([
  'run_blocked',
  'run_failed',
  'run_unknown',
]);

/** Store 终态泛化 activityText 集合（异常态展示时避免拿泛化短语充当具体预览）。 */
const GENERIC_TERMINAL_ACTIVITY_SET: ReadonlySet<string> = new Set([
  '执行完成',
  'GPT 回复已完成',
  '执行失败',
  '已取消',
  '已阻塞',
  '状态待核实',
]);

export interface FormattedCaseExitSummary {
  readonly text: string;
  readonly primaryLabel: string;
  readonly triggerReasonLabel: string | null;
  readonly rawTitle: string;
}

/** 映射 Case 状态为中文，未知令牌回退原串。 */
export function formatCaseStateLabel(state: string): string {
  const trimmed = state.trim();
  return CASE_STATE_LABELS[trimmed] ?? state;
}

/** 映射 Case 出口/状态原因为中文，未知令牌回退原串。 */
export function formatCaseExitReasonLabel(reason: string): string {
  const trimmed = reason.trim();
  return CASE_EXIT_REASON_LABELS[trimmed] ?? RUN_REASON_LABELS[trimmed] ?? reason;
}

/** 映射 Run 原因为中文，未知令牌回退原串。 */
export function formatRunReasonLabel(reason: string): string {
  const trimmed = reason.trim();
  return RUN_REASON_LABELS[trimmed] ?? CASE_EXIT_REASON_LABELS[trimmed] ?? reason;
}

/**
 * 格式化 Case 出点中文摘要：
 * - 将 exit.reason 映射为中文主因；
 * - 仅当 exit.reason 属于 run_blocked/run_failed/run_unknown 且服务端已回填 triggerRunReason 时，
 *   拼接「主因 · 具体子因」，严格信任服务端盲审与同态过滤，绝不从旧 runs 列表反查补全；
 * - 返回原始令牌 rawTitle 供 DOM title 属性挂载。
 */
export function formatCaseExitSummary(
  caseItem: Pick<BoardCompactCaseProjection, 'state' | 'reason' | 'exit'>,
): FormattedCaseExitSummary | null {
  const exitDisplay = resolveCaseExitDisplay(caseItem);
  if (!exitDisplay) return null;

  const rawReason = exitDisplay.reason;
  const primaryLabel = formatCaseExitReasonLabel(rawReason);
  const rawTriggerReason =
    !exitDisplay.isFallback &&
    TRIGGER_SUBREASON_EXIT_SET.has(rawReason) &&
    typeof caseItem.exit?.triggerRunReason === 'string' &&
    caseItem.exit.triggerRunReason.trim().length > 0
      ? caseItem.exit.triggerRunReason.trim()
      : null;

  if (rawTriggerReason) {
    const triggerReasonLabel = formatRunReasonLabel(rawTriggerReason);
    return {
      text: `${primaryLabel} · ${triggerReasonLabel}`,
      primaryLabel,
      triggerReasonLabel,
      rawTitle: `${rawReason} (${rawTriggerReason})`,
    };
  }

  return {
    text: primaryLabel,
    primaryLabel,
    triggerReasonLabel: null,
    rawTitle: rawReason,
  };
}

/**
 * 格式化主列表/附庸行 Run 卡片摘要：
 * - blindHidden === true 时恒返回 BLIND_MASK_NOTICE（零 reason/preview/activity 泄漏）；
 * - 活跃 Run 优先 activityText ?? preview；
 * - 终态 completed 优先非空 preview（解除 Store 泛化「执行完成」短路），为空再回退 activityText；
 * - 终态异常（blocked/failed/cancelled/unknown）优先「中文 run.reason + 非泛化 preview」，缺失时回退 activityText。
 */
export function formatRunCardSummary(
  run: Pick<BoardRunProjection, 'status' | 'reason' | 'activityText' | 'preview' | 'purpose' | 'access'>,
  blindHidden: boolean,
): string {
  if (blindHidden) return BLIND_MASK_NOTICE;

  const activity =
    typeof run.activityText === 'string' && run.activityText.trim().length > 0
      ? run.activityText.trim()
      : null;
  const preview =
    typeof run.preview === 'string' && run.preview.trim().length > 0
      ? run.preview.trim()
      : null;
  const fallback = `${run.purpose}/${run.access}`;

  if (!isTerminalRunStatus(run.status)) {
    return activity ?? preview ?? fallback;
  }

  if (run.status === 'completed') {
    return preview ?? activity ?? fallback;
  }

  const rawReason =
    typeof run.reason === 'string' && run.reason.trim().length > 0 ? run.reason.trim() : null;
  const reasonLabel = rawReason ? formatRunReasonLabel(rawReason) : null;
  const nonGenericPreview =
    preview && !GENERIC_TERMINAL_ACTIVITY_SET.has(preview) ? preview : null;

  if (reasonLabel && nonGenericPreview) {
    return nonGenericPreview === reasonLabel
      ? reasonLabel
      : `${reasonLabel} · ${nonGenericPreview}`;
  }
  if (reasonLabel) return reasonLabel;
  if (nonGenericPreview) return nonGenericPreview;
  return activity ?? preview ?? fallback;
}
