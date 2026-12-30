// packages/ui/src/formatters.ts — Case 出点/建议动作/占位解析、状态与时间/字节格式化

import {
  BOARD_EXIT_CLASS_META,
  SUGGESTED_ACTION_LABELS,
  isEphemeralRun,
  isTerminalRunStatus,
  normalizeBoardSuggestedActions,
  resolveExecutionSummary,
  type BoardCaseExitClass,
  type BoardCompactCaseProjection,
  type BoardEmbeddedCaseRun,
  type BoardExitClassMeta,
  type BoardRunProjection,
  type BoardSuggestedAction,
  type BoardWorkerRuntimeState,
  type BoardWorkspaceProjection,
} from '@ovsr/protocol/ui';

const VALID_EXIT_CLASS_SET: ReadonlySet<string> = new Set<BoardCaseExitClass>([
  'converged',
  'needs_ruling',
  'fault',
  'interrupted',
]);

/**
 * 唯一权威停控谓词：仅当 Case 处于 running，或 waiting 且仍有活跃运行（activeRunCount > 0）时允许停止。
 * 严禁回退检查前端缓存尾页 runs（陈旧 running Run 会破坏零活跃禁停契约）。
 */
export function canStopCase(
  caseItem: Pick<BoardCompactCaseProjection, 'state' | 'activeRunCount'>,
): boolean {
  return (
    caseItem.state === 'running' ||
    (caseItem.state === 'waiting' && caseItem.activeRunCount > 0)
  );
}

export interface CaseOccupancySummary {
  readonly unknownRuns: readonly BoardEmbeddedCaseRun[];
  readonly extraUnresolvedIds: readonly string[];
  readonly legacyWriterWorkspaces: readonly BoardWorkspaceProjection[];
  readonly hasOccupancy: boolean;
}

/**
 * 统一解析 Case 未停稳 / 写锁占位核查清单（供 CaseDetailView 与纯单测共享）：
 * - 排除任何处于活跃非终态的 writerRunId（避免误报正在正常写入的 Run）；
 * - 仅纳入归属当前 Case（属于本 Case runs、unresolvedRunIds 或 ownerCaseId === caseId）的遗留写锁，
 *   严禁将共享工作区上其他 Case 的正常写锁误报到只读 Case。
 */
export function resolveCaseOccupancySummary(params: {
  readonly caseId: string;
  readonly unresolvedRunIds: readonly string[];
  readonly caseRuns: readonly BoardEmbeddedCaseRun[];
  readonly caseWorkspaces: readonly BoardWorkspaceProjection[];
  readonly globalRuns?: readonly Pick<BoardRunProjection, 'runId' | 'status'>[];
}): CaseOccupancySummary {
  const activeRunIdSet = new Set<string>();
  if (params.globalRuns) {
    for (const r of params.globalRuns) {
      if (!isTerminalRunStatus(r.status)) activeRunIdSet.add(r.runId);
    }
  }
  const caseRunIdSet = new Set<string>();
  const unknownRuns: BoardEmbeddedCaseRun[] = [];
  const unknownRunIdSet = new Set<string>();
  for (const r of params.caseRuns) {
    caseRunIdSet.add(r.runId);
    if (!isTerminalRunStatus(r.status)) activeRunIdSet.add(r.runId);
    if (r.status === 'unknown' && !r.releasedAt) {
      unknownRuns.push(r);
      unknownRunIdSet.add(r.runId);
    }
  }
  const unresolvedIdSet = new Set(params.unresolvedRunIds);
  const extraUnresolvedIds = params.unresolvedRunIds.filter((id) => !unknownRunIdSet.has(id));
  const legacyWriterWorkspaces = params.caseWorkspaces.filter((w) => {
    const wid = typeof w.writerRunId === 'string' ? w.writerRunId.trim() : '';
    if (wid.length === 0 || activeRunIdSet.has(wid)) return false;
    return caseRunIdSet.has(wid) || unresolvedIdSet.has(wid) || w.ownerCaseId === params.caseId;
  });
  return {
    unknownRuns,
    extraUnresolvedIds,
    legacyWriterWorkspaces,
    hasOccupancy:
      unknownRuns.length > 0 || extraUnresolvedIds.length > 0 || legacyWriterWorkspaces.length > 0,
  };
}

export interface ResolvedCaseExitDisplay {
  readonly exitClass: BoardCaseExitClass;
  readonly meta: BoardExitClassMeta;
  readonly reason: string;
  readonly timePrefix: string;
  readonly isFallback: boolean;
}

