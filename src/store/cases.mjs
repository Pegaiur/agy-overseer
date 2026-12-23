// v4 Cases 核心装配门面（≤1,000L）：组合 workspaces / queries / runs / recovery / settlement 子域，
// 承载 startCase 与 controlCase 入口（零静态 node:sqlite，严禁子域反向导入）。
import path from 'node:path';
import {
  buildCanonicalIntentForIdempotency,
  getCaseTemplateDefaults,
  resolveCodexEphemeralPolicy,
  shouldDefaultCodexEphemeral,
} from '../shared/case.mjs';
import { ContractError, ERROR_CODES } from '../shared/contract.mjs';
import {
  isActiveRunStatus,
  isEquivalentSessionKey,
  isPlainObject,
  normalizeCodexThreadKey,
} from '../shared/primitives.mjs';
import {
  PROTOCOL_VERSION,
  compileCasePlan,
  isValidGatherBroadcastForDelivery,
  resolveCaseThreadOwnerFirstTurnMap,
  resolveResumePlan,
} from '../shared/protocol.mjs';
import { sanitizeReasonToken } from '../shared/validation.mjs';
import { parseStoredJson } from './common.mjs';
import { createCasesQueriesDomain, hydrateCaseSummary } from './cases-queries.mjs';
import { createCasesRecoveryDomain } from './cases-recovery.mjs';
import {
  createCasesRunsDomain,
  defaultAdapterForMember,
  normalizeMemberSessionKey,
} from './cases-runs.mjs';
import { createCasesSettlementDomain } from './cases-settlement.mjs';
import {
  createCasesWorkspacesDomain,
  normalizeLexicalCheckout,
  normalizeWorkspaceMeta,
} from './cases-workspaces.mjs';
import { hydratePost, verifyControlReplay } from './posts.mjs';
import {
  initVisibilityStatements,
  loadCaseVisibilityContext,
} from './visibility.mjs';

/**
 * 装配 v4 Cases 领域（保持 createCasesDomain 公共接口 100% 兼容）。
 */
