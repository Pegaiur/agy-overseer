// tests/integration/wait/wait-orchestrator.test.mjs — wait-orchestrator 编排闭环集成测试（统一复用 ServiceHarness/FakeDriver/McpHarness，零手写静态 capabilities）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createWaitHub } from '../../../src/mcp/wait-hub.mjs';
import { ERROR_CODES, parseInput } from '../../../src/shared/contract.mjs';
import { assertNoLeaks } from '../../support/asserts.mjs';
import { delay, waitFor, withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createMcpHarness, makeInitReq, makeTestHost } from '../../support/harness/mcp.mjs';
import { createServiceHarness } from '../../support/harness/service.mjs';

function makeActor(projectIds = ['proj-1'], conversationId = 'conv-wait-int') {
  return { subject: `app-root:${conversationId}`, conversationId, projectIds };
}

function createWaitCaseHarness(t, { instanceId = 'inst-wait-int' } = {}) {
  const pendingControllers = new Map();
  const makeDriver = (id) => createFakeDriver({
    id,
    onStart(spec, _ctx, { finish }) {
      pendingControllers.set(spec.runId, finish);
    },
  });
  const harness = createServiceHarness(t, {
    instanceId,
    withSignals: true,
    drivers: [makeDriver('codex-gpt'), makeDriver('agy-acp')],
  });
  harness.registerBeforeDispose(() => {
    for (const finish of pendingControllers.values()) {
      finish({ status: 'cancelled', reason: 'test_cleanup' });
    }
    pendingControllers.clear();
  });
  const waitHub = createWaitHub({ signalsDir: harness.signalsDir });
  t.after(() => waitHub.close());
  const keepAlive = setInterval(() => {}, 50);
  t.after(() => clearInterval(keepAlive));

  return {
    ...harness,
    waitHub,
    pendingControllers,
    async settle(runId, outcome = { status: 'completed', reason: 'completed', result: { preview: '完成' } }) {
      await waitFor(() => pendingControllers.has(runId), { timeoutMs: 2000, label: `控制器 ${runId} 就绪` });
      const fn = pendingControllers.get(runId);
      pendingControllers.delete(runId);
      fn(outcome);
    },
  };
}

test('1. overseer_wait：watcher 即时唤醒、mode=any 仅将 pending 入 nextWait 且零泄漏', async (t) => {
  const h = createWaitCaseHarness(t);
  const actor = makeActor();
  const mcp = await createMcpHarness(t, {
    host: makeTestHost({ pluginRoot: h.rootDir, pluginData: h.rootDir }),
    principal: actor,
    ipc: { call: (req) => h.service.call(req) },
    waitHub: h.waitHub,
    waitSlowTickMs: 5000,
  });

  const r1 = await h.service.call({ actor, op: 'dispatch', input: { requestId: 'req-w1', projectId: 'proj-1', profile: 'gpt-expert', prompt: 't1' } });
  const r2 = await h.service.call({ actor, op: 'dispatch', input: { requestId: 'req-w2', projectId: 'proj-1', profile: 'gpt-expert', prompt: 't2' } });
  const run1 = r1.data.runId;
  const run2 = r2.data.runId;

  const waitPromise = mcp.callTool('overseer_wait', {
    targets: [{ kind: 'run', runId: run1 }, { kind: 'run', runId: run2 }],
    mode: 'any',
    timeoutSec: 10,
  });
  await delay(40);
  await h.settle(run1, { status: 'completed', reason: 'completed', result: { preview: 'r1 done' } });

  const sc = (await waitPromise).result.structuredContent;
  assert.equal(sc.ok, true);
  assert.equal(sc.data.tool, 'overseer_wait');
  assert.equal(sc.data.timedOut, false);
  assert.equal(sc.data.items.find((i) => i.ref === run1).state, 'settled');
  assert.equal(sc.data.items.find((i) => i.ref === run2).state, 'pending');
  assert.equal(sc.data.counts.settled, 1);
  assert.equal(sc.data.counts.pending, 1);
  assert.deepEqual(sc.data.nextWait, {
    tool: 'overseer_wait',
    arguments: { targets: [{ kind: 'run', runId: run2 }], mode: 'any', timeoutSec: 10 },
  });
  assert.equal(h.waitHub.getSubscriberCount(), 0);
  assert.equal(h.waitHub.hasActiveWatcher(), false);
});

