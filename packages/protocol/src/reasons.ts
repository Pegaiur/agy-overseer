// packages/protocol/src/reasons.ts — 单源规范 reason 注册表、浏览器安全展示标签查询与停稳原因优先级纯函数（零 node:*、零 DOM）

/** 原因标签展示域（区分同一令牌在不同视图中的文案语义差异）。 */
export type ReasonDisplayDomain = 'case_exit' | 'run' | 'review_basis' | 'delivery' | 'control';

// ============================================================================
// 一、浏览器安全展示原因标签字典与纯查询函数（可经 @ovsr/protocol/ui 暴露查询接口）
// ============================================================================

/** 冻结评审依据 unavailable 原因权威中文映射表。 */
export const REVIEW_BASIS_UNAVAILABLE_REASON_LABELS: Readonly<Record<string, string>> =
  /* @__PURE__ */ Object.freeze({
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
    previous_delivery_missing: '缺少上一有效冻结交付记录，无法与前版对比核验返工变更',
  });

/** 未生效交付尝试原因权威中文映射表（保留与 Case 出口域的文案差异，如 ask_human / invalid_action）。 */
export const DELIVERY_REASON_LABELS: Readonly<Record<string, string>> =
  /* @__PURE__ */ Object.freeze({
    rework_no_change: '返工未检出实质变化',
    rework_outcome_missing: '返工缺少显式变更声明',
    rework_disputed: '返工存在争议',
    review_unverified: '评审依据不可用或待核实',
    write_delivery_unverified: '写交付未核实有效变更或写操作被拒收',
    ask_human: '触发人工介入',
    invalid_action: '结束动作非法',
    action_parse_incomplete: '报告解析不完整',
  });

/** Case 出口与状态原因（exit.reason / case.reason）权威中文映射表。 */
export const CASE_EXIT_REASON_LABELS: Readonly<Record<string, string>> =
  /* @__PURE__ */ Object.freeze({
    single_completed: '单次任务已完成',
    standby_ready: '查询席已待命',
    consult_gathered: '会诊意见已汇齐',
    review_approved: '评审已通过',
    review_changes_requested: '评审要求返工',
    review_unverified: '评审依据不可用或待核实',
    review_incomplete: '评审回复不完整',
    review_completed: '评审已完成，待裁决',
    published: '盲审答卷已公开，待裁决',
    salon_completed: '多席沙龙已完成',
    salon_converged: '多席沙龙已达成共识',
    rework_completed: '返工已完成，待裁决',
    rework_no_change: '返工未检出实质变化',
    rework_outcome_missing: '返工缺少显式变更声明',
    rework_disputed: '返工存在争议',
    write_delivery_unverified: '写交付未核实有效变更或写操作被拒收',
    ask_human: '等待人工回复',
    // 历史只读标签别名（仅用于旧库只读展示，现行协议已切换至 standby / standby_ready）
    awaiting_human: '等待人工决策',
    blind_review_pending: '盲审齐卷中，等待齐卷或人工决策',
    invalid_action: '结束动作格式无效',
    action_parse_incomplete: '结束动作解析不完整',
    max_reworks_reached: '已达返工次数上限',
    budget_exhausted: '运行预算已耗尽',
    max_rounds_reached: '已达沙龙轮次上限',
    run_blocked: '子运行被阻断',
    run_failed: '子运行执行失败',
    run_unknown: '子运行未确认停稳',
    settlement_failed: '运行结算落盘失败（已保留占位锁）',
    run_cancelled: '子运行已取消',
    paused: '协作已暂停',
    manual_pause: '已手动暂停',
    manual_close: '已手动结案',
    closed: '已结案',
    user_stop: '用户主动停止',
    user_cancelled: '用户已取消',
    case_stopped: '协作已收到停止信号',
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
    handover_rejected: '阶段交接被拒绝',
    partial_failure: '部分子运行异常',
    peer_ask_incomplete: '轮内同侪问询未完整收齐',
    unresolved_runs: '存在未释放的待核实（unknown）运行占位',
    unresolved_unknown_runs: '存在未释放的待核实（unknown）运行占位',
    needs_ruling: '等待人工裁决',
    converged: '阶段已收敛',
    fault: '执行异常阻断',
    interrupted: '协作已中断',
  });

