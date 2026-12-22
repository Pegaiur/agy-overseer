// v4 Cases 恢复与退出锚点子域：启动 recover、失联 Run/挂起 stop 恢复、退出阶段推导与唤醒清理（零静态 node:sqlite）。
import {
  buildCanonicalIntentForIdempotency,
} from '../shared/case.mjs';
import { ContractError, ERROR_CODES, canonicalJson } from '../shared/contract.mjs';
import { isPlainObject, isProtocolStage } from '../shared/primitives.mjs';
import { createExitFact, inferExitClass, inferStageForExit } from '../shared/protocol.mjs';
import { sanitizeReasonToken } from '../shared/validation.mjs';
import { parseStoredJson } from './common.mjs';
import { normalizePendingWakesArray } from './cases-queries.mjs';
import { normalizeLexicalCheckout } from './cases-workspaces.mjs';
import { hydratePost, verifyControlReplay } from './posts.mjs';

function buildStopCanonicalIntent(input) {
  if (!isPlainObject(input)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'stop 入参必须是对象。');
  }
  if (typeof input.caseId === 'string' && input.caseId.trim()) {
    const rev = Number.isSafeInteger(input.expectedRevision) && input.expectedRevision >= 1
      ? input.expectedRevision
      : null;
    const intent = {
      action: 'stop',
      target: 'case',
      caseId: input.caseId.trim(),
      ...(rev !== null ? { expectedRevision: rev } : {}),
    };
    return { intent, canonical: canonicalJson(intent) };
  }
  if (typeof input.runId === 'string' && input.runId.trim()) {
    const intent = {
      action: 'stop',
      target: 'run',
      runId: input.runId.trim(),
    };
    return { intent, canonical: canonicalJson(intent) };
  }
  throw new ContractError(ERROR_CODES.INVALID_INPUT, 'stop 必须指定 runId 或 caseId。');
}

function upsertPendingWakeInConfig(configObj, wake) {
  const base = isPlainObject(configObj) ? { ...configObj } : {};
  const list = normalizePendingWakesArray(base.pendingWakes);
  const idx = list.findIndex((item) => item.waitId === wake.waitId);
  const entry = {
    waitId: wake.waitId,
    runId: wake.runId || wake.waitId,
    status: wake.status,
    endedAt: Number.isSafeInteger(wake.endedAt) ? wake.endedAt : null,
  };
  if (idx >= 0) list[idx] = entry;
  else list.push(entry);
  base.pendingWakes = list;
  return base;
}

function parseCaseRowConfigSafe(caseRow) {
  return typeof caseRow?.config_json === 'string'
    ? parseStoredJson(caseRow.config_json, 'cases.config_json')
    : null;
}

function pickProtocolStageToken(candidates) {
  for (const cand of candidates) {
    if (isProtocolStage(cand)) return cand;
  }
  return null;
}

/**
 * 推导控制帖/恢复落账的最小 ExitFact（已传入合法 exitFact 时经 createExitFact 严格校验）。
 */
export function deriveControlExitFact({
  caseRow,
  action,
  reason,
  stageOverride = null,
  currentV = null,
  currentQ = null,
  sourceRunId = null,
  broadcastPostId = null,
  exitFact = null,
}) {
  if (exitFact !== undefined && exitFact !== null) {
    return createExitFact(exitFact);
  }
  const safeReason = sanitizeReasonToken(reason, action === 'close' ? 'closed' : 'paused');
  const stage = stageOverride ?? inferStageForExit(caseRow.template, safeReason, {
    config: parseCaseRowConfigSafe(caseRow),
  });
  const anchor = { stage };
  if (typeof sourceRunId === 'string' && sourceRunId.trim()) {
    anchor.sourceRunId = sourceRunId.trim();
  }
  if (Number.isSafeInteger(currentV) && currentV >= 1) {
    anchor.deliveryPostId = currentV;
  }
  if (Number.isSafeInteger(currentQ) && currentQ >= 1) {
    anchor.solicitPostId = currentQ;
  }
  if (Number.isSafeInteger(broadcastPostId) && broadcastPostId >= 1) {
    anchor.broadcastPostId = broadcastPostId;
  }
  return createExitFact({
    class: inferExitClass(safeReason, { action }),
    reason: safeReason,
    anchor,
  });
}

