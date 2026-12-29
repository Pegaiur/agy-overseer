// tests/integration/v6-w3a-r1-regressions.test.ts — Wave 3A 单盲审查（R1）幂等载荷、槽位冲突、热重放与续问 sessionKey 回归

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { ERROR_CODES } from '@ovsr/protocol';
import { startSidecar } from '@ovsr/sidecar';
import { createMcpServer } from '@ovsr/mcp';
import {
  assertMcpErr,
  callIpc,
  callOk,
  callRaw,
  createR1Harness,
  waitUntil,
} from '../support/v6-w3a-r1-harness.ts';

test('P1-1：Worker 派发与续问幂等意图纳入 sourceRunId/sourceMode/resumeSessionId/sessionId/keepSessionDir', async () => {
  const h = createR1Harness('ovsr-r1-p1-1-');
  const sidecar = await startSidecar({
    layout: h.layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    driverRegistry: h.registry,
    env: h.env,
  });
  try {
    const mcp = createMcpServer({ layout: h.layout, env: h.env, waitPollFallbackMs: 20 });
    const baseArgs = {
      requestId: 'req-p1-1-create',
      adapter: 'agy-acp',
      purpose: 'research',
      brief: '验证执行载荷字段幂等指纹',
      projectPath: h.repoDir,
      sourceRunId: 'run-upstream-1',
      sourceMode: 'default',
      resumeSessionId: 'sess-res-1',
      sessionId: 'sess-id-1',
      keepSessionDir: true,
    };
    const created = await callOk<{ workerId: string; runId: string; replayed: boolean }>(
      mcp,
      1,
      'overseer_dispatch',
      baseArgs,
    );
    assert.equal(created.replayed, false);

    const replayed = await callOk<{ workerId: string; runId: string; replayed: boolean }>(
      mcp,
      2,
      'overseer_dispatch',
      baseArgs,
    );
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.runId, created.runId);

    let seq = 10;
    for (const [label, patch] of [
      ['sourceRunId', { sourceRunId: 'run-upstream-2' }],
      ['sourceMode', { sourceMode: 'changes' }],
      ['resumeSessionId', { resumeSessionId: 'sess-res-2' }],
      ['sessionId', { sessionId: 'sess-id-2' }],
      ['keepSessionDir', { keepSessionDir: false }],
    ] as const) {
      const resp = await callRaw(mcp, seq++, 'overseer_dispatch', { ...baseArgs, ...patch });
      assertMcpErr(resp, ERROR_CODES.REQUEST_CONFLICT, 'idempotency_mismatch', `create.${label}`);
    }

    const keepWrk = await callOk<{ workerId: string; runId: string }>(mcp, seq++, 'overseer_dispatch', {
      requestId: 'req-p1-1-keep-base',
      adapter: 'agy-acp',
      keep: true,
      brief: '持久 Worker 基线',
      projectPath: h.repoDir,
    });
    await waitUntil(() => sidecar.store?.queryRunStatus(keepWrk.runId)?.status === 'completed');

    const contBase = {
      requestId: 'req-p1-1-cont',
      workerId: keepWrk.workerId,
      brief: '续问带载荷',
      sourceRunId: 'run-src-a',
      sourceMode: 'default',
      resumeSessionId: 'cont-res-1',
      sessionId: 'cont-sid-1',
      keepSessionDir: true,
    };
    const cont1 = await callIpc(sidecar, 'dispatch', contBase);
    assert.equal(cont1.ok, true);
    assert.equal(cont1.data?.['replayed'], false);

    const contReplay = await callIpc(sidecar, 'dispatch', contBase);
    assert.equal(contReplay.ok, true);
    assert.equal(contReplay.data?.['replayed'], true);
    assert.equal(contReplay.data?.['runId'], cont1.data?.['runId']);

    for (const patch of [
      { sourceRunId: 'run-src-b' },
      { sourceMode: 'changes' },
      { resumeSessionId: 'cont-res-2' },
      { sessionId: 'cont-sid-2' },
      { keepSessionDir: false },
    ]) {
      const conflict = await callIpc(sidecar, 'dispatch', { ...contBase, ...patch });
      assert.equal(conflict.ok, false);
      assert.equal(conflict.error?.['code'], ERROR_CODES.REQUEST_CONFLICT);
    }
  } finally {
    await sidecar.close();
    fs.rmSync(h.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('P1-2 & P1-5 & P2-4：槽位驱动冲突拒收 + 热禁用/热重绑重放稳定 + open 回执 executed:true', async () => {
  const h = createR1Harness('ovsr-r1-p1-2-5-', {
    workersJson: {
      schemaVersion: 2,
      revision: 1,
      slots: {
        'gpt-expert': { adapter: 'codex-gpt', model: 'gpt-5.4', effort: 'high', enabled: true },
      },
      presets: [
        { id: 'custom-analyst', adapter: 'codex-gpt', model: 'gpt-5.4', label: 'Analyst', enabled: true },
      ],
    },
  });
  const sidecar = await startSidecar({
    layout: h.layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    driverRegistry: h.registry,
    env: h.env,
  });
  try {
    const mcp = createMcpServer({ layout: h.layout, env: h.env, waitPollFallbackMs: 20 });

    for (const [label, tool, args] of [
      [
        'dispatch builtin',
        'overseer_dispatch',
        { requestId: 'req-mm-1', profile: 'gpt-expert', adapter: 'agy-acp', brief: 'x', projectPath: h.repoDir },
      ],
      [
        'dispatch custom',
        'overseer_dispatch',
        { requestId: 'req-mm-2', profile: 'custom-analyst', adapter: 'agy-acp', brief: 'x', projectPath: h.repoDir },
      ],
      [
        'dispatch driver',
        'overseer_dispatch',
        { requestId: 'req-mm-3', profile: 'codex-gpt', adapter: 'agy-acp', brief: 'x', projectPath: h.repoDir },
      ],
      [
        'case.open builtin',
        'overseer_case',
        {
          action: 'open',
          requestId: 'req-mm-4',
          brief: 'x',
          projectPath: h.repoDir,
          members: [{ id: 'm1', role: 'advisor', profile: 'gpt-expert', adapter: 'agy-acp' }],
        },
      ],
    ] as const) {
      assertMcpErr(await callRaw(mcp, 1, tool, { ...args }), ERROR_CODES.INVALID_INPUT, 'adapter_slot_mismatch', label);
    }

    const d1 = await callOk<{ runId: string; replayed: boolean }>(mcp, 4, 'overseer_dispatch', {
      requestId: 'req-hot-disp-1',
      profile: 'gpt-expert',
      adapter: 'codex-gpt',
      brief: '热重绑前派发',
      projectPath: h.repoDir,
    });
    const open1 = await callOk<{ caseId: string; executed: boolean; replayed: boolean }>(mcp, 5, 'overseer_case', {
      action: 'open',
      requestId: 'req-hot-open-1',
      brief: '热禁用前建房',
      projectPath: h.repoDir,
      members: [{ id: 'm1', role: 'advisor', profile: 'gpt-expert' }],
    });
    assert.equal(open1.executed, true);
    assert.equal(open1.replayed, false);
    await waitUntil(() => sidecar.store?.queryCaseStatus(open1.caseId)?.state === 'waiting');
    const st = await callOk<{ revision: number }>(mcp, 6, 'overseer_query', {
      view: 'case_status',
      caseId: open1.caseId,
    });

    assertMcpErr(
      await callRaw(mcp, 7, 'overseer_case', {
        action: 'step',
        requestId: 'req-mm-step',
        caseId: open1.caseId,
        expectedRevision: st.revision,
        addMembers: [{ id: 'm2', role: 'advisor', profile: 'gpt-expert', adapter: 'agy-acp' }],
      }),
      ERROR_CODES.INVALID_INPUT,
      'adapter_slot_mismatch',
      'step.addMembers mismatch',
    );

    const step1 = await callOk<{ revision: number; replayed: boolean; executed: boolean }>(mcp, 8, 'overseer_case', {
      action: 'step',
      requestId: 'req-hot-step-1',
      caseId: open1.caseId,
      expectedRevision: st.revision,
      addMembers: [{ id: 'm2', role: 'advisor', profile: 'gpt-expert' }],
    });
    assert.equal(step1.replayed, false);

    // 热改 workers.json：禁用 gpt-expert 并重绑驱动与模型
    fs.writeFileSync(
      h.layout.workersConfigPath,
      JSON.stringify(
        {
          schemaVersion: 2,
          revision: 2,
          slots: { 'gpt-expert': { adapter: 'agy-acp', model: 'gemini-rebound', enabled: false } },
        },
        null,
        2,
      ),
      'utf8',
    );

    const d1Replay = await callOk<{ runId: string; replayed: boolean }>(mcp, 9, 'overseer_dispatch', {
      requestId: 'req-hot-disp-1',
      profile: 'gpt-expert',
      adapter: 'codex-gpt',
      brief: '热重绑前派发',
      projectPath: h.repoDir,
    });
    assert.equal(d1Replay.replayed, true);
    assert.equal(d1Replay.runId, d1.runId);

    const open1Replay = await callOk<{ caseId: string; executed: boolean; replayed: boolean }>(mcp, 10, 'overseer_case', {
      action: 'open',
      requestId: 'req-hot-open-1',
      brief: '热禁用前建房',
      projectPath: h.repoDir,
      members: [{ id: 'm1', role: 'advisor', profile: 'gpt-expert' }],
    });
    assert.equal(open1Replay.replayed, true);
    assert.equal(open1Replay.executed, true);
    assert.equal(open1Replay.caseId, open1.caseId);

    const step1Replay = await callOk<{ revision: number; replayed: boolean }>(mcp, 11, 'overseer_case', {
      action: 'step',
      requestId: 'req-hot-step-1',
      caseId: open1.caseId,
      expectedRevision: st.revision,
      addMembers: [{ id: 'm2', role: 'advisor', profile: 'gpt-expert' }],
    });
    assert.equal(step1Replay.replayed, true);
    assert.equal(step1Replay.revision, step1.revision);

    assertMcpErr(
      await callRaw(mcp, 12, 'overseer_case', {
        action: 'open',
        requestId: 'req-hot-open-1',
        brief: '篡改简报',
        projectPath: h.repoDir,
        members: [{ id: 'm1', role: 'advisor', profile: 'gpt-expert' }],
      }),
      ERROR_CODES.REQUEST_CONFLICT,
      'idempotency_mismatch',
      'open modified retry',
    );
    assertMcpErr(
      await callRaw(mcp, 13, 'overseer_case', {
        action: 'step',
        requestId: 'req-hot-step-1',
        caseId: open1.caseId,
        expectedRevision: st.revision,
        addMembers: [{ id: 'm2', role: 'advisor', profile: 'agy-expert' }],
      }),
      ERROR_CODES.REQUEST_CONFLICT,
      'idempotency_mismatch',
      'step modified retry',
    );
    assertMcpErr(
      await callRaw(mcp, 14, 'overseer_case', {
        action: 'open',
        requestId: 'req-hot-open-new',
        brief: '新请求应被禁用槽位拒收',
        projectPath: h.repoDir,
        members: [{ id: 'm1', role: 'advisor', profile: 'gpt-expert' }],
      }),
      ERROR_CODES.INVALID_INPUT,
      'worker_disabled',
      'new open disabled slot',
    );
  } finally {
    await sidecar.close();
    fs.rmSync(h.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('P1-3：Worker 房外续问显式 sessionKey 穿透启动期互斥并透传驱动，省略时回退名册旧键', async () => {
  const observedKeys = new Map<string, string | undefined>();
  const h = createR1Harness('ovsr-r1-p1-3-', {
    manualAgy: true,
    onAgyStart: (_c, ctx) => {
      observedKeys.set(ctx.runId, ctx.sessionKey);
    },
  });
  const sidecar = await startSidecar({
    layout: h.layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    driverRegistry: h.registry,
    env: h.env,
  });
  try {
    const mcp = createMcpServer({ layout: h.layout, env: h.env, waitPollFallbackMs: 20 });

    const created = await callOk<{ workerId: string; runId: string }>(mcp, 1, 'overseer_dispatch', {
      requestId: 'req-sk-1',
      adapter: 'agy-acp',
      keep: true,
      sessionKey: 'custom:key-A',
      brief: '第一问（key-A）',
      projectPath: h.repoDir,
    });
    await waitUntil(() => Boolean(h.agyFake.getController(created.runId)));
    assert.equal(observedKeys.get(created.runId), 'custom:key-A');
    h.agyFake.getController(created.runId)!.complete({ summary: 't1', reportText: 'ok 1' });
    await waitUntil(() => sidecar.store?.queryRunStatus(created.runId)?.status === 'completed');

    const cont = await callOk<{ workerId: string; runId: string }>(mcp, 2, 'overseer_dispatch', {
      requestId: 'req-sk-2',
      workerId: created.workerId,
      sessionKey: 'custom:key-B',
      brief: '第二问（显式 key-B）',
    });
    await waitUntil(() => Boolean(h.agyFake.getController(cont.runId)));
    assert.equal(observedKeys.get(cont.runId), 'custom:key-B');
    assert.equal(sidecar.store?.queryRunDetail(cont.runId, 'internal_gather')?.sessionKey, 'custom:key-B');

    assertMcpErr(
      await callRaw(mcp, 3, 'overseer_dispatch', {
        requestId: 'req-sk-conflict-b',
        adapter: 'agy-acp',
        sessionKey: 'custom:key-B',
        brief: '抢占 key-B',
        projectPath: h.repoDir,
      }),
      ERROR_CODES.BUSY,
      'session_busy',
      'concurrent key-B conflict',
    );

    h.agyFake.getController(cont.runId)!.complete({ summary: 't2', reportText: 'ok 2' });
    await waitUntil(() => sidecar.store?.queryRunStatus(cont.runId)?.status === 'completed');

    const cont3 = await callOk<{ workerId: string; runId: string }>(mcp, 4, 'overseer_dispatch', {
      requestId: 'req-sk-3',
      workerId: created.workerId,
      brief: '第三问（省略 sessionKey 回退 key-A）',
    });
    await waitUntil(() => Boolean(h.agyFake.getController(cont3.runId)));
    assert.equal(observedKeys.get(cont3.runId), 'custom:key-A');
    h.agyFake.getController(cont3.runId)!.complete({ summary: 't3', reportText: 'ok 3' });
  } finally {
    await sidecar.close();
    fs.rmSync(h.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('R2 回归：inlinePeer 槽位交集原样重放不误报冲突，且省略显式覆盖参数必报 REQUEST_CONFLICT', async () => {
  const h = createR1Harness('ovsr-r2-idem-');
  const sidecar = await startSidecar({
    layout: h.layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    driverRegistry: h.registry,
    env: h.env,
  });
  try {
    const mcp = createMcpServer({ layout: h.layout, env: h.env, waitPollFallbackMs: 20 });

    // 1. P1-1 反例：gpt-expert 默认 inlinePeer=false，显式传 inlinePeer=true 首次落库 false，原样重放必须 replayed:true
    const openIp = await callOk<{ caseId: string; replayed: boolean }>(mcp, 1, 'overseer_case', {
      action: 'open',
      requestId: 'req-r2-inline-open',
      brief: 'gpt-expert inlinePeer=true 建房',
      projectPath: h.repoDir,
      members: [{ id: 'm1', role: 'advisor', profile: 'gpt-expert', inlinePeer: true }],
    });
    assert.equal(openIp.replayed, false);
    const openIpReplay = await callOk<{ caseId: string; replayed: boolean }>(mcp, 2, 'overseer_case', {
      action: 'open',
      requestId: 'req-r2-inline-open',
      brief: 'gpt-expert inlinePeer=true 建房',
      projectPath: h.repoDir,
      members: [{ id: 'm1', role: 'advisor', profile: 'gpt-expert', inlinePeer: true }],
    });
    assert.equal(openIpReplay.replayed, true);
    assert.equal(openIpReplay.caseId, openIp.caseId);
    assertMcpErr(
      await callRaw(mcp, 3, 'overseer_case', {
        action: 'open',
        requestId: 'req-r2-inline-open',
        brief: 'gpt-expert inlinePeer=true 建房',
        projectPath: h.repoDir,
        members: [{ id: 'm1', role: 'advisor', profile: 'gpt-expert' }],
      }),
      ERROR_CODES.REQUEST_CONFLICT,
      'idempotency_mismatch',
      'open omit inlinePeer must conflict',
    );

    await waitUntil(() => sidecar.store?.queryCaseStatus(openIp.caseId)?.state === 'waiting');
    const st = await callOk<{ revision: number }>(mcp, 4, 'overseer_query', {
      view: 'case_status',
      caseId: openIp.caseId,
    });
    const stepIp = await callOk<{ revision: number; replayed: boolean }>(mcp, 5, 'overseer_case', {
      action: 'step',
      requestId: 'req-r2-inline-step',
      caseId: openIp.caseId,
      expectedRevision: st.revision,
      addMembers: [{ id: 'm2', role: 'advisor', profile: 'gpt-expert', inlinePeer: true }],
    });
    assert.equal(stepIp.replayed, false);
    const stepIpReplay = await callOk<{ revision: number; replayed: boolean }>(mcp, 6, 'overseer_case', {
      action: 'step',
      requestId: 'req-r2-inline-step',
      caseId: openIp.caseId,
      expectedRevision: st.revision,
      addMembers: [{ id: 'm2', role: 'advisor', profile: 'gpt-expert', inlinePeer: true }],
    });
    assert.equal(stepIpReplay.replayed, true);
    assert.equal(stepIpReplay.revision, stepIp.revision);

    // 2. P1-2 反例：显式覆盖 thoughtLevel/model/mode 后，省略该字段重放必须报 REQUEST_CONFLICT
    const openOv = await callOk<{ caseId: string; replayed: boolean }>(mcp, 7, 'overseer_case', {
      action: 'open',
      requestId: 'req-r2-ov-open',
      brief: '显式覆盖 thoughtLevel 建房',
      projectPath: h.repoDir,
      members: [{ id: 'm1', role: 'advisor', profile: 'worker', thoughtLevel: 'xhigh' }],
    });
    assert.equal(openOv.replayed, false);
    assertMcpErr(
      await callRaw(mcp, 8, 'overseer_case', {
        action: 'open',
        requestId: 'req-r2-ov-open',
        brief: '显式覆盖 thoughtLevel 建房',
        projectPath: h.repoDir,
        members: [{ id: 'm1', role: 'advisor', profile: 'worker' }],
      }),
      ERROR_CODES.REQUEST_CONFLICT,
      'idempotency_mismatch',
      'open omit thoughtLevel must conflict',
    );
    await waitUntil(() => sidecar.store?.queryCaseStatus(openOv.caseId)?.state === 'waiting');
    const stOv = await callOk<{ revision: number }>(mcp, 9, 'overseer_query', {
      view: 'case_status',
      caseId: openOv.caseId,
    });
    const stepOv = await callOk<{ revision: number; replayed: boolean }>(mcp, 10, 'overseer_case', {
      action: 'step',
      requestId: 'req-r2-ov-step',
      caseId: openOv.caseId,
      expectedRevision: stOv.revision,
      addMembers: [{ id: 'm2', role: 'advisor', profile: 'worker', model: 'gemini-custom', mode: 'plan' }],
    });
    assert.equal(stepOv.replayed, false);
    assertMcpErr(
      await callRaw(mcp, 11, 'overseer_case', {
        action: 'step',
        requestId: 'req-r2-ov-step',
        caseId: openOv.caseId,
        expectedRevision: stOv.revision,
        addMembers: [{ id: 'm2', role: 'advisor', profile: 'worker' }],
      }),
      ERROR_CODES.REQUEST_CONFLICT,
      'idempotency_mismatch',
      'step omit model/mode must conflict',
    );

    const dispOv = await callOk<{ runId: string; replayed: boolean }>(mcp, 12, 'overseer_dispatch', {
      requestId: 'req-r2-ov-disp',
      profile: 'worker',
      thoughtLevel: 'xhigh',
      brief: '显式覆盖 thoughtLevel 派发',
      projectPath: h.repoDir,
    });
    assert.equal(dispOv.replayed, false);
    assertMcpErr(
      await callRaw(mcp, 13, 'overseer_dispatch', {
        requestId: 'req-r2-ov-disp',
        profile: 'worker',
        brief: '显式覆盖 thoughtLevel 派发',
        projectPath: h.repoDir,
      }),
      ERROR_CODES.REQUEST_CONFLICT,
      'idempotency_mismatch',
      'dispatch omit thoughtLevel must conflict',
    );
    await waitUntil(() => sidecar.store?.queryRunStatus(dispOv.runId)?.status === 'completed');

    // 3. 原本省略覆盖参数的请求，在热改槽位默认档位并禁用后仍可原样重放，且补传显式覆盖必报冲突
    const dispDef = await callOk<{ runId: string; replayed: boolean }>(mcp, 14, 'overseer_dispatch', {
      requestId: 'req-r2-def-disp',
      profile: 'worker',
      brief: '省略覆盖派发',
      projectPath: h.repoDir,
    });
    fs.writeFileSync(
      h.layout.workersConfigPath,
      JSON.stringify(
        {
          schemaVersion: 2,
          revision: 3,
          slots: { worker: { adapter: 'agy-acp', model: 'gemini-rebound', effort: 'low', enabled: false } },
        },
        null,
        2,
      ),
      'utf8',
    );
    const dispDefReplay = await callOk<{ runId: string; replayed: boolean }>(mcp, 15, 'overseer_dispatch', {
      requestId: 'req-r2-def-disp',
      profile: 'worker',
      brief: '省略覆盖派发',
      projectPath: h.repoDir,
    });
    assert.equal(dispDefReplay.replayed, true);
    assert.equal(dispDefReplay.runId, dispDef.runId);
    const dispOvReplay = await callOk<{ runId: string; replayed: boolean }>(mcp, 16, 'overseer_dispatch', {
      requestId: 'req-r2-ov-disp',
      profile: 'worker',
      thoughtLevel: 'xhigh',
      brief: '显式覆盖 thoughtLevel 派发',
      projectPath: h.repoDir,
    });
    assert.equal(dispOvReplay.replayed, true);
    assert.equal(dispOvReplay.runId, dispOv.runId);
    assertMcpErr(
      await callRaw(mcp, 17, 'overseer_dispatch', {
        requestId: 'req-r2-def-disp',
        profile: 'worker',
        thoughtLevel: 'high',
        brief: '省略覆盖派发',
        projectPath: h.repoDir,
      }),
      ERROR_CODES.REQUEST_CONFLICT,
      'idempotency_mismatch',
      'dispatch adding thoughtLevel must conflict',
    );
  } finally {
    await sidecar.close();
    fs.rmSync(h.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
