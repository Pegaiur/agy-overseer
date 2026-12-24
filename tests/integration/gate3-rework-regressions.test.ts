// tests/integration/gate3-rework-regressions.test.ts — Gate 3 复审 8 项阻塞与中优缺陷回归集成测试

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  type DriverRunOutcomePort,
  type DriverStartContextPort,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import { createSignalsStore, foldPathKey, realpathSafe } from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import {
  DriverRegistry,
  createFakeDriver,
  type FakeRunController,
  type FakeRunScript,
} from '@ovsr/drivers';
import { CaseEngine, SidecarService } from '@ovsr/sidecar';
import { createMcpServer } from '@ovsr/mcp';
import { createNonWorkerEnv } from '../support/test-env.ts';

function makeTempDir(prefix: string): string {
  return realpathSafe(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

async function waitUntil(pred: () => boolean, timeoutMs = 6_000, msg = '等待超时'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(msg);
}

function mem(
  id: string,
  role: 'author' | 'reviewer' | 'advisor' | 'participant' | 'worker',
  access: 'read' | 'write',
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { id, role, profile: 'fake', adapter: 'fake', access, ...extra };
}

interface CapturedRun {
  readonly ctrl: FakeRunController;
  readonly ctx: DriverStartContextPort;
}

async function setupEnv(
  prefix: string,
  options: {
    readonly defaultScript?: FakeRunScript;
    readonly inlinePeerCap?: boolean;
    readonly probeWorkspaceFn?: (cwd: string) => Promise<WorkspaceProbeResult>;
  } = {},
) {
  const dir = makeTempDir(prefix);
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const controllers = new Map<string, CapturedRun>();
  const startedList: CapturedRun[] = [];
  const scriptQueue: FakeRunScript[] = [];
  const memberQueues = new Map<string, FakeRunScript[]>();

  const fake = createFakeDriver({
    id: 'fake',
    capabilities: { stop: 'process', ...(options.inlinePeerCap ? { inlinePeer: true } : {}) },
    onStart: async (ctrl, ctx) => {
      const cap = { ctrl, ctx };
      controllers.set(ctx.runId, cap);
      startedList.push(cap);
      await ctrl.triggerBeforeSend();
      await ctrl.triggerStarted();
      const mq = memberQueues.get(ctx.memberId);
      const script =
        (mq && mq.length > 0 ? mq.shift() : undefined) ??
        scriptQueue.shift() ??
        options.defaultScript ?? { autoSettle: false };
      if (script.autoSettle && script.outcome) {
        const out = script.outcome;
        const finish = () => {
          if (ctrl.settled) return;
          ctrl.settle(out);
        };
        if (script.settleDelayMs && script.settleDelayMs > 0) {
          setTimeout(finish, script.settleDelayMs);
        } else {
          setImmediate(finish);
        }
      }
    },
  });
  const enqueueScript = (script: FakeRunScript) => {
    scriptQueue.push(script);
  };
  const enqueueForMember = (memberId: string, script: FakeRunScript) => {
    const list = memberQueues.get(memberId) ?? [];
    list.push(script);
    memberQueues.set(memberId, list);
  };
  const settleRun = (runId: string, outcome: DriverRunOutcomePort) => {
    const cap = controllers.get(runId);
    assert.ok(cap, `找不到控制器：${runId}`);
    cap.ctrl.settle(outcome);
  };

  const drivers = new DriverRegistry();
  drivers.registerAdapter(fake);
  const signals = createSignalsStore(path.join(dir, 'signals'));
  const engine = new CaseEngine({
    instanceId: `sc-${prefix}`,
    store,
    drivers,
    signals,
    runsDir: path.join(dir, 'runs'),
  });
  const service = new SidecarService({
    engine,
    store,
    drivers,
    probeWorkspaceFn: options.probeWorkspaceFn,
  });
  const cleanup = async () => {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  };
  return {
    dir,
    repoDir,
    store,
    fake,
    controllers,
    startedList,
    enqueueScript,
    enqueueForMember,
    settleRun,
    drivers,
    engine,
    service,
    cleanup,
  };
}

test('Rework-1：review_loop 生产阶段 handover 不得标记 effective 交付或推进 current_v，交接预算不足回落 waiting 且 close 不可采纳', async () => {
  const { repoDir, store, enqueueScript, service, cleanup } = await setupEnv('ovsr-rw-handover-');
  try {
    enqueueScript({
      autoSettle: true,
      outcome: {
        status: 'completed',
        summary: 'm1 handover',
        reportText: '交接中未完工\n```ovsr-action\n{"action":"handover","to":"m2","nextStep":"继续收尾"}\n```',
        endTurnReceived: true,
      },
    });
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-rw-ho-1',
        template: 'review_loop',
        brief: 'handover delivery guard',
        projectPath: repoDir,
        maxRuns: 2,
        members: [
          mem('m1', 'author', 'write', { canHandover: ['m2'] }),
          mem('m2', 'author', 'write'),
          mem('r1', 'reviewer', 'read'),
        ],
      },
    })) as { caseId: string };

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const st = store.queryCaseStatus(started.caseId)!;
    assert.equal(st.currentV, 0, '未完工 handover 回合绝不可推进 current_v');
    assert.equal(st.exit?.reason, 'budget_exhausted');

    const detail = store.queryCaseDetail(started.caseId, { viewer: 'internal_gather', limit: 50 })!;
    assert.equal(detail.posts.filter((p) => p.kind === 'delivery').length, 0, '中间 handover 回合不得产生 delivery 帖');

    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'resume',
            requestId: 'req-rw-ho-rev',
            caseId: started.caseId,
            expectedRevision: st.revision,
            next: 'review',
            extraRuns: 2,
          },
        }),
      (err: unknown) => err instanceof ContractError && err.reason === 'no_delivery_to_review',
    );
  } finally {
    await cleanup();
  }
});

