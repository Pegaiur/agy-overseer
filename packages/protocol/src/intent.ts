// packages/protocol/src/intent.ts — 确定性 canonicalIntent 序列化与 single 派发归一化（零 node:*、零 DOM）

import { CANONICAL_DRIVER_IDS } from './drivers.ts';
import { ContractError, ERROR_CODES } from './errors.ts';
import type { CaseMemberSpec, RunAccess } from './domain.ts';
import {
  normalizeValidatedSources,
  serializeSourcesForCanonicalIntent,
  type NormalizedCaseSourceInput,
  type RawCaseSourceInput,
} from './sources.ts';
import type { EphemeralTriState } from './ui.ts';
import { isValidWorkerMode } from './workers-config-schema.ts';

/** 顶层在跨端幂等意图比较中必须剥离的展示/会话/路径/等待字段。 */
const STRIPPED_TOP_LEVEL_INTENT_KEYS: ReadonlySet<string> = new Set([
  'actor',
  'actorSubject',
  'conversation',
  'conversationId',
  'wait',
  'waitMs',
  'waitSec',
  'waitTimeoutMs',
  'title',
  'cwd',
  'targetPath',
  'workspacePath',
  'projectRoot',
  'projectId',
  'requestId',
  'frozenCwd',
]);

/** 从三态布尔或显式三态字段严格解析 ephemeralTriState（区分省略 / false / true）。 */
export function resolveEphemeralTriState(input: {
  readonly ephemeral?: boolean | undefined;
  readonly ephemeralTriState?: EphemeralTriState | undefined;
}): EphemeralTriState {
  if (
    input.ephemeralTriState === 'ephemeral' ||
    input.ephemeralTriState === 'persistent' ||
    input.ephemeralTriState === 'unspecified'
  ) {
    return input.ephemeralTriState;
  }
  if (input.ephemeral === true) return 'ephemeral';
  if (input.ephemeral === false) return 'persistent';
  return 'unspecified';
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalizeValue(item)));
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const sortedKeys = Object.keys(obj).sort();
    const out: Record<string, unknown> = {};
    for (const key of sortedKeys) {
      const val = obj[key];
      if (val === undefined) continue;
      out[key] = canonicalizeValue(val);
    }
    return out;
  }
  return undefined;
}

/**
 * 确定性递归排序 JSON 生成器：
 * - 数组严格保序；对象键按字典序递归排序；
 * - 顶层剥离 actor/conversation/wait/title/原始目标路径及 projectId；
 * - 严格区分 ephemeral 省略（unspecified）/ false（persistent）/ true（ephemeral）。
 */
export function canonicalIntent(input: Readonly<Record<string, unknown>>): string {
  const normalized: Record<string, unknown> = {};
  const hasExplicitEphemeral =
    Object.prototype.hasOwnProperty.call(input, 'ephemeral') ||
    Object.prototype.hasOwnProperty.call(input, 'ephemeralTriState');

  for (const key of Object.keys(input).sort()) {
    if (STRIPPED_TOP_LEVEL_INTENT_KEYS.has(key)) continue;
    if (key === 'ephemeral' || key === 'ephemeralTriState') continue;
    const val = input[key];
    if (val === undefined) continue;
    normalized[key] = canonicalizeValue(val);
  }

  if (hasExplicitEphemeral || input['action'] === 'start' || input['template'] !== undefined) {
    const triState = resolveEphemeralTriState({
      ephemeral: typeof input['ephemeral'] === 'boolean' ? input['ephemeral'] : undefined,
      ephemeralTriState:
        input['ephemeralTriState'] === 'ephemeral' ||
        input['ephemeralTriState'] === 'persistent' ||
        input['ephemeralTriState'] === 'unspecified'
          ? input['ephemeralTriState']
          : undefined,
    });
    normalized['ephemeralTriState'] = triState;
  }

  return JSON.stringify(canonicalizeValue(normalized));
}

export type WorkspaceDispatchMode = 'direct' | 'worktree' | 'reuse';

