// packages/drivers/src/codex-gpt-turn-readback.ts — Codex 线程忙态、连续性核查、AgentItem 归并、回合终稿回读与交互/通知分类纯函数

import {
  sanitizeInteractionToolLabel,
  type DriverRunOutcomePort,
  type InteractionBreakerLimitKind,
  type InteractionSummary,
  type RunLiveness,
} from '@ovsr/protocol';

export interface CodexAgentItemRecord {
  readonly id: string;
  readonly phase: string | null;
  readonly text: string;
}

export interface CodexContinuityCheckResult {
  readonly ok: boolean;
  readonly reason?: 'external_thread_activity';
  readonly detail?: string;
  readonly latestTurnId?: string | null;
}

export interface CodexExtractedTurnOutcome {
  readonly found: boolean;
  readonly status: string | null;
  readonly isActive: boolean;
  readonly finalText: string;
  readonly hasFinalReply: boolean;
  readonly latestTurnId: string | null;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const INDENTED_FENCE_START_RE = /^(?: {4,}| {0,3}\t)[ \t]*(`{3,}|~{3,})/;

/**
 * 裁剪 Codex 终稿边界（默认保持原 `.trim()` 契约，含剥离前导 BOM 等空白与尾部空白）；
 * 仅当首条非空行以 >=4 列缩进（4+ 空格或含 Tab 组合）直接起手围栏（``` 或 ~~~）时保留该行缩进，
 * 防止首行缩进示例围栏在后续扫描/解析前被误升为顶层未闭合围栏并吞没真实尾部动作。
 */
export function trimCodexReportEdges(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) return '';
  const noLeadingBomOrBlank = value
    .replace(/^(?:\uFEFF|[ \t]*\r?\n)+/, '')
    .trimEnd();
  const firstLine = noLeadingBomOrBlank.split(/\r?\n/, 1)[0] ?? '';
  if (INDENTED_FENCE_START_RE.test(firstLine)) {
    return noLeadingBomOrBlank;
  }
  return trimmed;
}

export function nonEmptyReportString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = trimCodexReportEdges(value);
  return normalized.length > 0 ? normalized : null;
}

export function extractThreadObject(raw: unknown): Record<string, unknown> | null {
  const root = asRecord(raw);
  if (!root) return null;
  const nested = asRecord(root['thread']);
  return nested ?? root;
}

export function extractThreadIdFromPayload(raw: unknown): string | null {
  const root = asRecord(raw);
  if (!root) return null;
  const nested = asRecord(root['thread']);
  return (
    nonEmptyString(nested?.['id']) ??
    nonEmptyString(nested?.['threadId']) ??
    nonEmptyString(root['threadId']) ??
    nonEmptyString(root['id'])
  );
}

export function extractActiveTurnId(raw: unknown): string | null {
  const thread = extractThreadObject(raw);
  if (!thread) return null;
  const direct = nonEmptyString(thread['activeTurnId']) ?? nonEmptyString(thread['active_turn_id']);
  if (direct) return direct;
  if (Array.isArray(thread['turns'])) {
    for (let i = thread['turns'].length - 1; i >= 0; i -= 1) {
      const t = asRecord(thread['turns'][i]);
      if (!t) continue;
      const st = nonEmptyString(t['status']);
      if (st === 'inProgress' || st === 'running' || st === 'active' || st === 'pending') {
        const tid = nonEmptyString(t['id']) ?? nonEmptyString(t['turnId']);
        if (tid) return tid;
      }
    }
  }
  return null;
}

function hasActiveWriterValue(value: unknown): boolean {
  if (value === true) return true;
  if (typeof value === 'string') return value.trim().length > 0;
  return asRecord(value) !== null;
}

function isBusyStatusValue(status: unknown): boolean {
  const st = nonEmptyString(status);
  if (st !== null) {
    return st === 'inProgress' || st === 'running' || st === 'active' || st === 'busy';
  }
  const rec = asRecord(status);
  if (!rec) return false;
  const type = nonEmptyString(rec['type']);
  return type === 'active' || type === 'inProgress' || type === 'running' || type === 'busy';
}

/**
 * 判断 Codex App-Server 响应中的线程是否正忙：
 * - 兼容 activeTurnId / 进行中 turns / busy / hasActiveWriter；
 * - 兼容 Codex App-Server ThreadStatus 对象（status.type === 'active'）与字符串状态；
 * - 兼容顶层 payload.activeWriter 与嵌套 payload.thread.activeWriter。
 */