/** Run 终态与驱动诊断原因（run.reason / triggerRunReason / originalReason）权威中文映射表（含历史只读别名）。 */
export const RUN_REASON_LABELS: Readonly<Record<string, string>> =
  /* @__PURE__ */ Object.freeze({
    end_turn: '正常结束回合',
    completed: '执行完成',
    interaction_unavailable: '需人工交互或权限未放行',
    permission_denied: '权限请求被拒绝',
    permission_denial_limit_exceeded: '权限拒绝次数超限',
    artifact_write_failed: '本地产物写入失败',
    missing_terminal_frame: '未收到协议终帧',
    missing_stop_reason: '协议响应缺少终帧 stopReason',
    gateway_quiescence_unverified: '网关停稳未证实',
    descendants_unverified: '子进程树退出未完全证实',
    stop_window_expired: '停稳等待窗口超时',
    stop_proof_incomplete: '停稳退出证据不完整',
    stop_failed: '停止运行失败',
    stop_without_terminal_frame: '已请求停止但未收到协议终帧',
    kill_timeout: '强制终止超时',
    kill_failed: '强制终止进程失败',
    process_still_alive: '强制终止后进程仍存活',
    pipe_open_after_exit: '进程退出后标准流管道仍未关闭',
    forced_stop: '强制终止运行',
    manual_stop: '手动停止',
    user_stop: '用户主动停止',
    cancelled: '运行已取消',
    cancelled_before_send: '派发前已取消',
    cancelled_after_send: '派发后取消',
    unexpected_cancelled: '收到非预期取消信号',
    pre_start_blocked: '派发前被阻断',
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
    session_new_failed: '创建驱动会话失败',
    child_exited_before_send: '驱动进程在派发前意外退出',
    missing_baseline_commit: '缺少基准提交（baseline commit），无法生成冻结 Diff 快照',
    resume_failed: '恢复既有会话失败',
    start_record_failed: '启动状态持久化失败',
    pre_send_check_failed: '派发前会话状态校验失败',
    turn_start_failed: '启动远端回合失败',
    missing_turn_id: '启动回合未返回 turnId',
    empty_output: '驱动返回空正文',
    model_unavailable: '目标模型不可用或未就绪',
    mode_unsupported: '驱动不支持请求的运行模式',
    sandbox_readonly: '宿主沙箱处于只读状态，无法执行写任务',
    readonly_sandbox_downgraded: '只读沙箱参数不受支持，已降级为提示约束',
    readonly_policy_unverified: '宿主未提供可验证的物理只读模式',
    observed_policy_drift: '历史会话实测策略或模型与当前请求漂移',
    write_delivery_unverified: '写交付未核实有效变更或写操作被拒收',
    readonly_policy_downgrade_failed: '只读审批策略降级校验失败',
    image_unsupported: '当前驱动不支持图片附件',
    invalid_image: '图片附件无效或超出限制',
    adapter_start_error: '驱动启动异常',
    adapter_wait_error: '等待驱动结果异常',
    settlement_failed: '运行结算落盘失败（已保留占位锁）',
    launch_failed: '拉起运行进程失败',
    codex_session_error: 'Codex 会话执行异常',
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
    required_artifact_too_large: '必需参考工件超过大小上限',
    // 历史只读别名（新写已停用，保留读边界中文展示兼容）
    process_exit_unverified: '进程退出未证实（历史原因）',
    unsettled_process: '进程未确认停稳（历史原因）',
  });