/**
 * 解析 Case 展示出点：
 * - running：清除旧出点（返回 null）；
 * - waiting：优先可信结构化 exit.class，缺失或非法（含旧 review_completed/published）保守回退 needs_ruling；
 * - closed：仅具备合法结构化 exit 才展示分类与徽章，时间前缀始终保留「结案」。
 */
export function resolveCaseExitDisplay(
  caseItem: Pick<BoardCompactCaseProjection, 'state' | 'reason' | 'exit'>,
): ResolvedCaseExitDisplay | null {
  if (caseItem.state === 'running') {
    return null;
  }

  const rawExit = caseItem.exit;
  const hasValidExit =
    rawExit !== null &&
    rawExit !== undefined &&
    typeof rawExit === 'object' &&
    typeof rawExit.class === 'string' &&
    VALID_EXIT_CLASS_SET.has(rawExit.class);

  if (hasValidExit) {
    const exitClass = rawExit.class as BoardCaseExitClass;
    const meta = BOARD_EXIT_CLASS_META[exitClass];
    const reason =
      typeof rawExit.reason === 'string' && rawExit.reason.trim().length > 0
        ? rawExit.reason.trim()
        : (caseItem.reason ?? exitClass);
    return {
      exitClass,
      meta,
      reason,
      timePrefix: caseItem.state === 'closed' ? '结案' : meta.timePrefix,
      isFallback: false,
    };
  }

  if (caseItem.state === 'waiting') {
    const meta = BOARD_EXIT_CLASS_META.needs_ruling;
    const reason =
      typeof caseItem.reason === 'string' && caseItem.reason.trim().length > 0
        ? caseItem.reason.trim()
        : 'needs_ruling';
    return {
      exitClass: 'needs_ruling',
      meta,
      reason,
      timePrefix: meta.timePrefix,
      isFallback: true,
    };
  }

  // closed 且无结构化 exit：不伪造分类徽章
  return null;
}

export interface ResolvedSuggestedAction {
  readonly action: BoardSuggestedAction;
  readonly label: string;
}

/** 复用协议唯一归一化函数提取合法建议动作（兼容旧快照 'resume'/'resume:*'/'retry' -> 'step'/'step:*'），按顺序去重最多 3 项。 */
export function extractSuggestedActions(
  caseItem: Pick<BoardCompactCaseProjection, 'state' | 'exit'>,
): readonly ResolvedSuggestedAction[] {
  if (caseItem.state === 'running') return [];
  const normalized = normalizeBoardSuggestedActions(caseItem.exit?.suggestedActions);
  return normalized.map((action) => ({
    action,
    label: SUGGESTED_ACTION_LABELS[action],
  }));
}

/**
 * 提取未停稳占位 unresolvedRunIds：
 * 优先顶层数组（空数组 [] 具有明确清除语义，严禁回退 exit.unresolvedRunIds），
 * 仅顶层非数组时回退 exit.unresolvedRunIds。
 */
