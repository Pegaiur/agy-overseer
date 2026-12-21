// 看板共享纯浏览器常量、DOM/宿主工具、格式化器与 Run/Case 公共 UI 原语。
import { z } from 'zod/v4';
import {
  ACTIVE_RUN_STATUSES,
  CASE_STATES,
  CASE_TEMPLATES,
  EXIT_CLASSES,
  isExitClass,
  isSuggestedAction,
} from '../shared/primitives.mjs';
import {
  WORKTREE_PROTECTION_REASONS,
  WORKTREE_RETENTION_ITEM_GROUPS,
  WORKTREE_STATES,
} from '../shared/worktree-retention.mjs';
import { formatEffortDisplayLabel, formatModelDisplayName } from '../shared/workers.mjs';
import { compareCaseVersion } from './state-store.mjs';

export { compareCaseVersion };

export const ACTIVE_SET = new Set(ACTIVE_RUN_STATUSES);
export const CASE_STATE_SET = new Set(CASE_STATES);
export const CASE_TEMPLATE_SET = new Set(CASE_TEMPLATES);
export const ACTIVE_CASE_SET = new Set(['running']);
export const NON_TERMINAL_CASE_SET = new Set(['running', 'waiting']);

const WORKTREE_STATE_SET = new Set(WORKTREE_STATES);
const WORKTREE_RETENTION_GROUP_SET = new Set(WORKTREE_RETENTION_ITEM_GROUPS);
const WORKTREE_PROTECTION_REASON_SET = new Set(WORKTREE_PROTECTION_REASONS);

export const WORKTREE_STATE_META = Object.freeze({
  available: { label: '现场可用', summaryLabel: '现场可用', detailText: '现场可用（仅表示路径与登记一致，不代表无改动或可移除）', cls: 'ov-badge--ok' },
  unchecked: { label: '现场待核查', summaryLabel: '现场待核查 · 点选详情复核', detailText: '现场待核查（点选详情复核，暂不提供活动路径）', cls: '' },
  unbound: { label: '工作树未绑定', summaryLabel: '工作树未绑定', detailText: '工作树未绑定', cls: '' },
  missing: { label: '工作树异常缺失', summaryLabel: '工作树异常缺失', detailText: '工作树异常缺失', cls: 'ov-badge--warn' },
  unverified: { label: '现场待核实', summaryLabel: '现场待核实', detailText: '现场待核实', cls: 'ov-badge--warn' },
});

const WORKTREE_RETENTION_GROUP_LABELS = Object.freeze({
  within: '窗口内',
  overflow: '窗口溢出',
  protected: '受保护',
  unknown: '待归类',
});

const WORKTREE_PROTECTION_REASON_LABELS = Object.freeze({
  changed: '含交付改动或现场变更',
  active: '在途/租约/引用占用',
  investigate: '排查样本（非成功终态）',
  occupied: '锁定或占用受阻',
  legacy: '历史遗留（无创建期证据）',
  uncertain: '身份或证据待核',
});

const SPLIT_BREAKPOINT_PX = 920;
export const RECENT_LANE_WINDOW = 5;

export function isSplitViewport(win) {
  return Number.isFinite(win?.innerWidth) && win.innerWidth >= SPLIT_BREAKPOINT_PX;
}

export const WARNING_LABELS = Object.freeze({
  dirty_baseline: '主工作区有未提交改动（基于 HEAD）',
  out_of_scope: '含参考路径外改动',
  missing_after_image: '未附改后截图',
  human_steered: '本轮含人工插话',
  needs_human_input: '需人工补充决策',
  approval_declined: '已拒绝额外请求',
  interaction_unavailable: '无头模式无交互通道（已按协议结束请求）',
  formal_repo_modified: '检测到工作区外仓库改动',
  git_audit_failed: 'Git 仓库审计失败',
  protocol_error: '成员控制块协议异常',
  gpt_turn_not_interruptible: 'GPT 在途轮次无法程序中断',
  thread_name_set_failed: 'Codex 线程标题锁定失败',
  process_exit_unverified: '进程退出未核实',
  config_drift: '实测配置与请求存在偏差（以 observed 为准）',
  model_rerouted: '服务端已切换模型（实际推理强度未确认）',
  worktree_buffer_full: '同仓工作树数量已接近上限',
  active_case_overlap: '同检出存在活跃委托，请留意共享写冲突',
  blind_review_pending: '盲审尚未齐卷公开（内容已屏蔽）',
  hermes_not_installed: '未检测到 Hermes CLI（请先安装并确认可用）',
  hermes_probe_failed: 'Hermes CLI 探测失败（待核实）',
  handle_lost: 'Sidecar 重启导致原句柄丢失，遗留占用待核实',
  budget_exhausted: '委托执行额度已用尽',
  peer_depth_exceeded: '已达单层求助深度上限',
  peer_not_authorized: '目标成员不在当前预授权通信范围内',
  peer_blind_blocked: '独立盲审进行中，禁止临时互通',
  return_hold_insufficient: '返航预留额度不足',
  freeze_artifacts_failed: '冻结交付产物失败（待核实）',
  scope_empty: '范围裁剪为空，未产生范围内改动',
});

export const STATUS_META = Object.freeze({
  starting: { label: '启动中', cls: 'ov-badge--info' },
  running: { label: '运行中', cls: 'ov-badge--info' },
  stopping: { label: '停止中', cls: 'ov-badge--warn' },
  completed: { label: '完成', cls: 'ov-badge--ok' },
  blocked: { label: '阻断', cls: 'ov-badge--warn' },
  failed: { label: '失败', cls: 'ov-badge--danger' },
  cancelled: { label: '已取消', cls: '' },
  unknown: { label: '待核实', cls: 'ov-badge--warn' },
});

export const CASE_STATUS_META = Object.freeze({
  running: { label: '进行中', cls: 'ov-badge--info' },
  waiting: { label: '待决策', cls: 'ov-badge--warn' },
  closed: { label: '已结案', cls: 'ov-badge--ok' },
});

export const CASE_TEMPLATE_META = Object.freeze({
  single: { label: '单发', cls: 'ov-case-tpl--single' },
  consult: { label: '征询', cls: 'ov-case-tpl--consult' },
  review_loop: { label: '返工盲审', cls: 'ov-case-tpl--review' },
  salon: { label: '研讨', cls: 'ov-case-tpl--salon' },
});

export const POST_KIND_LABELS = Object.freeze({
  control: '控制',
  delivery: '交付版本',
  solicit: '征询/盲审',
  reply: '答卷',
  ask: '求助问答',
  handover: '交棒',
  broadcast: '齐卷广播',
});

