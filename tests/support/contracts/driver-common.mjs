// 驱动通用契约套件：覆盖 agy-acp / codex-gpt / hermes-acp 三驱动共通不变量（兼容 Codex external stop 语义）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { getDriverCapabilities } from '../../../src/shared/workers.mjs';
import { assertNoLeaks, assertStopEvidence } from '../asserts.mjs';
import { withTempDir } from '../env.mjs';
import { createAcpRecorder } from '../fakes/acp-proc.mjs';

const VALID_STOP_MODES = new Set(['process', 'protocol', 'external']);
const VALID_TERMINAL_STATUSES = new Set(['completed', 'failed', 'blocked', 'cancelled', 'unknown']);

function makeWorkspaceScaffold(t, prefix) {
  const tmpDir = withTempDir(t, prefix);
  const projectRoot = path.join(tmpDir, 'proj');
  const runsDir = path.join(tmpDir, 'runs');
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  return { tmpDir, projectRoot, runsDir };
}

function makeChangesArchive(runsDir, srcRunId = 'src-contract-wt') {
  const srcDir = path.join(runsDir, srcRunId);
  const addedFile = path.join(srcDir, 'added', 'src', 'piece.mjs');
  fs.mkdirSync(path.dirname(addedFile), { recursive: true });
  fs.writeFileSync(addedFile, 'export const contractPiece = 7;\n', 'utf8');
  const reportPath = path.join(srcDir, 'report.md');
  fs.writeFileSync(reportPath, 'SECRET_CONTRACT_SOURCE_REPORT', 'utf8');
  const diffPath = path.join(srcDir, 'diff.patch');
  fs.writeFileSync(diffPath, '--- a/src/m.mjs\n+++ b/src/m.mjs\n@@ -1 +1 @@\n-old\n+contract_after\n', 'utf8');
  const filesPath = path.join(srcDir, 'files.json');
  fs.writeFileSync(
    filesPath,
    JSON.stringify({
      changed: ['src/m.mjs'],
      added: ['src/piece.mjs'],
      deleted: [],
      outOfScope: ['SECRET_CONTRACT_OOS.txt'],
      addedFiles: [{ path: 'src/piece.mjs', frozenPath: addedFile, bytes: 32, truncated: false }],
    }),
    'utf8',
  );
  return { srcRunId, srcDir, addedFile, reportPath, diffPath, filesPath };
}

function assertSingleTeardown(rawCount, phaseLabel, driverId) {
  if (typeof rawCount === 'number') {
    assert.equal(rawCount, 1, `${driverId} ${phaseLabel}后底层收尾副作用必须恰好执行 1 次（实际 ${rawCount}）`);
    return;
  }
  assert.ok(
    rawCount && typeof rawCount === 'object' && !Array.isArray(rawCount),
    `${driverId} getTeardownCount() 必须返回数字或非空计数映射`,
  );
  const entries = Object.entries(rawCount);
  assert.ok(entries.length > 0, `${driverId} getTeardownCount() 不得返回空计数映射`);
  for (const [key, val] of entries) {
    assert.equal(val, 1, `${driverId} ${phaseLabel}后收尾副作用 ${key} 必须恰好执行 1 次（实际 ${val}）`);
  }
}

/**
 * 挂载三驱动共通契约套件（agy-acp / hermes-acp 及 Batch 3B 的 codex-gpt）。
 * @param {(scenario: string, helpers: object) => Promise<object> | object} factory
 * @param {{ driverId: string, name?: string, expectedStopMode?: string }} meta
 */
