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
import { openStore } from '@ovsr/store';
import { startSidecar } from '@ovsr/sidecar';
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
      ctrl.complete({
        summary: 'codex 盲审完成',
        reportText: 'Codex 盲审独立意见\n```json\n{"action":"complete","outcome":"approve"}\n```',
        bindingPatch: {
          threadId: 'thr-codex-blind-seed-99',
          turnId: 'turn-blind-99',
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
    // 1. V6 case(open, blind: true)：AGY 走隔离 seed（binding.isolatedBlindSeed:true），Codex 强制临时；外部全视图脱敏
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
    assert.equal(agyStart.keepSessionDir, true, 'AGY 首次盲审应建立隔离持久化 seed');
    assert.equal(codexStart.ephemeral, false, 'Codex 首次盲审建立隔离持久化 blind seed');
    assert.ok(
      !String(codexStart.threadTitle ?? '').includes('绝密盲审简报'),
      'Codex 盲审线程标题严禁泄露 brief',
    );

    // 内部核实 AGY 与 Codex 均真实落盘 isolatedBlindSeed === true，且外部 reconcile 拒收 Codex 盲审 seed
    const agyInternal = sidecar.store!.queryRunDetail(agyRun.runId, 'internal_gather')!;
    const codexInternal = sidecar.store!.queryRunDetail(codexRun.runId, 'internal_gather')!;
    assert.equal(agyInternal.binding['isolatedBlindSeed'], true);
    assert.equal(codexInternal.binding['isolatedBlindSeed'], true);
    assert.throws(
      () => sidecar.store!.queryReconcileTarget(codexRun.runId),
      (err: unknown) =>
        Boolean(
          err &&
            typeof err === 'object' &&
            (err as { code?: string; reason?: string }).code === ERROR_CODES.UNSUPPORTED &&
            (err as { reason?: string }).reason === 'reconcile_isolated_blind_unsupported',
        ),
    );

    // 外部 Run 详情、嵌套 Case Run、Board Run/Case 详情均必须剥离全部内部会话/线程锚点
    for (const targetRunId of [agyRun.runId, codexRun.runId]) {
      const extRun = sidecar.store!.queryRunDetail(targetRunId, 'external')!;
      assert.equal(extRun.binding['geminiDir'], undefined);
      assert.equal(extRun.binding['sessionId'], undefined);
      assert.equal(extRun.binding['acpSessionId'], undefined);
      assert.equal(extRun.binding['threadId'], undefined);
      assert.equal(extRun.binding['isolatedBlindSeed'], undefined);
      assert.equal(extRun.sessionKey, null);

      const boardRun = sidecar.store!.queryBoardRunDetail(targetRunId)!;
      const bBind = (boardRun.binding ?? {}) as Record<string, unknown>;
      assert.equal(bBind['geminiDir'], undefined);
      assert.equal(bBind['sessionId'], undefined);
      assert.equal(bBind['acpSessionId'], undefined);
      assert.equal(bBind['threadId'], undefined);
      assert.equal(bBind['isolatedBlindSeed'], undefined);
    }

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
      assert.equal(rb['isolatedBlindSeed'], undefined);
    }

    const boardCaseDetail = sidecar.store!.queryBoardCaseDetail(consultCaseId)!;
    for (const r of boardCaseDetail.runs) {
      const rb = (r.binding ?? {}) as Record<string, unknown>;
      assert.equal(rb['geminiDir'], undefined);
      assert.equal(rb['threadId'], undefined);
      assert.equal(rb['isolatedBlindSeed'], undefined);
    }

    // 外部按内部 threadId 查询必须返回空集（严格断言 data.runs === []，绝不读错误字段假阳性）
    const byThread = await callIpc(sidecar, 'query', {
      view: 'list',
      threadId: 'thr-codex-blind-seed-99',
    });
    assert.equal(byThread.ok, true);
    assert.deepEqual(byThread.data?.['runs'], []);

    // 2. 合成历史 V5 self_only 持久 Codex 盲审链存量行（刻意不写 isolatedBlindSeed:true，独立覆盖 legacy-payloads historyScope:'self_only' 识别分支）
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
             '{"summary":"ok","threadId":"thr-leg-self-only-7","evidence":["codex://threads/thr-leg-self-only-7","artifact:report.md"]}',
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
      assert.deepEqual(legEv, ['artifact:report.md'], '外部证据必须剥离 codex://threads/ 内部 URI 且保留有效产物证据');

      const legBoard = legStore.queryBoardRunDetail('run-leg-self-only-1')!;
      const legBoardBind = (legBoard.binding ?? {}) as Record<string, unknown>;
      assert.equal(legBoardBind['threadId'], undefined);
      assert.equal(legBoardBind['sessionId'], undefined);
      assert.equal(legBoardBind['isolatedBlindSeed'], undefined);
      assert.deepEqual(legBoard.result?.['evidence'], ['artifact:report.md']);

      const legList = await callIpc(sidecar, 'query', {
        view: 'list',
        threadId: 'thr-leg-self-only-7',
      });
      assert.equal(legList.ok, true);
      assert.deepEqual(legList.data?.['runs'], []);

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
  } finally {
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
