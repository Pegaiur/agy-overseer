// tests/unit/store/physical-lock-and-zero-tx-io.test.ts — Wave 1b-1 可注入 resolveReal 写锁、零事务内 realpath I/O、锁期冻结 t0 与锁释后来源隔离单测

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  canonicalIntent,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import { foldPathKey, normalizeWinPath } from '@ovsr/platform';
import {
  acquireWorkspaceWriteLock,
  assertWriteLockAvailable,
  continueWorkerDispatchTx,
  createWorkerDispatchTx,
  extractLockedPhysicalSnapshot,
  extractRunExpectedLockedCheckout,
  findExistingWorkspaceRow,
  freezeCaseSourcesRead,
  mergeProjectGroupsByRoot,
  openStore,
  openV6RoomTx,
  preResolveWorkspaceAliasesRead,
  retireWorkerTx,
  stepV6RoomTx,
} from '@ovsr/store';
import type { SqliteDatabaseLike } from '../../../packages/store/src/db-types.ts';
import { closeCaseTx } from '../../../packages/store/src/writes-case-control.ts';
import { startMultiMemberCaseTx } from '../../../packages/store/src/writes-case-multi.ts';
import { reserveCaseRunsTx } from '../../../packages/store/src/writes-case-reserve.ts';
import { releaseRunTx } from '../../../packages/store/src/writes-control.ts';
import { reserveInlinePeerAskTx } from '../../../packages/store/src/writes-inline-peer.ts';
import { commitRunSettlementAndAdvanceTx } from '../../../packages/store/src/writes-settle.ts';
import { startCaseTx } from '../../../packages/store/src/writes-start-run.ts';
import { settleRunAndAdvanceWithSavepointTx } from '../../../packages/store/src/writes-advance.ts';

const NOW = '2026-04-10T00:00:00.000Z';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function nativePath(unixSuffix: string): string {
  if (process.platform === 'win32') {
    return `C:\\${unixSuffix.replaceAll('/', '\\')}`;
  }
  return `/${unixSuffix.replaceAll('\\', '/')}`;
}

function makeWs(
  checkoutRoot: string,
  opts?: {
    readonly repoKey?: string;
    readonly gitState?: WorkspaceProbeResult['gitState'];
    readonly gitProbeAnchor?: string;
    readonly keyPrefix?: string;
  },
): WorkspaceProbeResult {
  const norm = normalizeWinPath(checkoutRoot);
  const gitState = opts?.gitState ?? 'git';
  const prefix = opts?.keyPrefix ?? (gitState === 'git' ? 'git' : 'dir');
  return {
    cwd: norm,
    checkoutRoot: norm,
    checkoutKey: `${prefix}:${foldPathKey(norm)}`,
    repoKey: opts?.repoKey ?? `git:${foldPathKey(norm)}/.git`,
    cwdRel: '.',
    gitState,
    ...(opts?.gitProbeAnchor ? { gitProbeAnchor: opts.gitProbeAnchor } : {}),
  };
}

interface TxTrackedDb {
  readonly db: SqliteDatabaseLike;
  readonly rawDb: import('node:sqlite').DatabaseSync;
  readonly isInImmediateTx: () => boolean;
}

async function openTrackedDbPair(dir: string) {
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const store = await openStore(dbPath);
  const { DatabaseSync } = await import('node:sqlite');
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec('PRAGMA foreign_keys = ON;');

  let inImmediateTx = false;
  const db: SqliteDatabaseLike = {
    exec(sql: string) {
      const upper = sql.trim().toUpperCase();
      if (upper.startsWith('BEGIN IMMEDIATE')) {
        inImmediateTx = true;
      }
      try {
        rawDb.exec(sql);
      } finally {
        if (upper.startsWith('COMMIT') || upper === 'ROLLBACK;' || upper === 'ROLLBACK') {
          inImmediateTx = false;
        }
      }
    },
    prepare(sql: string) {
      return rawDb.prepare(sql) as unknown as ReturnType<SqliteDatabaseLike['prepare']>;
    },
    close() {
      rawDb.close();
    },
  };
  return { store, tracked: { db, rawDb, isInImmediateTx: () => inImmediateTx } satisfies TxTrackedDb };
}