test('Rework-2 & 3：盲审（含最后一名盲审者与双席盲审）禁止 ask_peer 绕过且不抛弃在途同侪；盲 consult 提示词隔离协作者名册；盲 consult 重试建新盲审 Q 零泄漏', async () => {
  const { repoDir, store, startedList, enqueueScript, enqueueForMember, settleRun, service, cleanup } =
    await setupEnv('ovsr-rw-blind-');
  try {
    // A. 单 reviewer 配置 canAsk 后在盲审回合发 ask_peer：即使是最后一名盲审者也必须判 invalid_action，绝不发起 ask_peer！
    enqueueScript({
      autoSettle: true,
      outcome: { status: 'completed', summary: 'impl ok', reportText: 'done\n```ovsr-action\n{"action":"complete"}\n```', endTurnReceived: true },
    });
    enqueueScript({
      autoSettle: true,
      outcome: {
        status: 'completed',
        summary: 'rev sneak ask',
        reportText: '想偷问\n```ovsr-action\n{"action":"ask_peer","to":"adv","question":"secret?"}\n```',
        endTurnReceived: true,
      },
    });
    const rlSingle = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-rw-blind-single-rev',
        template: 'review_loop',
        brief: 'single blind reviewer cannot ask_peer',
        projectPath: repoDir,
        members: [
          mem('m1', 'author', 'write'),
          mem('r1', 'reviewer', 'read', { canAsk: ['adv'] }),
          mem('adv', 'advisor', 'read'),
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(rlSingle.caseId)?.state === 'waiting');
    assert.equal(store.queryCaseStatus(rlSingle.caseId)?.exit?.reason, 'invalid_action');
    const det1 = store.queryCaseDetail(rlSingle.caseId, { viewer: 'internal_gather', limit: 50 })!;
    assert.equal(det1.runs.some((r) => r.memberId === 'adv'), false, '绝不可为盲审者拉起顾问子 Run');

    // B. 双席盲审：r1 先完成发非法 ask_peer，r2 仍在途 -> 绝不可提前踢案，等 r2 完成后齐卷落 invalid_action
    await service.handleCall({
      op: 'case',
      input: { action: 'close', requestId: 'req-rw-close-1', caseId: rlSingle.caseId },
    });
    enqueueScript({
      autoSettle: true,
      outcome: { status: 'completed', summary: 'impl2', reportText: 'done\n```ovsr-action\n{"action":"complete"}\n```', endTurnReceived: true },
    });
    enqueueScript({
      autoSettle: true,
      outcome: {
        status: 'completed',
        summary: 'r1 illegal ask',
        reportText: '```ovsr-action\n{"action":"ask_peer","to":"adv","question":"leak"}\n```',
        endTurnReceived: true,
      },
    });
    enqueueScript({ autoSettle: false }); // r2 挂起
    const rlDual = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-rw-blind-dual-rev',
        template: 'review_loop',
        brief: 'dual blind reviewer keep sibling alive',
        projectPath: repoDir,
        members: [
          mem('m1', 'author', 'write'),
          mem('r1', 'reviewer', 'read', { canAsk: ['adv'] }),
          mem('r2', 'reviewer', 'read'),
          mem('adv', 'advisor', 'read'),
        ],
      },
    })) as { caseId: string };

    let r2RunId = '';
    await waitUntil(() => {
      const det = store.queryCaseDetail(rlDual.caseId, { viewer: 'internal_gather', limit: 50 });
      const r1 = det?.runs.find((r) => r.memberId === 'r1');
      const r2 = det?.runs.find((r) => r.memberId === 'r2');
      if (r2) r2RunId = r2.runId;
      return r1?.status === 'completed' && r2?.status === 'running';
    });
    assert.equal(store.queryCaseStatus(rlDual.caseId)?.state, 'running', 'r1 越权后 r2 仍在途，严禁提前切 waiting');
    settleRun(r2RunId, {
      status: 'completed',
      summary: 'r2 ok',
      reportText: 'ok\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```',
      endTurnReceived: true,
    });
    await waitUntil(() => store.queryCaseStatus(rlDual.caseId)?.state === 'waiting');
    assert.equal(store.queryCaseStatus(rlDual.caseId)?.exit?.reason, 'invalid_action');
    assert.equal(store.queryCaseStatus(rlDual.caseId)?.blockingBlind.blocked, false);

    // C. 盲 consult 提示词隔离协作者名册 + 盲 consult 失败后重试建新盲审 Q 零泄漏
    enqueueScript({ autoSettle: true, outcome: { status: 'failed', reason: 'boom', summary: 'fail1' } });
    enqueueScript({ autoSettle: true, outcome: { status: 'failed', reason: 'boom', summary: 'fail2' } });
    const bc = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-rw-blind-consult',
        template: 'consult',
        independentReview: true,
        brief: 'blind consult retry test',
        projectPath: repoDir,
        members: [
          mem('c1', 'advisor', 'read', { canAsk: ['c2'], canHandover: ['c2'] }),
          mem('c2', 'advisor', 'read'),
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(bc.caseId)?.state === 'waiting');
    const c1Cap = startedList.find((s) => s.ctx.memberId === 'c1');
    assert.ok(c1Cap, '应捕获 c1 启动提示词');
    assert.equal(
      (c1Cap.ctx.rawPrompt ?? '').includes('目标白名单'),
      false,
      '盲 consult 提示词严禁泄漏 canAsk/canHandover 协作者名册',
    );

    // 重试两席盲询：c1 先完成，c2 仍在途 -> 全外部视图不得泄漏 c1 正文
    enqueueForMember('c1', {
      autoSettle: true,
      outcome: { status: 'completed', summary: 'RETRY_SECRET_SUM', reportText: 'RETRY_SECRET_BODY_XYZ', endTurnReceived: true },
    });
    enqueueForMember('c2', { autoSettle: false }); // c2 挂起
    const bcStatus = store.queryCaseStatus(bc.caseId)!;
    const resumed = (await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-rw-bc-retry',
        caseId: bc.caseId,
        expectedRevision: bcStatus.revision,
        targetMembers: ['c1', 'c2'],
      },
    })) as { runIds: string[] };
    assert.equal(resumed.runIds.length, 2);
    const [retryC1, retryC2] = resumed.runIds;
    await waitUntil(() => store.queryRunStatus(retryC1!, 'internal_gather')?.status === 'completed');

    const extDetail = JSON.stringify(await service.handleCall({ op: 'query', input: { view: 'detail', runId: retryC1 } }));
    const extCase = JSON.stringify(await service.handleCall({ op: 'query', input: { view: 'case_detail', caseId: bc.caseId, detail: 'full' } }));
    const extList = JSON.stringify(await service.handleCall({ op: 'query', input: { view: 'list', detail: 'full' } }));
    const extArt = (await service.handleCall({ op: 'query', input: { view: 'artifact', runId: retryC1 } })) as {
      hidden: boolean;
      blindPending: boolean;
      content: string | null;
    };
    assert.equal(extDetail.includes('RETRY_SECRET'), false, '盲 consult 重试未齐卷前 detail 零泄漏');
    assert.equal(extCase.includes('RETRY_SECRET'), false, '盲 consult 重试未齐卷前 case_detail 零泄漏');
    assert.equal(extList.includes('RETRY_SECRET'), false, '盲 consult 重试未齐卷前 list 零泄漏');
    assert.equal(extArt.hidden, true, '盲 consult 重试未齐卷前 artifact 必须读盘前阻断');
    assert.equal(extArt.blindPending, true);
    assert.equal(extArt.content, null);

    settleRun(retryC2!, { status: 'completed', summary: 'c2 ok', reportText: 'c2 ok', endTurnReceived: true });
    await waitUntil(() => store.queryCaseStatus(bc.caseId)?.state === 'waiting');
    assert.equal(store.queryCaseStatus(bc.caseId)?.exit?.reason, 'consult_gathered');
  } finally {
    await cleanup();
  }
});

