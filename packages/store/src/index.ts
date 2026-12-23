// packages/store/src/index.ts — @ovsr/store 账本层主入口（严格仅动态 await import('node:sqlite')）

import fs from 'node:fs';
import path from 'node:path';
import {
  ContractError,
  ERROR_CODES,
  type PendingWakeEntryPort,
  type SendState,
  type StoreActivityCountsPort,
  type StoreCaseControlPortResult,
  type StorePort,
  type StoreRecoverPortResult,
  type StoreSettlementPortResult,
  type StoreStartCasePortResult,
} from '@ovsr/protocol';
import { realpathSafe } from '@ovsr/platform';
import type { NodeSqliteModuleLike } from './db-types.ts';
import {
  EXPECTED_INDEXES,
  EXPECTED_TABLES,
  STORE_SCHEMA_VERSION,
  initializeAndVerifySchema,
} from './schema.ts';
import {
  markBeforeSendTx,
  markStartedTx,
  markStoppingTx,
  reserveKeysTx,
  startCaseTx,
  updateRunBindingTx,
  type StartCaseInput,
} from './writes-start-run.ts';
import {
  clearPendingWakesTx,
  commitRunSettlementAndAdvanceTx,
  recoverTx,
  type CommitSettlementInput,
} from './writes-settle.ts';
import {
  finalizeStopControlTx,
  releaseRunTx,
  reserveStopControlTx,
  type FinalizeStopInput,
  type ReleaseRunInput,
  type ReleaseRunResult,
  type ReserveStopInput,
  type ReserveStopResult,
} from './writes-control.ts';
import {
  closeCaseTx,
  pauseCaseTx,
  type CloseCaseInput,
  type PauseCaseInput,
} from './writes-case-control.ts';
import {
  getActivityCountsRead,
  listCasesRead,
  listPendingWakesRead,
  listProjectsRead,
  listRunsRead,
  queryCaseDetailRead,
  queryCaseStatusRead,
  queryRequestRead,
  queryRunDetailRead,
  queryRunStatusRead,
  queryWorkspaceRead,
  type CaseDetailView,
  type CaseStatusView,
  type KeysetPage,
  type ListCasesOptions,
  type ListRunsOptions,
  type PostView,
  type ProjectSummaryView,
  type RequestQueryView,
  type RunDetailView,
  type RunStatusView,
  type WorkspaceView,
} from './queries.ts';

export { EXPECTED_INDEXES, EXPECTED_TABLES, STORE_SCHEMA_VERSION };

export type {
  CaseDetailView,
  CaseStatusView,
  CloseCaseInput,
  CommitSettlementInput,
  FinalizeStopInput,
  KeysetPage,
  ListCasesOptions,
  ListRunsOptions,
  PauseCaseInput,
  PostView,
  ProjectSummaryView,
  ReleaseRunInput,
  ReleaseRunResult,
  RequestQueryView,
  ReserveStopInput,
  ReserveStopResult,
  RunDetailView,
  RunStatusView,
  StartCaseInput,
  WorkspaceView,
};

export interface StoreHandle extends StorePort {
  readonly dbPath: string;
  readonly schemaVersion: number;
  ping(): number;
  startCase(input: StartCaseInput): StoreStartCasePortResult;
  reserveKeys(input: {
    readonly runId: string;
    readonly instanceId: string;
    readonly sessionKey?: string;
    readonly memoryKey?: string;
    readonly now?: string;
  }): void;
  updateRunBinding(input: {
    readonly runId: string;
    readonly instanceId: string;
    readonly binding: Readonly<Record<string, unknown>>;
    readonly now?: string;
  }): void;
  markBeforeSend(input: {
    readonly runId: string;
    readonly instanceId: string;
    readonly binding?: Readonly<Record<string, unknown>>;
    readonly turnId?: string;
    readonly now?: string;
  }): { readonly sendState: SendState };
  markStarted(input: {
    readonly runId: string;
    readonly instanceId: string;
    readonly activityText?: string;
    readonly execution?: Readonly<Record<string, unknown>>;
    readonly binding?: Readonly<Record<string, unknown>>;
    readonly now?: string;
  }): void;
  markStopping(input: {
    readonly runId: string;
    readonly instanceId: string;
    readonly reason?: string;
    readonly now?: string;
  }): void;
  commitRunSettlementAndAdvance(input: CommitSettlementInput): StoreSettlementPortResult;
  recover(input: { readonly instanceId: string; readonly now?: string }): StoreRecoverPortResult;
  listPendingWakes(): readonly PendingWakeEntryPort[];
  clearPendingWakes(input: {
    readonly caseId: string;
    readonly wakeKeys?: readonly string[];
    readonly now?: string;
  }): void;
  reserveStopControl(input: ReserveStopInput): ReserveStopResult;
  finalizeStopControl(input: FinalizeStopInput): Readonly<Record<string, unknown>>;
  releaseRun(input: ReleaseRunInput): ReleaseRunResult;
  pauseCase(input: PauseCaseInput): StoreCaseControlPortResult;
  closeCase(input: CloseCaseInput): StoreCaseControlPortResult;
  queryRequest(requestId: string): RequestQueryView | null;
  queryRunStatus(runId: string): RunStatusView | null;
  queryCaseStatus(caseId: string): CaseStatusView | null;
  queryRunDetail(runId: string): RunDetailView | null;
  queryCaseDetail(caseId: string): CaseDetailView | null;
  queryWorkspace(workspaceId: string): WorkspaceView | null;
  listRuns(options?: ListRunsOptions): KeysetPage<RunStatusView>;
  listCases(options?: ListCasesOptions): KeysetPage<CaseStatusView>;
  listProjects(): readonly ProjectSummaryView[];
  getActivityCounts(): StoreActivityCountsPort;
  close(): void;
}

