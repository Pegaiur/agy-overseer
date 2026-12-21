// Case 结算编排模块（Sidecar 层）：
// 严格按规格顺序结算：
// 执行结算 → 冻结交付产物（scope 裁剪）→ 短事务追加 Post 与更新 Run → 校验当前 Case 状态/segment/Q
// → 必要时写唯一齐卷广播 → 检查预算与现场并预留后续 Run → 提交事务 → 异步启动（发送前重查）→ 发送 .done 唤醒信号。
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { extractTextPreview } from '../shared/contract.mjs';
import { normalizeWinPath } from '../shared/paths.mjs';
import { classifyReviewVerdict, createOvsrActionScanner, validateStageAction } from '../shared/peer.mjs';
import {
  MAX_FROZEN_ADDED_FILE_BYTES,
  detectUnverifiedStop,
  isPlainObject,
  isProtocolStage,
  isTerminalRunStatus,
} from '../shared/primitives.mjs';
import {
  createReviewBasis,
  evaluateReworkSettlement,
  normalizeTurnContext,
} from '../shared/protocol.mjs';
import {
  isSafeRunIdSegment,
  resolveAuthorizedArtifactPathForDir,
  trimIncompleteUtf8Head,
  trimIncompleteUtf8Tail,
} from '../platform/fs-security.mjs';
import { evaluateEndTurnAction } from './peer.mjs';

const MAX_SETTLEMENT_REPORT_BYTES = 512 * 1024;
const MAX_SETTLEMENT_TAIL_BYTES = 64 * 1024;
const MAX_FROZEN_MANIFEST_BYTES = 256 * 1024;
const COMPARE_CHUNK_BYTES = 64 * 1024;

function isNewProtocolCase(caseRecord) {
  return Number(caseRecord?.config?.protocolVersion ?? 0) >= 1;
}

function sanitizeReasonToken(raw, fallback = 'material_unavailable') {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128 || /[\x00-\x1f\x7f\s]/.test(trimmed)) return fallback;
  return trimmed;
}

function resolveRunStage(caseRecord, run, triggerPost) {
  if (isProtocolStage(run?.input?.turnContext?.stage)) {
    return run.input.turnContext.stage;
  }
  const phase = run?.input?.phase ?? triggerPost?.payload?.phase ?? null;
  if (isProtocolStage(phase)) return phase;
  if (caseRecord?.template === 'single') return 'single';
  if (caseRecord?.template === 'consult') return 'consult';
  if (caseRecord?.template === 'salon') {
    return triggerPost?.payload?.independentReview === true ? 'salon_blind' : 'salon_turn';
  }
  if (triggerPost?.kind === 'solicit' && triggerPost.payload?.independentReview === true) {
    return 'review';
  }
  return run?.access === 'write' ? 'implement' : 'review';
}

function sortedUniqueStrings(arr) {
  if (!Array.isArray(arr)) return [];
  return [...new Set(arr.filter((s) => typeof s === 'string' && s.length > 0))].sort();
}

