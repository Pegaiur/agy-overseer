// tests/integration/v6-w3b-blind-seed-and-guards.test.ts — Wave 3B R1 回归：直连工作区模式互斥、按实体约束 suggestedActions、盲审隔离 seed 与历史 self_only 外部脱敏保护

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  ERROR_CODES,
  buildProtocolExitFact,
  computeProtocolSuggestedActions,
  type DriverStartContextPort,
} from '@ovsr/protocol';
import { createRuntimeLayout } from '@ovsr/platform';
import { DriverRegistry, createFakeDriver } from '@ovsr/drivers';
import { openStore, sanitizeEphemeralBoardRun } from '@ovsr/store';
import { handleOpenScene, planMemberSessionReuse, startSidecar } from '@ovsr/sidecar';
import { checkSalonBlindRunUnlock } from '../../packages/sidecar/src/session-reuse-helpers.ts';
import { callIpc, createR1Harness, makeTempDir, waitUntil } from '../support/v6-w3a-r1-harness.ts';
import { createNonWorkerEnv } from '../support/test-env.ts';

test('W3B-P1-1：Sidecar 直连 dispatch（省略 keep/workerId）与 case(open) 拒绝 isolation/workspace.mode 冲突且零建 Run', async () => {
  const h = createR1Harness('ovsr-w3b-ws-conflict-');
  const sidecar = await startSidecar({
    layout: h.layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    driverRegistry: h.registry,
    env: h.env,
  });
  try {
    // 1. 省略 keep 与 workerId 的直连 dispatch：isolation=worktree 与 workspace.mode=direct 必须拒收
    const conflictDispatch = await callIpc(sidecar, 'dispatch', {
      requestId: 'req-w3b-direct-conflict-1',
      adapter: 'agy-acp',
      purpose: 'implement',
      brief: '修改项目文件',
      projectPath: h.repoDir,
      isolation: 'worktree',
      workspace: { mode: 'direct' },
    });
    assert.equal(conflictDispatch.ok, false);
    assert.equal(conflictDispatch.error?.['code'], ERROR_CODES.INVALID_INPUT);
    assert.equal(conflictDispatch.error?.['reason'], 'conflicting_workspace_mode');
    assert.equal(sidecar.store!.listRuns().items.length, 0, '冲突请求严禁创建任何 Run');

    // 2. 只读直连 dispatch 要求新建 worktree 必须拒收
    const roWorktree = await callIpc(sidecar, 'dispatch', {
      requestId: 'req-w3b-direct-ro-wt',
      adapter: 'agy-acp',
      purpose: 'research',
      brief: '只读调研',
      projectPath: h.repoDir,
      workspace: { mode: 'worktree' },
    });
    assert.equal(roWorktree.ok, false);
    assert.equal(roWorktree.error?.['code'], ERROR_CODES.INVALID_INPUT);
    assert.equal(roWorktree.error?.['reason'], 'worktree_requires_write_access');
    assert.equal(sidecar.store!.listRuns().items.length, 0);

    // 3. 直连 case(open) 同样拒绝 isolation/workspace.mode 冲突、非对象 workspace 与非 reuse 携带 workspaceId，且零建房零占写锁
    const conflictOpen = await callIpc(sidecar, 'case', {
      action: 'open',
      requestId: 'req-w3b-open-conflict-1',
      brief: '冲突建房',
      projectPath: h.repoDir,
      isolation: 'worktree',
      workspace: { mode: 'direct' },
      members: [{ id: 'm1', role: 'advisor', adapter: 'agy-acp' }],
    });
    assert.equal(conflictOpen.ok, false);
    assert.equal(conflictOpen.error?.['code'], ERROR_CODES.INVALID_INPUT);
    assert.equal(conflictOpen.error?.['reason'], 'conflicting_workspace_mode');

    const nonObjWsOpen = await callIpc(sidecar, 'case', {
      action: 'open',
      requestId: 'req-w3b-open-nonobj-ws',
      brief: '非法非对象 workspace 建房',
      projectPath: h.repoDir,
      policy: 'verify_loop',
      workspace: 'worktree',
      members: [
        { id: 'author', role: 'author', adapter: 'agy-acp', purpose: 'implement', access: 'write' },
        { id: 'rev', role: 'reviewer', adapter: 'codex-gpt', purpose: 'review', access: 'read' },
      ],
    });
    assert.equal(nonObjWsOpen.ok, false);
    assert.equal(nonObjWsOpen.error?.['code'], ERROR_CODES.INVALID_INPUT);
    assert.equal(nonObjWsOpen.error?.['reason'], 'invalid_workspace');

    const wsIdNoReuseDispatch = await callIpc(sidecar, 'dispatch', {
      requestId: 'req-w3b-disp-wsid-noreuse',
      adapter: 'agy-acp',
      purpose: 'implement',
      brief: '省略 mode 传 workspaceId 派发',
      projectPath: h.repoDir,
      workspace: { workspaceId: 'ws-iso' },
    });
    assert.equal(wsIdNoReuseDispatch.ok, false);
    assert.equal(wsIdNoReuseDispatch.error?.['code'], ERROR_CODES.INVALID_INPUT);
    assert.equal(wsIdNoReuseDispatch.error?.['reason'], 'workspace_id_requires_reuse');

    const wsIdNoReuseOpen = await callIpc(sidecar, 'case', {
      action: 'open',
      requestId: 'req-w3b-open-wsid-noreuse',
      brief: '省略 mode 传 workspaceId 建房',
      projectPath: h.repoDir,
      workspace: { workspaceId: 'ws-iso' },
      members: [{ id: 'm1', role: 'advisor', adapter: 'agy-acp' }],
    });
    assert.equal(wsIdNoReuseOpen.ok, false);
    assert.equal(wsIdNoReuseOpen.error?.['code'], ERROR_CODES.INVALID_INPUT);
    assert.equal(wsIdNoReuseOpen.error?.['reason'], 'workspace_id_requires_reuse');

    // 无 projectPath、无 sessionRoot 时同样先拦截非法 workspace，不误报 WORKSPACE_REQUIRED
    const wsIdNoPathOpen = await callIpc(sidecar, 'case', {
      action: 'open',
      requestId: 'req-w3b-open-wsid-nopath',
      brief: '省略路径传非法 workspace 建房',
      workspace: { workspaceId: 'ws-iso' },
      members: [{ id: 'm1', role: 'advisor', adapter: 'agy-acp' }],
    });
    assert.equal(wsIdNoPathOpen.ok, false);
    assert.equal(wsIdNoPathOpen.error?.['code'], ERROR_CODES.INVALID_INPUT);
    assert.equal(wsIdNoPathOpen.error?.['reason'], 'workspace_id_requires_reuse');

    assert.equal(sidecar.store!.listCases().items.length, 0);
    assert.equal(sidecar.store!.listRuns().items.length, 0);
    assert.equal(sidecar.store!.listBoardWorkspaces().filter((w) => w.writerRunId !== null).length, 0);
  } finally {
    await sidecar.close();
    fs.rmSync(h.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('W3B-P2-1：suggestedActions 按实体类型（room / worker / legacy_v5）约束，绝不推荐不可执行动作', () => {
  const unverifiedFact = buildProtocolExitFact({
    class: 'needs_ruling',
    reason: 'write_delivery_unverified',
    anchor: { stage: 'implement' },
  });
  const unknownFact = buildProtocolExitFact({
    class: 'fault',
    reason: 'rework_unknown',
    anchor: { stage: 'rework' },
  });

  // V6 Room 保持完整 step:* 与 close/release 能力
  assert.deepEqual(
    [...computeProtocolSuggestedActions({ exit: unverifiedFact, caseState: 'waiting', entityKind: 'room' })],
    ['step:retry', 'close'],
  );
  assert.deepEqual(
    [
      ...computeProtocolSuggestedActions({
        exit: unknownFact,
        caseState: 'waiting',
        unresolvedRunIds: ['run-u1'],
        entityKind: 'room',
      }),
    ],
    ['release', 'step', 'close'],
  );

  // V6 Worker 严禁出现 step:* 与 close，仅在存在未释放 Run 时返回 release
  assert.deepEqual(
    [...computeProtocolSuggestedActions({ exit: unverifiedFact, caseState: 'waiting', entityKind: 'worker' })],
    [],
  );
  assert.deepEqual(
    [
      ...computeProtocolSuggestedActions({
        exit: unknownFact,
        caseState: 'waiting',
        unresolvedRunIds: ['run-u1'],
        entityKind: 'worker',
      }),
    ],
    ['release'],
  );

  // 历史 V5 Case 严禁推荐被拒收的 step，仅保留可执行的 release / close
  assert.deepEqual(
    [
      ...computeProtocolSuggestedActions({
        exit: unknownFact,
        caseState: 'waiting',
        unresolvedRunIds: ['run-u1'],
        entityKind: 'legacy_v5',
      }),
    ],
    ['release', 'close'],
  );
  assert.deepEqual(
    [...computeProtocolSuggestedActions({ exit: unverifiedFact, caseState: 'waiting', entityKind: 'legacy_v5' })],
    ['close'],
  );
  assert.deepEqual(
    [
      ...computeProtocolSuggestedActions({
        exit: unknownFact,
        caseState: 'closed',
        unresolvedRunIds: ['run-u1'],
        entityKind: 'legacy_v5',
      }),
    ],
    ['release'],
  );
});

test('W3B-P2-2：V6 隔离盲审 seed（AGY+Codex）与历史 V5 self_only 存量行的外部绑定/证据脱敏、threadId 空查与 reconcile 拒收', async () => {
  const dir = makeTempDir('ovsr-w3b-blind-seed-');
  const repoDir = path.join(dir, 'repo');
  const pluginDataDir = path.join(dir, 'data');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(pluginDataDir, { recursive: true });
  const env = createNonWorkerEnv();
  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: dir,
    pluginDataDir,
    tempDir: path.join(dir, 'tmp'),
    env,
  });

  const observedStarts = new Map<string, DriverStartContextPort>();
  const agyFake = createFakeDriver({
    id: 'agy-acp',
    defaultScript: { autoSettle: false },
    onStart: (ctrl, ctx) => {
      observedStarts.set(ctx.runId, ctx);
      ctrl.complete({
        summary: 'agy 盲审完成',
        reportText: 'AGY 盲审独立意见\n```json\n{"action":"complete","outcome":"approve"}\n```',
        bindingPatch: {
          geminiDir: 'C:/tmp/secret-blind-agy-dir',
          sessionId: 'agy-blind-sess-secret',
          acpSessionId: 'agy-blind-acp-secret',
        },
      });
    },
  });
  const codexFake = createFakeDriver({
    id: 'codex-gpt',
    defaultScript: { autoSettle: false },
    onStart: (ctrl, ctx) => {
      observedStarts.set(ctx.runId, ctx);
      const isPersistVisible = ctx.brief?.includes('持久非盲可见回归') === true;
      const tid = isPersistVisible ? 'thr-codex-persist-visible-1' : 'thr-codex-blind-seed-99';
      const evidence: readonly unknown[] = isPersistVisible
        ? [
            { kind: 'codex_thread', uri: `codex://threads/${tid}` },
            { kind: 'worktree', uri: 'file:///persist-wt' },
            'artifact:report.md',
          ]
        : [
            { kind: 'codex_thread', uri: `codex://threads/${tid}` },
            `codex://threads/${tid}`,
            { kind: 'workspace', uri: `codex://threads/${tid}` },
            { kind: 'codex_thread', label: 'Codex 线程' },
            `  CODEX://THREADS/${tid}`,
            { kind: 'other', uri: ` CODEX://THREADS/${tid}` },
            { kind: 'worktree', uri: 'file:///repo/wt' },
            { kind: 'workspace', path: repoDir },
            'artifact:report.md',
            { kind: 'after', label: 'after.png' },
          ];
      ctrl.settle({
        status: 'completed',
        summary: isPersistVisible ? 'codex 持久非盲完成' : 'codex 盲审完成',
        reportText: `${isPersistVisible ? 'Codex 持久非盲意见' : 'Codex 盲审独立意见'}\n\`\`\`json\n{"action":"complete","outcome":"approve"}\n\`\`\``,
        endTurnReceived: true,
        bindingPatch: {
          threadId: tid,
          turnId: isPersistVisible ? 'turn-persist-1' : 'turn-blind-99',
        },
        result: {
          summary: isPersistVisible ? 'codex 持久非盲完成' : 'codex 盲审完成',
          threadId: tid,
          evidence,
        },
      });
    },
  });
  const registry = new DriverRegistry().registerAdapter(agyFake).registerAdapter(codexFake);

  const sidecar = await startSidecar({
    layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    driverRegistry: registry,
    env,
  });
  try {
    // 1. V6 case(open, blind: true)：AGY 与 Codex 正式独立盲审均在入库即固化临时隔离（isolatedBlind:true）；外部全视图脱敏
    const openedConsult = await callIpc(sidecar, 'case', {
      action: 'open',
      requestId: 'req-w3b-blind-consult',
      brief: '敏感项目代号-绝密盲审简报',
      projectPath: repoDir,
      blind: true,
      members: [
        { id: 'rev-agy', role: 'reviewer', adapter: 'agy-acp', purpose: 'review' },
        { id: 'rev-codex', role: 'reviewer', adapter: 'codex-gpt', purpose: 'review' },
      ],
    });
    assert.equal(openedConsult.ok, true, JSON.stringify(openedConsult));
    const consultCaseId = openedConsult.data!['caseId'] as string;
    await waitUntil(() => sidecar.store!.queryCaseStatus(consultCaseId)?.state === 'waiting');

    const consultRunsInternal = sidecar.store!.queryCaseDetail(consultCaseId, { viewer: 'internal_gather' })!.runs;
    const agyRun = consultRunsInternal.find((r) => r.memberId === 'rev-agy')!;
    const codexRun = consultRunsInternal.find((r) => r.memberId === 'rev-codex')!;

    // 核验实际驱动启动参数
    const agyStart = observedStarts.get(agyRun.runId)!;
    const codexStart = observedStarts.get(codexRun.runId)!;
    assert.equal(agyStart.keepSessionDir, false, 'AGY 首次正式盲审应临时隔离不建持久目录');
    assert.equal(codexStart.ephemeral, true, 'Codex 首次正式盲审应走 ephemeral:true 临时隔离');
    assert.ok(
      !String(codexStart.threadTitle ?? '').includes('绝密盲审简报'),
      'Codex 盲审线程标题严禁泄露 brief',
    );

    // 内部核实 AGY 与 Codex 均真实落盘 isolatedBlind === true（零 isolatedBlindSeed），Codex 为 forced_independent_consult 临时轮，外部 reconcile 报 reconcile_ephemeral_unsupported
    const agyInternal = sidecar.store!.queryRunDetail(agyRun.runId, 'internal_gather')!;
    const codexInternal = sidecar.store!.queryRunDetail(codexRun.runId, 'internal_gather')!;
    assert.equal(agyInternal.binding['isolatedBlind'], true);
    assert.equal(agyInternal.binding['isolatedBlindSeed'], undefined);
    assert.equal(agyInternal.binding['sessionMode'], 'ephemeral');
    assert.equal(agyInternal.input['ephemeral'], undefined, '非 Codex 盲审绝不写 input.ephemeral');
    assert.equal(codexInternal.binding['isolatedBlind'], true);
    assert.equal(codexInternal.binding['isolatedBlindSeed'], undefined);
    assert.equal(codexInternal.binding['sessionMode'], 'ephemeral');
    assert.equal(codexInternal.binding['ephemeralReason'], 'forced_independent_consult');
    assert.equal(codexInternal.input['ephemeral'], true);
    assert.throws(
      () => sidecar.store!.queryReconcileTarget(codexRun.runId),
      (err: unknown) =>
        Boolean(
          err &&
            typeof err === 'object' &&
            (err as { code?: string; reason?: string }).code === ERROR_CODES.UNSUPPORTED &&
            (err as { reason?: string }).reason === 'reconcile_ephemeral_unsupported',
        ),
    );

    const expectedNonCodexEvidence: readonly unknown[] = [
      { kind: 'worktree', uri: 'file:///repo/wt' },
      { kind: 'workspace', path: repoDir },
      'artifact:report.md',
      { kind: 'after', label: 'after.png' },
    ];
    // 内部原始库值完整保留对象态与字符串态 codex_thread 证据及 threadId
    assert.equal(codexInternal.result?.['threadId'], 'thr-codex-blind-seed-99');
    assert.equal((codexInternal.result?.['evidence'] as readonly unknown[]).length, 10);

    // 外部 Run 详情、IPC query(detail)、Nested Case Run、Board Run/Case 详情与 board_list 均必须剥离全部内部会话/线程锚点及 Codex 线程证据
    for (const targetRunId of [agyRun.runId, codexRun.runId]) {
      const extRun = sidecar.store!.queryRunDetail(targetRunId, 'external')!;
      assert.equal(extRun.binding['geminiDir'], undefined);
      assert.equal(extRun.binding['sessionId'], undefined);
      assert.equal(extRun.binding['acpSessionId'], undefined);
      assert.equal(extRun.binding['threadId'], undefined);
      assert.equal(extRun.binding['isolatedBlind'], undefined);
      assert.equal(extRun.binding['isolatedBlindSeed'], undefined);
      assert.equal(extRun.sessionKey, null);

      const boardRun = sidecar.store!.queryBoardRunDetail(targetRunId)!;
      const bBind = (boardRun.binding ?? {}) as Record<string, unknown>;
      assert.equal(bBind['geminiDir'], undefined);
      assert.equal(bBind['sessionId'], undefined);
      assert.equal(bBind['acpSessionId'], undefined);
      assert.equal(bBind['threadId'], undefined);
      assert.equal(bBind['isolatedBlind'], undefined);
      assert.equal(bBind['isolatedBlindSeed'], undefined);
    }

    const codexExtRun = sidecar.store!.queryRunDetail(codexRun.runId, 'external')!;
    assert.equal(codexExtRun.result?.['threadId'], undefined);
    assert.deepEqual(codexExtRun.result?.['evidence'], expectedNonCodexEvidence);
    const codexQueryDetail = await callIpc(sidecar, 'query', {
      view: 'detail',
      runId: codexRun.runId,
    });
    assert.equal(codexQueryDetail.ok, true);
    const qdResult = (codexQueryDetail.data?.['result'] ?? {}) as Record<string, unknown>;
    assert.equal(qdResult['threadId'], undefined);
    assert.deepEqual(qdResult['evidence'], expectedNonCodexEvidence);

    const codexBoardRun = sidecar.store!.queryBoardRunDetail(codexRun.runId)!;
    assert.equal(codexBoardRun.result?.['threadId'], undefined);
    assert.deepEqual(codexBoardRun.result?.['evidence'], expectedNonCodexEvidence);
    assert.equal(codexBoardRun.hasScene, false, '隔离盲审 Codex seed 外部看板不可唤起现场');
    assert.equal(codexBoardRun.canOpenScene, false);

    const codexBoardIpcDetail = await callIpc(sidecar, 'board_detail', { runId: codexRun.runId });
    assert.equal(codexBoardIpcDetail.ok, true);
    assert.deepEqual(
      (codexBoardIpcDetail.data?.['result'] as Record<string, unknown>)['evidence'],
      expectedNonCodexEvidence,
    );
    assert.equal(codexBoardIpcDetail.data?.['hasScene'], false);
    assert.equal(codexBoardIpcDetail.data?.['canOpenScene'], false);

    const boardAllRuns = sidecar.store!.listBoard({ limit: 20 });
    const listedCodexBlind = boardAllRuns.runs.find((r) => r.runId === codexRun.runId)!;
    assert.ok(listedCodexBlind);
    assert.equal(listedCodexBlind.threadId, undefined);
    assert.equal(listedCodexBlind.result?.['threadId'], undefined);
    assert.deepEqual(listedCodexBlind.result?.['evidence'], expectedNonCodexEvidence);
    assert.equal(listedCodexBlind.hasScene, false);
    assert.equal(listedCodexBlind.canOpenScene, false);

    // 正常 Codex 临时盲审唤起 open_scene 必须先命中 ephemeral_run_no_scene，且 board_list(threadId) 不得侧信道命中
    let openTargetCalls = 0;
    await assert.rejects(
      () =>
        handleOpenScene({
          input: { runId: codexRun.runId },
          store: sidecar.store!,
          openTarget: () => {
            openTargetCalls += 1;
            return { opened: true };
          },
        }),
      (err: unknown) =>
        Boolean(
          err &&
            typeof err === 'object' &&
            (err as { code?: string; reason?: string }).code === ERROR_CODES.UNSUPPORTED &&
            (err as { reason?: string }).reason === 'ephemeral_run_no_scene',
        ),
    );
    assert.equal(openTargetCalls, 0, '临时隔离盲审 Codex 轮严禁触发 openTarget');

    const boardByBlindThread = sidecar.store!.listBoard({
      threadId: 'thr-codex-blind-seed-99',
    });
    assert.deepEqual(boardByBlindThread.runs, [], '看板 threadId 筛选严禁命中隔离盲审 seed');
    assert.equal(boardByBlindThread.totalRunCount, 0);
    assert.equal(boardByBlindThread.activeRunCount, 0);
    assert.equal(boardByBlindThread.unresolvedUnknownCount, 0);

    const extCaseDetail = await callIpc(sidecar, 'query', {
      view: 'case_detail',
      caseId: consultCaseId,
    });
    assert.equal(extCaseDetail.ok, true);
    const nestedRuns = (extCaseDetail.data?.['runs'] ?? []) as ReadonlyArray<Record<string, unknown>>;
    for (const r of nestedRuns) {
      const rb = (r['binding'] ?? {}) as Record<string, unknown>;
      assert.equal(rb['geminiDir'], undefined);
      assert.equal(rb['sessionId'], undefined);
      assert.equal(rb['acpSessionId'], undefined);
      assert.equal(rb['threadId'], undefined);
      assert.equal(rb['isolatedBlind'], undefined);
      assert.equal(rb['isolatedBlindSeed'], undefined);
    }

    const boardCaseDetail = sidecar.store!.queryBoardCaseDetail(consultCaseId)!;
    for (const r of boardCaseDetail.runs) {
      const rb = (r.binding ?? {}) as Record<string, unknown>;
      assert.equal(rb['geminiDir'], undefined);
      assert.equal(rb['threadId'], undefined);
      assert.equal(rb['isolatedBlind'], undefined);
      assert.equal(rb['isolatedBlindSeed'], undefined);
    }

    // 外部按内部 threadId 查询必须返回空集（严格断言 data.runs === []，绝不读错误字段假阳性）
    const byThread = await callIpc(sidecar, 'query', {
      view: 'list',
      threadId: 'thr-codex-blind-seed-99',
    });
    assert.equal(byThread.ok, true);
    assert.deepEqual(byThread.data?.['runs'], []);

    // 1b. 反侧回归：持久非盲 Codex 运行外部视图完整保留 codex_thread 证据、threadId 与可唤起现场语义
    const openedPersist = await callIpc(sidecar, 'dispatch', {
      requestId: 'req-w3b-persist-visible-codex',
      adapter: 'codex-gpt',
      purpose: 'consult',
      keep: true,
      brief: '持久非盲可见回归',
      projectPath: repoDir,
    });
    assert.equal(openedPersist.ok, true, JSON.stringify(openedPersist));
    const persistRunId = openedPersist.data!['runId'] as string;
    await waitUntil(() => sidecar.store!.queryRunStatus(persistRunId)?.status === 'completed');

    const expectedPersistEvidence: readonly unknown[] = [
      { kind: 'codex_thread', uri: 'codex://threads/thr-codex-persist-visible-1' },
      { kind: 'worktree', uri: 'file:///persist-wt' },
      'artifact:report.md',
    ];
    const persistQueryDetail = await callIpc(sidecar, 'query', {
      view: 'detail',
      runId: persistRunId,
    });
    assert.equal(persistQueryDetail.ok, true);
    assert.equal(
      (persistQueryDetail.data?.['binding'] as Record<string, unknown>)['threadId'],
      'thr-codex-persist-visible-1',
    );
    assert.equal(
      (persistQueryDetail.data?.['result'] as Record<string, unknown>)['threadId'],
      'thr-codex-persist-visible-1',
    );
    assert.deepEqual(
      (persistQueryDetail.data?.['result'] as Record<string, unknown>)['evidence'],
      expectedPersistEvidence,
    );
    const persistBoardRun = sidecar.store!.queryBoardRunDetail(persistRunId)!;
    assert.equal(persistBoardRun.threadId, 'thr-codex-persist-visible-1');
    assert.deepEqual(persistBoardRun.result?.['evidence'], expectedPersistEvidence);
    assert.equal(persistBoardRun.hasScene, true);
    assert.equal(persistBoardRun.canOpenScene, true);

    const persistByQueryList = await callIpc(sidecar, 'query', {
      view: 'list',
      threadId: 'thr-codex-persist-visible-1',
    });
    assert.equal(persistByQueryList.ok, true);
    assert.equal((persistByQueryList.data?.['runs'] as readonly unknown[]).length, 1);
    const persistByBoardList = sidecar.store!.listBoard({
      threadId: 'thr-codex-persist-visible-1',
    });
    assert.equal(persistByBoardList.runs.length, 1);
    assert.equal(persistByBoardList.totalRunCount, 1);

    const openedTargets: Array<{ readonly kind: string; readonly target: string }> = [];
    const persistScene = await handleOpenScene({
      input: { runId: persistRunId },
      store: sidecar.store!,
      openTarget: (req) => {
        openedTargets.push(req);
        return { opened: true };
      },
    });
    assert.equal(persistScene.scene.opened, true);
    assert.deepEqual(openedTargets, [
      { kind: 'codex_thread', target: 'codex://threads/thr-codex-persist-visible-1' },
    ]);

    // 2. 合成历史 V5 self_only 持久 Codex 盲审链、临时轮（ephemeral:true）与未绑定非盲 Codex 运行
    const rawDb = new DatabaseSync(layout.dbPath);
    try {
      const now = new Date().toISOString();
      rawDb
        .prepare(
          `INSERT INTO cases (
             id, template, project_id, project_root, title, brief,
             config_json, members_json, state, reason, revision, segment, remaining_runs,
             return_holds_json, current_v, current_q, created_at, updated_at
           ) VALUES (?, 'consult', 'proj-leg-self-only', ?, 'Legacy SelfOnly', 'brief', '{}', '[]', 'waiting', 'consult_gathered', 2, 1, 2, '{}', 0, 0, ?, ?)`,
        )
        .run('case-leg-self-only-1', repoDir, now, now);
      rawDb
        .prepare(
          `INSERT INTO runs (
             id, case_id, segment, trigger_post_id, member_id, adapter, purpose, access,
             instance_id, status, reason, send_state, turn_id, activity_text,
             workspace_id, session_key, memory_key, input_json, execution_json, binding_json, result_json,
             created_at, updated_at, ended_at, released_at
           ) VALUES (
             'run-leg-self-only-1', 'case-leg-self-only-1', 1, NULL, 'r1', 'codex-gpt', 'review', 'read',
             'inst-leg', 'completed', 'end_turn', 'bound', 'turn-leg-1', '已完成',
             NULL, 'codex-thread:thr-leg-self-only-7', NULL,
             '{"historyScope":"self_only","threadId":"thr-leg-self-only-7"}',
             '{}',
             '{"threadId":"thr-leg-self-only-7","turnId":"turn-leg-1","sessionId":"sess-leg-7"}',
             '{"summary":"ok","threadId":"thr-leg-self-only-7","evidence":[{"kind":"codex_thread","uri":"codex://threads/thr-leg-self-only-7"},"codex://threads/thr-leg-self-only-7",{"kind":"worktree","uri":"file:///leg-wt"},"artifact:report.md"]}',
             ?, ?, ?, ?
           )`,
        )
        .run(now, now, now, now);
      rawDb
        .prepare(
          `INSERT INTO runs (
             id, case_id, segment, trigger_post_id, member_id, adapter, purpose, access,
             instance_id, status, reason, send_state, turn_id, activity_text,
             workspace_id, session_key, memory_key, input_json, execution_json, binding_json, result_json,
             created_at, updated_at, ended_at, released_at
           ) VALUES (
             'run-ephem-codex-ev-1', 'case-leg-self-only-1', 1, NULL, 'r2', 'codex-gpt', 'review', 'read',
             'inst-leg', 'completed', 'end_turn', 'bound', 'turn-eph-1', '已完成',
             NULL, 'codex-thread:thr-ephem-codex-ev-1', NULL,
             '{"ephemeral":true,"threadId":"thr-ephem-codex-ev-1"}',
             '{}',
             '{"ephemeral":true,"threadId":"thr-ephem-codex-ev-1","turnId":"turn-eph-1"}',
             '{"summary":"eph","threadId":"thr-ephem-codex-ev-1","evidence":[{"kind":"codex_thread","uri":"codex://threads/thr-ephem-codex-ev-1"},"codex://threads/thr-ephem-codex-ev-1",{"kind":"workspace","uri":"file:///eph-ws"},"artifact:eph.md"]}',
             ?, ?, ?, ?
           )`,
        )
        .run(now, now, now, now);
      rawDb
        .prepare(
          `INSERT INTO runs (
             id, case_id, segment, trigger_post_id, member_id, adapter, purpose, access,
             instance_id, status, reason, send_state, turn_id, activity_text,
             workspace_id, session_key, memory_key, input_json, execution_json, binding_json, result_json,
             created_at, updated_at, ended_at, released_at
           ) VALUES (
             'run-unbound-codex-1', 'case-leg-self-only-1', 1, NULL, 'r3', 'codex-gpt', 'consult', 'read',
             'inst-leg', 'completed', 'end_turn', 'none', NULL, '已完成',
             NULL, NULL, NULL,
             '{}',
             '{}',
             '{}',
             '{"summary":"unbound"}',
             ?, ?, ?, ?
           )`,
        )
        .run(now, now, now, now);
    } finally {
      rawDb.close();
    }

    const legStore = await openStore(layout.dbPath);
    try {
      const legExt = legStore.queryRunDetail('run-leg-self-only-1', 'external')!;
      assert.equal(legExt.binding['threadId'], undefined);
      assert.equal(legExt.binding['sessionId'], undefined);
      assert.equal(legExt.binding['isolatedBlindSeed'], undefined);
      assert.equal(legExt.sessionKey, null);
      assert.equal(legExt.input['threadId'], undefined);
      assert.equal(legExt.result?.['threadId'], undefined);
      const legEv = (legExt.result?.['evidence'] ?? []) as readonly unknown[];
      assert.deepEqual(
        legEv,
        [{ kind: 'worktree', uri: 'file:///leg-wt' }, 'artifact:report.md'],
        '外部证据必须剥离对象态与字符串态 codex://threads/ 内部证据且保留有效产物证据',
      );
      const legInternal = legStore.queryRunDetail('run-leg-self-only-1', 'internal_gather')!;
      assert.equal(legInternal.result?.['threadId'], 'thr-leg-self-only-7');
      assert.equal((legInternal.result?.['evidence'] as readonly unknown[]).length, 4);

      const legBoard = legStore.queryBoardRunDetail('run-leg-self-only-1')!;
      const legBoardBind = (legBoard.binding ?? {}) as Record<string, unknown>;
      assert.equal(legBoardBind['threadId'], undefined);
      assert.equal(legBoardBind['sessionId'], undefined);
      assert.equal(legBoardBind['isolatedBlindSeed'], undefined);
      assert.deepEqual(legBoard.result?.['evidence'], [
        { kind: 'worktree', uri: 'file:///leg-wt' },
        'artifact:report.md',
      ]);
      assert.equal(legBoard.hasScene, false);
      assert.equal(legBoard.canOpenScene, false);

      const legList = await callIpc(sidecar, 'query', {
        view: 'list',
        threadId: 'thr-leg-self-only-7',
      });
      assert.equal(legList.ok, true);
      assert.deepEqual(legList.data?.['runs'], []);
      const legBoardList = legStore.listBoard({ threadId: 'thr-leg-self-only-7' });
      assert.deepEqual(legBoardList.runs, []);
      assert.equal(legBoardList.totalRunCount, 0);

      // 临时轮外部视图同步剥离对象态与字符串态 codex_thread 证据且保留原始库值
      const ephExt = legStore.queryRunDetail('run-ephem-codex-ev-1', 'external')!;
      assert.equal(ephExt.result?.['threadId'], undefined);
      assert.deepEqual(ephExt.result?.['evidence'], [
        { kind: 'workspace', uri: 'file:///eph-ws' },
        'artifact:eph.md',
      ]);
      const ephBoard = legStore.queryBoardRunDetail('run-ephem-codex-ev-1')!;
      assert.equal(ephBoard.ephemeral, true);
      assert.equal(ephBoard.result?.['threadId'], undefined);
      assert.deepEqual(ephBoard.result?.['evidence'], [
        { kind: 'workspace', uri: 'file:///eph-ws' },
        'artifact:eph.md',
      ]);
      assert.equal(ephBoard.hasScene, false);
      assert.equal(ephBoard.canOpenScene, false);
      const ephInternal = legStore.queryRunDetail('run-ephem-codex-ev-1', 'internal_gather')!;
      assert.equal((ephInternal.result?.['evidence'] as readonly unknown[]).length, 4);

      // 直接调用 sanitizeEphemeralBoardRun 也必须清洗内联 result
      const directSanitized = sanitizeEphemeralBoardRun(
        {
          id: 'run-direct-eph',
          binding: { threadId: 'thr-direct-1' },
          result: {
            threadId: 'thr-direct-1',
            evidence: [
              { kind: 'codex_thread', uri: 'codex://threads/thr-direct-1' },
              'codex://threads/thr-direct-1',
              { kind: 'worktree', uri: 'file:///direct-wt' },
            ],
          },
          hasScene: true,
          canOpenScene: true,
        },
        true,
      );
      assert.equal(directSanitized.hasScene, false);
      assert.equal(directSanitized.canOpenScene, false);
      assert.deepEqual(directSanitized.result, {
        evidence: [{ kind: 'worktree', uri: 'file:///direct-wt' }],
      });

      // 未绑定持久 threadId 的非盲 Codex 运行不可误报 hasScene / canOpenScene
      const unboundBoard = legStore.queryBoardRunDetail('run-unbound-codex-1')!;
      assert.equal(unboundBoard.hasScene, false);
      assert.equal(unboundBoard.canOpenScene, false);

      assert.throws(
        () => legStore.queryReconcileTarget('run-leg-self-only-1'),
        (err: unknown) =>
          Boolean(
            err &&
              typeof err === 'object' &&
              (err as { code?: string; reason?: string }).code === ERROR_CODES.UNSUPPORTED &&
              (err as { reason?: string }).reason === 'reconcile_isolated_blind_unsupported',
          ),
      );
    } finally {
      legStore.close();
    }

    // 3. 回归 ①②③：默认 stepV6Room 预留、Codex 盲审 ephemeral_unsupported 外部 6 出口封堵、历史纯 isolatedBlindSeed（无 self_only）consult/review 兼容
    const regDb = new DatabaseSync(layout.dbPath);
    try {
      const now = new Date().toISOString();
      regDb
        .prepare(
          `INSERT INTO cases (
             id, template, project_id, project_root, title, brief,
             config_json, members_json, state, reason, revision, segment, remaining_runs,
             return_holds_json, current_v, current_q, created_at, updated_at
           ) VALUES (?, 'consult', 'proj-leg-seed-only', ?, 'SeedOnly Cases', 'brief', '{"independentReview":true}', '[]', 'waiting', 'consult_gathered', 2, 1, 4, '{}', 0, 0, ?, ?)`,
        )
        .run('case-reg-blind-compat', repoDir, now, now);

      // ③ 历史纯 isolatedBlindSeed: true（不含 historyScope: 'self_only'）的 consult 与 review 存量行
      for (const [rid, stage, purpose, tid] of [
        ['run-old-seed-consult', 'consult', 'consult', 'thr-old-seed-consult-1'],
        ['run-old-seed-review', 'review', 'review', 'thr-old-seed-review-1'],
      ] as const) {
        regDb
          .prepare(
            `INSERT INTO runs (
               id, case_id, segment, trigger_post_id, member_id, adapter, purpose, access,
               instance_id, status, reason, send_state, turn_id, activity_text,
               workspace_id, session_key, memory_key, input_json, execution_json, binding_json, result_json,
               created_at, updated_at, ended_at, released_at
             ) VALUES (?, 'case-reg-blind-compat', 1, NULL, ?, 'codex-gpt', ?, 'read',
               'inst-reg', 'completed', 'end_turn', 'bound', 'turn-old-1', '已完成',
               NULL, ?, NULL, ?, '{}', ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            rid,
            stage,
            purpose,
            `codex-thread:${tid}`,
            JSON.stringify({ threadId: tid, turnContext: { stage } }),
            JSON.stringify({ isolatedBlindSeed: true, threadId: tid, turnId: 'turn-old-1', sessionId: `sess-${stage}` }),
            JSON.stringify({
              summary: 'ok',
              threadId: tid,
              evidence: [{ kind: 'codex_thread', uri: `codex://threads/${tid}` }, 'artifact:old.md'],
            }),
            now,
            now,
            now,
            now,
          );
      }
    } finally {
      regDb.close();
    }

    const regStore = await openStore(layout.dbPath);
    try {
      const wsReg = {
        cwd: repoDir,
        checkoutRoot: repoDir,
        checkoutKey: `dir:${repoDir.toLowerCase()}`,
        repoKey: `dir:${repoDir.toLowerCase()}`,
        cwdRel: '.',
        gitState: 'non_git' as const,
      };
      // ② 真实建房 + ephemeral_unsupported bindingPatch 合并路径：内部保留真实失败证据，外部 6 出口全部封堵
      const unsupRoom = regStore.openV6Room({
        requestId: 'req-reg-eph-unsup-open',
        instanceId: 'inst-reg',
        projectId: 'proj-reg-step',
        projectRoot: repoDir,
        frozenCwd: repoDir,
        workspace: wsReg,
        policy: null,
        blind: true,
        brief: 'real ephemeral_unsupported merge path',
        members: [{ id: 'c1', role: 'advisor', adapter: 'codex-gpt', ephemeral: false, threadId: 'thr-declared-unsup' }],
      });
      const unsupRunId = unsupRoom.runIds[0]!;
      regStore.settleRunAndAdvanceWithSavepoint({
        runId: unsupRunId,
        instanceId: 'inst-reg',
        status: 'failed',
        reason: 'ephemeral_unsupported',
        bindingPatch: { ephemeral: false, threadId: 'thr-unsup-leak-1' },
        result: {
          summary: 'ephemeral_unsupported',
          threadId: 'thr-unsup-leak-1',
          evidence: [
            { kind: 'codex_thread', uri: 'codex://threads/thr-unsup-leak-1' },
            'codex://threads/thr-unsup-leak-1',
            { kind: 'workspace', uri: 'file:///ws' },
            'artifact:r.md',
          ],
        },
        planAdvance: () => ({
          transitionToWaiting: {
            exitFact: buildProtocolExitFact({
              class: 'fault',
              reason: 'ephemeral_unsupported',
              anchor: { stage: 'consult' },
            }),
          },
        }),
      });
      const unsupInt = regStore.queryRunDetail(unsupRunId, 'internal_gather')!;
      assert.equal(unsupInt.binding['ephemeral'], false);
      assert.equal(unsupInt.binding['threadId'], 'thr-unsup-leak-1');
      assert.equal(unsupInt.binding['isolatedBlind'], true);
      assert.equal(unsupInt.result?.['threadId'], 'thr-unsup-leak-1');
      assert.equal((unsupInt.result?.['evidence'] as readonly unknown[]).length, 4);

      const unsupExt = regStore.queryRunDetail(unsupRunId, 'external')!;
      assert.equal(unsupExt.binding['threadId'], undefined);
      assert.equal(unsupExt.binding['isolatedBlind'], undefined);
      assert.equal(unsupExt.input['threadId'], undefined);
      assert.equal(unsupExt.result?.['threadId'], undefined);
      assert.deepEqual(unsupExt.result?.['evidence'], [
        { kind: 'workspace', uri: 'file:///ws' },
        'artifact:r.md',
      ]);
      assert.equal(regStore.queryRunStatusView(unsupRunId)?.threadId, undefined);
      assert.deepEqual(regStore.queryListRunsView({ threadId: 'thr-unsup-leak-1' }).runs, []);
      assert.throws(
        () => regStore.queryReconcileTarget(unsupRunId),
        (err: unknown) =>
          err instanceof Object &&
          (err as { code?: string; reason?: string }).code === ERROR_CODES.UNSUPPORTED &&
          (err as { reason?: string }).reason === 'reconcile_isolated_blind_unsupported',
      );
      const unsupBoard = regStore.queryBoardRunDetail(unsupRunId)!;
      assert.equal(unsupBoard.threadId, undefined);
      assert.equal(unsupBoard.hasScene, false);
      assert.equal(unsupBoard.canOpenScene, false);
      assert.equal((unsupBoard.binding as Record<string, unknown>)['isolatedBlind'], undefined);
      assert.deepEqual(regStore.listBoard({ threadId: 'thr-unsup-leak-1' }).runs, []);
      let unsupOpenCalls = 0;
      await assert.rejects(
        () =>
          handleOpenScene({
            input: { runId: unsupRunId },
            store: regStore,
            openTarget: () => {
              unsupOpenCalls += 1;
              return { opened: true };
            },
          }),
        (err: unknown) =>
          err instanceof Object &&
          (err as { code?: string; reason?: string }).code === ERROR_CODES.INVALID_INPUT &&
          (err as { reason?: string }).reason === 'invalid_codex_thread_id',
      );
      assert.equal(unsupOpenCalls, 0);

      // ③ 历史纯 isolatedBlindSeed（无 self_only）consult 与 review 行脱敏、reconcile 拒收与 checkSalonBlindRunUnlock 禁复用
      for (const [rid, tid] of [
        ['run-old-seed-consult', 'thr-old-seed-consult-1'],
        ['run-old-seed-review', 'thr-old-seed-review-1'],
      ] as const) {
        const ext = regStore.queryRunDetail(rid, 'external')!;
        assert.equal(ext.binding['threadId'], undefined, rid);
        assert.equal(ext.binding['sessionId'], undefined, rid);
        assert.equal(ext.binding['isolatedBlindSeed'], undefined, rid);
        assert.equal(ext.sessionKey, null, rid);
        assert.equal(ext.input['threadId'], undefined, rid);
        assert.equal(ext.result?.['threadId'], undefined, rid);
        assert.deepEqual(ext.result?.['evidence'], ['artifact:old.md'], rid);
        assert.deepEqual(regStore.queryListRunsView({ threadId: tid }).runs, [], rid);
        assert.deepEqual(regStore.listBoard({ threadId: tid }).runs, [], rid);
        assert.throws(
          () => regStore.queryReconcileTarget(rid),
          (err: unknown) =>
            err instanceof Object &&
            (err as { code?: string; reason?: string }).code === ERROR_CODES.UNSUPPORTED &&
            (err as { reason?: string }).reason === 'reconcile_isolated_blind_unsupported',
        );
        const intDetail = regStore.queryRunDetail(rid, 'internal_gather')!;
        assert.deepEqual(checkSalonBlindRunUnlock(intDetail, []), {
          unlocked: false,
          reason: 'prior_blind_unpublished',
        });
      }

      // ① 直调 store.stepV6Room()（无 buildReserveInput）：Codex 原 Q 补跑、salon_blind 原 Q 补跑、新开 salon_blind Q2 与 Hermes 盲审 Q2 在 starting 期即固化隔离态

      // 1a. 盲 consult 原 Q 补跑（Codex）与新开 Q2（Hermes）
      const openedBlindStep = regStore.openV6Room({
        requestId: 'req-reg-default-step-consult',
        instanceId: 'inst-reg',
        projectId: 'proj-reg-step',
        projectRoot: repoDir,
        frozenCwd: repoDir,
        workspace: wsReg,
        policy: null,
        blind: true,
        brief: 'default step reserve blind consult',
        members: [
          { id: 'c1', role: 'advisor', adapter: 'codex-gpt' },
          { id: 'h1', role: 'advisor', adapter: 'hermes-acp' },
        ],
      });
      const q1Consult = openedBlindStep.solicitPostId!;
      regStore.settleRunAndAdvanceWithSavepoint({
        runId: openedBlindStep.runIds[1]!,
        instanceId: 'inst-reg',
        status: 'completed',
        reply: { refPostId: q1Consult, payload: { text: 'h1 ok' } },
      });
      const c1Fail = regStore.settleRunAndAdvanceWithSavepoint({
        runId: openedBlindStep.runIds[0]!,
        instanceId: 'inst-reg',
        status: 'failed',
        reason: 'net_err',
        planAdvance: () => ({
          transitionToWaiting: {
            exitFact: buildProtocolExitFact({
              class: 'fault',
              reason: 'partial_failure',
              anchor: { stage: 'consult', solicitPostId: q1Consult },
            }),
          },
        }),
      });
      const retryCodex = regStore.stepV6Room({
        requestId: 'req-reg-default-step-codex-refill',
        caseId: openedBlindStep.caseId,
        expectedRevision: c1Fail.revision,
        instanceId: 'inst-reg',
        next: 'continue',
        targetMembers: ['c1'],
      });
      const retryCodexRun = regStore.queryRunDetail(retryCodex.runIds![0]!, 'internal_gather')!;
      assert.equal(retryCodexRun.status, 'starting');
      assert.equal(retryCodexRun.input['ephemeral'], true);
      assert.equal(retryCodexRun.input['explicitReviewRetry'], true);
      assert.equal(retryCodexRun.binding['sessionMode'], 'ephemeral');
      assert.equal(retryCodexRun.binding['ephemeralReason'], 'forced_independent_consult');
      assert.equal(retryCodexRun.binding['isolatedBlind'], true);
      assert.equal(retryCodexRun.sessionKey, null);

      regStore.settleRunAndAdvanceWithSavepoint({
        runId: retryCodexRun.runId,
        instanceId: 'inst-reg',
        status: 'failed',
        reason: 'net_err_2',
        planAdvance: () => ({
          transitionToWaiting: {
            exitFact: buildProtocolExitFact({
              class: 'fault',
              reason: 'partial_failure',
              anchor: { stage: 'consult', solicitPostId: q1Consult },
            }),
          },
        }),
      });
      const q2HermesStep = regStore.stepV6Room({
        requestId: 'req-reg-default-step-hermes-q2',
        caseId: openedBlindStep.caseId,
        expectedRevision: regStore.queryCaseStatus(openedBlindStep.caseId)!.revision,
        instanceId: 'inst-reg',
        blind: true,
        targetMembers: ['h1'],
      });
      const q2HermesRun = regStore.queryRunDetail(q2HermesStep.runIds![0]!, 'internal_gather')!;
      assert.equal(q2HermesRun.status, 'starting');
      assert.equal(q2HermesRun.input['ephemeral'], undefined);
      assert.equal(q2HermesRun.binding['isolatedBlind'], true);
      assert.equal(q2HermesRun.sessionKey, null);

      // 1b. salon_blind 原 Q 补跑 -> forced_salon_blind_retry；新开 salon_blind Q2（已有持久历史）-> salon_blind_prior_exists
      const openedSalonStep = regStore.openV6Room({
        requestId: 'req-reg-default-step-salon',
        instanceId: 'inst-reg',
        projectId: 'proj-reg-step',
        projectRoot: repoDir,
        frozenCwd: repoDir,
        workspace: wsReg,
        policy: 'round_robin',
        blind: true,
        brief: 'default step reserve salon blind',
        members: [
          { id: 'p1', role: 'peer', adapter: 'codex-gpt' },
          { id: 'p2', role: 'peer', adapter: 'agy-acp' },
        ],
      });
      const q1Salon = openedSalonStep.solicitPostId!;
      const p1Init = regStore.queryRunDetail(openedSalonStep.runIds[0]!, 'internal_gather')!;
      assert.equal(p1Init.binding['isolatedBlind'], undefined, 'salon_blind 正常首轮维持持久 seed');
      assert.equal(p1Init.input['ephemeral'], undefined);
      regStore.settleRunAndAdvanceWithSavepoint({
        runId: openedSalonStep.runIds[1]!,
        instanceId: 'inst-reg',
        status: 'completed',
        reply: { refPostId: q1Salon, payload: { text: 'p2 ok' } },
      });
      const p1Fail = regStore.settleRunAndAdvanceWithSavepoint({
        runId: openedSalonStep.runIds[0]!,
        instanceId: 'inst-reg',
        status: 'failed',
        reason: 'p1_err',
        planAdvance: () => ({
          transitionToWaiting: {
            exitFact: buildProtocolExitFact({
              class: 'fault',
              reason: 'partial_failure',
              anchor: { stage: 'salon_blind', solicitPostId: q1Salon },
            }),
          },
        }),
      });
      const salonRefill = regStore.stepV6Room({
        requestId: 'req-reg-default-step-salon-refill',
        caseId: openedSalonStep.caseId,
        expectedRevision: p1Fail.revision,
        instanceId: 'inst-reg',
        next: 'continue',
        targetMembers: ['p1'],
      });
      const salonRefillRun = regStore.queryRunDetail(salonRefill.runIds![0]!, 'internal_gather')!;
      assert.equal(salonRefillRun.status, 'starting');
      assert.equal(salonRefillRun.input['ephemeral'], true);
      assert.equal(salonRefillRun.input['explicitReviewRetry'], true);
      assert.equal(salonRefillRun.binding['sessionMode'], 'ephemeral');
      assert.equal(salonRefillRun.binding['ephemeralReason'], 'forced_salon_blind_retry');
      assert.equal(salonRefillRun.binding['isolatedBlind'], undefined);

      regStore.settleRunAndAdvanceWithSavepoint({
        runId: salonRefillRun.runId,
        instanceId: 'inst-reg',
        status: 'failed',
        reason: 'p1_err_2',
        planAdvance: () => ({
          transitionToWaiting: {
            exitFact: buildProtocolExitFact({
              class: 'fault',
              reason: 'partial_failure',
              anchor: { stage: 'salon_blind', solicitPostId: q1Salon },
            }),
          },
        }),
      });
      const salonQ2 = regStore.stepV6Room({
        requestId: 'req-reg-default-step-salon-q2',
        caseId: openedSalonStep.caseId,
        expectedRevision: regStore.queryCaseStatus(openedSalonStep.caseId)!.revision,
        instanceId: 'inst-reg',
        blind: true,
      });
      const salonQ2P1 = regStore.queryRunDetail(salonQ2.runIds![0]!, 'internal_gather')!;
      assert.equal(salonQ2P1.status, 'starting');
      assert.equal(salonQ2P1.input['ephemeral'], true);
      assert.equal(salonQ2P1.binding['sessionMode'], 'ephemeral');
      assert.equal(salonQ2P1.binding['ephemeralReason'], 'salon_blind_prior_exists');
      assert.equal(salonQ2P1.binding['isolatedBlind'], undefined);

      // 非阻塞优化回归：launch 重算不得将已固化的 salon_blind_prior_exists / codex_default_ephemeral 覆写为 salon_blind_explicit_ephemeral / run_explicit_ephemeral，而 forcedIsolated 仍须覆盖
      const salonDetailForLaunch = regStore.queryCaseDetailAllPosts(openedSalonStep.caseId, {
        viewer: 'internal_gather',
      })!;
      const salonQ2LaunchPlan = planMemberSessionReuse({
        phase: 'launch',
        store: regStore,
        caseDetail: salonDetailForLaunch,
        runId: salonQ2P1.runId,
        memberId: 'p1',
        adapter: 'codex-gpt',
        access: 'read',
        purpose: 'consult',
        cwd: repoDir,
        runInput: salonQ2P1.input,
      });
      assert.equal(salonQ2LaunchPlan.ephemeral, true);
      assert.equal(salonQ2LaunchPlan.sessionMeta?.['ephemeralReason'], 'salon_blind_prior_exists');

      const defaultEphConsult = regStore.openV6Room({
        requestId: 'req-reg-default-eph-preserve',
        instanceId: 'inst-reg',
        projectId: 'proj-reg-step',
        projectRoot: repoDir,
        frozenCwd: repoDir,
        workspace: wsReg,
        policy: null,
        blind: false,
        codexDefaultEphemeral: true,
        brief: 'default ephemeral reason preserve',
        members: [{ id: 'c1', role: 'advisor', adapter: 'codex-gpt' }],
      });
      const defaultEphRun = regStore.queryRunDetail(defaultEphConsult.runIds[0]!, 'internal_gather')!;
      assert.equal(defaultEphRun.input['ephemeral'], true);
      assert.equal(defaultEphRun.binding['ephemeralReason'], 'codex_default_ephemeral');
      const defaultEphDetail = regStore.queryCaseDetailAllPosts(defaultEphConsult.caseId, {
        viewer: 'internal_gather',
      })!;
      const defaultEphLaunchPlan = planMemberSessionReuse({
        phase: 'launch',
        store: regStore,
        caseDetail: defaultEphDetail,
        runId: defaultEphRun.runId,
        memberId: 'c1',
        adapter: 'codex-gpt',
        access: 'read',
        purpose: 'consult',
        cwd: repoDir,
        runInput: defaultEphRun.input,
      });
      assert.equal(defaultEphLaunchPlan.ephemeral, true);
      assert.equal(defaultEphLaunchPlan.sessionMeta?.['ephemeralReason'], 'codex_default_ephemeral');
    } finally {
      regStore.close();
    }
  } finally {
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
