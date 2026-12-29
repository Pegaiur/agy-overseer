// tests/integration/v6-w3a-r1-guards.test.ts — Wave 3A 单盲审查（R1）workerId 防回落、带图策略、stop 互斥、ephemeral 与单来源提前拒收回归

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ERROR_CODES } from '@ovsr/protocol';
import { startSidecar } from '@ovsr/sidecar';
import { createMcpServer } from '@ovsr/mcp';
import {
  assertMcpErr,
  assertRpcInvalid,
  callIpc,
  callOk,
  callRaw,
  countActiveWriteLocks,
  createR1Harness,
  waitUntil,
  writeTinyPng,
} from '../support/v6-w3a-r1-harness.ts';

test('P1-4：显式 workerId 严禁回落为配置槽位或内联席，且禁止与 profile/adapter 混传', async () => {
  const h = createR1Harness('ovsr-r1-p1-4-');
  const sidecar = await startSidecar({
    layout: h.layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    driverRegistry: h.registry,
    env: h.env,
  });
  try {
    const mcp = createMcpServer({ layout: h.layout, env: h.env, waitPollFallbackMs: 20 });

    const room = await callOk<{ caseId: string }>(mcp, 1, 'overseer_case', {
      action: 'open',
      requestId: 'req-p1-4-room',
      brief: '非 Worker 房间',
      projectPath: h.repoDir,
      members: [{ id: 'm1', role: 'advisor', adapter: 'agy-acp' }],
    });
    await waitUntil(() => sidecar.store?.queryCaseStatus(room.caseId)?.state === 'waiting');
    const roomRev = (
      await callOk<{ revision: number }>(mcp, 2, 'overseer_query', {
        view: 'case_status',
        caseId: room.caseId,
      })
    ).revision;

    assertMcpErr(
      await callRaw(mcp, 3, 'overseer_case', {
        action: 'open',
        requestId: 'req-p1-4-lead',
        brief: '非法 workerId',
        projectPath: h.repoDir,
        members: [{ id: 'm1', role: 'advisor', workerId: 'lead' }],
      }),
      ERROR_CODES.NOT_FOUND,
      'worker_not_found',
      'open member workerId:lead',
    );
    assertMcpErr(
      await callRaw(mcp, 4, 'overseer_case', {
        action: 'open',
        requestId: 'req-p1-4-room-id',
        brief: '借入房间 ID 必拒',
        projectPath: h.repoDir,
        members: [{ id: 'm1', role: 'advisor', workerId: room.caseId }],
      }),
      ERROR_CODES.INVALID_INPUT,
      'not_a_v6_worker',
      'open member workerId:caseId',
    );

    assertRpcInvalid(
      await callRaw(mcp, 5, 'overseer_case', {
        action: 'open',
        requestId: 'req-p1-4-mix-profile',
        brief: '混传拒收',
        projectPath: h.repoDir,
        members: [
          {
            id: 'm1',
            role: 'advisor',
            workerId: 'wrk-11111111-1111-1111-1111-111111111111',
            profile: 'agy-expert',
          },
        ],
      }),
      'member workerId + profile',
    );
    assertRpcInvalid(
      await callRaw(mcp, 6, 'overseer_case', {
        action: 'open',
        requestId: 'req-p1-4-mix-adapter',
        brief: '混传拒收',
        projectPath: h.repoDir,
        members: [
          {
            id: 'm1',
            role: 'advisor',
            workerId: 'wrk-11111111-1111-1111-1111-111111111111',
            adapter: 'agy-acp',
          },
        ],
      }),
      'member workerId + adapter',
    );
    assertRpcInvalid(
      await callRaw(mcp, 7, 'overseer_case', {
        action: 'step',
        requestId: 'req-p1-4-step-slot',
        caseId: room.caseId,
        expectedRevision: roomRev,
        addMembers: [{ id: 'm2', role: 'advisor', workerId: 'gpt-expert' }],
      }),
      'step.addMembers workerId:slot',
    );

    assertMcpErr(
      await callRaw(mcp, 8, 'overseer_dispatch', {
        requestId: 'req-p1-4-disp-lead',
        workerId: 'lead',
        brief: '不存在的 workerId',
      }),
      ERROR_CODES.NOT_FOUND,
      'worker_not_found',
      'dispatch workerId:lead',
    );
    assertMcpErr(
      await callRaw(mcp, 9, 'overseer_dispatch', {
        requestId: 'req-p1-4-disp-case',
        workerId: room.caseId,
        brief: '非 V6 Worker caseId',
      }),
      ERROR_CODES.INVALID_INPUT,
      'not_a_v6_worker',
      'dispatch workerId:caseId',
    );
    const directSlotWithKeep = await callIpc(sidecar, 'dispatch', {
      requestId: 'req-p1-4-ipc-slot-keep',
      workerId: 'gpt-expert',
      keep: true,
      brief: '直调禁止回落新建',
      projectPath: h.repoDir,
    });
    assert.equal(directSlotWithKeep.ok, false);
    assert.equal(directSlotWithKeep.error?.['reason'], 'worker_id_must_be_instance');
  } finally {
    await sidecar.close();
    fs.rmSync(h.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('P1-6：带图 case(open) 全员不支持图片 Fail-Closed 拒收不建房不占锁，混排支持席放行并按席降级', async () => {
  const receivedPrompts = new Map<string, { rawPrompt?: string; imageCount: number }>();
  const h = createR1Harness('ovsr-r1-p1-6-', {
    onAgyStart: (controller, ctx) => {
      receivedPrompts.set(ctx.memberId, { rawPrompt: ctx.rawPrompt, imageCount: ctx.images?.length ?? 0 });
      setTimeout(() => controller.complete({ summary: 'agy done', reportText: 'agy ok' }), 10);
    },
    onHermesStart: (controller, ctx) => {
      receivedPrompts.set(ctx.memberId, { rawPrompt: ctx.rawPrompt, imageCount: ctx.images?.length ?? 0 });
      setTimeout(() => controller.complete({ summary: 'hermes done', reportText: 'hermes ok' }), 10);
    },
  });
  const imgPath = path.join(h.repoDir, 'ui.png');
  writeTinyPng(imgPath);

  const sidecar = await startSidecar({
    layout: h.layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    driverRegistry: h.registry,
    env: h.env,
  });
  try {
    const mcp = createMcpServer({ layout: h.layout, env: h.env, waitPollFallbackMs: 20 });

    const beforeCases = sidecar.store!.listCases({ limit: 50 }).items.length;
    assertMcpErr(
      await callRaw(mcp, 1, 'overseer_case', {
        action: 'open',
        requestId: 'req-img-all-hermes',
        policy: 'round_robin',
        brief: '带图圆桌全员不支持',
        projectPath: h.repoDir,
        imagePaths: [imgPath],
        members: [
          { id: 'p1', role: 'peer', adapter: 'hermes-acp' },
          { id: 'p2', role: 'peer', adapter: 'hermes-acp' },
          { id: 'adv', role: 'advisor', adapter: 'agy-acp' },
        ],
      }),
      ERROR_CODES.UNSUPPORTED,
      'capability_unsupported',
      'all-hermes participants with image',
    );
    assert.equal(sidecar.store!.listCases({ limit: 50 }).items.length, beforeCases, '拒收不得建房');
    assert.equal(countActiveWriteLocks(sidecar), 0, '拒收不得占写锁');

    const mixed = await callOk<{ caseId: string; executed: boolean }>(mcp, 2, 'overseer_case', {
      action: 'open',
      requestId: 'req-img-mixed',
      brief: '带图混排收集',
      projectPath: h.repoDir,
      imagePaths: [imgPath],
      members: [
        { id: 'a1', role: 'advisor', adapter: 'agy-acp' },
        { id: 'h1', role: 'advisor', adapter: 'hermes-acp' },
      ],
    });
    assert.equal(mixed.executed, true);
    await waitUntil(() => sidecar.store?.queryCaseStatus(mixed.caseId)?.state === 'waiting');
    assert.equal(receivedPrompts.get('a1')?.imageCount, 1);
    assert.equal(receivedPrompts.get('h1')?.imageCount, 0);
    assert.match(receivedPrompts.get('h1')?.rawPrompt ?? '', /未附图片附件说明/);
  } finally {
    await sidecar.close();
    fs.rmSync(h.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('P2-3, P2-5 与单来源 sourceRunId 建房提前资格检查回归', async () => {
  const h = createR1Harness('ovsr-r1-p2-all-', { manualAgy: true });
  const sidecar = await startSidecar({
    layout: h.layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    driverRegistry: h.registry,
    env: h.env,
  });
  try {
    const mcp = createMcpServer({ layout: h.layout, env: h.env, waitPollFallbackMs: 20 });

    assertRpcInvalid(
      await callRaw(mcp, 1, 'overseer_stop', {
        requestId: 'req-stop-mix-1',
        workerId: 'wrk-11111111-1111-1111-1111-111111111111',
        caseId: 'case-11111111-1111-1111-1111-111111111111',
      }),
      'stop workerId + caseId',
    );
    assertRpcInvalid(
      await callRaw(mcp, 2, 'overseer_stop', {
        requestId: 'req-stop-mix-2',
        workerId: 'wrk-11111111-1111-1111-1111-111111111111',
        runId: 'run-11111111-1111-1111-1111-111111111111',
      }),
      'stop workerId + runId',
    );

    assertRpcInvalid(
      await callRaw(mcp, 3, 'overseer_case', {
        action: 'open',
        requestId: 'req-p2-5-def-eph',
        brief: '禁传内部字段',
        projectPath: h.repoDir,
        codexDefaultEphemeral: true,
        members: [{ id: 'm1', role: 'advisor', adapter: 'codex-gpt' }],
      }),
      'open codexDefaultEphemeral',
    );
    assertMcpErr(
      await callRaw(mcp, 4, 'overseer_case', {
        action: 'open',
        requestId: 'req-p2-5-acp-top-eph',
        brief: '纯 ACP 顶层 ephemeral',
        projectPath: h.repoDir,
        ephemeral: true,
        members: [{ id: 'm1', role: 'advisor', adapter: 'agy-acp' }],
      }),
      ERROR_CODES.INVALID_INPUT,
      'driver_param_unsupported',
      'open pure ACP top-level ephemeral:true',
    );
    assertMcpErr(
      await callRaw(mcp, 5, 'overseer_case', {
        action: 'open',
        requestId: 'req-p2-5-acp-member-eph',
        brief: '纯 ACP 成员 ephemeral',
        projectPath: h.repoDir,
        members: [
          { id: 'm1', role: 'advisor', adapter: 'codex-gpt' },
          { id: 'm2', role: 'advisor', adapter: 'agy-acp', ephemeral: true },
        ],
      }),
      ERROR_CODES.INVALID_INPUT,
      'driver_param_unsupported',
      'open member ACP ephemeral:true',
    );

    const blindRoom = await callOk<{ caseId: string; runIds: string[] }>(mcp, 6, 'overseer_case', {
      action: 'open',
      requestId: 'req-blind-src-room',
      blind: true,
      brief: '盲审未公开房间',
      projectPath: h.repoDir,
      members: [
        { id: 'b1', role: 'advisor', adapter: 'agy-acp' },
        { id: 'b2', role: 'advisor', adapter: 'agy-acp' },
      ],
    });
    const blindRunId = blindRoom.runIds[0]!;
    await waitUntil(() => Boolean(h.agyFake.getController(blindRunId)));
    h.agyFake.getController(blindRunId)!.complete({ summary: 'blind b1', reportText: 'secret blind opinion' });
    await waitUntil(() => sidecar.store?.queryRunStatus(blindRunId)?.status === 'completed');

    const casesBefore = sidecar.store!.listCases({ limit: 50 }).items.length;
    assertMcpErr(
      await callRaw(mcp, 7, 'overseer_case', {
        action: 'open',
        requestId: 'req-open-unpub-src',
        policy: 'verify_loop',
        brief: '试图引用未公开盲卷建写审房',
        projectPath: h.repoDir,
        sourceRunId: blindRunId,
        members: [
          { id: 'w1', role: 'author', access: 'write', adapter: 'agy-acp' },
          { id: 'r1', role: 'reviewer', access: 'read', adapter: 'codex-gpt' },
        ],
      }),
      ERROR_CODES.STALE_CONTROL,
      'blind_review_pending',
      'open with unpublished blind sourceRunId',
    );
    assert.equal(sidecar.store!.listCases({ limit: 50 }).items.length, casesBefore, '未公开盲卷拒收不得建房');
    assert.equal(countActiveWriteLocks(sidecar), 0, '未公开盲卷拒收不得占写锁');

    assertMcpErr(
      await callRaw(mcp, 8, 'overseer_case', {
        action: 'open',
        requestId: 'req-open-missing-src',
        brief: '不存在的 sourceRunId',
        projectPath: h.repoDir,
        sourceRunId: 'run-does-not-exist-999',
        members: [{ id: 'm1', role: 'advisor', adapter: 'agy-acp' }],
      }),
      ERROR_CODES.NOT_FOUND,
      'source_run_not_found',
      'open with missing sourceRunId',
    );

    const b2RunId = blindRoom.runIds[1]!;
    await waitUntil(() => Boolean(h.agyFake.getController(b2RunId)));
    const stopOk = await callOk<Record<string, unknown>>(mcp, 9, 'overseer_stop', {
      requestId: 'req-stop-run-and-case',
      runId: b2RunId,
      caseId: blindRoom.caseId,
      reason: 'stop_b2',
    });
    assert.ok(stopOk, '合法的 runId + caseId 组合 stop 必须放行');

    await waitUntil(() => sidecar.store?.queryCaseStatus(blindRoom.caseId)?.state === 'waiting');
    const revAfterStop = (
      await callOk<{ revision: number }>(mcp, 10, 'overseer_query', {
        view: 'case_status',
        caseId: blindRoom.caseId,
      })
    ).revision;

    assertMcpErr(
      await callRaw(mcp, 11, 'overseer_case', {
        action: 'step',
        requestId: 'req-p2-5-step-acp-eph',
        caseId: blindRoom.caseId,
        expectedRevision: revAfterStop,
        addMembers: [{ id: 'b3', role: 'advisor', adapter: 'agy-acp', ephemeral: true }],
      }),
      ERROR_CODES.INVALID_INPUT,
      'driver_param_unsupported',
      'step.addMembers pure ACP ephemeral:true',
    );
  } finally {
    await sidecar.close();
    fs.rmSync(h.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