export function resolveUnresolvedRunIds(
  caseItem: {
    readonly unresolvedRunIds?: readonly string[] | null;
    readonly exit?: { readonly unresolvedRunIds?: readonly string[] | null } | null;
  },
): readonly string[] {
  const source = Array.isArray(caseItem.unresolvedRunIds)
    ? caseItem.unresolvedRunIds
    : Array.isArray(caseItem.exit?.unresolvedRunIds)
      ? caseItem.exit.unresolvedRunIds
      : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of source) {
    if (typeof id !== 'string') continue;
    const trimmed = id.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function isActiveRun(run: Pick<BoardRunProjection, 'status'>): boolean {
  return !isTerminalRunStatus(run.status);
}

export function formatRunStatusLabel(status: string): string {
  switch (status) {
    case 'starting':
      return '启动中';
    case 'running':
      return '运行中';
    case 'stopping':
      return '停稳中';
    case 'completed':
      return '已完成';
    case 'blocked':
      return '已阻断';
    case 'failed':
      return '已失败';
    case 'cancelled':
      return '已取消';
    case 'unknown':
      return '未停稳';
    default:
      return status;
  }
}

export function formatCaseTemplateLabel(template: string): string {
  switch (template) {
    case 'single':
      return '单次委托';
    case 'consult':
      return '会诊咨询';
    case 'review_loop':
      return '评审闭环';
    case 'salon':
      return '多席沙龙';
    default:
      return template;
  }
}

/** 判定紧凑 Case 投影是否为 V6 持久 Worker（keep: true）。 */
export function isPersistentWorkerCase(
  caseItem: Pick<BoardCompactCaseProjection, 'entityKind' | 'workerMeta'>,
): boolean {
  return caseItem.entityKind === 'worker' && caseItem.workerMeta?.keep === true;
}

/** 判定 V6 持久 Worker 是否处于非退役活跃态（idle / busy / unresolved）。 */
export function isPersistentWorkerActive(
  caseItem: Pick<BoardCompactCaseProjection, 'state' | 'entityKind' | 'workerMeta'>,
): boolean {
  if (!isPersistentWorkerCase(caseItem)) return false;
  const runtimeState = caseItem.workerMeta?.runtimeState;
  if (runtimeState) {
    return runtimeState === 'idle' || runtimeState === 'busy' || runtimeState === 'unresolved';
  }
  return caseItem.state !== 'closed';
}

export function formatWorkerRuntimeStateLabel(runtimeState: BoardWorkerRuntimeState): string {
  switch (runtimeState) {
    case 'idle':
      return '空闲';
    case 'busy':
      return '运行中';
    case 'unresolved':
      return '待核实';
    case 'retired':
      return '已退役';
    default:
      return runtimeState;
  }
}

export function resolveWorkerRuntimeTone(runtimeState: BoardWorkerRuntimeState): string {
  switch (runtimeState) {
    case 'idle':
      return 'ov-tone-green';
    case 'busy':
      return 'ov-tone-info';
    case 'unresolved':
      return 'ov-tone-red';
    case 'retired':
      return 'ov-tone-neutral';
    default:
      return 'ov-tone-neutral';
  }
}

/** 未借入房间时按真实物理运行态给出诚实租约说明（仅物理 idle 才标注房外可用）。 */
export function formatWorkerUnleasedLabel(runtimeState: BoardWorkerRuntimeState): string {
  switch (runtimeState) {
    case 'idle':
      return '房外可用';
    case 'busy':
      return '房外独立运行';
    case 'unresolved':
      return '待核实占位';
    case 'retired':
      return '已退役';
    default:
      return '未借入房间';
  }
}

/**
 * 格式化 V6 策略徽章与历史 V5 模板标签：
 * - V6 持久 Worker -> '持久 Worker'，单发 Worker -> '单次任务'；
 * - V6 协作房间 -> '收集' / '盲审' / '轮转' / '写审闭环'；
 * - 历史 V5 或旧快照回退 formatCaseTemplateLabel 保持向后兼容。
 */
export function formatCasePolicyBadge(
  caseItem: Pick<
    BoardCompactCaseProjection,
    'template' | 'entityKind' | 'policy' | 'blind' | 'workerMeta' | 'blindReviewPending' | 'blockingBlind'
  >,
): string {
  if (caseItem.entityKind === 'worker') {
    return caseItem.workerMeta?.keep ? '持久 Worker' : '单次任务';
  }
  const useV6Policy =
    caseItem.entityKind === 'room' ||
    (caseItem.entityKind === undefined && caseItem.policy !== undefined && caseItem.policy !== null);
  if (useV6Policy) {
    if (caseItem.policy === 'verify_loop') return '写审闭环';
    if (caseItem.policy === 'round_robin') return '轮转';
    if (caseItem.policy === 'gather') {
      const isBlind =
        caseItem.blind === true ||
        caseItem.blindReviewPending === true ||
        caseItem.blockingBlind?.solicitPostId !== null;
      return isBlind ? '盲审' : '收集';
    }
  }
  return formatCaseTemplateLabel(caseItem.template);
}

const EPOCH_MS_STRING_RE = /^\d{11,16}$/;
const MAX_SAFE_DATE_MS = 8_640_000_000_000_000;

/** 解析时间戳字符串为毫秒值，同时兼容 ISO-8601 与 SQLite 历史行输出的纯数字 epoch 毫秒串。 */
export function parseTimestampMs(raw: string | number | null | undefined): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && Math.abs(raw) <= MAX_SAFE_DATE_MS ? raw : Number.NaN;
  }
  if (typeof raw !== 'string') return Number.NaN;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return Number.NaN;
  if (EPOCH_MS_STRING_RE.test(trimmed)) {
    const asNum = Number(trimmed);
    return Number.isFinite(asNum) && Math.abs(asNum) <= MAX_SAFE_DATE_MS ? asNum : Number.NaN;
  }
  return Date.parse(trimmed);
}