test('2. 15s 慢速兜底（缩放至 50ms）：覆盖缺信号与旧合法 .done 残留', async (t) => {
  const h = createWaitCaseHarness(t);
  const actor = makeActor();
  const mcp = await createMcpHarness(t, {
    host: makeTestHost({ pluginRoot: h.rootDir, pluginData: h.rootDir }),
    principal: actor,
    ipc: { call: (req) => h.service.call(req) },
    waitHub: h.waitHub,
    waitSlowTickMs: 50,
  });

  const d1 = await h.service.call({ actor, op: 'dispatch', input: { requestId: 'req-slow-1', projectId: 'proj-1', profile: 'gpt-expert', prompt: 't' } });
  const run1 = d1.data.runId;
  const wait1 = mcp.callTool('overseer_wait', { targets: [{ kind: 'run', runId: run1 }], timeoutSec: 5 });
  await delay(25);
  fs.rmSync(h.signalsDir, { recursive: true, force: true });
  fs.mkdirSync(h.signalsDir, { recursive: true });
  h.store.settleRun({ runId: run1, instanceId: 'inst-wait-int', status: 'completed', reason: 'completed' });
  fs.rmSync(path.join(h.signalsDir, `${run1}.done`), { force: true });
  const resp1 = await wait1;
  assert.equal(resp1.result.structuredContent.data.items[0].state, 'settled');
  assert.equal(resp1.result.structuredContent.data.timedOut, false);

  const d2 = await h.service.call({ actor, op: 'dispatch', input: { requestId: 'req-slow-2', projectId: 'proj-1', profile: 'gpt-expert', prompt: 't2' } });
  const run2 = d2.data.runId;
  fs.writeFileSync(path.join(h.signalsDir, `${run2}.done`), JSON.stringify({ v: 1, runId: run2, status: 'completed', endedAt: Date.now() }), 'utf8');
  const wait2 = mcp.callTool('overseer_wait', { targets: [{ kind: 'run', runId: run2 }], timeoutSec: 5 });
  await delay(30);
  await h.settle(run2);
  const resp2 = await wait2;
  assert.equal(resp2.result.structuredContent.data.items[0].state, 'settled');
  assert.equal(resp2.result.structuredContent.data.timedOut, false);
});

