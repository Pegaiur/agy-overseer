// packages/sidecar/src/agy-session-cleanup.ts — 闭案 AGY 持久会话目录安全回收与启动异常日志脱敏

import fs from 'node:fs';
import path from 'node:path';
import {
  isActiveRunStatus,
  parseV6RoomConfig,
  parseV6WorkerConfig,
} from '@ovsr/protocol';
import { foldPathKey, isWithinRootWin, realpathSafe } from '@ovsr/platform';
import {
  computePersistentGeminiDir,
  computePersistentSessionKey,
  computeWorkerGeminiDir,
} from '@ovsr/drivers';
import type { StoreHandle } from '@ovsr/store';

const AUTH_SCHEME_RE =
  /((?:["']?authorization["']?)\s*[:=]\s*)(?:"(?:Bearer|Basic|Token|Digest)\s+[^"\r\n]*"|'(?:Bearer|Basic|Token|Digest)\s+[^'\r\n]*'|(?:Bearer|Basic|Token|Digest)\s+(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"',;}\]\r\n]+))/gi;
const BEARER_RE = /\bBearer\s+(?:"[^"\r\n]*"|'[^'\r\n]*'|[A-Za-z0-9._~+/=-]{6,})/gi;
const SENSITIVE_KV_RE =
  /((?:["']?(?:ANTIGRAVITY_[A-Z0-9_]+|[A-Za-z0-9_.-]*(?:api[_-]?key|auth[_-]?token|access[_-]?token|csrf[_-]?token|peer[_-]?token|secret|password|passwd))["']?)\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"',;}\]\r\n]+)/gi;
const QUOTED_WIN_PATH_RE = /(["'])[A-Za-z]:(?:\\|\/)[^"'\r\n<>|]+\1/g;
const QUOTED_POSIX_PATH_RE = /(["'])\/(?:Users|home|root|var|tmp|private|etc|opt)\/[^"'\r\n<>|]+\1/g;
const WIN_ABS_PATH_RE = /(?<![A-Za-z0-9_])[A-Za-z]:(?:\\|\/)[^\s"',;}\]\r\n<>|]+(?:\s+(?:Files(?:\s*\(x86\))?|Data|Documents|Settings|Local|Roaming)[^\s"',;}\]\r\n<>|]*)*/g;
const UNC_PATH_RE = /\\\\[A-Za-z0-9._-]+\\[^\s"',;}\]\r\n<>|]+/g;
const POSIX_PRIVATE_PATH_RE =
  /(?<![A-Za-z0-9_:/])\/(?:Users|home|root|var|tmp|private|etc|opt)\/[^\s"',;}\]\r\n<>|]+/g;

/** 脱敏启动/结算异常日志（剥离控制字符、遮蔽含空格引号凭据与本机绝对路径）。 */
export function sanitizeEngineLogText(raw: unknown, maxChars = 200): string {
  const text = raw instanceof Error ? raw.message : String(raw ?? '');
  return text
    .replace(AUTH_SCHEME_RE, '$1[REDACTED]')
    .replace(BEARER_RE, 'Bearer [REDACTED]')
    .replace(SENSITIVE_KV_RE, '$1[REDACTED]')
    .replace(QUOTED_WIN_PATH_RE, '$1<redacted-path>$1')
    .replace(QUOTED_POSIX_PATH_RE, '$1<redacted-path>$1')
    .replace(UNC_PATH_RE, '<redacted-path>')
    .replace(WIN_ABS_PATH_RE, '<redacted-path>')
    .replace(POSIX_PRIVATE_PATH_RE, '<redacted-path>')
    .replace(/[\x00-\x1f\x7f\r\n]+/g, ' ')
    .trim()
    .slice(0, maxChars);
}

export interface AgySessionCleanupResult {
  readonly removedDirs: readonly string[];
  readonly skippedDirs: readonly string[];
}

/**
 * 闭案后安全清理本 Case 的 AGY 持久会话目录（`<worktreesDir>/gemini-case-<safeCase>-m<slot>`）：
 * - 严格锚定在 realpath(worktreesDir) 内，拒绝符号链接 / Junction 逃逸；
 * - 任一槽位仍存在活跃运行或未释放 unknown 占位时跳过该槽位，严禁破坏仍在运行的进程或未核实占位。
 */
export function cleanupClosedCaseAgySessionDirs(params: {
  readonly store: StoreHandle;
  readonly caseId: string;
  readonly worktreesDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly onCleanupError?: () => void;
}): AgySessionCleanupResult {
  const { store, caseId, worktreesDir } = params;
  const platform = params.platform ?? process.platform;
  if (!worktreesDir || worktreesDir.trim().length === 0) {
    return { removedDirs: [], skippedDirs: [] };
  }

  const caseDetail = store.queryCaseDetail(caseId, { viewer: 'internal_gather', limit: 1 });
  if (!caseDetail || caseDetail.state !== 'closed') {
    return { removedDirs: [], skippedDirs: [] };
  }

  const realRoot = realpathSafe(worktreesDir);
  const safeCase = caseId.replace(/[^A-Za-z0-9._-]/g, '_');
  const slotPrefix = `gemini-case-${safeCase}-m`;

  const lockedSessionKeys = new Set<string>();
  const lockedDirs = new Set<string>();
  const candidateDirs = new Set<string>();

  for (const r of caseDetail.runs) {
    const detail = store.queryRunDetail(r.runId, 'internal_gather');
    if (!detail) continue;
    const isLocked =
      isActiveRunStatus(detail.status) ||
      (detail.status === 'unknown' && detail.releasedAt === null);

    const gDir =
      typeof detail.binding['geminiDir'] === 'string' && detail.binding['geminiDir'].trim().length > 0
        ? detail.binding['geminiDir'].trim()
        : null;
    if (gDir && path.basename(gDir).startsWith(slotPrefix)) {
      candidateDirs.add(gDir);
      if (isLocked) lockedDirs.add(foldPathKey(realpathSafe(gDir), platform));
    }
    if (isLocked && detail.sessionKey) {
      lockedSessionKeys.add(detail.sessionKey);
    }
  }

  // 兜底枚举 1..max(8, nextInlineSlot - 1) 成员槽位持久目录（兼容删席补入第 9 及以上槽位与历史无 binding.geminiDir 物理目录）
  // 严格限定前缀 gemini-case-<safeCase>-m，绝不误删借入持久 Worker 的 gemini-worker-<safeWorkerId>
  const v6Room = parseV6RoomConfig(caseDetail.config['v6']);
  const maxSlot = Math.max(8, (v6Room?.nextInlineSlot ?? 9) - 1);
  for (let slot = 1; slot <= maxSlot; slot += 1) {
    const expected = computePersistentGeminiDir(realRoot, caseId, slot);
    const key = computePersistentSessionKey(caseId, slot);
    if (lockedSessionKeys.has(key)) {
      lockedDirs.add(foldPathKey(expected, platform));
      continue;
    }
    if (fs.existsSync(expected)) {
      candidateDirs.add(expected);
    }
  }

  const removedDirs: string[] = [];
  const skippedDirs: string[] = [];

  for (const dir of candidateDirs) {
    const absDir = path.resolve(dir);
    if (!fs.existsSync(absDir)) continue;
    try {
      if (fs.lstatSync(absDir).isSymbolicLink()) {
        skippedDirs.push(absDir);
        continue;
      }
      const realDir = realpathSafe(absDir);
      if (
        !isWithinRootWin(realDir, realRoot) ||
        foldPathKey(realDir, platform) === foldPathKey(realRoot, platform) ||
        !path.basename(realDir).startsWith(slotPrefix)
      ) {
        skippedDirs.push(absDir);
        continue;
      }
      if (lockedDirs.has(foldPathKey(realDir, platform))) {
        skippedDirs.push(realDir);
        continue;
      }
      fs.rmSync(realDir, { recursive: true, force: true });
      removedDirs.push(realDir);
    } catch {
      skippedDirs.push(absDir);
      params.onCleanupError?.();
    }
  }

  return { removedDirs, skippedDirs };
}

/**
 * 退役后安全清理指定 V6 Worker 的持久 AGY 会话目录（`<worktreesDir>/gemini-worker-<safeWorkerId>`）：
 * - 仅当 Worker 处于 `state === 'closed'` 且跨全部参与房零活跃/未释放 Run 时允许删除；
 * - 严格 realpathSafe 锚定在 worktreesDir 内，拒绝符号链接 / Junction 逃逸。
 */
export function cleanupRetiredWorkerAgySessionDir(params: {
  readonly store: StoreHandle;
  readonly workerId: string;
  readonly worktreesDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly onCleanupError?: () => void;
}): AgySessionCleanupResult {
  const { store, workerId, worktreesDir } = params;
  const platform = params.platform ?? process.platform;
  if (!worktreesDir || worktreesDir.trim().length === 0) {
    return { removedDirs: [], skippedDirs: [] };
  }

  const workerDetail = store.queryCaseDetail(workerId, { viewer: 'internal_gather', limit: 1 });
  if (!workerDetail || workerDetail.state !== 'closed') {
    return { removedDirs: [], skippedDirs: [] };
  }
  const v6Worker = parseV6WorkerConfig(workerDetail.config['v6']);
  if (!v6Worker) {
    return { removedDirs: [], skippedDirs: [] };
  }

  let history: ReturnType<StoreHandle['queryWorkerRunHistory']> = [];
  try {
    history = store.queryWorkerRunHistory(workerId);
  } catch {
    return { removedDirs: [], skippedDirs: [] };
  }
  const hasUnreleased = history.some(
    (r) => isActiveRunStatus(r.status) || r.releasedAt === null,
  );
  const realRoot = realpathSafe(worktreesDir);
  const safeWorker = workerId.replace(/[^A-Za-z0-9._-]/g, '_');
  const expectedBase = `gemini-worker-${safeWorker}`;
  const expectedDir = computeWorkerGeminiDir(realRoot, workerId);

  if (hasUnreleased) {
    return {
      removedDirs: [],
      skippedDirs: fs.existsSync(expectedDir) ? [expectedDir] : [],
    };
  }
  if (!fs.existsSync(expectedDir)) {
    return { removedDirs: [], skippedDirs: [] };
  }

  try {
    if (fs.lstatSync(expectedDir).isSymbolicLink()) {
      return { removedDirs: [], skippedDirs: [expectedDir] };
    }
    const realDir = realpathSafe(expectedDir);
    if (
      !isWithinRootWin(realDir, realRoot) ||
      foldPathKey(realDir, platform) === foldPathKey(realRoot, platform) ||
      path.basename(realDir) !== expectedBase
    ) {
      return { removedDirs: [], skippedDirs: [expectedDir] };
    }
    fs.rmSync(realDir, { recursive: true, force: true });
    return { removedDirs: [realDir], skippedDirs: [] };
  } catch {
    params.onCleanupError?.();
    return { removedDirs: [], skippedDirs: [expectedDir] };
  }
}

/** 统一按实体类型清理已关闭/已退役实体的 AGY 会话目录（V6 Worker 仅清自身目录，Case 仅清内联席目录）。 */
export function cleanupClosedEntityAgySessionDirs(params: {
  readonly store: StoreHandle;
  readonly caseId: string;
  readonly worktreesDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly onCleanupError?: () => void;
}): AgySessionCleanupResult {
  if (!params.worktreesDir || params.worktreesDir.trim().length === 0) {
    return { removedDirs: [], skippedDirs: [] };
  }
  const detail = params.store.queryCaseDetail(params.caseId, {
    viewer: 'internal_gather',
    limit: 1,
  });
  if (detail && parseV6WorkerConfig(detail.config['v6']) !== null) {
    return cleanupRetiredWorkerAgySessionDir({
      store: params.store,
      workerId: params.caseId,
      worktreesDir: params.worktreesDir,
      platform: params.platform,
      onCleanupError: params.onCleanupError,
    });
  }
  return cleanupClosedCaseAgySessionDirs(params);
}