/**
 * 按需动态加载 node:sqlite 并打开/核验 overseer-v4.sqlite（user_version = 5）。
 * 严格禁止顶层静态 import 或同步 require('node:sqlite')。
 */
export async function openStore(dbPath: string): Promise<StoreHandle> {
  const normalizedPath = dbPath === ':memory:' ? ':memory:' : realpathSafe(dbPath);
  if (normalizedPath !== ':memory:') {
    fs.mkdirSync(path.dirname(normalizedPath), { recursive: true });
  }

  let sqliteMod: NodeSqliteModuleLike;
  try {
    sqliteMod = (await import('node:sqlite')) as unknown as NodeSqliteModuleLike;
  } catch (cause) {
    throw new ContractError(
      ERROR_CODES.INTERNAL_ERROR,
      '当前 Node.js 运行时不支持 node:sqlite（需 Node >=22.13.0）。',
      { cause },
    );
  }

  const db = new sqliteMod.DatabaseSync(normalizedPath);
  try {
    initializeAndVerifySchema(db);
  } catch (err) {
    try {
      db.close();
    } catch {
      // 忽略关闭错误
    }
    throw err;
  }

  return {
    dbPath: normalizedPath,
    schemaVersion: STORE_SCHEMA_VERSION,
    ping(): number {
      const row = db.prepare('SELECT 1 AS ok').get() as { ok?: number } | undefined;
      return row?.ok === 1 ? 1 : 0;
    },
    startCase(input: StartCaseInput): StoreStartCasePortResult {
      return startCaseTx(db, input);
    },
    reserveKeys(input) {
      reserveKeysTx(db, input);
    },
    updateRunBinding(input) {
      updateRunBindingTx(db, input);
    },
    markBeforeSend(input) {
      return markBeforeSendTx(db, input);
    },
    markStarted(input) {
      markStartedTx(db, input);
    },
    markStopping(input) {
      markStoppingTx(db, input);
    },
    commitRunSettlementAndAdvance(input: CommitSettlementInput): StoreSettlementPortResult {
      return commitRunSettlementAndAdvanceTx(db, input);
    },
    recover(input) {
      return recoverTx(db, input);
    },
    listPendingWakes(): readonly PendingWakeEntryPort[] {
      return listPendingWakesRead(db);
    },
    clearPendingWakes(input) {
      clearPendingWakesTx(db, input);
    },
    reserveStopControl(input: ReserveStopInput): ReserveStopResult {
      return reserveStopControlTx(db, input);
    },
    finalizeStopControl(input: FinalizeStopInput): Readonly<Record<string, unknown>> {
      return finalizeStopControlTx(db, input);
    },
    releaseRun(input: ReleaseRunInput): ReleaseRunResult {
      return releaseRunTx(db, input);
    },
    pauseCase(input: PauseCaseInput): StoreCaseControlPortResult {
      return pauseCaseTx(db, input);
    },
    closeCase(input: CloseCaseInput): StoreCaseControlPortResult {
      return closeCaseTx(db, input);
    },
    queryRequest(requestId: string): RequestQueryView | null {
      return queryRequestRead(db, requestId);
    },
    queryRunStatus(runId: string): RunStatusView | null {
      return queryRunStatusRead(db, runId);
    },
    queryCaseStatus(caseId: string): CaseStatusView | null {
      return queryCaseStatusRead(db, caseId);
    },
    queryRunDetail(runId: string): RunDetailView | null {
      return queryRunDetailRead(db, runId);
    },
    queryCaseDetail(caseId: string): CaseDetailView | null {
      return queryCaseDetailRead(db, caseId);
    },
    queryWorkspace(workspaceId: string): WorkspaceView | null {
      return queryWorkspaceRead(db, workspaceId);
    },
    listRuns(options?: ListRunsOptions): KeysetPage<RunStatusView> {
      return listRunsRead(db, options);
    },
    listCases(options?: ListCasesOptions): KeysetPage<CaseStatusView> {
      return listCasesRead(db, options);
    },
    listProjects(): readonly ProjectSummaryView[] {
      return listProjectsRead(db);
    },
    getActivityCounts(): StoreActivityCountsPort {
      return getActivityCountsRead(db);
    },
    close(): void {
      db.close();
    },
  };
}