export function isCodexThreadBusy(raw: unknown): boolean {
  const root = asRecord(raw);
  if (!root) return false;
  const thread = asRecord(root['thread']);
  const candidates = thread ? [root, thread] : [root];

  if (extractActiveTurnId(root) !== null) return true;
  if (thread && nonEmptyString(root['activeTurnId']) !== null) return true;
  if (thread && nonEmptyString(root['active_turn_id']) !== null) return true;

  for (const obj of candidates) {
    if (obj['busy'] === true || obj['hasActiveWriter'] === true) return true;
    if (hasActiveWriterValue(obj['activeWriter']) || hasActiveWriterValue(obj['active_writer'])) {
      return true;
    }
    if (isBusyStatusValue(obj['status'])) return true;
  }
  return false;
}

export function extractTurnsArray(raw: unknown): readonly Record<string, unknown>[] | null {
  const thread = extractThreadObject(raw);
  if (!thread || !Array.isArray(thread['turns'])) return null;
  return thread['turns'].filter((item): item is Record<string, unknown> => asRecord(item) !== null);
}

/**
 * 严格核查线程连续性：
 * - expectedLastTurnId 非空优先：必须存在明确 turns 数组且最后一条轮次 ID 精确相等；
 * - 否则若 expectEmptyThreadHistory === true：必须存在明确 turns 数组且长度为 0（缺数组不能证明为空！）；
 * - 失败返回 external_thread_activity。
 */
export function checkThreadContinuity(
  rawThreadRead: unknown,
  opts: {
    readonly expectedLastTurnId?: string | null;
    readonly expectEmptyThreadHistory?: boolean;
  },
): CodexContinuityCheckResult {
  const expected = nonEmptyString(opts.expectedLastTurnId);
  const expectEmpty = opts.expectEmptyThreadHistory === true;
  if (!expected && !expectEmpty) {
    return { ok: true };
  }

  const turns = extractTurnsArray(rawThreadRead);
  if (turns === null) {
    return {
      ok: false,
      reason: 'external_thread_activity',
      detail: 'thread/read 缺少显式 turns 数组，无法证明线程连续性。',
      latestTurnId: null,
    };
  }

  const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
  const latestTurnId = lastTurn
    ? (nonEmptyString(lastTurn['id']) ?? nonEmptyString(lastTurn['turnId']))
    : null;

  if (expected) {
    if (latestTurnId !== expected) {
      return {
        ok: false,
        reason: 'external_thread_activity',
        detail: `线程最新轮次（${latestTurnId ?? 'none'}）与预期 expectedLastTurnId（${expected}）不符。`,
        latestTurnId,
      };
    }
    return { ok: true, latestTurnId };
  }

  if (turns.length > 0) {
    return {
      ok: false,
      reason: 'external_thread_activity',
      detail: `预期空线程历史，但检测到 ${turns.length} 条历史轮次（latest=${latestTurnId ?? 'unknown'}）。`,
      latestTurnId,
    };
  }
  return { ok: true, latestTurnId: null };
}

function extractTextFromAgentItem(item: Record<string, unknown>): string {
  if (typeof item['text'] === 'string') return item['text'];
  if (typeof item['outputText'] === 'string') return item['outputText'];
  if (Array.isArray(item['content'])) {
    const parts: string[] = [];
    for (const block of item['content']) {
      const rec = asRecord(block);
      if (!rec) continue;
      if (typeof rec['text'] === 'string') {
        parts.push(rec['text']);
      }
    }
    return parts.join('');
  }
  const msg = asRecord(item['message']);
  if (msg) {
    return extractTextFromAgentItem(msg);
  }
  return '';
}

export function isAgentMessageItem(item: Record<string, unknown>): boolean {
  const type = nonEmptyString(item['type'])?.toLowerCase() ?? '';
  const role = nonEmptyString(item['role'])?.toLowerCase() ?? '';
  if (type === 'agentmessage' || type === 'agent_message' || type === 'assistant_message') {
    return true;
  }
  if (type === 'message' && (role === 'assistant' || role === 'agent' || role === '')) {
    return true;
  }
  if (type === '' && (role === 'assistant' || role === 'agent')) {
    return true;
  }
  return false;
}

export function parseAgentItemRecord(
  rawItem: unknown,
  fallbackId: string,
): CodexAgentItemRecord | null {
  const rec = asRecord(rawItem);
  if (!rec || !isAgentMessageItem(rec)) return null;
  const id = nonEmptyString(rec['id']) ?? nonEmptyString(rec['itemId']) ?? fallbackId;
  const phase = nonEmptyString(rec['phase']);
  const text = extractTextFromAgentItem(rec);
  return { id, phase, text };
}