test('3. 委托 Case 分段等待：waiting -> awaiting_human、resume 后旧段 superseded、未来段/缺段 error 与真实 v4 submit_wait 闭环', async (t) => {
  const h = createWaitCaseHarness(t);
  const actor = makeActor();
  const startRes = h.store.startCase({
    actor,
    kind: 'case',
    input: parseInput('case', {
      action: 'start',
      requestId: 'req-case-seg1',
      projectId: 'proj-1',
      template: 'salon',
      brief: '段号测试',
      startMode: 'sequential',
      members: [
        { id: 'a', alias: 'A', profile: 'agy-expert', purpose: 'research', access: 'read' },
        { id: 'b', alias: 'B', profile: 'gpt-expert', purpose: 'research', access: 'read' },
      ],
    }),
    project: { projectId: 'proj-1', root: h.projRoot },
    instanceId: 'inst-wait-int',
    initialRuns: [],
  });
  const caseId = startRes.case.id;
  assert.equal(startRes.receipt.segment, 1);
  assert.equal(startRes.receipt.waitId, `${caseId}.s1`);

  const mcp = await createMcpHarness(t, {
    host: makeTestHost({ pluginRoot: h.rootDir, pluginData: h.rootDir }),
    principal: actor,
    ipc: { call: (req) => h.service.call(req) },
    waitHub: h.waitHub,
    waitSlowTickMs: 50,
  });

  h.store.controlCase({ actor, input: { action: 'pause', requestId: 'req-case-pause1', caseId, expectedRevision: 1, reason: 'ask_human' } });
  const awaitItem = (await mcp.callTool('overseer_wait', { targets: [{ kind: 'case', caseId, segment: 1 }], timeoutSec: 5 })).result.structuredContent.data.items[0];
  assert.equal(awaitItem.state, 'awaiting_human');
  assert.equal(awaitItem.caseState, 'waiting');
  assert.equal(awaitItem.waitId, `${caseId}.s1`);

  const resumed = h.store.controlCase({ actor, input: { action: 'resume', requestId: 'req-case-seg2', caseId, expectedRevision: 2, message: '继续第二段' } });
  assert.equal(resumed.receipt.segment, 2);
  assert.equal(resumed.receipt.waitId, `${caseId}.s2`);

  const supResp = await mcp.callTool('overseer_wait', {
    targets: [{ kind: 'case', caseId, segment: 1 }, { kind: 'case', caseId, segment: 3 }],
    requestIds: ['req-case-seg1'],
    mode: 'all',
    timeoutSec: 5,
  });
  const supData = supResp.result.structuredContent.data;
  assert.equal(supData.counts.total, 2);
  assert.equal(supData.counts.superseded, 1);
  assert.equal(supData.counts.error, 1);
  const oldTarget = supData.items.find((i) => i.ref === `${caseId}.s1`);
  assert.equal(oldTarget.state, 'superseded');
  assert.equal(oldTarget.targetSegment, 1);
  assert.equal(oldTarget.currentSegment, 2);
  assert.equal(oldTarget.waitId, `${caseId}.s1`);
  assert.equal(Object.hasOwn(oldTarget, 'status'), false);
  const futureTarget = supData.items.find((i) => i.ref === `${caseId}.s3`);
  assert.equal(futureTarget.state, 'error');
  assert.equal(futureTarget.errorCode, ERROR_CODES.INVALID_INPUT);
  assert.ok(supData.aliases.some((a) => a.ref === 'req-case-seg1' && a.targetKey === `case:${caseId}:s1` && a.segment === 1 && a.waitId === `${caseId}.s1`));
  assert.equal(supData.nextWait, null);

  // 真实 v4 submit_wait(dispatch) 闭环
  const swPromise = mcp.callTool('overseer_submit_wait', {
    requestId: 'req-real-sw-d1',
    projectId: 'proj-1',
    profile: 'gpt-expert',
    prompt: '真实闭环',
    timeoutSec: 5,
  });
  const rec = await waitFor(
    () => {
      const found = h.store.getRequest('req-real-sw-d1');
      return found?.receipt?.runId ? found : null;
    },
    { timeoutMs: 2000, label: 'submit_wait 请求入账' },
  );
  await h.settle(rec.receipt.runId, { status: 'completed', reason: 'completed', result: { preview: 'real-ok' } });
  const swResp = await swPromise;
  assert.equal(swResp.result.structuredContent.ok, true);
  assert.equal(swResp.result.structuredContent.data.items[0].state, 'settled');
  assert.equal(swResp.result.structuredContent.data.receipt.status, 'completed');

  // 旧 Sidecar 缺段号 -> error
  const oldMcp = await createMcpHarness(t, {
    host: makeTestHost({ pluginRoot: h.rootDir, pluginData: h.rootDir }),
    principal: actor,
    waitHub: h.waitHub,
    waitSlowTickMs: 50,
    ipc: {
      async call({ input }) {
        if (input.view === 'case_status') return { ok: true, data: { caseId: 'old-case', state: 'running' } };
        return { ok: true, data: { caseId: 'old-case', state: 'running', segment: 2 } };
      },
    },
  });
  const oldResp = await oldMcp.callTool('overseer_wait', {
    targets: [{ kind: 'case', caseId: 'old-case' }],
    requestIds: ['req-old-case'],
    mode: 'all',
    timeoutSec: 5,
  });
  assert.ok(oldResp.result.structuredContent.data.items.every((i) => i.state === 'error' && typeof i.errorCode === 'string'));
  assert.equal(oldResp.result.structuredContent.data.nextWait, null);
});

