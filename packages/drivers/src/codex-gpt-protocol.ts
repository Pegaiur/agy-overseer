// packages/drivers/src/codex-gpt-protocol.ts — Codex App-Server 纯协议辅助（11 保留键过滤、连续性核查、终稿去重与离线对账提取）

import {
  DEFAULT_MAX_CONSECUTIVE_INTERACTION_DENIALS,
  DEFAULT_MAX_TOTAL_INTERACTION_DENIALS,
  decodeCodexSandboxValue,
  normalizeCodexSandboxMode,
  stripTopLevelOvsrActionFences,
  type CodexSandboxDetail,
  type ConfigDiagnosticsSnapshot,
  type DecodedCodexSandbox,
  type DeliveredContextMetadata,
} from '@ovsr/protocol';
import { foldFrozenCwdKey, type RealpathResolver } from '@ovsr/platform';
import { buildDeliveredMetaBindingPatch } from './acp-lifecycle-helpers.ts';
import {
  asRecord,
  buildCodexInteractionLimitOutcome,
  checkThreadContinuity,
  classifyCodexInteractionRequest,
  classifyCodexNotificationActivity,
  collectCodexFinalReport,
  extractActiveTurnId,
  extractCodexThreadStatusType,
  extractThreadIdFromPayload,
  extractThreadObject,
  extractTurnOutcomeFromThread,
  extractTurnsArray,
  isAgentMessageItem,
  isCodexInteractiveMethod,
  isCodexThreadBusy,
  mergeCodexAgentItem,
  nonEmptyReportString,
  nonEmptyString,
  parseAgentItemRecord,
  trimCodexReportEdges,
  type CodexAgentItemRecord,
  type CodexContinuityCheckResult,
  type CodexExtractedTurnOutcome,
  type CodexInteractionClassification,
  type CodexNotificationActivityClassification,
} from './codex-gpt-turn-readback.ts';
import { truncateUtf8Safe } from './worktree-diff-parse.ts';

export {
  asRecord,
  buildCodexInteractionLimitOutcome,
  checkThreadContinuity,
  classifyCodexInteractionRequest,
  classifyCodexNotificationActivity,
  collectCodexFinalReport,
  extractActiveTurnId,
  extractCodexThreadStatusType,
  extractThreadIdFromPayload,
  extractThreadObject,
  extractTurnOutcomeFromThread,
  extractTurnsArray,
  isAgentMessageItem,
  isCodexInteractiveMethod,
  isCodexThreadBusy,
  mergeCodexAgentItem,
  nonEmptyReportString,
  nonEmptyString,
  parseAgentItemRecord,
  trimCodexReportEdges,
  type CodexAgentItemRecord,
  type CodexContinuityCheckResult,
  type CodexExtractedTurnOutcome,
  type CodexInteractionClassification,
  type CodexNotificationActivityClassification,
};

export const CODEX_DEFAULT_RPC_TIMEOUT_MS = 20_000;
export const CODEX_DEFAULT_SILENCE_WINDOW_MS = 900_000;
export const CODEX_DEFAULT_EARLY_PROBE_INTERVAL_MS = 240_000;
export const CODEX_DEFAULT_MAX_SILENCE_EXTENSIONS = 1;
export const CODEX_DEFAULT_HARD_TIMEOUT_MS = 7_200_000;
export const CODEX_DEFAULT_RECONCILE_BUDGET_MS = 15_000;
export const CODEX_DEFAULT_ARCHIVE_BUDGET_MS = 8_000;
export const CODEX_RECONCILE_EXCERPT_MAX_BYTES = 4_096;
export const CODEX_PREVIEW_MAX_CHARS = 180;
export const CODEX_DEFAULT_MAX_CONSECUTIVE_INTERACTION_DENIALS =
  DEFAULT_MAX_CONSECUTIVE_INTERACTION_DENIALS;