function isFinalAnswerPhase(phase: string | null): boolean {
  return phase === 'final_answer' || phase === 'finalAnswer';
}

/**
 * 按同 item.id 归并连续更新：
 * 1. 拒绝空正文覆写已有非空文本；
 * 2. 拒绝将已确认的 final_answer / finalAnswer 阶段降级为 null 或 commentary；
 * 3. 同阶段非空终稿采用最新快照（绝不做长度优先，防止保留被合法精简替代的旧终稿）；
 * 4. 避免将旧 commentary 正文与新 final_answer 阶段错误拼接。
 */
export function mergeCodexAgentItem(
  prev: CodexAgentItemRecord,
  next: CodexAgentItemRecord,
): CodexAgentItemRecord {
  const prevIsFinal = isFinalAnswerPhase(prev.phase);
  const nextIsFinal = isFinalAnswerPhase(next.phase);
  const nextHasText = next.text.trim().length > 0;

  if (prevIsFinal) {
    if (nextIsFinal) {
      return nextHasText ? { id: next.id, phase: next.phase, text: next.text } : prev;
    }
    if (next.phase === null) {
      return nextHasText ? { id: prev.id, phase: prev.phase, text: next.text } : prev;
    }
    return prev;
  }

  if (nextIsFinal) {
    if (nextHasText) {
      return { id: next.id, phase: next.phase, text: next.text };
    }
    // 仅当旧项未声明非终稿阶段（phase === null）时才可承接旧正文；旧 commentary 严禁冒充终稿
    if (prev.phase === null) {
      return { id: next.id, phase: next.phase, text: prev.text };
    }
    return { id: next.id, phase: next.phase, text: '' };
  }

  if (prev.phase === next.phase) {
    return nextHasText ? { id: next.id, phase: next.phase, text: next.text } : prev;
  }
  if (next.phase === null) {
    return nextHasText ? { id: prev.id, phase: prev.phase, text: next.text } : prev;
  }
  if (prev.phase === null) {
    return { id: next.id, phase: next.phase, text: nextHasText ? next.text : prev.text };
  }
  return { id: next.id, phase: next.phase, text: nextHasText ? next.text : '' };
}

/**
 * 终稿按 agent item ID 规则归并：
 * - 若存在任意带 phase 的 agent item，只收 phase === 'final_answer' | 'finalAnswer'；仅 commentary 不算终稿；
 * - 无 phase 时才使用普通消息正文或 fallbackOutputText。
 */
export function collectCodexFinalReport(
  items: readonly CodexAgentItemRecord[],
  fallbackOutputText?: string | null,
): string {
  const deduped = new Map<string, CodexAgentItemRecord>();
  for (const item of items) {
    const prev = deduped.get(item.id);
    deduped.set(item.id, prev ? mergeCodexAgentItem(prev, item) : item);
  }
  const ordered = [...deduped.values()];

  const hasAnyPhase = ordered.some((item) => item.phase !== null);
  if (hasAnyPhase) {
    const finals = ordered
      .filter((item) => isFinalAnswerPhase(item.phase))
      .map((item) => trimCodexReportEdges(item.text))
      .filter((t) => t.length > 0);
    return trimCodexReportEdges(finals.join('\n\n'));
  }

  const texts = ordered
    .map((item) => trimCodexReportEdges(item.text))
    .filter((t) => t.length > 0);
  if (texts.length > 0) {
    return trimCodexReportEdges(texts.join('\n\n'));
  }
  return nonEmptyReportString(fallbackOutputText) ?? '';
}

