// packages/drivers/src/source-context-required.ts — 必需工件分级交付通道（单件 64 KiB / 本轮去重合计 128 KiB，全链路 Fail-Closed）

import fs from 'node:fs';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import {
  foldPathKey,
  isWithinRootWin,
  loadRequiredFrozenChangesArchive,
  realpathSafe,
} from '@ovsr/platform';

/** 必需工件单件完整交付硬上限（64 KiB UTF-8 字节）。 */
export const MAX_REQUIRED_ARTIFACT_BYTES = 65_536 as const;
/** 本轮全部必需工件去重合计硬上限（128 KiB UTF-8 字节）。 */
export const MAX_REQUIRED_ARTIFACTS_TOTAL_BYTES = 131_072 as const;
/** 运行期发前必需工件超限精确 Run 原因令牌。 */
export const REQUIRED_ARTIFACT_TOO_LARGE_REASON = 'required_artifact_too_large' as const;

export type RequiredArtifactCategory =
  | 'cross_case_source'
  | 'salon_prev_speech'
  | 'rework_gather'
  | 'rework_followup'
  | 'ask_return_qa'
  | 'explicit_ref';

export interface RequiredArtifactInput {
  /** 面向协调者披露的工件标识（如 "post:#42"、"run:run-1:default"、"run:run-1:changes"）。 */
  readonly artifactId: string;
  /** 本轮去重键（同一工件在多类必需集合中仅计 1 次字节与 1 次渲染）。 */
  readonly dedupeKey: string;
  readonly category: RequiredArtifactCategory;
  readonly label: string;
  /** 同案 reply 帖 ID（完整投递后记入 deliveredReplyPostIds）。 */
  readonly postId?: number;
  /** 跨案来源去重键（完整投递后记入 deliveredSourceKeys）。 */
  readonly sourceKey?: string;
  readonly text?: string;
  readonly reportPath?: string;
  readonly runsDir?: string;
  /** 当跨案来源为 { runId, mode: 'changes' } 时加载冻结变更归档。 */
  readonly changesRunId?: string;
}

export interface PreparedRequiredArtifactSummary {
  readonly artifactId: string;
  readonly dedupeKey: string;
  readonly category: RequiredArtifactCategory;
  readonly bytes: number;
}

export type PrepareRequiredArtifactsResult =
  | {
      readonly ok: true;
      readonly sections: readonly string[];
      readonly deliveredReplyPostIds: readonly number[];
      readonly deliveredSourceKeys: readonly string[];
      readonly deliveredPostIdsSet: ReadonlySet<number>;
      readonly totalBytes: number;
      readonly artifacts: readonly PreparedRequiredArtifactSummary[];
    }
  | {
      readonly ok: false;
      readonly reason:
        | typeof REQUIRED_ARTIFACT_TOO_LARGE_REASON
        | 'required_artifact_missing'
        | 'required_artifact_incomplete'
        | 'required_artifact_escape'
        | 'required_artifact_unreadable';
      readonly artifactId: string;
      readonly oversizedArtifactIds: readonly string[];
      readonly requiredBytes: number;
      readonly limitBytes: number;
      readonly totalRequiredBytes: number;
      readonly totalLimitBytes: number;
      readonly message: string;
    };

export interface PrepareRequiredArtifactsOptions {
  readonly runsDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly singleLimitBytes?: number;
  readonly totalLimitBytes?: number;
}

