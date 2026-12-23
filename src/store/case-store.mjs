// v4 4 表 Store 装配入口：经 process.getBuiltinModule('node:sqlite') 打开 overseer-v4.sqlite，导出 openCaseStore。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ContractError, ERROR_CODES } from '../shared/contract.mjs';
import { normalizeWinPath } from '../shared/paths.mjs';
import { ensureCaseSchema } from './cases-schema.mjs';
import { createCasesDomain } from './cases.mjs';
import { createPostsDomain } from './posts.mjs';

function loadDatabaseSync() {
  try {
    const sqlite = typeof process.getBuiltinModule === 'function'
      ? process.getBuiltinModule('node:sqlite')
      : null;
    if (sqlite && typeof sqlite.DatabaseSync === 'function') {
      return sqlite.DatabaseSync;
    }
  } catch {}
  throw new ContractError(ERROR_CODES.UNSUPPORTED, '当前 Node 运行时不支持 node:sqlite。');
}

function createCaseStoreContext({
  db,
  resolvedRunsDir,
  instanceId = null,
  clock = () => Date.now(),
  idGenerator = () => crypto.randomUUID(),
}) {
  let closed = false;
  let activeInstanceId = typeof instanceId === 'string' && instanceId.trim() ? instanceId.trim() : null;

  return {
    db,
    resolvedRunsDir,
    clock: () => clock(),
    idGenerator: () => idGenerator(),
    getActiveInstanceId: () => activeInstanceId,
    setActiveInstanceId(nextId) {
      activeInstanceId = nextId;
    },
    isClosed: () => closed,
    assertOpen() {
      if (closed) {
        throw new ContractError(ERROR_CODES.SIDECAR_OFFLINE, 'v4 Case 台账已关闭。');
      }
    },
    withTx(fn) {
      db.exec('BEGIN IMMEDIATE;');
      try {
        const res = fn();
        db.exec('COMMIT;');
        return res;
      } catch (err) {
        try { db.exec('ROLLBACK;'); } catch {}
        throw err;
      }
    },
    withSavepoint(name, fn) {
      const safeName = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(String(name || '')) ? name : 'ovsr_sp';
      db.exec(`SAVEPOINT ${safeName};`);
      try {
        const res = fn();
        db.exec(`RELEASE SAVEPOINT ${safeName};`);
        return res;
      } catch (err) {
        try { db.exec(`ROLLBACK TO SAVEPOINT ${safeName};`); } catch {}
        try { db.exec(`RELEASE SAVEPOINT ${safeName};`); } catch {}
        throw err;
      }
    },
    close() {
      if (!closed) {
        closed = true;
        db.close();
      }
    },
  };
}

/**
 * 打开独立 v4 Case 台账（overseer-v4.sqlite），装配 15 项公开接口与 close()。
 */
export function openCaseStore({
  dbPath,
  runsDir = null,
  instanceId = null,
  clock = () => Date.now(),
  idGenerator = () => crypto.randomUUID(),
} = {}) {
  if (typeof dbPath !== 'string' || dbPath.trim().length === 0) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'openCaseStore 必须提供 dbPath。');
  }
  const DatabaseSync = loadDatabaseSync();
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const resolvedRunsDir = runsDir
    ? normalizeWinPath(runsDir)
    : dbPath !== ':memory:'
      ? normalizeWinPath(path.join(path.dirname(dbPath), 'runs-v4'))
      : null;

  const db = new DatabaseSync(dbPath);
  ensureCaseSchema(db);

  const ctx = createCaseStoreContext({
    db,
    resolvedRunsDir,
    instanceId,
    clock,
    idGenerator,
  });

  const postsDomain = createPostsDomain(ctx);
  const casesDomain = createCasesDomain(ctx, postsDomain);

  return {
    getRunsDir: () => resolvedRunsDir,
    startCase: casesDomain.startCase,
    controlCase: casesDomain.controlCase,
    reserveRuns: casesDomain.reserveRuns,
    bindWorkspace: casesDomain.bindWorkspace,
    reattachWorkspace: casesDomain.reattachWorkspace,
    getWorkspaceById: casesDomain.getWorkspaceById,
    applyRunEvent: casesDomain.applyRunEvent,
    settleRun: casesDomain.settleRun,
    recordRunPeerActionFailure: casesDomain.recordRunPeerActionFailure,
    commitRunSettlementAndAdvance: casesDomain.commitRunSettlementAndAdvance,
    transitionCaseWaiting: casesDomain.transitionCaseWaiting,
    publishBroadcast: casesDomain.publishBroadcast,
    publishBroadcastAndReserve: casesDomain.publishBroadcastAndReserve,
    recover: casesDomain.recover,
    getCase: casesDomain.getCase,
    getCaseStatus: casesDomain.getCaseStatus,
    getRun: casesDomain.getRun,
    getRequest: casesDomain.getRequest,
    listCases: casesDomain.listCases,
    listRuns: casesDomain.listRuns,
    listBoard: casesDomain.listBoard,
    getBoardDetail: casesDomain.getBoardDetail,
    listProjects: casesDomain.listProjects,
    listWorkspaceHistory: casesDomain.listWorkspaceHistory,
    listWorkspacesForRetention: casesDomain.listWorkspacesForRetention,
    getHealthCounts: casesDomain.getHealthCounts,
    hasActiveRuns: casesDomain.hasActiveRuns,
    listPendingWakes: casesDomain.listPendingWakes,
    clearPendingWake: casesDomain.clearPendingWake,
    reserveStopControl: casesDomain.reserveStopControl,
    finalizeStopControl: casesDomain.finalizeStopControl,
    verifyControlReplayRequest: casesDomain.verifyControlReplayRequest,
    readArtifact: casesDomain.readArtifact,
    refundBudget: casesDomain.refundBudget,
    posts: postsDomain.methods,
    close() {
      ctx.close();
    },
  };
}
