// packages/ui/src/visual-helpers.ts — 模板微图共享纯辅助函数与跨段 solicitPostId 归属映射（零 DOM、零 React）

import type { BoardEmbeddedCaseRun, BoardPostProjection } from '@ovsr/protocol/ui';
import { parseTimestampMs } from './formatters.ts';

export type VisualTone = 'green' | 'amber' | 'red' | 'info' | 'neutral';

export const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set([
  'starting',
  'running',
  'stopping',
]);

export const INCOMPLETE_RUN_STATUSES: ReadonlySet<string> = new Set([
  'failed',
  'blocked',
  'cancelled',
  'unknown',
]);

export function asRecordObj(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function readPositivePostId(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : null;
}

export function readMemberStr(
  member: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const val = member[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}

export function dedupeStrings(items: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function pickLatestRun(runs: readonly BoardEmbeddedCaseRun[]): BoardEmbeddedCaseRun | null {
  let best: BoardEmbeddedCaseRun | null = null;
  let bestTs = Number.NEGATIVE_INFINITY;
  for (const run of runs) {
    const raw = run.updatedAt ?? run.endedAt ?? run.startedAt ?? run.createdAt;
    const ts = parseTimestampMs(raw);
    if (!best || (Number.isFinite(ts) ? ts >= bestTs : true)) {
      best = run;
      if (Number.isFinite(ts)) bestTs = ts;
    }
  }
  return best;
}

export function readRunTurnContextObj(run: BoardEmbeddedCaseRun): Record<string, unknown> | null {
  const rawInput = (run as { readonly input?: unknown }).input;
  const inp = asRecordObj(rawInput);
  return asRecordObj(inp?.['turnContext']);
}

function readPostSolicitTarget(post: BoardPostProjection | undefined): number | null {
  if (!post) return null;
  return (
    readPositivePostId(post.payload['reuseSolicitPostId']) ??
    readPositivePostId(post.payload['solicitPostId'])
  );
}

function isFormalSolicitPost(post: BoardPostProjection | undefined): boolean {
  if (!post) return false;
  if (post.kind === 'solicit') return true;
  if (post.kind !== 'question') return false;
  return (
    post.payload['kind'] === 'solicit' ||
    post.payload['independentReview'] === true ||
    post.payload['stage'] === 'review' ||
    post.payload['stage'] === 'salon_blind'
  );
}

/**
 * 构建统一的 runId -> solicitPostId 归属映射（兼容无 input 且 triggerPostId: null 的真实嵌入 Run 投影）：
 * 1. control(resume) 帖的 payload.plan.reuseSolicitPostId ?? payload.plan.solicitPostId -> receipt.runIds / payload.runIds；
 * 2. reply 帖（排除 ask_reply）的 sourceRunId -> payload.solicitPostId 或指向正式征询帖的 refPostId；
 * 3. run.triggerPostId（指向带 reuseSolicitPostId/solicitPostId 的 note 帖时取目标征询 ID）及可选 input.turnContext.solicitPostId。
 */
export function buildRunSolicitPostIdMap(
  posts: readonly BoardPostProjection[],
  runs: readonly BoardEmbeddedCaseRun[],
): ReadonlyMap<string, number> {
  const postsById = new Map<number, BoardPostProjection>();
  for (const post of posts) {
    postsById.set(post.id, post);
  }

  const map = new Map<string, number>();

  for (const post of posts) {
    if (post.kind !== 'control') continue;
    const plan = asRecordObj(post.payload['plan']);
    const targetSolicitId =
      readPositivePostId(plan?.['reuseSolicitPostId']) ??
      readPositivePostId(plan?.['solicitPostId']) ??
      readPostSolicitTarget(post);
    if (targetSolicitId === null) continue;
    const receipt = asRecordObj(post.receipt);
    const runIdsRaw = Array.isArray(receipt?.['runIds'])
      ? receipt['runIds']
      : Array.isArray(post.payload['runIds'])
        ? post.payload['runIds']
        : [];
    for (const rawId of runIdsRaw) {
      if (typeof rawId === 'string' && rawId.trim().length > 0) {
        map.set(rawId.trim(), targetSolicitId);
      }
    }
  }

  for (const post of posts) {
    if (post.kind !== 'reply' || post.payload['via'] === 'ask_reply') continue;
    if (typeof post.sourceRunId !== 'string' || post.sourceRunId.trim().length === 0) continue;
    const runId = post.sourceRunId.trim();
    if (map.has(runId)) continue;
    const explicit = readPostSolicitTarget(post);
    if (explicit !== null) {
      map.set(runId, explicit);
      continue;
    }
    const refId = readPositivePostId(post.refPostId);
    if (refId !== null && isFormalSolicitPost(postsById.get(refId))) {
      map.set(runId, refId);
    }
  }

  for (const run of runs) {
    if (map.has(run.runId)) continue;
    const tcSolicitId = readPositivePostId(readRunTurnContextObj(run)?.['solicitPostId']);
    if (tcSolicitId !== null) {
      map.set(run.runId, tcSolicitId);
      continue;
    }
    const trigId = readPositivePostId(run.triggerPostId);
    if (trigId === null) continue;
    const trigPost = postsById.get(trigId);
    const noteTarget = readPostSolicitTarget(trigPost);
    if (noteTarget !== null && (trigPost?.kind === 'note' || readPositivePostId(trigPost?.payload['reuseSolicitPostId']) !== null)) {
      map.set(run.runId, noteTarget);
    } else if (!trigPost || isFormalSolicitPost(trigPost)) {
      map.set(run.runId, trigId);
    }
  }

  return map;
}

/** 解析单次嵌入 Run 归属的真实征询 Post ID（兼容无 input + triggerPostId: null 与 resume note 帖）。 */
export function resolveRunSolicitPostId(
  run: BoardEmbeddedCaseRun,
  postsById: ReadonlyMap<number, BoardPostProjection>,
  runSolicitMap: ReadonlyMap<string, number>,
): number | null {
  const tcSolicitId = readPositivePostId(readRunTurnContextObj(run)?.['solicitPostId']);
  if (tcSolicitId !== null) return tcSolicitId;
  const trigId = readPositivePostId(run.triggerPostId);
  if (trigId !== null) {
    const trigPost = postsById.get(trigId);
    const noteTarget = readPostSolicitTarget(trigPost);
    if (
      noteTarget !== null &&
      (trigPost?.kind === 'note' || readPositivePostId(trigPost?.payload['reuseSolicitPostId']) !== null)
    ) {
      return noteTarget;
    }
    if (isFormalSolicitPost(trigPost)) {
      return trigId;
    }
  }
  const mapped = runSolicitMap.get(run.runId);
  if (mapped !== undefined) return mapped;
  return trigId;
}