export const CASE_REASON_LABELS = Object.freeze({
  started: '已启动',
  paused: '已暂停，等待人工决策',
  stopped: '已收到停止指令，协作已冻结',
  stopped_during_settlement: '结算期间收到停止指令，协作已中断',
  stopped_during_handover: '交棒期间收到停止指令，协作已中断',
  cancelled_before_send: '派发前已取消',
  cancelled: '执行已取消',
  run_cancelled: '子运行已取消',
  rework_cancelled: '返工运行已取消',
  implement_cancelled: '实施运行已取消',
  ask_human: '成员请求人工决策',
  budget_exhausted: '执行额度已用尽',
  driver_unavailable: '目标驱动不可用',
  capability_unsupported: '驱动不满足请求能力',
  driver_param_unsupported: '驱动不支持请求参数',
  agy_snapshot_model_missing: '缺少合法 AGY 模型档位快照',
  worker_preset_missing: 'Worker 预设缺失或已移除',
  worker_disabled: '目标 Worker 已被禁用',
  workspace_busy: '工作现场仍被占用',
  workspace_unavailable: '工作现场不可用',
  worktree_manager_missing: '未配置工作树管理器',
  worktree_not_found: '目标工作树不存在',
  session_key_busy: '会话排他键被活跃运行占用',
  memory_key_busy: '记忆排他键被活跃运行占用',
  hermes_memory_key_failed: '计算 Hermes 记忆排他键失败',
  unresolved_runs: '存在未释放的 unknown 运行占位',
  author_missing: '缺少实施负责人成员',
  writable_author_missing: '缺少可写实施成员',
  reviewers_missing: '缺少只读评审成员',
  producers_missing: '缺少产出成员',
  role_conflict: '成员角色职责冲突',
  member_not_found: '目标成员不在名册中',
  target_member_missing: '目标成员缺失，待人工裁决',
  return_member_missing: '返航目标成员缺失，待人工裁决',
  return_hold_insufficient: '返航预留额度不足，待人工裁决',
  delivery_missing: '缺少有效交付记录',
  no_pending_solicit: '缺少待结清的征询或盲审请求',
  replies_incomplete: '答卷尚未齐卷',
  partial_failure: '部分答卷失败，待人工核实',
  peer_ask_incomplete: '同伴求助未完整完成',
  peer_ask_rejected: '同伴求助被拒，待人工裁决',
  resume_plan_missing: '缺少合法恢复计划',
  single_initial_run_missing: '单发初始运行记录缺失',
  artifact_freeze_failed: '冻结交付产物失败',
  sidecar_crashed_mid_transition: '推进途中服务重启，现场待核实',
  review_loop_limit: '已达返工上限，等待人工裁决',
  max_reworks_reached: '已达返工上限，待人工裁决',
  max_rounds_reached: '已达研讨轮数上限，待人工裁决',
  review_approved: '盲审全员通过，待确认结案',
  review_unverified: '评审结论待核实，待人工裁决',
  review_incomplete: '评审答卷不完整，待人工裁决',
  rework_disputed: '返工提出异议，待人工裁决',
  rework_no_change: '返工无有效变更，待人工裁决',
  rework_outcome_missing: '返工未声明结论，待人工裁决',
  rework_completed: '返工已完成（未声明结论），待人工裁决',
  invalid_action: '成员动作块非法，待人工裁决',
  action_parse_incomplete: '成员动作块解析不完整，待人工裁决',
  duplicate_action: '成员返回重复动作块，待人工裁决',
  no_gather_broadcast: '未完成齐卷广播，待人工裁决',
  salon_converged: '研讨达成一致收敛，待确认结案',
  salon_completed: '研讨已收敛，待确认结案',
  consult_gathered: '各方意见已齐卷，待决策',
  consult_completed: '征询意见已齐卷，待决策',
  single_completed: '单发任务已完成',
  continue_completed: '本阶段已完成，待决策',
  review_completed: '评审已完成（未附结构化通过证据），待人工核实',
  published: '已公开结果，待决策',
  needs_human_input: '需要人工补充信息',
  blind_review_pending: '等待独立盲审齐卷',
  handle_lost: '原句柄丢失，遗留占用待核实',
  run_failed: '子运行执行失败',
  run_blocked: '子运行被阻断',
  run_unknown: '子运行状态待核实',
  rework_failed: '返工运行失败',
  rework_blocked: '返工运行被阻断',
  rework_unknown: '返工运行状态待核实',
  implement_failed: '实施运行失败',
  implement_blocked: '实施运行被阻断',
  implement_unknown: '实施运行状态待核实',
  legacy_waiting: '历史记录暂停，待人工决策',
  closed: '已结案',
  continue: '继续协作',
  review: '进入盲审',
  rework: '原树返工',
  publish: '发布收敛',
});

export const CASE_EXIT_CLASS_META = Object.freeze({
  converged: {
    label: '已收敛',
    badgeCls: 'ov-badge--ok',
    panelTitle: '阶段已收敛，等待主对话决策',
    summaryPrefix: '',
    timePrefix: '收敛',
    panelCls: 'ov-case-waiting--converged',
  },
  needs_ruling: {
    label: '待裁决',
    badgeCls: 'ov-badge--warn',
    panelTitle: '暂停等待人工决策',
    summaryPrefix: '待裁决：',
    timePrefix: '暂停',
    panelCls: 'ov-case-waiting--needs-ruling',
  },
  fault: {
    label: '异常阻断',
    badgeCls: 'ov-badge--danger',
    panelTitle: '异常阻断，等待人工核实',
    summaryPrefix: '异常阻断：',
    timePrefix: '阻断',
    panelCls: 'ov-case-waiting--fault',
  },
  interrupted: {
    label: '已中断',
    badgeCls: 'ov-badge--neutral',
    panelTitle: '协作已中断，等待人工决策',
    summaryPrefix: '已中断：',
    timePrefix: '中断',
    panelCls: 'ov-case-waiting--interrupted',
  },
});

export const CASE_EXIT_CLASS_SET = new Set(EXIT_CLASSES);

export const SUGGESTED_ACTION_LABELS = Object.freeze({
  close: '结案（close）',
  resume: '继续恢复（resume）',
  'resume:rework': '原树返工（rework）',
  'resume:review': '重新盲审（review）',
  'resume:publish': '公开答卷（publish）',
  release: '释放占用（release）',
});

const LEGACY_CONVERGED_WAITING_REASONS = new Set([
  'review_approved',
  'consult_gathered',
  'consult_completed',
  'salon_converged',
  'salon_completed',
  'single_completed',
  'published',
]);

const LEGACY_INTERRUPTED_WAITING_REASONS = new Set([
  'paused',
  'stopped',
  'stopped_during_settlement',
  'stopped_during_handover',
  'cancelled_before_send',
  'cancelled',
  'run_cancelled',
  'rework_cancelled',
  'implement_cancelled',
]);