test('4. overseer_submit_wait 状态矩阵：禁 pause/close/release 零 IPC、过滤 advisories 与写后取消抑制', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-submit-wait-');
  const signalsDir = path.join(tmpDir, 'signals');
  fs.mkdirSync(signalsDir, { recursive: true });
  const waitHub = createWaitHub({ signalsDir });
  t.after(() => waitHub.close());

  let ipcCalls = 0;
  const guardMcp = await createMcpHarness(t, {
    host: makeTestHost({ pluginRoot: tmpDir, pluginData: tmpDir }),
    waitHub,
    ipc: { async callWithMeta() { ipcCalls += 1; return { result: { ok: true, data: {} }, writeDispatched: true }; } },
  });
  for (const forbidden of [
    { action: 'pause', requestId: 'r-pause', caseId: 'c1', expectedRevision: 1 },
    { action: 'close', requestId: 'r-close', caseId: 'c1', expectedRevision: 1 },
    { action: 'release', requestId: 'r-rel', caseId: 'c1', expectedRevision: 1, runId: 'r1' },
  ]) {
    const errResp = await guardMcp.callTool('overseer_submit_wait', forbidden);
    assert.equal(errResp.error.code, -32602);
    assert.equal(errResp.error.data.code, ERROR_CODES.INVALID_INPUT);
  }
  assert.equal(ipcCalls, 0);

  const advQueries = [];
  const advMcp = await createMcpHarness(t, {
    host: makeTestHost({ pluginRoot: tmpDir, pluginData: tmpDir }),
    waitHub,
    ipc: {
      async callWithMeta({ op, input }) {
        if (op === 'dispatch') {
          return {
            writeDispatched: true,
            aborted: false,
            result: {
              ok: true,
              data: {
                accepted: true,
                runId: 'run-secret-1',
                caseId: 'case-secret-1',
                requestId: input.requestId,
                projectId: 'proj-1',
                status: 'running',
                threadId: null,
                advisories: [{ code: 'active_case_overlap', projectIds: ['proj-1', 'proj-secret'] }],
              },
            },
          };
        }
        advQueries.push(input.view);
        if (input.view === 'request') {
          return {
            writeDispatched: true,
            aborted: false,
            result: { ok: true, data: { accepted: true, runId: 'run-secret-1', caseId: 'case-secret-1', requestId: input.requestId, projectId: 'proj-1', status: 'completed', threadId: 'thread-gpt-fresh' } },
          };
        }
        return {
          writeDispatched: true,
          aborted: false,
          result: { ok: true, data: { runId: 'run-secret-1', status: 'completed', threadId: 'thread-gpt-fresh', activityText: 'done', updatedAt: 10 } },
        };
      },
    },
  });
  const okResp = await advMcp.callTool('overseer_submit_wait', { requestId: 'req-adv-1', projectId: 'proj-1', profile: 'gpt-expert', prompt: 'hi' });
  assert.equal(okResp.result.structuredContent.ok, true);
  assert.equal(okResp.result.structuredContent.data.items[0].state, 'settled');
  assert.ok(advQueries.includes('request'));
  assert.equal(okResp.result.structuredContent.data.receipt.status, 'completed');
  assert.equal(okResp.result.structuredContent.data.receipt.threadId, 'thread-gpt-fresh');
  assert.deepEqual(okResp.result.structuredContent.data.advisories, [{ code: 'active_case_overlap', projectIds: ['proj-1', 'proj-secret'] }]);

  // 写已发后收取消：有界等写完成（不中止写），不起新终核，抑制回包
  let writeFinished = false;
  let finalVerifyQueried = false;
  const cancelAfterWriteCtl = new AbortController();
  const cancelWriteMcp = await createMcpHarness(t, {
    host: makeTestHost({ pluginRoot: tmpDir, pluginData: tmpDir }),
    waitHub,
    ipc: {
      async callWithMeta({ op }) {
        if (op === 'dispatch') {
          await delay(25);
          cancelAfterWriteCtl.abort();
          await delay(25);
          writeFinished = true;
          return { writeDispatched: true, aborted: false, result: { ok: true, data: { accepted: true, runId: 'r-w', requestId: 'req-cw', projectId: 'proj-1', status: 'running' } } };
        }
        finalVerifyQueried = true;
        return { writeDispatched: true, aborted: false, result: { ok: true, data: { runId: 'r-w', status: 'running' } } };
      },
    },
  });
  const cancelledResp = await cancelWriteMcp.callTool(
    'overseer_submit_wait',
    { requestId: 'req-cw', projectId: 'proj-1', profile: 'gpt-expert', prompt: 'hi' },
    { signal: cancelAfterWriteCtl.signal },
  );
  assert.equal(writeFinished, true);
  assert.equal(finalVerifyQueried, false);
  assert.equal(cancelledResp, null);
});

