// packages/drivers/src/acp-permission.ts — ACP 窄权限白名单（含 AGY call_mcp_tool 嵌套形态 P0-1）与在途工具级 reject_once 两级分流

import {
  DEFAULT_MAX_CONSECUTIVE_INTERACTION_DENIALS,
  DEFAULT_MAX_TOTAL_INTERACTION_DENIALS,
  InteractionBreaker,
  MAX_INTERACTION_STOP_CAUSE_CHARS,
  MAX_INTERACTION_TOOL_LABEL_CHARS,
  sanitizeInteractionOptionKinds,
  sanitizeInteractionToolLabel,
  type InteractionDiagnostic,
  type PeerToolApprovalRule,
} from '@ovsr/protocol';
import type { PromptWriteState } from './acp-lifecycle-helpers.ts';

export const DEFAULT_MAX_ACP_PERMISSION_DENIALS = DEFAULT_MAX_CONSECUTIVE_INTERACTION_DENIALS;
export const DEFAULT_MAX_TOTAL_ACP_PERMISSION_DENIALS = DEFAULT_MAX_TOTAL_INTERACTION_DENIALS;
export const MAX_PERMISSION_WARNING_LABEL_CHARS = MAX_INTERACTION_TOOL_LABEL_CHARS;

const ACP_WRITE_TOOL_KINDS: ReadonlySet<string> = new Set(['edit', 'delete', 'move', 'write']);
const ACP_STRICT_NON_WRITE_TOOL_KINDS: ReadonlySet<string> = new Set([
  'read', 'search', 'fetch', 'think', 'other',
]);
const ACP_WRITE_TOOL_NAME_RE =
  /(?:^|[./:-])(?:write_file|write_to_file|edit_file|delete_file|remove_file|move_file|rename_file|create_file|patch_file|apply_patch|replace_file_content|multi_replace_file_content|file_write|file_edit|file_delete|file_change|filechange)(?:$|[./:-])/;

/**
 * 精准区分 ACP 写类工具拒收与非写类工具拒收：
 * - 仅依据结构化 kind / name / toolName 判定，严禁检索自由文本 title（避免 `rg apply_patch` 等搜索标题误污染 writeDenied）；
 * - 明确非写类 kind（read/search/fetch/think/other）直接判非写类；`execute` 仅在结构化工具名显式命中写类工具名时判写类。
 */
export function isAcpWriteToolCall(toolCall: Record<string, unknown> | null): boolean {
  if (!toolCall) return false;
  const kind = nonEmptyString(toolCall['kind'])?.toLowerCase();
  if (kind && ACP_WRITE_TOOL_KINDS.has(kind)) return true;
  if (kind && ACP_STRICT_NON_WRITE_TOOL_KINDS.has(kind)) return false;
  const metaObj = isPlainObject(toolCall['_meta']) ? toolCall['_meta'] : null;
  const structuredNames = [
    nonEmptyString(toolCall['name']),
    nonEmptyString(toolCall['toolName']),
    metaObj ? nonEmptyString(metaObj['name']) : null,
    metaObj ? nonEmptyString(metaObj['toolName']) : null,
  ].filter((v): v is string => v !== null);
  return structuredNames.some((n) => ACP_WRITE_TOOL_NAME_RE.test(n.toLowerCase()));
}

const ALLOWED_PEER_SERVER = 'ovsr-peer';
const ALLOWED_PEER_TOOL = 'ask_peer';
const EXPECTED_CANONICAL_PEER_TOOL = `${ALLOWED_PEER_SERVER}/${ALLOWED_PEER_TOOL}`;
const EXPECTED_MCP_PREFIX_PEER_TOOL = `mcp__${ALLOWED_PEER_SERVER}__${ALLOWED_PEER_TOOL}`;
const AGY_CALL_MCP_TOOL_NAME = 'call_mcp_tool';

/** 形态 ①（严格闭合的 AGY call_mcp_tool）严禁写删改类 kind，允许实证 execute。 */
const FORBIDDEN_CALL_MCP_TOOL_KINDS: ReadonlySet<string> = new Set([
  'edit',
  'delete',
  'move',
]);

/** 形态 ②（标准直连 MCP）继续严禁全部写删改与 execute 类 kind。 */
const FORBIDDEN_DIRECT_TOOL_KINDS: ReadonlySet<string> = new Set([
  'edit',
  'delete',
  'move',
  'execute',
]);

const CALL_MCP_TOOL_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'ServerName',
  'ToolName',
  'Arguments',
]);

const INLINE_ASK_ALLOWED_ARG_KEYS: ReadonlySet<string> = new Set([
  'to',
  'question',
  'refs',
]);

