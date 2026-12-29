// packages/protocol/src/sources.ts — 跨案多源确定性交接 sources[] 规范校验、canonicalIntent 序列化与冻结类型（零 node:*、零 DOM）

import { ContractError, ERROR_CODES } from './errors.ts';

export const MAX_CASE_SOURCES = 8 as const;
export const MAX_SOURCE_LABEL_CHARS = 128 as const;
export const MAX_SOURCE_ID_CHARS = 128 as const;

export const SOURCE_RUN_MODES = Object.freeze(['default', 'changes'] as const);
export type CaseSourceRunMode = (typeof SOURCE_RUN_MODES)[number];

export interface RawCaseSourceInput {
  readonly caseId?: unknown;
  readonly runId?: unknown;
  readonly mode?: unknown;
  readonly postId?: unknown;
  readonly label?: unknown;
}

export type NormalizedCaseSourceInput =
  | { readonly kind: 'case'; readonly caseId: string; readonly label?: string }
  | {
      readonly kind: 'run';
      readonly runId: string;
      readonly mode: CaseSourceRunMode;
      readonly label?: string;
    }
  | { readonly kind: 'post'; readonly postId: number; readonly label?: string };

/** 首次受理时冻结落盘的单件上游工件快照（记录具体工件 ID 与受理期实测字节数）。 */
export interface FrozenSourceArtifact {
  /** 去重交付键（如 "post:42" / "run:run-1:default" / "run:run-1:changes"）。 */
  readonly sourceKey: string;
  readonly artifactKind: 'post' | 'run_report' | 'run_changes';
  readonly sourceCaseId: string;
  readonly sourceRunId?: string;
  readonly postId?: number;
  readonly mode?: CaseSourceRunMode;
  readonly fromMember?: string;
  readonly label?: string;
  readonly bytes: number;
}

/** 首次受理时冻结落盘的单条 sources[] 展开记录（绑定来源 segment 与 revision，重放严禁重展）。 */
export interface ResolvedCaseSourceEntry {
  readonly kind: 'case' | 'run' | 'post';
  readonly sourceCaseId: string;
  readonly sourceSegment: number;
  readonly sourceRevision: number;
  readonly requestedCaseId?: string;
  readonly requestedRunId?: string;
  readonly requestedPostId?: number;
  readonly mode?: CaseSourceRunMode;
  readonly label?: string;
  readonly artifacts: readonly FrozenSourceArtifact[];
}

const ALLOWED_SOURCE_ITEM_KEYS: ReadonlySet<string> = new Set([
  'caseId',
  'runId',
  'mode',
  'postId',
  'label',
]);

function normalizeSourceIdString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string') {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `${fieldName} 必须为非空字符串。`, {
      reason: 'invalid_sources',
    });
  }
  if (/[\x00-\x1f\x7f]/.test(value)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `${fieldName} 禁止包含控制字符。`, {
      reason: 'invalid_sources',
    });
  }
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_SOURCE_ID_CHARS) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `${fieldName} 长度必须为 1–${MAX_SOURCE_ID_CHARS} 字符。`,
      { reason: 'invalid_sources' },
    );
  }
  return trimmed;
}

function normalizeOptionalSourceLabel(value: unknown, idx: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `sources[${idx}].label 必须为字符串。`, {
      reason: 'invalid_sources',
    });
  }
  if (/[\x00-\x1f\x7f]/.test(value)) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `sources[${idx}].label 禁止包含控制字符。`,
      { reason: 'invalid_sources' },
    );
  }
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_SOURCE_LABEL_CHARS) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `sources[${idx}].label 长度必须为 1–${MAX_SOURCE_LABEL_CHARS} 字符。`,
      { reason: 'invalid_sources' },
    );
  }
  return trimmed;
}

/**
 * 统一校验并归一化跨案多源 sources[]：
 * - 1–8 项，与顶层 sourceRunId / sourceMode 严格互斥；
 * - 每项仅允许 { caseId, label? } / { runId, mode?, label? } / { postId, label? } 三者互斥；
 * - Phase 1 明确拒收 audience 等未开放字段；
 * - 严格保持调用方输入顺序，供 canonicalIntent 确定性序列化使用。
 */