/**
 * 统一默认 purpose 解析（MCP 预检与 Sidecar 派发唯一权威）：
 * - 显式 purpose 优先；
 * - 绑定槽位（workerId/profile/已解析 slot）按槽位语义而非底层驱动推断：gpt-expert -> research，其余槽位（含改绑 Codex 的 worker）-> implement；
 * - 未绑定槽位且显式 adapter='codex-gpt' -> research，其余返回 undefined（由 normalizeSingleDispatch 默认 consult）。
 */
export function inferDispatchDefaultPurpose(params: {
  readonly explicitPurpose?: string;
  readonly slotId?: string;
  readonly hasResolvedSlot?: boolean;
  readonly explicitAdapter?: string;
}): string | undefined {
  if (params.explicitPurpose) return params.explicitPurpose;
  if (params.slotId || params.hasResolvedSlot) {
    if (params.slotId === 'gpt-expert' || params.slotId === 'codex-gpt') return 'research';
    if (params.slotId === 'agy-acp' || params.slotId === 'hermes-acp') return undefined;
    return 'implement';
  }
  if (params.explicitAdapter === 'codex-gpt') return 'research';
  return undefined;
}

export interface WorkspaceDispatchOption {
  readonly mode?: WorkspaceDispatchMode;
  readonly workspaceId?: string;
  readonly scope?: readonly string[];
}

export interface SingleDispatchRawInput {
  readonly brief: string;
  readonly adapter?: string;
  readonly workerId?: string;
  readonly profile?: string;
  readonly purpose?: string;
  readonly title?: string;
  readonly maxRuns?: number;
  readonly ephemeral?: boolean;
  readonly ephemeralTriState?: EphemeralTriState;
  readonly threadId?: string;
  readonly memoryScope?: string | null;
  readonly hermesHome?: string;
  readonly entryPaths?: readonly string[];
  readonly imagePaths?: readonly string[];
  readonly scope?: readonly string[];
  readonly sourceRunId?: string;
  readonly sourceMode?: 'default' | 'changes';
  readonly sources?: readonly RawCaseSourceInput[];
  readonly isolation?: 'direct' | 'worktree';
  readonly workspace?: WorkspaceDispatchOption;
  readonly resumeSessionId?: string;
  readonly sessionId?: string;
  readonly keepSessionDir?: boolean;
  readonly model?: string;
  readonly thoughtLevel?: string;
  readonly mode?: string | null;
  readonly sessionKey?: string;
  readonly memoryKey?: string;
  readonly actorSubject?: string;
  readonly conversationId?: string;
}

export interface NormalizedSingleDispatch {
  readonly action: 'start';
  readonly template: 'single';
  readonly maxRuns: number;
  readonly maxReworks: 0;
  readonly member: CaseMemberSpec;
  readonly access: RunAccess;
  readonly purpose: string;
  readonly adapter: string;
  readonly workerId?: string;
  readonly brief: string;
  readonly title: string;
  readonly ephemeralTriState: EphemeralTriState;
  readonly threadId?: string;
  readonly memoryScope?: string | null;
  readonly hermesHome?: string;
  readonly entryPaths?: readonly string[];
  readonly imagePaths?: readonly string[];
  readonly scope?: readonly string[];
  readonly sourceRunId?: string;
  readonly sourceMode?: 'default' | 'changes';
  readonly sources?: readonly NormalizedCaseSourceInput[];
  readonly workspaceMode: WorkspaceDispatchMode;
  readonly workspaceId?: string;
  readonly resumeSessionId?: string;
  readonly sessionId?: string;
  readonly keepSessionDir?: boolean;
  readonly model?: string;
  readonly thoughtLevel?: string;
  readonly mode?: string | null;
  readonly sessionKey?: string;
  readonly memoryKey?: string;
  readonly actorSubject?: string;
  readonly conversationId?: string;
  readonly canonicalIntent: string;
}

export const MAX_CASE_RUNS = 64;
export const LEGACY_MAX_CASE_RUNS = 100;
export const MAX_ENTRY_PATHS = 16;
export const MAX_ENTRY_PATH_LENGTH = 512;
const MAX_IMAGE_PATHS = 4;
const MAX_SCOPE_ITEMS = 32;