/** 私域有界工具调用元数据缓存项（仅用于补全权限请求缺失字段，绝不暴露至 toolEvents 或落库）。 */
export interface AcpToolCallMeta {
  readonly id: string;
  readonly name?: string;
  readonly toolName?: string;
  readonly title?: string;
  readonly serverName?: string;
  readonly kind?: string;
  readonly rawInput?: unknown;
  readonly args?: unknown;
  readonly arguments?: unknown;
  readonly input?: unknown;
  readonly _meta?: unknown;
  /** 同一 toolCallId 在多条通知间若出现关键身份/参数冲突则永久标冲突并拒绝放行。 */
  readonly conflicted?: boolean;
}

export interface MatchNarrowPermissionOptions {
  /** 当传入有效预期会话 ID 时，强校验 params.sessionId 必须存在且完全相等。 */
  readonly expectedSessionId?: string | null;
  /** 可选私域 toolCall 元数据缓存，用于补全仅带 toolCallId 的权限请求。 */
  readonly toolCallMetaById?: ReadonlyMap<string, AcpToolCallMeta>;
}

export interface AcpPermissionDenialTracker {
  consecutiveDenials: number;
  totalDenials: number;
  writeDenied?: number;
  lastDeniedTool?: string;
  lastDeniedAt?: string;
  tripped?: boolean;
  lastDiagnostic?: InteractionDiagnostic;
  lateAfterEndTurnCount?: number;
  stopInProgressCount?: number;
  breaker?: InteractionBreaker;
  readonly warnings: string[];
}

export interface EvaluateAcpPermissionInput {
  readonly params: Readonly<Record<string, unknown>>;
  readonly sessionId: string | null;
  readonly promptWriteState: PromptWriteState;
  readonly firstStopCause: string | null;
  readonly peerToolApproval?: PeerToolApprovalRule;
  readonly injectedMcpServers?: readonly Readonly<Record<string, unknown>>[];
  readonly toolCallMetaById?: ReadonlyMap<string, AcpToolCallMeta>;
  readonly tracker: AcpPermissionDenialTracker;
  readonly maxDenials?: number;
  readonly maxTotalDenials?: number;
}

export type AcpPermissionDecision =
  | { readonly action: 'allow_once'; readonly optionId: string }
  | {
      readonly action: 'reject_once';
      readonly optionId: string;
      readonly warning: string;
      readonly activityLabel: string;
      readonly consecutiveDenials: number;
      readonly totalDenials: number;
    }
  | {
      readonly action: 'cancel_and_stop';
      readonly limitExceeded: boolean;
      readonly limitKind?: 'consecutive' | 'total';
      readonly warning?: string;
      readonly diagnostic?: InteractionDiagnostic;
      readonly message: string;
    };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => deepEqualJson(item, b[idx]));
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const recA = a as Record<string, unknown>;
    const recB = b as Record<string, unknown>;
    const keysA = Object.keys(recA).sort();
    const keysB = Object.keys(recB).sort();
    if (keysA.length !== keysB.length) return false;
    return keysA.every((k, i) => k === keysB[i] && deepEqualJson(recA[k], recB[k]));
  }
  return false;
}

function reconcileScopedMeta(
  innerMeta: unknown,
  outerMeta: unknown,
): { readonly meta: unknown; readonly conflict: boolean } {
  if (innerMeta === undefined) return { meta: outerMeta, conflict: false };
  if (outerMeta === undefined) return { meta: innerMeta, conflict: false };
  if (isPlainObject(innerMeta) && isPlainObject(outerMeta)) {
    const merged: Record<string, unknown> = { ...outerMeta, ...innerMeta };
    for (const key of Object.keys(innerMeta)) {
      if (
        Object.prototype.hasOwnProperty.call(outerMeta, key) &&
        !deepEqualJson(innerMeta[key], outerMeta[key])
      ) {
        return { meta: merged, conflict: true };
      }
    }
    return { meta: merged, conflict: false };
  }
  return { meta: innerMeta, conflict: !deepEqualJson(innerMeta, outerMeta) };
}

