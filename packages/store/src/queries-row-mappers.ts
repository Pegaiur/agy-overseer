// packages/store/src/queries-row-mappers.ts — SQLite runs/workspaces 行到查询视图的纯行映射器

import type { RunAccess, RunStatus, SendState, StopEvidence } from '@ovsr/protocol';
import { parseJsonObject } from './db-types.ts';
import type { RunStatusView, WorkspaceView } from './queries-types.ts';

export function mapRunRowToStatus(row: Record<string, unknown>): RunStatusView {
  const resultObj =
    typeof row['result_json'] === 'string' ? parseJsonObject(row['result_json']) : null;
  const rawEvidence = resultObj?.['stopEvidence'];
  const stopEvidence =
    rawEvidence && typeof rawEvidence === 'object' ? (rawEvidence as StopEvidence) : null;
  const status = row['status'] as RunStatus;
  const releasedAt = (row['released_at'] as string | null) ?? null;
  const rawOrigStatus = resultObj?.['originalStatus'];
  const rawOrigReason = resultObj?.['originalReason'];
  const originalStatus =
    typeof rawOrigStatus === 'string' && rawOrigStatus.trim().length > 0
      ? rawOrigStatus.trim()
      : null;
  const originalReason =
    typeof rawOrigReason === 'string' && rawOrigReason.trim().length > 0
      ? rawOrigReason.trim()
      : null;

  return {
    runId: String(row['id']),
    caseId: String(row['case_id']),
    segment: Number(row['segment']),
    memberId: String(row['member_id']),
    adapter: String(row['adapter']),
    purpose: String(row['purpose']),
    access: row['access'] as RunAccess,
    instanceId: String(row['instance_id']),
    status,
    reason: (row['reason'] as string | null) ?? null,
    sendState: row['send_state'] as SendState,
    turnId: (row['turn_id'] as string | null) ?? null,
    activityText: (row['activity_text'] as string | null) ?? null,
    isUnresolvedUnknown: status === 'unknown' && releasedAt === null,
    stopEvidence,
    ...(originalStatus ? { originalStatus } : {}),
    ...(originalReason ? { originalReason } : {}),
    createdAt: String(row['created_at']),
    startedAt: (row['started_at'] as string | null) ?? null,
    updatedAt: String(row['updated_at']),
    endedAt: (row['ended_at'] as string | null) ?? null,
    releasedAt,
  };
}

export function mapWorkspaceRow(row: Record<string, unknown>): WorkspaceView {
  return {
    id: String(row['id']),
    checkoutKey: String(row['checkout_key']),
    checkoutRoot: String(row['checkout_root']),
    repoKey: String(row['repo_key']),
    kind: String(row['kind']),
    baseCommit: (row['base_commit'] as string | null) ?? null,
    ownerCaseId: (row['owner_case_id'] as string | null) ?? null,
    writerRunId: (row['writer_run_id'] as string | null) ?? null,
    lifecycle: parseJsonObject(row['lifecycle_json'] as string),
  };
}