/** 控制冲突、跨边界通信、轮内问询与等待超时原因权威中文映射表（含历史只读别名）。 */
export const CONTROL_REASON_LABELS: Readonly<Record<string, string>> =
  /* @__PURE__ */ Object.freeze({
    write_uncertain: '写请求发出后通信中断，结果待核实',
    revision_mismatch: '协作版本（revision）已变更，请刷新后重试',
    unresolved_runs: '存在未释放的待核实（unknown）运行占位',
    unresolved_unknown_runs: '存在未释放的待核实（unknown）运行占位',
    PEER_TIMEOUT: '轮内同侪问询超时',
    PEER_CANCELLED: '轮内同侪问询已取消',
    PARENT_STOPPED: '父级运行已停止',
    peer_client_disconnected: '轮内问询客户端连接已断开',
    query_timeout: '等待期间状态查询超时',
    final_verify_timeout: '等待结束前最终状态核实超时',
    aborted: '操作已中止',
    case_already_closed: '协作已结案',
    case_has_active_runs: '协作仍有在途运行，请先停止',
    case_not_waiting: '协作当前未处于等待状态',
    run_still_active: '运行仍在途，请先停止',
    run_already_terminal: '运行已处于终态',
    stale_instance: '所属服务实例已变更',
    stale_advance: '推进期间协作状态已变更',
    stale_cursor: '分页游标已失效，请刷新列表',
    target_busy: '目标成员当前正忙',
    workspace_busy: '工作区被其他运行占用',
    session_busy: '持久会话正忙',
    memory_busy: '会话记忆锁被占用',
    draining: '协调服务正在排空关闭',
    already_draining: '协调服务已在排空中',
    sidecar_busy: '协调服务仍有在途任务，暂无法重载',
    idempotency_mismatch: '相同 requestId 的请求意图不一致',
    worker_disabled: '目标工作槽位已禁用',
    worker_config_invalid: '目标工作槽位配置非法，已局部隔离',
    worker_preset_missing: '未找到指定自定义工作预设',
    capability_unsupported: '目标驱动不满足所需能力',
    confirmed_stopped_false: '尚未确认运行已停止，拒绝释放占位',
    workspace_mismatch: '运行与指定工作区不匹配',
    blind_review_pending: '盲审仍在途，暂不允许该操作',
    no_ready_blind_review: '当前无待公开的盲审征询',
    stale_blind_solicit: '目标盲审征询已过期',
    blind_review_empty: '盲审征询尚无有效回复',
    return_hold_insufficient: '返航预算预留不足',
    future_segment: '等待目标指向尚未开始的未来段',
    source_too_large: '跨案交接来源超过必需工件大小上限',
    self_only_blind_unpublished: '原盲审尚未完成广播，拒绝同席增量复核',
    self_only_partial_broadcast: '原盲审仅为局部公开，拒绝同席增量复核',
    self_only_reply_not_selected: '目标审席原答卷未被广播选中，拒绝同席增量复核',
    self_only_seed_superseded: '目标审席原盲审 seed 已被重跑替代，拒绝同席增量复核',
    self_only_public_history_polluted: '目标审席广播后已受公开历史污染，拒绝同席增量复核',
    self_only_adapter_unsupported: '目标审席驱动不支持自动会话复用，拒绝同席增量复核',
    self_only_seed_chain_broken: '目标审席隔离持久盲审会话链已断，拒绝冷启降级',
    invalid_retention: '无效的留席策略（仅允许 close 或 standby）',
    standby_requires_single_template: 'retention="standby" 仅支持 single 单席只读查询',
    standby_requires_single_member: 'retention="standby" 仅支持单成员只读席位',
    standby_requires_read_access: 'retention="standby" 禁止用于写任务',
    standby_forbids_worktree: 'retention="standby" 禁止新建独立 worktree',
    standby_forbids_ephemeral: 'retention="standby" 禁止与 ephemeral=true 共存',
    standby_adapter_unsupported: '目标驱动不支持自动会话复用，禁止启用 retention="standby"',
    standby_forbids_next_action: '待命查询席仅支持省略 next 或 continue 发起续问',
    standby_requires_message: '待命查询席续问必须提供非空 message',
  });

/** 按 Case 出口域查询中文标签（命中 Case 表优先，回退 Run 与控制表；未知返回 null）。 */
export function lookupCaseExitReasonLabel(reason: string): string | null {
  const trimmed = reason.trim();
  if (trimmed.length === 0) return null;
  return (
    CASE_EXIT_REASON_LABELS[trimmed] ??
    RUN_REASON_LABELS[trimmed] ??
    CONTROL_REASON_LABELS[trimmed] ??
    null
  );
}

/** 按 Run 终态域查询中文标签（命中 Run 表优先，回退 Case 与控制表；未知返回 null）。 */
export function lookupRunReasonLabel(reason: string): string | null {
  const trimmed = reason.trim();
  if (trimmed.length === 0) return null;
  return (
    RUN_REASON_LABELS[trimmed] ??
    CASE_EXIT_REASON_LABELS[trimmed] ??
    CONTROL_REASON_LABELS[trimmed] ??
    null
  );
}

/** 按 ReviewBasis unavailable 域查询中文标签（仅匹配不可用原因表；未知返回 null）。 */
export function lookupReviewBasisUnavailableReasonLabel(reason: string): string | null {
  const trimmed = reason.trim();
  if (trimmed.length === 0) return null;
  return REVIEW_BASIS_UNAVAILABLE_REASON_LABELS[trimmed] ?? null;
}

/** 按未生效交付尝试域查询中文标签（仅匹配交付专属表，保留与 Case 域文案差异；未知返回 null）。 */
export function lookupDeliveryReasonLabel(reason: string): string | null {
  const trimmed = reason.trim();
  if (trimmed.length === 0) return null;
  return DELIVERY_REASON_LABELS[trimmed] ?? null;
}

/** 按控制冲突与跨边界通信域查询中文标签（命中控制表优先，回退 Case 与 Run 表；未知返回 null）。 */
export function lookupControlReasonLabel(reason: string): string | null {
  const trimmed = reason.trim();
  if (trimmed.length === 0) return null;
  return (
    CONTROL_REASON_LABELS[trimmed] ??
    CASE_EXIT_REASON_LABELS[trimmed] ??
    RUN_REASON_LABELS[trimmed] ??
    null
  );
}

