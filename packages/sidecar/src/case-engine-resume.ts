// packages/sidecar/src/case-engine-resume.ts — 返工阶段判断与历史冻结交付回溯助手

import type { FrozenDeliveryRef } from '@ovsr/drivers';
import type { StoreHandle } from '@ovsr/store';
import { extractRunTurnContext } from './case-advance.ts';

/** 基于已落盘的权威 turnContext.stage 判断 Run 是否处于真实 rework 阶段（严禁按可自由指定的 member.purpose 误判）。 */
export function isStoredRunInReworkStage(
  store: StoreHandle,
  caseId: string,
  runId: string,
): boolean {
  const runDetail = store.queryRunDetail(runId, 'internal_gather');
  const caseStatus = store.queryCaseStatus(caseId);
  if (!runDetail || !caseStatus) return false;
  return extractRunTurnContext(runDetail, caseStatus.template).stage === 'rework';
}

/** 查找 review_loop 上一次有效冻结交付（用于 rework 对比判定 rework_no_change）。 */
export function findPreviousEffectiveFrozenDelivery(
  store: StoreHandle,
  caseId: string,
  excludeRunId: string,
): FrozenDeliveryRef | null {
  const detail = store.queryCaseDetailAllPosts(caseId, { viewer: 'internal_gather' });
  if (!detail) return null;

  const candidates = detail.posts
    .filter(
      (p) =>
        p.kind === 'delivery' &&
        p.sourceRunId !== excludeRunId &&
        p.payload['effective'] !== false,
    )
    .reverse();

  const preferred =
    detail.currentV > 0 ? candidates.find((p) => p.id === detail.currentV) ?? candidates[0] : candidates[0];
  if (!preferred) return null;

  const basis = preferred.payload['reviewBasis'] as Record<string, unknown> | undefined;
  const filesPath =
    (typeof basis?.['filesPath'] === 'string' ? basis['filesPath'] : undefined) ??
    (typeof preferred.payload['filesPath'] === 'string'
      ? (preferred.payload['filesPath'] as string)
      : undefined);
  const diffPath =
    (typeof basis?.['diffPath'] === 'string' ? basis['diffPath'] : undefined) ??
    (typeof preferred.payload['diffPath'] === 'string'
      ? (preferred.payload['diffPath'] as string)
      : undefined);
  if (!filesPath || !diffPath) return null;
  return {
    runId: preferred.sourceRunId ?? undefined,
    filesPath,
    diffPath,
  };
}
