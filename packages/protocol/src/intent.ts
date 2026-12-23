// packages/protocol/src/intent.ts — 确定性 canonicalIntent 序列化与 single 派发归一化（零 node:*、零 DOM）

import { ContractError, ERROR_CODES } from './errors.ts';
import type { CaseMemberSpec, RunAccess } from './domain.ts';
import type { EphemeralTriState } from './ui.ts';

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

export interface SingleDispatchRawInput {
  readonly brief: string;
  readonly adapter?: string;
  readonly workerId?: string;
  readonly purpose?: string;
  readonly title?: string;
  readonly maxRuns?: number;
  readonly ephemeral?: boolean;
  readonly ephemeralTriState?: EphemeralTriState;
  readonly entryPaths?: readonly string[];
  readonly imagePaths?: readonly string[];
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
  readonly brief: string;
  readonly title: string;
  readonly ephemeralTriState: EphemeralTriState;
  readonly entryPaths?: readonly string[];
  readonly imagePaths?: readonly string[];
  readonly sessionKey?: string;
  readonly memoryKey?: string;
  readonly actorSubject?: string;
  readonly conversationId?: string;
  readonly canonicalIntent: string;
}

/**
 * 将 single dispatch 入参归一化为规范 CasePlan：
 * action='start', template='single', maxRuns=1, maxReworks=0,
 * member=(id:'m1', role:'worker', inlinePeer:false),
 * access 严格遵循 implement -> 'write'，其余一律 'read'。
 */
export function normalizeSingleDispatch(input: SingleDispatchRawInput): NormalizedSingleDispatch {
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
  const adapter =
    typeof input.adapter === 'string' && input.adapter.trim().length > 0
      ? input.adapter.trim()
      : 'agy-acp';
  const brief = input.brief.trim();
  const title =
    typeof input.title === 'string' && input.title.trim().length > 0
      ? input.title.trim()
      : brief.slice(0, 80);
  const ephemeralTriState = resolveEphemeralTriState({
    ephemeral: input.ephemeral,
    ephemeralTriState: input.ephemeralTriState,
  });

  const member: CaseMemberSpec = {
    id: 'm1',
    role: 'worker',
    adapter,
    purpose,
    access,
    inlinePeer: false,
    ...(input.workerId ? { workerId: input.workerId } : {}),
  };

  const maxRuns = input.maxRuns ?? 1;
  if (!Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > 100) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'maxRuns 必须为 1–100 之间的正整数。', {
      reason: 'invalid_max_runs',
    });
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
    brief,
    ephemeralTriState,
    entryPaths: input.entryPaths,
    imagePaths: input.imagePaths,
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
    brief,
    title,
    ephemeralTriState,
    ...(input.entryPaths ? { entryPaths: [...input.entryPaths] } : {}),
    ...(input.imagePaths ? { imagePaths: [...input.imagePaths] } : {}),
    ...(input.sessionKey ? { sessionKey: input.sessionKey } : {}),
    ...(input.memoryKey ? { memoryKey: input.memoryKey } : {}),
    ...(input.actorSubject ? { actorSubject: input.actorSubject } : {}),
    ...(input.conversationId ? { conversationId: input.conversationId } : {}),
    canonicalIntent: intent,
  };
}