/** 统一按展示域查询规范原因中文标签，未知令牌返回 null。 */
export function lookupReasonLabel(
  reason: string,
  domain?: ReasonDisplayDomain,
): string | null {
  const trimmed = reason.trim();
  if (trimmed.length === 0) return null;
  switch (domain) {
    case 'case_exit':
      return lookupCaseExitReasonLabel(trimmed);
    case 'run':
      return lookupRunReasonLabel(trimmed);
    case 'review_basis':
      return lookupReviewBasisUnavailableReasonLabel(trimmed);
    case 'delivery':
      return lookupDeliveryReasonLabel(trimmed);
    case 'control':
      return lookupControlReasonLabel(trimmed);
    default:
      return (
        CASE_EXIT_REASON_LABELS[trimmed] ??
        RUN_REASON_LABELS[trimmed] ??
        CONTROL_REASON_LABELS[trimmed] ??
        REVIEW_BASIS_UNAVAILABLE_REASON_LABELS[trimmed] ??
        DELIVERY_REASON_LABELS[trimmed] ??
        null
      );
  }
}

/** 统一按展示域格式化规范原因中文标签，未知令牌回退原始字符串。 */
export function formatReasonLabel(
  reason: string,
  domain?: ReasonDisplayDomain,
): string {
  return lookupReasonLabel(reason, domain) ?? reason;
}

// ============================================================================
// 二、协议/服务端原因分类常量与共享停稳降级纯函数（严禁经 @ovsr/protocol/ui 导出）
// ============================================================================

/** 收敛态（converged）规范退出原因列表。 */
export const CONVERGED_EXIT_REASONS = /* @__PURE__ */ Object.freeze([
  'single_completed',
  'standby_ready',
  'consult_gathered',
  'review_approved',
  'salon_completed',
  'salon_converged',
  'closed',
  'manual_close',
] as const);

/** 中断态（interrupted）规范退出原因列表。 */
export const INTERRUPTED_EXIT_REASONS = /* @__PURE__ */ Object.freeze([
  'paused',
  'manual_pause',
  'cancelled_before_send',
  'run_cancelled',
  'stopped_during_settlement',
  'user_stop',
] as const);

/** 异常阻断态（fault）规范退出原因列表。 */
export const FAULT_EXIT_REASONS = /* @__PURE__ */ Object.freeze([
  'handle_lost',
  'sidecar_crashed_mid_transition',
  'workspace_busy',
  'session_busy',
  'memory_busy',
  'reservation_failed',
  'partial_failure',
  'peer_ask_incomplete',
  'run_failed',
  'run_blocked',
  'run_unknown',
  'settlement_failed',
] as const);

export const CONVERGED_EXIT_REASON_SET: ReadonlySet<string> = /* @__PURE__ */ new Set(
  CONVERGED_EXIT_REASONS,
);
export const INTERRUPTED_EXIT_REASON_SET: ReadonlySet<string> = /* @__PURE__ */ new Set(
  INTERRUPTED_EXIT_REASONS,
);
export const FAULT_EXIT_REASON_SET: ReadonlySet<string> = /* @__PURE__ */ new Set(
  FAULT_EXIT_REASONS,
);

/** 三层停稳降级兜底原因常量。 */
export const UNSETTLED_STOP_FALLBACK_REASONS = /* @__PURE__ */ Object.freeze({
  STOP_FAILED: 'stop_failed',
  STOP_PROOF_INCOMPLETE: 'stop_proof_incomplete',
} as const);

export interface ResolveUnsettledStopReasonInput {
  readonly residualRisk?: string | null;
  readonly stopErrored?: boolean;
}

/**
 * Driver / Sidecar / Store 三层共享停稳未闭环降级原因纯函数：
 * 严格按优先级返回 `residualRisk ?? (stopErrored ? 'stop_failed' : 'stop_proof_incomplete')`。
 * - 具体非空 `residualRisk`（如 `descendants_unverified` / `kill_timeout`）绝对优先；
 * - 仅在存在显式停止调用失败（`stopErrored === true`）且无具体 `residualRisk` 时落 `stop_failed`；
 * - 其余未停稳证据不足场景统一落 `stop_proof_incomplete`。
 */
export function resolveUnsettledStopReason(
  input: ResolveUnsettledStopReasonInput,
): string {
  if (typeof input.residualRisk === 'string') {
    const trimmed = input.residualRisk.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return input.stopErrored === true
    ? UNSETTLED_STOP_FALLBACK_REASONS.STOP_FAILED
    : UNSETTLED_STOP_FALLBACK_REASONS.STOP_PROOF_INCOMPLETE;
}
