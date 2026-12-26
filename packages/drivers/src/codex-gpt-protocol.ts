// packages/drivers/src/codex-gpt-protocol.ts — Codex App-Server 纯协议辅助（11 保留键过滤、连续性核查、终稿去重与离线对账提取）

import type { DeliveredContextMetadata, DriverRunOutcomePort } from '@ovsr/protocol';
import { foldPathKey, normalizeWinPath } from '@ovsr/platform';
import { buildDeliveredMetaBindingPatch } from './acp-lifecycle-helpers.ts';
import { truncateUtf8Safe } from './worktree-diff-parse.ts';

export const CODEX_DEFAULT_RPC_TIMEOUT_MS = 20_000;
export const CODEX_DEFAULT_SILENCE_WINDOW_MS = 900_000;
export const CODEX_DEFAULT_MAX_SILENCE_EXTENSIONS = 1;
export const CODEX_DEFAULT_HARD_TIMEOUT_MS = 7_200_000;
export const CODEX_DEFAULT_RECONCILE_BUDGET_MS = 15_000;
export const CODEX_DEFAULT_ARCHIVE_BUDGET_MS = 8_000;
export const CODEX_RECONCILE_EXCERPT_MAX_BYTES = 4_096;
export const CODEX_PREVIEW_MAX_CHARS = 180;
export const CODEX_DEFAULT_MAX_CONSECUTIVE_INTERACTION_DENIALS = 8;

/** currentBinding() 从 sessionMeta 透传时必须严格过滤的全部 11 个保留键。 */
export const CODEX_RESERVED_BINDING_KEYS: ReadonlySet<string> = new Set([
  'sessionKey',
  'threadId',
  'turnId',
  'ephemeral',
  'requested',
  'observed',
  'model',
  'reasoningEffort',
  'desktopProjectId',
  'deliveredSourceRunId',
  'deliveredSourceMode',
]);

/** 额外禁止经 sessionMeta 早写泄漏的投递记账键（与 11 保留键一并屏蔽）。 */
const EXTRA_DELIVERY_META_FILTER_KEYS: ReadonlySet<string> = new Set([
  'deliveredReplyPostIds',
  'deliveredEntryPaths',
]);

export interface CodexObservedState {
  model?: string | null;
  effort?: string | null;
  sandbox?: string | null;
  approvalPolicy?: string | null;
  approvalsReviewer?: string | null;
}

export interface CodexBindingState {
  readonly sessionMeta?: Readonly<Record<string, unknown>>;
  readonly sessionKey?: string;
  readonly threadId: string | null;
  readonly turnId: string | null;
  readonly ephemeral: boolean;
  readonly requestedModel: string | null;
  readonly requestedEffort: string | null;
  readonly observed: CodexObservedState;
  readonly desktopProjectId: string | null;
  readonly pendingDeliveryMeta?: DeliveredContextMetadata;
  readonly deliveredSourceRunId?: string;
  readonly deliveredSourceMode?: 'default' | 'changes';
}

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

/** 透传非 undefined 的 sessionMeta 字段，严格过滤全部 11 个保留键及投递记账键。 */
export function filterCodexSessionMeta(
  sessionMeta: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  if (!sessionMeta || typeof sessionMeta !== 'object') return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(sessionMeta)) {
    if (value === undefined) continue;
    if (CODEX_RESERVED_BINDING_KEYS.has(key) || EXTRA_DELIVERY_META_FILTER_KEYS.has(key)) continue;
    out[key] = value;
  }
  return out;
}

/**
 * 构造 Codex currentBinding(includeTurn)：
 * - 透传 sessionMeta 非 undefined 字段并严格过滤全部 11 保留键；
 * - requested 取执行快照，observed 仅取服务端观测（显式 null 清除旧值，未观测省略）；
 * - deliveredSourceRunId/Mode 仅在 includeTurn && turnId && deliveredSourceRunId 时出现。
 */