export function extractTurnOutcomeFromThread(
  rawThreadRead: unknown,
  targetTurnId: string,
): CodexExtractedTurnOutcome {
  const turns = extractTurnsArray(rawThreadRead) ?? [];
  const activeTurnId = extractActiveTurnId(rawThreadRead);
  const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
  const latestTurnId = lastTurn
    ? (nonEmptyString(lastTurn['id']) ?? nonEmptyString(lastTurn['turnId']))
    : null;

  const target = turns.find(
    (t) => (nonEmptyString(t['id']) ?? nonEmptyString(t['turnId'])) === targetTurnId,
  );
  if (!target) {
    if (activeTurnId === targetTurnId) {
      return {
        found: true,
        status: 'inProgress',
        isActive: true,
        finalText: '',
        hasFinalReply: false,
        latestTurnId,
      };
    }
    return {
      found: false,
      status: null,
      isActive: false,
      finalText: '',
      hasFinalReply: false,
      latestTurnId,
    };
  }

  const rawStatus = nonEmptyString(target['status']);
  const normalizedRawStatus = rawStatus?.toLowerCase() ?? null;
  const isActive =
    activeTurnId === targetTurnId ||
    normalizedRawStatus === 'inprogress' ||
    normalizedRawStatus === 'running' ||
    normalizedRawStatus === 'active' ||
    normalizedRawStatus === 'pending';

  const items: CodexAgentItemRecord[] = [];
  if (Array.isArray(target['items'])) {
    target['items'].forEach((rawItem, idx) => {
      const parsed = parseAgentItemRecord(rawItem, `turn-item-${idx}`);
      if (parsed) items.push(parsed);
    });
  }
  const fallbackText =
    nonEmptyReportString(target['outputText']) ?? nonEmptyReportString(target['finalText']) ?? null;
  const finalText = collectCodexFinalReport(items, fallbackText);

  return {
    found: true,
    // 缺失远端状态不得凭非空正文自行推断 completed，统一保持 unknown 防误释放占位
    status: isActive ? 'inProgress' : (rawStatus ?? 'unknown'),
    isActive,
    finalText,
    hasFinalReply: finalText.length > 0,
    latestTurnId,
  };
}

/** 提取 Codex thread/read 载荷中的 thread.status.type（如 active / idle），供临时轮与持久轮观测 remoteState。 */
export function extractCodexThreadStatusType(raw: unknown): string | null {
  const thread = extractThreadObject(raw);
  const root = asRecord(raw);
  for (const src of [thread, root]) {
    if (!src) continue;
    const status = src['status'];
    const direct = nonEmptyString(status);
    if (direct) return direct;
    const statusObj = asRecord(status);
    const nested = nonEmptyString(statusObj?.['type']) ?? nonEmptyString(statusObj?.['state']);
    if (nested) return nested;
  }
  return null;
}

export function isCodexInteractiveMethod(method: string): boolean {
  const lower = method.toLowerCase();
  return (
    lower.includes('approval') ||
    lower.includes('userinput') ||
    lower.includes('user_input') ||
    lower.includes('permission') ||
    lower.includes('elicitation') ||
    lower.includes('confirm')
  );
}

export interface CodexInteractionClassification {
  readonly safeTool: string;
  readonly isWriteDenial: boolean;
}

const CODEX_WRITE_METHOD_RE =
  /(?:filechange|file_change|apply_patch|applypatch|patch_file|file_edit|fileedit|write_file|writefile|edit_file|editfile|delete_file|deletefile|\/patch(?:\/|$))/;
const CODEX_NON_WRITE_METHOD_RE =
  /(?:commandexecution|command_execution|execcommand|exec_command|userinput|user_input|elicitation|shell|terminal)/;
const CODEX_WRITE_PARAM_TOKEN_RE =
  /^(?:filechange|file_change|apply_patch|applypatch|patch|edit|write|delete|move|write_file|edit_file|delete_file|patch_file)$/;

/**
 * 在丢弃 req.method 前按结构化方法名与参数精确区分 Codex 写类拒收与非写类拒收：
 * - fileChange / apply_patch / patch / edit / write 审批归入写类（writeDenied）；
 * - commandExecution / execCommand / userInput / elicitation 审批严禁误计为 writeDenied。
 */
export function classifyCodexInteractionRequest(
  method: string,
  rawParams?: unknown,
): CodexInteractionClassification {
  const safeTool = sanitizeInteractionToolLabel(method);
  const lowerMethod = method.toLowerCase();

  if (CODEX_WRITE_METHOD_RE.test(lowerMethod)) {
    return { safeTool, isWriteDenial: true };
  }
  if (CODEX_NON_WRITE_METHOD_RE.test(lowerMethod)) {
    return { safeTool, isWriteDenial: false };
  }

  const params = asRecord(rawParams);
  if (params) {
    const item = asRecord(params['item']);
    const tokens = [
      nonEmptyString(item?.['type']),
      nonEmptyString(item?.['kind']),
      nonEmptyString(item?.['toolName']),
      nonEmptyString(item?.['name']),
      nonEmptyString(params['type']),
      nonEmptyString(params['kind']),
      nonEmptyString(params['approvalType']),
      nonEmptyString(params['toolName']),
      nonEmptyString(params['tool']),
    ]
      .filter((v): v is string => v !== null)
      .map((v) => v.toLowerCase());

    for (const token of tokens) {
      if (CODEX_NON_WRITE_METHOD_RE.test(token)) {
        return { safeTool, isWriteDenial: false };
      }
      if (CODEX_WRITE_PARAM_TOKEN_RE.test(token) || CODEX_WRITE_METHOD_RE.test(token)) {
        return { safeTool, isWriteDenial: true };
      }
    }
  }

  return { safeTool, isWriteDenial: false };
}