/** 更新私域有界 toolCallMetaById 缓存，淘汰顺序与 toolEvents（MAX_TOOL_EVENTS）完全同步；同 ID 或内外层 _meta 冲突即标 conflicted。 */
export function upsertToolCallMeta(
  cache: Map<string, AcpToolCallMeta>,
  update: Readonly<Record<string, unknown>>,
  maxEntries: number,
  outerMeta?: unknown,
): void {
  const id = nonEmptyString(update['toolCallId']) ?? nonEmptyString(update['id']);
  if (!id) return;

  const prev = cache.get(id);
  const incomingName = exactNonEmptyString(update['name']) ?? undefined;
  const incomingToolName = exactNonEmptyString(update['toolName']) ?? undefined;
  const incomingTitle = exactNonEmptyString(update['title']) ?? undefined;
  const incomingServerName = exactNonEmptyString(update['serverName']) ?? undefined;
  const incomingKind = nonEmptyString(update['kind']) ?? undefined;
  const incomingRawInput = update['rawInput'];
  const incomingArgs = update['args'];
  const incomingArguments = update['arguments'];
  const incomingInput = update['input'];
  const scopedMeta = reconcileScopedMeta(update['_meta'], outerMeta);
  const combinedMeta = reconcileScopedMeta(scopedMeta.meta, prev?._meta);

  const hasConflict =
    prev?.conflicted === true ||
    scopedMeta.conflict ||
    combinedMeta.conflict ||
    (prev?.name !== undefined && incomingName !== undefined && prev.name !== incomingName) ||
    (prev?.toolName !== undefined && incomingToolName !== undefined && prev.toolName !== incomingToolName) ||
    (prev?.title !== undefined && incomingTitle !== undefined && prev.title !== incomingTitle) ||
    (prev?.serverName !== undefined && incomingServerName !== undefined && prev.serverName !== incomingServerName) ||
    (prev?.kind !== undefined && incomingKind !== undefined && prev.kind.toLowerCase() !== incomingKind.toLowerCase()) ||
    (prev?.rawInput !== undefined && incomingRawInput !== undefined && !deepEqualJson(prev.rawInput, incomingRawInput)) ||
    (prev?.args !== undefined && incomingArgs !== undefined && !deepEqualJson(prev.args, incomingArgs)) ||
    (prev?.arguments !== undefined && incomingArguments !== undefined && !deepEqualJson(prev.arguments, incomingArguments)) ||
    (prev?.input !== undefined && incomingInput !== undefined && !deepEqualJson(prev.input, incomingInput));

  const next: AcpToolCallMeta = {
    id,
    name: incomingName ?? prev?.name,
    toolName: incomingToolName ?? prev?.toolName,
    title: incomingTitle ?? prev?.title,
    serverName: incomingServerName ?? prev?.serverName,
    kind: incomingKind ?? prev?.kind,
    rawInput: incomingRawInput !== undefined ? incomingRawInput : prev?.rawInput,
    args: incomingArgs !== undefined ? incomingArgs : prev?.args,
    arguments: incomingArguments !== undefined ? incomingArguments : prev?.arguments,
    input: incomingInput !== undefined ? incomingInput : prev?.input,
    _meta: combinedMeta.meta,
    ...(hasConflict ? { conflicted: true } : {}),
  };
  cache.set(id, next);

  const boundedMax = Math.max(1, Math.floor(maxEntries));
  while (cache.size > boundedMax) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
}

const CACHED_TOOL_CALL_FIELDS = [
  'name',
  'toolName',
  'title',
  'serverName',
  'kind',
  'rawInput',
  'args',
  'arguments',
  'input',
  '_meta',
] as const;

/** 结合私域缓存与请求外层 _meta 补全权限请求缺失字段；若任一已缓存或内外层 _meta 字段与请求显式字段冲突则标记 conflict=true。 */
function mergePermissionToolCall(
  rawToolCall: Record<string, unknown> | null,
  cache: ReadonlyMap<string, AcpToolCallMeta> | undefined,
  outerMeta?: unknown,
): { readonly toolCall: Record<string, unknown>; readonly conflict: boolean } | null {
  if (!rawToolCall) return null;
  const reqScopedMeta = reconcileScopedMeta(rawToolCall['_meta'], outerMeta);
  const effectiveReq: Record<string, unknown> =
    reqScopedMeta.meta !== undefined ? { ...rawToolCall, _meta: reqScopedMeta.meta } : { ...rawToolCall };

  if (!cache || cache.size === 0) {
    return { toolCall: effectiveReq, conflict: reqScopedMeta.conflict };
  }
  const id = nonEmptyString(effectiveReq['toolCallId']) ?? nonEmptyString(effectiveReq['id']);
  if (!id) return { toolCall: effectiveReq, conflict: reqScopedMeta.conflict };
  const cached = cache.get(id);
  if (!cached) return { toolCall: effectiveReq, conflict: reqScopedMeta.conflict };

  let conflict = reqScopedMeta.conflict || cached.conflicted === true;
  const merged: Record<string, unknown> = { ...effectiveReq };
  for (const field of CACHED_TOOL_CALL_FIELDS) {
    const cachedVal = cached[field];
    if (cachedVal === undefined) continue;
    const reqVal = effectiveReq[field];
    if (field === '_meta') {
      const mergedMeta = reconcileScopedMeta(reqVal, cachedVal);
      if (mergedMeta.conflict) conflict = true;
      if (mergedMeta.meta !== undefined) merged['_meta'] = mergedMeta.meta;
      continue;
    }
    if (reqVal === undefined) {
      merged[field] = cachedVal;
    } else if (field === 'kind') {
      const a = nonEmptyString(cachedVal)?.toLowerCase();
      const b = nonEmptyString(reqVal)?.toLowerCase();
      if (a !== b) conflict = true;
    } else if (!deepEqualJson(cachedVal, reqVal)) {
      conflict = true;
    }
  }
  return { toolCall: merged, conflict };
}