export function formatElapsed(
  startedAt: string | null | undefined,
  endedAt: string | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (!startedAt) return '—';
  const startMs = parseTimestampMs(startedAt);
  if (!Number.isFinite(startMs)) return '—';
  const endMs = endedAt ? parseTimestampMs(endedAt) : nowMs;
  const diffSec = Math.max(
    0,
    Math.floor(((Number.isFinite(endMs) ? endMs : nowMs) - startMs) / 1000),
  );
  if (diffSec < 60) return `${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  if (mins < 60) return `${mins}m ${String(secs).padStart(2, '0')}s`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h ${String(remMins).padStart(2, '0')}m`;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 格式化时间戳：当日显示 HH:mm:ss，跨午夜非当日显示 MM-DD HH:mm。 */
export function formatClockOrDate(
  iso: string | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (!iso) return '—';
  const ts = parseTimestampMs(iso);
  if (!Number.isFinite(ts)) return iso;
  const d = new Date(ts);
  const now = new Date(nowMs);
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 格式化完整本地日期时间（YYYY-MM-DD HH:mm:ss），供时间元素 title 悬浮展示。 */
export function formatLocalDateTime(iso: string | null | undefined): string | undefined {
  if (!iso) return undefined;
  const ts = parseTimestampMs(iso);
  if (!Number.isFinite(ts)) return iso;
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function isEphemeralBoardRun(run: BoardRunProjection | BoardEmbeddedCaseRun): boolean {
  return isEphemeralRun(run);
}

/** 收集单次 Run 的可读警告列表（合并 result.warnings 与 execution.warnings 并去重）。 */
export function collectRunWarnings(
  run: Pick<BoardRunProjection, 'result' | 'execution'>,
): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const pushList = (raw: unknown) => {
    if (!Array.isArray(raw)) return;
    for (const item of raw) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (trimmed.length === 0 || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
  };
  pushList(run.result?.['warnings']);
  pushList(run.execution?.['warnings']);
  return out;
}

export function makeUiRequestId(prefix = 'ui'): string {
  const rand =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}-${rand}`;
}

/** 规范化工作区路径或 repoKey（剥离 git-common:/git:/dir: 前缀、统一斜杠、去尾 .git 与斜杠、小写化）用于 projectPath 匹配。 */
export function normalizeProjectPathForMatch(rawPath: string | null | undefined): string {
  if (typeof rawPath !== 'string') return '';
  let text = rawPath.trim();
  if (text.length === 0) return '';
  text = text.replace(/^(?:git-common:|git:|dir:)/i, '');
  text = text.replaceAll('\\', '/').replace(/\/+$/, '');
  text = text.replace(/\/\.git$/i, '').replace(/\/+$/, '');
  return text.toLowerCase();
}

/**
 * 严格按 projectPath 匹配 Workspaces（仅比对 checkoutRoot / repoKey，严禁误用 BoardWorkspaceProjection.id 匹配 projectId）。
 */
export function workspaceMatchesProjectPath(
  ws: Pick<BoardWorkspaceProjection, 'checkoutRoot' | 'repoKey'>,
  projectPath: string | null | undefined,
): boolean {
  const normProject = normalizeProjectPathForMatch(projectPath);
  if (normProject.length === 0) return false;
  const candidates = [
    normalizeProjectPathForMatch(ws.checkoutRoot),
    normalizeProjectPathForMatch(ws.repoKey),
  ];
  return candidates.some(
    (c) => c.length > 0 && (c === normProject || c.startsWith(`${normProject}/`)),
  );
}

export interface RunExecutionSpecs {
  readonly requestedModel: string;
  readonly observedModel: string;
  readonly requestedEffort: string | null;
  readonly observedEffort: string | null;
}

/** 严格分离 Run 的 requested 与 observed 模型/推理档位（基于 @ovsr/protocol 单源 resolveExecutionSummary，observed 缺失如实显示 "—"，绝不以 requested 冒充）。 */
export function resolveRunExecutionSpecs(run: BoardRunProjection): RunExecutionSpecs {
  const summary = resolveExecutionSummary({
    adapter: run.adapter,
    input: run.input,
    execution: run.execution,
    binding: run.binding,
  });
  return {
    requestedModel: summary.requested.model ?? '默认',
    observedModel: summary.observed.model ?? '—',
    requestedEffort: summary.requested.effort,
    observedEffort: summary.observed.effort,
  };
}