function sameStringArray(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function areFilesByteEqual(pathA, pathB) {
  let fdA;
  let fdB;
  try {
    fdA = fs.openSync(pathA, 'r');
    fdB = fs.openSync(pathB, 'r');
    const stA = fs.fstatSync(fdA);
    const stB = fs.fstatSync(fdB);
    if (!stA.isFile() || !stB.isFile()) {
      return { comparable: false, reason: 'not_file' };
    }
    if (stA.size !== stB.size) {
      return { comparable: true, equal: false };
    }
    if (stA.size === 0) {
      return { comparable: true, equal: true };
    }
    const bufA = Buffer.allocUnsafe(Math.min(COMPARE_CHUNK_BYTES, stA.size));
    const bufB = Buffer.allocUnsafe(Math.min(COMPARE_CHUNK_BYTES, stB.size));
    let offset = 0;
    while (offset < stA.size) {
      const want = Math.min(COMPARE_CHUNK_BYTES, stA.size - offset);
      const nA = fs.readSync(fdA, bufA, 0, want, offset);
      const nB = fs.readSync(fdB, bufB, 0, want, offset);
      if (nA !== nB || nA <= 0) {
        return { comparable: false, reason: 'short_read' };
      }
      if (!bufA.subarray(0, nA).equals(bufB.subarray(0, nB))) {
        return { comparable: true, equal: false };
      }
      offset += nA;
    }
    return { comparable: true, equal: true };
  } catch {
    return { comparable: false, reason: 'compare_io_error' };
  } finally {
    if (fdA !== undefined) {
      try { fs.closeSync(fdA); } catch {}
    }
    if (fdB !== undefined) {
      try { fs.closeSync(fdB); } catch {}
    }
  }
}

function resolveAuthorizedFrozenJsonPath(runsDir, runId, rawFilesPath) {
  if (typeof runsDir !== 'string' || !runsDir.trim() || !isSafeRunIdSegment(runId)) return null;
  if (typeof rawFilesPath !== 'string' || !rawFilesPath.trim()) return null;
  try {
    const baseDir = path.resolve(runsDir, runId);
    const expectedPath = path.resolve(baseDir, 'files.json');
    const rawResolved = path.resolve(rawFilesPath);
    const realBase = fs.realpathSync(baseDir);
    const realExpected = fs.realpathSync(expectedPath);
    const realTarget = fs.realpathSync(rawResolved);
    const normBase = normalizeWinPath(realBase).toLowerCase();
    const normExpected = normalizeWinPath(realExpected).toLowerCase();
    const normTarget = normalizeWinPath(realTarget).toLowerCase();
    const prefix = normBase.endsWith('\\') ? normBase : `${normBase}\\`;
    if (!normTarget.startsWith(prefix) || normTarget !== normExpected) return null;
    return realTarget;
  } catch {
    return null;
  }
}

function readAuthorizedFrozenManifest(runsDir, runId, filesPath) {
  if (typeof runsDir !== 'string' || !runsDir.trim() || !isSafeRunIdSegment(runId)) {
    return { ok: false, reason: 'invalid_archive' };
  }
  const realFilesPath = resolveAuthorizedFrozenJsonPath(runsDir, runId, filesPath);
  if (!realFilesPath) return { ok: false, reason: 'files_missing' };
  let fd;
  try {
    fd = fs.openSync(realFilesPath, 'r');
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_FROZEN_MANIFEST_BYTES) {
      return { ok: false, reason: 'files_invalid' };
    }
    const buf = Buffer.allocUnsafe(st.size);
    let read = 0;
    while (read < st.size) {
      const n = fs.readSync(fd, buf, read, st.size - read, read);
      if (n <= 0) break;
      read += n;
    }
    const parsed = JSON.parse(buf.subarray(0, read).toString('utf8'));
    if (!isPlainObject(parsed)) return { ok: false, reason: 'files_invalid' };
    const changed = sortedUniqueStrings(parsed.changed);
    const added = sortedUniqueStrings(parsed.added);
    const deleted = sortedUniqueStrings(parsed.deleted);
    const addedMap = new Map();
    if (Array.isArray(parsed.addedFiles)) {
      for (const af of parsed.addedFiles) {
        if (!isPlainObject(af) || typeof af.path !== 'string' || !af.path || typeof af.frozenPath !== 'string') {
          continue;
        }
        addedMap.set(af.path, {
          path: af.path,
          frozenPath: af.frozenPath,
          truncated: af.truncated === true,
          bytes: Number.isSafeInteger(af.bytes) ? af.bytes : null,
        });
      }
    }
    return {
      ok: true,
      realFilesPath,
      changed,
      added,
      deleted,
      addedMap,
      diffTruncated: parsed.diffTruncated === true,
      hasAddedTruncated: [...addedMap.values()].some((f) => f.truncated),
    };
  } catch {
    return { ok: false, reason: 'files_read_failed' };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function resolveAuthorizedAddedFilePath(runsDir, runId, relPath, rawFrozenPath) {
  if (typeof runsDir !== 'string' || !runsDir.trim() || !isSafeRunIdSegment(runId)) return null;
  if (typeof rawFrozenPath !== 'string' || !rawFrozenPath.trim()) return null;
  try {
    const candidate = path.resolve(runsDir, runId, 'added', ...relPath.split('/'));
    const realBase = fs.realpathSync(path.resolve(runsDir, runId));
    const realTarget = fs.realpathSync(candidate);
    const normBase = normalizeWinPath(realBase).toLowerCase();
    const normTarget = normalizeWinPath(realTarget).toLowerCase();
    const prefix = normBase.endsWith('\\') ? normBase : `${normBase}\\`;
    if (!normTarget.startsWith(prefix)) return null;
    const st = fs.statSync(realTarget);
    if (!st.isFile() || st.size > MAX_FROZEN_ADDED_FILE_BYTES) return null;
    return realTarget;
  } catch {
    return null;
  }
}

function compareFrozenMaterials({
  runsDir,
  curRunId,
  curManifest,
  curRealDiffPath,
  prevRunId,
  prevFilesPath,
  prevDiffPath,
}) {
  const prevManifestRes = readAuthorizedFrozenManifest(runsDir, prevRunId, prevFilesPath);
  if (!prevManifestRes.ok) return { comparable: false, reason: prevManifestRes.reason };
  const prevRealDiffPath = resolveAuthorizedArtifactPathForDir(runsDir, prevRunId, prevDiffPath, 'diff');
  if (!prevRealDiffPath) return { comparable: false, reason: 'prev_diff_missing' };

  if (
    !sameStringArray(curManifest.changed, prevManifestRes.changed) ||
    !sameStringArray(curManifest.added, prevManifestRes.added) ||
    !sameStringArray(curManifest.deleted, prevManifestRes.deleted)
  ) {
    return { comparable: true, equal: false };
  }
  if (curManifest.diffTruncated || prevManifestRes.diffTruncated) {
    return { comparable: false, reason: 'diff_truncated' };
  }
  const diffCmp = areFilesByteEqual(curRealDiffPath, prevRealDiffPath);
  if (!diffCmp.comparable || !diffCmp.equal) return diffCmp;

  for (const relPath of curManifest.added) {
    const curAf = curManifest.addedMap.get(relPath);
    const prevAf = prevManifestRes.addedMap.get(relPath);
    if (!curAf || !prevAf) return { comparable: false, reason: 'added_metadata_missing' };
    if (curAf.truncated || prevAf.truncated) return { comparable: false, reason: 'added_truncated' };
    if (curAf.bytes !== null && prevAf.bytes !== null && curAf.bytes !== prevAf.bytes) {
      return { comparable: true, equal: false };
    }
    const curAddedPath = resolveAuthorizedAddedFilePath(runsDir, curRunId, relPath, curAf.frozenPath);
    const prevAddedPath = resolveAuthorizedAddedFilePath(runsDir, prevRunId, relPath, prevAf.frozenPath);
    if (!curAddedPath || !prevAddedPath) return { comparable: false, reason: 'added_missing' };
    const fileCmp = areFilesByteEqual(curAddedPath, prevAddedPath);
    if (!fileCmp.comparable || !fileCmp.equal) return fileCmp;
  }
  return { comparable: true, equal: true };
}

function findPreviousValidDelivery({ store = null, caseRecord, currentRun }) {
  const refId = currentRun?.input?.turnContext?.deliveryPostId ?? currentRun?.input?.deliveryPostId ?? caseRecord?.currentV ?? null;
  if (Number.isSafeInteger(refId) && refId >= 1) {
    const hitFromStore = store?.posts?.getPostById
      ? store.posts.getPostById(refId, { viewer: 'internal_gather' })
      : null;
    if (
      hitFromStore &&
      hitFromStore.caseId === caseRecord?.id &&
      hitFromStore.kind === 'delivery' &&
      hitFromStore.payload?.isValidDelivery !== false &&
      hitFromStore.sourceRunId !== currentRun?.id
    ) {
      return hitFromStore;
    }
    const posts = Array.isArray(caseRecord?.posts) ? caseRecord.posts : [];
    const hit = posts.find(
      (p) => p && p.id === refId && p.kind === 'delivery' && p.payload?.isValidDelivery !== false && p.sourceRunId !== currentRun?.id,
    );
    if (hit) return hit;
  }
  const allDeliveries = store?.posts?.listPostsByCaseAndKind && caseRecord?.id
    ? store.posts.listPostsByCaseAndKind(caseRecord.id, 'delivery', { viewer: 'internal_gather' })
    : (Array.isArray(caseRecord?.posts) ? caseRecord.posts : []);
  for (let i = allDeliveries.length - 1; i >= 0; i -= 1) {
    const p = allDeliveries[i];
    if (p && p.kind === 'delivery' && p.payload?.isValidDelivery !== false && p.sourceRunId !== currentRun?.id) {
      return p;
    }
  }
  return null;
}

function buildDeliveryReviewBasis({ store = null, caseRecord, run, frozenResult, effectiveStage, runsDir }) {
  const wsMode = caseRecord?.config?.workspace?.mode || 'direct';
  const scope = Array.isArray(caseRecord?.config?.workspace?.scope)
    ? caseRecord.config.workspace.scope.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim())
    : [];

  if (wsMode === 'direct') {
    return {
      reviewBasis: createReviewBasis({
        kind: 'live',
        workspaceId: run.workspaceId ?? null,
        ...(scope.length > 0 ? { scope } : {}),
      }),
      manifest: null,
    };
  }

  // worktree / reuse 仅对写交付冻结产物
  if (run.access !== 'write') {
    return { reviewBasis: null, manifest: null };
  }

  if (!frozenResult.filesPath || !frozenResult.diffPath) {
    return {
      reviewBasis: createReviewBasis({
        kind: 'unavailable',
        reason: sanitizeReasonToken(frozenResult.freezeWarning || 'frozen_artifacts_missing', 'frozen_artifacts_missing'),
      }),
      manifest: null,
    };
  }

  const curManifest = readAuthorizedFrozenManifest(runsDir, run.id, frozenResult.filesPath);
  const curRealDiffPath = resolveAuthorizedArtifactPathForDir(runsDir, run.id, frozenResult.diffPath, 'diff');
  if (!curManifest.ok || !curRealDiffPath) {
    return {
      reviewBasis: createReviewBasis({
        kind: 'unavailable',
        reason: sanitizeReasonToken(curManifest.ok ? 'diff_missing' : curManifest.reason, 'frozen_artifacts_unavailable'),
      }),
      manifest: null,
    };
  }

  const changedCount = curManifest.changed.length;
  const addedCount = curManifest.added.length;
  const deletedCount = curManifest.deleted.length;
  let hasChanges = changedCount + addedCount + deletedCount > 0;
  let truncated = curManifest.diffTruncated || curManifest.hasAddedTruncated;

  // 返工且相对基线存在改动时，逐字节对比上一有效交付的冻结材料（零 git write-tree、零额外哈希设施）
  // 无法客观证实相对上一版确有变化时（前版缺失、产物缺失、读取失败或截断），严禁按 hasChanges:true 放行隐式 changed
  if (hasChanges && effectiveStage === 'rework') {
    const prevDelivery = findPreviousValidDelivery({ store, caseRecord, currentRun: run });
    const prevBasis = prevDelivery?.payload?.reviewBasis;
    const prevFilesPath = prevDelivery?.payload?.filesPath ?? prevBasis?.filesPath ?? null;
    const prevDiffPath = prevDelivery?.payload?.diffPath ?? prevBasis?.diffPath ?? null;
    const prevRunId = prevDelivery?.sourceRunId ?? prevDelivery?.payload?.runId ?? null;
    if (!prevDelivery || !prevFilesPath || !prevDiffPath || !prevRunId || prevRunId === run.id) {
      return {
        reviewBasis: createReviewBasis({
          kind: 'unavailable',
          reason: !prevDelivery ? 'prev_delivery_missing' : 'prev_artifacts_missing',
        }),
        manifest: curManifest,
      };
    }
    const cmp = compareFrozenMaterials({
      runsDir,
      curRunId: run.id,
      curManifest,
      curRealDiffPath,
      prevRunId,
      prevFilesPath,
      prevDiffPath,
    });
    if (!cmp.comparable) {
      return {
        reviewBasis: createReviewBasis({
          kind: 'unavailable',
          reason: sanitizeReasonToken(cmp.reason, 'frozen_compare_unavailable'),
        }),
        manifest: curManifest,
      };
    }
    if (cmp.equal) {
      hasChanges = false;
    }
  }

  return {
    reviewBasis: createReviewBasis({
      kind: 'frozen',
      filesPath: frozenResult.filesPath,
      diffPath: frozenResult.diffPath,
      hasChanges,
      changedCount,
      addedCount,
      deletedCount,
      ...(truncated ? { truncated: true } : {}),
    }),
    manifest: curManifest,
  };
}

function resolveArtifactDirSafe(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  const trimmed = filePath.trim();
  if (/^[a-zA-Z]:[\\/]/.test(trimmed) || /^[/\\]{2}\?[/\\]/.test(trimmed)) {
    return normalizeWinPath(path.win32.dirname(trimmed));
  }
  return path.dirname(trimmed);
}

/**
 * 在已授权的 runsDir/<runId> 边界内有界读取冻结报告正文（并单遍流式扫描全报告 ovsr-action 围栏），
 * 供 parseOvsrAction 与评审结论判定使用（绝不回退截断 preview）。
 */
function readAuthorizedReportTextBounded({
  runsDir,
  runId,
  reportPath,
  maxBytes = MAX_SETTLEMENT_REPORT_BYTES,
  tailBytes = MAX_SETTLEMENT_TAIL_BYTES,
}) {
  const emptyRes = {
    ok: true,
    text: '',
    tailText: '',
    truncated: false,
    actionScan: null,
    readError: null,
  };
  const failRes = (readError) => ({ ...emptyRes, ok: false, readError });
  if (typeof reportPath !== 'string' || !reportPath.trim()) return emptyRes;
  if (typeof runsDir !== 'string' || !runsDir.trim()) return failRes('runs_dir_missing');
  if (!isSafeRunIdSegment(runId)) return failRes('invalid_run_id');
  try {
    const realTarget = resolveAuthorizedArtifactPathForDir(runsDir, runId, reportPath, 'report');
    if (!realTarget) return failRes('report_missing');
    const fd = fs.openSync(realTarget, 'r');
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) return failRes('report_not_file');
      if (st.size === 0) return emptyRes;
      const toRead = Math.min(st.size, maxBytes);
      const buf = Buffer.allocUnsafe(toRead);
      let read = 0;
      while (read < toRead) {
        const n = fs.readSync(fd, buf, read, toRead - read, read);
        if (n <= 0) break;
        read += n;
      }
      const validLen = trimIncompleteUtf8Tail(buf, read, st.size);
      const text = buf.subarray(0, validLen).toString('utf8').replace(/\0/g, '');
      const truncated = read < st.size;
      if (!truncated) {
        return {
          ...emptyRes,
          text,
          truncated: false,
        };
      }
      // 单遍 O(1) 内存流式扫描 [0, st.size) 全部行，并滚动保留末尾 tailBytes 供评审结论文本使用
      const decoder = new StringDecoder('utf8');
      const scanner = createOvsrActionScanner();
      let tailRing = buf.subarray(Math.max(0, read - tailBytes), read);
      const pushTail = (slice) => {
        if (slice.length === 0) return;
        if (slice.length >= tailBytes) {
          tailRing = Buffer.from(slice.subarray(slice.length - tailBytes));
          return;
        }
        const combined = tailRing.length + slice.length <= tailBytes
          ? Buffer.concat([tailRing, slice])
          : Buffer.concat([tailRing.subarray(tailRing.length + slice.length - tailBytes), slice]);
        tailRing = combined;
      };

      scanner.feed(decoder.write(buf.subarray(0, read)));
      const chunkBuf = Buffer.allocUnsafe(64 * 1024);
      let pos = read;
      while (pos < st.size) {
        const chunkWant = Math.min(chunkBuf.length, st.size - pos);
        const n = fs.readSync(fd, chunkBuf, 0, chunkWant, pos);
        if (n <= 0) break;
        const slice = chunkBuf.subarray(0, n);
        scanner.feed(decoder.write(slice));
        pushTail(slice);
        pos += n;
      }
      const tailCarry = decoder.end();
      if (tailCarry) scanner.feed(tailCarry);
      const actionScan = scanner.finish();
      const utf8HeadSkip = trimIncompleteUtf8Head(tailRing);
      const tailText = tailRing.subarray(utf8HeadSkip).toString('utf8').replace(/\0/g, '');
      return {
        ok: true,
        text,
        tailText,
        truncated: true,
        actionScan,
        readError: null,
      };
    } finally {
      try { fs.closeSync(fd); } catch {}
    }
  } catch (err) {
    return failRes(err?.details?.reason || err?.code || err?.message || 'report_read_failed');
  }
}

