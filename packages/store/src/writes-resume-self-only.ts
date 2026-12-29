// packages/store/src/writes-resume-self-only.ts — historyScope="self_only" 同席增量复核 5 类事实装配（只读叶模块）

import {
  CODEX_ADAPTER_ID,
  isEphemeralRun,
  type CompiledCasePlan,
  type SelfOnlyMemberEligibility,
  type SelfOnlyResumeContext,
  type TurnStage,
} from '@ovsr/protocol';
import { parseJsonArray, parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';
import type { BlindVisibilityContext } from './visibility.ts';

interface RawSolicitPostRow {
  readonly id: number;
  readonly to_members_json: string | null;
  readonly payload_json: string;
}

interface RawGatherPostRow {
  readonly id: number;
  readonly ref_post_id: number | null;
  readonly payload_json: string;
}

interface RawSelfOnlyRunRow {
  readonly id: string;
  readonly segment: number;
  readonly trigger_post_id: number | null;
  readonly member_id: string;
  readonly adapter: string;
  readonly status: string;
  readonly turn_id: string | null;
  readonly input_json: string;
  readonly binding_json: string;
  readonly created_at: string;
  readonly released_at: string | null;
}

function nonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function supportsAutoSessionReuse(adapter: string): boolean {
  return adapter === CODEX_ADAPTER_ID || adapter === 'agy-acp';
}

/**
 * 为 resolveResumePlan 装配 historyScope="self_only" 的权威核验上下文（5 类 Fail-Closed 拒链事实）：
 * 1) 缺卷/未完整广播；
 * 2) 局部公开（incomplete / missingMembers）；
 * 3) 该席原答卷未被广播选中或原 seed 已被重跑替代；
 * 4) 该席在广播后已受其他公开历史污染；
 * 5) 驱动不支持自动会话复用或原隔离持久 seed 会话链已断（严禁静默冷启冒充增量复核）。
 */
export function loadSelfOnlyResumeContext(
  db: SqliteDatabaseLike,
  params: {
    readonly caseId: string;
    readonly currentQ: number;
    readonly plan: CompiledCasePlan;
    readonly vis: BlindVisibilityContext;
    readonly targetMembers?: readonly string[];
  },
): SelfOnlyResumeContext {
  const { caseId, currentQ, plan, vis } = params;

  // 定位当前或最新盲审征询 Q（review / 独立盲审 consult / salon_blind）
  const solicitRows = db
    .prepare(
      `SELECT id, to_members_json, payload_json
       FROM posts
       WHERE case_id = ? AND kind IN ('question', 'solicit')
       ORDER BY id DESC`,
    )
    .all(caseId) as RawSolicitPostRow[];

  let targetSolicit: { readonly row: RawSolicitPostRow; readonly payload: Record<string, unknown> } | null = null;
  if (currentQ > 0) {
    const byCurrentQ = solicitRows.find((r) => r.id === currentQ);
    if (byCurrentQ) {
      const p = parseJsonObject(byCurrentQ.payload_json);
      if (p['kind'] === 'solicit' && p['independentReview'] === true) {
        targetSolicit = { row: byCurrentQ, payload: p };
      }
    }
  }
  if (!targetSolicit) {
    for (const r of solicitRows) {
      const p = parseJsonObject(r.payload_json);
      if (p['kind'] === 'solicit' && p['independentReview'] === true) {
        targetSolicit = { row: r, payload: p };
        break;
      }
    }
  }

  if (!targetSolicit) {
    return { broadcastMissing: true, memberStates: {} };
  }

  const solicitPostId = targetSolicit.row.id;
  const sp = targetSolicit.payload;
  const stage: TurnStage =
    sp['stage'] === 'review' || sp['stage'] === 'consult' || sp['stage'] === 'salon_blind'
      ? (sp['stage'] as TurnStage)
      : plan.template === 'review_loop'
        ? 'review'
        : plan.template === 'salon'
          ? 'salon_blind'
          : 'consult';
  const requiredMembers = parseJsonArray<string>(targetSolicit.row.to_members_json).filter(
    (m): m is string => typeof m === 'string' && m.length > 0,
  );
  const deliveryPostId =
    typeof sp['deliveryPostId'] === 'number' && Number.isSafeInteger(sp['deliveryPostId'])
      ? sp['deliveryPostId']
      : undefined;
  const cycle = typeof sp['cycle'] === 'number' ? sp['cycle'] : undefined;
  const round = typeof sp['round'] === 'number' ? sp['round'] : undefined;

  if (vis.unpublishedSolicitIds.has(solicitPostId)) {
    return {
      solicitPostId,
      stage,
      broadcastMissing: true,
      requiredMembers,
      memberStates: {},
    };
  }

  const gatherRow = db
    .prepare(
      `SELECT id, ref_post_id, payload_json
       FROM posts
       WHERE case_id = ? AND kind = 'gather' AND ref_post_id = ?
         AND COALESCE(json_extract(payload_json, '$.kind'), 'gather') != 'ask_gather'
       ORDER BY id DESC LIMIT 1`,
    )
    .get(caseId, solicitPostId) as RawGatherPostRow | undefined;

  if (!gatherRow) {
    return {
      solicitPostId,
      stage,
      broadcastMissing: true,
      requiredMembers,
      memberStates: {},
    };
  }

  const gp = parseJsonObject(gatherRow.payload_json);
  const missingMembers = Array.isArray(gp['missingMembers'])
    ? (gp['missingMembers'] as unknown[]).filter((m): m is string => typeof m === 'string' && m.length > 0)
    : [];
  const rawReplyIds = Array.isArray(gp['replyPostIds'])
    ? (gp['replyPostIds'] as unknown[]).filter(
        (id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id >= 1,
      )
    : [];

  // 逐条回查选中答卷帖的 from_member 与 source_run_id
  const selectedReplyByMember = new Map<string, { readonly postId: number; readonly runId: string | null }>();
  if (rawReplyIds.length > 0) {
    const placeholders = rawReplyIds.map(() => '?').join(', ');
    const repRows = db
      .prepare(
        `SELECT id, from_member, source_run_id FROM posts WHERE case_id = ? AND id IN (${placeholders})`,
      )
      .all(caseId, ...rawReplyIds) as Array<{
      id: number;
      from_member: string | null;
      source_run_id: string | null;
    }>;
    for (const r of repRows) {
      if (r.from_member) {
        selectedReplyByMember.set(r.from_member, { postId: r.id, runId: r.source_run_id });
      }
    }
  }

  const isPartial =
    gp['incomplete'] === true ||
    missingMembers.length > 0 ||
    requiredMembers.length === 0 ||
    requiredMembers.some((m) => !selectedReplyByMember.has(m));

  if (isPartial) {
    return {
      solicitPostId,
      broadcastPostId: gatherRow.id,
      stage,
      ...(deliveryPostId !== undefined ? { deliveryPostId } : {}),
      ...(cycle !== undefined ? { cycle } : {}),
      ...(round !== undefined ? { round } : {}),
      broadcastIncomplete: true,
      requiredMembers,
      memberStates: {},
    };
  }

  const allRuns = db
    .prepare(
      `SELECT id, segment, trigger_post_id, member_id, adapter, status, turn_id,
              input_json, binding_json, created_at, released_at
       FROM runs WHERE case_id = ? ORDER BY created_at ASC, id ASC`,
    )
    .all(caseId) as RawSelfOnlyRunRow[];

  const memberById = new Map(plan.members.map((m) => [m.id, m]));
  const membersToInspect = params.targetMembers ?? requiredMembers;
  const requiredSet = new Set(requiredMembers);
  const memberStates: Record<string, SelfOnlyMemberEligibility> = {};

  for (const memberId of membersToInspect) {
    const member = memberById.get(memberId);
    const adapter = member?.adapter ?? 'unknown';

    if (!requiredSet.has(memberId)) {
      memberStates[memberId] = {
        memberId,
        adapter,
        eligible: false,
        reason: 'self_only_invalid_target',
        detail: `成员 ${memberId} 不在原完整盲审广播 Q${solicitPostId} 的审席名册中。`,
      };
      continue;
    }

    // 拒链 ⑤（前置驱动能力核验）：仅 agy-acp / codex-gpt 支持自动会话复用
    if (!supportsAutoSessionReuse(adapter)) {
      memberStates[memberId] = {
        memberId,
        adapter,
        eligible: false,
        reason: 'self_only_adapter_unsupported',
        detail: `成员 ${memberId} 使用的驱动 ${adapter} 不支持自动会话复用，禁止 self_only 同席增量复核。`,
      };
      continue;
    }

    // 拒链 ③：校验原答卷被广播选中且来源 Run 为未替代的隔离持久 seed
    const selected = selectedReplyByMember.get(memberId);
    if (!selected || !selected.runId) {
      memberStates[memberId] = {
        memberId,
        adapter,
        eligible: false,
        reason: 'self_only_reply_not_selected',
        detail: `成员 ${memberId} 的答卷未被原完整广播 #${gatherRow.id} 选中。`,
      };
      continue;
    }

    const memberRuns = allRuns.filter((r) => r.member_id === memberId);
    const seedIdx = memberRuns.findIndex((r) => r.id === selected.runId);
    if (seedIdx < 0) {
      memberStates[memberId] = {
        memberId,
        adapter,
        eligible: false,
        reason: 'self_only_seed_chain_broken',
        detail: `找不到成员 ${memberId} 的原盲审 seed 运行 ${selected.runId}。`,
      };
      continue;
    }

    const seedRun = memberRuns[seedIdx]!;
    const seedInput = parseJsonObject(seedRun.input_json);
    const seedBinding = parseJsonObject(seedRun.binding_json);
    const seedIsEphemeral = isEphemeralRun({
      adapter: seedRun.adapter,
      input: seedInput,
      binding: seedBinding,
    });
    const seedIsRetry = seedInput['explicitReviewRetry'] === true;

    // 若广播选中了临时重跑答卷（原 seed 已被重跑替代），或存在更早同 Q 尝试被临时重跑替代 -> 拒链 ③
    const hadEarlierAttemptForSameSolicit = memberRuns
      .slice(0, seedIdx)
      .some((r) => r.trigger_post_id === solicitPostId);
    if (seedIsRetry || (seedIsEphemeral && hadEarlierAttemptForSameSolicit)) {
      memberStates[memberId] = {
        memberId,
        adapter,
        eligible: false,
        reason: 'self_only_seed_superseded',
        seedRunId: seedRun.id,
        detail: `成员 ${memberId} 在 Q${solicitPostId} 的原盲审 seed 已被重跑替代（选中运行 ${seedRun.id} 为临时重跑），禁止 self_only 增量复核。`,
      };
      continue;
    }

    if (seedRun.status !== 'completed' || seedRun.released_at === null || seedIsEphemeral) {
      memberStates[memberId] = {
        memberId,
        adapter,
        eligible: false,
        reason: 'self_only_seed_chain_broken',
        seedRunId: seedRun.id,
        detail: `成员 ${memberId} 原盲审运行 ${seedRun.id} 非有效持久 seed（status=${seedRun.status}, ephemeral=${String(seedIsEphemeral)}）。`,
      };
      continue;
    }

    // 拒链 ④：检查广播后是否已受其他公开历史污染（任何非 self_only 后续运行即视为污染）
    const subsequentRuns = memberRuns.slice(seedIdx + 1);
    let pollutedByRunId: string | null = null;
    let chainBrokenReason: string | null = null;
    let latestChainRun: RawSelfOnlyRunRow = seedRun;

    for (const sub of subsequentRuns) {
      const subInput = parseJsonObject(sub.input_json);
      const subBinding = parseJsonObject(sub.binding_json);
      if (subInput['historyScope'] !== 'self_only') {
        pollutedByRunId = sub.id;
        break;
      }
      if (sub.status !== 'completed' || sub.released_at === null) {
        chainBrokenReason = `后续 self_only 运行 ${sub.id} 状态为 ${sub.status}，会话链已中断。`;
        break;
      }
      if (isEphemeralRun({ adapter: sub.adapter, input: subInput, binding: subBinding })) {
        chainBrokenReason = `后续 self_only 运行 ${sub.id} 为临时轮，会话链已中断。`;
        break;
      }
      const resumedFrom = nonEmpty(subBinding['resumedFromRunId']);
      if (resumedFrom !== latestChainRun.id) {
        chainBrokenReason = `后续 self_only 运行 ${sub.id} 未接续前序会话 ${latestChainRun.id}，会话链已断裂。`;
        break;
      }
      latestChainRun = sub;
    }

    if (pollutedByRunId) {
      memberStates[memberId] = {
        memberId,
        adapter,
        eligible: false,
        reason: 'self_only_public_history_polluted',
        seedRunId: seedRun.id,
        detail: `成员 ${memberId} 在广播后已执行非 self_only 运行 ${pollutedByRunId}（可能已吸收公开历史），禁止回退 self_only 增量复核。`,
      };
      continue;
    }

    if (chainBrokenReason) {
      memberStates[memberId] = {
        memberId,
        adapter,
        eligible: false,
        reason: 'self_only_seed_chain_broken',
        seedRunId: seedRun.id,
        detail: chainBrokenReason,
      };
      continue;
    }

    // 拒链 ⑤：核验最新链尾 Run 的真实可续聊会话锚点完整存在（严禁静默冷启）
    const tailBinding = parseJsonObject(latestChainRun.binding_json);
    if (adapter === CODEX_ADAPTER_ID) {
      const tid = nonEmpty(tailBinding['threadId']);
      const turnId = nonEmpty(tailBinding['turnId']) ?? nonEmpty(latestChainRun.turn_id);
      if (!tid || !turnId) {
        memberStates[memberId] = {
          memberId,
          adapter,
          eligible: false,
          reason: 'self_only_seed_chain_broken',
          seedRunId: seedRun.id,
          latestChainRunId: latestChainRun.id,
          detail: `成员 ${memberId} 的 Codex 隔离持久 seed ${latestChainRun.id} 缺少完整 threadId/turnId 锚点，禁止冷启降级。`,
        };
        continue;
      }
    } else if (adapter === 'agy-acp') {
      const sid = nonEmpty(tailBinding['acpSessionId']) ?? nonEmpty(tailBinding['sessionId']);
      const gdir = nonEmpty(tailBinding['geminiDir']);
      if (!sid || !gdir) {
        memberStates[memberId] = {
          memberId,
          adapter,
          eligible: false,
          reason: 'self_only_seed_chain_broken',
          seedRunId: seedRun.id,
          latestChainRunId: latestChainRun.id,
          detail: `成员 ${memberId} 的 AGY 隔离持久 seed ${latestChainRun.id} 缺少完整 acpSessionId/geminiDir 锚点，禁止冷启降级。`,
        };
        continue;
      }
    }

    memberStates[memberId] = {
      memberId,
      adapter,
      eligible: true,
      seedRunId: seedRun.id,
      latestChainRunId: latestChainRun.id,
    };
  }

  return {
    solicitPostId,
    broadcastPostId: gatherRow.id,
    stage,
    ...(deliveryPostId !== undefined ? { deliveryPostId } : {}),
    ...(cycle !== undefined ? { cycle } : {}),
    ...(round !== undefined ? { round } : {}),
    broadcastMissing: false,
    broadcastIncomplete: false,
    requiredMembers,
    memberStates,
  };
}