export function normalizeValidatedEntryPaths(
  raw: readonly string[] | undefined,
): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'entryPaths 必须为字符串数组。', {
      reason: 'invalid_entry_paths',
    });
  }
  if (raw.length > MAX_ENTRY_PATHS) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `entryPaths 最多允许 ${MAX_ENTRY_PATHS} 项，当前为 ${raw.length} 项。`,
      { reason: 'invalid_entry_paths' },
    );
  }
  if (raw.length === 0) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'entryPaths 每项必须为字符串。', {
        reason: 'invalid_entry_paths',
      });
    }
    const trimmed = item.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_ENTRY_PATH_LENGTH) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `entryPaths 条目长度必须在 1–${MAX_ENTRY_PATH_LENGTH} 字符内。`,
        { reason: 'invalid_entry_paths' },
      );
    }
    if (/[\x00-\x1f\x7f]/.test(trimmed)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `entryPaths 含非法控制字符：${item}`, {
        reason: 'invalid_entry_paths',
      });
    }
    const norm = trimmed.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (norm.length === 0 || norm.startsWith('/') || /^[A-Za-z]:/.test(norm)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `entryPaths 必须为相对路径：${item}`, {
        reason: 'invalid_entry_paths',
      });
    }
    const segs = norm.split('/');
    if (segs.some((s) => s === '..' || s === '.' || s.length === 0)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `entryPaths 含非法路径段：${item}`, {
        reason: 'invalid_entry_paths',
      });
    }
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

export function normalizeValidatedImagePaths(
  raw: readonly string[] | undefined,
): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'imagePaths 必须为字符串数组。', {
      reason: 'invalid_image_paths',
    });
  }
  if (raw.length > MAX_IMAGE_PATHS) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `imagePaths 最多允许 ${MAX_IMAGE_PATHS} 项，当前为 ${raw.length} 项。`,
      { reason: 'invalid_image_paths' },
    );
  }
  if (raw.length === 0) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'imagePaths 每项必须为非空字符串。', {
        reason: 'invalid_image_paths',
      });
    }
    if (/[\x00-\x1f\x7f]/.test(item)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'imagePaths 条目禁止包含控制字符。', {
        reason: 'invalid_image_paths',
      });
    }
    const trimmed = item.trim();
    if (trimmed.length === 0) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'imagePaths 每项必须为非空字符串。', {
        reason: 'invalid_image_paths',
      });
    }
    out.push(trimmed);
  }
  return out;
}

export function normalizeValidatedScope(
  raw: readonly string[] | undefined,
  fieldName = 'scope',
): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_SCOPE_ITEMS) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `${fieldName} 必须包含 1–${MAX_SCOPE_ITEMS} 个非空路径项。`,
      { reason: 'invalid_scope' },
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `${fieldName} 每项必须为字符串。`, {
        reason: 'invalid_scope',
      });
    }
    const trimmed = item.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_ENTRY_PATH_LENGTH) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `${fieldName} 条目长度必须在 1–${MAX_ENTRY_PATH_LENGTH} 字符内。`,
        { reason: 'invalid_scope' },
      );
    }
    if (/[\x00-\x1f\x7f]/.test(trimmed)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `${fieldName} 含非法控制字符：${item}`, {
        reason: 'invalid_scope',
      });
    }
    if (trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[A-Za-z]:/.test(trimmed)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `${fieldName} 必须为相对路径：${item}`, {
        reason: 'invalid_scope',
      });
    }
    const norm = trimmed.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (norm.length === 0 || norm.startsWith('/') || /^[A-Za-z]:/.test(norm)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `${fieldName} 必须为相对路径：${item}`, {
        reason: 'invalid_scope',
      });
    }
    if (norm !== '.') {
      const segs = norm.split('/');
      if (segs.some((s) => s === '..' || s === '.' || s.length === 0)) {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, `${fieldName} 含非法路径段：${item}`, {
          reason: 'invalid_scope',
        });
      }
    }
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

export type NormalizedSourceMode = NonNullable<SingleDispatchRawInput['sourceMode']>;

export interface NormalizedSourceSelection {
  readonly sourceRunId: string | undefined;
  readonly sourceMode: NormalizedSourceMode | undefined;
}