export function runCommonDriverContract(factory, meta = {}) {
  const driverId = meta.driverId;
  const label = meta.name || driverId;
  if (typeof factory !== 'function') {
    throw new Error('runCommonDriverContract 缺少 factory 函数');
  }
  if (!driverId) {
    throw new Error('runCommonDriverContract 缺少 meta.driverId');
  }

  test(`[common:${label}] 1. 缺失 CLI 诚实报 available:false，零进程启动且不静默降档为其他驱动`, async (t) => {
    const env = makeWorkspaceScaffold(t, `ovsr-cc-miss-${driverId}-`);
    const recorder = createAcpRecorder();
    const setup = await factory('missing-cli', { ...env, recorder, t });

    const probeRes = await setup.probe();
    assert.equal(probeRes.available, false);
    assert.equal(probeRes.id, driverId, '缺失 CLI 不得静默替换为其他驱动 id');
    assert.equal(probeRes.reason, 'executable_not_found', '缺失 CLI probe 必须返回 executable_not_found');
    if (Array.isArray(setup.expectedMissingWarnings)) {
      assert.deepEqual(probeRes.warnings, setup.expectedMissingWarnings, '缺失 CLI probe warnings 必须与预期一致');
    }

    if (typeof setup.start === 'function') {
      const outcome = await setup.start(recorder.ctx).done;
      assert.notEqual(outcome.status, 'completed', '缺失 CLI 不得伪造 completed');
      if (setup.expectBlocked === true) {
        assert.equal(outcome.status, 'blocked');
        assert.equal(outcome.preStartBlocked, true);
        if (Array.isArray(setup.expectedMissingWarnings)) {
          assert.deepEqual(
            outcome.result?.warnings,
            setup.expectedMissingWarnings,
            '缺失 CLI 启动阻断 warnings 必须与预期一致',
          );
        }
      } else {
        assert.ok(outcome.status === 'blocked' || outcome.status === 'failed');
      }
      if (typeof setup.expectedStartReason === 'string' && setup.expectedStartReason.length > 0) {
        assert.equal(outcome.reason, setup.expectedStartReason, '缺失 CLI 启动失败 reason 必须与预期一致');
      } else {
        assert.ok(typeof outcome.reason === 'string' && outcome.reason.length > 0);
      }
    }
    if (typeof setup.getSpawnCount === 'function') {
      assert.equal(setup.getSpawnCount(), 0, '缺失 CLI 不得拉起任何子进程');
    }
  });

  test(`[common:${label}] 2. capabilities 声明结构合法且 stop 语义与注册表一致`, async (t) => {
    const env = makeWorkspaceScaffold(t, `ovsr-cc-caps-${driverId}-`);
    const setup = await factory('capabilities', { ...env, t });
    const caps = setup?.capabilities;
    assert.ok(
      caps && typeof caps === 'object' && !Array.isArray(caps),
      `${driverId} 必须显式声明合法 capabilities 对象（不得依赖注册表兜底）`,
    );
    assert.equal(caps.adapter, driverId);
    assert.ok(typeof caps.role === 'string' && caps.role.length > 0);
    assert.equal(VALID_STOP_MODES.has(caps.stop), true, `非法 stop 语义：${String(caps.stop)}`);
    if (meta.expectedStopMode) {
      assert.equal(caps.stop, meta.expectedStopMode);
    }
    for (const boolKey of ['inlinePeer', 'resumeSession', 'supportsImages', 'supportsWorktree']) {
      assert.equal(typeof caps[boolKey], 'boolean', `${boolKey} 必须为布尔值`);
    }
    assert.ok(typeof caps.memoryIsolation === 'string' && caps.memoryIsolation.length > 0);
    assert.deepEqual(caps, getDriverCapabilities(driverId), '驱动能力须与 src/shared/workers.mjs 单一真相源一致');
  });

  test(`[common:${label}] 3. beforeSend 严格早于实际投递与 started 事件`, async (t) => {
    const env = makeWorkspaceScaffold(t, `ovsr-cc-bs-${driverId}-`);
    const seq = [];
    let releaseBeforeSend;
    const beforeSendGate = new Promise((resolve) => {
      releaseBeforeSend = resolve;
    });
    const recorder = createAcpRecorder({
      async onBeforeSend() {
        seq.push('beforeSend:enter');
        await beforeSendGate;
        seq.push('beforeSend:exit');
      },
    });
    const origRecord = recorder.ctx.record.bind(recorder.ctx);
    recorder.ctx.record = async (ev) => {
      if (ev?.type === 'started') seq.push('record:started');
      return origRecord(ev);
    };
    const markPromptSent = () => seq.push('prompt:sent');
    const setup = await factory('before-send-order', { ...env, recorder, markPromptSent, t });
    const handle = setup.start(recorder.ctx);

    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(seq.includes('prompt:sent'), false, 'beforeSend 未放行前不得发送提示词');
    assert.equal(seq.includes('record:started'), false, 'beforeSend 未放行前不得写 started 事件');
    releaseBeforeSend();

    const outcome = await handle.done;
    assert.equal(outcome.status, 'completed');
    assert.equal(recorder.beforeSends.length, 1);
    const bsExitIdx = seq.indexOf('beforeSend:exit');
    const sentIdx = seq.indexOf('prompt:sent');
    const startedIdx = seq.indexOf('record:started');
    assert.ok(bsExitIdx >= 0, '必须完成 beforeSend');
    assert.ok(sentIdx > bsExitIdx, `提示词投递必须发生在 beforeSend 完成之后：${JSON.stringify(seq)}`);
    assert.ok(startedIdx > bsExitIdx, `started 事件必须发生在 beforeSend 完成之后：${JSON.stringify(seq)}`);
  });

  test(`[common:${label}] 4. sourceMode="changes" 注入冻结变更且零报告/路径/标题泄露`, async (t) => {
    const env = makeWorkspaceScaffold(t, `ovsr-cc-src-${driverId}-`);
    const archive = makeChangesArchive(env.runsDir);
    const sourceRun = {
      runId: archive.srcRunId,
      projectId: 'dev',
      projectRoot: env.projectRoot,
      status: 'completed',
      reason: 'completed',
      isolation: 'worktree',
      title: 'SECRET_CONTRACT_TITLE',
      worktree: 'C:\\secret\\contract-wt',
      result: {
        preview: 'SECRET_CONTRACT_PREVIEW',
        reportPath: archive.reportPath,
        filesPath: archive.filesPath,
        diffPath: archive.diffPath,
      },
    };
    const recorder = createAcpRecorder();
    const setup = await factory('source-changes-no-leak', { ...env, recorder, sourceRun, archive, t });
    const outcome = await setup.start(recorder.ctx).done;
    assert.equal(outcome.status, 'completed');

    const promptText = String(setup.getCapturedPrompt() || '');
    assert.ok(promptText.includes('+contract_after'), 'sourceMode="changes" 必须包含冻结 diff');
    assert.ok(promptText.includes('export const contractPiece = 7;'), 'sourceMode="changes" 必须包含新增文件摘录');
    assertNoLeaks(
      promptText,
      [
        'SECRET_CONTRACT_SOURCE_REPORT',
        'SECRET_CONTRACT_TITLE',
        'SECRET_CONTRACT_PREVIEW',
        'SECRET_CONTRACT_OOS.txt',
        'C:\\secret\\contract-wt',
        archive.reportPath,
        archive.diffPath,
        archive.filesPath,
        archive.addedFile,
      ],
      `${label} sourceMode="changes" Prompt`,
    );

    if (typeof setup.startMissingSource === 'function') {
      const missRec = createAcpRecorder();
      const missOut = await setup.startMissingSource(missRec.ctx).done;
      assert.equal(missOut.status, 'blocked');
      assert.equal(missOut.reason, 'source_run_missing');
      assert.equal(missRec.records.some((r) => r.type === 'started'), false);
    }
  });

  test(`[common:${label}] 5. 发送前失败不伪造 completed 或 started 事件`, async (t) => {
    const env = makeWorkspaceScaffold(t, `ovsr-cc-presend-${driverId}-`);
    const recorder = createAcpRecorder();
    const setup = await factory('pre-send-failure', { ...env, recorder, t });
    const outcome = await setup.start(recorder.ctx).done;

    assert.notEqual(outcome.status, 'completed', '发送前失败绝不得伪造 completed');
    assert.equal(VALID_TERMINAL_STATUSES.has(outcome.status), true);
    assert.ok(typeof outcome.reason === 'string' && outcome.reason.length > 0);
    assert.equal(
      recorder.records.some((ev) => ev.type === 'started'),
      false,
      '发送前失败绝不得发出 started 事件',
    );
  });

  test(`[common:${label}] 6. 停稳证据不足诚实降级为 unknown（兼容 process/protocol/external 停止方式）`, async (t) => {
    const env = makeWorkspaceScaffold(t, `ovsr-cc-unver-${driverId}-`);
    const recorder = createAcpRecorder();
    const setup = await factory('unverified-stop', { ...env, recorder, t });
    const handle = setup.start(recorder.ctx);

    if (typeof setup.triggerStop === 'function') {
      await setup.triggerStop(handle);
    } else if (typeof handle.stop === 'function') {
      await handle.stop();
    } else {
      await handle.dispose();
    }
    const outcome = await handle.done;
    assert.equal(outcome.status, 'unknown', '停稳证据不足时必须诚实降级为 unknown');
    assertStopEvidence(outcome, { expectedUnverified: true });
  });

  test(`[common:${label}] 7. dispose 并发与重复调用幂等且仅触发一次收尾副作用`, async (t) => {
    const env = makeWorkspaceScaffold(t, `ovsr-cc-disp-${driverId}-`);
    const recorder = createAcpRecorder();
    const setup = await factory('idempotent-dispose', { ...env, recorder, t });
    assert.equal(
      typeof setup?.getTeardownCount,
      'function',
      `${driverId} idempotent-dispose 契约工厂必须提供 getTeardownCount() 以校验收尾副作用幂等`,
    );
    const handle = setup.start(recorder.ctx);

    if (typeof setup.waitReady === 'function') {
      await setup.waitReady();
    }
    await Promise.all([handle.dispose(), handle.dispose()]);
    const outcome = await handle.done;
    assert.equal(VALID_TERMINAL_STATUSES.has(outcome.status), true);
    assertSingleTeardown(setup.getTeardownCount(), '并发 dispose ', driverId);
    await handle.dispose();
    assertSingleTeardown(setup.getTeardownCount(), '终态后重复 dispose ', driverId);
  });
}