const LEGACY_FAULT_WAITING_REASONS = new Set([
  'handle_lost',
  'sidecar_crashed_mid_transition',
  'review_incomplete',
  'worker_preset_missing',
  'worker_disabled',
  'driver_unavailable',
  'capability_unsupported',
  'driver_param_unsupported',
  'agy_snapshot_model_missing',
  'workspace_busy',
  'workspace_unavailable',
  'worktree_manager_missing',
  'worktree_not_found',
  'session_key_busy',
  'memory_key_busy',
  'hermes_memory_key_failed',
  'unresolved_runs',
  'author_missing',
  'writable_author_missing',
  'reviewers_missing',
  'producers_missing',
  'role_conflict',
  'member_not_found',
  'delivery_missing',
  'no_pending_solicit',
  'replies_incomplete',
  'partial_failure',
  'peer_ask_incomplete',
  'resume_plan_missing',
  'single_initial_run_missing',
  'artifact_freeze_failed',
  'run_failed',
  'run_blocked',
  'run_unknown',
  'rework_failed',
  'rework_blocked',
  'rework_unknown',
  'implement_failed',
  'implement_blocked',
  'implement_unknown',
]);

export const AUX_PANE_RESULT_SCHEMA = z.object({ isError: z.boolean().optional() }).passthrough();

export function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

export function detachNode(node) {
  if (!node) return;
  if (node.parentNode && typeof node.parentNode.removeChild === 'function') {
    node.parentNode.removeChild(node);
  } else if (typeof node.remove === 'function') {
    node.remove();
  }
}

export function syncChildrenOrder(container, desiredNodes) {
  const desiredSet = new Set(desiredNodes);
  for (const child of [...(container.childNodes || [])]) {
    if (!desiredSet.has(child)) {
      detachNode(child);
    }
  }
  for (let i = 0; i < desiredNodes.length; i += 1) {
    const node = desiredNodes[i];
    const currentAtIdx = container.childNodes[i] ?? null;
    if (currentAtIdx !== node) {
      if (typeof container.insertBefore === 'function') {
        container.insertBefore(node, currentAtIdx);
      } else {
        container.append(node);
      }
    }
  }
}

export function utf8ByteLength(text) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  if (typeof TextEncoder === 'function') {
    return new TextEncoder().encode(text).length;
  }
  return text.length;
}

export function normalizeNonEmptyString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** 对 ID 进行无碰撞单射编码，确保 trigger 与 panel 的 DOM id 稳定且不冲突。 */
function encodeDomId(rawId) {
  const str = String(rawId ?? '');
  if (typeof TextEncoder === 'function') {
    const bytes = new TextEncoder().encode(str);
    let hex = '';
    for (let i = 0; i < bytes.length; i += 1) {
      hex += bytes[i].toString(16).padStart(2, '0');
    }
    return hex || 'empty';
  }
  let hex = '';
  for (let i = 0; i < str.length; i += 1) {
    hex += str.charCodeAt(i).toString(16).padStart(4, '0');
  }
  return hex || 'empty';
}

export function getRunDomIds(runId) {
  const encoded = encodeDomId(runId);
  return {
    triggerId: `ov-trigger-${encoded}`,
    panelId: `ov-detail-${encoded}`,
  };
}

export function getCaseDomIds(caseId) {
  const encoded = encodeDomId(caseId);
  return {
    triggerId: `ov-case-trigger-${encoded}`,
    panelId: `ov-case-detail-${encoded}`,
  };
}

export function formatCaseTemplateLabel(template) {
  return CASE_TEMPLATE_META[template]?.label ?? (typeof template === 'string' && template ? template : '委托');
}

/**
 * 按 4 类出点解析委托退出类别：
 * - 优先信任结构化 exit.class；
 * - 缺失时做旧记录保守回退：旧 review_completed 无证据时归入 needs_ruling（禁止当作 converged 追认通过）。
 */
export function hasStructuredCaseExit(record) {
  return Boolean(record?.exit && isExitClass(record.exit.class));
}

function canUseCaseFallback(record, fallbackRecord) {
  if (!fallbackRecord || fallbackRecord === record) return false;
  if (compareCaseVersion(record, fallbackRecord) > 0) return false;
  if (
    Number.isSafeInteger(record?.segment) &&
    Number.isSafeInteger(fallbackRecord?.segment) &&
    record.segment !== fallbackRecord.segment
  ) {
    return false;
  }
  return true;
}

export function resolveCaseExitClass(record, fallbackRecord = null) {
  if (hasStructuredCaseExit(record)) {
    return record.exit.class;
  }
  const allowFallback = canUseCaseFallback(record, fallbackRecord);
  if (allowFallback && hasStructuredCaseExit(fallbackRecord)) {
    return fallbackRecord.exit.class;
  }
  const rawReason = normalizeNonEmptyString(record?.exit?.reason) ||
    normalizeNonEmptyString(record?.reason) ||
    (allowFallback ? (normalizeNonEmptyString(fallbackRecord?.exit?.reason) || normalizeNonEmptyString(fallbackRecord?.reason)) : null);
  if (!rawReason) return 'needs_ruling';
  if (rawReason === 'review_completed' || rawReason === 'rework_completed') {
    return 'needs_ruling';
  }
  if (LEGACY_CONVERGED_WAITING_REASONS.has(rawReason)) return 'converged';
  if (LEGACY_INTERRUPTED_WAITING_REASONS.has(rawReason)) return 'interrupted';
  if (LEGACY_FAULT_WAITING_REASONS.has(rawReason)) return 'fault';
  return 'needs_ruling';
}

/**
 * 解析委托完整出点展示信息（含 4 类元信息、原因中文文案、建议动作与未停稳占位 ID）。
 * 严禁从更旧版本的 fallbackRecord 合并陈旧 exit 或已释放的 unresolvedRunIds。
 */