test('Rework-4：review_loop 顾问只读 continue / answer_human 严禁替代正式评审批准或产生有效交付', async () => {
  const { repoDir, store, enqueueScript, service, cleanup } = await setupEnv('ovsr-rw-advisor-');
  try {
    // 场景 A：implement ask_human 后，resume 指定只读 advisor 答复 -> 绝不可落 effective delivery 或触发 review
    enqueueScript({
      autoSettle: true,
      outcome: {
        status: 'completed',
        summary: 'ask human',
        reportText: '需澄清\n```ovsr-action\n{"action":"ask_human","question":"选方案A还是B?"}\n```',
        endTurnReceived: true,
      },
    });
    const cA = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-rw-adv-a',
        template: 'review_loop',
        brief: 'advisor answer_human guard',
        projectPath: repoDir,
        members: [
          mem('m1', 'author', 'write'),
          mem('r1', 'reviewer', 'read'),
          mem('adv', 'advisor', 'read'),
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(cA.caseId)?.state === 'waiting');
    const stA1 = store.queryCaseStatus(cA.caseId)!;
    assert.equal(stA1.exit?.reason, 'ask_human');
    assert.equal(stA1.currentV, 0);

    enqueueScript({
      autoSettle: true,
      outcome: { status: 'completed', summary: 'advisor note', reportText: '建议选方案A\n```ovsr-action\n{"action":"complete"}\n```', endTurnReceived: true },
    });
    await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-rw-adv-a-res',
        caseId: cA.caseId,
        expectedRevision: stA1.revision,
        targetMembers: ['adv'],
        message: '请顾问评估',
      },
    });
    await waitUntil(() => store.queryCaseStatus(cA.caseId)?.state === 'waiting');
    const stA2 = store.queryCaseStatus(cA.caseId)!;
    assert.equal(stA2.currentV, 0, '只读 advisor 答复绝不可产生有效 delivery 或推进 current_v');
    const detA = store.queryCaseDetail(cA.caseId, { viewer: 'internal_gather', limit: 50 })!;
    assert.equal(detA.runs.some((r) => r.memberId === 'r1'), false, '只读 advisor 完成后绝不可错误触发正式评审');
    await service.handleCall({ op: 'case', input: { action: 'close', requestId: 'req-rw-adv-a-close', caseId: cA.caseId } });

    // 场景 B：正式评审 unverified 后，resume(next='continue', targetMembers=['adv'])，advisor 输出 approve -> 绝不可触发 review_approved
    enqueueScript({
      autoSettle: true,
      outcome: { status: 'completed', summary: 'impl ok', reportText: 'done\n```ovsr-action\n{"action":"complete"}\n```', endTurnReceived: true },
    });
    enqueueScript({
      autoSettle: true,
      outcome: { status: 'completed', summary: 'rev unverified', reportText: '缺证据\n```ovsr-action\n{"action":"complete","outcome":"unverified"}\n```', endTurnReceived: true },
    });
    const cB = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-rw-adv-b',
        template: 'review_loop',
        brief: 'advisor continue review guard',
        projectPath: repoDir,
        members: [
          mem('m1', 'author', 'write'),
          mem('r1', 'reviewer', 'read'),
          mem('adv', 'advisor', 'read'),
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(cB.caseId)?.state === 'waiting');
    const stB1 = store.queryCaseStatus(cB.caseId)!;
    assert.equal(stB1.exit?.reason, 'review_unverified');

    enqueueScript({
      autoSettle: true,
      outcome: { status: 'completed', summary: 'adv fake approve', reportText: '批准\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```', endTurnReceived: true },
    });
    await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-rw-adv-b-res',
        caseId: cB.caseId,
        expectedRevision: stB1.revision,
        next: 'continue',
        targetMembers: ['adv'],
      },
    });
    await waitUntil(() => store.queryCaseStatus(cB.caseId)?.state === 'waiting');
    const stB2 = store.queryCaseStatus(cB.caseId)!;
    assert.notEqual(stB2.exit?.reason, 'review_approved', '顾问只读 continue 绝不可替代正式评审输出 review_approved');
  } finally {
    await cleanup();
  }
});