/** 核验实际传入 session/new 或 session/resume 的 mcpServers 是否有效注入了 ovsr-peer 服务。 */
export function hasInjectedPeerMcpServer(
  mcpServers: readonly Readonly<Record<string, unknown>>[] | undefined,
): boolean {
  if (!Array.isArray(mcpServers) || mcpServers.length === 0) return false;
  return mcpServers.some((srv) => {
    if (!isPlainObject(srv)) return false;
    const name = srv['name'] ?? srv['id'] ?? srv['serverName'];
    return name === ALLOWED_PEER_SERVER;
  });
}

function isValidInlineAskArgs(
  rawArgs: unknown,
  allowedTargets: readonly string[],
): boolean {
  if (!isPlainObject(rawArgs)) return false;
  for (const key of Object.keys(rawArgs)) {
    if (!INLINE_ASK_ALLOWED_ARG_KEYS.has(key)) return false;
  }
  const to = rawArgs['to'];
  if (typeof to !== 'string' || to.length === 0 || to.length > 64 || !allowedTargets.includes(to)) {
    return false;
  }
  const question = rawArgs['question'];
  if (typeof question !== 'string' || question.trim().length < 1 || question.length > 4000) {
    return false;
  }
  if (rawArgs['refs'] !== undefined) {
    if (!Array.isArray(rawArgs['refs']) || rawArgs['refs'].length > 16) return false;
    for (const ref of rawArgs['refs']) {
      if (typeof ref !== 'string' || ref.length === 0 || ref.length > 512) return false;
    }
  }
  return true;
}

function normalizeDirectPeerToolName(rawName: string, serverName: string | null): string | null {
  if (rawName === EXPECTED_CANONICAL_PEER_TOOL) return EXPECTED_CANONICAL_PEER_TOOL;
  if (rawName === EXPECTED_MCP_PREFIX_PEER_TOOL) return EXPECTED_CANONICAL_PEER_TOOL;
  if (rawName === ALLOWED_PEER_TOOL && serverName === ALLOWED_PEER_SERVER) {
    return EXPECTED_CANONICAL_PEER_TOOL;
  }
  return null;
}

function validateClosedCallMcpPayload(payload: unknown): Record<string, unknown> | null {
  if (!isPlainObject(payload)) return null;
  for (const key of Object.keys(payload)) {
    if (!CALL_MCP_TOOL_ALLOWED_KEYS.has(key)) return null;
  }
  if (payload['ServerName'] !== ALLOWED_PEER_SERVER) return null;
  if (payload['ToolName'] !== ALLOWED_PEER_TOOL) return null;
  if (!isPlainObject(payload['Arguments'])) return null;
  return payload['Arguments'];
}

/**
 * 提取并验证窄放行目标参数，兼容两类精确封闭形态且只收紧不放宽：
 * 1. 真实 AGY CLI 形态：name === 'call_mcp_tool'，rawInput = { ServerName: 'ovsr-peer', ToolName: 'ask_peer', Arguments }
 *    （若 toolCall.args 存在则强制二次校验 ServerName/ToolName/Arguments 深度一致；允许实证 kind === 'execute'，严禁 edit/delete/move）；
 * 2. 标准直连 MCP 形态：必须至少含结构化 name 或 toolName（彻底禁止仅凭 title 独立认证工具身份），
 *    全部存在名称字段与 serverName/_meta 归一比对无冲突，并继续严禁 edit/delete/move/execute。
 */
function exactNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function extractVerifiedPeerArgs(toolCall: Record<string, unknown>): {
  readonly ok: true;
  readonly peerArgs: unknown;
} | { readonly ok: false } {
  const kind = nonEmptyString(toolCall['kind'])?.toLowerCase();

  // 名称与服务标识严格使用原始字符串精确匹配（禁止 trim 放宽前后空白）
  const name = exactNonEmptyString(toolCall['name']);
  const toolName = exactNonEmptyString(toolCall['toolName']);
  const title = exactNonEmptyString(toolCall['title']);
  const serverName = exactNonEmptyString(toolCall['serverName']);
  if (toolCall['serverName'] !== undefined && serverName === null) {
    return { ok: false };
  }

  const metaObj = isPlainObject(toolCall['_meta']) ? toolCall['_meta'] : null;
  const metaServerName = metaObj ? exactNonEmptyString(metaObj['serverName']) : null;
  const metaToolName = metaObj ? exactNonEmptyString(metaObj['toolName']) : null;
  if (metaObj && metaObj['serverName'] !== undefined && metaServerName === null) {
    return { ok: false };
  }
  if (serverName !== null && metaServerName !== null && serverName !== metaServerName) {
    return { ok: false };
  }
  const effectiveServerName = serverName ?? metaServerName;

  // 形态 ①：真实 AGY CLI call_mcp_tool 嵌套形态（严禁 edit/delete/move，允许实证 execute）
  if (name === AGY_CALL_MCP_TOOL_NAME) {
    if (kind && FORBIDDEN_CALL_MCP_TOOL_KINDS.has(kind)) {
      return { ok: false };
    }
    if (toolName !== null && toolName !== AGY_CALL_MCP_TOOL_NAME) {
      return { ok: false };
    }
    if (effectiveServerName !== null && effectiveServerName !== ALLOWED_PEER_SERVER) {
      return { ok: false };
    }
    if (
      metaToolName !== null &&
      metaToolName !== AGY_CALL_MCP_TOOL_NAME &&
      metaToolName !== ALLOWED_PEER_TOOL &&
      metaToolName !== EXPECTED_CANONICAL_PEER_TOOL
    ) {
      return { ok: false };
    }
    const rawArgsFromInput = validateClosedCallMcpPayload(toolCall['rawInput']);
    if (!rawArgsFromInput) return { ok: false };

    if (toolCall['args'] !== undefined) {
      const rawArgsFromArgs = validateClosedCallMcpPayload(toolCall['args']);
      if (!rawArgsFromArgs || !deepEqualJson(rawArgsFromInput, rawArgsFromArgs)) {
        return { ok: false };
      }
    }
    return { ok: true, peerArgs: rawArgsFromInput };
  }

  // 形态 ②：标准直连 MCP 形态（严禁 edit/delete/move/execute；彻底禁止仅凭 title 认证工具身份）
  if (kind && FORBIDDEN_DIRECT_TOOL_KINDS.has(kind)) {
    return { ok: false };
  }
  if (effectiveServerName !== null && effectiveServerName !== ALLOWED_PEER_SERVER) {
    return { ok: false };
  }
  const structuredNames = [name, toolName].filter((v): v is string => v !== null);
  if (structuredNames.length === 0) {
    return { ok: false };
  }
  const presentNames = [name, toolName, metaToolName, title].filter((v): v is string => v !== null);

  for (const candidate of presentNames) {
    if (normalizeDirectPeerToolName(candidate, effectiveServerName) !== EXPECTED_CANONICAL_PEER_TOOL) {
      return { ok: false };
    }
  }

  // 直连形态仅认既有参数源（rawInput / arguments / input）；额外出现的 args 仅作深度一致性核验，不单独放行
  const primaryArgPayloads = [
    toolCall['rawInput'],
    toolCall['arguments'],
    toolCall['input'],
  ].filter((v) => v !== undefined);
  if (primaryArgPayloads.length === 0) {
    return { ok: false };
  }
  const firstPayload = primaryArgPayloads[0];
  for (let i = 1; i < primaryArgPayloads.length; i += 1) {
    if (!deepEqualJson(firstPayload, primaryArgPayloads[i])) {
      return { ok: false };
    }
  }
  if (toolCall['args'] !== undefined && !deepEqualJson(firstPayload, toolCall['args'])) {
    return { ok: false };
  }
  return { ok: true, peerArgs: firstPayload };
}

function findPermissionOptionId(
  options: readonly unknown[],
  kind: 'allow_once' | 'reject_once',
): string | null {
  for (const item of options) {
    if (!isPlainObject(item)) continue;
    if (
      item['kind'] === kind &&
      typeof item['optionId'] === 'string' &&
      item['optionId'].length > 0
    ) {
      return item['optionId'];
    }
  }
  return null;
}