export function resolveCaseExitInfo(record, fallbackRecord = null) {
  const exitClass = resolveCaseExitClass(record, fallbackRecord);
  const meta = CASE_EXIT_CLASS_META[exitClass] ?? CASE_EXIT_CLASS_META.needs_ruling;
  const allowFallback = canUseCaseFallback(record, fallbackRecord);
  const structuredExit = hasStructuredCaseExit(record)
    ? record.exit
    : (allowFallback && hasStructuredCaseExit(fallbackRecord)
        ? fallbackRecord.exit
        : null);
  const reasonCode =
    normalizeNonEmptyString(structuredExit?.reason) ||
    normalizeNonEmptyString(record?.reason) ||
    (allowFallback ? normalizeNonEmptyString(fallbackRecord?.reason) : null) ||
    'paused';
  const reasonLabel = formatCaseReasonLabel(reasonCode) || reasonCode;

  const suggestedActions = [];
  const seenActions = new Set();
  const rawActions = Array.isArray(structuredExit?.suggestedActions)
    ? structuredExit.suggestedActions
    : [];
  for (const act of rawActions) {
    if (isSuggestedAction(act) && !seenActions.has(act)) {
      seenActions.add(act);
      suggestedActions.push(act);
      if (suggestedActions.length >= 3) break;
    }
  }

  const unresolvedRunIds = [];
  const seenRuns = new Set();
  const pushIds = (arr) => {
    if (!Array.isArray(arr)) return;
    for (const id of arr) {
      const clean = normalizeNonEmptyString(id);
      if (clean && !seenRuns.has(clean)) {
        seenRuns.add(clean);
        unresolvedRunIds.push(clean);
      }
    }
  };
  if (Array.isArray(record?.unresolvedRunIds)) {
    pushIds(record.unresolvedRunIds);
  } else if (Array.isArray(structuredExit?.unresolvedRunIds)) {
    pushIds(structuredExit.unresolvedRunIds);
  } else if (allowFallback && Array.isArray(fallbackRecord?.unresolvedRunIds)) {
    pushIds(fallbackRecord.unresolvedRunIds);
  }

  return {
    exitClass,
    meta,
    reasonCode,
    reasonLabel,
    suggestedActions,
    unresolvedRunIds,
    fromStructuredExit: Boolean(structuredExit),
  };
}

export function formatSuggestedActionLabel(action) {
  if (typeof action !== 'string') return '';
  return SUGGESTED_ACTION_LABELS[action] ?? action;
}

export function isCaseSettledWaitingReason(reason, exit = null) {
  if (exit && isExitClass(exit.class)) {
    return exit.class === 'converged';
  }
  return typeof reason === 'string' && LEGACY_CONVERGED_WAITING_REASONS.has(reason.trim());
}

export function formatCaseReasonLabel(reason) {
  if (typeof reason !== 'string' || !reason.trim()) return null;
  const trimmed = reason.trim();
  return CASE_REASON_LABELS[trimmed] ?? trimmed;
}

export function formatCaseMembersShort(caseItem, detail = null) {
  const members =
    (Array.isArray(detail?.members) && detail.members.length > 0 ? detail.members : caseItem?.members) ?? [];
  if (members.length === 0) return '';
  const names = members
    .map((m) => normalizeNonEmptyString(m?.alias) || normalizeNonEmptyString(m?.id) || normalizeNonEmptyString(m?.workerId))
    .filter(Boolean);
  if (names.length === 0) return `${members.length} 位成员`;
  if (names.length <= 3) return names.join(' · ');
  return `${names.slice(0, 3).join(' · ')} 等 ${names.length} 人`;
}

export function formatCaseLabel(caseItem, detail = null) {
  const tpl = formatCaseTemplateLabel(caseItem?.template ?? detail?.template);
  const title = normalizeNonEmptyString(caseItem?.title) || normalizeNonEmptyString(detail?.title);
  if (title) return `${tpl} · ${title}`;
  const members = formatCaseMembersShort(caseItem, detail);
  return members ? `${tpl} · ${members}` : tpl;
}

/** 判断 Run 是否处于未公开独立盲审屏蔽态。 */
export function isRunBlindHidden(run, detail = null) {
  return Boolean(
    run?.blindPending === true ||
    run?.hidden === true ||
    detail?.blindPending === true ||
    detail?.hidden === true ||
    detail?.run?.blindPending === true ||
    detail?.run?.hidden === true,
  );
}

/** 判断 Post 是否处于未公开独立盲审屏蔽态。 */
export function isPostBlindHidden(post) {
  return Boolean(
    post?.blindPending === true ||
    post?.hidden === true ||
    post?.payload?.blindPending === true,
  );
}

/** 无碰撞泳道 DOM 键编码：null 独立映射为 unknown，非空会话 ID 统一带 conv: 前缀。 */
export function laneKeyToDomKey(laneKey) {
  return laneKey === null ? 'unknown' : `conv:${laneKey}`;
}

export function formatLaneHeaderMeta(laneKey, isCurrentConv) {
  if (laneKey === null) {
    return {
      label: '其他记录',
      fullLabel: '其他记录（缺少会话标识）',
    };
  }
  if (isCurrentConv) {
    return {
      label: `本会话 · ${laneKey.slice(0, 8)}`,
      fullLabel: `本会话 ${laneKey}`,
    };
  }
  return {
    label: `OVSR · ${laneKey.slice(0, 8)}`,
    fullLabel: `根会话 ${laneKey}`,
  };
}

export function findFirstMatch(node, pred) {
  if (!node) return null;
  if (pred(node)) return node;
  for (const child of node.childNodes || []) {
    const found = findFirstMatch(child, pred);
    if (found) return found;
  }
  return null;
}

export function nodeContains(container, target) {
  if (!container || !target) return false;
  if (typeof container.contains === 'function') return container.contains(target);
  if (container === target) return true;
  for (const child of container.childNodes || []) {
    if (nodeContains(child, target)) return true;
  }
  return false;
}