type LoadedRequiredContent =
  | { readonly ok: true; readonly text: string; readonly bytes: number }
  | {
      readonly ok: false;
      readonly reason:
        | typeof REQUIRED_ARTIFACT_TOO_LARGE_REASON
        | 'required_artifact_missing'
        | 'required_artifact_incomplete'
        | 'required_artifact_escape'
        | 'required_artifact_unreadable';
      readonly actualBytes: number;
      readonly message: string;
    };

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** 安全锚定并全量读取必需工件文件（拒绝符号链接逃逸；读前先测 st.size，超限立即返回实际字节数）。 */
export function readRequiredUtf8FileExact(params: {
  readonly filePath: string;
  readonly runsDir?: string;
  readonly maxBytes: number;
  readonly platform: NodeJS.Platform;
  readonly artifactId: string;
}): LoadedRequiredContent {
  const { filePath, runsDir, maxBytes, platform, artifactId } = params;
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return {
        ok: false,
        reason: 'required_artifact_missing',
        actualBytes: 0,
        message: `必需工件 ${artifactId} 的归档文件不存在。`,
      };
    }
    return {
      ok: false,
      reason: 'required_artifact_unreadable',
      actualBytes: 0,
      message: `无法读取必需工件 ${artifactId}：${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (lstat.isSymbolicLink()) {
    return {
      ok: false,
      reason: 'required_artifact_escape',
      actualBytes: 0,
      message: `必需工件 ${artifactId} 归档路径为符号链接，已拒绝读取。`,
    };
  }
  const realFile = realpathSafe(filePath);
  if (runsDir) {
    const realRunsRoot = realpathSafe(runsDir);
    if (
      !isWithinRootWin(realFile, realRunsRoot) ||
      foldPathKey(realFile, platform) === foldPathKey(realRunsRoot, platform)
    ) {
      return {
        ok: false,
        reason: 'required_artifact_escape',
        actualBytes: 0,
        message: `必需工件 ${artifactId} 归档路径越界，已拒绝读取。`,
      };
    }
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(realFile);
  } catch (err) {
    return {
      ok: false,
      reason: 'required_artifact_unreadable',
      actualBytes: 0,
      message: `无法检查必需工件 ${artifactId}：${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!stat.isFile()) {
    return {
      ok: false,
      reason: 'required_artifact_unreadable',
      actualBytes: 0,
      message: `必需工件 ${artifactId} 不是普通文件。`,
    };
  }
  if (stat.size > maxBytes) {
    return {
      ok: false,
      reason: REQUIRED_ARTIFACT_TOO_LARGE_REASON,
      actualBytes: stat.size,
      message: `必需工件 ${artifactId} 大小 ${stat.size} UTF-8 字节，超过单件上限 ${maxBytes} 字节。`,
    };
  }
  try {
    const raw = fs.readFileSync(realFile, 'utf8');
    const trimmed = raw.trim();
    const bytes = Buffer.byteLength(trimmed, 'utf8');
    if (bytes > maxBytes) {
      return {
        ok: false,
        reason: REQUIRED_ARTIFACT_TOO_LARGE_REASON,
        actualBytes: bytes,
        message: `必需工件 ${artifactId} 大小 ${bytes} UTF-8 字节，超过单件上限 ${maxBytes} 字节。`,
      };
    }
    return { ok: true, text: trimmed, bytes };
  } catch (err) {
    return {
      ok: false,
      reason: 'required_artifact_unreadable',
      actualBytes: 0,
      message: `无法读取必需工件 ${artifactId}：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function loadRequiredArtifactContent(
  item: RequiredArtifactInput,
  singleLimitBytes: number,
  defaultRunsDir: string | undefined,
  platform: NodeJS.Platform,
): LoadedRequiredContent {
  const effectiveRunsDir = item.runsDir ?? defaultRunsDir;
  if (item.changesRunId) {
    if (!effectiveRunsDir) {
      return {
        ok: false,
        reason: 'required_artifact_missing',
        actualBytes: 0,
        message: `必需工件 ${item.artifactId} 缺少 runsDir，无法加载冻结变更归档。`,
      };
    }
    const loaded = loadRequiredFrozenChangesArchive({
      runsDir: effectiveRunsDir,
      runId: item.changesRunId,
      maxBytes: singleLimitBytes,
      platform,
    });
    if (!loaded.ok) {
      if (loaded.code === 'too_large') {
        return {
          ok: false,
          reason: REQUIRED_ARTIFACT_TOO_LARGE_REASON,
          actualBytes: loaded.actualBytes,
          message: `必需工件 ${item.artifactId} 大小 ${loaded.actualBytes} UTF-8 字节，超过单件上限 ${singleLimitBytes} 字节。`,
        };
      }
      const reason =
        loaded.code === 'escape'
          ? 'required_artifact_escape'
          : loaded.code === 'missing'
            ? 'required_artifact_missing'
            : loaded.code === 'incomplete'
              ? 'required_artifact_incomplete'
              : 'required_artifact_unreadable';
      return {
        ok: false,
        reason,
        actualBytes: loaded.actualBytes,
        message: `必需工件 ${item.artifactId} 冻结变更加载失败：${loaded.message}`,
      };
    }
    return { ok: true, text: loaded.text, bytes: loaded.bytes };
  }

  const directText = nonEmpty(item.text);
  if (directText !== undefined) {
    const bytes = Buffer.byteLength(directText, 'utf8');
    if (bytes > singleLimitBytes) {
      return {
        ok: false,
        reason: REQUIRED_ARTIFACT_TOO_LARGE_REASON,
        actualBytes: bytes,
        message: `必需工件 ${item.artifactId} 大小 ${bytes} UTF-8 字节，超过单件上限 ${singleLimitBytes} 字节。`,
      };
    }
    return { ok: true, text: directText, bytes };
  }

  const reportPath = nonEmpty(item.reportPath);
  if (reportPath !== undefined) {
    return readRequiredUtf8FileExact({
      filePath: reportPath,
      runsDir: effectiveRunsDir,
      maxBytes: singleLimitBytes,
      platform,
      artifactId: item.artifactId,
    });
  }

  return {
    ok: false,
    reason: 'required_artifact_missing',
    actualBytes: 0,
    message: `必需工件 ${item.artifactId} 缺少完整正文或真实磁盘归档，禁止以截断预览冒充完整交付。`,
  };
}

/**
 * 必需工件分级交付核心（单件 64 KiB / 去重合计 128 KiB）：
 * - 按 dedupeKey 去重保序，严禁以截断摘录冒充必需工件完整交付；
 * - 任一单件 > 64 KiB 或去重合计 > 128 KiB 一律返回 required_artifact_too_large 并披露工件 ID 与所需字节。
 */
export function prepareRequiredArtifacts(
  items: readonly RequiredArtifactInput[],
  options?: PrepareRequiredArtifactsOptions,
): PrepareRequiredArtifactsResult {
  const singleLimitBytes = options?.singleLimitBytes ?? MAX_REQUIRED_ARTIFACT_BYTES;
  const totalLimitBytes = options?.totalLimitBytes ?? MAX_REQUIRED_ARTIFACTS_TOTAL_BYTES;
  const platform = options?.platform ?? process.platform;

  if (items.length === 0) {
    return {
      ok: true,
      sections: [],
      deliveredReplyPostIds: [],
      deliveredSourceKeys: [],
      deliveredPostIdsSet: new Set<number>(),
      totalBytes: 0,
      artifacts: [],
    };
  }

  const deduped: Array<{
    readonly item: RequiredArtifactInput;
    readonly extraSourceKeys: string[];
    readonly extraPostIds: number[];
  }> = [];
  const dedupeIndex = new Map<string, number>();

  for (const item of items) {
    const existingIdx = dedupeIndex.get(item.dedupeKey);
    if (existingIdx !== undefined) {
      const slot = deduped[existingIdx]!;
      if (item.sourceKey && item.sourceKey !== slot.item.sourceKey) {
        slot.extraSourceKeys.push(item.sourceKey);
      }
      if (
        typeof item.postId === 'number' &&
        Number.isSafeInteger(item.postId) &&
        item.postId > 0 &&
        item.postId !== slot.item.postId
      ) {
        slot.extraPostIds.push(item.postId);
      }
      continue;
    }
    dedupeIndex.set(item.dedupeKey, deduped.length);
    deduped.push({ item, extraSourceKeys: [], extraPostIds: [] });
  }

  const crossCaseBlocks: string[] = [];
  const inCaseBlocks: string[] = [];
  const deliveredReplyIdsSet = new Set<number>();
  const deliveredSourceKeysSet = new Set<string>();
  const summaries: PreparedRequiredArtifactSummary[] = [];
  let totalBytes = 0;

  for (const entry of deduped) {
    const { item } = entry;
    const loaded = loadRequiredArtifactContent(item, singleLimitBytes, options?.runsDir, platform);
    if (!loaded.ok) {
      if (loaded.reason === REQUIRED_ARTIFACT_TOO_LARGE_REASON) {
        return {
          ok: false,
          reason: REQUIRED_ARTIFACT_TOO_LARGE_REASON,
          artifactId: item.artifactId,
          oversizedArtifactIds: [item.artifactId],
          requiredBytes: loaded.actualBytes,
          limitBytes: singleLimitBytes,
          totalRequiredBytes: totalBytes + loaded.actualBytes,
          totalLimitBytes,
          message: loaded.message,
        };
      }
      return {
        ok: false,
        reason: loaded.reason,
        artifactId: item.artifactId,
        oversizedArtifactIds: [],
        requiredBytes: loaded.actualBytes,
        limitBytes: singleLimitBytes,
        totalRequiredBytes: totalBytes,
        totalLimitBytes,
        message: loaded.message,
      };
    }

    totalBytes += loaded.bytes;
    if (totalBytes > totalLimitBytes) {
      const involvedIds = [...summaries.map((s) => s.artifactId), item.artifactId];
      return {
        ok: false,
        reason: REQUIRED_ARTIFACT_TOO_LARGE_REASON,
        artifactId: item.artifactId,
        oversizedArtifactIds: involvedIds,
        requiredBytes: loaded.bytes,
        limitBytes: singleLimitBytes,
        totalRequiredBytes: totalBytes,
        totalLimitBytes,
        message: `本轮必需工件去重合计 ${totalBytes} UTF-8 字节（涉及 ${involvedIds.join('、')}），超过总上限 ${totalLimitBytes} 字节。`,
      };
    }

    summaries.push({
      artifactId: item.artifactId,
      dedupeKey: item.dedupeKey,
      category: item.category,
      bytes: loaded.bytes,
    });

    const rendered = `${item.label}\n${loaded.text}`;
    if (item.category === 'cross_case_source') {
      crossCaseBlocks.push(rendered);
    } else {
      inCaseBlocks.push(rendered);
    }

    if (typeof item.postId === 'number' && Number.isSafeInteger(item.postId) && item.postId > 0) {
      deliveredReplyIdsSet.add(item.postId);
    }
    for (const pid of entry.extraPostIds) deliveredReplyIdsSet.add(pid);

    if (item.sourceKey) deliveredSourceKeysSet.add(item.sourceKey);
    for (const sk of entry.extraSourceKeys) deliveredSourceKeysSet.add(sk);
  }

  const sections: string[] = [];
  if (crossCaseBlocks.length > 0) {
    sections.push(`[跨案交接材料]\n${crossCaseBlocks.join('\n\n')}`);
  }
  if (inCaseBlocks.length > 0) {
    sections.push(`[必需参考材料]\n${inCaseBlocks.join('\n\n')}`);
  }

  return {
    ok: true,
    sections,
    deliveredReplyPostIds: [...deliveredReplyIdsSet].sort((a, b) => a - b),
    deliveredSourceKeys: [...deliveredSourceKeysSet],
    deliveredPostIdsSet: deliveredReplyIdsSet,
    totalBytes,
    artifacts: summaries,
  };
}

/** 校验并装配必需工件：超限抛出 TOO_LARGE + required_artifact_too_large，其余缺档/越界抛出明确 ContractError。 */
export function assertRequiredArtifactsPrepared(
  items: readonly RequiredArtifactInput[],
  options?: PrepareRequiredArtifactsOptions,
): Extract<PrepareRequiredArtifactsResult, { readonly ok: true }> {
  const res = prepareRequiredArtifacts(items, options);
  if (res.ok) return res;
  if (res.reason === REQUIRED_ARTIFACT_TOO_LARGE_REASON) {
    throw new ContractError(ERROR_CODES.TOO_LARGE, res.message, {
      reason: REQUIRED_ARTIFACT_TOO_LARGE_REASON,
      details: {
        artifactId: res.artifactId,
        oversizedArtifactIds: res.oversizedArtifactIds,
        requiredBytes: res.requiredBytes,
        limitBytes: res.limitBytes,
        totalRequiredBytes: res.totalRequiredBytes,
        totalLimitBytes: res.totalLimitBytes,
      },
    });
  }
  throw new ContractError(ERROR_CODES.INVALID_INPUT, res.message, {
    reason: res.reason,
    details: { artifactId: res.artifactId },
  });
}