test('5. P0/P1 回归：截止线零泄 raw reason、submit_wait 异常终核 fail-closed、锁段重绑防护、同目标归并与 mode:all', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-wait-p0p1-');
  const signalsDir = path.join(tmpDir, 'signals');
  fs.mkdirSync(signalsDir, { recursive: true });
  const waitHub = createWaitHub({ signalsDir });
  t.after(() => waitHub.close());
  const host = makeTestHost({ pluginRoot: tmpDir, pluginData: tmpDir });

  await t.test('5a. 终核推进越过截止线 fail-closed 零泄露', async () => {
    let mono = 0;
    let called = false;
    const mcp = await createMcpHarness(t, {
      host,
      waitHub,
      nowMono: () => mono,
      waitHardBudgetMs: 60_000,
      waitFinalVerifyGraceMs: 1000,
      waitSlowTickMs: 60_000,
      ipc: {
        async callWithMeta(_req, opts) {
          if (opts?.useCache === false) {
            called = true;
            mono = 5000;
            return { writeDispatched: true, aborted: false, result: { ok: true, data: { caseId: 'case-p01', state: 'running', segment: 7, waitId: 'case-p01.s7', reason: 'SECRET_BIZ_SEG_7' } } };
          }
          mono = 1000;
          return { writeDispatched: true, aborted: false, result: { ok: true, data: { caseId: 'case-p01', state: 'running', segment: 7, waitId: 'case-p01.s7', reason: 'wait-phase' } } };
        },
      },
    });
    const resp = await mcp.callTool('overseer_wait', { targets: [{ kind: 'case', caseId: 'case-p01', segment: 7 }], timeoutSec: 1 });
    assert.equal(called, true);
    assertNoLeaks(resp.result.content[0].text, ['SECRET_BIZ_SEG_7', 'wait-phase'], '截止线超限回包');
    assert.equal(resp.result.structuredContent.data.items[0].state, 'error');
    assert.equal(resp.result.structuredContent.data.aliases.length, 0);
  });

  await t.test('5b. submit_wait 异常终核响应矩阵一律 fail-closed', async () => {
    for (const badFinal of [
      { label: 'empty_data', requestData: {}, statusData: {} },
      { label: 'run_mismatch', requestData: { runId: 'OTHER-RUN', requestId: 'req-bad', status: 'completed' }, statusData: { runId: 'OTHER-RUN', status: 'completed' } },
      { label: 'invalid_status', requestData: { runId: 'run-orig', requestId: 'req-bad', status: 'bogus_state' }, statusData: { runId: 'run-orig', status: 'bogus_state' } },
      { label: 'valid_request_bad_status', requestData: { runId: 'run-orig', requestId: 'req-bad', status: 'completed' }, statusData: { runId: 'run-orig', status: 'bogus_state' } },
      { label: 'missing_request_id', requestData: { runId: 'run-orig', status: 'completed' }, statusData: { runId: 'run-orig', status: 'completed' } },
      { label: 'dispatch_wrongly_returns_case_only', requestData: { caseId: 'case-wrong', requestId: 'req-bad', segment: 1, waitId: 'case-wrong.s1', state: 'closed' }, statusData: { caseId: 'case-wrong', segment: 1, waitId: 'case-wrong.s1', state: 'closed' } },
    ]) {
      const mcp = await createMcpHarness(t, {
        host,
        waitHub,
        ipc: {
          async callWithMeta({ op, input }) {
            if (op === 'dispatch') {
              return { writeDispatched: true, aborted: false, result: { ok: true, data: { accepted: true, runId: 'run-orig', requestId: input.requestId, status: 'completed' } } };
            }
            return { writeDispatched: true, aborted: false, result: { ok: true, data: input.view === 'request' ? badFinal.requestData : badFinal.statusData } };
          },
        },
      });
      const r = await mcp.callTool('overseer_submit_wait', { requestId: 'req-bad', projectId: 'proj-1', profile: 'gpt-expert', prompt: 'hi' });
      const sc = r.result.structuredContent;
      assert.equal('receipt' in sc.data, false, badFinal.label);
      assert.equal(sc.data.items[0].state, 'error', badFinal.label);
    }
  });

  await t.test('5c. 缺 requestSegment 且无 accepted:true 拒回落、waiting 刷新 unresolvedRunIds 与 superseded', async () => {
    const startCaseArgs = (reqId) => ({
      action: 'start',
      requestId: reqId,
      projectId: 'proj-1',
      template: 'salon',
      brief: 'test',
      members: [{ id: 'a', profile: 'agy-expert' }, { id: 'b', profile: 'gpt-expert' }],
    });

    const missingSegMcp = await createMcpHarness(t, {
      host,
      waitHub,
      ipc: { async callWithMeta() { return { writeDispatched: true, aborted: false, result: { ok: true, data: { caseId: 'case-noseg', segment: 2, waitId: 'case-noseg.s2', state: 'running' } } }; } },
    });
    const missingSegData = (await missingSegMcp.callTool('overseer_submit_wait', startCaseArgs('req-noseg'))).result.structuredContent.data;
    assert.equal(missingSegData.items[0].state, 'error');
    assert.equal('receipt' in missingSegData, false);

    const awaitMcp = await createMcpHarness(t, {
      host,
      waitHub,
      ipc: {
        async callWithMeta({ op, input }) {
          if (op === 'case') {
            return { writeDispatched: true, aborted: false, result: { ok: true, data: { accepted: true, caseId: 'case-ah', requestId: input.requestId, segment: 1, waitId: 'case-ah.s1', requestSegment: 1, requestWaitId: 'case-ah.s1', revision: 1, state: 'waiting' } } };
          }
          if (input.view === 'request') {
            return { writeDispatched: true, aborted: false, result: { ok: true, data: { accepted: true, caseId: 'case-ah', requestId: 'req-ah', segment: 1, waitId: 'case-ah.s1', requestSegment: 1, requestWaitId: 'case-ah.s1', revision: 1, state: 'waiting' } } };
          }
          return { writeDispatched: true, aborted: false, result: { ok: true, data: { caseId: 'case-ah', segment: 1, waitId: 'case-ah.s1', revision: 3, state: 'waiting', unresolvedRunIds: ['r-ext-1'] } } };
        },
      },
    });
    const ahData = (await awaitMcp.callTool('overseer_submit_wait', startCaseArgs('req-ah'))).result.structuredContent.data;
    assert.equal(ahData.items[0].state, 'awaiting_human');
    assert.equal(ahData.items[0].caseState, 'waiting');
    assert.ok(ahData.items[0].summary.includes('r-ext-1'));
    assert.equal(ahData.receipt.revision, 3);
    assert.deepEqual(ahData.receipt.unresolvedRunIds, ['r-ext-1']);

    const supSubmitMcp = await createMcpHarness(t, {
      host,
      waitHub,
      ipc: {
        async callWithMeta({ op, input }) {
          if (op === 'case') {
            return { writeDispatched: true, aborted: false, result: { ok: true, data: { accepted: true, caseId: 'case-sup', requestId: input.requestId, segment: 1, waitId: 'case-sup.s1', requestSegment: 1, requestWaitId: 'case-sup.s1', state: 'waiting' } } };
          }
          return { writeDispatched: true, aborted: false, result: { ok: true, data: { accepted: true, caseId: 'case-sup', requestId: 'req-sup-sub', segment: 2, waitId: 'case-sup.s2', requestSegment: 1, requestWaitId: 'case-sup.s1', state: 'closed' } } };
        },
      },
    });
    const supSubData = (await supSubmitMcp.callTool('overseer_submit_wait', startCaseArgs('req-sup-sub'))).result.structuredContent.data;
    assert.equal(supSubData.items[0].state, 'superseded');
    assert.equal(Object.hasOwn(supSubData.items[0], 'status'), false);
    assert.equal(supSubData.items[0].waitId, 'case-sup.s1');
    assert.equal(supSubData.aliases[0].targetKey, 'case:case-sup:s1');
    assert.equal(supSubData.receipt.segment, 2);
    assert.equal(supSubData.receipt.state, 'closed');
  });

  await t.test('5d. mode=any 入口锁省略段号 Case 与离线不阻塞兄弟 Run', async () => {
    let caseSeg = 1;
    let casePolls = 0;
    const anyLockMcp = await createMcpHarness(t, {
      host,
      waitHub,
      waitSlowTickMs: 60_000,
      ipc: {
        async callWithMeta({ input }) {
          if (input.view === 'status') return { writeDispatched: true, aborted: false, result: { ok: true, data: { runId: 'run-fast', status: 'completed', updatedAt: 1 } } };
          casePolls += 1;
          const cur = caseSeg;
          if (casePolls === 1) caseSeg = 2;
          return { writeDispatched: true, aborted: false, result: { ok: true, data: { caseId: 'case-lock', segment: cur, waitId: `case-lock.s${cur}`, state: 'running', updatedAt: cur } } };
        },
      },
    });
    const lockItem = (await anyLockMcp.callTool('overseer_wait', { targets: [{ kind: 'run', runId: 'run-fast' }, { kind: 'case', caseId: 'case-lock' }], mode: 'any', timeoutSec: 5 })).result.structuredContent.data.items.find((i) => i.ref === 'case-lock');
    assert.equal(lockItem.state, 'superseded');
    assert.equal(lockItem.targetSegment, 1);
    assert.equal(lockItem.currentSegment, 2);

    let offCalls = 0;
    const offMcp = await createMcpHarness(t, {
      host,
      waitHub,
      waitSlowTickMs: 60_000,
      ipc: {
        async callWithMeta({ input }) {
          if (input.view === 'case_status') {
            offCalls += 1;
            if (offCalls === 1) return { writeDispatched: false, aborted: false, result: { ok: false, error: { code: ERROR_CODES.SIDECAR_OFFLINE, message: 'offline', next: 'refresh' } } };
            return { writeDispatched: true, aborted: false, result: { ok: true, data: { caseId: 'case-off', segment: 2, waitId: 'case-off.s2', state: 'running' } } };
          }
          return { writeDispatched: true, aborted: false, result: { ok: true, data: { runId: 'run-done-sib', status: 'completed', updatedAt: 1 } } };
        },
      },
    });
    const offItems = (await offMcp.callTool('overseer_wait', { targets: [{ kind: 'case', caseId: 'case-off' }, { kind: 'run', runId: 'run-done-sib' }], mode: 'any', timeoutSec: 5 })).result.structuredContent.data.items;
    assert.equal(offItems.find((i) => i.ref === 'case-off').state, 'error');
    assert.equal(offItems.find((i) => i.ref === 'run-done-sib').state, 'settled');
    assert.equal(offCalls, 1);
  });

  await t.test('5e. 同目标多引用归并防重复终核、mode=all 双目标顺序完成与 nextWait 保留 mode=all', async (st) => {
    let statusCallsForMerge = 0;
    const mergeMcp = await createMcpHarness(st, {
      host,
      waitHub,
      waitSlowTickMs: 60_000,
      ipc: {
        async callWithMeta({ input }) {
          if (input.view === 'request') return { writeDispatched: true, aborted: false, result: { ok: true, data: { runId: 'run-merge', requestId: 'req-merge', status: 'completed' } } };
          statusCallsForMerge += 1;
          return { writeDispatched: true, aborted: false, result: { ok: true, data: { runId: 'run-merge', status: statusCallsForMerge <= 2 ? 'completed' : 'running', updatedAt: statusCallsForMerge } } };
        },
      },
    });
    const mergeData = (await mergeMcp.callTool('overseer_wait', { targets: [{ kind: 'run', runId: 'run-merge' }], requestIds: ['req-merge'], mode: 'all', timeoutSec: 5 })).result.structuredContent.data;
    assert.equal(mergeData.counts.total, 1);
    assert.equal(mergeData.items[0].state, 'settled');
    assert.equal(mergeData.aliases.length, 2);

    let modeClock = 0;
    const allModeMcp = await createMcpHarness(st, {
      host,
      waitHub,
      nowMono: () => modeClock,
      waitSlowTickMs: 60_000,
      ipc: {
        async callWithMeta({ input }) {
          modeClock += 600;
          return { writeDispatched: true, aborted: false, result: { ok: true, data: { runId: input.runId, status: 'running', updatedAt: 1 } } };
        },
      },
    });
    const allResp = await allModeMcp.callTool('overseer_wait', { targets: [{ kind: 'run', runId: 'r-all-1' }, { kind: 'run', runId: 'r-all-2' }], mode: 'all', timeoutSec: 1 });
    assert.equal(allResp.result.structuredContent.data.nextWait.arguments.mode, 'all');

    // mode=all 真实先后完成闭环：仅完成首个目标时不得提前返回，直至双目标全部终态才返回 timedOut:false 且双 settled
    const seqHarness = createWaitCaseHarness(st, { instanceId: 'inst-wait-all-seq' });
    const seqActor = makeActor();
    const d1 = await seqHarness.service.call({ actor: seqActor, op: 'dispatch', input: { requestId: 'req-all-seq-1', projectId: 'proj-1', profile: 'gpt-expert', prompt: 't1' } });
    const d2 = await seqHarness.service.call({ actor: seqActor, op: 'dispatch', input: { requestId: 'req-all-seq-2', projectId: 'proj-1', profile: 'gpt-expert', prompt: 't2' } });
    const seqRun1 = d1.data.runId;
    const seqRun2 = d2.data.runId;

    const initialChecked = new Set();
    let firstObservedCompleted = false;
    const seqMcp = await createMcpHarness(st, {
      host: makeTestHost({ pluginRoot: seqHarness.rootDir, pluginData: seqHarness.rootDir }),
      principal: seqActor,
      waitHub: seqHarness.waitHub,
      waitSlowTickMs: 5000,
      ipc: {
        async call(req) {
          const res = await seqHarness.service.call(req);
          if (req.op === 'query' && req.input?.view === 'status' && res?.ok) {
            initialChecked.add(req.input.runId);
            if (req.input.runId === seqRun1 && res.data?.status === 'completed') {
              firstObservedCompleted = true;
            }
          }
          return res;
        },
      },
    });

    let waitResolved = false;
    const allSeqPromise = seqMcp.callTool('overseer_wait', {
      targets: [{ kind: 'run', runId: seqRun1 }, { kind: 'run', runId: seqRun2 }],
      mode: 'all',
      timeoutSec: 10,
    }).then((resp) => {
      waitResolved = true;
      return resp;
    });
    await waitFor(() => initialChecked.has(seqRun1) && initialChecked.has(seqRun2), { timeoutMs: 2000, label: 'mode=all 初轮双目标已查询' });
    await seqHarness.settle(seqRun1, { status: 'completed', reason: 'completed', result: { preview: 'first done' } });
    await waitFor(() => firstObservedCompleted || waitResolved, { timeoutMs: 2000, label: 'mode=all 观测首个目标完成' });
    await delay(50);
    assert.equal(firstObservedCompleted, true, '应先观测到首个目标完成');
    assert.equal(waitResolved, false, 'mode=all 仅完成首个目标时不得提前返回');

    await seqHarness.settle(seqRun2, { status: 'completed', reason: 'completed', result: { preview: 'second done' } });
    const allSeqSc = (await allSeqPromise).result.structuredContent;
    assert.equal(allSeqSc.ok, true);
    assert.equal(allSeqSc.data.timedOut, false);
    assert.equal(allSeqSc.data.nextWait, null);
    assert.equal(allSeqSc.data.counts.settled, 2);
    assert.equal(allSeqSc.data.counts.pending, 0);
    assert.equal(allSeqSc.data.items.find((i) => i.ref === seqRun1).state, 'settled');
    assert.equal(allSeqSc.data.items.find((i) => i.ref === seqRun2).state, 'settled');
    assert.equal(seqHarness.waitHub.getSubscriberCount(), 0);
  });
});