export const CODEX_DEFAULT_MAX_TOTAL_INTERACTION_DENIALS =
  DEFAULT_MAX_TOTAL_INTERACTION_DENIALS;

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
  'deliveredDirectivePostIds',
  'deliveredSourceKeys',
  'deliveredEntryPaths',
  'deliveredPeerGuide',
  'deliveredImagePaths',
  'deliveredImageKeys',
  'deliveredOmittedImagePaths',
  'threadTitleKind',
  'configDiagnostics',
]);

export interface CodexObservedState {
  model?: string | null;
  effort?: string | null;
  sandbox?: string | null;
  sandboxDetail?: CodexSandboxDetail | null;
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
  readonly configDiagnostics?: ConfigDiagnosticsSnapshot;
  readonly desktopProjectId: string | null;
  readonly threadTitleKind?: 'blind_placeholder' | 'topic' | null;
  readonly pendingDeliveryMeta?: DeliveredContextMetadata;
  readonly deliveredSourceRunId?: string;
  readonly deliveredSourceMode?: 'default' | 'changes';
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
    if (
      state.threadTitleKind === 'blind_placeholder' ||
      state.threadTitleKind === 'topic' ||
      state.threadTitleKind === null
    ) {
      binding['threadTitleKind'] = state.threadTitleKind;
    }
  }
  if (includeTurn && nonEmptyString(state.turnId)) {
    binding['turnId'] = state.turnId!.trim();
  }
  binding['ephemeral'] = state.ephemeral;
  binding['requested'] = {
    model: state.requestedModel,
    effort: state.requestedEffort,
  };

  const obsOut: Record<string, unknown> = {};
  if (state.observed.model !== undefined) obsOut['model'] = state.observed.model;
  if (state.observed.effort !== undefined) obsOut['effort'] = state.observed.effort;
  if (state.observed.sandbox !== undefined) obsOut['sandbox'] = state.observed.sandbox;
  if (state.observed.sandboxDetail !== undefined) {
    obsOut['sandboxDetail'] = state.observed.sandboxDetail;
  }
  if (state.observed.approvalPolicy !== undefined) {
    obsOut['approvalPolicy'] = state.observed.approvalPolicy;
  }
  if (state.observed.approvalsReviewer !== undefined) {
    obsOut['approvalsReviewer'] = state.observed.approvalsReviewer;
  }
  binding['observed'] = obsOut;
  if (state.configDiagnostics) {
    binding['configDiagnostics'] = state.configDiagnostics;
  }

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

