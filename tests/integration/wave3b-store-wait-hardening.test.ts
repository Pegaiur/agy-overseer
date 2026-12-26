// tests/integration/wave3b-store-wait-hardening.test.ts — Wave 3B 集成测试：session/memory 占位分类、原始诊断补录与盲审剥离、wait/submit_wait 精简原因码链

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  canonicalIntent,
  type StopEvidence,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import { checkSessionAndMemoryConflicts, openStore } from '@ovsr/store';
import {
  runSubmitWaitOrchestrator,
  runWaitOrchestrator,
  wrapBusinessError,
  type SubmitWaitBackend,
  type WaitQueryBackend,
} from '@ovsr/mcp';

const NOW = '2026-04-01T00:00:00.000Z';
const UNSETTLED_EVIDENCE: StopEvidence = {
  protocolStop: false,
  forced: true,
  killExit: 0,
  exitSeen: true,
  closeSeen: true,
  residualRisk: 'descendants_unverified',
};

const CLOSED_14_ERROR_KEYS = new Set([
  'code',
  'message',
  'next',
  'requestId',
  'reason',
  'projectId',
  'checkoutRoot',
  'accepted',
  'candidates',
  'conflictingRunIds',
  'conflictingCaseIds',
  'alternatives',
  'suggestedActions',
  'unresolvedRunIds',
]);

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeWs(root: string): WorkspaceProbeResult {
  const norm = root.replaceAll('\\', '/');
  return {
    cwd: norm,
    checkoutRoot: norm,
    checkoutKey: `git:${norm.toLowerCase()}`,
    repoKey: `repo:${norm.toLowerCase()}`,
    cwdRel: '.',
    gitState: 'git',
  };
}

async function openTestDbPair(dir: string) {
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const store = await openStore(dbPath);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  return { store, db };
}

function captureContractError(fn: () => void): ContractError {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof ContractError, `期望抛出 ContractError，实际：${String(err)}`);
    return err;
  }
  assert.fail('期望抛出 ContractError，但未抛出');
}

function assertClosed14Error(branch: Record<string, unknown>): void {
  for (const key of Object.keys(branch)) {
    assert.ok(CLOSED_14_ERROR_KEYS.has(key), `MCP 错误分支越出 14 字段白名单：${key}`);
  }
}

