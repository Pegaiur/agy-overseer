// ACP 驱动共享生命周期契约套件：供 agy-acp 与 hermes-acp 共用。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { assertStopEvidence } from '../asserts.mjs';
import { withTempDir } from '../env.mjs';
import { createAcpRecorder } from '../fakes/acp-proc.mjs';

export const STOP_EVIDENCE_KEYS = Object.freeze([
  'protocolStop',
  'forced',
  'killExit',
  'exitSeen',
  'closeSeen',
  'residualRisk',
]);

function makeScaffold(t, prefix) {
  const tmpDir = withTempDir(t, prefix);
  const projectRoot = path.join(tmpDir, 'proj');
  const runsDir = path.join(tmpDir, 'runs');
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  return { tmpDir, projectRoot, runsDir };
}

/**
 * 挂载 agy-acp 与 hermes-acp 共用 ACP 生命周期契约。
 * @param {(scenario: string, helpers: object) => Promise<object> | object} factory
 * @param {{ driverId: string, name?: string }} meta
 */
export function runAcpDriverContract(factory, meta = {}) {
  const driverId = meta.driverId;
  const label = meta.name || driverId;
  if (typeof factory !== 'function') {
    throw new Error('runAcpDriverContract 缺少 factory 函数');
  }
  if (!driverId) {
    throw new Error('runAcpDriverContract 缺少 meta.driverId');
  }

  test(`[acp:${label}] 1. mcpServers 显式透传（new/resume/默认 []）且 resume 失败绝不降级 session/new`, async (t) => {
    const env = makeScaffold(t, `ovsr-ac-mcp-${driverId}-`);
    const peerServers = [{ name: 'peer-mcp', command: 'node', args: ['run-mcp.mjs', '--mode=peer'] }];

    const sNew = await factory('mcp-new', { ...env, mcpServers: peerServers, recorder: createAcpRecorder(), t });
    const outNew = await sNew.start().done;
    assert.equal(outNew.status, 'completed');
    assert.deepEqual(sNew.getSeenMcpServers(), peerServers);

    const sDef = await factory('mcp-default', { ...env, mcpServers: undefined, recorder: createAcpRecorder(), t });
    const outDef = await sDef.start().done;
    assert.equal(outDef.status, 'completed');
    assert.deepEqual(sDef.getSeenMcpServers(), []);

    const sResumeOk = await factory('mcp-resume-ok', {
      ...env,
      mcpServers: peerServers,
      resumeSessionId: 'sess-contract-res',
      recorder: createAcpRecorder(),
      t,
    });
    const outResOk = await sResumeOk.start().done;
    assert.equal(outResOk.status, 'completed');
    assert.deepEqual(sResumeOk.getSeenMcpServers(), peerServers);

    const sResumeFail = await factory('mcp-resume-fail', {
      ...env,
      mcpServers: peerServers,
      resumeSessionId: 'sess-contract-expired',
      recorder: createAcpRecorder(),
      t,
    });
    const outResFail = await sResumeFail.start().done;
    assert.equal(outResFail.status, 'blocked');
    assert.equal(outResFail.reason, 'resume_failed');
    assert.equal(outResFail.preStartBlocked, true, 'session/resume 未投递阻断必须标记 preStartBlocked 以便退回预算');
    const failMethods = sResumeFail.getMethods();
    assert.equal(failMethods.includes('session/new'), false, 'resume 失败绝不得降级为 session/new');
    assert.equal(failMethods.includes('session/prompt'), false, 'resume 失败绝不得发送 session/prompt');
  });

  test(`[acp:${label}] 2. end_turn 锁存防晚到 stop 覆写为 unknown/forced_stop，且不再发 session/cancel`, async (t) => {
    const env = makeScaffold(t, `ovsr-ac-latch-${driverId}-`);
    const recorder = createAcpRecorder();
    const setup = await factory('end-turn-latch', { ...env, recorder, t });
    const handle = setup.start(recorder.ctx);

    await setup.waitCloseEntered();
    await handle.stop();
    const outcome = await handle.done;

    assert.equal(outcome.status, 'completed', 'end_turn 抵达后关流强停不得覆写为 unknown/forced_stop');
    assert.equal(outcome.reason, 'completed');
    assert.equal(setup.getCancelCount(), 0, 'end_turn 锁存后晚到 stop 不得再发 session/cancel');
    assertStopEvidence(outcome, { expectedKeys: STOP_EVIDENCE_KEYS });
    assert.equal(outcome.result.stopEvidence.protocolStop, true);
    assert.equal(outcome.result.stopEvidence.forced, true);
  });

  test(`[acp:${label}] 3. stopEvidence 精确 6 键且证据不足时诚实落 unknown`, async (t) => {
    const env = makeScaffold(t, `ovsr-ac-ev-${driverId}-`);

    const okSetup = await factory('stop-evidence-clean', { ...env, recorder: createAcpRecorder(), t });
    const okOut = await okSetup.start().done;
    assert.equal(okOut.status, 'completed');
    const cleanEv = assertStopEvidence(okOut, { expectedKeys: STOP_EVIDENCE_KEYS, expectedUnverified: false });
    assert.equal(cleanEv.exitSeen, true);
    assert.equal(cleanEv.closeSeen, true);
    assert.equal(cleanEv.residualRisk, false);

    const badSetup = await factory('stop-evidence-incomplete', { ...env, recorder: createAcpRecorder(), t });
    const badHandle = badSetup.start();
    if (typeof badSetup.waitPromptSeen === 'function') {
      await badSetup.waitPromptSeen();
    }
    await badHandle.stop();
    const badOut = await badHandle.done;
    assert.equal(badOut.status, 'unknown');
    assertStopEvidence(badOut, { expectedKeys: STOP_EVIDENCE_KEYS, expectedUnverified: true });
  });

  test(`[acp:${label}] 4. 无头权限默认 fail-closed（未注入 ovsr-peer 时 allow_once 亦取消并报 interaction_unavailable）`, async (t) => {
    const env = makeScaffold(t, `ovsr-ac-perm-${driverId}-`);
    const setup = await factory('permission-fail-closed', { ...env, recorder: createAcpRecorder(), t });
    const outcome = await setup.start().done;

    assert.deepEqual(setup.getPermissionOutcome(), { outcome: 'cancelled' });
    assert.equal(outcome.status, 'blocked');
    assert.equal(outcome.reason, 'interaction_unavailable');
    assert.ok(outcome.result.warnings.includes('interaction_unavailable'));
  });

  test(`[acp:${label}] 5. requested 与 observed 严格分离（未观察字段保持 null，绝不复制 requested）`, async (t) => {
    const env = makeScaffold(t, `ovsr-ac-reqobs-${driverId}-`);
    const setup = await factory('requested-observed-split', {
      ...env,
      requestedModel: 'req-model-alpha',
      requestedEffort: 'xhigh',
      observedModel: 'obs-model-beta',
      recorder: createAcpRecorder(),
      t,
    });
    const outcome = await setup.start().done;
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.binding.requested.model, 'req-model-alpha');
    assert.equal(outcome.binding.requested.thoughtLevel, 'xhigh');
    assert.equal(outcome.binding.observed.model, 'obs-model-beta');
    assert.equal(outcome.binding.observed.thoughtLevel, null, '未观察 thoughtLevel 必须保持 null');
  });
}