/**
 * 装配 Cases 恢复与等待转换子域（全部静态 SQL 在初始化期预编译）。
 */
export function createCasesRecoveryDomain(ctx, postsDomain) {
  const { db } = ctx;

  const stmtCaseById = db.prepare('SELECT * FROM cases WHERE id = ?');
  const stmtRunById = db.prepare('SELECT * FROM runs WHERE id = ?');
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
  const stmtUpdateCaseConfig = db.prepare(
    'UPDATE cases SET config_json = ?, updated_at = ? WHERE id = ?',
  );
  const stmtUpdatePostReceipt = db.prepare('UPDATE posts SET receipt_json = ? WHERE id = ?');
  const stmtOrphanedRuns = db.prepare(
    `SELECT id, case_id, segment, trigger_post_id, purpose, input_json FROM runs
     WHERE instance_id <> ?
       AND status IN ('starting','running','stopping')`,
  );
  const stmtLatestRunByCase = db.prepare(
    `SELECT id, case_id, segment, trigger_post_id, purpose, input_json
     FROM runs
     WHERE case_id = ?
     ORDER BY created_at DESC, rowid DESC
     LIMIT 1`,
  );
  const stmtLatestSolicitByCase = db.prepare(
    `SELECT id, case_id, segment, kind, payload_json
     FROM posts
     WHERE case_id = ? AND kind = 'solicit'
     ORDER BY id DESC
     LIMIT 1`,
  );
  const stmtRunningCases = db.prepare("SELECT * FROM cases WHERE state = 'running'");
  const stmtMarkRunLost = db.prepare(
    `UPDATE runs
     SET status = 'unknown',
         reason = 'handle_lost',
         activity_text = 'Sidecar 重启导致原句柄丢失，请核查现场',
         updated_at = ?,
         ended_at = COALESCE(ended_at, ?)
     WHERE id = ?`,
  );
  const stmtPendingStopControls = db.prepare(
    `SELECT id, case_id, segment, request_id, payload_json, receipt_json
     FROM posts
     WHERE kind = 'control'
       AND receipt_json IS NOT NULL
       AND json_extract(receipt_json, '$.pending') = 1`,
  );

  function inferStageFromPost(template, post) {
    if (!post) return null;
    const payload = isPlainObject(post.payload)
      ? post.payload
      : (post.payload_json ? parseStoredJson(post.payload_json, 'posts.payload_json') : null);
    if (!isPlainObject(payload)) return null;
    const hit = pickProtocolStageToken([
      payload.turnContext?.stage,
      payload.stage,
      payload.phase,
      payload.origPhase,
      payload.returnPhase,
    ]);
    if (hit) return hit;
    if (template === 'salon' && post.kind === 'solicit' && typeof payload.independentReview === 'boolean') {
      return payload.independentReview ? 'salon_blind' : 'salon_turn';
    }
    return null;
  }

  function inferStageFromRunRow(template, runRow) {
    if (!runRow) return null;
    const input = runRow.input_json ? parseStoredJson(runRow.input_json, 'runs.input_json') : {};
    const hit = pickProtocolStageToken([
      input?.turnContext?.stage,
      input?.stage,
      input?.phase,
      input?.origPhase,
      input?.returnPhase,
    ]);
    if (hit) return hit;
    if (runRow.trigger_post_id) {
      const trig = postsDomain.internal.getPostRawById(runRow.trigger_post_id);
      const fromTrig = inferStageFromPost(template, trig);
      if (fromTrig) return fromTrig;
    }
    if (template === 'review_loop') {
      if (runRow.purpose === 'implement') return 'implement';
      if (runRow.purpose === 'review') return 'review';
    }
    return null;
  }

  function resolveControlExitStage(caseRow, reason, { sourceRunId = null, candidateRuns = null } = {}) {
    const template = caseRow.template;
    if (template === 'single') return 'single';

    const runsToCheck = [];
    if (Array.isArray(candidateRuns) && candidateRuns.length > 0) {
      const sameSeg = candidateRuns.filter((r) => r.segment === caseRow.segment);
      const otherSeg = candidateRuns.filter((r) => r.segment !== caseRow.segment);
      runsToCheck.push(...sameSeg, ...otherSeg);
    } else if (typeof sourceRunId === 'string' && sourceRunId.trim()) {
      const runRow = stmtRunById.get(sourceRunId.trim());
      if (runRow && runRow.case_id === caseRow.id) runsToCheck.push(runRow);
    }
    for (const runRow of runsToCheck) {
      const stage = inferStageFromRunRow(template, runRow);
      if (stage) return stage;
    }

    const safeReason = typeof reason === 'string' ? reason : '';
    if (safeReason.startsWith('rework_') || safeReason.startsWith('implement_')) {
      return inferStageForExit(caseRow.template, safeReason, { config: parseCaseRowConfigSafe(caseRow) });
    }

    const latestRun = stmtLatestRunByCase.get(caseRow.id) ?? null;
    const currentQPost = Number.isSafeInteger(caseRow.current_q) && caseRow.current_q >= 1
      ? postsDomain.internal.getPostRawById(caseRow.current_q)
      : null;
    if (currentQPost && (!latestRun || currentQPost.id > (latestRun.trigger_post_id ?? 0))) {
      const fromQ = inferStageFromPost(template, currentQPost);
      if (fromQ) return fromQ;
      const fromLatest = inferStageFromRunRow(template, latestRun);
      if (fromLatest) return fromLatest;
    } else {
      const fromLatest = inferStageFromRunRow(template, latestRun);
      if (fromLatest) return fromLatest;
      const fromQ = inferStageFromPost(template, currentQPost);
      if (fromQ) return fromQ;
    }

    const latestSolicit = stmtLatestSolicitByCase.get(caseRow.id) ?? null;
    const fromSolicit = inferStageFromPost(template, latestSolicit);
    if (fromSolicit) return fromSolicit;

    return inferStageForExit(caseRow.template, safeReason, { config: parseCaseRowConfigSafe(caseRow) });
  }

  function transitionCaseWaitingInTx({
    caseRow,
    reason = 'paused',
    exitFact = null,
    sourceRunId = null,
    broadcastPostId = null,
    actorSubject = 'system',
    requestId = null,
    intent = null,
    canonicalIntent = null,
    payloadExtra = {},
    ts,
  }) {
    const nextReason = reason || 'paused';
    const nextRevision = caseRow.revision + 1;
    const effectiveReqId = requestId || `auto.wait.${caseRow.id}.s${caseRow.segment}.r${nextRevision}.${ctx.idGenerator()}`;
    const stageOverride = exitFact !== undefined && exitFact !== null
      ? null
      : resolveControlExitStage(caseRow, nextReason, { sourceRunId });
    const validatedExit = deriveControlExitFact({
      caseRow,
      action: 'pause',
      reason: nextReason,
      stageOverride,
      currentV: caseRow.current_v,
      currentQ: caseRow.current_q,
      sourceRunId,
      broadcastPostId,
      exitFact,
    });
    const persistedReason = validatedExit.reason;
    stmtUpdateCaseControl.run(
      'waiting',
      persistedReason,
      nextRevision,
      caseRow.segment,
      caseRow.remaining_runs,
      caseRow.current_v,
      ts,
      caseRow.closed_at,
      caseRow.id,
    );
    const receipt = {
      accepted: true,
      action: 'pause',
      requestId: effectiveReqId,
      caseId: caseRow.id,
      state: 'waiting',
      segment: caseRow.segment,
      revision: nextRevision,
      waitId: `${caseRow.id}.s${caseRow.segment}`,
      ...(payloadExtra.recovered === true ? { recovered: true, reason: persistedReason } : {}),
    };
    const controlPost = postsDomain.internal.appendControlPostInTx({
      caseId: caseRow.id,
      segment: caseRow.segment,
      requestId: effectiveReqId,
      payload: {
        action: 'pause',
        ...(intent ? { intent } : {}),
        ...(canonicalIntent ? { canonicalIntent } : {}),
        ...(actorSubject ? { actorSubject } : {}),
        ...payloadExtra,
        exit: validatedExit,
      },
      receipt,
      createdAt: ts,
    });
    return { receipt, controlPost, exitFact: validatedExit };
  }

  return {
    internal: {
      resolveControlExitStage,
      transitionCaseWaitingInTx,
      getLatestRunByCase: (caseId) => stmtLatestRunByCase.get(caseId) ?? null,
    },

    methods: {
      recover({ instanceId } = {}) {
        ctx.assertOpen();
        if (typeof instanceId !== 'string' || instanceId.trim().length === 0) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, 'recover 需要有效的 instanceId。');
        }
        const nextInstanceId = instanceId.trim();
        const ts = ctx.clock();

        const result = ctx.withTx(() => {
          // 1) 旧实例在途 Run 置 unknown/handle_lost 并登记 Run 级唤醒；严禁释放 writer_run_id / session_key / memory_key / released_at
          const orphaned = stmtOrphanedRuns.all(nextInstanceId);
          const wakesByCase = new Map();
          const orphanedIdsByCase = new Map();
          const orphanedRowsByCase = new Map();
          const pendingWakes = [];
          for (const r of orphaned) {
            stmtMarkRunLost.run(ts, ts, r.id);
            if (!wakesByCase.has(r.case_id)) wakesByCase.set(r.case_id, []);
            const runWake = { waitId: r.id, runId: r.id, status: 'unknown', endedAt: ts };
            wakesByCase.get(r.case_id).push(runWake);
            pendingWakes.push({ caseId: r.case_id, ...runWake });
            if (!orphanedIdsByCase.has(r.case_id)) orphanedIdsByCase.set(r.case_id, []);
            orphanedIdsByCase.get(r.case_id).push(r.id);
            if (!orphanedRowsByCase.has(r.case_id)) orphanedRowsByCase.set(r.case_id, []);
            orphanedRowsByCase.get(r.case_id).push(r);
          }

          // 2) 全部仍处于 running 的 Case（含 0 孤儿 Run 空悬微窗口）转 waiting 并落账 control(pause) + ExitFact
          const runningCases = stmtRunningCases.all();
          const recoveredCaseIds = [];
          const recoveredWaitIds = [];
          for (const caseRow of runningCases) {
            const orphanIds = orphanedIdsByCase.get(caseRow.id) ?? [];
            const exitReason = orphanIds.length > 0 ? 'handle_lost' : 'sidecar_crashed_mid_transition';
            const anchor = {
              stage: resolveControlExitStage(caseRow, exitReason, {
                candidateRuns: orphanedRowsByCase.get(caseRow.id) ?? [],
              }),
            };
            if (orphanIds.length === 1) anchor.sourceRunId = orphanIds[0];
            if (Number.isSafeInteger(caseRow.current_v) && caseRow.current_v >= 1) {
              anchor.deliveryPostId = caseRow.current_v;
            }
            if (Number.isSafeInteger(caseRow.current_q) && caseRow.current_q >= 1) {
              anchor.solicitPostId = caseRow.current_q;
            }
            const exitFact = createExitFact({ class: 'fault', reason: exitReason, anchor });
            transitionCaseWaitingInTx({
              caseRow,
              reason: exitReason,
              exitFact,
              actorSubject: 'system',
              requestId: `auto.recover.${caseRow.id}.s${caseRow.segment}.r${caseRow.revision + 1}.${ctx.idGenerator()}`,
              payloadExtra: { recovered: true },
              ts,
            });
            recoveredCaseIds.push(caseRow.id);
            const waitId = `${caseRow.id}.s${caseRow.segment}`;
            recoveredWaitIds.push(waitId);
            if (!wakesByCase.has(caseRow.id)) wakesByCase.set(caseRow.id, []);
            const segWake = { waitId, runId: waitId, status: 'awaiting_human', endedAt: ts };
            wakesByCase.get(caseRow.id).push(segWake);
            pendingWakes.push({ caseId: caseRow.id, ...segWake });
          }

          for (const [cid, wakes] of wakesByCase.entries()) {
            const caseRow = stmtCaseById.get(cid);
            if (!caseRow) continue;
            let cfg = parseStoredJson(caseRow.config_json, 'cases.config_json');
            for (const w of wakes) {
              cfg = upsertPendingWakeInConfig(cfg, w);
            }
            stmtUpdateCaseConfig.run(JSON.stringify(cfg), ts, cid);
          }

          // 3) 旧实例遗留的 pending === true 停止预占控制帖收口为诚实终态 unknown 回执
          const pendingStopRows = stmtPendingStopControls.all();
          const recoveredStopRequestIds = [];
          for (const row of pendingStopRows) {
            const curReceipt = parseStoredJson(row.receipt_json, 'posts.receipt_json');
            if (!isPlainObject(curReceipt) || curReceipt.pending !== true) continue;
            const payloadObj = parseStoredJson(row.payload_json, 'posts.payload_json');
            if ((payloadObj.action ?? curReceipt.action ?? null) !== 'stop') continue;
            const target = payloadObj.target === 'run' || (!payloadObj.target && curReceipt.runId)
              ? 'run'
              : (payloadObj.target === 'case' ? 'case' : null);
            const nextReceipt = {
              ...curReceipt,
              ok: true,
              pending: false,
              recovered: true,
              status: 'unknown',
              reason: 'sidecar_restarted_during_stop',
              unresolved: true,
              requestId: row.request_id ?? curReceipt.requestId ?? null,
              caseId: curReceipt.caseId ?? row.case_id,
              segment: curReceipt.segment ?? row.segment,
              ...(target ? { target } : {}),
              ...(payloadObj.runId ? { runId: payloadObj.runId } : (curReceipt.runId ? { runId: curReceipt.runId } : {})),
            };
            stmtUpdatePostReceipt.run(JSON.stringify(nextReceipt), row.id);
            if (nextReceipt.requestId) recoveredStopRequestIds.push(nextReceipt.requestId);
          }
          return {
            instanceId: nextInstanceId,
            recoveredRunCount: orphaned.length,
            recoveredRunIds: orphaned.map((r) => r.id),
            recoveredCaseCount: recoveredCaseIds.length,
            recoveredCaseIds,
            recoveredWaitIds,
            pendingWakes,
            recoveredStopCount: recoveredStopRequestIds.length,
            recoveredStopRequestIds,
          };
        });
        ctx.setActiveInstanceId(nextInstanceId);
        return result;
      },

      clearPendingWake({ caseId, waitId } = {}) {
        ctx.assertOpen();
        if (typeof caseId !== 'string' || !caseId.trim() || typeof waitId !== 'string' || !waitId.trim()) {
          return false;
        }
        const ts = ctx.clock();
        return ctx.withTx(() => {
          const row = stmtCaseById.get(caseId.trim());
          if (!row) return false;
          const cfg = parseStoredJson(row.config_json, 'cases.config_json');
          const prev = normalizePendingWakesArray(cfg.pendingWakes);
          const next = prev.filter((item) => item.waitId !== waitId.trim());
          if (next.length === prev.length) return false;
          if (next.length === 0) delete cfg.pendingWakes;
          else cfg.pendingWakes = next;
          stmtUpdateCaseConfig.run(JSON.stringify(cfg), ts, row.id);
          return true;
        });
      },

      reserveStopControl({ actor = null, input } = {}) {
        ctx.assertOpen();
        const requestId = typeof input?.requestId === 'string' ? input.requestId.trim() : '';
        if (!requestId) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, 'reserveStopControl 缺少有效 requestId。');
        }
        const { intent, canonical } = buildStopCanonicalIntent(input);
        const ts = ctx.clock();
        return ctx.withTx(() => {
          const existingCtrl = postsDomain.internal.lookupControlRowByRequestId(requestId);
          if (existingCtrl) {
            const replay = verifyControlReplay({
              existingPost: hydratePost(existingCtrl),
              canonicalIntent: canonical,
              hasExplicitTarget: false,
            });
            return {
              replayed: true,
              pending: replay.receipt?.pending === true,
              receipt: replay.receipt,
              post: replay.post,
              caseId: replay.post.caseId,
              segment: replay.post.segment,
            };
          }

          let targetCaseId;
          let targetSegment;
          if (intent.target === 'case') {
            const caseRow = stmtCaseById.get(intent.caseId);
            if (!caseRow) {
              throw new ContractError(ERROR_CODES.NOT_FOUND, `委托不存在：${intent.caseId}`);
            }
            if (intent.expectedRevision !== undefined && caseRow.revision !== intent.expectedRevision) {
              throw new ContractError(
                ERROR_CODES.STALE_CONTROL,
                `委托版本不匹配（期望 revision=${intent.expectedRevision}，当前 revision=${caseRow.revision}）。`,
              );
            }
            targetCaseId = caseRow.id;
            targetSegment = caseRow.segment;
          } else {
            const runRow = stmtRunById.get(intent.runId);
            if (!runRow) {
              throw new ContractError(ERROR_CODES.NOT_FOUND, `运行不存在：${intent.runId}`);
            }
            targetCaseId = runRow.case_id;
            targetSegment = runRow.segment;
          }

          const pendingReceipt = {
            accepted: true,
            pending: true,
            action: 'stop',
            requestId,
            caseId: targetCaseId,
            segment: targetSegment,
            ...(intent.target === 'run' ? { runId: intent.runId } : {}),
          };
          const post = postsDomain.internal.appendControlPostInTx({
            caseId: targetCaseId,
            segment: targetSegment,
            sourceRunId: null,
            requestId,
            payload: {
              ...intent,
              canonicalIntent: canonical,
              ...(actor?.subject ? { actorSubject: actor.subject } : {}),
            },
            receipt: pendingReceipt,
            createdAt: ts,
          });
          return {
            replayed: false,
            pending: true,
            receipt: pendingReceipt,
            post,
            caseId: targetCaseId,
            segment: targetSegment,
          };
        });
      },

      finalizeStopControl({ requestId, receipt } = {}) {
        ctx.assertOpen();
        const safeReqId = typeof requestId === 'string' ? requestId.trim() : '';
        if (!safeReqId) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, 'finalizeStopControl 缺少有效 requestId。');
        }
        return ctx.withTx(() => {
          const existingCtrl = postsDomain.internal.lookupControlRowByRequestId(safeReqId);
          if (!existingCtrl) {
            throw new ContractError(ERROR_CODES.NOT_FOUND, `未找到待定稿的停止控制帖：${safeReqId}`);
          }
          const currentReceipt = existingCtrl.receipt_json
            ? parseStoredJson(existingCtrl.receipt_json, 'posts.receipt_json')
            : null;
          if (currentReceipt?.pending !== true) {
            return { receipt: currentReceipt, post: hydratePost(existingCtrl), alreadyFinalized: true };
          }
          const finalReceipt = {
            requestId: safeReqId,
            ...(isPlainObject(receipt) ? receipt : {}),
          };
          delete finalReceipt.pending;
          stmtUpdatePostReceipt.run(JSON.stringify(finalReceipt), existingCtrl.id);
          return {
            receipt: finalReceipt,
            post: postsDomain.internal.getPostRawById(existingCtrl.id),
            alreadyFinalized: false,
          };
        });
      },

      verifyControlReplayRequest({
        input,
        kind = null,
        workspace = null,
        hasExplicitTarget = false,
        precomputedIntent = null,
      } = {}) {
        ctx.assertOpen();
        const rawInput = isPlainObject(input) ? input : {};
        const { normalized, canonical } =
          precomputedIntent ?? buildCanonicalIntentForIdempotency(rawInput, { kind });
        const existingCtrl = postsDomain.internal.lookupControlRowByRequestId(normalized.requestId);
        if (!existingCtrl) return null;
        const rawRoot = workspace?.cwd ?? normalized.projectPath ?? workspace?.checkoutRoot ?? null;
        const lexTarget = rawRoot !== null ? normalizeLexicalCheckout(rawRoot) : null;
        const replay = verifyControlReplay({
          existingPost: hydratePost(existingCtrl),
          canonicalIntent: canonical,
          frozenCwd: lexTarget ? lexTarget.checkoutRoot : null,
          hasExplicitTarget: Boolean(hasExplicitTarget),
        });
        return replay.receipt;
      },
    },
  };
}