export function formatDuration(startMs, endMs) {
  if (!Number.isFinite(startMs) || startMs <= 0) return '—';
  const totalSec = Math.max(0, Math.floor(((endMs ?? Date.now()) - startMs) / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    return `${hrs}:${String(mins % 60).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/** 人类可读耗时：无效/<=0 返回 —；<60s -> s秒；1m..59m59s -> m分ss秒；>=1h -> h小时mm分。 */
export function formatDurationReadable(startMs, endMs) {
  if (!Number.isFinite(startMs) || startMs <= 0) return '—';
  if (!Number.isFinite(endMs) || endMs <= 0) return '—';
  const diffMs = endMs - startMs;
  if (diffMs < 0) return '—';
  const totalSec = Math.floor(diffMs / 1000);
  if (totalSec < 60) return `${totalSec}秒`;
  const totalMins = Math.floor(totalSec / 60);
  if (totalMins < 60) {
    return `${totalMins}分${String(totalSec % 60).padStart(2, '0')}秒`;
  }
  const hrs = Math.floor(totalMins / 60);
  return `${hrs}小时${String(totalMins % 60).padStart(2, '0')}分`;
}

/** 生成本地日历日期键（YYYY-MM-DD），供 1s 定时器低开销检测跨午夜。 */
export function getLocalDateKey(ts = Date.now()) {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 智能时间戳：当天 HH:mm:ss；跨天同年 MM-DD HH:mm；跨年 YYYY-MM-DD HH:mm；无效返回 null。 */
export function formatTimestampSmart(ts, nowMs = Date.now()) {
  if (!Number.isFinite(ts) || ts <= 0) return null;
  const d = new Date(ts);
  const now = new Date(Number.isFinite(nowMs) && nowMs > 0 ? nowMs : Date.now());
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  if (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  ) {
    return `${hh}:${mm}:${ss}`;
  }
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  if (d.getFullYear() === now.getFullYear()) {
    return `${mo}-${da} ${hh}:${mm}`;
  }
  return `${d.getFullYear()}-${mo}-${da} ${hh}:${mm}`;
}

/** 完整时间戳 YYYY-MM-DD HH:mm:ss（用于详情区与 title 悬停提示）；无效返回 null。 */
export function formatFullTimestamp(ts) {
  if (!Number.isFinite(ts) || ts <= 0) return null;
  const d = new Date(ts);
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${y}-${mo}-${da} ${hh}:${mm}:${ss}`;
}

export function formatClock(ts) {
  if (!Number.isFinite(ts)) return '--:--:--';
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

/**
 * 诚实格式化摘要时间（区分 Run 与 Case 语义）：
 * - 终态缺失终点时间戳时严禁退回 Date.now() 计算耗时；
 * - 仅 Run 活跃或 Case running 且起点存在时挂 liveStart；
 * - Case waiting 绝不挂 liveStart。
 */
export function formatSummaryTime(record, { kind = 'run', isLive = false, nowMs = Date.now() } = {}) {
  const isCase = kind === 'case';
  const createdMs = Number.isFinite(record?.createdAt) && record.createdAt > 0 ? record.createdAt : null;
  const startMs =
    Number.isFinite(record?.startedAt) && record.startedAt > 0
      ? record.startedAt
      : (isCase ? createdMs : null);
  const updatedMs = Number.isFinite(record?.updatedAt) && record.updatedAt > 0 ? record.updatedAt : null;
  const endedMs = isCase
    ? (Number.isFinite(record?.closedAt) && record.closedAt > 0
        ? record.closedAt
        : (Number.isFinite(record?.endedAt) && record.endedAt > 0 ? record.endedAt : null))
    : (Number.isFinite(record?.endedAt) && record.endedAt > 0 ? record.endedAt : null);
  const status = isCase ? record?.state : record?.status;

  const durationPrefix = isCase ? '累计历时' : (isLive ? '已运行' : '耗时');
  let durationText = '—';
  let liveStart = null;
  let timePrefix = null;
  let timeRawTs = null;

  if (isLive) {
    if (startMs !== null) {
      durationText = formatDurationReadable(startMs, nowMs);
      liveStart = String(startMs);
    }
    if (updatedMs !== null) {
      timePrefix = '更新';
      timeRawTs = updatedMs;
    }
  } else {
    const durEndMs = isCase && status === 'waiting' ? updatedMs : (endedMs ?? updatedMs);
    durationText = startMs !== null && durEndMs !== null ? formatDurationReadable(startMs, durEndMs) : '—';

    if (isCase && status === 'waiting') {
      if (updatedMs !== null) {
        const exitClass = resolveCaseExitClass(record);
        timePrefix = CASE_EXIT_CLASS_META[exitClass]?.timePrefix ?? '暂停';
        timeRawTs = updatedMs;
      }
    } else if (endedMs !== null) {
      timePrefix = isCase ? '结案' : (status === 'completed' ? '交付' : '结束');
      timeRawTs = endedMs;
    } else if (updatedMs !== null) {
      timePrefix = '更新';
      timeRawTs = updatedMs;
    }
  }

  const timeText = timeRawTs !== null ? formatTimestampSmart(timeRawTs, nowMs) : null;
  const titleParts = [];
  if (startMs !== null) titleParts.push(`开始 ${formatFullTimestamp(startMs)}`);
  else if (createdMs !== null) titleParts.push(`创建 ${formatFullTimestamp(createdMs)}`);
  if (timePrefix && timeRawTs !== null) {
    titleParts.push(`${timePrefix} ${formatFullTimestamp(timeRawTs)}`);
  }

  const text =
    timePrefix && timeText
      ? `${durationPrefix} ${durationText} · ${timePrefix} ${timeText}`
      : `${durationPrefix} ${durationText}`;

  return {
    durationPrefix,
    durationText,
    liveStart,
    timePrefix,
    timeText,
    timeRawTs,
    text,
    title: titleParts.join(' · '),
  };
}

/**
 * 渲染摘要时间双段兄弟 .ov-time-chunk 节点：
 * data-live-start 仅挂在纯时长数字 <span> 上（绝不包裹时刻节点），
 * data-time-ts 挂在兄弟时刻数字 <span> 上供跨午夜刷新，不启用逐秒 ARIA live region。
 */
export function createSummaryTimeSlot(doc, timeInfo) {
  const wrap = el(doc, 'div', 'ov-elapsed');
  if (timeInfo.title) wrap.setAttribute('title', timeInfo.title);

  const durChunk = el(doc, 'span', 'ov-time-chunk');
  durChunk.append(el(doc, 'span', '', `${timeInfo.durationPrefix} `));
  const durValue = el(doc, 'span', '', timeInfo.durationText);
  if (timeInfo.liveStart) {
    durValue.setAttribute('data-live-start', timeInfo.liveStart);
  }
  durChunk.append(durValue);
  wrap.append(durChunk);

  if (timeInfo.timePrefix && timeInfo.timeText) {
    const timeChunk = el(doc, 'span', 'ov-time-chunk');
    timeChunk.append(el(doc, 'span', '', '· '));
    timeChunk.append(el(doc, 'span', '', `${timeInfo.timePrefix} `));
    const timeValue = el(doc, 'span', '', timeInfo.timeText);
    if (Number.isFinite(timeInfo.timeRawTs) && timeInfo.timeRawTs > 0) {
      timeValue.setAttribute('data-time-ts', String(timeInfo.timeRawTs));
    }
    timeChunk.append(timeValue);
    wrap.append(timeChunk);
  }

  return wrap;
}

function formatEffortDisplay(rawEffort) {
  const label = formatEffortDisplayLabel(rawEffort) ?? rawEffort;
  const lower = rawEffort.toLowerCase();
  if (lower === 'xhigh') return { label, level: 'xhigh' };
  if (lower === 'high') return { label, level: 'high' };
  if (lower === 'medium') return { label, level: 'medium' };
  if (lower === 'low') return { label, level: 'low' };
  if (lower === 'minimal') return { label, level: 'minimal' };
  return { label, level: 'other' };
}

function formatModelDisplay(rawModel) {
  return formatModelDisplayName(rawModel) ?? rawModel;
}

const LEGACY_ROLE_META = Object.freeze(
  Object.assign(Object.create(null), {
    'Helium High': { modelLabel: 'Helium', effortLabel: 'High', effortLevel: 'high', rawEffort: 'high' },
    'Helium Medium': { modelLabel: 'Helium', effortLabel: 'Med', effortLevel: 'medium', rawEffort: 'medium' },
    'Hydrogen High': { modelLabel: 'Hydrogen', effortLabel: 'High', effortLevel: 'high', rawEffort: 'high' },
    'Neon XHigh': { modelLabel: 'Neon', effortLabel: 'XHigh', effortLevel: 'xhigh', rawEffort: 'xhigh' },
  }),
);

/**
 * 标准化 Run 的模型与推理强度展示：
 * - 优先使用实际回读 model/effort，缺绑定时使用冻结 execution 快照；
 * - 仅当两字段均缺席且无冻结快照时走显式历史旧档位兼容；
 * - 新 ACP/Hermes 显式 null 或损坏快照保持占位 —（绝不回退 Hydrogen High）。
 */
export function resolveRunModelAndEffort(run) {
  const roleLabel = resolveRunRoleLabel(run);
  const frozen = run?.execution && typeof run.execution === 'object' ? run.execution : null;
  const isLegacySnapshot =
    !frozen &&
    !run?.executionCorrupt &&
    run?.model === undefined &&
    run?.effort === undefined;
  const legacyMeta = isLegacySnapshot ? (LEGACY_ROLE_META[roleLabel] ?? null) : null;
  const rawModel =
    normalizeNonEmptyString(run?.model) ??
    (run?.model === undefined ? normalizeNonEmptyString(frozen?.model) : null);
  const rawEffort =
    normalizeNonEmptyString(run?.effort) ??
    (run?.effort === undefined ? normalizeNonEmptyString(frozen?.thoughtLevel) : null);

  let modelLabel;
  let modelTitle;
  if (rawModel) {
    modelLabel = formatModelDisplay(rawModel);
    modelTitle = rawModel;
  } else if (roleLabel === 'GPT' || run?.adapter === 'codex-gpt' || run?.role === 'gpt') {
    modelLabel = 'GPT';
    modelTitle = 'GPT';
  } else if (run?.adapter === 'hermes-acp' || run?.role === 'hermes') {
    modelLabel = 'Hermes';
    modelTitle = 'Hermes';
  } else if (legacyMeta) {
    modelLabel = legacyMeta.modelLabel;
    modelTitle = roleLabel;
  } else {
    modelLabel = '—';
    modelTitle = run?.executionCorrupt ? '执行快照异常（待核实）' : '未记录模型';
  }

  if (rawEffort) {
    const eff = formatEffortDisplay(rawEffort);
    return {
      roleLabel,
      modelLabel,
      modelTitle,
      rawModel,
      effortLabel: eff.label,
      effortLevel: eff.level,
      rawEffort,
      isLegacySnapshot,
    };
  }

  if (legacyMeta) {
    return {
      roleLabel,
      modelLabel,
      modelTitle,
      rawModel: null,
      effortLabel: legacyMeta.effortLabel,
      effortLevel: legacyMeta.effortLevel,
      rawEffort: legacyMeta.rawEffort,
      isLegacySnapshot,
    };
  }

  return {
    roleLabel,
    modelLabel,
    modelTitle,
    rawModel,
    effortLabel: '—',
    effortLevel: 'none',
    rawEffort: null,
    isLegacySnapshot,
  };
}

/**
 * 按冻结快照 / workerLabel / profile / adapter 派生极简档位标签（兼容历史旧名与 v4 Hermes 驱动）。
 */
export function resolveRunRoleLabel(run) {
  if (!run) return '任务';
  if (run.executionCorrupt) return '待核实';
  const explicitLabel =
    normalizeNonEmptyString(run.execution?.label) ??
    normalizeNonEmptyString(run.workerLabel);
  if (explicitLabel) {
    return explicitLabel;
  }
  if (run.adapter === 'hermes-acp' || run.execution?.adapter === 'hermes-acp' || run.role === 'hermes') {
    return 'Hermes';
  }
  if (
    run.adapter === 'codex-gpt' ||
    run.profile === 'gpt' ||
    run.profile === 'gpt-expert' ||
    run.workerId === 'gpt-expert' ||
    run.role === 'gpt' ||
    run.role === 'researcher' ||
    run.role === 'reviewer' ||
    run.purpose === 'review'
  ) {
    return 'GPT';
  }
  if (run.profile === 'neon-xhigh') return 'Neon XHigh';
  if (run.profile === 'helium-high') return 'Helium High';
  if (run.profile === 'helium-medium') return 'Helium Medium';
  if (run.profile === 'hydrogen-high') return 'Hydrogen High';
  if (normalizeNonEmptyString(run.workerId)) return run.workerId.trim();
  if (normalizeNonEmptyString(run.profile)) return run.profile.trim();
  if (run.role === 'implementer' || run.purpose === 'implement') {
    return 'Hydrogen High';
  }
  if (run.role === 'advisor') {
    return 'Neon XHigh';
  }
  if (run.adapter === 'agy-acp') {
    return 'ACP Worker';
  }
  if (run.purpose === 'research') {
    return 'GPT';
  }
  return '任务';
}

export function isGptRun(run) {
  return (
    run?.adapter === 'codex-gpt' ||
    run?.role === 'gpt' ||
    run?.profile === 'gpt' ||
    run?.profile === 'gpt-expert' ||
    run?.workerId === 'gpt-expert'
  );
}

export function isHermesRun(run) {
  return run?.adapter === 'hermes-acp' || run?.execution?.adapter === 'hermes-acp' || run?.role === 'hermes';
}

export function isWorktreeRun(run) {
  return run?.isolation === 'worktree' || (run?.isolation === undefined && Boolean(run?.worktree));
}

export function resolveWorktreeState(run) {
  if (!isWorktreeRun(run)) return null;
  if (!run || !Object.hasOwn(run, 'worktreeState') || run.worktreeState === undefined) {
    return null;
  }
  return typeof run.worktreeState === 'string' && WORKTREE_STATE_SET.has(run.worktreeState)
    ? run.worktreeState
    : 'unverified';
}

export function resolveEffectiveWorktreeState(detailRun, listRun) {
  if (!isWorktreeRun(detailRun) && !isWorktreeRun(listRun)) return null;
  const detailState = resolveWorktreeState(detailRun);
  const listState = resolveWorktreeState(listRun);
  if (detailState === null && listState === null) return null;
  if (detailState === null) return listState;
  if (listState === null) return detailState;
  if (detailState === listState) return detailState;
  if (detailState === 'available') return listState;
  if (listState === 'available') return detailState;
  return listState;
}

export function formatWorktreeRetentionItem(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const group =
    typeof raw.group === 'string' && WORKTREE_RETENTION_GROUP_SET.has(raw.group)
      ? raw.group
      : null;
  const primaryProtection =
    typeof raw.primaryProtection === 'string' && WORKTREE_PROTECTION_REASON_SET.has(raw.primaryProtection)
      ? raw.primaryProtection
      : null;
  if (!group && !primaryProtection) return null;
  const groupLabel = group ? WORKTREE_RETENTION_GROUP_LABELS[group] : null;
  const reasonLabel = primaryProtection ? WORKTREE_PROTECTION_REASON_LABELS[primaryProtection] : null;
  const body = groupLabel && reasonLabel
    ? `${groupLabel} · ${reasonLabel}`
    : groupLabel
      ? groupLabel
      : `保护原因：${reasonLabel}`;
  return {
    group,
    primaryProtection,
    groupLabel,
    reasonLabel,
    text: `${body}（仅盘点，不自动清理）`,
  };
}

export function isWorktreeEvidenceItem(ev) {
  if (!ev || typeof ev !== 'object') return false;
  return ev.kind === 'worktree' || (typeof ev.id === 'string' && ev.id.startsWith('ev-worktree-'));
}

export function runTaskLabel(run) {
  return resolveRunRoleLabel(run);
}

export function formatEvidenceTitle(ev) {
  const label = typeof ev?.label === 'string' ? ev.label.trim() : '';
  if (ev?.kind === 'before') {
    if (!label || /^(before|input|输入图片)$/i.test(label)) {
      return '[输入图片]';
    }
    return `[输入图片] ${label}`;
  }
  if (ev?.kind === 'after') {
    if (!label || /^(after|output|输出图片)$/i.test(label)) {
      return '[输出图片]';
    }
    return `[输出图片] ${label}`;
  }
  return label ? `[${ev?.kind || 'item'}] ${label}` : `[${ev?.kind || 'item'}]`;
}

export function collectWarnings(record, detail = null) {
  const source =
    Array.isArray(detail?.warnings) && detail.warnings.length > 0 ? detail.warnings : record?.warnings;
  if (!Array.isArray(source)) return [];
  return [...new Set(source.filter((w) => typeof w === 'string' && w.trim().length > 0))];
}

function warningLabel(code) {
  return WARNING_LABELS[code] ?? `提示：${code}`;
}

export function applyHostThemeAndStyles(hostContext, doc = document) {
  if (!hostContext || !doc?.documentElement) return;
  const rootEl = doc.documentElement;
  if (hostContext.theme === 'dark' || hostContext.theme === 'light') {
    rootEl.setAttribute('data-theme', hostContext.theme);
  }
  const vars = hostContext.styles?.variables;
  if (vars && typeof vars === 'object') {
    for (const [key, value] of Object.entries(vars)) {
      if (typeof key === 'string' && key.startsWith('--') && typeof value === 'string') {
        rootEl.style.setProperty(key, value);
      }
    }
  }
}

export function canUseAuxPane(hostCapabilities, hostContext) {
  const cap = hostCapabilities?.extensions?.['com.google.antigravity/ui'];
  const ctx = hostContext?.['com.google.antigravity/ui'];
  return Boolean(cap?.toggleAuxPane || ctx?.toggleAuxPane || cap?.auxPane || ctx?.auxPane);
}

export function toFileUri(locator) {
  if (typeof locator !== 'string') return null;
  const trimmed = locator.trim();
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) {
    return `file:///${trimmed.replace(/\\/g, '/')}`;
  }
  if (/^file:\/\/\/[a-zA-Z]:\//.test(trimmed)) return trimmed;
  return null;
}

/** 检查当前注册的 Hermes Worker 是否明确不可用。 */
export function isHermesUnavailableInCatalog(workers) {
  if (!Array.isArray(workers)) return false;
  return workers.some((w) => w?.adapter === 'hermes-acp' && w.available === false);
}

/** 构建 Run 与 Case 卡片共享外框、摘要点击委托、标题触发器与卡内折叠面板。 */
export function createCardShell(
  doc,
  { articleClass, idAttr, idValue, cardKind = null, triggerId, panelId, title, toggleAction, onToggle },
) {
  const article = el(doc, 'article', articleClass);
  article.setAttribute(idAttr, idValue);
  if (cardKind) article.setAttribute('data-card-kind', cardKind);

  const summaryEl = el(doc, 'div', 'ov-run-summary');
  summaryEl.addEventListener('click', (ev) => {
    const target = ev?.target;
    if (target && typeof target.closest === 'function') {
      if (target.closest('button, a, input, select, textarea, summary, [data-action]')) {
        return;
      }
    }
    onToggle();
  });

  const triggerBtn = el(doc, 'button', 'ov-run-title-btn', title);
  triggerBtn.type = 'button';
  triggerBtn.id = triggerId;
  triggerBtn.setAttribute('id', triggerId);
  triggerBtn.setAttribute('data-action', toggleAction);
  triggerBtn.setAttribute('aria-controls', panelId);
  triggerBtn.setAttribute('aria-expanded', 'false');
  triggerBtn.addEventListener('click', (ev) => {
    ev?.stopPropagation?.();
    onToggle();
  });

  const panelEl = el(doc, 'section', 'ov-inline-detail');
  panelEl.id = panelId;
  panelEl.setAttribute('id', panelId);
  panelEl.setAttribute('role', 'region');
  panelEl.setAttribute('aria-labelledby', triggerId);
  panelEl.hidden = true;
  panelEl.setAttribute('hidden', '');

  article.append(summaryEl, panelEl);
  return { article, summaryEl, panelEl, triggerBtn };
}

/** 收起卡内详情面板并清理属性、引用缓存与子节点。 */
export function collapseInlinePanel(rec, extraRemoveAttrs = []) {
  const panel = rec.panelEl;
  const alreadyClean =
    rec.detailKey === 'collapsed' &&
    panel.hidden &&
    (panel.childNodes?.length ?? 0) === 0 &&
    panel.getAttribute?.('data-testid') === null;
  if (alreadyClean) return;
  panel.hidden = true;
  panel.setAttribute('hidden', '');
  panel.removeAttribute?.('data-testid');
  for (const attr of extraRemoveAttrs) {
    panel.removeAttribute?.(attr);
  }
  panel.removeAttribute?.('aria-busy');
  panel.replaceChildren();
  rec.detailKey = 'collapsed';
  rec.detailRef = null;
  rec.fullReportRef = null;
  rec.fullDiffRef = null;
}

export function createWarningBadges(doc, warnings, testId) {
  if (!Array.isArray(warnings) || warnings.length === 0) return null;
  const warningList = el(doc, 'div', 'ov-row ov-warning-list');
  warningList.setAttribute('data-testid', testId);
  for (const code of warnings) {
    const tag = el(doc, 'span', 'ov-badge ov-badge--warn', warningLabel(code));
    tag.setAttribute('data-warning', code);
    warningList.append(tag);
  }
  return warningList;
}

export function createWarningBanner(doc, warnings, testId) {
  if (!Array.isArray(warnings) || warnings.length === 0) return null;
  const warningBanner = el(doc, 'div', 'ov-warning-banner');
  warningBanner.setAttribute('data-testid', testId);
  for (const code of warnings) {
    const tag = el(doc, 'span', 'ov-warning-item', warningLabel(code));
    tag.setAttribute('data-warning', code);
    warningBanner.append(tag);
  }
  return warningBanner;
}

export function createDetailHeader(doc, { badges, title, closeAction, onClose }) {
  const head = el(doc, 'div', 'ov-drawer-header');
  head.setAttribute('data-anchor', 'header');
  const titleWrap = el(doc, 'div', 'ov-row');
  for (const badge of badges) {
    if (badge) titleWrap.append(badge);
  }
  titleWrap.append(el(doc, 'strong', 'ov-detail-title', title));
  head.append(titleWrap);

  const closeBtn = el(doc, 'button', 'ov-btn', '关闭详情');
  closeBtn.type = 'button';
  closeBtn.setAttribute('data-action', closeAction);
  closeBtn.addEventListener('click', (ev) => {
    ev?.stopPropagation?.();
    onClose();
  });
  head.append(closeBtn);
  return head;
}

export function createInlineErrorBox(
  doc,
  { testId, message, retryAction = null, retryDisabled = false, onRetry },
) {
  const errBox = el(doc, 'div', 'ov-inline-error');
  if (testId) errBox.setAttribute('data-testid', testId);
  errBox.append(el(doc, 'span', '', message));
  const retryBtn = el(doc, 'button', 'ov-btn ov-btn--primary', '重试');
  retryBtn.type = 'button';
  retryBtn.disabled = Boolean(retryDisabled);
  if (retryAction) retryBtn.setAttribute('data-action', retryAction);
  retryBtn.addEventListener('click', (ev) => {
    ev?.stopPropagation?.();
    onRetry();
  });
  errBox.append(retryBtn);
  return errBox;
}

export function appendDetailStatusBanners(
  doc,
  children,
  {
    hasDetail,
    loading,
    error,
    hasServerTools,
    loadingText,
    syncingText,
    emptyText,
    retryAction,
    onRetry,
  },
) {
  if (!hasDetail) {
    if (loading) {
      const loadingEl = el(doc, 'div', 'ov-loading', loadingText);
      loadingEl.setAttribute('data-testid', 'detail-loading');
      loadingEl.setAttribute('aria-busy', 'true');
      children.push(loadingEl);
    } else if (error) {
      children.push(
        createInlineErrorBox(doc, {
          testId: 'detail-error',
          message: error,
          retryAction,
          onRetry,
        }),
      );
    } else {
      children.push(el(doc, 'div', 'ov-loading', emptyText));
    }
    return;
  }

  if (loading) {
    const syncNote = el(doc, 'div', 'ov-loading', syncingText);
    syncNote.setAttribute('data-testid', 'detail-syncing');
    syncNote.setAttribute('aria-busy', 'true');
    children.push(syncNote);
  } else if (error) {
    children.push(
      createInlineErrorBox(doc, {
        testId: 'detail-error',
        message: error,
        retryAction,
        onRetry,
      }),
    );
  }

  if (!hasServerTools) {
    const staticNote = el(doc, 'div', 'ov-loading', '当前为静态只读模式，仅展示首屏摘要信息。');
    staticNote.setAttribute('data-testid', 'detail-static-note');
    children.push(staticNote);
  }
}

export function createCollapsiblePreSection(doc, { summaryText, content, scrollKey, anchor = null }) {
  const det = el(doc, 'details', 'ov-details');
  det.append(el(doc, 'summary', '', summaryText));
  const pre = el(doc, 'pre', 'ov-report', content);
  if (scrollKey) pre.setAttribute('data-scroll-key', scrollKey);
  det.append(pre);
  if (!anchor) return det;
  const sec = el(doc, 'div', 'ov-section');
  sec.setAttribute('data-anchor', anchor);
  sec.append(det);
  return sec;
}

export function createMetaGrid(doc) {
  const dl = el(doc, 'dl', 'ov-meta-grid');
  const appendRow = (label, ddEl) => {
    dl.append(el(doc, 'dt', '', label));
    dl.append(ddEl);
  };
  return { dl, appendRow };
}

function toPositiveMs(value) {
  return Number.isFinite(value) && value > 0 ? value : null;
}

export function createDetailTimeMeta(
  doc,
  { testId, isLive, startMs, createdMs, updatedMs, endMs = null, endLabel = null, durationLabel, nowMs = Date.now() },
) {
  const validStart = toPositiveMs(startMs);
  const validCreated = toPositiveMs(createdMs);
  const validUpdated = toPositiveMs(updatedMs);
  const validEnd = toPositiveMs(endMs);
  const timeDd = el(doc, 'dd', 'ov-locator');
  timeDd.setAttribute('data-testid', testId);

  const parts = [];
  if (validStart !== null) parts.push(`开始 ${formatFullTimestamp(validStart)}`);
  else if (validCreated !== null) parts.push(`创建 ${formatFullTimestamp(validCreated)}`);

  if (isLive) {
    if (parts.length > 0) timeDd.append(el(doc, 'span', '', `${parts.join(' · ')} · `));
    const durChunk = el(doc, 'span', 'ov-time-chunk');
    durChunk.append(el(doc, 'span', '', `${durationLabel} `));
    const durVal = el(
      doc,
      'span',
      '',
      validStart !== null ? formatDurationReadable(validStart, nowMs) : '—',
    );
    if (validStart !== null) durVal.setAttribute('data-live-start', String(validStart));
    durChunk.append(durVal);
    timeDd.append(durChunk);
    if (validUpdated !== null) {
      timeDd.append(el(doc, 'span', '', ` · 更新 ${formatFullTimestamp(validUpdated)}`));
    }
    return timeDd;
  }

  const durText = validStart !== null && validEnd !== null ? formatDurationReadable(validStart, validEnd) : '—';
  if (validEnd !== null && endLabel) {
    parts.push(`${endLabel} ${formatFullTimestamp(validEnd)}`);
  }
  parts.push(`${durationLabel} ${durText}`);
  timeDd.textContent = parts.join(' · ');
  return timeDd;
}

export function createCodexThreadLink(doc, threadId) {
  const uri = `codex://threads/${threadId}`;
  const link = el(doc, 'a', 'ov-scene-link', uri);
  link.setAttribute('href', uri);
  link.setAttribute('rel', 'noopener noreferrer');
  link.setAttribute('data-action', 'open-thread-uri');
  link.addEventListener('click', (ev) => {
    ev?.stopPropagation?.();
  });
  return link;
}
