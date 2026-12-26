// packages/store/src/queries-legacy-helpers.ts — 读边界历史样本归一化（样本 A/B/D）、Codex 单发误标剥离与全量答卷查询

import {
  isEphemeralRun,
  normalizeLegacySingleBinding,
  resolveCodexEphemeralPolicy,
  type CaseTemplate,
  type PostKind,
  type TurnStage,
} from '@ovsr/protocol';
import { parseJsonArray, parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';
import { inferLegacyStageFromReason } from './exit-control-read.ts';
import type { PostView } from './queries-types.ts';
import {
  buildBlindVisibilityContext,
  filterPostForViewer,
  type VisibilityViewer,
} from './visibility.ts';
import { resolveLatestCaseTurnStage } from './writes-resume-context.ts';

/** 推断历史无 ExitFact waiting Case 的阶段锚点。 */
export function inferLegacyWaitingStage(
  db: SqliteDatabaseLike,
  caseId: string,
  segment: number,
  template: CaseTemplate,
  config: Readonly<Record<string, unknown>>,
  reason: string | null,
): TurnStage {
  return (
    inferLegacyStageFromReason(reason) ??
    resolveLatestCaseTurnStage(db, caseId, segment, template, config).stage
  );
}

/**
 * 读边界归一化单个 Run 的 binding 与临时判定（样本 D）：
 * 仅 Codex 历史持久 single（策略实际持久且缺 binding.ephemeral）剥离历史误标 sessionMode:'ephemeral'。
 */
export function resolveRunBindingAndEphemeralOnRead(
  db: SqliteDatabaseLike,
  runRow: {
    readonly case_id: string;
    readonly adapter: string;
    readonly input_json: string;
    readonly binding_json: string;
  },
): {
  readonly binding: Record<string, unknown>;
  readonly isEphemeral: boolean;
} {
  const input = parseJsonObject(runRow.input_json);
  const rawBinding = parseJsonObject(runRow.binding_json);
  const caseRow = db
    .prepare(`SELECT template, config_json FROM cases WHERE id = ?`)
    .get(runRow.case_id) as { template: CaseTemplate; config_json: string } | undefined;

  if (!caseRow) {
    return {
      binding: rawBinding,
      isEphemeral: isEphemeralRun({ adapter: runRow.adapter, input, binding: rawBinding }),
    };
  }

  const caseConfig = parseJsonObject(caseRow.config_json);
  const tc =
    input['turnContext'] && typeof input['turnContext'] === 'object' && !Array.isArray(input['turnContext'])
      ? (input['turnContext'] as Record<string, unknown>)
      : undefined;

  const policy = resolveCodexEphemeralPolicy({
    adapter: runRow.adapter,
    template: caseRow.template,
    stage: typeof tc?.['stage'] === 'string' ? tc['stage'] : undefined,
    via: typeof tc?.['via'] === 'string' ? tc['via'] : undefined,
    runInput: {
      ephemeral: typeof input['ephemeral'] === 'boolean' ? input['ephemeral'] : undefined,
      threadId: typeof input['threadId'] === 'string' ? input['threadId'] : undefined,
      explicitReviewRetry: input['explicitReviewRetry'] === true,
    },
    caseConfig: {
      ephemeral: typeof caseConfig['ephemeral'] === 'boolean' ? caseConfig['ephemeral'] : undefined,
      threadId: typeof caseConfig['threadId'] === 'string' ? caseConfig['threadId'] : undefined,
      codexDefaultEphemeral:
        typeof caseConfig['codexDefaultEphemeral'] === 'boolean'
          ? caseConfig['codexDefaultEphemeral']
          : undefined,
      independentReview:
        typeof caseConfig['independentReview'] === 'boolean'
          ? caseConfig['independentReview']
          : undefined,
    },
  });

  const normalizedBinding = normalizeLegacySingleBinding(rawBinding, {
    template: caseRow.template,
    adapter: runRow.adapter,
    policyEphemeral: policy.ephemeral,
  });

  return {
    binding: normalizedBinding,
    isEphemeral: isEphemeralRun({ adapter: runRow.adapter, input, binding: normalizedBinding }),
  };
}

/** 定向查询同案全部 reply 帖（绕过默认 100 帖分页，供跨轮 delta 精确差集与已读统计）。 */
export function queryAllCaseRepliesRead(
  db: SqliteDatabaseLike,
  caseId: string,
  viewer: VisibilityViewer = 'external',
): readonly PostView[] {
  const vis = buildBlindVisibilityContext(db, caseId);
  const rows = db
    .prepare(`SELECT * FROM posts WHERE case_id = ? AND kind = 'reply' ORDER BY id ASC`)
    .all(caseId) as Array<Record<string, unknown>>;

  return rows.map((p) =>
    filterPostForViewer(
      {
        id: Number(p['id']),
        caseId: String(p['case_id']),
        segment: Number(p['segment']),
        kind: p['kind'] as PostKind,
        fromMember: (p['from_member'] as string | null) ?? null,
        toMembers:
          typeof p['to_members_json'] === 'string'
            ? parseJsonArray<string>(p['to_members_json'])
            : null,
        refPostId: p['ref_post_id'] !== null ? Number(p['ref_post_id']) : null,
        sourceRunId: (p['source_run_id'] as string | null) ?? null,
        requestId: (p['request_id'] as string | null) ?? null,
        payload: parseJsonObject(p['payload_json'] as string),
        receipt:
          typeof p['receipt_json'] === 'string' ? parseJsonObject(p['receipt_json']) : null,
        createdAt: String(p['created_at']),
      },
      vis,
      viewer,
    ),
  );
}