function formatSafePermissionLabel(toolCall: Record<string, unknown> | null): string {
  // 严禁回退至自由文本 title（可能携带用户命令参数或敏感标识），缺结构化名称时降级为 _meta 结构化名、kind 或 unknown
  const metaObj = toolCall && isPlainObject(toolCall['_meta']) ? toolCall['_meta'] : null;
  const raw =
    (toolCall
      ? (nonEmptyString(toolCall['name']) ??
          nonEmptyString(toolCall['toolName']) ??
          (metaObj ? (nonEmptyString(metaObj['name']) ?? nonEmptyString(metaObj['toolName'])) : null) ??
          nonEmptyString(toolCall['kind']))
      : null) ?? 'unknown';
  return sanitizeInteractionToolLabel(raw);
}

/** 提取脱敏且有界去重的权限选项 kind 列表（严禁读取选项自由文本标签或原始参数）。 */
export function extractOfferedOptionKinds(
  params: Readonly<Record<string, unknown>>,
): readonly string[] {
  const rawOptions = Array.isArray(params['options']) ? params['options'] : [];
  const rawKinds: string[] = [];
  for (const item of rawOptions) {
    if (!isPlainObject(item)) continue;
    const kind = nonEmptyString(item['kind']);
    if (kind) rawKinds.push(kind);
  }
  return sanitizeInteractionOptionKinds(rawKinds);
}

/** 基于请求载荷与私域缓存提取脱敏安全工具标签（供 late_after_end_turn 等绕过求值分支复用）。 */
export function formatPermissionToolLabel(
  params: Readonly<Record<string, unknown>>,
  toolCallMetaById?: ReadonlyMap<string, AcpToolCallMeta>,
): string {
  const rawToolCall = isPlainObject(params['toolCall']) ? params['toolCall'] : null;
  const mergedToolCall =
    mergePermissionToolCall(rawToolCall, toolCallMetaById, params['_meta'])?.toolCall ??
    rawToolCall;
  return formatSafePermissionLabel(mergedToolCall);
}

/**
 * 记录终帧后晚到（late_after_end_turn）或停机阶段滞后（stop_in_progress）脱敏诊断：
 * - 绝不递增拒绝/写拒收计数、绝不置位 tripped、绝不污染 warnings；
 * - 仅在尚无首条诊断时写入 lastDiagnostic，避免滞后事件掩盖前置阻断/熔断首因。
 */
export function recordAcpLatePermissionDiagnostic(
  tracker: AcpPermissionDenialTracker,
  diagnostic: InteractionDiagnostic,
): void {
  if (diagnostic.reason === 'late_after_end_turn') {
    tracker.lateAfterEndTurnCount = (tracker.lateAfterEndTurnCount ?? 0) + 1;
  } else if (diagnostic.reason === 'stop_in_progress') {
    tracker.stopInProgressCount = (tracker.stopInProgressCount ?? 0) + 1;
  }
  if (!tracker.lastDiagnostic) {
    tracker.lastDiagnostic = Object.freeze({
      reason: diagnostic.reason,
      tool: sanitizeInteractionToolLabel(diagnostic.tool),
      offeredOptionKinds: sanitizeInteractionOptionKinds([...diagnostic.offeredOptionKinds]),
      ...(diagnostic.stopCause ? { stopCause: diagnostic.stopCause } : {}),
    });
  }
}

/**
 * 权限请求窄放行判定（严格收口，只收紧不放宽）：
 * 1. 当提供 expectedSessionId 时，强要求 params.sessionId 非空且精确相等；
 * 2. 已实际向会话注入 ovsr-peer MCP 服务，规则限定为 ovsr-peer/ask_peer；
 * 3. 规则明确提供 expectedArgs（完全深度一致）或非空 allowedTargets（封闭入参）；
 * 4. 仅匹配真实 AGY call_mcp_tool 闭合形态（允许实证 kind==='execute'，严禁 edit/delete/move；args 缺失允许但存在须与 rawInput 深度一致）
 *    或标准直连 MCP 形态（必须具备结构化 name/toolName，严禁仅凭 title 认证并严禁 edit/delete/move/execute）；
 * 5. 权限候选列表存在 kind === 'allow_once' 且含非空 optionId；内外层 _meta 或缓存身份冲突即拒。
 */