/**
 * 统一校验并归一化 sourceRunId / sourceMode 配对语义：
 * - sourceMode 仅允许 'default' | 'changes'；
 * - 任一 sourceMode 均必须配对提供非空 sourceRunId。
 */
export function normalizeValidatedSourceSelection(
  rawSourceRunId: unknown,
  rawSourceMode: unknown,
): NormalizedSourceSelection {
  const sourceRunId =
    typeof rawSourceRunId === 'string' && rawSourceRunId.trim().length > 0
      ? rawSourceRunId.trim()
      : undefined;
  if (rawSourceMode === undefined) {
    return { sourceRunId, sourceMode: undefined };
  }
  if (rawSourceMode !== 'default' && rawSourceMode !== 'changes') {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `无效的 sourceMode：${String(rawSourceMode)}（仅支持 default / changes）。`,
      { reason: 'invalid_source_mode' },
    );
  }
  if (!sourceRunId) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'sourceMode 必须配对提供非空 sourceRunId。',
      { reason: 'source_run_id_required' },
    );
  }
  return { sourceRunId, sourceMode: rawSourceMode };
}

function normalizeTrimmedOptional(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** 单源校验并归一化 isolation 与 workspace / workspace.mode / workspaceId（非法形态、冲突或非 reuse 携带 workspaceId 一律 Fail-Closed 拒收）。 */
export function resolveValidatedWorkspaceMode(input: {
  readonly isolation?: unknown;
  readonly workspace?: unknown;
}): {
  readonly workspaceMode: WorkspaceDispatchMode;
  readonly workspaceId?: string;
} {
  if (
    input.isolation !== undefined &&
    input.isolation !== 'direct' &&
    input.isolation !== 'worktree'
  ) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `无效的 isolation：${String(input.isolation)}（仅支持 direct / worktree）。`,
      { reason: 'invalid_isolation' },
    );
  }
  let wsMode: WorkspaceDispatchMode | undefined;
  let workspaceId: string | undefined;
  if (input.workspace !== undefined) {
    if (
      input.workspace === null ||
      typeof input.workspace !== 'object' ||
      Array.isArray(input.workspace)
    ) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        'workspace 必须为对象（支持 mode / workspaceId / scope）。',
        { reason: 'invalid_workspace' },
      );
    }
    const ws = input.workspace as Readonly<Record<string, unknown>>;
    if (
      ws['mode'] !== undefined &&
      ws['mode'] !== 'direct' &&
      ws['mode'] !== 'worktree' &&
      ws['mode'] !== 'reuse'
    ) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `无效的 workspace.mode：${String(ws['mode'])}（仅支持 direct / worktree / reuse）。`,
        { reason: 'invalid_workspace_mode' },
      );
    }
    wsMode = ws['mode'];
    if (wsMode !== undefined && input.isolation !== undefined && input.isolation !== wsMode) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `isolation=${input.isolation} 与 workspace.mode=${wsMode} 冲突。`,
        { reason: 'conflicting_workspace_mode' },
      );
    }
    if (ws['workspaceId'] !== undefined) {
      if (typeof ws['workspaceId'] !== 'string' || ws['workspaceId'].trim().length === 0) {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          'workspace.workspaceId 必须为非空字符串。',
          { reason: 'invalid_workspace_id' },
        );
      }
      workspaceId = ws['workspaceId'].trim();
    }
  }
  const workspaceMode: WorkspaceDispatchMode = wsMode ?? input.isolation ?? 'direct';
  if (workspaceMode === 'reuse' && !workspaceId) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      "workspace.mode='reuse' 必须提供非空 workspace.workspaceId。",
      { reason: 'workspace_id_required' },
    );
  }
  if (workspaceId !== undefined && workspaceMode !== 'reuse') {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      "workspace.workspaceId 仅允许在 workspace.mode='reuse' 时传入。",
      { reason: 'workspace_id_requires_reuse' },
    );
  }
  return {
    workspaceMode,
    ...(workspaceId ? { workspaceId } : {}),
  };
}

/**
 * 将 single dispatch 入参归一化为规范 CasePlan：
 * action='start', template='single', maxRuns=1, maxReworks=0,
 * member=(id:'m1', role:'worker', inlinePeer:false),
 * access 严格遵循 implement -> 'write'，其余一律 'read'。
 */
