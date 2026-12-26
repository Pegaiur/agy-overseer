// packages/drivers/src/codex-gpt-turn-readback.ts — Codex 线程忙态判定、连续性核查、AgentItem 归并与回合终稿回读纯函数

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
      .map((item) => item.text.trim())
      .filter((t) => t.length > 0);
    return finals.join('\n\n').trim();
  }

  const texts = ordered
    .map((item) => item.text.trim())
    .filter((t) => t.length > 0);
  if (texts.length > 0) {
    return texts.join('\n\n').trim();
  }
  return nonEmptyString(fallbackOutputText) ?? '';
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
    nonEmptyString(target['outputText']) ?? nonEmptyString(target['finalText']) ?? null;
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