test('6. 终返 advisories 白名单重建剥离嵌套字段与 sessionRoot 透传', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-wait-adv-v4-');
  const signalsDir = path.join(tmpDir, 'signals');
  const sessionWsDir = path.join(tmpDir, 'session-ws');
  fs.mkdirSync(signalsDir, { recursive: true });
  fs.mkdirSync(sessionWsDir, { recursive: true });
  const waitHub = createWaitHub({ signalsDir });
  t.after(() => waitHub.close());

  const seenReqs = [];
  const mcp = await createMcpHarness(t, {
    init: false,
    host: makeTestHost({ pluginRoot: tmpDir, pluginData: tmpDir }),
    waitHub,
    ipc: {
      async callWithMeta(req) {
        seenReqs.push(req);
        if (req.op === 'dispatch') {
          return {
            writeDispatched: true,
            aborted: false,
            result: {
              ok: true,
              data: {
                accepted: true,
                runId: 'run-sr-1',
                caseId: 'case-sr-1',
                requestId: req.input.requestId,
                status: 'completed',
                advisories: [
                  { code: 'active_case_overlap', projectIds: ['proj-1'], extra: 'stripped' },
                  { code: 'worktree_buffer_full', projectIds: ['proj-1'], contacts: [{ runId: 'leak' }] },
                  { code: 'bogus_code', projectIds: ['proj-1'] },
                ],
              },
            },
          };
        }
        if (req.input.view === 'request') {
          return { writeDispatched: false, aborted: false, result: { ok: true, data: { accepted: true, runId: 'run-sr-1', caseId: 'case-sr-1', requestId: req.input.requestId, status: 'completed' } } };
        }
        return { writeDispatched: false, aborted: false, result: { ok: true, data: { runId: 'run-sr-1', status: 'completed', updatedAt: 1 } } };
      },
    },
  });
  const h = mcp.attachStdio();
  h.send(makeInitReq(1, { roots: { listChanged: true } }));
  await h.waitFrame((m) => m.id === 1);
  h.send({
    jsonrpc: '2.0',
    id: 'sr-test',
    method: 'tools/call',
    params: { name: 'overseer_submit_wait', arguments: { requestId: 'req-sr-1', profile: 'gpt-expert', prompt: 'hi', timeoutSec: 1 } },
  });
  const rootsReq = await h.waitFrame((m) => m.method === 'roots/list');
  h.send({ jsonrpc: '2.0', id: rootsReq.id, result: { roots: [{ uri: `file:///${sessionWsDir.replace(/\\/g, '/')}` }] } });
  const srResp = await h.waitFrame((m) => m.id === 'sr-test', 2000);
  assert.equal(srResp.result.structuredContent.ok, true);
  assert.equal(seenReqs[0].sessionRoot.toLowerCase(), sessionWsDir.toLowerCase());
  assert.deepEqual(srResp.result.structuredContent.data.advisories, [
    { code: 'active_case_overlap', projectIds: ['proj-1'] },
    { code: 'worktree_buffer_full', projectIds: ['proj-1'] },
  ]);
  h.close();
});