function normalizeOutcome(rawOutcome) {
  if (!isPlainObject(rawOutcome)) {
    return {
      status: 'unknown',
      reason: 'invalid_outcome',
      message: '适配器未返回合法终态对象。',
      binding: null,
      result: {},
      reportText: '',
    };
  }
  const rawStatus = isTerminalRunStatus(rawOutcome.status) ? rawOutcome.status : 'unknown';
  const rawReason = typeof rawOutcome.reason === 'string' ? rawOutcome.reason : null;
  const result = isPlainObject(rawOutcome.result) ? { ...rawOutcome.result } : {};
  const reportText =
    (typeof rawOutcome.reportText === 'string' && rawOutcome.reportText) ||
    (typeof result.reportText === 'string' && result.reportText) ||
    (typeof rawOutcome.text === 'string' && rawOutcome.text) ||
    (typeof result.text === 'string' && result.text) ||
    (typeof result.body === 'string' && result.body) ||
    '';
  // R1：完整报告正文仅留内存临时变量，严禁写回 result.reportText
  delete result.reportText;

  // P0-2：凡非 cancelled_before_send 且存在明确未停稳证据者一律收口为 unknown（绝不落 completed 或释锁）
  const unverified = detectUnverifiedStop(rawOutcome, rawStatus, rawReason);
  const status = unverified.unverified ? 'unknown' : rawStatus;
  const reason = unverified.unverified && rawStatus !== 'unknown' ? unverified.reason : rawReason;
  if (unverified.unverified && rawStatus !== 'unknown') {
    result.originalStatus = rawStatus;
    if (rawReason) result.originalReason = rawReason;
  }
  if (rawOutcome.stopEvidence && !result.stopEvidence) {
    result.stopEvidence = rawOutcome.stopEvidence;
  }
  if (rawOutcome.stopVerified !== undefined && result.stopVerified === undefined) {
    result.stopVerified = rawOutcome.stopVerified;
  }
  if (Array.isArray(rawOutcome.warnings) && rawOutcome.warnings.length > 0) {
    result.warnings = [...new Set([...(Array.isArray(result.warnings) ? result.warnings : []), ...rawOutcome.warnings])];
  }
  return {
    status,
    reason,
    preStartBlocked: rawOutcome.preStartBlocked === true,
    message: typeof rawOutcome.message === 'string' ? rawOutcome.message : null,
    activityText: typeof rawOutcome.activityText === 'string' ? rawOutcome.activityText : null,
    binding: isPlainObject(rawOutcome.binding) ? rawOutcome.binding : null,
    result,
    reportText,
  };
}