test('Rework-5：非盲 consult 轮内子 Run 迟答不得阻塞父级齐卷使 Case 永久停在 running', async () => {
  const { repoDir, store, controllers, startedList, enqueueForMember, settleRun, engine, service, cleanup } =
    await setupEnv('ovsr-rw-inline-late-', { inlinePeerCap: true });
  try {
    engine.setPeerServerEndpoint({ port: 12345, mcpEntryPath: '/fake/mcp.mjs', profile: 'next' });
    enqueueForMember('a1', { autoSettle: true, outcome: { status: 'completed', summary: 'a1 ok', reportText: 'a1 ok', endTurnReceived: true } });
    enqueueForMember('a3', { autoSettle: true, outcome: { status: 'completed', summary: 'a3 ok', reportText: 'a3 ok', endTurnReceived: true } });
    enqueueForMember('a2', { autoSettle: false }); // a2 保持运行
    enqueueForMember('a3', { autoSettle: false }); // a3 的第 2 次运行（轮内子 Run）挂起

    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-rw-late-1',
        template: 'consult',
        independentReview: false,
        peerMode: 'inline',
        brief: 'inline late child must not stall case',
        projectPath: repoDir,
        members: [
          mem('a1', 'advisor', 'read'),
          mem('a2', 'advisor', 'read', { canAsk: ['a3'], inlinePeer: true }),
          mem('a3', 'advisor', 'read'),
        ],
      },
    })) as { caseId: string; runIds: string[] };

    const [a1RunId, a2RunId, a3ConsultRunId] = started.runIds;
    await waitUntil(
      () =>
        controllers.has(a2RunId!) &&
        store.queryRunStatus(a1RunId!, 'internal_gather')?.status === 'completed' &&
        store.queryRunStatus(a3ConsultRunId!, 'internal_gather')?.status === 'completed',
    );
    const tokenArg = engine.getPeerTokenForTest(a2RunId!);
    assert.ok(tokenArg, 'a2 应获得轮内临时 token');

    const keepAlive = setTimeout(() => {}, 5_000);
    try {
      await assert.rejects(
        () =>
          engine.handleInlinePeerAsk(
            {
              parentRunId: a2RunId!,
              token: tokenArg,
              to: 'a3',
              question: 'slow check',
              timeoutMs: 50,
            },
            { isDraining: () => false },
          ),
        (err: unknown) => err instanceof ContractError && err.reason === 'PEER_TIMEOUT',
      );
    } finally {
      clearTimeout(keepAlive);
    }

    // 等待轮内子 Run a3 启动
    await waitUntil(() => startedList.some((s) => s.ctx.memberId === 'a3' && s.ctx.runId !== a3ConsultRunId));
    const a3ChildCap = startedList.find((s) => s.ctx.memberId === 'a3' && s.ctx.runId !== a3ConsultRunId)!;

    // 此时子 Run a3 仍在途；让 a2 失败结算 -> Case 必须立即落 waiting/partial_failure（绝不因 a3 滞留 running）
    settleRun(a2RunId!, { status: 'failed', reason: 'a2_err', summary: 'a2 fail' });
    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    assert.equal(store.queryCaseStatus(started.caseId)?.exit?.reason, 'partial_failure');

    // 子 Run a3 随后迟答归档
    settleRun(a3ChildCap.ctx.runId, { status: 'completed', summary: 'late', reportText: 'late reply', endTurnReceived: true });
    await waitUntil(() => store.queryRunStatus(a3ChildCap.ctx.runId, 'internal_gather')?.status === 'completed');
    assert.equal(store.queryCaseStatus(started.caseId)?.state, 'waiting');
  } finally {
    await cleanup();
  }
});