export function createCasesDomain(ctx, postsDomain) {
  const { db } = ctx;
  initVisibilityStatements(db);
  const workspacesDomain = createCasesWorkspacesDomain(ctx);
  const queriesDomain = createCasesQueriesDomain(ctx, postsDomain, workspacesDomain);
  const runsDomain = createCasesRunsDomain(ctx, postsDomain, workspacesDomain);
  const recoveryDomain = createCasesRecoveryDomain(ctx, postsDomain);
  const settlementDomain = createCasesSettlementDomain(
    ctx,
    postsDomain,
    workspacesDomain,
    queriesDomain,
    runsDomain,
    recoveryDomain,
  );

  const stmtCaseById = db.prepare('SELECT * FROM cases WHERE id = ?');
  const stmtRunById = db.prepare('SELECT * FROM runs WHERE id = ?');
  const stmtCaseRunsForResume = db.prepare(
    `SELECT id, member_id, status, trigger_post_id, input_json
     FROM runs
     WHERE case_id = ?
     ORDER BY created_at DESC, rowid DESC`,
  );
  const stmtLatestSalonTurnResumeAfterSegment = db.prepare(
    `SELECT segment, payload_json
     FROM posts
     WHERE case_id = ?
       AND kind = 'control'
       AND segment > ?
       AND json_extract(payload_json, '$.action') = 'resume'
       AND json_extract(payload_json, '$.resumePlan.stage') = 'salon_turn'
     ORDER BY id DESC
     LIMIT 1`,
  );
  const stmtInsertCase = db.prepare(
    `INSERT INTO cases (
      id, template, project_id, project_root, title, brief, actor_subject, conversation_id,
      config_json, members_json, state, reason, revision, segment, remaining_runs,
      return_holds_json, current_v, current_q, created_at, updated_at, closed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, NULL)`,
  );
  const stmtUpdateCaseControl = db.prepare(
    `UPDATE cases
     SET state = ?,
         reason = ?,
         revision = ?,
         segment = ?,
         remaining_runs = ?,
         current_v = ?,
         updated_at = ?,
         closed_at = ?
     WHERE id = ?`,
  );
  const stmtReleaseRun = db.prepare(
    `UPDATE runs
     SET released_at = COALESCE(released_at, ?),
         binding_json = ?,
         updated_at = ?
     WHERE id = ?`,
  );

  /**
   * 分别读取当前恢复目标 Q 的两项真实属性（基于实际 solicit Post，严禁混用或退回初始 plan.blind）：
   * - isBlind: 当前 Q 是否为独立盲写 solicit（payload.independentReview === true）；
   * - published: 当前 Q 是否已写出 gather 广播。
   */
  function resolveCurrentSolicitContextInTx(caseRow, exitEnvelope) {
    let targetSolicitId =
      Number.isSafeInteger(exitEnvelope?.anchor?.solicitPostId) && exitEnvelope.anchor.solicitPostId >= 1
        ? exitEnvelope.anchor.solicitPostId
        : null;
    if (
      targetSolicitId === null &&
      Number.isSafeInteger(exitEnvelope?.anchor?.broadcastPostId) &&
      exitEnvelope.anchor.broadcastPostId >= 1
    ) {
      const bcPost = postsDomain.internal.getPostRawById(exitEnvelope.anchor.broadcastPostId);
      if (bcPost && bcPost.caseId === caseRow.id && Number.isSafeInteger(bcPost.refPostId) && bcPost.refPostId >= 1) {
        targetSolicitId = bcPost.refPostId;
      }
    }
    if (targetSolicitId === null && Number.isSafeInteger(caseRow.current_q) && caseRow.current_q >= 1) {
      targetSolicitId = caseRow.current_q;
    }
    if (targetSolicitId === null) {
      return { isBlind: undefined, published: undefined };
    }
    const post = postsDomain.internal.getPostRawById(targetSolicitId);
    if (!post || post.caseId !== caseRow.id || post.kind !== 'solicit') {
      return { isBlind: undefined, published: undefined };
    }
    return {
      isBlind: post.payload?.independentReview === true,
      published: Boolean(postsDomain.methods.getGatherBroadcastForSolicit(post.id)),
    };
  }

  /**
   * 解析恢复源 Run 的真实权限、归属成员与 ask_reply 标记（用于解耦非写 retry 目标绑定）。
   */
  function resolveResumeSourceContextInTx(caseRow, anchorSourceRun) {
    if (!anchorSourceRun || anchorSourceRun.case_id !== caseRow.id) {
      return { sourceRunAccess: undefined, sourceMemberId: undefined, sourceIsAskReply: false };
    }
    let sourceRunAccess = anchorSourceRun.access;
    let sourceMemberId = anchorSourceRun.member_id;
    const srcInput = anchorSourceRun.input_json
      ? parseStoredJson(anchorSourceRun.input_json, 'runs.input_json')
      : {};
    const sourceIsAskReply =
      srcInput?.phase === 'ask_reply' || srcInput?.turnContext?.via === 'ask_reply';
    if (sourceIsAskReply && anchorSourceRun.trigger_post_id) {
      const askPost = postsDomain.internal.getPostRawById(anchorSourceRun.trigger_post_id);
      if (askPost && askPost.caseId === caseRow.id && askPost.kind === 'ask') {
        if (typeof askPost.fromMember === 'string' && askPost.fromMember.trim()) {
          sourceMemberId = askPost.fromMember.trim();
        }
        const origReturnAccess = askPost.payload?.returnAccess;
        if (origReturnAccess === 'read' || origReturnAccess === 'write') {
          sourceRunAccess = origReturnAccess;
        } else if (askPost.sourceRunId) {
          const origAskerRun = stmtRunById.get(askPost.sourceRunId);
          if (origAskerRun && origAskerRun.case_id === caseRow.id) {
            sourceRunAccess = origAskerRun.access;
          }
        }
      }
    }
    return { sourceRunAccess, sourceMemberId, sourceIsAskReply };
  }

  /**
   * 扫描顺序圆桌恢复上下文（sourceRunMeta / salonLastTurn / maxSalonTurnRound / hasPendingReturnHold）：
   * - 使用 postsDomain.internal.getPostByRunAndKind 做 O(1) 回复/求助/交棒事实查询（禁读 100 帖截断快照）；
   * - 产出 turnSettled 替代原因码白名单，同时严守旧段未答齐 ask_peer hold 切段退款后继续下一席契约。
   */
  function collectSalonResumeContextInTx(caseRow, summary, anchorSourceRun) {
    if (caseRow.template !== 'salon') {
      return {
        sourceRunMeta: null,
        salonLastTurn: null,
        maxSalonTurnRound: null,
        hasPendingReturnHold: false,
        pendingBlindBroadcastPostId: null,
      };
    }
    const caseRuns = stmtCaseRunsForResume.all(caseRow.id);

    const extractSalonTurnBase = (runRow) => {
      if (!runRow) return null;
      const runInput = runRow.input_json ? parseStoredJson(runRow.input_json, 'runs.input_json') : {};
      const isSalonTurn =
        (runInput?.turnContext?.stage === 'salon_turn' || runInput?.phase === 'salon_turn') &&
        runInput?.phase !== 'ask_reply';
      if (!isSalonTurn) return null;
      let round = Number.isSafeInteger(runInput?.turnContext?.round) && runInput.turnContext.round >= 1
        ? runInput.turnContext.round
        : null;
      let seatIndex = Number.isSafeInteger(runInput?.seatIndex) && runInput.seatIndex >= 0
        ? runInput.seatIndex
        : null;
      if ((round === null || seatIndex === null) && runRow.trigger_post_id) {
        const trigPost = postsDomain.internal.getPostRawById(runRow.trigger_post_id);
        if (round === null && Number.isSafeInteger(trigPost?.payload?.round) && trigPost.payload.round >= 1) {
          round = trigPost.payload.round;
        }
        if (seatIndex === null && Number.isSafeInteger(trigPost?.payload?.seatIndex) && trigPost.payload.seatIndex >= 0) {
          seatIndex = trigPost.payload.seatIndex;
        }
      }
      return {
        runId: runRow.id,
        memberId: runRow.member_id,
        status: runRow.status,
        stage: 'salon_turn',
        ...(round !== null ? { round } : {}),
        ...(seatIndex !== null ? { seatIndex } : {}),
      };
    };

    const computeSalonTurnSettled = (runRow) => {
      if (runRow.status !== 'completed') return false;
      const replyPost = postsDomain.internal.getPostByRunAndKind(runRow.id, 'reply');
      if (!replyPost) return true;
      if (replyPost.payload?.actionError) return false;
      const act = replyPost.payload?.action?.action ?? null;
      if (act === 'ask_human') return false;
      if (act === 'ask_peer') {
        const askPost = postsDomain.internal.getPostByRunAndKind(runRow.id, 'ask');
        if (!askPost) return false;
        const holdCount = Number(summary.returnHolds?.[String(askPost.id)] || 0);
        const gatherBc = postsDomain.methods.getGatherBroadcastForSolicit(askPost.id);
        if (gatherBc) {
          if (holdCount > 0) return false;
          const hasAskReturn = caseRuns.some((r) => {
            if (r.member_id !== askPost.fromMember) return false;
            if (r.trigger_post_id === gatherBc.id) return true;
            if (!r.input_json) return false;
            const inp = parseStoredJson(r.input_json, 'runs.input_json');
            return inp?.phase === 'ask_return' && inp?.askPostId === askPost.id;
          });
          return hasAskReturn;
        }
        const requiredTargets = Array.isArray(askPost.toMembers) ? askPost.toMembers : [];
        const answeredSet = new Set(
          postsDomain.methods
            .listRepliesForSolicit(askPost.id, { viewer: 'internal_gather' })
            .map((p) => p.fromMember)
            .filter(Boolean),
        );
        const allTargetsAnswered =
          requiredTargets.length > 0 && requiredTargets.every((id) => answeredSet.has(id));
        if (holdCount > 0) {
          // 返航预留仍在账上：暂停期答齐待原席消费返航；仍在途未答齐则切段退款并推进下一席；子 Run 已全败则原席重试
          if (allTargetsAnswered) return false;
          return caseRuns.some((r) => r.trigger_post_id === askPost.id && isActiveRunStatus(r.status));
        }
        // holdCount === 0 且无 ask_gather 广播：旧段未答齐求助若已在切段恢复时退款并推进离开，迟到答复/终态绝不逆转已推进席位
        // 仅检视后续 salon_turn 恢复计划，防止中间插入未启动的 salon_blind(review) 恢复记录遮蔽已推进事实
        if (Number.isSafeInteger(askPost.segment) && askPost.segment < caseRow.segment) {
          if (allTargetsAnswered) return true;
          const laterResume = stmtLatestSalonTurnResumeAfterSegment.get(caseRow.id, askPost.segment);
          if (laterResume?.payload_json) {
            const rp = parseStoredJson(laterResume.payload_json, 'posts.payload_json')?.resumePlan;
            if (rp?.stage === 'salon_turn') {
              const askRound = Number(askPost.payload?.turnContext?.round);
              const movedPastMember =
                Array.isArray(rp.targetMembers) &&
                rp.targetMembers.length === 1 &&
                rp.targetMembers[0] !== askPost.fromMember;
              const movedPastRound =
                Number.isSafeInteger(rp.round) &&
                Number.isSafeInteger(askRound) &&
                rp.round > askRound;
              if (movedPastMember || movedPastRound) return true;
            }
          }
        }
        return false;
      }
      if (act === 'handover') {
        const hoPost = postsDomain.internal.getPostByRunAndKind(runRow.id, 'handover');
        if (!hoPost) return false;
        return caseRuns.some((r) => r.trigger_post_id === hoPost.id);
      }
      return true;
    };

    let sourceRunMeta = null;
    if (anchorSourceRun && anchorSourceRun.case_id === caseRow.id) {
      const base = extractSalonTurnBase(anchorSourceRun);
      if (base) {
        sourceRunMeta = { ...base, turnSettled: computeSalonTurnSettled(anchorSourceRun) };
      }
    }

    let salonLastTurn = null;
    let maxSalonTurnRound = null;
    for (const rRow of caseRuns) {
      const base = extractSalonTurnBase(rRow);
      if (!base) continue;
      if (!salonLastTurn) {
        salonLastTurn = { ...base, turnSettled: computeSalonTurnSettled(rRow) };
      }
      if (Number.isSafeInteger(base.round) && base.round >= 1) {
        if (maxSalonTurnRound === null || base.round > maxSalonTurnRound) {
          maxSalonTurnRound = base.round;
        }
      }
    }

    let hasPendingReturnHold = false;
    const refSalonTurn = sourceRunMeta ?? salonLastTurn;
    if (refSalonTurn) {
      for (const [holdKey, rawHeld] of Object.entries(summary.returnHolds || {})) {
        if (Number(rawHeld || 0) <= 0 || !/^[1-9][0-9]*$/.test(holdKey)) continue;
        const askPost = postsDomain.internal.getPostRawById(Number(holdKey));
        const askRound = Number(askPost?.payload?.turnContext?.round);
        const roundMatches =
          !Number.isSafeInteger(refSalonTurn.round) ||
          !Number.isSafeInteger(askRound) ||
          askRound === refSalonTurn.round;
        if (
          askPost &&
          askPost.caseId === caseRow.id &&
          askPost.kind === 'ask' &&
          roundMatches &&
          ((refSalonTurn.runId && askPost.sourceRunId === refSalonTurn.runId) ||
            askPost.fromMember === refSalonTurn.memberId)
        ) {
          // 仅已答齐待返航的 returnHold（已写 ask_gather 广播或全部被问成员已答复）才计为原席未完成；
          // 旧段仍在途未答齐的 hold 将在切段恢复时退费，不误重派原席。
          const hasGatherBc = Boolean(postsDomain.methods.getGatherBroadcastForSolicit(askPost.id));
          const requiredTargets = Array.isArray(askPost.toMembers) ? askPost.toMembers : [];
          const answeredSet = hasGatherBc
            ? null
            : new Set(
                postsDomain.methods
                  .listRepliesForSolicit(askPost.id, { viewer: 'internal_gather' })
                  .map((p) => p.fromMember)
                  .filter(Boolean),
              );
          if (
            hasGatherBc ||
            (requiredTargets.length > 0 && requiredTargets.every((id) => answeredSet.has(id)))
          ) {
            hasPendingReturnHold = true;
            break;
          }
        }
      }
    }

    // 基于客观账本事实判定最新盲写是否已发布广播且其后尚未启动任何 salon_turn（防止 pause 等控制动作抹掉 anchor.broadcastPostId 后绕过 maxRounds / 继承旧票）
    let pendingBlindBroadcastPostId = null;
    if (Number.isSafeInteger(caseRow.current_q) && caseRow.current_q >= 1) {
      const currentQPost = postsDomain.internal.getPostRawById(caseRow.current_q);
      if (
        currentQPost &&
        currentQPost.caseId === caseRow.id &&
        currentQPost.kind === 'solicit' &&
        currentQPost.payload?.independentReview === true
      ) {
        const blindBc = postsDomain.methods.getGatherBroadcastForSolicit(currentQPost.id);
        if (blindBc) {
          const hasSalonTurnAfterBlindBc = caseRuns.some((rRow) => {
            if (!extractSalonTurnBase(rRow)) return false;
            if (Number.isSafeInteger(rRow.trigger_post_id) && rRow.trigger_post_id > blindBc.id) {
              return true;
            }
            const inp = rRow.input_json ? parseStoredJson(rRow.input_json, 'runs.input_json') : {};
            return inp?.turnContext?.broadcastPostId === blindBc.id || inp?.gatherPostId === blindBc.id;
          });
          if (!hasSalonTurnAfterBlindBc) {
            pendingBlindBroadcastPostId = blindBc.id;
          }
        }
      }
    }

    return { sourceRunMeta, salonLastTurn, maxSalonTurnRound, hasPendingReturnHold, pendingBlindBroadcastPostId };
  }

  return {
    startCase({
      actor = null,
      input,
      kind = null,
      project = null,
      workspace = null,
      instanceId = null,
      executionSnapshots = null,
      preStartKeysByMemberId = null,
      initialTriggerPost = null,
      initialRuns = undefined,
      hasExplicitTarget = null,
      precomputedIntent = null,
    } = {}) {
      ctx.assertOpen();
      const rawInput = isPlainObject(input) ? input : {};
      const actorSubject = actor?.subject ?? rawInput.actorSubject ?? null;
      const conversationId = actor?.conversationId ?? rawInput.conversationId ?? null;

      const { normalized, intent, canonical } =
        precomputedIntent ?? buildCanonicalIntentForIdempotency(rawInput, { kind });
      if (normalized.action !== 'start') {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, 'startCase 仅接受 start 或 dispatch 意图。');
      }

      const explicitTargetFlag =
        hasExplicitTarget !== null
          ? Boolean(hasExplicitTarget)
          : Boolean(normalized.projectPath !== undefined || normalized.projectId !== undefined);
      const rawRoot =
        workspace?.cwd ??
        project?.workspace?.cwd ??
        project?.root ??
        normalized.projectPath ??
        workspace?.checkoutRoot ??
        null;
      const lexTarget = rawRoot !== null ? normalizeLexicalCheckout(rawRoot) : null;
      const frozenCwd = lexTarget ? lexTarget.checkoutRoot : null;
      const effectiveInstanceId = runsDomain.internal.resolveInstanceId(instanceId);
      const ts = ctx.clock();

      return ctx.withTx(() => {
        const existingCtrl = postsDomain.internal.lookupControlRowByRequestId(normalized.requestId);
        if (existingCtrl) {
          const replay = verifyControlReplay({
            existingPost: hydratePost(existingCtrl),
            canonicalIntent: canonical,
            frozenCwd,
            hasExplicitTarget: explicitTargetFlag,
          });
          return {
            receipt: replay.receipt,
            case: queriesDomain.internal.getCaseImpl(replay.post.caseId),
            replayed: true,
          };
        }

        if (!frozenCwd) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, 'startCase 需要有效的工作目录 project.root 或 projectPath。');
        }
        const projectId =
          (typeof project?.projectId === 'string' && project.projectId.trim()) ||
          normalized.projectId ||
          path.win32.basename(frozenCwd.replace(/\//g, '\\')) ||
          'workspace';

        const caseId = `case-${ctx.idGenerator()}`;
        const defaults = getCaseTemplateDefaults(normalized.template);
        const wsSrc = isPlainObject(workspace) ? workspace : (isPlainObject(project?.workspace) ? project.workspace : null);
        const probedWsMeta = normalizeWorkspaceMeta(
          (typeof wsSrc?.checkoutRoot === 'string' && wsSrc.checkoutRoot.trim()) ||
            (typeof project?.root === 'string' && project.root.trim()) ||
            frozenCwd,
          wsSrc,
          { fallbackCwd: frozenCwd },
        );
        const configWorkspace = probedWsMeta
          ? {
              ...normalized.workspace,
              cwd: probedWsMeta.cwd,
              checkoutRoot: probedWsMeta.checkoutRoot,
              checkoutKey: probedWsMeta.checkoutKey,
              repoKey: probedWsMeta.repoKey,
              cwdRel: probedWsMeta.cwdRel,
              gitState: probedWsMeta.gitState,
              ...(probedWsMeta.gitProbeAnchor ? { gitProbeAnchor: probedWsMeta.gitProbeAnchor } : {}),
            }
          : normalized.workspace;
        const config = {
          protocolVersion: PROTOCOL_VERSION,
          workspace: configWorkspace,
          maxRuns: normalized.maxRuns,
          maxReworks: normalized.maxReworks,
          startMode: normalized.startMode,
          independentReview: normalized.independentReview,
          peerMode: normalized.peerMode,
          ...(normalized.salonEnd !== undefined ? { salonEnd: normalized.salonEnd } : {}),
          ...(normalized.maxRounds !== undefined ? { maxRounds: normalized.maxRounds } : {}),
          ...(normalized.entryPaths ? { entryPaths: normalized.entryPaths } : {}),
          ...(normalized.sourceRunId ? { sourceRunId: normalized.sourceRunId } : {}),
          ...(normalized.sourceMode ? { sourceMode: normalized.sourceMode } : {}),
          ...(normalized.threadId ? { threadId: normalized.threadId } : {}),
          ...(normalized.ephemeral !== undefined ? { ephemeral: normalized.ephemeral } : {}),
          ...(shouldDefaultCodexEphemeral(normalized) ? { codexDefaultEphemeral: true } : {}),
          ...(normalized.imagePaths ? { imagePaths: normalized.imagePaths } : {}),
        };

        const casePlan = compileCasePlan(
          { template: normalized.template, members: normalized.members, config },
          { strict: true },
        );

        // 复用共享单一真相源推导首轮允许继承 config.threadId 的归属成员上下文
        const firstTurnContextByMemberId = resolveCaseThreadOwnerFirstTurnMap(casePlan);

        const normalizedExplicitThreadKey = normalized.threadId
          ? normalizeCodexThreadKey(normalized.threadId)
          : null;
        const memberAdapterById = new Map();
        const ownerDerivedThreadKeyByMemberId = new Map();
        const members = normalized.members.map((m, idx) => {
          const pre = isPlainObject(preStartKeysByMemberId) && isPlainObject(preStartKeysByMemberId[m.id])
            ? preStartKeysByMemberId[m.id]
            : null;
          const snap =
            (isPlainObject(executionSnapshots) ? executionSnapshots[m.id] : null) ??
            (Array.isArray(executionSnapshots) ? executionSnapshots[idx] : null) ??
            (isPlainObject(executionSnapshots) && executionSnapshots.snapshotVersion === 1 ? executionSnapshots : null);
          const memberAdapter = snap?.adapter ?? m.adapter ?? defaultAdapterForMember(m);
          memberAdapterById.set(m.id, memberAdapter);
          let nextSessionKey = m.sessionKey ?? null;
          let nextMemoryKey = m.memoryKey ?? null;
          if (!nextSessionKey && typeof pre?.sessionKey === 'string' && pre.sessionKey.trim()) {
            nextSessionKey = pre.sessionKey.trim();
          }
          if (normalizedExplicitThreadKey && memberAdapter === 'codex-gpt') {
            const firstTurnCtx = firstTurnContextByMemberId.get(m.id);
            if (firstTurnCtx) {
              const policy = resolveCodexEphemeralPolicy({
                template: normalized.template,
                caseConfig: config,
                adapter: memberAdapter,
                runInput: firstTurnCtx.runInput,
                triggerPost: firstTurnCtx.triggerPost,
              });
              if (!policy.isolated && !policy.ephemeral && !policy.suppressCaseThreadId) {
                ownerDerivedThreadKeyByMemberId.set(m.id, normalizedExplicitThreadKey);
                if (!nextSessionKey && initialRuns === undefined) {
                  nextSessionKey = normalizedExplicitThreadKey;
                }
              }
            }
          }
          if (nextSessionKey && normalized.threadId && nextSessionKey === normalized.threadId) {
            nextSessionKey = normalizedExplicitThreadKey;
          } else if (nextSessionKey) {
            nextSessionKey = normalizeMemberSessionKey(nextSessionKey, memberAdapter);
          }
          if (!nextMemoryKey && typeof pre?.memoryKey === 'string' && pre.memoryKey.trim()) {
            nextMemoryKey = pre.memoryKey.trim();
          }
          if (nextSessionKey === (m.sessionKey ?? null) && nextMemoryKey === (m.memoryKey ?? null)) return m;
          return {
            ...m,
            ...(nextSessionKey ? { sessionKey: nextSessionKey } : {}),
            ...(nextMemoryKey ? { memoryKey: nextMemoryKey } : {}),
          };
        });

        let runSpecs = [];
        if (initialRuns !== undefined) {
          runSpecs = Array.isArray(initialRuns) ? initialRuns : [];
        } else if (normalized.template === 'single') {
          const m = members[0];
          const snap =
            (isPlainObject(executionSnapshots) ? executionSnapshots[m.id] : null) ??
            (Array.isArray(executionSnapshots) ? executionSnapshots[0] : null) ??
            (isPlainObject(executionSnapshots) && executionSnapshots.snapshotVersion === 1 ? executionSnapshots : null);
          const singleAdapter = snap?.adapter ?? m.adapter ?? defaultAdapterForMember(m);
          const mainCheckoutRoot = project?.root ?? normalized.projectPath ?? null;
          const mainCheckoutFolded = mainCheckoutRoot ? normalizeLexicalCheckout(mainCheckoutRoot).foldedRoot : null;
          const wsCheckoutFolded =
            workspace && typeof workspace.checkoutRoot === 'string' && workspace.checkoutRoot.trim()
              ? normalizeLexicalCheckout(workspace.checkoutRoot).foldedRoot
              : null;
          const hasIsolatedWorktree = Boolean(
            wsCheckoutFolded &&
            (
              (workspace.kind === 'worktree' && (!mainCheckoutFolded || wsCheckoutFolded !== mainCheckoutFolded)) ||
              (mainCheckoutFolded && wsCheckoutFolded !== mainCheckoutFolded)
            ),
          );
          let singleWs = null;
          let deferWorkspaceLock = false;
          if (normalized.workspace.mode === 'reuse') {
            singleWs = null;
          } else if (normalized.workspace.mode === 'worktree') {
            if (hasIsolatedWorktree) singleWs = { ...workspace, kind: 'worktree' };
            else deferWorkspaceLock = true;
          } else if (m.access === 'write') {
            singleWs = hasIsolatedWorktree
              ? workspace
              : (probedWsMeta ?? workspace ?? { kind: 'direct', checkoutRoot: frozenCwd });
          } else {
            singleWs = workspace ?? null;
          }
          runSpecs = [
            {
              memberId: m.id,
              purpose: m.purpose,
              access: m.access,
              adapter: singleAdapter,
              workspace: singleWs,
              workspaceId: normalized.workspace.mode === 'reuse' ? normalized.workspace.workspaceId : null,
              deferWorkspaceLock,
              sessionKey: m.sessionKey ?? null,
              memoryKey: m.memoryKey ?? null,
              executionSnapshot: snap,
              input: {
                brief: normalized.brief,
                turnContext: { stage: 'single', round: 1 },
                ...(normalized.workspace.scope ? { scope: normalized.workspace.scope } : {}),
                ...(normalized.imagePaths ? { imagePaths: normalized.imagePaths } : {}),
              },
            },
          ];
        }

        const specKeysByMember = new Map();
        for (const s of runSpecs) {
          if (!s?.memberId) continue;
          let entry = specKeysByMember.get(s.memberId);
          if (!entry) {
            entry = { inheritSess: false, sessionKeys: [], inheritMem: false, memoryKeys: new Set() };
            specKeysByMember.set(s.memberId, entry);
          }
          if (Object.hasOwn(s, 'sessionKey')) {
            if (typeof s.sessionKey === 'string' && s.sessionKey.trim()) entry.sessionKeys.push(s.sessionKey.trim());
          } else entry.inheritSess = true;
          if (Object.hasOwn(s, 'memoryKey')) {
            if (typeof s.memoryKey === 'string' && s.memoryKey.trim()) entry.memoryKeys.add(s.memoryKey.trim());
          } else entry.inheritMem = true;
        }
        const startSessionEntries = [];
        const startMemoryOwner = new Map();
        const assertUniqueStartSessionKey = (memberId, rawKey, adapterForNorm) => {
          const norm = normalizeMemberSessionKey(rawKey, adapterForNorm);
          if (!norm) return;
          if (startSessionEntries.some((e) => e.memberId !== memberId && isEquivalentSessionKey(e.key, norm))) {
            throw new ContractError(ERROR_CODES.BUSY, `同委托成员存在重复 session_key：${norm}`, { reason: 'session_key_busy' });
          }
          if (!startSessionEntries.some((e) => e.memberId === memberId && isEquivalentSessionKey(e.key, norm))) {
            startSessionEntries.push({ memberId, key: norm });
          }
        };
        const assertUniqueStartMemoryKey = (memberId, rawKey) => {
          if (typeof rawKey !== 'string' || !rawKey.trim()) return;
          const norm = rawKey.trim();
          const existingOwner = startMemoryOwner.get(norm);
          if (existingOwner && existingOwner !== memberId) {
            throw new ContractError(ERROR_CODES.BUSY, `同委托成员存在重复 memory_key：${norm}`, { reason: 'memory_key_busy' });
          }
          startMemoryOwner.set(norm, memberId);
        };
        for (const m of members) {
          const memberAdapter = memberAdapterById.get(m.id) ?? m.adapter ?? defaultAdapterForMember(m);
          const covered = specKeysByMember.get(m.id);
          if (m.sessionKey) assertUniqueStartSessionKey(m.id, m.sessionKey, memberAdapter);
          const ownerThreadKey = ownerDerivedThreadKeyByMemberId.get(m.id);
          if (ownerThreadKey) assertUniqueStartSessionKey(m.id, ownerThreadKey, memberAdapter);
          if (covered) {
            for (const sk of covered.sessionKeys) assertUniqueStartSessionKey(m.id, sk, memberAdapter);
            for (const mk of covered.memoryKeys) assertUniqueStartMemoryKey(m.id, mk);
          }
          if (m.memoryKey) assertUniqueStartMemoryKey(m.id, m.memoryKey);
          const needCheckSess = Boolean(
            m.sessionKey &&
            !(covered && (covered.inheritSess || covered.sessionKeys.some((k) => isEquivalentSessionKey(k, m.sessionKey)))),
          );
          const needCheckMem = Boolean(
            m.memoryKey &&
            !(covered && (covered.inheritMem || covered.memoryKeys.has(m.memoryKey))),
          );
          if (needCheckSess || needCheckMem) {
            runsDomain.internal.checkExclusiveKeysInTx({
              caseId,
              sessionKey: needCheckSess ? m.sessionKey : null,
              memoryKey: needCheckMem ? m.memoryKey : null,
            });
          }
        }

        stmtInsertCase.run(
          caseId,
          normalized.template,
          projectId,
          frozenCwd,
          normalized.title,
          normalized.brief,
          actorSubject,
          conversationId,
          JSON.stringify(config),
          JSON.stringify(members),
          'running',
          'started',
          1,
          1,
          normalized.maxRuns ?? defaults.maxRuns,
          '{}',
          ts,
          ts,
        );

        if (normalized.workspace.mode === 'reuse' && normalized.workspace.workspaceId) {
          workspacesDomain.internal.claimWorkspaceForNewCaseInTx(normalized.workspace.workspaceId, caseId, ts);
        }

        const isSinglePrimaryRun = !initialTriggerPost && normalized.template === 'single' && runSpecs.length === 1;
        const primaryRunId = isSinglePrimaryRun ? (runSpecs[0].runId || `run-${ctx.idGenerator()}`) : null;
        if (isSinglePrimaryRun && !runSpecs[0].runId) {
          runSpecs[0] = { ...runSpecs[0], runId: primaryRunId };
        }

        const receipt = {
          accepted: true,
          requestId: normalized.requestId,
          caseId,
          ...(primaryRunId ? { runId: primaryRunId } : {}),
          segment: 1,
          revision: 1,
          waitId: `${caseId}.s1`,
        };

        const controlPost = postsDomain.internal.appendControlPostInTx({
          caseId,
          segment: 1,
          requestId: normalized.requestId,
          payload: {
            action: 'start',
            template: normalized.template,
            ephemeralTriState: true,
            intent,
            canonicalIntent: canonical,
            frozenCwd,
          },
          receipt,
          createdAt: ts,
        });

        let createdInitialTrigger = null;
        let effectiveTriggerPostId = controlPost.id;
        let effectiveRunSpecs = runSpecs;
        if (initialTriggerPost !== null && initialTriggerPost !== undefined) {
          if (!isPlainObject(initialTriggerPost)) {
            throw new ContractError(ERROR_CODES.INVALID_INPUT, 'startCase.initialTriggerPost 必须是 JSON 对象。');
          }
          const appended = runsDomain.internal.appendTriggerPostAndPatchRunsInTx({
            caseId,
            segment: 1,
            triggerPost: initialTriggerPost,
            runs: runSpecs,
            ts,
          });
          createdInitialTrigger = appended.triggerPost;
          effectiveTriggerPostId = createdInitialTrigger.id;
          effectiveRunSpecs = appended.runs;
        }

        const createdRuns = effectiveRunSpecs.length > 0
          ? runsDomain.internal.reserveAndInsertRunsInTx({
              caseRow: stmtCaseById.get(caseId),
              segment: 1,
              triggerPostId: effectiveTriggerPostId,
              runSpecs: effectiveRunSpecs,
              instanceId: effectiveInstanceId,
              ts,
            }).runs
          : [];

        return {
          receipt,
          case: queriesDomain.internal.getCaseImpl(caseId),
          runs: createdRuns,
          ...(createdInitialTrigger ? { triggerPost: createdInitialTrigger } : {}),
          replayed: false,
        };
      });
    },

    controlCase({ actor = null, input, precomputedIntent = null } = {}) {
      ctx.assertOpen();
      const rawInput = isPlainObject(input) ? input : {};
      const { normalized, intent, canonical } =
        precomputedIntent ?? buildCanonicalIntentForIdempotency(rawInput, { kind: 'case' });
      if (normalized.action === 'start') {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, 'controlCase 不接受 start 动作，请使用 startCase。');
      }
      const ts = ctx.clock();

      return ctx.withTx(() => {
        const existingCtrl = postsDomain.internal.lookupControlRowByRequestId(normalized.requestId);
        if (existingCtrl) {
          const replay = verifyControlReplay({
            existingPost: hydratePost(existingCtrl),
            canonicalIntent: canonical,
            hasExplicitTarget: false,
          });
          return {
            receipt: replay.receipt,
            case: queriesDomain.internal.getCaseImpl(replay.post.caseId),
            replayed: true,
          };
        }

        const caseRow = stmtCaseById.get(normalized.caseId);
        if (!caseRow) {
          throw new ContractError(ERROR_CODES.NOT_FOUND, `委托不存在：${normalized.caseId}`);
        }
        if (caseRow.revision !== normalized.expectedRevision) {
          throw new ContractError(
            ERROR_CODES.STALE_CONTROL,
            `委托版本不匹配（期望 revision=${normalized.expectedRevision}，当前 revision=${caseRow.revision}）。`,
          );
        }

        if (normalized.action === 'pause') {
          if (caseRow.state === 'closed') {
            throw new ContractError(ERROR_CODES.STALE_CONTROL, `委托 ${caseRow.id} 已关闭，不可暂停。`);
          }
          const rawPauseReason = typeof normalized.reason === 'string' && normalized.reason.trim()
            ? normalized.reason.trim()
            : 'paused';
          const pauseExitReason = sanitizeReasonToken(rawPauseReason, 'paused');
          const pauseStage = recoveryDomain.internal.resolveControlExitStage(caseRow, 'paused');
          const latestPauseRun = recoveryDomain.internal.getLatestRunByCase(caseRow.id);
          const paused = recoveryDomain.internal.transitionCaseWaitingInTx({
            caseRow,
            reason: pauseExitReason,
            exitFact: {
              class: 'interrupted',
              reason: pauseExitReason,
              anchor: {
                stage: pauseStage,
                ...(latestPauseRun?.id ? { sourceRunId: latestPauseRun.id } : {}),
                ...(Number.isSafeInteger(caseRow.current_v) && caseRow.current_v >= 1 ? { deliveryPostId: caseRow.current_v } : {}),
                ...(Number.isSafeInteger(caseRow.current_q) && caseRow.current_q >= 1 ? { solicitPostId: caseRow.current_q } : {}),
              },
            },
            ...(rawPauseReason !== pauseExitReason ? { payloadExtra: { pauseNote: rawPauseReason } } : {}),
            actorSubject: actor?.subject ?? null,
            requestId: normalized.requestId,
            intent,
            canonicalIntent: canonical,
            ts,
          });
          return {
            receipt: paused.receipt,
            case: queriesDomain.internal.getCaseImpl(caseRow.id),
            controlPost: paused.controlPost,
            replayed: false,
          };
        }

        if (normalized.action === 'close') {
          const closed = settlementDomain.internal.closeCaseInTx({
            caseRow,
            acceptVersion: normalized.acceptVersion,
            reviewId: normalized.reviewId,
            summary: normalized.summary,
            actorSubject: actor?.subject ?? null,
            requestId: normalized.requestId,
            intent,
            canonicalIntent: canonical,
            ts,
          });
          return {
            receipt: closed.receipt,
            case: queriesDomain.internal.getCaseImpl(caseRow.id),
            controlPost: closed.controlPost,
            replayed: false,
          };
        }

        let nextState = caseRow.state;
        let nextReason = caseRow.reason;
        let nextSegment = caseRow.segment;
        const nextRevision = caseRow.revision + 1;
        let nextRemaining = caseRow.remaining_runs;
        let extraReceipt = {};
        let resumePlan = null;

        if (normalized.action === 'resume') {
          if (caseRow.state !== 'waiting') {
            throw new ContractError(ERROR_CODES.STALE_CONTROL, `仅 waiting 状态委托可恢复（当前 state=${caseRow.state}）。`);
          }
          const vis = loadCaseVisibilityContext(db, caseRow.id);
          if (Array.isArray(vis.unresolvedRunIds) && vis.unresolvedRunIds.length > 0) {
            throw new ContractError(
              ERROR_CODES.STALE_CONTROL,
              '存在未释放的 unknown 运行占位，请先执行 release。',
              { reason: 'unresolved_runs', unresolvedRunIds: [...vis.unresolvedRunIds] },
            );
          }
          const summary = hydrateCaseSummary(caseRow, { viewer: 'internal_gather' });
          const exitControlRow = queriesDomain.internal.getLatestExitControlRow(caseRow.id, caseRow.segment);
          const exitControlMap = exitControlRow ? new Map([[caseRow.id, exitControlRow]]) : new Map();
          const broadcastReplies =
            queriesDomain.internal.loadLegacyBroadcastRepliesByCase([caseRow], exitControlMap).get(caseRow.id) ?? null;
          const exitEnvelope = queriesDomain.internal.buildCaseExitEnvelope({
            summary,
            exitControlRow,
            activeRunCount: vis.activeRunCount,
            unresolvedRunIds: vis.unresolvedRunIds,
            blindCtx: vis.blindCtx,
            blockingBlind: vis.blockingBlind,
            broadcastReplies,
          });
          const plan = compileCasePlan(summary, { strict: false });
          const anchorSourceRunId = typeof exitEnvelope?.anchor?.sourceRunId === 'string'
            ? exitEnvelope.anchor.sourceRunId
            : null;
          const anchorSourceRun = anchorSourceRunId ? stmtRunById.get(anchorSourceRunId) ?? null : null;
          const currentSolicit = resolveCurrentSolicitContextInTx(caseRow, exitEnvelope);
          const {
            sourceRunMeta,
            salonLastTurn,
            maxSalonTurnRound,
            hasPendingReturnHold,
            pendingBlindBroadcastPostId,
          } = collectSalonResumeContextInTx(caseRow, summary, anchorSourceRun);
          const {
            sourceRunAccess: effectiveSourceRunAccess,
            sourceMemberId: effectiveSourceMemberId,
            sourceIsAskReply,
          } = resolveResumeSourceContextInTx(caseRow, anchorSourceRun);
          const resolvedPlan = resolveResumePlan({
            plan,
            caseState: caseRow.state,
            exitEnvelope,
            next: normalized.next,
            message: normalized.message,
            extraRuns: normalized.extraRuns,
            targetMembers: normalized.targetMembers,
            blockingBlind: vis.blockingBlind,
            ...(currentSolicit.isBlind !== undefined ? { currentSolicitBlind: currentSolicit.isBlind } : {}),
            ...(currentSolicit.published !== undefined ? { currentSolicitPublished: currentSolicit.published } : {}),
            ...(effectiveSourceRunAccess !== undefined ? { sourceRunAccess: effectiveSourceRunAccess } : {}),
            ...(effectiveSourceMemberId !== undefined ? { sourceMemberId: effectiveSourceMemberId } : {}),
            ...(sourceIsAskReply ? { sourceIsAskReply: true } : {}),
            ...(sourceRunMeta ? { sourceRunMeta } : {}),
            ...(salonLastTurn ? { salonLastTurn } : {}),
            ...(maxSalonTurnRound !== null ? { maxSalonTurnRound } : {}),
            ...(hasPendingReturnHold ? { hasPendingReturnHold: true } : {}),
            ...(pendingBlindBroadcastPostId !== null ? { pendingBlindBroadcastPostId } : {}),
          });
          if (caseRow.template === 'review_loop' && resolvedPlan.kind === 'review') {
            const targetDelivId = Number.isSafeInteger(resolvedPlan.deliveryPostId) && resolvedPlan.deliveryPostId >= 1
              ? resolvedPlan.deliveryPostId
              : (Number.isSafeInteger(caseRow.current_v) && caseRow.current_v >= 1 ? caseRow.current_v : null);
            const targetDelivPost = targetDelivId !== null ? postsDomain.internal.getPostRawById(targetDelivId) : null;
            if (!targetDelivPost || targetDelivPost.caseId !== caseRow.id || targetDelivPost.kind !== 'delivery' || targetDelivPost.payload?.isValidDelivery === false) {
              throw new ContractError(ERROR_CODES.STALE_CONTROL, '尚未产出有效交付版本，禁止启动盲审。', { reason: 'delivery_missing' });
            }
          }
          if (
            caseRow.template === 'review_loop' &&
            (resolvedPlan.kind === 'rework' || (resolvedPlan.writesWorkspace === true && resolvedPlan.stage === 'rework'))
          ) {
            const anchorBcId = Number.isSafeInteger(resolvedPlan.broadcastPostId) ? resolvedPlan.broadcastPostId : null;
            const gatherPost =
              (anchorBcId !== null ? postsDomain.internal.getPostRawById(anchorBcId) : null) ??
              (caseRow.current_q ? postsDomain.methods.getGatherBroadcastForSolicit(caseRow.current_q) : null) ??
              null;
            if (!isValidGatherBroadcastForDelivery(gatherPost, caseRow.id, {
              currentV: caseRow.current_v ?? null,
              planDeliveryPostId: resolvedPlan.deliveryPostId ?? null,
              getPostById: (id) => postsDomain.internal.getPostRawById(id),
            })) {
              throw new ContractError(
                ERROR_CODES.STALE_CONTROL,
                '评审尚未齐卷并写入匹配当前有效交付的广播，禁止跳过盲审或复用旧版广播发起返工。',
                { reason: 'no_gather_broadcast' },
              );
            }
          }
          resumePlan = {
            kind: resolvedPlan.kind,
            next: resolvedPlan.next,
            stage: resolvedPlan.stage,
            writesWorkspace: resolvedPlan.writesWorkspace,
            autoDerived: resolvedPlan.autoDerived,
            ...(resolvedPlan.cycle !== undefined ? { cycle: resolvedPlan.cycle } : {}),
            ...(resolvedPlan.round !== undefined ? { round: resolvedPlan.round } : {}),
            ...(resolvedPlan.seatIndex !== undefined ? { seatIndex: resolvedPlan.seatIndex } : {}),
            ...(resolvedPlan.sourceRunId !== undefined ? { sourceRunId: resolvedPlan.sourceRunId } : {}),
            ...(resolvedPlan.deliveryPostId !== undefined ? { deliveryPostId: resolvedPlan.deliveryPostId } : {}),
            ...(resolvedPlan.broadcastPostId !== undefined ? { broadcastPostId: resolvedPlan.broadcastPostId } : {}),
            ...(resolvedPlan.solicitPostId !== undefined ? { solicitPostId: resolvedPlan.solicitPostId } : {}),
            ...(resolvedPlan.targetMembers !== undefined ? { targetMembers: [...resolvedPlan.targetMembers] } : {}),
          };
          nextState = 'running';
          nextReason = resolvedPlan.next;
          nextSegment = caseRow.segment + 1;
          nextRemaining += normalized.extraRuns || 0;
          extraReceipt = {
            previousSegment: caseRow.segment,
            extraRuns: normalized.extraRuns || 0,
            next: resolvedPlan.next,
          };
        } else if (normalized.action === 'release') {
          const runRow = stmtRunById.get(normalized.runId);
          if (!runRow || runRow.case_id !== caseRow.id) {
            throw new ContractError(ERROR_CODES.NOT_FOUND, `未在委托 ${caseRow.id} 中找到 Run：${normalized.runId}`);
          }
          if (isActiveRunStatus(runRow.status)) {
            throw new ContractError(ERROR_CODES.STALE_CONTROL, `Run ${runRow.id} 仍处于在途状态（${runRow.status}），禁止显式释放占位。`);
          }
          if (normalized.confirmedStopped === false) {
            throw new ContractError(ERROR_CODES.INVALID_INPUT, 'confirmedStopped=false，尚未确认原进程停稳，拒绝释放占位。');
          }
          let releasedWsCount = 0;
          if (normalized.workspaceId) {
            const wsRow = workspacesDomain.internal.getWorkspaceRowById(normalized.workspaceId);
            if (!wsRow) throw new ContractError(ERROR_CODES.NOT_FOUND, `工作树不存在：${normalized.workspaceId}`);
            if (runRow.workspace_id !== normalized.workspaceId) {
              throw new ContractError(
                ERROR_CODES.STALE_CONTROL,
                `Run ${runRow.id} 绑定的工作树（${runRow.workspace_id ?? 'none'}）与请求释放的 workspaceId（${normalized.workspaceId}）不一致，拒绝错解。`,
              );
            }
            if (wsRow.writer_run_id !== null && wsRow.writer_run_id !== runRow.id) {
              throw new ContractError(
                ERROR_CODES.STALE_CONTROL,
                `工作树 ${wsRow.id} 当前写占位属于其他 Run（${wsRow.writer_run_id}），拒绝错解。`,
              );
            }
            releasedWsCount = workspacesDomain.internal.releaseWorkspaceWriteByRunAndWsInTx(runRow.id, normalized.workspaceId, ts);
          } else {
            releasedWsCount = workspacesDomain.internal.releaseWorkspaceWriteByRunInTx(runRow.id, ts);
          }
          if (caseRow.state === 'closed') {
            workspacesDomain.internal.releaseWorkspaceOwnerIfIdleInTx(caseRow.id, ts);
          }
          const binding = parseStoredJson(runRow.binding_json, 'runs.binding_json');
          binding.explicitRelease = {
            requestId: normalized.requestId,
            releasedAt: ts,
            actorSubject: actor?.subject ?? null,
            ...(normalized.note !== undefined ? { note: normalized.note } : {}),
            ...(normalized.confirmedStopped !== undefined ? { confirmedStopped: normalized.confirmedStopped } : {}),
          };
          stmtReleaseRun.run(ts, JSON.stringify(binding), ts, runRow.id);
          extraReceipt = { releasedRunId: runRow.id, releasedWorkspaceWrite: releasedWsCount > 0 };
        }

        stmtUpdateCaseControl.run(
          nextState,
          nextReason,
          nextRevision,
          nextSegment,
          nextRemaining,
          caseRow.current_v,
          ts,
          caseRow.closed_at,
          caseRow.id,
        );

        const receipt = {
          accepted: true,
          action: normalized.action,
          requestId: normalized.requestId,
          caseId: caseRow.id,
          state: nextState,
          segment: nextSegment,
          revision: nextRevision,
          waitId: `${caseRow.id}.s${nextSegment}`,
          ...extraReceipt,
        };

        const controlPost = postsDomain.internal.appendControlPostInTx({
          caseId: caseRow.id,
          segment: nextSegment,
          requestId: normalized.requestId,
          payload: {
            action: normalized.action,
            intent,
            canonicalIntent: canonical,
            ...(resumePlan ? { resumePlan } : {}),
            ...(actor?.subject ? { actorSubject: actor.subject } : {}),
          },
          receipt,
          createdAt: ts,
        });

        return {
          receipt,
          case: queriesDomain.internal.getCaseImpl(caseRow.id),
          controlPost,
          ...(resumePlan ? { resumePlan } : {}),
          replayed: false,
        };
      });
    },

    ...runsDomain.methods,
    ...workspacesDomain.methods,
    ...recoveryDomain.methods,
    ...settlementDomain.methods,
    ...queriesDomain.methods,
  };
}
