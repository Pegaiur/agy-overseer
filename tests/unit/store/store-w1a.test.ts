// tests/unit/store/store-w1a.test.ts — @ovsr/store 4 表 STRICT Schema、事务写路径、recover()、stop/release 与查询投影测试

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  canonicalIntent,
  normalizeSingleDispatch,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import {
  EXPECTED_INDEXES,
  EXPECTED_TABLES,
  STORE_SCHEMA_VERSION,
  openStore,
} from '@ovsr/store';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeWs(
  checkoutRoot: string,
  gitState: 'git' | 'non_git' | 'unknown' = 'git',
): WorkspaceProbeResult {
  const lower = checkoutRoot.replaceAll('\\', '/').toLowerCase();
  const key = gitState === 'git' ? `git:${lower}` : `dir:${lower}`;
  return {
    cwd: checkoutRoot.replaceAll('\\', '/'),
    checkoutRoot: checkoutRoot.replaceAll('\\', '/'),
    checkoutKey: key,
    repoKey: gitState === 'git' ? `${key}/.git` : key,
    cwdRel: '.',
    gitState,
    ...(gitState === 'unknown' ? { gitProbeAnchor: lower } : {}),
  };
}

test('4 表 STRICT Schema 与 10 索引核验：新库建表、旧库错版本/缺索引拒收', async () => {
  const dir = makeTempDir('ovsr-store-schema-');
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  try {
    const store = await openStore(dbPath);
    assert.equal(store.schemaVersion, STORE_SCHEMA_VERSION);
    assert.equal(store.ping(), 1);
    store.close();

    // 校验 user_version=5、4 表与 10 索引真实落盘
    const sqlite = await import('node:sqlite');
    const rawDb = new sqlite.DatabaseSync(dbPath);
    try {
      const uv = rawDb.prepare('PRAGMA user_version;').get() as { user_version: number };
      assert.equal(uv.user_version, 5);
      const tables = (
        rawDb
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
          .all() as Array<{ name: string }>
      )
        .map((r) => r.name)
        .sort();
      assert.deepEqual(tables, [...EXPECTED_TABLES].sort());

      const indexes = (
        rawDb
          .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'")
          .all() as Array<{ name: string }>
      )
        .map((r) => r.name)
        .sort();
      assert.deepEqual(indexes, [...EXPECTED_INDEXES].sort());

      // 删除一个索引 -> openStore 必须报 INVALID_INPUT
      rawDb.exec('DROP INDEX posts_case_idx;');
    } finally {
      rawDb.close();
    }

    await assert.rejects(
      () => openStore(dbPath),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
    );

    // 错 user_version -> 报 INVALID_INPUT
    const badVerPath = path.join(dir, 'bad-version.sqlite');
    const rawBad = new sqlite.DatabaseSync(badVerPath);
    rawBad.exec('PRAGMA user_version = 4;');
    rawBad.close();

    await assert.rejects(
      () => openStore(badVerPath),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
    );

    // 移除 STRICT 但保留全部列/索引/user_version=5 的已有库 -> 必须报 INVALID_INPUT
    const nonStrictPath = path.join(dir, 'non-strict.sqlite');
    const srcStore = await openStore(nonStrictPath);
    srcStore.close();
    const rawNs = new sqlite.DatabaseSync(nonStrictPath);
    try {
      const ddlRows = rawNs
        .prepare("SELECT sql FROM sqlite_master WHERE type IN ('table','index') AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL")
        .all() as Array<{ sql: string }>;
      rawNs.close();
      fs.rmSync(nonStrictPath, { force: true });
      const rebuilt = new sqlite.DatabaseSync(nonStrictPath);
      try {
        for (const row of ddlRows) {
          rebuilt.exec(`${row.sql.replace(/\)\s*STRICT\s*$/i, ')')};`);
        }
        rebuilt.exec('PRAGMA user_version = 5;');
      } finally {
        rebuilt.close();
      }
    } finally {
      try {
        rawNs.close();
      } catch {
        // 已关闭
      }
    }

    await assert.rejects(
      () => openStore(nonStrictPath),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('startCase 幂等重放、REQUEST_CONFLICT、写锁 BUSY（含 gitState=unknown 祖先重叠）与 session/memory 互斥', async () => {
  const store = await openStore(':memory:');
  try {
    const plan = normalizeSingleDispatch({ brief: '修改核心模块', purpose: 'implement' });
    const wsRoot = makeWs('C:/Repo', 'git');

    const first = store.startCase({
      requestId: 'req-1',
      instanceId: 'sc-1',
      projectId: 'proj-1',
      projectRoot: 'C:/Repo',
      frozenCwd: 'C:\\Repo\\',
      workspace: wsRoot,
      title: plan.title,
      brief: plan.brief,
      adapter: plan.adapter,
      purpose: plan.purpose,
      access: plan.access,
      canonicalIntent: plan.canonicalIntent,
      sessionKey: 'sess-1',
      memoryKey: 'mem-1',
    });
    assert.equal(first.accepted, true);
    assert.equal(first.replayed, false);
    assert.equal(first.segment, 1);
    assert.equal(first.revision, 1);
    assert.equal(first.waitId, `${first.caseId}.s1`);

    // 相同 requestId + 等价折叠路径 -> 重放返回原回执
    const replay = store.startCase({
      requestId: 'req-1',
      instanceId: 'sc-1',
      projectId: 'proj-1',
      projectRoot: 'C:/Repo',
      frozenCwd: 'c:/repo',
      workspace: wsRoot,
      title: '不同标题不影响幂等',
      brief: plan.brief,
      adapter: plan.adapter,
      purpose: plan.purpose,
      access: plan.access,
      canonicalIntent: plan.canonicalIntent,
    });
    assert.equal(replay.replayed, true);
    assert.equal(replay.caseId, first.caseId);
    assert.equal(replay.runId, first.runId);

    // 相同 requestId + 不同意图 -> REQUEST_CONFLICT
    assert.throws(
      () =>
        store.startCase({
          requestId: 'req-1',
          instanceId: 'sc-1',
          projectId: 'proj-1',
          projectRoot: 'C:/Repo',
          frozenCwd: 'C:/Repo',
          workspace: wsRoot,
          title: 'x',
          brief: '另一项任务',
          adapter: plan.adapter,
          purpose: plan.purpose,
          access: plan.access,
          canonicalIntent: canonicalIntent({ action: 'start', brief: '另一项任务' }),
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.REQUEST_CONFLICT,
    );

    // 同检出双写 -> BUSY/workspace_busy
    assert.throws(
      () =>
        store.startCase({
          requestId: 'req-2',
          instanceId: 'sc-1',
          projectId: 'proj-1',
          projectRoot: 'C:/Repo',
          frozenCwd: 'C:/Repo',
          workspace: wsRoot,
          title: plan.title,
          brief: plan.brief,
          adapter: plan.adapter,
          purpose: plan.purpose,
          access: 'write',
          canonicalIntent: plan.canonicalIntent,
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.BUSY &&
        err.reason === 'workspace_busy',
    );

    // gitState=unknown 子目录写锁与父目录检出重叠 -> BUSY/workspace_busy
    const wsUnknownSub = makeWs('C:/Repo/packages/sub', 'unknown');
    assert.throws(
      () =>
        store.startCase({
          requestId: 'req-3',
          instanceId: 'sc-1',
          projectId: 'proj-1',
          projectRoot: 'C:/Repo/packages/sub',
          frozenCwd: 'C:/Repo/packages/sub',
          workspace: wsUnknownSub,
          title: plan.title,
          brief: plan.brief,
          adapter: plan.adapter,
          purpose: plan.purpose,
          access: 'write',
          canonicalIntent: plan.canonicalIntent,
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.BUSY &&
        err.reason === 'workspace_busy',
    );

    // 不同检出但复用活跃 session_key -> BUSY
    const wsOther = makeWs('C:/OtherRepo', 'git');
    assert.throws(
      () =>
        store.startCase({
          requestId: 'req-4',
          instanceId: 'sc-1',
          projectId: 'proj-2',
          projectRoot: 'C:/OtherRepo',
          frozenCwd: 'C:/OtherRepo',
          workspace: wsOther,
          title: plan.title,
          brief: plan.brief,
          adapter: plan.adapter,
          purpose: 'consult',
          access: 'read',
          canonicalIntent: plan.canonicalIntent,
          sessionKey: 'sess-1',
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.BUSY,
    );

    // 复用活跃 memory_key -> BUSY
    assert.throws(
      () =>
        store.startCase({
          requestId: 'req-5',
          instanceId: 'sc-1',
          projectId: 'proj-2',
          projectRoot: 'C:/OtherRepo',
          frozenCwd: 'C:/OtherRepo',
          workspace: wsOther,
          title: plan.title,
          brief: plan.brief,
          adapter: plan.adapter,
          purpose: 'consult',
          access: 'read',
          canonicalIntent: plan.canonicalIntent,
          memoryKey: 'mem-1',
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.BUSY,
    );

    // 空串/纯空白 sessionKey / memoryKey 统一归一化为 null，重复传入绝不抛 SqliteError
    const empty1 = store.startCase({
      requestId: 'req-empty-1',
      instanceId: 'sc-1',
      projectId: 'proj-2',
      projectRoot: 'C:/OtherRepo',
      frozenCwd: 'C:/OtherRepo',
      workspace: wsOther,
      title: 'empty1',
      brief: 'empty1',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      canonicalIntent: canonicalIntent({ action: 'start', brief: 'empty1' }),
      sessionKey: '',
      memoryKey: '   ',
    });
    const empty2 = store.startCase({
      requestId: 'req-empty-2',
      instanceId: 'sc-1',
      projectId: 'proj-2',
      projectRoot: 'C:/OtherRepo',
      frozenCwd: 'C:/OtherRepo',
      workspace: wsOther,
      title: 'empty2',
      brief: 'empty2',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      canonicalIntent: canonicalIntent({ action: 'start', brief: 'empty2' }),
      sessionKey: '  ',
      memoryKey: '',
    });
    store.reserveKeys({ runId: empty2.runId, instanceId: 'sc-1', sessionKey: '', memoryKey: ' \t ' });
    assert.equal(store.queryRunDetail(empty1.runId)?.sessionKey, null);
    assert.equal(store.queryRunDetail(empty1.runId)?.memoryKey, null);
    assert.equal(store.queryRunDetail(empty2.runId)?.sessionKey, null);
    assert.equal(store.queryRunDetail(empty2.runId)?.memoryKey, null);
  } finally {
    store.close();
  }
});

test('单事务结算推进、生命周期迁移、未停稳强降 unknown 占位保留与显式 release 清除', async () => {
  const store = await openStore(':memory:');
  try {
    const plan = normalizeSingleDispatch({ brief: '执行写任务', purpose: 'implement' });
    const ws = makeWs('C:/WorkA', 'git');
    const started = store.startCase({
      requestId: 'req-a1',
      instanceId: 'sc-1',
      projectId: 'proj-a',
      projectRoot: 'C:/WorkA',
      frozenCwd: 'C:/WorkA',
      workspace: ws,
      title: plan.title,
      brief: plan.brief,
      adapter: plan.adapter,
      purpose: plan.purpose,
      access: 'write',
      canonicalIntent: plan.canonicalIntent,
      sessionKey: 'sess-a1',
      memoryKey: 'mem-a1',
    });

    // 生命周期迁移与旧实例拒收
    assert.throws(
      () => store.markStarted({ runId: started.runId, instanceId: 'sc-stale' }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL,
    );

    const b1 = store.markBeforeSend({ runId: started.runId, instanceId: 'sc-1' });
    assert.equal(b1.sendState, 'sending');
    const b2 = store.markBeforeSend({
      runId: started.runId,
      instanceId: 'sc-1',
      binding: { threadId: 'thr-1' },
      turnId: 'turn-1',
    });
    assert.equal(b2.sendState, 'bound');

    store.markStarted({
      runId: started.runId,
      instanceId: 'sc-1',
      activityText: 'working',
      now: '2026-01-01T00:00:05.000Z',
    });
    store.markStarted({
      runId: started.runId,
      instanceId: 'sc-1',
      activityText: 'still working',
      now: '2026-01-01T00:00:10.000Z',
    });
    assert.equal(store.queryRunStatus(started.runId)?.startedAt, '2026-01-01T00:00:05.000Z');

    // 在途 Run 拒绝 release -> STALE_CONTROL
    assert.throws(
      () => store.releaseRun({ requestId: 'rel-early', runId: started.runId }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL,
    );

    // 存在未停稳证据 -> 强制降 unknown，保留写/会话/记忆占位、released_at=NULL、不退款
    const settled = store.commitRunSettlementAndAdvance({
      runId: started.runId,
      instanceId: 'sc-1',
      status: 'cancelled',
      reason: 'user_stop',
      refundBudget: true,
      stopEvidence: {
        protocolStop: false,
        forced: true,
        killExit: 0,
        exitSeen: true,
        closeSeen: true,
        residualRisk: 'descendants_unverified',
      },
    });
    assert.equal(settled.runStatus, 'unknown');
    assert.equal(settled.caseState, 'waiting');
    assert.equal(settled.exit.exitClass, 'fault');
    assert.equal(settled.exit.reason, 'run_unknown');
    assert.equal(settled.refunded, false);
    assert.deepEqual(settled.unresolvedRunIds, [started.runId]);
    assert.equal(store.queryRunStatus(started.runId)?.releasedAt, null);

    // 终态拒绝普通迁移
    assert.throws(
      () => store.markStopping({ runId: started.runId, instanceId: 'sc-1' }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL,
    );

    // 未 release 前，同写锁、同 session、同 memory 全部被 BUSY 阻断
    assert.throws(
      () =>
        store.startCase({
          requestId: 'req-a2',
          instanceId: 'sc-1',
          projectId: 'proj-a',
          projectRoot: 'C:/WorkA',
          frozenCwd: 'C:/WorkA',
          workspace: ws,
          title: 'retry',
          brief: 'retry',
          adapter: plan.adapter,
          purpose: 'implement',
          access: 'write',
          canonicalIntent: canonicalIntent({ action: 'start', brief: 'retry' }),
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.BUSY,
    );

    // releaseRun confirmedStopped: false -> INVALID_INPUT
    assert.throws(
      () =>
        store.releaseRun({
          requestId: 'rel-false',
          runId: started.runId,
          confirmedStopped: false,
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
    );

    // 省略 confirmedStopped 执行显式 release -> 清除占位、revision+1、unresolvedRunIds 清空
    const released = store.releaseRun({
      requestId: 'rel-1',
      runId: started.runId,
      caseId: started.caseId,
      expectedRevision: settled.revision,
    });
    assert.equal(released.replayed, false);
    assert.equal(released.revision, settled.revision + 1);
    assert.deepEqual(released.unresolvedRunIds, []);

    // 重放 release 返回原回执
    const relReplay = store.releaseRun({
      requestId: 'rel-1',
      runId: started.runId,
      caseId: started.caseId,
    });
    assert.equal(relReplay.replayed, true);
    assert.equal(relReplay.revision, released.revision);

    // queryCaseStatus 仍保留结构化 exit（不被 control(release) 遮挡），且 unresolvedRunIds 已清空
    const caseStatus = store.queryCaseStatus(started.caseId);
    assert.ok(caseStatus);
    assert.equal(caseStatus.exit?.exitClass, 'fault');
    assert.equal(caseStatus.exit?.reason, 'run_unknown');
    assert.deepEqual(caseStatus.unresolvedRunIds, []);

    const runDetail = store.queryRunDetail(started.runId);
    assert.ok(runDetail?.binding['explicitRelease']);
    assert.equal(runDetail?.workspace?.writerRunId, null);

    // 释放后 session_key / memory_key 可重新申请
    const wsB = makeWs('C:/WorkB', 'git');
    const nextRun = store.startCase({
      requestId: 'req-b1',
      instanceId: 'sc-1',
      projectId: 'proj-b',
      projectRoot: 'C:/WorkB',
      frozenCwd: 'C:/WorkB',
      workspace: wsB,
      title: 'reused keys',
      brief: 'reused keys',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      canonicalIntent: canonicalIntent({ action: 'start', brief: 'reused keys' }),
      sessionKey: 'sess-a1',
      memoryKey: 'mem-a1',
    });
    assert.equal(nextRun.accepted, true);

    // cancelled_before_send（send_state === 'none'）-> closed + 退预算 +1
    const cbs = store.commitRunSettlementAndAdvance({
      runId: nextRun.runId,
      instanceId: 'sc-1',
      status: 'cancelled',
      reason: 'cancelled_before_send',
    });
    assert.equal(cbs.caseState, 'closed');
    assert.equal(cbs.refunded, true);
    assert.equal(store.queryCaseStatus(nextRun.caseId)?.remainingRuns, 1);

    // P1 #7：markBeforeSend 后（send_state !== 'none'）收到 cancelled_before_send + 未停稳证据 -> 强降 unknown 落 waiting、不退款、保留占位
    const wsC = makeWs('C:/WorkC', 'git');
    const sentRun = store.startCase({
      requestId: 'req-c1',
      instanceId: 'sc-1',
      projectId: 'proj-c',
      projectRoot: 'C:/WorkC',
      frozenCwd: 'C:/WorkC',
      workspace: wsC,
      title: 'after-send cancel',
      brief: 'after-send cancel',
      adapter: 'agy-acp',
      purpose: 'implement',
      access: 'write',
      canonicalIntent: canonicalIntent({ action: 'start', brief: 'after-send cancel' }),
    });
    store.markBeforeSend({ runId: sentRun.runId, instanceId: 'sc-1' });
    const afterSendUnsettled = store.commitRunSettlementAndAdvance({
      runId: sentRun.runId,
      instanceId: 'sc-1',
      status: 'cancelled',
      reason: 'cancelled_before_send',
      stopEvidence: {
        protocolStop: false,
        forced: true,
        killExit: 0,
        exitSeen: true,
        closeSeen: true,
        residualRisk: 'descendants_unverified',
      },
    });
    assert.equal(afterSendUnsettled.runStatus, 'unknown');
    assert.equal(afterSendUnsettled.caseState, 'waiting');
    assert.equal(afterSendUnsettled.exit.exitClass, 'fault');
    assert.equal(afterSendUnsettled.exit.reason, 'run_unknown');
    assert.equal(afterSendUnsettled.refunded, false);
    assert.deepEqual(afterSendUnsettled.unresolvedRunIds, [sentRun.runId]);
    assert.equal(store.queryRunStatus(sentRun.runId)?.releasedAt, null);

    // markBeforeSend 后收到 cancelled_before_send（已停稳）-> 普通 cancelled 落 waiting、不退款、不关案
    const wsD = makeWs('C:/WorkD', 'git');
    const sentRunSettled = store.startCase({
      requestId: 'req-d1',
      instanceId: 'sc-1',
      projectId: 'proj-d',
      projectRoot: 'C:/WorkD',
      frozenCwd: 'C:/WorkD',
      workspace: wsD,
      title: 'after-send settled',
      brief: 'after-send settled',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      canonicalIntent: canonicalIntent({ action: 'start', brief: 'after-send settled' }),
    });
    store.markBeforeSend({ runId: sentRunSettled.runId, instanceId: 'sc-1' });
    const afterSendSettled = store.commitRunSettlementAndAdvance({
      runId: sentRunSettled.runId,
      instanceId: 'sc-1',
      status: 'cancelled',
      reason: 'cancelled_before_send',
      stopEvidence: {
        protocolStop: true,
        forced: false,
        killExit: null,
        exitSeen: true,
        closeSeen: true,
        residualRisk: null,
      },
    });
    assert.equal(afterSendSettled.runStatus, 'cancelled');
    assert.equal(afterSendSettled.caseState, 'waiting');
    assert.equal(afterSendSettled.exit.reason, 'run_cancelled');
    assert.equal(afterSendSettled.refunded, false);
    assert.equal(store.queryCaseStatus(sentRunSettled.caseId)?.remainingRuns, 0);

    // P1 #6 & Wave 2 单轨：带路径字符串的 invalid_action 结算，仅落盘 exit（零旧 exitFact），且不得包含该路径
    const wsE = makeWs('C:/WorkE', 'git');
    const badActRun = store.startCase({
      requestId: 'req-e1',
      instanceId: 'sc-1',
      projectId: 'proj-e',
      projectRoot: 'C:/WorkE',
      frozenCwd: 'C:/WorkE',
      workspace: wsE,
      title: 'invalid action leak check',
      brief: 'invalid action leak check',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      canonicalIntent: canonicalIntent({ action: 'start', brief: 'invalid action leak check' }),
    });
    const badActSettled = store.commitRunSettlementAndAdvance({
      runId: badActRun.runId,
      instanceId: 'sc-1',
      status: 'completed',
      ovsrAction: { action: 'complete', outcome: 'C:/example/report.txt', valid: false },
    });
    assert.equal(badActSettled.caseState, 'waiting');
    assert.equal(badActSettled.exit.class, 'needs_ruling');
    assert.equal(badActSettled.exit.reason, 'invalid_action');
    assert.deepEqual(badActSettled.exit.anchor, { stage: 'single', sourceRunId: badActRun.runId });
    const detailE = store.queryCaseDetail(badActRun.caseId);
    const settleControl = detailE?.posts.find(
      (p) => p.kind === 'control' && p.payload['source'] === 'settlement',
    );
    assert.ok(settleControl);
    assert.equal('exitFact' in settleControl.payload, false, 'payload_json 必须停写旧 exitFact');
    assert.equal('exitFact' in (settleControl.receipt ?? {}), false, 'receipt_json 必须停写旧 exitFact');
    const payloadExit = settleControl.payload['exit'] as Record<string, unknown>;
    const receiptExit = settleControl.receipt?.['exit'] as Record<string, unknown>;
    assert.equal(payloadExit['reason'], 'invalid_action');
    assert.deepEqual(receiptExit, payloadExit);
    assert.equal(JSON.stringify(payloadExit).includes('C:/example/report.txt'), false);
    assert.equal(JSON.stringify(receiptExit).includes('C:/example/report.txt'), false);
  } finally {
    store.close();
  }
});

test('recover() 覆盖孤儿 Run、0 孤儿微窗口、两级 pendingWakes、pending stop 收口及两事务 stop 与键集分页', async () => {
  const dir = makeTempDir('ovsr-store-recover-');
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  try {
    const store = await openStore(dbPath);
    const ws1 = makeWs('C:/Rec1', 'git');
    const ws2 = makeWs('C:/Rec2', 'git');

    // Case 1：有在途 Run + 预占未定稿的 stop 控制帖
    const c1 = store.startCase({
      requestId: 'rec-req-1',
      instanceId: 'sc-old',
      projectId: 'proj-r',
      projectRoot: 'C:/Rec1',
      frozenCwd: 'C:/Rec1',
      workspace: ws1,
      title: 'Case 1',
      brief: 'Case 1',
      adapter: 'agy-acp',
      purpose: 'implement',
      access: 'write',
      canonicalIntent: canonicalIntent({ action: 'start', brief: 'Case 1' }),
      now: '2026-01-01T00:00:01.000Z',
    });
    const stopRes = store.reserveStopControl({
      requestId: 'stop-req-1',
      caseId: c1.caseId,
      expectedRevision: 1,
    });
    assert.equal(stopRes.pending, true);
    assert.equal(stopRes.replayed, false);
    // 重入同 requestId 防抢号
    const stopReenter = store.reserveStopControl({
      requestId: 'stop-req-1',
      caseId: c1.caseId,
    });
    assert.equal(stopReenter.replayed, true);
    assert.equal(stopReenter.pending, true);

    // Case 2：模拟 0 孤儿微窗口（Case 为 running，但 Run 已提前终态）
    const c2 = store.startCase({
      requestId: 'rec-req-2',
      instanceId: 'sc-old',
      projectId: 'proj-r',
      projectRoot: 'C:/Rec2',
      frozenCwd: 'C:/Rec2',
      workspace: ws2,
      title: 'Case 2',
      brief: 'Case 2',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      canonicalIntent: canonicalIntent({ action: 'start', brief: 'Case 2' }),
      now: '2026-01-01T00:00:02.000Z',
    });
    store.close();

    // 直接用 raw SQL 制造 Case 2 的 0 孤儿微窗口（run 已 completed 但 case 仍 running）
    const sqlite = await import('node:sqlite');
    const raw = new sqlite.DatabaseSync(dbPath);
    raw
      .prepare(
        `UPDATE runs SET status = 'completed', ended_at = '2026-01-01T00:00:03.000Z', released_at = '2026-01-01T00:00:03.000Z' WHERE id = ?`,
      )
      .run(c2.runId);
    raw.close();

    // 新实例 sc-new 启动执行 recover()
    const store2 = await openStore(dbPath);
    try {
      const rec = store2.recover({ instanceId: 'sc-new', now: '2026-01-01T00:01:00.000Z' });
      assert.deepEqual(rec.recoveredRunIds, [c1.runId]);
      assert.equal(rec.recoveredCaseIds.length, 2);
      assert.equal(rec.finalizedStopPostIds.length, 1);

      // Case 1：handle_lost + 保留写占位 + Run/段两级 pendingWakes
      const st1 = store2.queryCaseStatus(c1.caseId);
      assert.equal(st1?.state, 'waiting');
      assert.equal(st1?.reason, 'handle_lost');
      assert.deepEqual(st1?.unresolvedRunIds, [c1.runId]);
      const detail1 = store2.queryCaseDetail(c1.caseId);
      const wakes1 = detail1?.config['pendingWakes'] as Array<{ scope: string; status: string }>;
      assert.equal(wakes1.some((w) => w.scope === 'run' && w.status === 'unknown'), true);
      assert.equal(wakes1.some((w) => w.scope === 'segment' && w.status === 'standby'), true);

      // 遗留 pending stop 控制帖已收口
      const reqStop = store2.queryRequest('stop-req-1');
      assert.equal(reqStop?.pending, false);
      assert.equal(reqStop?.receipt['finalizedByRecover'], true);

      // Case 2：0 孤儿微窗口 -> sidecar_crashed_mid_transition
      const st2 = store2.queryCaseStatus(c2.caseId);
      assert.equal(st2?.state, 'waiting');
      assert.equal(st2?.reason, 'sidecar_crashed_mid_transition');

      // 清除 pendingWakes
      store2.clearPendingWakes({ caseId: c1.caseId });
      const detail1After = store2.queryCaseDetail(c1.caseId);
      assert.deepEqual(detail1After?.config['pendingWakes'], []);

      // 正常两事务 stop 定稿、二次幂等不覆写、非 stop 帖拒收与重放
      const startPost = store2.queryRequest('rec-req-1');
      assert.ok(startPost);
      assert.throws(
        () =>
          store2.finalizeStopControl({
            postId: startPost.postId,
            requestId: 'rec-req-1',
            receipt: { tampered: true },
          }),
        (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      );

      const stop2 = store2.reserveStopControl({ requestId: 'stop-req-2', runId: c1.runId });
      assert.equal(stop2.pending, true);
      const fin2 = store2.finalizeStopControl({
        postId: stop2.postId,
        requestId: 'stop-req-2',
        receipt: { stoppedRunIds: [c1.runId], outcome: 'already_terminal' },
      });
      assert.equal('pending' in fin2, false);
      const fin2Again = store2.finalizeStopControl({
        postId: stop2.postId,
        requestId: 'stop-req-2',
        receipt: { outcome: 'overwritten_bad' },
      });
      assert.equal(fin2Again['outcome'], 'already_terminal');
      const stop2Replay = store2.reserveStopControl({ requestId: 'stop-req-2', runId: c1.runId });
      assert.equal(stop2Replay.replayed, true);
      assert.equal(stop2Replay.pending, false);
      assert.equal(stop2Replay.receipt['outcome'], 'already_terminal');

      // 键集分页 listCases / listRuns 与 listProjects
      const page1 = store2.listCases({ limit: 1 });
      assert.equal(page1.items.length, 1);
      assert.ok(page1.nextCursor);
      const page2 = store2.listCases({ limit: 1, cursor: page1.nextCursor });
      assert.equal(page2.items.length, 1);
      assert.notEqual(page1.items[0]!.caseId, page2.items[0]!.caseId);
      assert.equal(page2.nextCursor, null);

      const runsPage = store2.listRuns({ limit: 1 });
      assert.equal(runsPage.items.length, 1);
      assert.ok(runsPage.nextCursor);

      const projects = store2.listProjects();
      assert.equal(projects.length, 1);
      assert.equal(projects[0]!.projectId, 'proj-r');
      assert.equal(projects[0]!.caseCount, 2);
    } finally {
      store2.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