export function matchNarrowPermissionApproval(
  params: Readonly<Record<string, unknown>>,
  rule: PeerToolApprovalRule | undefined,
  injectedMcpServers?: readonly Readonly<Record<string, unknown>>[],
  options?: MatchNarrowPermissionOptions,
): string | null {
  if (!rule) return null;
  if (rule.serverName !== ALLOWED_PEER_SERVER || rule.toolName !== ALLOWED_PEER_TOOL) {
    return null;
  }
  if (!hasInjectedPeerMcpServer(injectedMcpServers)) {
    return null;
  }
  if (options?.expectedSessionId !== undefined) {
    const expectedSid = nonEmptyString(options.expectedSessionId);
    const reqSid = nonEmptyString(params['sessionId']);
    if (!expectedSid || !reqSid || reqSid !== expectedSid) {
      return null;
    }
  }

  const hasExpectedArgs = isPlainObject(rule.expectedArgs);
  const hasAllowedTargets =
    Array.isArray(rule.allowedTargets) &&
    rule.allowedTargets.length > 0 &&
    rule.allowedTargets.every((t) => typeof t === 'string' && t.length > 0);
  if (!hasExpectedArgs && !hasAllowedTargets) {
    return null;
  }

  const rawToolCall = isPlainObject(params['toolCall']) ? params['toolCall'] : null;
  const mergedInfo = mergePermissionToolCall(rawToolCall, options?.toolCallMetaById, params['_meta']);
  const permOptions = Array.isArray(params['options']) ? params['options'] : [];
  if (!mergedInfo || mergedInfo.conflict || permOptions.length === 0) return null;

  const extracted = extractVerifiedPeerArgs(mergedInfo.toolCall);
  if (!extracted.ok) return null;

  if (hasExpectedArgs) {
    if (!deepEqualJson(extracted.peerArgs, rule.expectedArgs)) {
      return null;
    }
  } else if (!isValidInlineAskArgs(extracted.peerArgs, rule.allowedTargets!)) {
    return null;
  }

  return findPermissionOptionId(permOptions, 'allow_once');
}

/** 从 ACP agent_message_chunk 更新载荷提取文本（兼容嵌套 content.text 与顶层 text）。 */
export function extractAcpAgentMessageText(
  update: Readonly<Record<string, unknown>>,
): string | null {
  const content = isPlainObject(update['content']) ? update['content'] : null;
  if (content && content['type'] === 'text' && typeof content['text'] === 'string') {
    return content['text'];
  }
  return typeof update['text'] === 'string' ? update['text'] : null;
}

function ensureAcpBreaker(
  tracker: AcpPermissionDenialTracker,
  maxDenials: number,
  maxTotalDenials: number,
): InteractionBreaker {
  if (!tracker.breaker) {
    tracker.breaker = new InteractionBreaker({
      maxConsecutive: maxDenials,
      maxTotal: maxTotalDenials,
    });
  }
  return tracker.breaker;
}

/**
 * ACP 权限两级分流决策（全程同步执行，经共享 InteractionBreaker 原子占位，杜绝并发穿透熔断上限）：
 * 1. 已进入停止阶段（firstStopCause !== null）-> 立即 cancel_and_stop（不放行白名单、不记账）；
 * 2. 会话已打开且命中窄白名单 -> allow_once；
 * 3. 统一记账并按在途 + 实证 reject_once / 未超双阈值上限分流 reject_once 或 cancel_and_stop（诊断与告警均保留清洗后安全工具名）。
 */