export function normalizeValidatedSources(
  rawSources: unknown,
  legacy?: { readonly sourceRunId?: unknown; readonly sourceMode?: unknown },
): readonly NormalizedCaseSourceInput[] | undefined {
  const hasLegacySource =
    (typeof legacy?.sourceRunId === 'string' && legacy.sourceRunId.trim().length > 0) ||
    legacy?.sourceMode !== undefined;

  if (rawSources === undefined) return undefined;

  if (hasLegacySource) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'sources[] 与 sourceRunId / sourceMode 互斥，禁止同时传入。',
      { reason: 'conflicting_source_inputs' },
    );
  }

  if (!Array.isArray(rawSources) || rawSources.length < 1 || rawSources.length > MAX_CASE_SOURCES) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `sources 必须包含 1–${MAX_CASE_SOURCES} 项上游来源定义。`,
      { reason: 'invalid_sources' },
    );
  }

  const out: NormalizedCaseSourceInput[] = [];
  for (let i = 0; i < rawSources.length; i += 1) {
    const rawItem = rawSources[i];
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `sources[${i}] 必须为 JSON 对象。`, {
        reason: 'invalid_sources',
      });
    }
    const obj = rawItem as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(obj, 'audience') && obj['audience'] !== undefined) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `sources[${i}] 禁止传入未开放字段 audience（消费边界由模板规则固定决定）。`,
        { reason: 'source_audience_unsupported' },
      );
    }
    for (const key of Object.keys(obj)) {
      if (obj[key] !== undefined && !ALLOWED_SOURCE_ITEM_KEYS.has(key)) {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `sources[${i}] 包含未知字段：${key}`,
          { reason: 'invalid_sources', details: { unknownKey: key, index: i } },
        );
      }
    }

    const hasCaseId = obj['caseId'] !== undefined;
    const hasRunId = obj['runId'] !== undefined;
    const hasPostId = obj['postId'] !== undefined;
    const selectorCount = (hasCaseId ? 1 : 0) + (hasRunId ? 1 : 0) + (hasPostId ? 1 : 0);
    if (selectorCount !== 1) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `sources[${i}] 必须且仅能指定 caseId、runId 或 postId 之一。`,
        { reason: 'invalid_sources' },
      );
    }

    const label = normalizeOptionalSourceLabel(obj['label'], i);

    if (hasCaseId) {
      if (obj['mode'] !== undefined) {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `sources[${i}] 指定 caseId 时禁止传入 mode（仅 runId 支持 mode）。`,
          { reason: 'invalid_sources' },
        );
      }
      const caseId = normalizeSourceIdString(obj['caseId'], `sources[${i}].caseId`);
      out.push(Object.freeze({ kind: 'case', caseId, ...(label ? { label } : {}) }));
      continue;
    }

    if (hasRunId) {
      const runId = normalizeSourceIdString(obj['runId'], `sources[${i}].runId`);
      let mode: CaseSourceRunMode = 'default';
      if (obj['mode'] !== undefined) {
        if (obj['mode'] !== 'default' && obj['mode'] !== 'changes') {
          throw new ContractError(
            ERROR_CODES.INVALID_INPUT,
            `sources[${i}].mode 仅允许 default 或 changes，当前为 ${String(obj['mode'])}。`,
            { reason: 'invalid_source_mode' },
          );
        }
        mode = obj['mode'];
      }
      out.push(Object.freeze({ kind: 'run', runId, mode, ...(label ? { label } : {}) }));
      continue;
    }

    // hasPostId
    if (obj['mode'] !== undefined) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `sources[${i}] 指定 postId 时禁止传入 mode（仅 runId 支持 mode）。`,
        { reason: 'invalid_sources' },
      );
    }
    const rawPostId = obj['postId'];
    if (typeof rawPostId !== 'number' || !Number.isSafeInteger(rawPostId) || rawPostId < 1) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `sources[${i}].postId 必须为正整数。`,
        { reason: 'invalid_sources' },
      );
    }
    out.push(Object.freeze({ kind: 'post', postId: rawPostId, ...(label ? { label } : {}) }));
  }

  return Object.freeze(out);
}

/** 将规范化 sources[] 转为 canonicalIntent 确定性序列（严格保持输入顺序，不含动态展开结果）。 */
export function serializeSourcesForCanonicalIntent(
  sources: readonly NormalizedCaseSourceInput[],
): readonly Readonly<Record<string, unknown>>[] {
  return sources.map((item) => {
    if (item.kind === 'case') {
      return { caseId: item.caseId, ...(item.label ? { label: item.label } : {}) };
    }
    if (item.kind === 'run') {
      return {
        runId: item.runId,
        mode: item.mode,
        ...(item.label ? { label: item.label } : {}),
      };
    }
    return { postId: item.postId, ...(item.label ? { label: item.label } : {}) };
  });
}

/** 构造单件跨案来源的规范去重交付键。 */
export function buildFrozenSourceKey(params: {
  readonly artifactKind: FrozenSourceArtifact['artifactKind'];
  readonly postId?: number;
  readonly sourceRunId?: string;
  readonly mode?: CaseSourceRunMode;
}): string {
  if (params.artifactKind === 'post' && params.postId !== undefined) {
    return `post:${params.postId}`;
  }
  const mode = params.mode ?? (params.artifactKind === 'run_changes' ? 'changes' : 'default');
  return `run:${params.sourceRunId ?? 'unknown'}:${mode}`;
}