export {
  decodeCodexSandboxValue,
  normalizeCodexSandboxMode,
  type DecodedCodexSandbox,
};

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

  const readSandbox = (
    keys: readonly string[],
    sources: readonly (Record<string, unknown> | null)[],
  ): DecodedCodexSandbox | undefined => {
    for (const src of sources) {
      if (!src) continue;
      for (const k of keys) {
        if (!Object.prototype.hasOwnProperty.call(src, k)) continue;
        const decoded = decodeCodexSandboxValue(src[k]);
        if (decoded !== undefined) return decoded;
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

  const sandboxDecoded = readSandbox(
    ['sandbox', 'sandboxMode', 'sandboxPolicy', 'sandbox_policy'],
    sources,
  );
  if (sandboxDecoded !== undefined) {
    target.sandbox = sandboxDecoded.sandbox;
    target.sandboxDetail = sandboxDecoded.sandboxDetail;
  }

  const approvalPolicy = readField(['approvalPolicy', 'approval_policy'], sources);
  if (approvalPolicy !== undefined) target.approvalPolicy = approvalPolicy;

  const approvalsReviewer = readField(['approvalsReviewer', 'approvals_reviewer'], sources);
  if (approvalsReviewer !== undefined) target.approvalsReviewer = approvalsReviewer;
}

export function extractExplicitEphemeralFlag(raw: unknown): boolean | undefined {
  const root = asRecord(raw);
  if (!root) return undefined;
  const nested = asRecord(root['thread']);
  if (nested && typeof nested['ephemeral'] === 'boolean') return nested['ephemeral'];
  if (typeof root['ephemeral'] === 'boolean') return root['ephemeral'];
  return undefined;
}

/** 从 Codex 响应载荷的 thread 对象提取 name（非空串去空白返回、空白串或显式 null 返回 null、键缺失返回 undefined）。 */
export function extractCodexThreadNameFromPayload(raw: unknown): string | null | undefined {
  const thread = extractThreadObject(raw);
  if (!thread || !Object.prototype.hasOwnProperty.call(thread, 'name')) {
    return undefined;
  }
  const value = thread['name'];
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** 判定续聊是否具备盲写占位标题补刷资格（resumeRes 优先于 preRead；观测到不同非空名或外部改名通知即撤销）。 */
export function resolveCodexResumeTitleRefresh(params: {
  readonly expectedBlind: string;
  readonly resumeRes: unknown;
  readonly preRead: unknown;
  readonly externalTitleChangedBeforeSend: boolean;
}): { readonly shouldRefreshTitle: boolean; readonly threadTitleKind: 'blind_placeholder' | null } {
  const observedFromResume = extractCodexThreadNameFromPayload(params.resumeRes);
  const observedName =
    observedFromResume !== undefined
      ? observedFromResume
      : extractCodexThreadNameFromPayload(params.preRead);
  if (
    params.externalTitleChangedBeforeSend ||
    (typeof observedName === 'string' && observedName !== params.expectedBlind)
  ) {
    return { shouldRefreshTitle: false, threadTitleKind: null };
  }
  return { shouldRefreshTitle: true, threadTitleKind: 'blind_placeholder' };
}

export function extractTurnIdFromStartResponse(raw: unknown): string | null {
  const root = asRecord(raw);
  if (!root) return null;
  const turn = asRecord(root['turn']);
  return nonEmptyString(turn?.['id']) ?? nonEmptyString(root['turnId']);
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

function extractRootVolumeKey(normFoldedPath: string): string | null {
  const driveMatch = /^([a-z]):(?:\/|$)/.exec(normFoldedPath);
  if (driveMatch) return `drive:${driveMatch[1]!}`;
  const uncMatch = /^\/\/([^/]+)\/([^/]+)(?:\/|$)/.exec(normFoldedPath);
  if (uncMatch) return `unc:${uncMatch[1]!}/${uncMatch[2]!}`;
  if (normFoldedPath.startsWith('/') && !normFoldedPath.startsWith('//')) return 'posix';
  return null;
}

function isStrictAncestorFoldedPath(cwdFolded: string, rootFolded: string): boolean {
  if (cwdFolded.length === 0 || rootFolded.length === 0 || rootFolded === '//') return false;
  if (cwdFolded === rootFolded) return false;
  // 守住盘根 '/' 与 UNC '//' 以及非根路径的目录分隔符边界，防 '/' 误配 '//server/share' 或 'C:/repo' 误配 'C:/repo2'
  if (rootFolded === '/') {
    return cwdFolded.startsWith('/') && !cwdFolded.startsWith('//');
  }
  if (rootFolded.endsWith('/')) {
    return cwdFolded.startsWith(rootFolded);
  }
  return cwdFolded.startsWith(`${rootFolded}/`);
}

function hasExplicitCrossDriveRootEvidence(
  candidate: DesktopProjectCandidate,
  normCwd: string,
  platform: NodeJS.Platform,
  resolveReal?: RealpathResolver,
): boolean {
  const cwdVolume = extractRootVolumeKey(normCwd);
  if (!cwdVolume) return false;
  const candidateRoots = collectCandidateRoots(candidate);
  if (candidateRoots.length === 0) return false;
  const rootVolumes = candidateRoots
    .map((r) => extractRootVolumeKey(foldFrozenCwdKey(r, platform, resolveReal)))
    .filter((v): v is string => v !== null);
  return rootVolumes.length > 0 && !rootVolumes.includes(cwdVolume);
}

/**
 * 新持久线程项目匹配优先级：
 * 1. 显式项目名 / ID 匹配（explicitProject）；
 * 2. 精确根目录匹配（遍历项目全部 roots[] / root / rootPath / cwd / path）；
 * 3. 最长祖先根目录匹配（经 foldFrozenCwdKey 兼容 8.3、Junction 与 \\?\，并严守 '/' 与 'C:/' 盘根边界）；
 * 4. 推导目录名兜底匹配（fallbackProjectName）：仅在前三步均未命中、命中唯一项目且不存在明确异盘根证据时兜底，防跨盘同名误配。
 */
export function matchDesktopProject(
  projects: readonly DesktopProjectCandidate[],
  opts: {
    readonly cwd: string;
    readonly explicitProject?: string | null;
    readonly fallbackProjectName?: string | null;
    readonly platform?: NodeJS.Platform;
    readonly resolveReal?: RealpathResolver;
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

  // foldFrozenCwdKey 保留盘根 '/' 与 'C:/' 尾斜杠，对非根路径去除尾斜杠，且跨平台合成路径不误调本机 realpath
  const normCwd = foldFrozenCwdKey(opts.cwd, platform, opts.resolveReal);

  let exactRootMatch: DesktopProjectCandidate | null = null;
  let bestAncestor: { readonly project: DesktopProjectCandidate; readonly len: number } | null = null;

  if (normCwd.length > 0 && normCwd !== '//') {
    for (const proj of projects) {
      const candidateRoots = collectCandidateRoots(proj);
      for (const rawRoot of candidateRoots) {
        const normRoot = foldFrozenCwdKey(rawRoot, platform, opts.resolveReal);
        if (normRoot.length === 0 || normRoot === '//') continue;

        if (normCwd === normRoot) {
          exactRootMatch = proj;
          break;
        }
        if (isStrictAncestorFoldedPath(normCwd, normRoot)) {
          if (!bestAncestor || normRoot.length > bestAncestor.len) {
            bestAncestor = { project: proj, len: normRoot.length };
          }
        }
      }
      if (exactRootMatch) break;
    }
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
      const candidate = matchedByName[0]!;
      if (!hasExplicitCrossDriveRootEvidence(candidate, normCwd, platform, opts.resolveReal)) {
        return candidate;
      }
    }
  }

  return null;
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

export type CodexRequestScopeMatch = 'mismatch_thread' | 'mismatch_turn' | 'match';

/**
 * 判定 Codex 服务端请求/交互拒收的作用域归属（与当前已确认 threadId / turnId 比对）：
 * - 任一已提供 ID 与当前已知值明确冲突时分别返回 mismatch_thread / mismatch_turn；
 * - 缺 threadId、缺 turnId 或两者均缺且无明确冲突时视为归属当前活跃轮（返回 match）。
 */
export function classifyCodexRequestScope(
  scope: { readonly threadId: string | null; readonly turnId: string | null },
  active: { readonly threadId: string | null; readonly turnId: string | null },
): CodexRequestScopeMatch {
  if (scope.threadId !== null && active.threadId !== null && scope.threadId !== active.threadId) {
    return 'mismatch_thread';
  }
  if (scope.turnId !== null && active.turnId !== null && scope.turnId !== active.turnId) {
    return 'mismatch_turn';
  }
  return 'match';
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
  // 须对未 trim 的原始文本执行围栏扫描，防止首行 4 空格缩进示例被误升为顶层未闭合围栏
  const previewSource = stripTopLevelOvsrActionFences(text);
  return {
    excerpt: clipped.text,
    truncated: clipped.truncated,
    preview: previewSource.slice(0, CODEX_PREVIEW_MAX_CHARS),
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
