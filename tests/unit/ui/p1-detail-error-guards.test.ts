// tests/unit/ui/p1-detail-error-guards.test.ts — P1-6 详情错误与横幅维度序号隔离回归

import assert from 'node:assert/strict';
import test from 'node:test';
import { createInitialBoardState } from '@ovsr/ui';
import {
  createBoardDetailLoader,
  type BoardControllerContext,
  type ParsedToolResponse,
} from '../../../packages/ui/src/controller-detail.ts';
import { makeCase, makeCaseDetail, makeRun } from '../../support/ui-fixtures.ts';

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

test('P1-6：并发 loadCaseDetail 失败不被后发 loadRunDetail 吞没；早发成功晚到不得清空后发报错横幅', async () => {
  const state = createInitialBoardState();
  state.hasServerTools = true;
  state.selected = { kind: 'case', id: 'c1' };

  const caseDef = deferred<ParsedToolResponse<unknown>>();
  const runDef = deferred<ParsedToolResponse<unknown>>();

  let toolImpl: BoardControllerContext['callBoardTool'] = (_name, args) => {
    if (args['caseId']) return caseDef.promise as Promise<ParsedToolResponse<never>>;
    return runDef.promise as Promise<ParsedToolResponse<never>>;
  };

  const ctx: BoardControllerContext = {
    app: {} as BoardControllerContext['app'],
    state,
    isDisposed: () => false,
    commitState: () => {},
    callBoardTool: (name, args) => toolImpl(name, args),
  };

  const loader = createBoardDetailLoader(ctx);

  // 先发起 Case(seq=1)，再并发发起 Run(seq=2)
  const pCase = loader.loadCaseDetail('c1');
  const pRun = loader.loadRunDetail('r1');

  // Case(seq=1) 失败：虽然 detailReqSeq=2，仍须写入选中 Case 的 detailError（不覆盖顶栏横幅）
  caseDef.resolve({ ok: false, errorCode: 'INTERNAL', errorMessage: 'case boom' });
  await pCase;
  assert.equal(state.detailError, '加载协作详情失败：case boom');
  assert.equal(state.errorBanner, null);

  // 切换到 Case c2 失败的场景：早发 Run(seq=1) 成功晚到不得清空后发 Case(seq=2) 横幅
  const oldRunDef = deferred<ParsedToolResponse<unknown>>();
  const newCaseDef = deferred<ParsedToolResponse<unknown>>();
  toolImpl = (_name, args) => {
    if (args['runId'] === 'r-old') return oldRunDef.promise as Promise<ParsedToolResponse<never>>;
    return newCaseDef.promise as Promise<ParsedToolResponse<never>>;
  };
  runDef.resolve({
    ok: true,
    data: { ...makeRun({ runId: 'r1', caseId: 'c1' }), binding: {}, input: {}, result: {} },
  });
  await pRun;

  state.selected = { kind: 'case', id: 'c2' };
  const pOldRun = loader.loadRunDetail('r-old');
  const pNewCase = loader.loadCaseDetail('c2');

  newCaseDef.resolve({ ok: false, errorCode: 'INTERNAL', errorMessage: 'c2 failed' });
  await pNewCase;
  assert.equal(state.errorBanner, '加载协作详情失败：c2 failed');

  oldRunDef.resolve({
    ok: true,
    data: {
      ...makeRun({ runId: 'r-old', caseId: 'c1' }),
      ...makeCaseDetail(makeCase({ caseId: 'c1' })),
    },
  });
  await pOldRun;
  assert.equal(state.errorBanner, '加载协作详情失败：c2 failed');

  // 原始故障场景：选中 Run r2，并发拉取 Run r2(seq) 与父 Case c2(seq+1)，r2 失败仍须写入 detailError（不覆盖顶栏横幅）
  state.selected = { kind: 'run', id: 'r2' };
  state.detailError = null;
  state.errorBanner = null;
  const r2Def = deferred<ParsedToolResponse<unknown>>();
  const c2Def = deferred<ParsedToolResponse<unknown>>();
  toolImpl = (_name, args) => {
    if (args['runId'] === 'r2') return r2Def.promise as Promise<ParsedToolResponse<never>>;
    return c2Def.promise as Promise<ParsedToolResponse<never>>;
  };
  const pR2 = loader.loadRunDetail('r2');
  const pC2 = loader.loadCaseDetail('c2');
  r2Def.resolve({ ok: false, errorCode: 'INTERNAL', errorMessage: 'r2 boom' });
  await pR2;
  assert.equal(state.detailError, '加载运行详情失败：r2 boom');
  assert.equal(state.errorBanner, null);
  c2Def.resolve({ ok: false, errorCode: 'INTERNAL', errorMessage: 'c2 boom' });
  await pC2;

  // 同 Case 竞态窗口：旧请求内层返回后、外层 await 恢复前若同 Case 发起新请求，旧失败不得写入 detailError 或 errorBanner
  state.selected = { kind: 'case', id: 'c3' };
  state.detailError = null;
  state.errorBanner = null;
  const oldC3Def = deferred<ParsedToolResponse<unknown>>();
  const newC3Def = deferred<ParsedToolResponse<unknown>>();
  let c3Calls = 0;
  let firedNewC3: Promise<unknown> | null = null;
  toolImpl = (_name, args) => {
    if (args['caseId'] === 'c3') {
      c3Calls += 1;
      if (c3Calls === 1) return oldC3Def.promise as Promise<ParsedToolResponse<never>>;
      return newC3Def.promise as Promise<ParsedToolResponse<never>>;
    }
    return newC3Def.promise as Promise<ParsedToolResponse<never>>;
  };
  const pOldC3 = loader.loadCaseDetail('c3');
  oldC3Def.resolve({ ok: false, errorCode: 'INTERNAL', errorMessage: 'stale c3 boom' });
  // 在内层 fetchConsistentFullCaseDetail 的 await 之后、外层 await 恢复前的微任务窗口内发起同 Case 新请求
  queueMicrotask(() => {
    firedNewC3 = loader.loadCaseDetail('c3');
  });
  await pOldC3;
  assert.equal(state.detailError, null, '同 Case 新请求发出后旧失败不得写入 detailError');
  assert.equal(state.errorBanner, null, '同 Case 新请求发出后旧失败不得写入 errorBanner');
  newC3Def.resolve({ ok: true, data: makeCaseDetail(makeCase({ caseId: 'c3' })) });
  if (firedNewC3) await firedNewC3;
  assert.equal(state.detailError, null);
});