const DECLINED_OR_FAILED_ITEM_STATUSES = new Set([
  'declined',
  'denied',
  'rejected',
  'failed',
  'error',
  'cancelled',
  'canceled',
  'aborted',
  'blocked',
  'interrupted',
]);

const COMPLETED_ITEM_STATUSES = new Set(['completed', 'succeeded', 'ok', 'done']);

/** Codex App-Server v2 已知可执行工具/命令 ThreadItem 类型白名单（去除分隔符并小写比对）。 */
const EXECUTABLE_CODEX_TOOL_ITEM_TYPES = new Set([
  'commandexecution',
  'filechange',
  'mcptoolcall',
  'dynamictoolcall',
  'collabagenttoolcall',
  'websearch',
  'imageview',
  'toolcall',
  'functioncall',
  'localshellcall',
  'shellcommand',
]);

function hasCodexItemError(itemRec: Record<string, unknown>): boolean {
  if (itemRec['isError'] === true) return true;
  const err = itemRec['error'];
  if (err === undefined || err === null || err === false) return false;
  if (typeof err === 'string') return err.trim().length > 0;
  return true;
}

function isCodexExecutableToolItem(itemRec: Record<string, unknown>): boolean {
  if (isAgentMessageItem(itemRec)) return false;
  const rawType = (nonEmptyString(itemRec['type']) ?? '').toLowerCase();
  if (rawType.length > 0) {
    const compact = rawType.replace(/[-_\s]/g, '');
    return EXECUTABLE_CODEX_TOOL_ITEM_TYPES.has(compact);
  }
  const hasToolIdentity =
    nonEmptyString(itemRec['toolName']) !== null ||
    nonEmptyString(itemRec['command']) !== null ||
    nonEmptyString(itemRec['callId']) !== null;
  const hasId =
    nonEmptyString(itemRec['id']) !== null || nonEmptyString(itemRec['itemId']) !== null;
  return hasToolIdentity && hasId;
}

export interface CodexNotificationActivityClassification {
  readonly countsAsActivity: boolean;
  readonly resetsInteractionDenials: boolean;
  readonly activityLabel: string | null;
  readonly livenessPhase?: string;
  readonly livenessKind?: string;
}

/**
 * 分类 Codex 轮内通知的活性进展与熔断复位属性：
 * - 拒收/失败/取消/审批中通知与非 agentMessage 的 item/started 均不算有效进展；
 * - 流式 delta / agentMessage / turn/progress / 无状态 item/completed 仅刷新活性与活跃度，严禁清零连续拒收计数；
 * - 仅具备明确成功状态（COMPLETED_ITEM_STATUSES）、无真实错误（允许官方协议中成功的 error: null）且命中可执行工具白名单的 item/completed / item/updated 才允许清零连续拒收计数。
 */