test('Rework-6：同检出并发 Case 各自冻结独立子目录 cwdRel，绝不互相篡改执行目录', async () => {
  const dir = makeTempDir('ovsr-rw-cwd-');
  const rootDir = path.join(dir, 'mono-repo');
  const subA = path.join(rootDir, 'pkg-a');
  const subB = path.join(rootDir, 'pkg-b');
  fs.mkdirSync(subA, { recursive: true });
  fs.mkdirSync(subB, { recursive: true });

  const sharedCheckoutKey = `git:${foldPathKey(rootDir)}`;
  const probeWorkspaceFn = async (cwd: string): Promise<WorkspaceProbeResult> => {
    const rel = path.relative(rootDir, cwd).replace(/\\/g, '/') || '.';
    return {
      cwd,
      checkoutRoot: rootDir,
      checkoutKey: sharedCheckoutKey,
      repoKey: sharedCheckoutKey,
      cwdRel: rel,
      gitState: 'git',
    };
  };

  const { store, startedList, enqueueScript, settleRun, service, cleanup } =
    await setupEnv('ovsr-rw-cwd-inner-', { probeWorkspaceFn });
  try {
    enqueueScript({ autoSettle: false });
    const caseA = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-rw-cwd-a',
        template: 'review_loop',
        brief: 'case A in pkg-a',
        projectPath: subA,
        members: [mem('m1', 'author', 'write'), mem('r1', 'reviewer', 'read')],
      },
    })) as { caseId: string; runIds: string[] };
    await waitUntil(() => startedList.length === 1);
    assert.equal(foldPathKey(startedList[0]!.ctx.cwd ?? ''), foldPathKey(subA));

    enqueueScript({ autoSettle: true, outcome: { status: 'completed', summary: 'b ok', reportText: 'b ok', endTurnReceived: true } });
    const caseB = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-rw-cwd-b',
        template: 'consult',
        brief: 'case B in pkg-b',
        projectPath: subB,
        members: [mem('b1', 'advisor', 'read')],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(caseB.caseId)?.state === 'waiting');
    const bCap = startedList.find((s) => s.ctx.memberId === 'b1')!;
    assert.equal(foldPathKey(bCap.ctx.cwd ?? ''), foldPathKey(subB));

    // 结算 Case A 的 m1 -> 触发 r1 评审，r1 必须仍在 pkg-a，绝不被 Case B 劫持到 pkg-b！
    enqueueScript({
      autoSettle: true,
      outcome: { status: 'completed', summary: 'r1 ok', reportText: 'ok\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```', endTurnReceived: true },
    });
    settleRun(caseA.runIds[0]!, {
      status: 'completed',
      summary: 'm1 done',
      reportText: 'done\n```ovsr-action\n{"action":"complete"}\n```',
      endTurnReceived: true,
    });
    await waitUntil(() => store.queryCaseStatus(caseA.caseId)?.state === 'waiting');
    const r1Cap = startedList.find((s) => s.ctx.memberId === 'r1')!;
    assert.equal(foldPathKey(r1Cap.ctx.cwd ?? ''), foldPathKey(subA), 'Case A 的后续评审必须坚守 pkg-a 目录');
  } finally {
    await cleanup();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Rework-7 & 8：single 支持 members 建案、完整报告 ask_human 解析与 resume(message) 投递；resume 单事务原子失败零 revision 污染且回执与重放一致', async () => {
  const { repoDir, store, startedList, enqueueScript, service, cleanup } =
    await setupEnv('ovsr-rw-single-resume-');
  try {
    enqueueScript({
      autoSettle: true,
      outcome: {
        status: 'completed',
        summary: 'need ruling',
        reportText: '请确认接口\n```ovsr-action\n{"action":"ask_human","question":"是否保留旧字段?"}\n```',
        endTurnReceived: true,
      },
    });
    const mcp = createMcpServer({ env: createNonWorkerEnv() });
    assert.ok(mcp);

    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-rw-single-1',
        template: 'single',
        brief: 'single with members',
        projectPath: repoDir,
        maxRuns: 1,
        members: [mem('solo', 'worker', 'write', { purpose: 'implement' })],
      },
    })) as { caseId: string; runId?: string; runIds: string[] };
    assert.ok(started.runId, 'single 模板 start 必须返回 runId');
    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    const st1 = store.queryCaseStatus(started.caseId)!;
    assert.equal(st1.exit?.reason, 'ask_human', 'single 必须解析完整报告中的 ask_human 而非自动 single_completed');
    assert.equal(st1.remainingRuns, 0);

    // 余额 0 且 extraRuns=0 调 resume -> 单事务前置拒绝 budget_exhausted，零 revision/segment 污染！
    const revBeforeFail = st1.revision;
    const segBeforeFail = st1.segment;
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'resume',
            requestId: 'req-rw-single-res-fail',
            caseId: started.caseId,
            expectedRevision: revBeforeFail,
            message: '保留旧字段',
          },
        }),
      (err: unknown) => err instanceof ContractError && err.reason === 'budget_exhausted',
    );
    const stAfterFail = store.queryCaseStatus(started.caseId)!;
    assert.equal(stAfterFail.state, 'waiting');
    assert.equal(stAfterFail.revision, revBeforeFail, '失败的 resume 严禁递增 revision');
    assert.equal(stAfterFail.segment, segBeforeFail, '失败的 resume 严禁递增 segment');
    assert.equal(store.queryRequest('req-rw-single-res-fail', 'external'), null, '失败的 resume 严禁遗留控制帖');

    // 补 extraRuns=1 + message 恢复 -> 首次回执、同 requestId 重放与 query(request) 完全一致，且 resume.message 送达 Worker！
    enqueueScript({
      autoSettle: true,
      outcome: { status: 'completed', summary: 'done', reportText: '完成\n```ovsr-action\n{"action":"complete"}\n```', endTurnReceived: true },
    });
    const resFirst = (await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-rw-single-res-ok',
        caseId: started.caseId,
        expectedRevision: revBeforeFail,
        extraRuns: 1,
        message: 'HUMAN_DIRECTIVE_KEEP_LEGACY_FIELD',
      },
    })) as { state: string; revision: number; segment: number; runIds: string[]; replayed: boolean };
    assert.equal(resFirst.state, 'running');
    assert.equal(resFirst.revision, revBeforeFail + 1);
    assert.equal(resFirst.segment, segBeforeFail + 1);
    assert.equal(resFirst.runIds.length, 1);

    const resReplay = (await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-rw-single-res-ok',
        caseId: started.caseId,
        expectedRevision: revBeforeFail,
        extraRuns: 1,
        message: 'HUMAN_DIRECTIVE_KEEP_LEGACY_FIELD',
      },
    })) as { state: string; revision: number; segment: number; runIds: string[]; replayed: boolean };
    assert.equal(resReplay.replayed, true);
    assert.equal(resReplay.state, resFirst.state);
    assert.equal(resReplay.revision, resFirst.revision);
    assert.deepEqual(resReplay.runIds, resFirst.runIds);

    const reqSnap = store.queryRequest('req-rw-single-res-ok', 'external')!;
    assert.equal(reqSnap.receipt['state'], 'running');
    assert.equal(reqSnap.receipt['revision'], resFirst.revision);
    assert.deepEqual(reqSnap.receipt['runIds'], resFirst.runIds);

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'closed');
    const secondCap = startedList.find((s) => s.ctx.runId === resFirst.runIds[0])!;
    assert.ok(
      (secondCap.ctx.rawPrompt ?? '').includes('HUMAN_DIRECTIVE_KEEP_LEGACY_FIELD'),
      'single 恢复后的 Worker 提示词必须包含 resume.message',
    );
  } finally {
    await cleanup();
  }
});