export function buildCodexCurrentBinding(
  state: CodexBindingState,
  includeTurn: boolean,
): Record<string, unknown> {
  const binding = filterCodexSessionMeta(state.sessionMeta);

  if (nonEmptyString(state.sessionKey)) {
    binding['sessionKey'] = state.sessionKey!.trim();
  }
  if (nonEmptyString(state.threadId)) {
    binding['threadId'] = state.threadId!.trim();
  }
  if (includeTurn && nonEmptyString(state.turnId)) {
    binding['turnId'] = state.turnId!.trim();
  }
  binding['ephemeral'] = state.ephemeral;
  binding['requested'] = {
    model: state.requestedModel,
    effort: state.requestedEffort,
  };

  const obsOut: Record<string, string | null> = {};
  if (state.observed.model !== undefined) obsOut['model'] = state.observed.model;
  if (state.observed.effort !== undefined) obsOut['effort'] = state.observed.effort;
  if (state.observed.sandbox !== undefined) obsOut['sandbox'] = state.observed.sandbox;
  if (state.observed.approvalPolicy !== undefined) {
    obsOut['approvalPolicy'] = state.observed.approvalPolicy;
  }
  if (state.observed.approvalsReviewer !== undefined) {
    obsOut['approvalsReviewer'] = state.observed.approvalsReviewer;
  }
  binding['observed'] = obsOut;

  if (state.observed.model !== undefined) {
    binding['model'] = state.observed.model;
  }
  if (state.observed.effort !== undefined) {
    binding['reasoningEffort'] = state.observed.effort;
  }
  if (nonEmptyString(state.desktopProjectId)) {
    binding['desktopProjectId'] = state.desktopProjectId!.trim();
  }

  if (includeTurn && nonEmptyString(state.turnId)) {
    const metaPatch = buildDeliveredMetaBindingPatch(state.pendingDeliveryMeta);
    if (metaPatch) {
      Object.assign(binding, metaPatch);
    }
    if (!binding['deliveredSourceRunId'] && nonEmptyString(state.deliveredSourceRunId)) {
      binding['deliveredSourceRunId'] = state.deliveredSourceRunId!.trim();
      if (state.deliveredSourceMode === 'default' || state.deliveredSourceMode === 'changes') {
        binding['deliveredSourceMode'] = state.deliveredSourceMode;
      }
    }
  }

  return binding;
}