export function normalizeSingleDispatch(
  input: SingleDispatchRawInput,
  options?: { readonly allowLegacyMaxRuns?: boolean },
): NormalizedSingleDispatch {
  if (typeof input.brief !== 'string' || input.brief.trim().length === 0) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'dispatch 必须提供非空 brief。', {
      reason: 'empty_brief',
    });
  }

  const purpose =
    typeof input.purpose === 'string' && input.purpose.trim().length > 0
      ? input.purpose.trim()
      : 'consult';
  const access: RunAccess = purpose === 'implement' ? 'write' : 'read';
  const rawWorkerId = normalizeTrimmedOptional(input.workerId);
  const rawProfile = normalizeTrimmedOptional(input.profile);
  if (rawWorkerId && rawProfile && rawWorkerId !== rawProfile) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `workerId(${rawWorkerId}) 与 profile(${rawProfile}) 不一致。`,
      { reason: 'profile_worker_mismatch' },
    );
  }
  const workerId = rawWorkerId ?? rawProfile;
  const rawExplicitAdapter = normalizeTrimmedOptional(input.adapter);
  const isCanonicalDriverWorker =
    workerId !== undefined && (CANONICAL_DRIVER_IDS as readonly string[]).includes(workerId);
  if (isCanonicalDriverWorker && rawExplicitAdapter && rawExplicitAdapter !== workerId) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `profile/workerId(${workerId}) 与显式 adapter(${rawExplicitAdapter}) 不一致。`,
      {
        reason: 'adapter_slot_mismatch',
        details: { workerId, adapter: rawExplicitAdapter },
      },
    );
  }
  const adapter = rawExplicitAdapter ?? (isCanonicalDriverWorker ? workerId : 'agy-acp');
  const brief = input.brief.trim();
  const title =
    typeof input.title === 'string' && input.title.trim().length > 0
      ? input.title.trim()
      : brief.slice(0, 80);
  const ephemeralTriState = resolveEphemeralTriState({
    ephemeral: input.ephemeral,
    ephemeralTriState: input.ephemeralTriState,
  });

  const entryPaths = normalizeValidatedEntryPaths(input.entryPaths);
  const imagePaths = normalizeValidatedImagePaths(input.imagePaths);
  const topScope = normalizeValidatedScope(input.scope, 'scope');
  const wsScope = normalizeValidatedScope(input.workspace?.scope, 'workspace.scope');
  if (topScope && wsScope && !sameStringArray(topScope, wsScope)) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'scope 与 workspace.scope 冲突，请仅传一处或保持一致。',
      { reason: 'conflicting_scope' },
    );
  }
  const scope = wsScope ?? topScope;

  const { sourceRunId, sourceMode } = normalizeValidatedSourceSelection(
    input.sourceRunId,
    input.sourceMode,
  );
  const sources = normalizeValidatedSources(input.sources, { sourceRunId, sourceMode });

  const { workspaceMode, workspaceId } = resolveValidatedWorkspaceMode({
    isolation: input.isolation,
    workspace: input.workspace,
  });
  if (workspaceMode === 'worktree' && access !== 'write') {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      "仅显式 worktree 写成员（purpose='implement'）允许新建独立工作树，只读成员请使用 direct 或 reuse。",
      { reason: 'worktree_requires_write_access' },
    );
  }

  const resumeSessionId = normalizeTrimmedOptional(input.resumeSessionId);
  const sessionId = normalizeTrimmedOptional(input.sessionId);
  const threadId = normalizeTrimmedOptional(input.threadId);
  if (ephemeralTriState === 'ephemeral' && threadId) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'ephemeral=true 与显式 threadId 互斥。',
      { reason: 'ephemeral_with_thread_id' },
    );
  }
  const memoryScope =
    input.memoryScope === null
      ? null
      : normalizeTrimmedOptional(input.memoryScope ?? undefined);
  const hermesHome = normalizeTrimmedOptional(input.hermesHome);
  const keepSessionDir = typeof input.keepSessionDir === 'boolean' ? input.keepSessionDir : undefined;
  const model = normalizeTrimmedOptional(input.model);
  const thoughtLevel = normalizeTrimmedOptional(input.thoughtLevel);
  let mode: string | null | undefined;
  if (input.mode !== undefined) {
    if (input.mode === null) {
      mode = null;
    } else if (typeof input.mode !== 'string' || input.mode.trim().length === 0) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, '字段 mode 必须为非空字符串或 null。', {
        reason: 'invalid_mode',
      });
    } else if (
      input.mode.trim().toLowerCase() === 'any' ||
      input.mode.trim().toLowerCase() === 'all'
    ) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `字段 mode 仅用于驱动运行模式覆盖，禁止传入等待模式保留字 "${input.mode.trim()}"。`,
        { reason: 'reserved_wait_mode' },
      );
    } else if (!isValidWorkerMode(input.mode)) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        '字段 mode 含非法字符、空白或超出长度上限（仅允许 1–64 字符 ^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$ 或 null）。',
        { reason: 'invalid_mode' },
      );
    } else {
      mode = input.mode;
    }
  }

  const member: CaseMemberSpec = {
    id: 'm1',
    role: 'worker',
    adapter,
    purpose,
    access,
    inlinePeer: false,
    ...(workerId ? { workerId } : {}),
  };

  const maxRuns = input.maxRuns ?? 1;
  const maxAllowedRuns = options?.allowLegacyMaxRuns === true ? LEGACY_MAX_CASE_RUNS : MAX_CASE_RUNS;
  if (!Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > maxAllowedRuns) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `maxRuns 必须为 1–${maxAllowedRuns} 之间的正整数。`,
      { reason: 'invalid_max_runs' },
    );
  }

  const intent = canonicalIntent({
    action: 'start',
    template: 'single',
    maxRuns,
    maxReworks: 0,
    member,
    purpose,
    access,
    adapter,
    ...(workerId ? { workerId } : {}),
    brief,
    ephemeralTriState,
    ...(threadId ? { threadId } : {}),
    ...(memoryScope !== undefined ? { memoryScope } : {}),
    ...(hermesHome ? { hermesHome } : {}),
    entryPaths,
    imagePaths,
    ...(scope ? { scope } : {}),
    ...(sourceRunId ? { sourceRunId } : {}),
    ...(sourceMode ? { sourceMode } : {}),
    ...(sources ? { sources: serializeSourcesForCanonicalIntent(sources) } : {}),
    ...(workspaceMode !== 'direct' ? { workspaceMode } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(resumeSessionId ? { resumeSessionId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(keepSessionDir !== undefined ? { keepSessionDir } : {}),
    ...(model ? { model } : {}),
    ...(thoughtLevel ? { thoughtLevel } : {}),
    ...(mode !== undefined ? { mode } : {}),
    sessionKey: input.sessionKey,
    memoryKey: input.memoryKey,
  });

  return {
    action: 'start',
    template: 'single',
    maxRuns,
    maxReworks: 0,
    member,
    access,
    purpose,
    adapter,
    ...(workerId ? { workerId } : {}),
    brief,
    title,
    ephemeralTriState,
    ...(threadId ? { threadId } : {}),
    ...(memoryScope !== undefined ? { memoryScope } : {}),
    ...(hermesHome ? { hermesHome } : {}),
    ...(entryPaths ? { entryPaths } : {}),
    ...(imagePaths ? { imagePaths } : {}),
    ...(scope ? { scope } : {}),
    ...(sourceRunId ? { sourceRunId } : {}),
    ...(sourceMode ? { sourceMode } : {}),
    ...(sources ? { sources } : {}),
    workspaceMode,
    ...(workspaceId ? { workspaceId } : {}),
    ...(resumeSessionId ? { resumeSessionId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(keepSessionDir !== undefined ? { keepSessionDir } : {}),
    ...(model ? { model } : {}),
    ...(thoughtLevel ? { thoughtLevel } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(input.sessionKey ? { sessionKey: input.sessionKey } : {}),
    ...(input.memoryKey ? { memoryKey: input.memoryKey } : {}),
    ...(input.actorSubject ? { actorSubject: input.actorSubject } : {}),
    ...(input.conversationId ? { conversationId: input.conversationId } : {}),
    canonicalIntent: intent,
  };
}