function createAliasResolver(
  getAliasMap: () => Readonly<Record<string, string>>,
  isInTx: () => boolean,
) {
  let callsOutsideTx = 0;
  let callsInsideTx = 0;
  const resolveReal = (inputPath: string): string => {
    if (isInTx()) {
      callsInsideTx += 1;
    } else {
      callsOutsideTx += 1;
    }
    const clean = inputPath.replace(/^\\\\\?\\/, '');
    const folded = foldPathKey(clean);
    const map = getAliasMap();
    for (const [aliasRaw, targetRaw] of Object.entries(map)) {
      const aliasFold = foldPathKey(aliasRaw);
      if (folded === aliasFold) {
        return targetRaw;
      }
      if (folded.startsWith(`${aliasFold}/`)) {
        const suffix = normalizeWinPath(clean).slice(normalizeWinPath(aliasRaw).length);
        return normalizeWinPath(`${targetRaw}${suffix}`);
      }
    }
    return clean;
  };
  return {
    resolveReal,
    getCallsOutsideTx: () => callsOutsideTx,
    getCallsInsideTx: () => callsInsideTx,
    resetCounts: () => {
      callsOutsideTx = 0;
      callsInsideTx = 0;
    },
  };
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

test('可注入 resolveReal 的 8.3/Junction 写锁、冻结 t0 防改指、同仓异树不误拦、归属期防覆写与全释清理', async () => {
  const dir = makeTempDir('ovsr-u-phys-lock-');
  const { store, tracked } = await openTrackedDbPair(dir);
  const { db, rawDb, isInImmediateTx } = tracked;

  const pathShort = nativePath('OVSR_V~1/ws-a');
  const pathJunction = nativePath('ovsr-junction/j-wt');
  const pathWT1 = nativePath('ovsr-real/repo-wt1');
  const pathWT2 = nativePath('ovsr-real/repo-wt2');
  const pathUnmounted = nativePath('ovsr-unmounted-drive/missing');
  const sharedRepoKey = `git:${foldPathKey(nativePath('ovsr-real/repo-wt1/.git'))}`;

  let currentJunctionTarget = pathWT1;
  const spy = createAliasResolver(
    () => ({
      [pathShort]: pathWT1,
      [pathJunction]: currentJunctionTarget,
    }),
    isInImmediateTx,
  );

  try {
    // 1. 历史遗留 8.3 短路径持锁行（升级前无 lockedPhysical*）+ 已卸载盘符历史行 -> 写 WT1 必拦 BUSY 且事务内零 realpath I/O
    rawDb
      .prepare(
        `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at)
         VALUES ('case-legacy-83', 'single', 'p1', ?, 't', 'b', '{"maxRuns":2}', '[]', 'running', 1, 1, 1, '{}', 0, 0, ?, ?)`,
      )
      .run(pathShort, NOW, NOW);
    rawDb
      .prepare(
        `INSERT INTO workspaces (id, checkout_key, checkout_root, repo_key, kind, owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at)
         VALUES ('ws-legacy-83', ?, ?, ?, 'direct', 'case-legacy-83', 'run-legacy-83', '{"gitState":"git"}', ?, ?)`,
      )
      .run(`git:${foldPathKey(pathShort)}`, pathShort, sharedRepoKey, NOW, NOW);
    rawDb
      .prepare(
        `INSERT INTO workspaces (id, checkout_key, checkout_root, repo_key, kind, owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at)
         VALUES ('ws-unmounted', ?, ?, 'dir:z', 'direct', NULL, NULL, '{"gitState":"non_git"}', ?, ?)`,
      )
      .run(`dir:${foldPathKey(pathUnmounted)}`, pathUnmounted, NOW, NOW);
    rawDb
      .prepare(
        `INSERT INTO runs (id, case_id, segment, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, status, send_state, created_at, updated_at)
         VALUES ('run-legacy-83', 'case-legacy-83', 1, 'm1', 'ws-legacy-83', 'agy-acp', 'implement', 'write', 'sc-1', '{}', '{}', '{}', 'running', 'bound', ?, ?)`,
      )
      .run(NOW, NOW);

    spy.resetCounts();
    const err83 = captureContractError(() =>
      startCaseTx(db, {
        requestId: 'req-collide-83',
        instanceId: 'sc-1',
        projectId: 'p1',
        projectRoot: pathWT1,
        frozenCwd: pathWT1,
        workspace: makeWs(pathWT1, { repoKey: sharedRepoKey }),
        title: 't2',
        brief: 'b2',
        adapter: 'agy-acp',
        purpose: 'implement',
        access: 'write',
        canonicalIntent: canonicalIntent({ action: 'start', brief: 'b2' }),
        resolveReal: spy.resolveReal,
        now: NOW,
      }),
    );
    assert.equal(err83.code, ERROR_CODES.BUSY);
    assert.equal(err83.reason, 'workspace_busy');
    assert.deepEqual(err83.details?.['conflictingRunIds'], ['run-legacy-83']);
    assert.equal(spy.getCallsInsideTx(), 0, 'BEGIN IMMEDIATE 事务内严禁触发任何 resolveReal');
    assert.ok(spy.getCallsOutsideTx() > 0, '事务外预解析必须调用 resolveReal');

    // 清理历史 8.3 占位（改用独立行避免 Step 2 复用 ws-legacy-83 覆盖 pathJunction 验证）
    rawDb.prepare(`DELETE FROM runs WHERE id = 'run-legacy-83'`).run();
    rawDb.prepare(`DELETE FROM workspaces WHERE id = 'ws-legacy-83'`).run();
    rawDb.prepare(`DELETE FROM cases WHERE id = 'case-legacy-83'`).run();

    // 2. Junction J -> WT1 持锁：冻结 t0 lockedPhysical* 到 workspaces.lifecycle_json 与 runs.input_json.expectedLockedCheckout
    spy.resetCounts();
    const startedJ = createWorkerDispatchTx(db, {
      requestId: 'req-j-wt1',
      instanceId: 'sc-1',
      projectId: 'p1',
      projectRoot: pathWT1,
      frozenCwd: pathJunction,
      workspace: makeWs(pathJunction, { repoKey: sharedRepoKey }),
      title: 'j-write',
      brief: 'write via junction',
      profile: 'worker',
      adapter: 'agy-acp',
      purpose: 'implement',
      access: 'write',
      keep: true,
      resolveReal: spy.resolveReal,
      now: NOW,
    });
    assert.equal(spy.getCallsInsideTx(), 0, 'createWorkerDispatchTx 事务内严禁触发 resolveReal');

    const runJ = rawDb
      .prepare(`SELECT workspace_id, input_json FROM runs WHERE id = ?`)
      .get(startedJ.runId) as { workspace_id: string; input_json: string };
    const wsJ = rawDb
      .prepare(`SELECT id, owner_case_id, writer_run_id, lifecycle_json FROM workspaces WHERE id = ?`)
      .get(runJ.workspace_id) as {
      id: string;
      owner_case_id: string | null;
      writer_run_id: string | null;
      lifecycle_json: string;
    };

    const frozenLock = extractLockedPhysicalSnapshot(wsJ.lifecycle_json);
    assert.equal(frozenLock?.lockedPhysicalCheckoutRoot, normalizeWinPath(pathWT1));
    assert.equal(frozenLock?.lockedPhysicalCheckoutKey, `git:${foldPathKey(pathWT1)}`);
    const frozenRun = extractRunExpectedLockedCheckout(runJ.input_json);
    assert.equal(frozenRun?.checkoutRoot, normalizeWinPath(pathWT1));
    assert.equal(frozenRun?.checkoutKey, `git:${foldPathKey(pathWT1)}`);

    // 3. J 稳定指向 WT1 时，同仓另一 Worktree WT2 并发写绝不误拦
    spy.resetCounts();
    const startedWT2 = createWorkerDispatchTx(db, {
      requestId: 'req-wt2-ok',
      instanceId: 'sc-1',
      projectId: 'p1',
      projectRoot: pathWT2,
      frozenCwd: pathWT2,
      workspace: makeWs(pathWT2, { repoKey: sharedRepoKey }),
      title: 'wt2-write',
      brief: 'write sibling worktree',
      profile: 'worker',
      adapter: 'agy-acp',
      purpose: 'implement',
      access: 'write',
      keep: false,
      resolveReal: spy.resolveReal,
      now: NOW,
    });
    assert.equal(startedWT2.accepted, true);
    assert.equal(spy.getCallsInsideTx(), 0);
    // 结算并释放 WT2
    commitRunSettlementAndAdvanceTx(db, {
      runId: startedWT2.runId,
      instanceId: 'sc-1',
      status: 'completed',
      now: NOW,
    });

    // 4. 运行中将 Junction J 从 WT1 改指 WT2：原持锁行冻结 t0 = WT1 仍必拦对 WT1 的二次并发写
    currentJunctionTarget = pathWT2;
    spy.resetCounts();
    const errAfterRetarget = captureContractError(() =>
      startCaseTx(db, {
        requestId: 'req-wt1-during-retarget',
        instanceId: 'sc-1',
        projectId: 'p1',
        projectRoot: pathWT1,
        frozenCwd: pathWT1,
        workspace: makeWs(pathWT1, { repoKey: sharedRepoKey }),
        title: 'collide wt1',
        brief: 'collide wt1',
        adapter: 'agy-acp',
        purpose: 'implement',
        access: 'write',
        canonicalIntent: canonicalIntent({ action: 'start', brief: 'collide wt1' }),
        resolveReal: spy.resolveReal,
        now: NOW,
      }),
    );
    assert.equal(errAfterRetarget.code, ERROR_CODES.BUSY);
    assert.equal(errAfterRetarget.reason, 'workspace_busy');
    assert.deepEqual(errAfterRetarget.details?.['conflictingRunIds'], [startedJ.runId]);
    assert.equal(spy.getCallsInsideTx(), 0);

    // 5. 结算运行但 Worker keep=true（writer_run_id=NULL，owner_case_id 仍非空）：lockedPhysical* 严禁清除或被后续续问覆写为 WT2
    commitRunSettlementAndAdvanceTx(db, {
      runId: startedJ.runId,
      instanceId: 'sc-1',
      status: 'completed',
      now: NOW,
    });
    const wsAfterWait = rawDb
      .prepare(`SELECT owner_case_id, writer_run_id, lifecycle_json FROM workspaces WHERE id = ?`)
      .get(wsJ.id) as { owner_case_id: string | null; writer_run_id: string | null; lifecycle_json: string };
    assert.equal(wsAfterWait.writer_run_id, null);
    assert.equal(wsAfterWait.owner_case_id, startedJ.workerId);
    assert.equal(
      extractLockedPhysicalSnapshot(wsAfterWait.lifecycle_json)?.lockedPhysicalCheckoutRoot,
      normalizeWinPath(pathWT1),
      'owner_case_id 有效期内严禁清理 lockedPhysical*',
    );

    // 同 Worker 在 owner_case_id 有效期内再次加锁（此时 J 已改指 WT2），严禁覆写既有 lockedPhysical*=WT1
    spy.resetCounts();
    const contJ = continueWorkerDispatchTx(db, {
      requestId: 'req-j-continue',
      instanceId: 'sc-1',
      workerId: startedJ.workerId,
      brief: 'continue write',
      frozenCwd: pathJunction,
      workspace: makeWs(pathJunction, { repoKey: sharedRepoKey }),
      workspaceId: wsJ.id,
      access: 'write',
      resolveReal: spy.resolveReal,
      now: NOW,
    });
    assert.equal(spy.getCallsInsideTx(), 0);
    const wsAfterCont = rawDb
      .prepare(`SELECT lifecycle_json FROM workspaces WHERE id = ?`)
      .get(wsJ.id) as { lifecycle_json: string };
    assert.equal(
      extractLockedPhysicalSnapshot(wsAfterCont.lifecycle_json)?.lockedPhysicalCheckoutRoot,
      normalizeWinPath(pathWT1),
      '归属有效期内重加锁严禁覆写既定 t0 lockedPhysical*',
    );
    const contRunRow = rawDb
      .prepare(`SELECT input_json FROM runs WHERE id = ?`)
      .get(contJ.runId) as { input_json: string };
    assert.equal(
      extractRunExpectedLockedCheckout(contRunRow.input_json)?.checkoutRoot,
      normalizeWinPath(pathWT1),
      '归属有效期内续问 Run 必须延续既定 t0 expectedLockedCheckout',
    );

    // 6. 结算并退役（写锁与归属全部释放）后，lockedPhysical* 必被清理；空闲重加锁时刷新为新 t0（WT2）
    commitRunSettlementAndAdvanceTx(db, {
      runId: contJ.runId,
      instanceId: 'sc-1',
      status: 'completed',
      now: NOW,
    });
    retireWorkerTx(db, {
      requestId: 'req-j-retire',
      workerId: startedJ.workerId,
      now: NOW,
    });
    const wsAfterRetire = rawDb
      .prepare(`SELECT owner_case_id, writer_run_id, lifecycle_json FROM workspaces WHERE id = ?`)
      .get(wsJ.id) as { owner_case_id: string | null; writer_run_id: string | null; lifecycle_json: string };
    assert.equal(wsAfterRetire.writer_run_id, null);
    assert.equal(wsAfterRetire.owner_case_id, null);
    assert.equal(
      extractLockedPhysicalSnapshot(wsAfterRetire.lifecycle_json),
      null,
      '写锁与归属全释后必须清理 lockedPhysical*',
    );

    // 空闲重加锁刷新为新目标 WT2
    const freshPre = preResolveWorkspaceAliasesRead(db, {
      targetWorkspace: makeWs(pathJunction, { repoKey: sharedRepoKey }),
      resolveReal: spy.resolveReal,
    });
    const matched = findExistingWorkspaceRow(
      db,
      makeWs(pathWT2, { repoKey: sharedRepoKey }),
      'direct',
      freshPre,
    );
    assert.ok(matched, '空闲工作区应按预解析别名命中');
    rawDb
      .prepare(
        `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at)
         VALUES ('case-relock', 'single', 'p1', ?, 't', 'b', '{"maxRuns":2}', '[]', 'running', 1, 1, 1, '{}', 0, 0, ?, ?)`,
      )
      .run(pathWT2, NOW, NOW);
    acquireWorkspaceWriteLock(db, {
      workspaceId: wsJ.id,
      caseId: 'case-relock',
      runId: 'run-relock-1',
      now: NOW,
      preResolved: freshPre,
    });
    const wsRelocked = rawDb
      .prepare(`SELECT lifecycle_json FROM workspaces WHERE id = ?`)
      .get(wsJ.id) as { lifecycle_json: string };
    assert.equal(
      extractLockedPhysicalSnapshot(wsRelocked.lifecycle_json)?.lockedPhysicalCheckoutRoot,
      normalizeWinPath(pathWT2),
      '空闲工作区重新加锁应刷新为新 t0 物理快照',
    );

    // 验证 releaseRunTx 释放 unknown + closeCaseTx 清理 lockedPhysical*
    rawDb
      .prepare(
        `INSERT INTO runs (id, case_id, segment, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, status, send_state, created_at, updated_at, released_at)
         VALUES ('run-relock-1', 'case-relock', 1, 'm1', ?, 'agy-acp', 'implement', 'write', 'sc-1', '{}', '{}', '{}', 'unknown', 'bound', ?, ?, NULL)`,
      )
      .run(wsJ.id, NOW, NOW);
    releaseRunTx(db, { requestId: 'req-rel-unk', runId: 'run-relock-1', now: NOW });
    // Case 仍非 closed，owner_case_id 仍保留，lockedPhysical* 尚在
    assert.ok(
      extractLockedPhysicalSnapshot(
        (rawDb.prepare(`SELECT lifecycle_json FROM workspaces WHERE id = ?`).get(wsJ.id) as { lifecycle_json: string })
          .lifecycle_json,
      ),
    );
    closeCaseTx(db, { requestId: 'req-close-relock', caseId: 'case-relock', now: NOW });
    assert.equal(
      extractLockedPhysicalSnapshot(
        (rawDb.prepare(`SELECT lifecycle_json FROM workspaces WHERE id = ?`).get(wsJ.id) as { lifecycle_json: string })
          .lifecycle_json,
      ),
      null,
      'closeCaseTx 释放空闲归属后必须清理 lockedPhysical*',
    );

    // 直接调用 assertWriteLockAvailable 省略 preResolved 时纯词法 + 冻结快照零 I/O
    assert.doesNotThrow(() =>
      assertWriteLockAvailable(db, 'case-other', makeWs(pathWT1, { repoKey: sharedRepoKey })),
    );
  } finally {
    rawDb.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('全部 9 处 BEGIN IMMEDIATE 写入口（含历史未折叠 frozenCwd 幂等重放与 writes-inline-peer 只读 reuse）事务内零 realpath I/O 且正确冻结 t0', async () => {
  const dir = makeTempDir('ovsr-u-all9-zero-io-');
  const { store, tracked } = await openTrackedDbPair(dir);
  const { db, rawDb, isInImmediateTx } = tracked;

  const pathJ = nativePath('ovsr-j9/link');
  const pathWT1 = nativePath('ovsr-r9/wt1');
  const pathWT2 = nativePath('ovsr-r9/wt2');
  const sharedRepoKey = `git:${foldPathKey(nativePath('ovsr-r9/wt1/.git'))}`;
  let jTarget = pathWT1;

  const spy = createAliasResolver(() => ({ [pathJ]: jTarget }), isInImmediateTx);

  try {
    // 入口 1: startCaseTx + 历史未折叠 frozenCwd 幂等重放
    spy.resetCounts();
    const s1 = startCaseTx(db, {
      requestId: 'req-all9-start',
      instanceId: 'sc-1',
      projectId: 'p1',
      projectRoot: pathWT1,
      frozenCwd: pathJ,
      workspace: makeWs(pathJ, { repoKey: sharedRepoKey }),
      title: 's1',
      brief: 's1',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      canonicalIntent: canonicalIntent({ action: 'start', brief: 's1' }),
      resolveReal: spy.resolveReal,
      now: NOW,
    });
    assert.equal(spy.getCallsInsideTx(), 0, 'startCaseTx 事务内零 resolveReal');
    // 模拟历史库控制帖存着未折叠 Junction 路径，再次以 WT1 幂等重放仍须命中且事务内零 I/O
    rawDb
      .prepare(`UPDATE posts SET payload_json = json_set(payload_json, '$.frozenCwd', ?) WHERE request_id = ?`)
      .run(pathJ, 'req-all9-start');
    spy.resetCounts();
    const s1Replay = startCaseTx(db, {
      requestId: 'req-all9-start',
      instanceId: 'sc-1',
      projectId: 'p1',
      projectRoot: pathWT1,
      frozenCwd: pathWT1,
      workspace: makeWs(pathWT1, { repoKey: sharedRepoKey }),
      title: 's1',
      brief: 's1',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      canonicalIntent: canonicalIntent({ action: 'start', brief: 's1' }),
      resolveReal: spy.resolveReal,
      now: NOW,
    });
    assert.equal(s1Replay.replayed, true);
    assert.equal(s1Replay.caseId, s1.caseId);
    assert.equal(spy.getCallsInsideTx(), 0, 'startCaseTx 幂等重放事务内零 resolveReal');

    // 入口 2 & 3: createWorkerDispatchTx + continueWorkerDispatchTx（含幂等重放）
    spy.resetCounts();
    const w1 = createWorkerDispatchTx(db, {
      requestId: 'req-all9-wrk-create',
      instanceId: 'sc-1',
      projectId: 'p1',
      projectRoot: pathWT1,
      frozenCwd: pathJ,
      workspace: makeWs(pathJ, { repoKey: sharedRepoKey }),
      title: 'w1',
      brief: 'w1',
      profile: 'worker',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      keep: true,
      resolveReal: spy.resolveReal,
      now: NOW,
    });
    assert.equal(spy.getCallsInsideTx(), 0, 'createWorkerDispatchTx 事务内零 resolveReal');
    rawDb
      .prepare(`UPDATE posts SET payload_json = json_set(payload_json, '$.frozenCwd', ?) WHERE request_id = ?`)
      .run(pathJ, 'req-all9-wrk-create');
    spy.resetCounts();
    const w1Replay = createWorkerDispatchTx(db, {
      requestId: 'req-all9-wrk-create',
      instanceId: 'sc-1',
      projectId: 'p1',
      projectRoot: pathWT1,
      frozenCwd: pathWT1,
      workspace: makeWs(pathWT1, { repoKey: sharedRepoKey }),
      title: 'w1',
      brief: 'w1',
      profile: 'worker',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      keep: true,
      resolveReal: spy.resolveReal,
      now: NOW,
    });
    assert.equal(w1Replay.replayed, true);
    assert.equal(spy.getCallsInsideTx(), 0, 'createWorkerDispatchTx 幂等重放事务内零 resolveReal');

    commitRunSettlementAndAdvanceTx(db, { runId: w1.runId, instanceId: 'sc-1', status: 'completed', now: NOW });
    spy.resetCounts();
    const w1Cont = continueWorkerDispatchTx(db, {
      requestId: 'req-all9-wrk-cont',
      instanceId: 'sc-1',
      workerId: w1.workerId,
      brief: 'w1 cont',
      frozenCwd: pathJ,
      workspace: makeWs(pathJ, { repoKey: sharedRepoKey }),
      resolveReal: spy.resolveReal,
      now: NOW,
    });
    assert.equal(spy.getCallsInsideTx(), 0, 'continueWorkerDispatchTx 事务内零 resolveReal');
    assert.equal(
      extractRunExpectedLockedCheckout(
        (rawDb.prepare(`SELECT input_json FROM runs WHERE id = ?`).get(w1Cont.runId) as { input_json: string })
          .input_json,
      )?.checkoutRoot,
      normalizeWinPath(pathWT1),
    );

    // 入口 4: openV6RoomTx（非盲只读 reuse 房间，含幂等重放）
    spy.resetCounts();
    const room = openV6RoomTx(db, {
      requestId: 'req-all9-open',
      instanceId: 'sc-1',
      projectId: 'p1',
      projectRoot: pathWT1,
      frozenCwd: pathJ,
      workspace: makeWs(pathJ, { repoKey: sharedRepoKey }),
      workspaceMode: 'reuse',
      workspaceKind: 'direct',
      brief: 'open room',
      policy: null,
      blind: false,
      members: [
        { id: 'm1', role: 'advisor', profile: 'agy-acp', adapter: 'agy-acp', access: 'read' },
        { id: 'm2', role: 'advisor', profile: 'agy-acp', adapter: 'agy-acp', access: 'read' },
      ],
      resolveReal: spy.resolveReal,
      now: NOW,
    });
    assert.equal(spy.getCallsInsideTx(), 0, 'openV6RoomTx 事务内零 resolveReal');
    rawDb
      .prepare(`UPDATE posts SET payload_json = json_set(payload_json, '$.frozenCwd', ?) WHERE request_id = ?`)
      .run(pathJ, 'req-all9-open');
    spy.resetCounts();
    const roomReplay = openV6RoomTx(db, {
      requestId: 'req-all9-open',
      instanceId: 'sc-1',
      projectId: 'p1',
      projectRoot: pathWT1,
      frozenCwd: pathWT1,
      workspace: makeWs(pathWT1, { repoKey: sharedRepoKey }),
      workspaceMode: 'reuse',
      workspaceKind: 'direct',
      brief: 'open room',
      policy: null,
      blind: false,
      members: [
        { id: 'm1', role: 'advisor', profile: 'agy-acp', adapter: 'agy-acp', access: 'read' },
        { id: 'm2', role: 'advisor', profile: 'agy-acp', adapter: 'agy-acp', access: 'read' },
      ],
      resolveReal: spy.resolveReal,
      now: NOW,
    });
    assert.equal(roomReplay.replayed, true);
    assert.equal(spy.getCallsInsideTx(), 0, 'openV6RoomTx 幂等重放事务内零 resolveReal');

    // 入口 9: writes-inline-peer.ts（非盲只读 reuse 子 Run 冻结 t0，且即便 J 已改指 WT2 仍继承父 Run t0=WT1 且零事务内 I/O）
    const parentRunId = room.runIds[0]!;
    // 若非盲 consult 同时拉起了 m2，先结掉 m2 使 m2 空闲再由 m1 发起轮内问询
    for (const rid of room.runIds.slice(1)) {
      settleRunAndAdvanceWithSavepointTx(db, {
        runId: rid,
        instanceId: 'sc-1',
        status: 'completed',
        resolveReal: spy.resolveReal,
        now: NOW,
      });
    }
    const parentWsId = (
      rawDb.prepare(`SELECT workspace_id FROM runs WHERE id = ?`).get(parentRunId) as { workspace_id: string }
    ).workspace_id;
    jTarget = pathWT2;
    spy.resetCounts();
    const inlineRes = reserveInlinePeerAskTx(db, {
      caseId: room.caseId,
      segment: 1,
      parentRunId,
      parentMemberId: 'm1',
      instanceId: 'sc-1',
      toMemberId: 'm2',
      toAdapter: 'agy-acp',
      workspaceId: parentWsId,
      question: 'check invariant',
      inlineSeq: 1,
      parentStage: 'consult',
      resolveReal: spy.resolveReal,
      now: NOW,
    });
    assert.equal(spy.getCallsInsideTx(), 0, 'reserveInlinePeerAskTx 事务内零 resolveReal');
    const inlineInput = (
      rawDb.prepare(`SELECT input_json FROM runs WHERE id = ?`).get(inlineRes.childRunId) as { input_json: string }
    ).input_json;
    const inlineFrozen = extractRunExpectedLockedCheckout(inlineInput);
    assert.equal(
      inlineFrozen?.checkoutRoot,
      normalizeWinPath(pathWT1),
      '非盲只读 reuse 轮内子 Run 必须冻结父轮 t0 物理检出（不被运行中改指污染为 WT2）',
    );
    assert.equal(inlineFrozen?.checkoutKey, `git:${foldPathKey(pathWT1)}`);
    jTarget = pathWT1;

    // 入口 8: settleRunAndAdvanceWithSavepointTx（含 SAVEPOINT 预留后继 Run）
    // 先结掉子 Run，再推进主 Run
    settleRunAndAdvanceWithSavepointTx(db, {
      runId: inlineRes.childRunId,
      instanceId: 'sc-1',
      status: 'completed',
      resolveReal: spy.resolveReal,
      now: NOW,
    });
    spy.resetCounts();
    const advRes = settleRunAndAdvanceWithSavepointTx(db, {
      runId: parentRunId,
      instanceId: 'sc-1',
      status: 'completed',
      planAdvance: () => ({
        reserve: {
          kind: 'turn',
          stage: 'consult',
          runs: [
            {
              memberId: 'm2',
              adapter: 'agy-acp',
              purpose: 'consult',
              access: 'read',
              workspaceId: parentWsId,
            },
          ],
        },
      }),
      resolveReal: spy.resolveReal,
      now: NOW,
    });
    assert.equal(spy.getCallsInsideTx(), 0, 'settleRunAndAdvanceWithSavepointTx 事务内零 resolveReal');
    assert.equal(advRes.reservedRunIds.length, 1);
    const advRunInput = (
      rawDb.prepare(`SELECT input_json FROM runs WHERE id = ?`).get(advRes.reservedRunIds[0]!) as {
        input_json: string;
      }
    ).input_json;
    assert.equal(
      extractRunExpectedLockedCheckout(advRunInput)?.checkoutRoot,
      normalizeWinPath(pathWT1),
    );

    // 入口 6: reserveCaseRunsTx
    settleRunAndAdvanceWithSavepointTx(db, {
      runId: advRes.reservedRunIds[0]!,
      instanceId: 'sc-1',
      status: 'completed',
      resolveReal: spy.resolveReal,
      now: NOW,
    });
    spy.resetCounts();
    const resRuns = reserveCaseRunsTx(db, {
      caseId: room.caseId,
      segment: 1,
      instanceId: 'sc-1',
      kind: 'resume',
      stage: 'consult',
      runs: [
        {
          memberId: 'm1',
          adapter: 'agy-acp',
          purpose: 'consult',
          access: 'read',
          workspaceId: parentWsId,
        },
      ],
      resolveReal: spy.resolveReal,
      now: NOW,
    });
    assert.equal(spy.getCallsInsideTx(), 0, 'reserveCaseRunsTx 事务内零 resolveReal');
    assert.equal(resRuns.ok, true);
    assert.equal(
      extractRunExpectedLockedCheckout(
        (rawDb.prepare(`SELECT input_json FROM runs WHERE id = ?`).get(resRuns.reservedRunIds[0]!) as {
          input_json: string;
        }).input_json,
      )?.checkoutRoot,
      normalizeWinPath(pathWT1),
    );

    // 入口 7: stepV6RoomTx
    settleRunAndAdvanceWithSavepointTx(db, {
      runId: resRuns.reservedRunIds[0]!,
      instanceId: 'sc-1',
      status: 'completed',
      planAdvance: () => ({
        transitionToWaiting: {
          exitFact: {
            class: 'converged',
            reason: 'consult_done',
            anchor: { stage: 'consult' },
          },
        },
      }),
      resolveReal: spy.resolveReal,
      now: NOW,
    });
    const revBeforeStep = (
      rawDb.prepare(`SELECT revision FROM cases WHERE id = ?`).get(room.caseId) as { revision: number }
    ).revision;
    spy.resetCounts();
    const stepped = stepV6RoomTx(db, {
      requestId: 'req-all9-step',
      caseId: room.caseId,
      expectedRevision: revBeforeStep,
      instanceId: 'sc-1',
      next: 'continue',
      message: 'followup',
      resolveReal: spy.resolveReal,
      now: NOW,
    });
    assert.equal(spy.getCallsInsideTx(), 0, 'stepV6RoomTx 事务内零 resolveReal');
    assert.equal(stepped.executed, true);
    assert.ok((stepped.runIds?.length ?? 0) >= 1);
    assert.equal(
      extractRunExpectedLockedCheckout(
        (rawDb.prepare(`SELECT input_json FROM runs WHERE id = ?`).get(stepped.runIds![0]!) as {
          input_json: string;
        }).input_json,
      )?.checkoutRoot,
      normalizeWinPath(pathWT1),
    );

    // 入口 5: startMultiMemberCaseTx（含历史未折叠 frozenCwd 幂等重放）
    spy.resetCounts();
    const multi = startMultiMemberCaseTx(db, {
      requestId: 'req-all9-multi',
      instanceId: 'sc-1',
      projectId: 'p1',
      projectRoot: pathWT1,
      frozenCwd: pathJ,
      workspace: makeWs(pathJ, { repoKey: sharedRepoKey }),
      planInput: {
        template: 'consult',
        brief: 'multi consult',
        members: [
          { id: 'a1', role: 'advisor', workerId: 'agy-acp', adapter: 'agy-acp', access: 'read' },
          { id: 'a2', role: 'advisor', workerId: 'agy-acp', adapter: 'agy-acp', access: 'read' },
        ],
      },
      resolveReal: spy.resolveReal,
      now: NOW,
    });
    assert.equal(spy.getCallsInsideTx(), 0, 'startMultiMemberCaseTx 事务内零 resolveReal');
    rawDb
      .prepare(`UPDATE posts SET payload_json = json_set(payload_json, '$.frozenCwd', ?) WHERE request_id = ?`)
      .run(pathJ, 'req-all9-multi');
    spy.resetCounts();
    const multiReplay = startMultiMemberCaseTx(db, {
      requestId: 'req-all9-multi',
      instanceId: 'sc-1',
      projectId: 'p1',
      projectRoot: pathWT1,
      frozenCwd: pathWT1,
      workspace: makeWs(pathWT1, { repoKey: sharedRepoKey }),
      planInput: {
        template: 'consult',
        brief: 'multi consult',
        members: [
          { id: 'a1', role: 'advisor', workerId: 'agy-acp', adapter: 'agy-acp', access: 'read' },
          { id: 'a2', role: 'advisor', workerId: 'agy-acp', adapter: 'agy-acp', access: 'read' },
        ],
      },
      resolveReal: spy.resolveReal,
      now: NOW,
    });
    assert.equal(multiReplay.replayed, true);
    assert.equal(multiReplay.caseId, multi.caseId);
    assert.equal(spy.getCallsInsideTx(), 0, 'startMultiMemberCaseTx 幂等重放事务内零 resolveReal');
  } finally {
    rawDb.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mergeProjectGroupsByRoot 对齐 foldFrozenCwdKey，且 freezeCaseSourcesRead 优先消费 Run 冻结 t0 防锁释后来源漂移', async () => {
  const dir = makeTempDir('ovsr-u-merge-and-src-');
  const { store, tracked } = await openTrackedDbPair(dir);
  const { db, rawDb } = tracked;

  const pathShort = nativePath('OVSR_P~1/my-repo');
  const pathReal = nativePath('ovsr-proj-real/my-repo');
  const pathOther = nativePath('ovsr-proj-real/other-repo');
  const resolveAlias = (p: string): string => {
    const clean = p.replace(/^\\\\\?\\/, '');
    return foldPathKey(clean) === foldPathKey(pathShort) ? pathReal : clean;
  };

  try {
    // 1. mergeProjectGroupsByRoot 通过 foldFrozenCwdKey 合并 8.3 短路径与物理路径项目汇总
    const merged = mergeProjectGroupsByRoot(
      [
        {
          projectId: 'proj-deadbeef0001',
          projectRoot: pathShort,
          caseCount: 2,
          activeCaseCount: 1,
          lastUpdatedAt: '2026-04-01T00:00:00.000Z',
        },
        {
          projectId: 'my-repo',
          projectRoot: pathReal,
          caseCount: 3,
          activeCaseCount: 1,
          lastUpdatedAt: '2026-04-02T00:00:00.000Z',
        },
      ],
      { resolveReal: resolveAlias },
    );
    assert.equal(merged.length, 1);
    assert.equal(merged[0]!.summary.projectId, 'my-repo');
    assert.equal(merged[0]!.summary.caseCount, 5);
    assert.equal(merged[0]!.memberProjectIds.has('proj-deadbeef0001'), true);

    // 2. 锁释放后工作区 checkout_root 仍为 pathOther（模拟改指后），但 Run 冻结 expectedLockedCheckout 为 pathReal：
    //    freezeCaseSourcesRead 对 run / case / post 三入口均拒收 pathOther、放行 pathReal
    const runsDir = path.join(dir, 'runs');
    const runDir = path.join(runsDir, 'run-frozen-t0');
    fs.mkdirSync(runDir, { recursive: true });
    const reportPath = path.join(runDir, 'report.md');
    fs.writeFileSync(reportPath, 'verified frozen delivery\n', 'utf8');

    rawDb
      .prepare(
        `INSERT INTO workspaces (id, checkout_key, checkout_root, repo_key, kind, owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at)
         VALUES ('ws-drifted', ?, ?, 'git:shared', 'direct', NULL, NULL, '{"gitState":"git"}', ?, ?)`,
      )
      .run(`git:${foldPathKey(pathOther)}`, pathOther, NOW, NOW);
    rawDb
      .prepare(
        `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at, closed_at)
         VALUES ('case-frozen-t0', 'single', 'my-repo', ?, 't', 'b', '{"maxRuns":1}', '[]', 'closed', 'completed', 2, 1, 0, '{}', 0, 0, ?, ?, ?)`,
      )
      .run(pathOther, NOW, NOW, NOW);
    rawDb
      .prepare(
        `INSERT INTO runs (id, case_id, segment, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, status, send_state, result_json, created_at, updated_at, ended_at, released_at)
         VALUES ('run-frozen-t0', 'case-frozen-t0', 1, 'm1', 'ws-drifted', 'agy-acp', 'implement', 'write', 'sc-1', ?, '{}', '{}', 'completed', 'bound', ?, ?, ?, ?, ?)`,
      )
      .run(
        JSON.stringify({
          expectedLockedCheckout: {
            checkoutRoot: normalizeWinPath(pathReal),
            checkoutKey: `git:${foldPathKey(pathReal)}`,
          },
        }),
        JSON.stringify({ artifactPath: reportPath }),
        NOW,
        NOW,
        NOW,
        NOW,
      );
    const postIns = rawDb
      .prepare(
        `INSERT INTO posts (case_id, segment, kind, from_member, source_run_id, payload_json, created_at)
         VALUES ('case-frozen-t0', 1, 'delivery', 'm1', 'run-frozen-t0', ?, ?)`,
      )
      .run(JSON.stringify({ effective: true, text: 'frozen delivery body' }), NOW);
    const deliveryPostId = Number(postIns.lastInsertRowid);
    rawDb.prepare(`UPDATE cases SET current_v = ? WHERE id = 'case-frozen-t0'`).run(deliveryPostId);

    for (const src of [
      { kind: 'run' as const, runId: 'run-frozen-t0', mode: 'default' as const },
      { kind: 'case' as const, caseId: 'case-frozen-t0' },
      { kind: 'post' as const, postId: deliveryPostId },
    ]) {
      const errMismatch = captureContractError(() =>
        freezeCaseSourcesRead(db, {
          sources: [src],
          targetCheckoutRoot: pathOther,
          targetCheckoutKey: `git:${foldPathKey(pathOther)}`,
          runsDir,
        }),
      );
      assert.equal(errMismatch.reason, 'source_checkout_mismatch', `${src.kind} 必须拒收改指后的 pathOther`);

      const ok = freezeCaseSourcesRead(db, {
        sources: [src],
        targetCheckoutRoot: pathReal,
        targetCheckoutKey: `git:${foldPathKey(pathReal)}`,
        runsDir,
      });
      assert.equal(ok.length, 1, `${src.kind} 必须放行原始产生期物理检出 pathReal`);
    }
  } finally {
    rawDb.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-1 回归：findExistingWorkspaceRow 省略 preResolved 时按持锁冻结快照命中 WT1，完全释放后忽略过期快照', async () => {
  const dir = makeTempDir('ovsr-u-p21-lookup-');
  const { store, tracked } = await openTrackedDbPair(dir);
  const { db, rawDb } = tracked;

  const pathJ = nativePath('ovsr-p21/junction-j');
  const pathWT1 = nativePath('ovsr-p21/wt1');
  const normWT1 = normalizeWinPath(pathWT1);
  const keyWT1 = `git:${foldPathKey(normWT1)}`;

  try {
    rawDb
      .prepare(
        `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at)
         VALUES ('case-p21', 'single', 'proj-p21', ?, 't', 'b', '{"maxRuns":1}', '[]', 'running', 1, 1, 0, '{}', 0, 0, ?, ?)`,
      )
      .run(pathJ, NOW, NOW);
    rawDb
      .prepare(
        `INSERT INTO workspaces (id, checkout_key, checkout_root, repo_key, kind, owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at)
         VALUES ('ws-p21-j', ?, ?, 'git:repo-p21', 'direct', 'case-p21', 'run-p21', ?, ?, ?)`,
      )
      .run(
        `git:${foldPathKey(pathJ)}`,
        pathJ,
        JSON.stringify({
          gitState: 'git',
          lockedPhysicalCheckoutRoot: normWT1,
          lockedPhysicalCheckoutKey: keyWT1,
        }),
        NOW,
        NOW,
      );

    // 1. 省略 preResolved 时，写锁持锁行应凭冻结 lockedPhysical* 命中 WT1
    const hitLocked = findExistingWorkspaceRow(db, makeWs(pathWT1), 'direct');
    assert.equal(hitLocked?.id, 'ws-p21-j', '省略 preResolved 时持锁行必须凭冻结快照命中 WT1');

    // 2. 仅保留 owner_case_id（无 writer_run_id）时仍处于归属有效期内，应继续命中 WT1
    rawDb.prepare(`UPDATE workspaces SET writer_run_id = NULL WHERE id = 'ws-p21-j'`).run();
    const hitOwned = findExistingWorkspaceRow(db, makeWs(pathWT1), 'direct');
    assert.equal(hitOwned?.id, 'ws-p21-j', 'owner_case_id 持有期内仍必须凭冻结快照命中 WT1');

    // 3. 写锁与归属全部释放后，即使行内残留过期 lockedPhysical*，也不得再命中 WT1
    rawDb.prepare(`UPDATE workspaces SET owner_case_id = NULL WHERE id = 'ws-p21-j'`).run();
    const missReleased = findExistingWorkspaceRow(db, makeWs(pathWT1), 'direct');
    assert.equal(missReleased, undefined, '完全释放后绝不可继续依据过期快照命中 WT1');
  } finally {
    rawDb.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-2 回归：升级前首轮 R1 缺快照 + 升级后有效交付轮 R2 冻结 WT1 时，runId/postId/caseId（含 gather）三入口结果一致', async () => {
  const dir = makeTempDir('ovsr-u-p12-multi-run-');
  const { store, tracked } = await openTrackedDbPair(dir);
  const { db, rawDb } = tracked;

  const pathWT1 = nativePath('ovsr-p12/wt1');
  const pathWT2 = nativePath('ovsr-p12/wt2');
  const normWT1 = normalizeWinPath(pathWT1);
  const normWT2 = normalizeWinPath(pathWT2);
  const keyWT1 = `git:${foldPathKey(normWT1)}`;
  const keyWT2 = `git:${foldPathKey(normWT2)}`;

  try {
    const runsDir = path.join(dir, 'runs');
    const r2Dir = path.join(runsDir, 'run-p12-r2');
    const c2Dir = path.join(runsDir, 'run-p12-consult-r2');
    fs.mkdirSync(r2Dir, { recursive: true });
    fs.mkdirSync(c2Dir, { recursive: true });
    const r2Report = path.join(r2Dir, 'report.md');
    const c2Report = path.join(c2Dir, 'report.md');
    fs.writeFileSync(r2Report, 'R2 frozen delivery on WT1\n', 'utf8');
    fs.writeFileSync(c2Report, 'Consult R2 reply on WT1\n', 'utf8');

    // 共享工作区行在锁释后已改指 WT2
    rawDb
      .prepare(
        `INSERT INTO workspaces (id, checkout_key, checkout_root, repo_key, kind, owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at)
         VALUES ('ws-p12-j', ?, ?, 'git:repo-p12', 'direct', NULL, NULL, '{"gitState":"git"}', ?, ?)`,
      )
      .run(keyWT2, normWT2, NOW, NOW);

    // 场景 A：single Case 首轮 R1 缺快照，第二轮 R2 冻结 WT1 并产出 current_v 有效交付
    rawDb
      .prepare(
        `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at, closed_at)
         VALUES ('case-p12-single', 'single', 'proj-p12', ?, 't', 'b', '{"maxRuns":4}', '[]', 'closed', 'completed', 3, 2, 0, '{}', 0, 0, ?, ?, ?)`,
      )
      .run(normWT2, NOW, NOW, NOW);
    rawDb
      .prepare(
        `INSERT INTO runs (id, case_id, segment, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, status, send_state, result_json, created_at, updated_at, ended_at, released_at)
         VALUES ('run-p12-r1', 'case-p12-single', 1, 'm1', 'ws-p12-j', 'agy-acp', 'implement', 'write', 'sc-1', '{}', '{}', '{}', 'completed', 'bound', '{}', '2026-04-01T00:00:00.000Z', '2026-04-01T00:01:00.000Z', '2026-04-01T00:01:00.000Z', '2026-04-01T00:01:00.000Z')`,
      )
      .run();
    rawDb
      .prepare(
        `INSERT INTO runs (id, case_id, segment, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, status, send_state, result_json, created_at, updated_at, ended_at, released_at)
         VALUES ('run-p12-r2', 'case-p12-single', 2, 'm1', 'ws-p12-j', 'agy-acp', 'implement', 'write', 'sc-1', ?, '{}', '{}', 'completed', 'bound', ?, '2026-04-02T00:00:00.000Z', '2026-04-02T00:01:00.000Z', '2026-04-02T00:01:00.000Z', '2026-04-02T00:01:00.000Z')`,
      )
      .run(
        JSON.stringify({ expectedLockedCheckout: { checkoutRoot: normWT1, checkoutKey: keyWT1 } }),
        JSON.stringify({ artifactPath: r2Report }),
      );
    const p2Ins = rawDb
      .prepare(
        `INSERT INTO posts (case_id, segment, kind, from_member, source_run_id, payload_json, created_at)
         VALUES ('case-p12-single', 2, 'delivery', 'm1', 'run-p12-r2', ?, '2026-04-02T00:01:00.000Z')`,
      )
      .run(JSON.stringify({ effective: true, text: 'R2 delivery body', artifactPath: r2Report }));
    const p2Id = Number(p2Ins.lastInsertRowid);
    rawDb.prepare(`UPDATE cases SET current_v = ? WHERE id = 'case-p12-single'`).run(p2Id);

    for (const src of [
      { kind: 'run' as const, runId: 'run-p12-r2', mode: 'default' as const },
      { kind: 'post' as const, postId: p2Id },
      { kind: 'case' as const, caseId: 'case-p12-single' },
    ]) {
      const err = captureContractError(() =>
        freezeCaseSourcesRead(db, {
          sources: [src],
          targetCheckoutRoot: normWT2,
          targetCheckoutKey: keyWT2,
          runsDir,
        }),
      );
      assert.equal(err.reason, 'source_checkout_mismatch', `${src.kind} 必须拒收改指后的 WT2`);

      const ok = freezeCaseSourcesRead(db, {
        sources: [src],
        targetCheckoutRoot: normWT1,
        targetCheckoutKey: keyWT1,
        runsDir,
      });
      assert.equal(ok.length, 1, `${src.kind} 必须放行实际交付轮冻结的 WT1`);
    }

    // 场景 B：consult Case 首轮 R1 缺快照，第二轮 R2 冻结 WT1 产出 gather 引用的答卷
    rawDb
      .prepare(
        `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at, closed_at)
         VALUES ('case-p12-consult', 'consult', 'proj-p12', ?, 't', 'b', '{"maxRuns":4}', '[{"id":"m1","role":"peer","access":"read"}]', 'closed', 'completed', 3, 2, 0, '{}', 0, 0, ?, ?, ?)`,
      )
      .run(normWT2, NOW, NOW, NOW);
    rawDb
      .prepare(
        `INSERT INTO runs (id, case_id, segment, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, status, send_state, result_json, created_at, updated_at, ended_at, released_at)
         VALUES ('run-p12-consult-r1', 'case-p12-consult', 1, 'm1', 'ws-p12-j', 'agy-acp', 'consult', 'read', 'sc-1', '{}', '{}', '{}', 'completed', 'bound', '{}', '2026-04-01T00:00:00.000Z', '2026-04-01T00:01:00.000Z', '2026-04-01T00:01:00.000Z', '2026-04-01T00:01:00.000Z')`,
      )
      .run();
    rawDb
      .prepare(
        `INSERT INTO runs (id, case_id, segment, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, status, send_state, result_json, created_at, updated_at, ended_at, released_at)
         VALUES ('run-p12-consult-r2', 'case-p12-consult', 2, 'm1', 'ws-p12-j', 'agy-acp', 'consult', 'read', 'sc-1', ?, '{}', '{}', 'completed', 'bound', ?, '2026-04-02T00:00:00.000Z', '2026-04-02T00:01:00.000Z', '2026-04-02T00:01:00.000Z', '2026-04-02T00:01:00.000Z')`,
      )
      .run(
        JSON.stringify({ expectedLockedCheckout: { checkoutRoot: normWT1, checkoutKey: keyWT1 } }),
        JSON.stringify({ artifactPath: c2Report }),
      );
    const solicitIns = rawDb
      .prepare(
        `INSERT INTO posts (case_id, segment, kind, from_member, source_run_id, payload_json, created_at)
         VALUES ('case-p12-consult', 2, 'question', NULL, NULL, '{"brief":"consult round 2"}', '2026-04-02T00:00:00.000Z')`,
      )
      .run();
    const solicitId = Number(solicitIns.lastInsertRowid);
    const replyIns = rawDb
      .prepare(
        `INSERT INTO posts (case_id, segment, kind, from_member, ref_post_id, source_run_id, payload_json, created_at)
         VALUES ('case-p12-consult', 2, 'reply', 'm1', ?, 'run-p12-consult-r2', ?, '2026-04-02T00:01:00.000Z')`,
      )
      .run(solicitId, JSON.stringify({ text: 'R2 consult reply', artifactPath: c2Report }));
    const replyId = Number(replyIns.lastInsertRowid);
    const gatherIns = rawDb
      .prepare(
        `INSERT INTO posts (case_id, segment, kind, from_member, ref_post_id, source_run_id, payload_json, created_at)
         VALUES ('case-p12-consult', 2, 'gather', NULL, ?, NULL, ?, '2026-04-02T00:01:01.000Z')`,
      )
      .run(solicitId, JSON.stringify({ replyPostIds: [replyId] }));
    const gatherId = Number(gatherIns.lastInsertRowid);

    for (const src of [
      { kind: 'post' as const, postId: gatherId },
      { kind: 'case' as const, caseId: 'case-p12-consult' },
    ]) {
      const err = captureContractError(() =>
        freezeCaseSourcesRead(db, {
          sources: [src],
          targetCheckoutRoot: normWT2,
          targetCheckoutKey: keyWT2,
          runsDir,
        }),
      );
      assert.equal(err.reason, 'source_checkout_mismatch', `consult ${src.kind} 必须按实际答卷 Run 拒收 WT2`);

      const ok = freezeCaseSourcesRead(db, {
        sources: [src],
        targetCheckoutRoot: normWT1,
        targetCheckoutKey: keyWT1,
        runsDir,
      });
      assert.equal(ok.length, 1, `consult ${src.kind} 必须放行 WT1`);
    }
  } finally {
    rawDb.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('R2-P1-3 单测：缺少独立来源根的旧 worktree Run（仅有 checkoutRoot=WT1 且 project_root=J=WT2）拒 WT2 放 WT1，有独立宿主根时仍按宿主根判定', async () => {
  const dir = makeTempDir('ovsr-u-r2p13-wt-');
  const { store, tracked } = await openTrackedDbPair(dir);
  const { db, rawDb } = tracked;

  const pathHost = nativePath('ovsr-r2p13/host');
  const pathWT1 = nativePath('ovsr-r2p13/wt1');
  const pathWT2 = nativePath('ovsr-r2p13/wt2');
  const normHost = normalizeWinPath(pathHost);
  const normWT1 = normalizeWinPath(pathWT1);
  const normWT2 = normalizeWinPath(pathWT2);
  const keyHost = `git:${foldPathKey(normHost)}`;
  const keyWT1 = `git:${foldPathKey(normWT1)}`;
  const keyWT2 = `git:${foldPathKey(normWT2)}`;

  try {
    const runsDir = path.join(dir, 'runs');
    const rNoSrcDir = path.join(runsDir, 'run-wt-nosrc');
    const rWithHostDir = path.join(runsDir, 'run-wt-host');
    fs.mkdirSync(rNoSrcDir, { recursive: true });
    fs.mkdirSync(rWithHostDir, { recursive: true });
    const rNoSrcReport = path.join(rNoSrcDir, 'report.md');
    const rWithHostReport = path.join(rWithHostDir, 'report.md');
    fs.writeFileSync(rNoSrcReport, 'legacy wt no independent source root\n', 'utf8');
    fs.writeFileSync(rWithHostReport, 'wt with independent host root\n', 'utf8');

    // 1. 旧 worktree 行：checkout_root 与 case.project_root 均为改指后的 pathWT2，Run 冻结 checkoutRoot=WT1（缺 sourceCheckoutRoot）
    rawDb
      .prepare(
        `INSERT INTO workspaces (id, checkout_key, checkout_root, repo_key, kind, owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at)
         VALUES ('ws-wt-nosrc', ?, ?, 'git:shared-r2p13', 'worktree', NULL, NULL, '{"gitState":"git"}', ?, ?)`,
      )
      .run(keyWT2, normWT2, NOW, NOW);
    rawDb
      .prepare(
        `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at, closed_at)
         VALUES ('case-wt-nosrc', 'single', 'proj-r2p13', ?, 't', 'b', '{"maxRuns":1}', '[]', 'closed', 'completed', 2, 1, 0, '{}', 0, 0, ?, ?, ?)`,
      )
      .run(normWT2, NOW, NOW, NOW);
    rawDb
      .prepare(
        `INSERT INTO runs (id, case_id, segment, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, status, send_state, result_json, created_at, updated_at, ended_at, released_at)
         VALUES ('run-wt-nosrc', 'case-wt-nosrc', 1, 'm1', 'ws-wt-nosrc', 'agy-acp', 'consult', 'read', 'sc-1', ?, '{}', '{}', 'completed', 'bound', ?, ?, ?, ?, ?)`,
      )
      .run(
        JSON.stringify({ expectedLockedCheckout: { checkoutRoot: normWT1, checkoutKey: keyWT1 } }),
        JSON.stringify({ artifactPath: rNoSrcReport }),
        NOW,
        NOW,
        NOW,
        NOW,
      );
    const pNoSrc = Number(
      rawDb
        .prepare(
          `INSERT INTO posts (case_id, segment, kind, from_member, source_run_id, payload_json, created_at)
           VALUES ('case-wt-nosrc', 1, 'delivery', 'm1', 'run-wt-nosrc', ?, ?)`,
        )
        .run(JSON.stringify({ effective: true, text: 'wt nosrc body', artifactPath: rNoSrcReport }), NOW)
        .lastInsertRowid,
    );
    rawDb.prepare(`UPDATE cases SET current_v = ? WHERE id = 'case-wt-nosrc'`).run(pNoSrc);

    for (const src of [
      { kind: 'run' as const, runId: 'run-wt-nosrc', mode: 'default' as const },
      { kind: 'post' as const, postId: pNoSrc },
      { kind: 'case' as const, caseId: 'case-wt-nosrc' },
    ]) {
      const err = captureContractError(() =>
        freezeCaseSourcesRead(db, {
          sources: [src],
          targetCheckoutRoot: normWT2,
          targetCheckoutKey: keyWT2,
          runsDir,
        }),
      );
      assert.equal(err.reason, 'source_checkout_mismatch', `${src.kind} 必须拒收改指后的 WT2`);
      const ok = freezeCaseSourcesRead(db, {
        sources: [src],
        targetCheckoutRoot: normWT1,
        targetCheckoutKey: keyWT1,
        runsDir,
      });
      assert.equal(ok.length, 1, `${src.kind} 必须放行冻结的 WT1`);
    }

    // 2. 存在独立宿主根的 worktree Run：继续按冻结 sourceCheckoutRoot=WT_HOST 判定
    rawDb
      .prepare(
        `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at, closed_at)
         VALUES ('case-wt-host', 'single', 'proj-r2p13-host', ?, 't', 'b', '{"maxRuns":1}', '[]', 'closed', 'completed', 2, 1, 0, '{}', 0, 0, ?, ?, ?)`,
      )
      .run(normHost, NOW, NOW, NOW);
    rawDb
      .prepare(
        `INSERT INTO runs (id, case_id, segment, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, status, send_state, result_json, created_at, updated_at, ended_at, released_at)
         VALUES ('run-wt-host', 'case-wt-host', 1, 'm1', 'ws-wt-nosrc', 'agy-acp', 'consult', 'read', 'sc-1', ?, '{}', '{}', 'completed', 'bound', ?, ?, ?, ?, ?)`,
      )
      .run(
        JSON.stringify({
          expectedLockedCheckout: {
            checkoutRoot: normWT1,
            checkoutKey: keyWT1,
            sourceCheckoutRoot: normHost,
          },
        }),
        JSON.stringify({ artifactPath: rWithHostReport }),
        NOW,
        NOW,
        NOW,
        NOW,
      );

    const errHostMismatch = captureContractError(() =>
      freezeCaseSourcesRead(db, {
        sources: [{ kind: 'run', runId: 'run-wt-host', mode: 'default' }],
        targetCheckoutRoot: normWT1,
        targetCheckoutKey: keyWT1,
        runsDir,
      }),
    );
    assert.equal(errHostMismatch.reason, 'source_checkout_mismatch', '存在独立宿主根时不得按子工作树放行');
    const okHost = freezeCaseSourcesRead(db, {
      sources: [{ kind: 'run', runId: 'run-wt-host', mode: 'default' }],
      targetCheckoutRoot: normHost,
      targetCheckoutKey: keyHost,
      runsDir,
    });
    assert.equal(okHost.length, 1, '存在独立宿主根时应按冻结宿主根放行');
  } finally {
    rawDb.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