export function evaluateAcpPermissionRequest(
  input: EvaluateAcpPermissionInput,
): AcpPermissionDecision {
  const {
    params,
    sessionId,
    promptWriteState,
    firstStopCause,
    peerToolApproval,
    injectedMcpServers,
    toolCallMetaById,
    tracker,
  } = input;

  const rawToolCall = isPlainObject(params['toolCall']) ? params['toolCall'] : null;
  const mergedToolCall =
    mergePermissionToolCall(rawToolCall, toolCallMetaById, params['_meta'])?.toolCall ??
    rawToolCall;
  const safeLabel = formatSafePermissionLabel(mergedToolCall);
  const offeredOptionKinds = extractOfferedOptionKinds(params);

  // 1. 停止阶段优先拦截：绝不放行白名单，亦不污染拒绝计数或告警；仅保留零拒收计数可追溯脱敏诊断
  if (firstStopCause !== null) {
    const safeStopCause = sanitizeInteractionToolLabel(firstStopCause).slice(
      0,
      MAX_INTERACTION_STOP_CAUSE_CHARS,
    );
    const diagnostic: InteractionDiagnostic = Object.freeze({
      reason: 'stop_in_progress',
      tool: safeLabel,
      offeredOptionKinds,
      ...(safeStopCause && safeStopCause !== 'unknown' ? { stopCause: safeStopCause } : {}),
    });
    recordAcpLatePermissionDiagnostic(tracker, diagnostic);
    return {
      action: 'cancel_and_stop',
      limitExceeded: false,
      diagnostic,
      message: `ACP 运行已进入停止阶段（${firstStopCause}），已直接取消滞后权限请求（${safeLabel}）。`,
    };
  }

  // 2. 窄放行白名单（仅会话已打开且 reqSessionId === sessionId 时评估；即使仅含 allow_once 亦直接获准，零拒收零诊断）
  if (sessionId) {
    const allowedOptionId = matchNarrowPermissionApproval(
      params,
      peerToolApproval,
      injectedMcpServers,
      { expectedSessionId: sessionId, toolCallMetaById },
    );
    if (allowedOptionId) {
      return { action: 'allow_once', optionId: allowedOptionId };
    }
  }

  const permOptions = Array.isArray(params['options']) ? params['options'] : [];
  const isWrite = isAcpWriteToolCall(mergedToolCall);
  const rejectOnceOptionId = findPermissionOptionId(permOptions, 'reject_once');
  const maxDenials =
    typeof input.maxDenials === 'number' && Number.isFinite(input.maxDenials)
      ? Math.max(0, Math.floor(input.maxDenials))
      : DEFAULT_MAX_ACP_PERMISSION_DENIALS;
  const maxTotalDenials =
    typeof input.maxTotalDenials === 'number' && Number.isFinite(input.maxTotalDenials)
      ? Math.max(0, Math.floor(input.maxTotalDenials))
      : DEFAULT_MAX_TOTAL_ACP_PERMISSION_DENIALS;

  // 3. 统一记账并同步 tracker（双阈值：连续 5 + 累计 15 永不清零）
  const breaker = ensureAcpBreaker(tracker, maxDenials, maxTotalDenials);
  const rec = breaker.recordDenial({ tool: safeLabel, isWrite });
  tracker.consecutiveDenials = rec.consecutiveDenied;
  tracker.totalDenials = rec.totalDenied;
  tracker.writeDenied = rec.writeDenied;
  tracker.lastDeniedTool = rec.safeTool;
  tracker.lastDeniedAt = rec.deniedAt;
  tracker.tripped = rec.tripped;

  const warning = `permission_denied:${rec.safeTool}`;
  if (!tracker.warnings.includes(warning)) {
    tracker.warnings.push(warning);
  }

  // 在途工具级 reject_once 局部拒绝（严禁放开 reject_always）
  if (promptWriteState !== 'not_called' && rejectOnceOptionId !== null) {
    if (!rec.tripped) {
      return {
        action: 'reject_once',
        optionId: rejectOnceOptionId,
        warning,
        activityLabel: warning,
        consecutiveDenials: rec.consecutiveDenied,
        totalDenials: rec.totalDenied,
      };
    }

    const limitWarning = 'permission_denial_limit_exceeded';
    if (!tracker.warnings.includes(limitWarning)) {
      tracker.warnings.push(limitWarning);
    }
    if (rec.limitKind === 'consecutive') {
      const diagnostic: InteractionDiagnostic = Object.freeze({
        reason: 'consecutive_limit',
        tool: rec.safeTool,
        offeredOptionKinds,
      });
      tracker.lastDiagnostic = diagnostic;
      return {
        action: 'cancel_and_stop',
        limitExceeded: true,
        limitKind: 'consecutive',
        warning: limitWarning,
        diagnostic,
        message: `ACP 权限请求（${rec.safeTool}）连续被拒已达熔断上限（${breaker.maxConsecutive} 次），已取消并终止运行。`,
      };
    }
    const diagnostic: InteractionDiagnostic = Object.freeze({
      reason: 'total_limit',
      tool: rec.safeTool,
      offeredOptionKinds,
    });
    tracker.lastDiagnostic = diagnostic;
    return {
      action: 'cancel_and_stop',
      limitExceeded: true,
      limitKind: 'total',
      warning: limitWarning,
      diagnostic,
      message: `ACP 权限请求（${rec.safeTool}）累计被拒已达熔断上限（${breaker.maxTotal} 次），已取消并终止运行。`,
    };
  }

  // 会话级 interaction_unavailable 强停（启前保留 preStartBlocked，缺少 reject_once 直接强停）
  const diagnostic: InteractionDiagnostic = Object.freeze({
    reason: promptWriteState === 'not_called' ? 'pre_start' : 'missing_reject_once',
    tool: rec.safeTool,
    offeredOptionKinds,
  });
  tracker.lastDiagnostic = diagnostic;
  return {
    action: 'cancel_and_stop',
    limitExceeded: false,
    diagnostic,
    message: `ACP 请求未授权的交互权限（${rec.safeTool}），已拒绝并终止。`,
  };
}