/**
 * 创建统一 Case Run 结算器。
 */
export function createCaseSettlement({
  store,
  worktreeManager = null,
  signals = null,
  peerCoordinator,
  advancer,
  scheduleLaunchBatch,
  getInstanceId,
  isRunStopping = () => false,
  markPendingHandoverStart = null,
  markPendingHandoverEnd = null,
  transitionCaseWaiting = null,
  runsDir = null,
  clock = () => Date.now(),
}) {
  function emitSignalSafe(signalId, status, endedAt = clock()) {
    if (!signals || typeof signals.emitSettled !== 'function') return;
    try {
      Promise.resolve(signals.emitSettled({ runId: signalId, status, endedAt })).catch(() => {});
    } catch {}
  }

  /**
   * 冻结交付产物（scope 裁剪）：若驱动尚未自行写出 diffPath/filesPath，且本 Run 为 write + worktree，
   * 在进入 SQLite 结算事务之前完成 inspectChanges 与 freezeArtifacts。
   */
  async function freezeArtifactsIfNeeded({ caseRecord, run, outcome }) {
    const result = { ...(outcome.result || {}) };
    const reportText = outcome.reportText;
    const scope = Array.isArray(caseRecord?.config?.workspace?.scope)
      ? caseRecord.config.workspace.scope
      : [];

    const hasDriverFrozen = Boolean(result.diffPath && result.filesPath);
    const worktreePath =
      outcome.binding?.worktree ||
      run.binding?.worktree ||
      (caseRecord.workspaces || []).find((ws) => ws.id === run.workspaceId && ws.kind === 'worktree')?.checkoutRoot ||
      null;
    const baselineCommit =
      outcome.binding?.baselineCommit ||
      run.binding?.baselineCommit ||
      (caseRecord.workspaces || []).find((ws) => ws.id === run.workspaceId)?.baseCommit ||
      null;
    const cwdRel =
      outcome.binding?.cwdRel ||
      run.binding?.cwdRel ||
      (caseRecord.workspaces || []).find((ws) => ws.id === run.workspaceId)?.lifecycle?.cwdRel ||
      '';

    if (
      run.access === 'write' &&
      !hasDriverFrozen &&
      worktreePath &&
      baselineCommit &&
      worktreeManager &&
      typeof worktreeManager.inspectChanges === 'function' &&
      typeof worktreeManager.freezeArtifacts === 'function' &&
      outcome.status !== 'unknown'
    ) {
      try {
        const changes = await worktreeManager.inspectChanges({
          worktreePath,
          baselineCommit,
          scope,
          cwdRel,
        });
        const frozen = await worktreeManager.freezeArtifacts({
          runId: run.id,
          runsDir,
          worktreePath,
          changes,
          scope,
          cwdRel,
          reportText,
          beforeImages: [],
        });
        result.diffPath = frozen.diffPath;
        result.filesPath = frozen.filesPath;
        if (frozen.reportPath) result.reportPath = frozen.reportPath;
        result.changed = changes.changed;
        result.added = changes.added;
        result.deleted = changes.deleted;
        result.outOfScope = Array.isArray(changes.outOfScope) ? changes.outOfScope : [];
        if (Array.isArray(changes.scopeGaps) && changes.scopeGaps.length > 0) {
          result.scopeGaps = changes.scopeGaps;
        }
        result.addedFiles = frozen.addedFiles;
      } catch (err) {
        result.freezeWarning = err?.message || 'freeze_artifacts_failed';
      }
    } else if (!result.reportPath && reportText.trim() && worktreeManager && typeof worktreeManager.freezeReport === 'function') {
      try {
        const fr = await worktreeManager.freezeReport({
          runId: run.id,
          runsDir,
          reportText,
          beforeImages: [],
        });
        if (fr.reportPath) result.reportPath = fr.reportPath;
      } catch (err) {
        result.freezeWarning = err?.message || 'freeze_report_failed';
      }
    } else if (!result.reportPath && reportText.trim() && typeof runsDir === 'string' && runsDir.trim() && isSafeRunIdSegment(run.id)) {
      // R1：无 worktreeManager 时亦将全文落盘 report.md，供 artifact/prepareCaseContext 按需读取，不在 SQLite 复制长全文
      try {
        const cleanedReport = reportText.replace(/\0/g, '');
        const rawDir = path.join(runsDir, run.id);
        const runDir = /^[a-zA-Z]:[\\/]/.test(rawDir) || /^[/\\]{2}\?[/\\]/.test(rawDir)
          ? normalizeWinPath(rawDir)
          : path.resolve(rawDir);
        await fs.promises.mkdir(runDir, { recursive: true });
        const reportPath = /^[a-zA-Z]:[\\/]/.test(runDir) || /^[/\\]{2}\?[/\\]/.test(runDir)
          ? normalizeWinPath(path.win32.join(runDir, 'report.md'))
          : path.join(runDir, 'report.md');
        await fs.promises.writeFile(reportPath, cleanedReport, 'utf8');
        result.reportPath = reportPath;
        result.reportBytes = Buffer.byteLength(cleanedReport, 'utf8');
      } catch (err) {
        result.freezeWarning = err?.message || 'freeze_report_failed';
      }
    }

    // R1：normalizeOutcome 已剥离 reportText，此处仅补齐有界预览
    if (typeof result.preview === 'string' && result.preview.trim()) {
      result.preview = extractTextPreview(result.preview, 180);
    } else if (reportText.trim()) {
      result.preview = extractTextPreview(reportText, 180);
    }
    if (typeof result.reportPreview === 'string' && result.reportPreview.trim()) {
      result.reportPreview = extractTextPreview(result.reportPreview, 400);
    } else if (reportText.trim()) {
      result.reportPreview = extractTextPreview(reportText, 400);
    }

    return result;
  }

  /**
   * 完整执行单个 Run 的结算与推进（严禁在 settleRun 与 gather 广播/预留间插入 await）。
   */
  async function settleRunAndAdvance({
    runId,
    rawOutcome,
    enqueueRunLifecycle,
    refundBudget = false,
    returnHoldPostId = null,
  }) {
    const activeInstanceId = getInstanceId();
    const initialRun = store.getRun(runId, { viewer: 'internal_gather' });
    if (!initialRun) return { settled: false, reason: 'not_found' };
    if (isTerminalRunStatus(initialRun.status)) {
      return { settled: false, alreadySettled: true, run: initialRun };
    }

    const initialCase = store.getCase(initialRun.caseId, { viewer: 'internal_gather' });
    if (!initialCase) return { settled: false, reason: 'case_not_found' };

    const outcome = normalizeOutcome(rawOutcome);
    // P1-1：若无内联 reportText/text/body 但提供已授权冻结 reportPath，有界读取（超长时附加真实末尾 64 KiB）进入 parseOvsrAction 与评审判定
    let reportReadMeta = null;
    if (!outcome.reportText.trim() && typeof outcome.result?.reportPath === 'string' && outcome.result.reportPath.trim()) {
      const readRes = readAuthorizedReportTextBounded({
        runsDir,
        runId: initialRun.id,
        reportPath: outcome.result.reportPath,
      });
      if (!readRes.ok) {
        reportReadMeta = readRes;
        outcome.result.reportReadError = readRes.readError || 'report_read_failed';
      } else if (readRes.text.trim() || readRes.truncated) {
        outcome.reportText = readRes.text;
        reportReadMeta = readRes;
        if (readRes.truncated) {
          outcome.result.reportTruncated = true;
        }
      }
    }
    // 1–2) 事务外冻结交付产物（scope 裁剪）
    const frozenResult = await freezeArtifactsIfNeeded({
      caseRecord: initialCase,
      run: initialRun,
      outcome,
    });

    // 3–6) 放入单 Run 生命周期队列同步落账（短事务提交 + 无 yield 推进广播与后续 Run 预留）
    let pendingHandover = null;
    let launchItems = [];
    let settledRun = null;
    let settledPost = null;
    let isInlineChild = false;
    let settledResultSummary = null;

    const syncOutcome = await enqueueRunLifecycle(runId, () => {
      const currentRun = store.getRun(runId, { viewer: 'internal_gather' });
      if (!currentRun) return { skipped: true, reason: 'not_found' };
      if (isTerminalRunStatus(currentRun.status)) {
        return { skipped: true, alreadySettled: true, run: currentRun };
      }

      const caseBefore = store.getCase(currentRun.caseId, { viewer: 'internal_gather' });
      const triggerPost = store.posts.getPostById(currentRun.triggerPostId, { viewer: 'internal_gather' });
      isInlineChild = Boolean(triggerPost?.kind === 'ask' && triggerPost.payload?.inline === true);

      // 若有 observed 披露，写入 runs.execution_json.observed
      if (isPlainObject(outcome.binding?.observed)) {
        try {
          store.applyRunEvent({
            runId: currentRun.id,
            instanceId: activeInstanceId,
            event: { type: 'execution_observed', observed: outcome.binding.observed },
          });
        } catch {}
      }

      // P1-9：在结算推进前读取停止竞争标记（保留真实终态与报告，但禁止再据该 Run 创建任何后继 Run）
      const stoppedDuringSettlement = typeof isRunStopping === 'function' && isRunStopping(currentRun.id);

      const isNewProtocol = isNewProtocolCase(caseBefore);
      const isAskReply =
        triggerPost?.kind === 'ask' ||
        currentRun.input?.phase === 'ask_reply' ||
        currentRun.input?.turnContext?.via === 'ask_reply';
      const effectiveStage = resolveRunStage(caseBefore, currentRun, triggerPost);

      // 解析回合末 ovsr-action（超长报告优先从真实末尾 64 KiB 切片解析，无法确认完整性时诚实标记 actionParseIncomplete）
      let actionEval = null;
      let actionParseIncomplete = false;
      let stageValidation = null;
      if (outcome.status === 'completed' && caseBefore) {
        if (reportReadMeta && reportReadMeta.ok === false) {
          const readErr = reportReadMeta.readError || 'report_read_failed';
          actionParseIncomplete = true;
          frozenResult.actionParseIncomplete = true;
          frozenResult.reportReadError = readErr;
          actionEval = {
            ok: false,
            malformed: false,
            hasAction: true,
            executed: false,
            code: 'action_parse_incomplete',
            reason: `冻结报告读取或授权校验失败（${readErr}），无法确认末尾 ovsr-action 控制块，拒绝按隐式 complete 推进。`,
            bodyText: '',
            rawReport: '',
            action: null,
            actionParseIncomplete: true,
          };
        } else if (reportReadMeta?.truncated && reportReadMeta.actionScan) {
          const scan = reportReadMeta.actionScan;
          const makeIncompleteEval = (reason) => {
            actionParseIncomplete = true;
            frozenResult.actionParseIncomplete = true;
            return {
              ok: false,
              malformed: false,
              hasAction: true,
              executed: false,
              code: 'action_parse_incomplete',
              reason,
              bodyText: '',
              rawReport: '',
              action: null,
              actionParseIncomplete: true,
            };
          };
          if (scan.blockCount > 1) {
            actionEval = {
              ok: false,
              malformed: true,
              hasAction: true,
              executed: false,
              code: 'duplicate_action',
              reason: `超长报告共检出 ${scan.blockCount} 个 ovsr-action 控制块，仅允许末尾唯一一个。`,
              bodyText: '',
              rawReport: '',
              action: null,
            };
          } else if (scan.unclosed || (scan.blockCount === 1 && scan.lastBlock?.tooLarge)) {
            actionEval = makeIncompleteEval(
              '报告超出结算读取上限，尾部 ovsr-action 控制块未闭合或超出大小上限，拒绝按隐式 complete 推进。',
            );
          } else if (scan.blockCount === 1 && scan.trailingNonEmpty) {
            actionEval = {
              ok: false,
              malformed: true,
              hasAction: true,
              executed: false,
              code: 'non_trailing_action',
              reason: 'ovsr-action 控制块必须位于回复最末尾，尾部不允许附带正文。',
              bodyText: '',
              rawReport: '',
              action: null,
            };
          } else if (scan.blockCount === 1) {
            actionEval = evaluateEndTurnAction({
              caseRecord: caseBefore,
              run: currentRun,
              rawReport: `\`\`\`ovsr-action\n${scan.lastBlock?.text ?? ''}\n\`\`\``,
              triggerPost,
              posts: caseBefore.posts,
              requireBlock: false,
              independentReviewActive: typeof caseBefore.blockingBlind?.blocked === 'boolean'
                ? caseBefore.blockingBlind.blocked
                : caseBefore.blindReviewPending,
            });
          } else if (caseBefore.template !== 'single') {
            actionEval = makeIncompleteEval(
              '报告超出结算读取上限，非单发委托无法确认完整性，拒绝按隐式 complete 推进。',
            );
          } else {
            actionEval = evaluateEndTurnAction({
              caseRecord: caseBefore,
              run: currentRun,
              rawReport: '',
              triggerPost,
              posts: caseBefore.posts,
              requireBlock: false,
              independentReviewActive: typeof caseBefore.blockingBlind?.blocked === 'boolean'
                ? caseBefore.blockingBlind.blocked
                : caseBefore.blindReviewPending,
            });
          }
        } else {
          actionEval = evaluateEndTurnAction({
            caseRecord: caseBefore,
            run: currentRun,
            rawReport: outcome.reportText,
            triggerPost,
            posts: caseBefore.posts,
            requireBlock: false,
            independentReviewActive: typeof caseBefore.blockingBlind?.blocked === 'boolean'
              ? caseBefore.blockingBlind.blocked
              : caseBefore.blindReviewPending,
          });
        }

        // 新协议按逻辑阶段严格校验 outcome（跨阶段错写判 invalid_action；缺失 outcome 保留语义不误写 actionError）
        if (isNewProtocol && !isAskReply && actionEval?.ok === true && isProtocolStage(effectiveStage)) {
          stageValidation = validateStageAction(actionEval, effectiveStage);
          if (stageValidation.status === 'invalid') {
            actionEval = {
              ...actionEval,
              ok: false,
              malformed: true,
              hasAction: true,
              executed: false,
              code: stageValidation.code || 'invalid_action',
              reason: stageValidation.message,
            };
          }
        }
      }

      const isConsultContinuationReply =
        caseBefore.template === 'consult' &&
        effectiveStage === 'consult' &&
        currentRun.input?.phase !== 'rework' &&
        (currentRun.input?.phase === 'ask_return' ||
          currentRun.input?.phase === 'handover' ||
          triggerPost?.payload?.kind === 'ask_gather' ||
          triggerPost?.kind === 'handover');
      const isSalonContinuationReply =
        caseBefore.template === 'salon' &&
        (effectiveStage === 'salon_turn' || effectiveStage === 'salon_blind') &&
        (currentRun.input?.phase === 'ask_return' ||
          currentRun.input?.phase === 'handover' ||
          triggerPost?.payload?.kind === 'ask_gather' ||
          triggerPost?.kind === 'handover');
      const isReplyTrigger =
        isAskReply ||
        isConsultContinuationReply ||
        isSalonContinuationReply ||
        (caseBefore.template === 'review_loop' && currentRun.access !== 'write') ||
        (triggerPost?.kind === 'solicit' &&
          !(caseBefore.template === 'review_loop' &&
            triggerPost.payload?.independentReview !== true &&
            currentRun.access === 'write' &&
            (currentRun.input?.phase === 'implement' || currentRun.input?.phase === 'rework')));

      // R1：reply/delivery 仅保存精简摘要（有界 preview）、结构化 action/verdict 与产物引用，绝不复制长全文到 text/body/rawReport/bodyText
      const artifactDir =
        resolveArtifactDirSafe(frozenResult.reportPath) ??
        resolveArtifactDirSafe(frozenResult.diffPath) ??
        null;
      const previewSource =
        (typeof frozenResult.reportPreview === 'string' && frozenResult.reportPreview.trim()) ||
        (typeof frozenResult.preview === 'string' && frozenResult.preview.trim()) ||
        (outcome.reportText.trim() ? (actionEval?.bodyText || outcome.reportText) : '');
      const boundedPreview = previewSource ? extractTextPreview(previewSource, 400) : null;

      const normalizedRunTc = isPlainObject(currentRun.input?.turnContext)
        ? (() => {
            try {
              return normalizeTurnContext(currentRun.input.turnContext);
            } catch {
              return null;
            }
          })()
        : null;

      const commonActionMeta = actionEval
        ? {
            ...(actionEval.action ? { action: actionEval.action } : {}),
            ...(actionParseIncomplete ? { actionParseIncomplete: true } : {}),
            ...(!actionEval.ok && actionEval.hasAction
              ? {
                  actionError: {
                    code: actionEval.code,
                    message: actionEval.reason,
                    executed: false,
                    malformed: actionEval.malformed,
                  },
                }
              : {}),
          }
        : {};

      const isUnknown = outcome.status === 'unknown';
      const isNonCompleteAction = Boolean(
        actionEval?.ok === true &&
        actionEval.action &&
        actionEval.action.action !== 'complete',
      );
      const hasActionError = Boolean(actionEval && actionEval.ok === false && actionEval.hasAction);

      // 计算真实三态 reviewBasis（direct=live 不伪造 0/0/0；worktree/reuse=frozen 且返工时逐字节对比前版；缺产物=unavailable）
      let deliveryBasisInfo = { reviewBasis: null, manifest: null };
      if (!isReplyTrigger && outcome.status === 'completed') {
        try {
          deliveryBasisInfo = buildDeliveryReviewBasis({
            store,
            caseRecord: caseBefore,
            run: currentRun,
            frozenResult,
            effectiveStage,
            runsDir,
          });
        } catch (err) {
          deliveryBasisInfo = {
            reviewBasis: createReviewBasis({
              kind: 'unavailable',
              reason: sanitizeReasonToken(err?.details?.reason || err?.code || 'review_basis_failed', 'review_basis_failed'),
            }),
            manifest: null,
          };
        }
      }
      const reviewBasis = deliveryBasisInfo.reviewBasis;

      // 新协议 rework 结算判定（仅当非 peer/handover 动作时进入 evaluateReworkSettlement）
      let reworkDecision = null;
      let isValidDelivery = false;
      if (!isReplyTrigger && outcome.status === 'completed') {
        const isReworkDelivery =
          caseBefore.template === 'review_loop' &&
          isNewProtocol &&
          effectiveStage === 'rework' &&
          !(actionEval?.ok === true && (actionEval.action?.action === 'ask_peer' || actionEval.action?.action === 'handover'));
        if (isReworkDelivery) {
          const reworkActionEval = stageValidation?.status === 'missing'
            ? { ok: false, code: stageValidation.code }
            : actionEval;
          reworkDecision = evaluateReworkSettlement({
            runStatus: outcome.status,
            actionEval: reworkActionEval,
            reviewBasis,
            anchor: {
              stage: 'rework',
              ...(Number.isSafeInteger(normalizedRunTc?.cycle) ? { cycle: normalizedRunTc.cycle } : {}),
              sourceRunId: currentRun.id,
              ...(normalizedRunTc?.deliveryPostId ? { deliveryPostId: normalizedRunTc.deliveryPostId } : {}),
              ...(normalizedRunTc?.broadcastPostId ? { broadcastPostId: normalizedRunTc.broadcastPostId } : {}),
            },
          });
          isValidDelivery = reworkDecision.acceptDelivery === true;
        } else {
          isValidDelivery = !hasActionError && !isNonCompleteAction;
        }
      }

      const deliveryPayloadBase = {
        phase: currentRun.input?.phase ?? null,
        ...(normalizedRunTc ? { turnContext: normalizedRunTc } : {}),
        runId: currentRun.id,
        ...(boundedPreview ? { preview: boundedPreview } : {}),
        diffPath: frozenResult.diffPath ?? null,
        filesPath: frozenResult.filesPath ?? null,
        reportPath: frozenResult.reportPath ?? null,
        ...(artifactDir ? { artifactDir } : {}),
        ...(reviewBasis ? { reviewBasis } : {}),
        isValidDelivery,
        ...(reworkDecision?.outcome ? { outcome: reworkDecision.outcome, implicitOutcome: reworkDecision.implicitOutcome === true } : {}),
        workspaceId: currentRun.workspaceId ?? null,
        ...commonActionMeta,
      };
      // 仅 frozen 模式记录真实 changed/added/deleted/outOfScope（direct/live 与 unavailable 严禁伪造 0/0/0 空数组）
      if (reviewBasis?.kind === 'frozen') {
        deliveryPayloadBase.changed = frozenResult.changed ?? deliveryBasisInfo.manifest?.changed ?? [];
        deliveryPayloadBase.added = frozenResult.added ?? deliveryBasisInfo.manifest?.added ?? [];
        deliveryPayloadBase.deleted = frozenResult.deleted ?? deliveryBasisInfo.manifest?.deleted ?? [];
        deliveryPayloadBase.outOfScope = frozenResult.outOfScope ?? [];
        if (Array.isArray(frozenResult.scopeGaps)) {
          deliveryPayloadBase.scopeGaps = frozenResult.scopeGaps;
        }
      }

      const deliveryPostArg =
        !isReplyTrigger && outcome.status === 'completed'
          ? {
              fromMember: currentRun.memberId,
              refPostId: currentRun.triggerPostId,
              isValidDelivery,
              payload: deliveryPayloadBase,
            }
          : null;

      // 新协议彻底退役全文正则 classifyReviewVerdict 自动决策：仅取结构化 outcome 或显式 result.verdict
      const verdictText = reportReadMeta?.truncated
        ? `${actionEval?.bodyText || reportReadMeta.tailText || ''}\n${outcome.reportText || ''}`
        : (actionEval?.bodyText || outcome.reportText);
      const explicitVerdict =
        (isNewProtocol && effectiveStage === 'review' && stageValidation?.ok && stageValidation.outcome)
          ? stageValidation.outcome
          : (
              frozenResult.verdict ??
              outcome.result?.verdict ??
              (!isNewProtocol && isReplyTrigger && !actionParseIncomplete ? classifyReviewVerdict(verdictText) : null)
            );
      const explicitNeedsRework =
        typeof frozenResult.needsRework === 'boolean'
          ? frozenResult.needsRework
          : (typeof outcome.result?.needsRework === 'boolean' ? outcome.result.needsRework : undefined);

      const replyPostArg =
        isReplyTrigger && outcome.status === 'completed'
          ? {
              fromMember: currentRun.memberId,
              refPostId: triggerPost.id,
              payload: {
                phase: currentRun.input?.phase ?? triggerPost.payload?.phase ?? null,
                ...(normalizedRunTc ? { turnContext: normalizedRunTc } : {}),
                runId: currentRun.id,
                ...(boundedPreview ? { preview: boundedPreview } : {}),
                reportPath: frozenResult.reportPath ?? null,
                ...(artifactDir ? { artifactDir } : {}),
                ...(explicitVerdict ? { verdict: explicitVerdict } : {}),
                ...(explicitNeedsRework !== undefined ? { needsRework: explicitNeedsRework } : {}),
                ...commonActionMeta,
              },
            }
          : null;

      // 若驱动在 outcome.binding 返回了尚未通过 bound 事件持久化的字段（如 threadId/turnId/acpSessionId），先落账再结算
      if (isPlainObject(outcome.binding)) {
        const existingBinding = isPlainObject(currentRun.binding) ? currentRun.binding : {};
        const patch = {};
        for (const [k, v] of Object.entries(outcome.binding)) {
          if (k === 'observed' || v === undefined || v === null || v === '') continue;
          const prev = existingBinding[k];
          if (prev === undefined || prev === null || prev === '' || (k === 'turnId' && prev !== v)) {
            patch[k] = v;
          }
        }
        const nextTurnId =
          typeof outcome.binding.turnId === 'string' && outcome.binding.turnId.trim()
            ? outcome.binding.turnId.trim()
            : null;
        if (Object.keys(patch).length > 0 || (nextTurnId && currentRun.turnId !== nextTurnId)) {
          try {
            store.applyRunEvent({
              runId: currentRun.id,
              instanceId: activeInstanceId,
              event: {
                type: 'bound',
                binding: patch,
                ...(nextTurnId ? { turnId: nextTurnId } : {}),
              },
            });
          } catch (err) {
            frozenResult.bindingWarning = err?.message || 'binding_conflict';
          }
        }
      }

      // 驱动明确证明启前未投递（preStartBlocked===true，含 Codex bound 后 preSendBusy）统一退回预算；unknown 绝不退款
      const effectiveRefundBudget =
        !isUnknown &&
        (refundBudget || outcome.preStartBlocked === true);

      // 轮内 ask_peer 子 Run：独立结算并通知 waiter，绝不推进 Case 状态机
      if (isInlineChild) {
        const settleRes = store.settleRun({
          runId: currentRun.id,
          instanceId: activeInstanceId,
          status: outcome.status,
          reason: outcome.reason,
          activityText: outcome.activityText ?? outcome.message ?? null,
          result: frozenResult,
          releaseWrite: !isUnknown,
          releaseSession: !isUnknown,
          refundBudget: effectiveRefundBudget,
          ...(outcome.preStartBlocked === true ? { preStartBlocked: true } : {}),
          ...(returnHoldPostId !== null ? { returnHoldPostId } : {}),
          deliveryPost: deliveryPostArg,
          replyPost: replyPostArg,
        });
        settledRun = settleRes.run;
        settledPost = settleRes.post ?? null;
        peerCoordinator.revokeToken(currentRun.id);
        peerCoordinator.notifyPeerChildSettled(currentRun.id, settledRun, settledPost);
        return { skipped: false, inline: true };
      }

      // 单事务原子结算 + 有效交付判定 + 唯一广播 + SAVEPOINT 保护后继预留与 ExitFact 落账
      let plannedLaunchMeta = null;
      let plannedSummary = null;
      const askRefundHold =
        stoppedDuringSettlement && triggerPost?.kind === 'ask' && triggerPost.payload?.inline !== true
          ? (() => {
              const sibs = (caseBefore.runs || []).filter(
                (r) => r.triggerPostId === triggerPost.id && r.id !== currentRun.id,
              );
              const anyAliveOrDone = sibs.some((r) => r.status === 'starting' || r.status === 'running' || r.status === 'stopping' || r.status === 'completed');
              return anyAliveOrDone ? null : triggerPost.id;
            })()
          : null;

      const commitRes = store.commitRunSettlementAndAdvance({
        runId: currentRun.id,
        instanceId: activeInstanceId,
        status: outcome.status,
        reason: outcome.reason,
        activityText: outcome.activityText ?? outcome.message ?? null,
        result: frozenResult,
        releaseWrite: !isUnknown,
        releaseSession: !isUnknown,
        refundBudget: effectiveRefundBudget,
        ...(outcome.preStartBlocked === true ? { preStartBlocked: true } : {}),
        ...(returnHoldPostId !== null ? { returnHoldPostId } : {}),
        deliveryPost: deliveryPostArg,
        replyPost: replyPostArg,
        updateCurrentV: deliveryPostArg ? isValidDelivery : undefined,
        expectedSegment: currentRun.segment,
        stoppedDuringSettlement: caseBefore.template === 'single' ? false : stoppedDuringSettlement,
        advance: askRefundHold !== null ? { refundHoldPostId: askRefundHold, refundHold: true } : null,
        planAdvance: (txState) => {
          const planned = advancer.planAdvanceAfterRunSettled({
            caseRecord: txState.caseRecord,
            settledRun: txState.settledRun,
            settledPost: txState.settledPost,
            triggerPost,
            actionEval,
            reworkDecision,
            stoppedDuringSettlement,
          });
          plannedLaunchMeta = planned?.launchMeta ?? null;
          plannedSummary = planned?.summary ?? null;
          return planned?.directive ?? null;
        },
      });

      settledRun = commitRes.run;
      settledPost = commitRes.post ?? null;
      peerCoordinator.revokeToken(currentRun.id);

      if (!commitRes.savepointRolledBack && plannedLaunchMeta) {
        if (plannedLaunchMeta.kind === 'pending_handover') {
          pendingHandover = {
            caseRecord: commitRes.case,
            run: settledRun,
            evaluation: plannedLaunchMeta.evaluation,
            triggerPost: plannedLaunchMeta.triggerPost ?? triggerPost,
          };
          markPendingHandoverStart?.(settledRun.id);
        } else if (commitRes.reservedRuns?.length > 0 && typeof advancer.materializeLaunchItems === 'function') {
          launchItems = advancer.materializeLaunchItems({
            caseRecord: commitRes.case,
            advanceResult: commitRes,
            launchMeta: plannedLaunchMeta,
          });
        }
      }
      settledResultSummary = plannedSummary;
      return { skipped: false, inline: false, adv: plannedSummary };
    });

    if (syncOutcome?.skipped) {
      return { settled: false, alreadySettled: syncOutcome.alreadySettled === true, run: syncOutcome.run ?? null };
    }

    // 7) 事务提交后异步启动（发送前将重查当前状态与 segment，拦截 pause-after-gather）
    if (launchItems.length > 0) {
      scheduleLaunchBatch(launchItems);
    }
    if (pendingHandover) {
      try {
        await advancer.executePendingHandover(pendingHandover);
      } catch (err) {
        const reason = err?.details?.reason || err?.code || 'handover_failed';
        process.stderr.write(
          `[case-settlement] error stage=handover runId=${String(pendingHandover.run?.id || 'unknown')} reason=${String(reason)} err=${String(err?.message || err)}\n`,
        );
        transitionCaseWaiting?.(pendingHandover.caseRecord, reason, { expectedSegment: pendingHandover.run.segment });
      } finally {
        markPendingHandoverEnd?.(pendingHandover.run.id);
      }
    }

    // 8) 发送 .done 唤醒信号（Run 级 + Case 若进入 waiting/closed 的段级 waitId 信号）
    const endedAt = settledRun?.endedAt ?? clock();
    emitSignalSafe(settledRun.id, settledRun.status, endedAt);

    if (!isInlineChild) {
      const latestCase = store.getCase(settledRun.caseId, { viewer: 'internal_gather' });
      if (latestCase) {
        if (latestCase.state === 'waiting') {
          emitSignalSafe(`${latestCase.id}.s${latestCase.segment}`, 'awaiting_human', endedAt);
        } else if (latestCase.state === 'closed') {
          emitSignalSafe(`${latestCase.id}.s${latestCase.segment}`, 'completed', endedAt);
        }
      }
    }

    return {
      settled: true,
      run: settledRun,
      post: settledPost,
      inline: isInlineChild,
      advance: settledResultSummary,
    };
  }

  return {
    settleRunAndAdvance,
    emitSignalSafe,
  };
}