test('Wave 3B.1：session_busy / memory_busy 区分纯未释放 unknown、混合活跃运行与盲审隐藏零泄漏，且 wrapBusinessError 透传 next=release', async () => {
  const dir = makeTempDir('ovsr-w3b-sess-');
  const { store, db } = await openTestDbPair(dir);
  try {
    const ws = makeWs('C:/Repo-W3B-Sess');

    // 1. 纯未释放 unknown：session_key / threadId / memory_key 均应返 next='release' + unresolvedRunIds + 中文 release 引导
    const unkRun = store.startCase({
      requestId: 'req-w3b-unk-1',
      instanceId: 'sc-1',
      projectId: 'proj-1',
      projectRoot: 'C:/Repo-W3B-Sess',
      frozenCwd: 'C:/Repo-W3B-Sess',
      workspace: ws,
      title: 'unk session',
      brief: 'unk session brief',
      adapter: 'codex-gpt',
      purpose: 'consult',
      access: 'read',
      canonicalIntent: canonicalIntent({ action: 'start', brief: 'unk session brief' }),
      sessionKey: 'codex-thread:thr_w3b_unk',
      memoryKey: 'mem:w3b-unk',
    });
    db.prepare(
      `UPDATE runs SET status = 'unknown', reason = 'descendants_unverified', released_at = NULL WHERE id = ?`,
    ).run(unkRun.runId);

    const errSessUnk = captureContractError(() =>
      checkSessionAndMemoryConflicts(
        db,
        [{ adapter: 'codex-gpt', sessionKey: 'codex-thread:thr_w3b_unk' }],
        { currentCaseId: 'case-probe' },
      ),
    );
    assert.equal(errSessUnk.code, ERROR_CODES.BUSY);
    assert.equal(errSessUnk.reason, 'session_busy');
    assert.equal(errSessUnk.details?.['next'], 'release');
    assert.deepEqual(errSessUnk.details?.['conflictingRunIds'], [unkRun.runId]);
    assert.deepEqual(errSessUnk.details?.['conflictingCaseIds'], [unkRun.caseId]);
    assert.deepEqual(errSessUnk.details?.['unresolvedRunIds'], [unkRun.runId]);
    assert.ok(errSessUnk.message.includes('release'), '纯 unknown 提示须引导显式 release');

    // 经 wrapBusinessError 透传至封闭 14 字段 MCP 错误分支，不被默认 wait 覆写
    const wrappedSess = wrapBusinessError(errSessUnk);
    assert.equal(wrappedSess.structuredContent.ok, false);
    const wrappedSessErr = wrappedSess.structuredContent.error as unknown as Record<string, unknown>;
    assertClosed14Error(wrappedSessErr);
    assert.equal(wrappedSessErr['code'], ERROR_CODES.BUSY);
    assert.equal(wrappedSessErr['next'], 'release');
    assert.deepEqual(wrappedSessErr['unresolvedRunIds'], [unkRun.runId]);

    // threadId 路径（pendingThreadId）
    const errTidUnk = captureContractError(() =>
      checkSessionAndMemoryConflicts(
        db,
        [{ adapter: 'codex-gpt', pendingThreadId: 'thr_w3b_unk' }],
        { currentCaseId: 'case-probe' },
      ),
    );
    assert.equal(errTidUnk.details?.['next'], 'release');
    assert.deepEqual(errTidUnk.details?.['unresolvedRunIds'], [unkRun.runId]);
    assert.ok(errTidUnk.message.includes('release'));

    // memory_key 路径
    const errMemUnk = captureContractError(() =>
      checkSessionAndMemoryConflicts(
        db,
        [{ adapter: 'codex-gpt', memoryKey: 'mem:w3b-unk' }],
        { currentCaseId: 'case-probe' },
      ),
    );
    assert.equal(errMemUnk.code, ERROR_CODES.BUSY);
    assert.equal(errMemUnk.reason, 'memory_busy');
    assert.equal(errMemUnk.details?.['next'], 'release');
    assert.deepEqual(errMemUnk.details?.['unresolvedRunIds'], [unkRun.runId]);
    const wrappedMem = wrapBusinessError(errMemUnk);
    assert.equal(wrappedMem.structuredContent.ok, false);
    const wrappedMemErr = wrappedMem.structuredContent.error as unknown as Record<string, unknown>;
    assertClosed14Error(wrappedMemErr);
    assert.equal(wrappedMemErr['next'], 'release');
    assert.deepEqual(wrappedMemErr['unresolvedRunIds'], [unkRun.runId]);

    // 2. 活跃运行：保持 next='wait'，无 unresolvedRunIds
    const actRun = store.startCase({
      requestId: 'req-w3b-act-1',
      instanceId: 'sc-1',
      projectId: 'proj-1',
      projectRoot: 'C:/Repo-W3B-Sess',
      frozenCwd: 'C:/Repo-W3B-Sess',
      workspace: ws,
      title: 'act session',
      brief: 'act session brief',
      adapter: 'codex-gpt',
      purpose: 'consult',
      access: 'read',
      canonicalIntent: canonicalIntent({ action: 'start', brief: 'act session brief' }),
      sessionKey: 'codex-thread:thr_w3b_act',
      memoryKey: 'mem:w3b-act',
    });
    const errAct = captureContractError(() =>
      checkSessionAndMemoryConflicts(
        db,
        [{ adapter: 'codex-gpt', sessionKey: 'codex-thread:thr_w3b_act' }],
        { currentCaseId: 'case-probe' },
      ),
    );
    assert.equal(errAct.details?.['next'], 'wait');
    assert.deepEqual(errAct.details?.['conflictingRunIds'], [actRun.runId]);
    assert.equal('unresolvedRunIds' in (errAct.details ?? {}), false);

    // 3. 混合冲突（同 session_key 含活跃运行 + 未释放 unknown）：保持 next='wait'，仅 unknown 入 unresolvedRunIds
    //    通过模拟直接插入旧行并绕过部分唯一索引限制前，验证 SQL 分类逻辑：用 threadId 绑定方式制造双冲突（合规通过 Schema 索引）
    const mixAct = store.startCase({
      requestId: 'req-w3b-mix-1',
      instanceId: 'sc-1',
      projectId: 'proj-1',
      projectRoot: 'C:/Repo-W3B-Sess',
      frozenCwd: 'C:/Repo-W3B-Sess',
      workspace: ws,
      title: 'mix active',
      brief: 'mix active brief',
      adapter: 'codex-gpt',
      purpose: 'consult',
      access: 'read',
      canonicalIntent: canonicalIntent({ action: 'start', brief: 'mix active brief' }),
      sessionKey: 'codex-thread:thr_w3b_mix_other',
    });
    db.prepare(`UPDATE runs SET binding_json = ? WHERE id = ?`).run(
      JSON.stringify({ pendingThreadId: 'thr_w3b_unk' }),
      mixAct.runId,
    );
    const errMix = captureContractError(() =>
      checkSessionAndMemoryConflicts(
        db,
        [{ adapter: 'codex-gpt', pendingThreadId: 'thr_w3b_unk' }],
        { currentCaseId: 'case-probe' },
      ),
    );
    assert.equal(errMix.details?.['next'], 'wait', '存在活跃运行时混合冲突须保持 next=wait');
    assert.deepEqual(errMix.details?.['conflictingRunIds'], [mixAct.runId, unkRun.runId].sort());
    assert.deepEqual(errMix.details?.['unresolvedRunIds'], [unkRun.runId]);

    // 4. 盲审隐藏未释放 unknown（含混合可见 unknown）：严禁泄漏任何 conflictingRunIds / conflictingCaseIds / unresolvedRunIds / next='release'
    const blindCase = store.startMultiMemberCase({
      requestId: 'req-w3b-blind-unk',
      instanceId: 'sc-1',
      projectId: 'proj-1',
      projectRoot: 'C:/Repo-W3B-Sess',
      frozenCwd: 'C:/Repo-W3B-Sess',
      workspace: ws,
      planInput: {
        template: 'consult',
        brief: 'blind unknown',
        independentReview: true,
        members: [
          {
            id: 'b1',
            role: 'advisor',
            profile: 'codex-gpt',
            adapter: 'codex-gpt',
            sessionKey: 'codex-thread:thr_w3b_secret_unk',
          },
          {
            id: 'b2',
            role: 'advisor',
            profile: 'codex-gpt',
            adapter: 'codex-gpt',
            sessionKey: 'codex-thread:thr_w3b_secret_b2',
          },
        ],
      },
    });
    db.prepare(
      `UPDATE runs SET status = 'unknown', reason = 'descendants_unverified', memory_key = 'mem:w3b-secret', released_at = NULL WHERE id = ?`,
    ).run(blindCase.runIds[0]!);

    for (const probe of [
      { adapter: 'codex-gpt', sessionKey: 'codex-thread:thr_w3b_secret_unk' },
      { adapter: 'codex-gpt', pendingThreadId: 'thr_w3b_secret_unk' },
      { adapter: 'codex-gpt', memoryKey: 'mem:w3b-secret' },
    ]) {
      const blindErr = captureContractError(() =>
        checkSessionAndMemoryConflicts(db, [probe], { currentCaseId: 'case-probe' }),
      );
      assert.equal(blindErr.code, ERROR_CODES.BUSY);
      assert.equal('conflictingRunIds' in (blindErr.details ?? {}), false);
      assert.equal('conflictingCaseIds' in (blindErr.details ?? {}), false);
      assert.equal('unresolvedRunIds' in (blindErr.details ?? {}), false);
      assert.notEqual(blindErr.details?.['next'], 'release');
      assert.equal(blindErr.message.includes('thr_w3b_secret_unk'), false);
      assert.equal(blindErr.message.includes('mem:w3b-secret'), false);
    }

    // 5. 历史持久非 unknown 冲突（Step 3b）：completedRun 在未闭案中 -> next='query_status'，无 unresolvedRunIds
    const histCase = store.startMultiMemberCase({
      requestId: 'req-w3b-hist',
      instanceId: 'sc-1',
      projectId: 'proj-1',
      projectRoot: 'C:/Repo-W3B-Sess',
      frozenCwd: 'C:/Repo-W3B-Sess',
      workspace: ws,
      planInput: {
        template: 'consult',
        brief: 'hist completed',
        independentReview: false,
        ephemeral: false,
        members: [
          { id: 'h1', role: 'advisor', profile: 'codex-gpt', adapter: 'codex-gpt' },
        ],
      },
    });
    db.prepare(`UPDATE runs SET status = 'completed', released_at = ?, binding_json = ? WHERE id = ?`).run(
      NOW,
      JSON.stringify({ threadId: 'thr_w3b_hist_done' }),
      histCase.runIds[0]!,
    );
    const errHist = captureContractError(() =>
      checkSessionAndMemoryConflicts(
        db,
        [{ adapter: 'codex-gpt', pendingThreadId: 'thr_w3b_hist_done' }],
        { currentCaseId: 'case-probe' },
      ),
    );
    assert.equal(errHist.details?.['next'], 'query_status');
    assert.deepEqual(errHist.details?.['conflictingRunIds'], [histCase.runIds[0]!]);
    assert.equal('unresolvedRunIds' in (errHist.details ?? {}), false);
  } finally {
    db.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 3B.2：Store 独立强降 unknown 与 recoverTx 保留不覆写原始诊断、RunStatusView 不含 diagnosticMessage 与盲审严格剥离', async () => {
  const dir = makeTempDir('ovsr-w3b-diag-');
  const { store, db } = await openTestDbPair(dir);
  try {
    const ws = makeWs('C:/Repo-W3B-Diag');

    // A. single 结算路径独立强降（未停稳证据）：补记 originalStatus/originalReason，保留既有 result_json
    const s1 = store.startCase({
      requestId: 'req-w3b-s1',
      instanceId: 'sc-1',
      projectId: 'proj-1',
      projectRoot: 'C:/Repo-W3B-Diag',
      frozenCwd: 'C:/Repo-W3B-Diag',
      workspace: ws,
      title: 's1',
      brief: 's1 brief',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      canonicalIntent: canonicalIntent({ action: 'start', brief: 's1 brief' }),
    });
    db.prepare(`UPDATE runs SET result_json = ? WHERE id = ?`).run(
      JSON.stringify({ toolEvents: [{ id: 'ev-1', name: 'read_file' }], diagnosticMessage: 'LONG_DIAG_BODY_SHOULD_NOT_ENTER_STATUS' }),
      s1.runId,
    );
    store.commitRunSettlementAndAdvance({
      runId: s1.runId,
      instanceId: 'sc-1',
      status: 'blocked',
      reason: 'interaction_unavailable',
      stopEvidence: UNSETTLED_EVIDENCE,
      deliveryPayload: null,
    });
    const s1Detail = store.queryRunDetail(s1.runId)!;
    assert.equal(s1Detail.status, 'unknown');
    assert.equal(s1Detail.reason, 'descendants_unverified');
    assert.equal(s1Detail.result?.['originalStatus'], 'blocked');
    assert.equal(s1Detail.result?.['originalReason'], 'interaction_unavailable');
    assert.deepEqual(s1Detail.result?.['toolEvents'], [{ id: 'ev-1', name: 'read_file' }]);
    assert.equal(s1Detail.result?.['diagnosticMessage'], 'LONG_DIAG_BODY_SHOULD_NOT_ENTER_STATUS');

    const s1Status = store.queryRunStatus(s1.runId)!;
    assert.equal(s1Status.originalStatus, 'blocked');
    assert.equal(s1Status.originalReason, 'interaction_unavailable');
    assert.equal('diagnosticMessage' in s1Status, false, 'RunStatusView 严禁携带长 diagnosticMessage');

    // B. single 结算路径已存在 originalStatus/originalReason：绝不覆写
    const s2 = store.startCase({
      requestId: 'req-w3b-s2',
      instanceId: 'sc-1',
      projectId: 'proj-1',
      projectRoot: 'C:/Repo-W3B-Diag',
      frozenCwd: 'C:/Repo-W3B-Diag',
      workspace: ws,
      title: 's2',
      brief: 's2 brief',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      canonicalIntent: canonicalIntent({ action: 'start', brief: 's2 brief' }),
    });
    store.commitRunSettlementAndAdvance({
      runId: s2.runId,
      instanceId: 'sc-1',
      status: 'failed',
      reason: 'later_reason',
      stopEvidence: UNSETTLED_EVIDENCE,
      result: { originalStatus: 'blocked', originalReason: 'earliest_reason' },
      deliveryPayload: null,
    });
    const s2Detail = store.queryRunDetail(s2.runId)!;
    assert.equal(s2Detail.result?.['originalStatus'], 'blocked');
    assert.equal(s2Detail.result?.['originalReason'], 'earliest_reason');

    // C. settleRunAndAdvanceWithSavepointTx 独立强降：补记且保留既有 result_json；input.status==='unknown' 不伪造 originalStatus='unknown'
    const m1 = store.startMultiMemberCase({
      requestId: 'req-w3b-m1',
      instanceId: 'sc-1',
      projectId: 'proj-1',
      projectRoot: 'C:/Repo-W3B-Diag',
      frozenCwd: 'C:/Repo-W3B-Diag',
      workspace: ws,
      planInput: {
        template: 'consult',
        brief: 'multi diag',
        independentReview: false,
        members: [
          { id: 'a1', role: 'advisor', profile: 'agy-acp', adapter: 'agy-acp' },
          { id: 'a2', role: 'advisor', profile: 'agy-acp', adapter: 'agy-acp' },
        ],
      },
    });
    db.prepare(`UPDATE runs SET result_json = ? WHERE id = ?`).run(
      JSON.stringify({ toolEvents: [{ id: 'ev-m1' }] }),
      m1.runIds[0]!,
    );
    store.settleRunAndAdvanceWithSavepoint({
      runId: m1.runIds[0]!,
      instanceId: 'sc-1',
      status: 'failed',
      reason: 'prompt_failed',
      stopEvidence: UNSETTLED_EVIDENCE,
    });
    const m1r0 = store.queryRunDetail(m1.runIds[0]!)!;
    assert.equal(m1r0.status, 'unknown');
    assert.equal(m1r0.result?.['originalStatus'], 'failed');
    assert.equal(m1r0.result?.['originalReason'], 'prompt_failed');
    assert.deepEqual(m1r0.result?.['toolEvents'], [{ id: 'ev-m1' }]);

    store.settleRunAndAdvanceWithSavepoint({
      runId: m1.runIds[1]!,
      instanceId: 'sc-1',
      status: 'unknown',
      reason: 'missing_terminal_frame',
      stopEvidence: UNSETTLED_EVIDENCE,
    });
    const m1r1 = store.queryRunDetail(m1.runIds[1]!)!;
    assert.equal(m1r1.result?.['originalStatus'], undefined, 'input.status 本身即为 unknown 时不得伪造 originalStatus=unknown');

    // D. recoverTx：保留既有 result_json；仅当缺失且有明确前序 status/reason 时补记，不推造空 reason，不覆写既有 original*
    const rCase = store.startMultiMemberCase({
      requestId: 'req-w3b-rec',
      instanceId: 'sc-old',
      projectId: 'proj-1',
      projectRoot: 'C:/Repo-W3B-Diag',
      frozenCwd: 'C:/Repo-W3B-Diag',
      workspace: ws,
      planInput: {
        template: 'consult',
        brief: 'recover diag',
        independentReview: false,
        members: [
          { id: 'r1', role: 'advisor', profile: 'agy-acp', adapter: 'agy-acp' },
          { id: 'r2', role: 'advisor', profile: 'agy-acp', adapter: 'agy-acp' },
          { id: 'r3', role: 'advisor', profile: 'agy-acp', adapter: 'agy-acp' },
        ],
      },
    });
    // r1: stopping + user_stop + 已有 toolEvents -> 补 originalStatus='stopping', originalReason='user_stop'
    db.prepare(`UPDATE runs SET status = 'stopping', reason = 'user_stop', result_json = ? WHERE id = ?`).run(
      JSON.stringify({ toolEvents: [{ id: 'ev-rec-1' }] }),
      rCase.runIds[0]!,
    );
    // r2: running + reason=NULL -> 仅补 originalStatus='running'，绝不推造 originalReason
    db.prepare(`UPDATE runs SET status = 'running', reason = NULL, result_json = NULL WHERE id = ?`).run(
      rCase.runIds[1]!,
    );
    // r3: stopping + 已有 originalStatus='blocked', originalReason='interaction_unavailable' -> 严禁覆写
    db.prepare(`UPDATE runs SET status = 'stopping', reason = 'user_stop', result_json = ? WHERE id = ?`).run(
      JSON.stringify({ originalStatus: 'blocked', originalReason: 'interaction_unavailable', diagnosticMessage: 'keep_me' }),
      rCase.runIds[2]!,
    );

    store.recover({ instanceId: 'sc-new' });
    const rr1 = store.queryRunDetail(rCase.runIds[0]!)!;
    assert.equal(rr1.status, 'unknown');
    assert.equal(rr1.reason, 'handle_lost');
    assert.equal(rr1.result?.['originalStatus'], 'stopping');
    assert.equal(rr1.result?.['originalReason'], 'user_stop');
    assert.deepEqual(rr1.result?.['toolEvents'], [{ id: 'ev-rec-1' }]);

    const rr2 = store.queryRunDetail(rCase.runIds[1]!)!;
    assert.equal(rr2.result?.['originalStatus'], 'running');
    assert.equal(rr2.result?.['originalReason'], undefined);

    const rr3 = store.queryRunDetail(rCase.runIds[2]!)!;
    assert.equal(rr3.result?.['originalStatus'], 'blocked');
    assert.equal(rr3.result?.['originalReason'], 'interaction_unavailable');
    assert.equal(rr3.result?.['diagnosticMessage'], 'keep_me');

    // E. 盲审严格剥离：filterRunStatusForViewer / filterRunDetailForViewer 绝不泄漏 originalStatus / originalReason / diagnosticMessage / toolEvents
    const blindDiag = store.startMultiMemberCase({
      requestId: 'req-w3b-blind-diag',
      instanceId: 'sc-new',
      projectId: 'proj-1',
      projectRoot: 'C:/Repo-W3B-Diag',
      frozenCwd: 'C:/Repo-W3B-Diag',
      workspace: ws,
      planInput: {
        template: 'consult',
        brief: 'blind diag',
        independentReview: true,
        members: [{ id: 'b1', role: 'advisor', profile: 'agy-acp', adapter: 'agy-acp' }],
      },
    });
    const bRunId = blindDiag.runIds[0]!;
    db.prepare(`UPDATE runs SET status = 'unknown', reason = 'descendants_unverified', released_at = NULL, result_json = ? WHERE id = ?`).run(
      JSON.stringify({
        originalStatus: 'blocked',
        originalReason: 'interaction_unavailable',
        diagnosticMessage: 'SECRET_BLIND_DIAG',
        toolEvents: [{ id: 'secret-ev' }],
      }),
      bRunId,
    );

    const bStatusExt = store.queryRunStatus(bRunId)!;
    assert.equal(bStatusExt.hidden, true);
    assert.equal('originalStatus' in bStatusExt, false, '隐藏 Run status 严禁泄漏 originalStatus');
    assert.equal('originalReason' in bStatusExt, false, '隐藏 Run status 严禁泄漏 originalReason');
    assert.equal('diagnosticMessage' in bStatusExt, false);

    const bDetailExt = store.queryRunDetail(bRunId)!;
    assert.equal(bDetailExt.hidden, true);
    assert.equal(bDetailExt.result, null, '隐藏 Run detail 必须保持 result=null');
    assert.equal('originalStatus' in bDetailExt, false, '隐藏 Run detail 顶层严禁泄漏 originalStatus');
    assert.equal('originalReason' in bDetailExt, false, '隐藏 Run detail 顶层严禁泄漏 originalReason');

    const bStatusInt = store.queryRunStatus(bRunId, 'internal_gather')!;
    assert.equal(bStatusInt.originalStatus, 'blocked');
    assert.equal(bStatusInt.originalReason, 'interaction_unavailable');
  } finally {
    db.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 3B.3：overseer_wait 与 overseer_submit_wait 对可见未释放 unknown 输出短原因码链，严禁透传长诊断正文且盲审零泄漏', async () => {
  const dir = makeTempDir('ovsr-w3b-wait-');
  const { store, db } = await openTestDbPair(dir);
  try {
    const ws = makeWs('C:/Repo-W3B-Wait');

    const visibleUnk = store.startCase({
      requestId: 'req-w3b-w-vis',
      instanceId: 'sc-1',
      projectId: 'proj-1',
      projectRoot: 'C:/Repo-W3B-Wait',
      frozenCwd: 'C:/Repo-W3B-Wait',
      workspace: ws,
      title: 'vis unk',
      brief: 'vis unk brief',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      canonicalIntent: canonicalIntent({ action: 'start', brief: 'vis unk brief' }),
    });
    store.commitRunSettlementAndAdvance({
      runId: visibleUnk.runId,
      instanceId: 'sc-1',
      status: 'blocked',
      reason: 'interaction_unavailable',
      stopEvidence: UNSETTLED_EVIDENCE,
      result: { diagnosticMessage: 'SUPER_LONG_DIAGNOSTIC_MUST_NOT_LEAK_INTO_WAIT_SUMMARY' },
      deliveryPayload: null,
    });

    const blindUnk = store.startMultiMemberCase({
      requestId: 'req-w3b-w-blind',
      instanceId: 'sc-1',
      projectId: 'proj-1',
      projectRoot: 'C:/Repo-W3B-Wait',
      frozenCwd: 'C:/Repo-W3B-Wait',
      workspace: ws,
      planInput: {
        template: 'consult',
        brief: 'blind unk',
        independentReview: true,
        members: [{ id: 'b1', role: 'advisor', profile: 'agy-acp', adapter: 'agy-acp' }],
      },
    });
    const blindRunId = blindUnk.runIds[0]!;
    db.prepare(`UPDATE runs SET status = 'unknown', reason = 'descendants_unverified', released_at = NULL, result_json = ? WHERE id = ?`).run(
      JSON.stringify({
        originalStatus: 'blocked',
        originalReason: 'interaction_unavailable',
        diagnosticMessage: 'BLIND_SECRET_DIAG',
      }),
      blindRunId,
    );

    const statusOnly = store.startCase({
      requestId: 'req-w3b-w-onlystatus',
      instanceId: 'sc-1',
      projectId: 'proj-1',
      projectRoot: 'C:/Repo-W3B-Wait',
      frozenCwd: 'C:/Repo-W3B-Wait',
      workspace: ws,
      title: 'only status',
      brief: 'only status brief',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      canonicalIntent: canonicalIntent({ action: 'start', brief: 'only status brief' }),
    });
    db.prepare(`UPDATE runs SET status = 'unknown', reason = 'handle_lost', released_at = NULL, result_json = ? WHERE id = ?`).run(
      JSON.stringify({ originalStatus: 'stopping' }),
      statusOnly.runId,
    );

    const backend: WaitQueryBackend = {
      async queryRequest(requestId) {
        return store.queryRequest(requestId);
      },
      async queryRunStatus(runId) {
        return store.queryRunStatus(runId);
      },
      async queryCaseStatus(caseId) {
        return store.queryCaseStatus(caseId);
      },
    };

    const waitOut = await runWaitOrchestrator(
      {
        mode: 'all',
        timeoutSec: 2,
        targets: [
          { kind: 'run', runId: visibleUnk.runId },
          { kind: 'run', runId: blindRunId },
          { kind: 'run', runId: statusOnly.runId },
        ],
      },
      { backend, pollFallbackMs: 20 },
    );
    const byId = new Map(waitOut.items.map((i) => [i.runId, i]));

    const visItem = byId.get(visibleUnk.runId)!;
    assert.equal(visItem.state, 'settled');
    assert.equal(visItem.status, 'unknown');
    assert.equal(visItem.summary, 'descendants_unverified（原：blocked/interaction_unavailable）');
    assert.equal(JSON.stringify(visItem).includes('SUPER_LONG_DIAGNOSTIC'), false);

    const blindItem = byId.get(blindRunId)!;
    assert.equal(blindItem.state, 'settled');
    assert.equal(blindItem.summary, undefined, '盲审隐藏 unknown 严禁在 wait summary 泄漏原始原因');
    assert.equal(JSON.stringify(blindItem).includes('interaction_unavailable'), false);
    assert.equal(JSON.stringify(blindItem).includes('BLIND_SECRET_DIAG'), false);

    const statusOnlyItem = byId.get(statusOnly.runId)!;
    assert.equal(statusOnlyItem.summary, 'handle_lost（原：stopping）');

    // submit_wait 对可见未释放 unknown 同口径透出短原因码链，对已释放 unknown 省略 summary
    const submitBackend: SubmitWaitBackend = {
      ...backend,
      async submitWrite() {
        return {
          accepted: true,
          requestId: 'req-w3b-w-vis',
          caseId: visibleUnk.caseId,
          runId: visibleUnk.runId,
          segment: 1,
          revision: 2,
        };
      },
    };
    const subOut = await runSubmitWaitOrchestrator(
      {
        brief: 'vis unk brief',
        projectPath: 'C:/Repo-W3B-Wait',
        requestId: 'req-w3b-w-vis',
        timeoutSec: 2,
      },
      { backend: submitBackend, pollFallbackMs: 20 },
    );
    assert.equal(subOut.output.items[0]?.summary, 'descendants_unverified（原：blocked/interaction_unavailable）');
    assert.equal(JSON.stringify(subOut.output).includes('SUPER_LONG_DIAGNOSTIC'), false);

    // 显式释放后再次等待：isUnresolvedUnknown === false，summary 应省略
    const visCaseStatus = store.queryCaseStatus(visibleUnk.caseId)!;
    store.releaseRun({
      requestId: 'req-w3b-rel-vis',
      runId: visibleUnk.runId,
      caseId: visibleUnk.caseId,
      expectedRevision: visCaseStatus.revision,
    });
    const waitAfterRel = await runWaitOrchestrator(
      { mode: 'all', timeoutSec: 2, targets: [{ kind: 'run', runId: visibleUnk.runId }] },
      { backend, pollFallbackMs: 20 },
    );
    assert.equal(waitAfterRel.items[0]?.summary, undefined, '已释放 unknown 不再呈现未释放原因链');

    // 盲审回归（P2-4）：recoverTx 保留的自由文本停止备注不得原样拼入 wait 短 summary，仅保留 origStatus
    const freeTextUnk = store.startCase({
      requestId: 'req-w3b-w-freetext',
      instanceId: 'inst-w3b',
      projectId: 'proj-w3b-wait',
      projectRoot: 'C:/Repo-W3B-Wait',
      frozenCwd: 'C:/Repo-W3B-Wait',
      title: 'free text origReason',
      brief: 'brief',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      workspace: makeWs('C:/Repo-W3B-Wait'),
      canonicalIntent: '{"brief":"freetext"}',
    });
    db.prepare(`UPDATE runs SET status = 'unknown', reason = 'handle_lost', released_at = NULL, result_json = ? WHERE id = ?`).run(
      JSON.stringify({ originalStatus: 'stopping', originalReason: '操作员手动停止：因构建超时请稍后人工排查详情' }),
      freeTextUnk.runId,
    );
    const waitFree = await runWaitOrchestrator(
      { mode: 'all', timeoutSec: 2, targets: [{ kind: 'run', runId: freeTextUnk.runId }] },
      { backend, pollFallbackMs: 20 },
    );
    assert.equal(waitFree.items[0]?.summary, 'handle_lost（原：stopping）');
    assert.equal(JSON.stringify(waitFree.items[0]).includes('操作员手动停止'), false);

    // 盲审回归（P2-3）：同一请求项的 sessionKey 命中未释放 unknown、pendingThreadId 命中活跃 running 时，合并判定必须返回 next='wait'
    const unkKeyCase = store.startCase({
      requestId: 'req-w3b-p23-unk',
      instanceId: 'inst-w3b',
      projectId: 'proj-w3b-p23',
      projectRoot: 'C:/Repo-W3B-P23',
      frozenCwd: 'C:/Repo-W3B-P23',
      title: 'p23 unk',
      brief: 'brief',
      adapter: 'codex-gpt',
      purpose: 'consult',
      access: 'read',
      sessionKey: 'custom:p23-slot',
      workspace: makeWs('C:/Repo-W3B-P23'),
      canonicalIntent: '{"brief":"p23-unk"}',
    });
    db.prepare(`UPDATE runs SET status = 'unknown', reason = 'handle_lost', released_at = NULL WHERE id = ?`).run(unkKeyCase.runId);

    const activeTidCase = store.startCase({
      requestId: 'req-w3b-p23-run',
      instanceId: 'inst-w3b',
      projectId: 'proj-w3b-p23-b',
      projectRoot: 'C:/Repo-W3B-P23-B',
      frozenCwd: 'C:/Repo-W3B-P23-B',
      title: 'p23 run',
      brief: 'brief',
      adapter: 'codex-gpt',
      purpose: 'consult',
      access: 'read',
      sessionKey: 'codex-thread:thr-p23-live',
      workspace: makeWs('C:/Repo-W3B-P23-B'),
      canonicalIntent: '{"brief":"p23-run"}',
    });
    store.markStarted({
      runId: activeTidCase.runId,
      instanceId: 'inst-w3b',
      binding: { threadId: 'thr-p23-live' },
    });

    assert.throws(
      () =>
        checkSessionAndMemoryConflicts(db, [
          { adapter: 'codex-gpt', sessionKey: 'custom:p23-slot', pendingThreadId: 'thr-p23-live' },
        ]),
      (err: unknown) => {
        if (!(err instanceof ContractError) || err.code !== ERROR_CODES.BUSY) return false;
        const d = err.details as Record<string, unknown>;
        return (
          d['next'] === 'wait' &&
          Array.isArray(d['conflictingRunIds']) &&
          (d['conflictingRunIds'] as string[]).includes(activeTidCase.runId) &&
          Array.isArray(d['unresolvedRunIds']) &&
          (d['unresolvedRunIds'] as string[]).includes(unkKeyCase.runId)
        );
      },
      '合并 sessionKey(unknown) 与 pendingThreadId(running) 冲突时必须输出 next=wait 并同时列出两类冲突 ID',
    );
  } finally {
    db.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