/** 从服务端 thread/start、thread/resume、thread/read 响应更新 observed 配置（未观测省略，显式 null 清除旧值）。 */
export function mergeCodexObservedFromPayload(
  target: CodexObservedState,
  rawPayload: unknown,
): void {
  const root = asRecord(rawPayload);
  if (!root) return;
  const thread = asRecord(root['thread']) ?? root;
  const config = asRecord(thread['config']) ?? asRecord(root['config']);

  const readField = (
    keys: readonly string[],
    sources: readonly (Record<string, unknown> | null)[],
  ): string | null | undefined => {
    for (const src of sources) {
      if (!src) continue;
      for (const k of keys) {
        if (!Object.prototype.hasOwnProperty.call(src, k)) continue;
        const val = src[k];
        if (val === null) return null;
        const s = nonEmptyString(val);
        if (s !== null) return s;
      }
    }
    return undefined;
  };

  const sources = [thread, root, config];
  const model = readField(['model'], sources);
  if (model !== undefined) target.model = model;

  const effort = readField(
    ['reasoningEffort', 'effort', 'model_reasoning_effort', 'reasoning_effort'],
    sources,
  );
  if (effort !== undefined) target.effort = effort;

  const sandbox = readField(['sandbox', 'sandboxMode'], sources);
  if (sandbox !== undefined) target.sandbox = sandbox;

  const approvalPolicy = readField(['approvalPolicy', 'approval_policy'], sources);
  if (approvalPolicy !== undefined) target.approvalPolicy = approvalPolicy;

  const approvalsReviewer = readField(['approvalsReviewer', 'approvals_reviewer'], sources);
  if (approvalsReviewer !== undefined) target.approvalsReviewer = approvalsReviewer;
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

export function extractExplicitEphemeralFlag(raw: unknown): boolean | undefined {
  const root = asRecord(raw);
  if (!root) return undefined;
  const nested = asRecord(root['thread']);
  if (nested && typeof nested['ephemeral'] === 'boolean') return nested['ephemeral'];
  if (typeof root['ephemeral'] === 'boolean') return root['ephemeral'];
  return undefined;
}

export function extractTurnIdFromStartResponse(raw: unknown): string | null {
  const root = asRecord(raw);
  if (!root) return null;
  const turn = asRecord(root['turn']);
  return nonEmptyString(turn?.['id']) ?? nonEmptyString(root['turnId']);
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

export function isCodexThreadBusy(raw: unknown): boolean {
  const thread = extractThreadObject(raw);
  if (!thread) return false;
  if (extractActiveTurnId(thread) !== null) return true;
  if (thread['busy'] === true || thread['hasActiveWriter'] === true) return true;
  const st = nonEmptyString(thread['status']);
  return st === 'inProgress' || st === 'running' || st === 'active' || st === 'busy';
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
  const latestTurnId = lastTurn ? (nonEmptyString(lastTurn['id']) ?? nonEmptyString(lastTurn['turnId'])) : null;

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

  // expectEmptyThreadHistory === true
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

export interface DesktopProjectCandidate {
  readonly id: string;
  readonly name?: string;
  readonly roots?: readonly string[];
  readonly root?: string;
  readonly rootPath?: string;
  readonly cwd?: string;
  readonly path?: string;
}

function collectCandidateRoots(proj: DesktopProjectCandidate): readonly string[] {
  const roots: string[] = [];
  const add = (raw: string | undefined): void => {
    const cleaned = nonEmptyString(raw);
    if (cleaned && !roots.includes(cleaned)) roots.push(cleaned);
  };
  if (Array.isArray(proj.roots)) {
    for (const r of proj.roots) add(r);
  }
  add(proj.root);
  add(proj.rootPath);
  add(proj.cwd);
  add(proj.path);
  return roots;
}

/**
 * 新持久线程项目匹配优先级：
 * 1. 显式项目名 / ID 匹配（explicitProject）；
 * 2. 精确根目录匹配（遍历项目全部 roots[] / root / rootPath / cwd / path）；
 * 3. 最长祖先根目录匹配（Windows 大小写折叠）；
 * 4. 推导目录名兜底匹配（fallbackProjectName）：仅在前三步均未命中且命中唯一项目时兜底，防跨盘同名误配。
 */
export function matchDesktopProject(
  projects: readonly DesktopProjectCandidate[],
  opts: {
    readonly cwd: string;
    readonly explicitProject?: string | null;
    readonly fallbackProjectName?: string | null;
    readonly platform?: NodeJS.Platform;
  },
): DesktopProjectCandidate | null {
  const platform = opts.platform ?? process.platform;
  const explicit = nonEmptyString(opts.explicitProject);

  if (explicit) {
    const exactByIdOrName = projects.find(
      (p) =>
        p.id === explicit ||
        (typeof p.name === 'string' && p.name.trim().toLowerCase() === explicit.toLowerCase()),
    );
    if (exactByIdOrName) return exactByIdOrName;
  }

  // foldPathKey 已将 Windows 反斜杠统一为 '/' 并执行大小写折叠，祖先判定一律按 '/' 分隔
  const normCwd = foldPathKey(normalizeWinPath(opts.cwd), platform).replace(/\/+$/, '');

  let exactRootMatch: DesktopProjectCandidate | null = null;
  let bestAncestor: { readonly project: DesktopProjectCandidate; readonly len: number } | null = null;

  for (const proj of projects) {
    const candidateRoots = collectCandidateRoots(proj);
    for (const rawRoot of candidateRoots) {
      const normRoot = foldPathKey(normalizeWinPath(rawRoot), platform).replace(/\/+$/, '');
      if (normRoot.length === 0) continue;

      if (normCwd === normRoot) {
        exactRootMatch = proj;
        break;
      }
      if (normCwd.startsWith(`${normRoot}/`)) {
        if (!bestAncestor || normRoot.length > bestAncestor.len) {
          bestAncestor = { project: proj, len: normRoot.length };
        }
      }
    }
    if (exactRootMatch) break;
  }

  if (exactRootMatch) return exactRootMatch;
  if (bestAncestor) return bestAncestor.project;

  const fallbackName = nonEmptyString(opts.fallbackProjectName);
  if (fallbackName) {
    const lowerFallback = fallbackName.toLowerCase();
    const matchedByName = projects.filter(
      (p) =>
        p.id === fallbackName ||
        (typeof p.name === 'string' && p.name.trim().toLowerCase() === lowerFallback),
    );
    if (matchedByName.length === 1) {
      return matchedByName[0]!;
    }
  }

  return null;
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

/**
 * 终稿按 agent item ID 去重合并：
 * - 若存在任意带 phase 的 agent item，只收 phase === 'final_answer' | 'finalAnswer'；仅 commentary 不算终稿；
 * - 无 phase 时才使用普通消息正文或 fallbackOutputText。
 */
export function collectCodexFinalReport(
  items: readonly CodexAgentItemRecord[],
  fallbackOutputText?: string | null,
): string {
  const deduped = new Map<string, CodexAgentItemRecord>();
  for (const item of items) {
    deduped.set(item.id, item);
  }
  const ordered = [...deduped.values()];

  const hasAnyPhase = ordered.some((item) => item.phase !== null);
  if (hasAnyPhase) {
    const finals = ordered
      .filter((item) => item.phase === 'final_answer' || item.phase === 'finalAnswer')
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
  const isActive =
    activeTurnId === targetTurnId ||
    rawStatus === 'inProgress' ||
    rawStatus === 'running' ||
    rawStatus === 'pending';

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
    status: isActive ? 'inProgress' : (rawStatus ?? (finalText.length > 0 ? 'completed' : 'unknown')),
    isActive,
    finalText,
    hasFinalReply: finalText.length > 0,
    latestTurnId,
  };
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

export interface CodexNotificationActivityClassification {
  readonly countsAsActivity: boolean;
  readonly resetsInteractionDenials: boolean;
  readonly activityLabel: string | null;
}

/**
 * 分类 Codex 轮内通知的真实业务进展属性：
 * - 拒收/失败/取消/审批中工具生命周期通知以及非 agentMessage 的 item/started 均不视为真实进展（既不清零连续拒收计数，也不无限续期静默窗）；
 * - 仅真实 agentMessage/流式 delta/非拒收完成项/turn/progress 清零 consecutiveInteractionDenials 并刷新活跃度。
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
    itemRec['error'] !== undefined ||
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
    return { countsAsActivity: true, resetsInteractionDenials: true, activityLabel: 'codex_item' };
  }
  if (method === 'item/completed') {
    if (parsedAgentItem !== null || rawStatus.length === 0 || COMPLETED_ITEM_STATUSES.has(rawStatus)) {
      return { countsAsActivity: true, resetsInteractionDenials: true, activityLabel: 'codex_item' };
    }
    return { countsAsActivity: false, resetsInteractionDenials: false, activityLabel: null };
  }
  if (method === 'item/updated') {
    if (parsedAgentItem !== null || COMPLETED_ITEM_STATUSES.has(rawStatus)) {
      return { countsAsActivity: true, resetsInteractionDenials: true, activityLabel: 'codex_item' };
    }
    return { countsAsActivity: false, resetsInteractionDenials: false, activityLabel: null };
  }
  if (method === 'item/started') {
    if (isAgentMessageItem(itemRec)) {
      return { countsAsActivity: true, resetsInteractionDenials: false, activityLabel: 'item/started' };
    }
    return { countsAsActivity: false, resetsInteractionDenials: false, activityLabel: null };
  }
  if (method === 'turn/started') {
    return { countsAsActivity: true, resetsInteractionDenials: false, activityLabel: 'turn/started' };
  }
  if (
    method === 'turn/progress' ||
    method.startsWith('agent/') ||
    method.endsWith('/delta') ||
    method.endsWith('Delta')
  ) {
    return { countsAsActivity: true, resetsInteractionDenials: true, activityLabel: method };
  }
  return { countsAsActivity: false, resetsInteractionDenials: false, activityLabel: null };
}

/** 提取 Codex 服务端请求/通知参数中的 threadId 与 turnId。 */
export function extractCodexRequestScopeIds(rawParams: unknown): {
  readonly threadId: string | null;
  readonly turnId: string | null;
} {
  const params = asRecord(rawParams) ?? {};
  return {
    threadId: nonEmptyString(params['threadId']) ?? nonEmptyString(asRecord(params['thread'])?.['id']),
    turnId: nonEmptyString(params['turnId']) ?? nonEmptyString(asRecord(params['turn'])?.['id']),
  };
}

/** 构造 Codex 连续交互拒收熔断且已投递无终帧时的 unknown 留锁终态（绝不退款、绝不伪造取消）。 */
export function buildCodexInteractionLimitOutcome(params: {
  readonly consecutiveDenials: number;
  readonly maxDenials: number;
  readonly bindingPatch: Readonly<Record<string, unknown>>;
}): DriverRunOutcomePort {
  const diag = `Codex 连续触发 ${params.consecutiveDenials} 次未授权交互审批被拒（上限 ${params.maxDenials}），已投递轮次未收到终帧，保留占位待核实。`;
  return {
    status: 'unknown',
    reason: 'interaction_unavailable',
    message: diag,
    bindingPatch: params.bindingPatch,
    result: {
      originalStatus: 'blocked',
      originalReason: 'interaction_unavailable',
      diagnosticMessage: diag,
    },
  };
}

export function isCodexActiveWriterError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  const data = (err as { rpcData?: unknown } | null)?.rpcData;
  const dataStr = typeof data === 'string' ? data.toLowerCase() : JSON.stringify(data ?? '').toLowerCase();
  const combined = `${msg} ${dataStr}`;
  return (
    combined.includes('active writer') ||
    combined.includes('active_writer') ||
    combined.includes('thread_busy') ||
    combined.includes('turn_in_progress') ||
    combined.includes('already has an active turn')
  );
}

export function clipReconcileExcerptUtf8(
  text: string,
  maxBytes: number = CODEX_RECONCILE_EXCERPT_MAX_BYTES,
): { readonly excerpt: string; readonly truncated: boolean; readonly preview: string } {
  const trimmed = text.trim();
  const clipped = truncateUtf8Safe(trimmed, maxBytes);
  return {
    excerpt: clipped.text,
    truncated: clipped.truncated,
    preview: trimmed.slice(0, CODEX_PREVIEW_MAX_CHARS),
  };
}

/** 计算 Codex 会话硬截止时刻（取本地 hardTimeoutMs 与外部 context.deadlineAt 较小值）。 */
export function computeCodexHardDeadlineAt(
  nowMs: number,
  hardTimeoutMs: number,
  externalDeadlineAt?: number,
): number {
  const localDeadline = nowMs + hardTimeoutMs;
  if (typeof externalDeadlineAt === 'number' && Number.isFinite(externalDeadlineAt)) {
    return Math.min(localDeadline, externalDeadlineAt);
  }
  return localDeadline;
}

/** 按绝对截止时间裁剪单次 RPC 超时（已过期返回 0，否则返回 [1, rpcTimeoutMs]）。 */
export function remainingCodexRpcTimeoutMs(
  hardDeadlineAt: number,
  nowMs: number,
  rpcTimeoutMs: number,
): number {
  const remaining = hardDeadlineAt - nowMs;
  if (remaining <= 0) return 0;
  return Math.max(1, Math.min(rpcTimeoutMs, Math.floor(remaining)));
}

/** 按可选外部绝对截止时间裁剪单次 RPC 超时（无外部截止时沿用默认 rpcTimeoutMs，已过期返回 0）。 */
export function remainingOptionalCodexRpcTimeoutMs(
  deadlineAt: number | undefined,
  nowMs: number,
  rpcTimeoutMs: number,
): number {
  if (typeof deadlineAt !== 'number' || !Number.isFinite(deadlineAt)) {
    return rpcTimeoutMs;
  }
  return remainingCodexRpcTimeoutMs(deadlineAt, nowMs, rpcTimeoutMs);
}