export function classifyCodexNotificationActivity(
  method: string,
  params: Readonly<Record<string, unknown>>,
  parsedAgentItem: CodexAgentItemRecord | null,
): CodexNotificationActivityClassification {
  const itemRec = asRecord(params['item']) ?? params;
  const rawStatus = (nonEmptyString(itemRec['status']) ?? nonEmptyString(params['status']) ?? '').toLowerCase();
  const rawType = (nonEmptyString(itemRec['type']) ?? nonEmptyString(params['type']) ?? '').toLowerCase();
  const lowerMethod = method.toLowerCase();

  const isDeclinedOrFailed =
    DECLINED_OR_FAILED_ITEM_STATUSES.has(rawStatus) ||
    hasCodexItemError(itemRec) ||
    itemRec['declined'] === true ||
    itemRec['rejected'] === true ||
    itemRec['denied'] === true ||
    lowerMethod.includes('declin') ||
    lowerMethod.includes('reject') ||
    lowerMethod.includes('fail') ||
    lowerMethod.includes('cancel') ||
    lowerMethod.includes('abort');

  const isInteractive =
    isCodexInteractiveMethod(method) ||
    isCodexInteractiveMethod(rawType) ||
    rawStatus.includes('approval') ||
    rawStatus.includes('permission') ||
    rawStatus.includes('pending') ||
    rawStatus.includes('waiting');

  if (isDeclinedOrFailed || isInteractive) {
    return { countsAsActivity: false, resetsInteractionDenials: false, activityLabel: null };
  }

  if (method === 'agent/message') {
    return {
      countsAsActivity: true,
      resetsInteractionDenials: false,
      activityLabel: 'streaming',
      livenessPhase: 'streaming',
      livenessKind: method,
    };
  }
  if (method === 'item/completed' || method === 'item/updated') {
    if (parsedAgentItem !== null) {
      return {
        countsAsActivity: true,
        resetsInteractionDenials: false,
        activityLabel: 'streaming',
        livenessPhase: 'streaming',
        livenessKind: method,
      };
    }
    if (COMPLETED_ITEM_STATUSES.has(rawStatus)) {
      const canReset = isCodexExecutableToolItem(itemRec);
      return {
        countsAsActivity: true,
        resetsInteractionDenials: canReset,
        activityLabel: canReset ? 'codex_tool' : 'codex_item',
        livenessPhase: canReset ? 'tool' : 'streaming',
        livenessKind: method,
      };
    }
    if (method === 'item/completed' && rawStatus.length === 0) {
      return {
        countsAsActivity: true,
        resetsInteractionDenials: false,
        activityLabel: 'codex_item',
        livenessPhase: 'streaming',
        livenessKind: method,
      };
    }
    return { countsAsActivity: false, resetsInteractionDenials: false, activityLabel: null };
  }
  if (method === 'item/started') {
    if (isAgentMessageItem(itemRec)) {
      return {
        countsAsActivity: true,
        resetsInteractionDenials: false,
        activityLabel: 'item/started',
        livenessPhase: 'streaming',
        livenessKind: method,
      };
    }
    return { countsAsActivity: false, resetsInteractionDenials: false, activityLabel: null };
  }
  if (method === 'turn/started') {
    return {
      countsAsActivity: true,
      resetsInteractionDenials: false,
      activityLabel: 'turn/started',
      livenessPhase: 'started',
      livenessKind: method,
    };
  }
  if (
    method === 'turn/progress' ||
    method.startsWith('agent/') ||
    method.endsWith('/delta') ||
    method.endsWith('Delta')
  ) {
    const isThinking = lowerMethod.includes('reason') || lowerMethod.includes('thought');
    return {
      countsAsActivity: true,
      resetsInteractionDenials: false,
      activityLabel: isThinking ? 'thinking' : 'streaming',
      livenessPhase: isThinking ? 'thinking' : 'streaming',
      livenessKind: method,
    };
  }
  return { countsAsActivity: false, resetsInteractionDenials: false, activityLabel: null };
}

/** 构造 Codex 交互拒收熔断且已投递无终帧时的 unknown 留锁终态（绝不退款、绝不伪造取消，保留安全方法名与 InteractionSummary）。 */
export function buildCodexInteractionLimitOutcome(params: {
  readonly summary: InteractionSummary;
  readonly limitKind: InteractionBreakerLimitKind;
  readonly maxConsecutive: number;
  readonly maxTotal: number;
  readonly bindingPatch: Readonly<Record<string, unknown>>;
  readonly liveness?: RunLiveness;
}): DriverRunOutcomePort {
  const toolPart = params.summary.lastDeniedTool ? `（${params.summary.lastDeniedTool}）` : '';
  const diag =
    params.limitKind === 'total'
      ? `Codex 累计触发 ${params.summary.totalDenied} 次未授权交互审批被拒${toolPart}（累计上限 ${params.maxTotal}），已投递轮次未收到终帧，保留占位待核实。`
      : `Codex 连续触发 ${params.summary.consecutiveDenied} 次未授权交互审批被拒${toolPart}（连续上限 ${params.maxConsecutive}），已投递轮次未收到终帧，保留占位待核实。`;
  return {
    status: 'unknown',
    reason: 'interaction_unavailable',
    message: diag,
    bindingPatch: params.bindingPatch,
    result: {
      originalStatus: 'blocked',
      originalReason: 'interaction_unavailable',
      diagnosticMessage: diag,
      interaction: params.summary,
      ...(params.liveness ? { liveness: params.liveness } : {}),
    },
  };
}
