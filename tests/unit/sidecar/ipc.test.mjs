// Sidecar 锁、内存项目映射、原生现场打开与 IPC 描述符判定纯单元测试（零 node:child_process）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { isLegacyDescriptor, isV3Descriptor, isV4Descriptor, readHealth } from '../../../src/ctl/sidecar-client.mjs';
import { realpathSafe } from '../../../src/platform/fs-security.mjs';
import { ContractError, ERROR_CODES, IPC_FEATURES, OVERSEER_VERSION } from '../../../src/shared/contract.mjs';
import { acquireSidecarLock } from '../../../src/sidecar/lock.mjs';
import { createProjectRegistry } from '../../../src/sidecar/projects.mjs';
import { createSceneOpener } from '../../../src/sidecar/scene.mjs';
import { throwsContractError } from '../../support/asserts.mjs';
import { withTempDir } from '../../support/env.mjs';

test('1. acquireSidecarLock 异步退避争用静默失败、不破坏业务文件，且损坏锁库不被误吞为 busy', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-lock-');
  const bizPath = path.join(tmpDir, 'overseer.sqlite');
  const descPath = path.join(tmpDir, 'sidecar-ipc.json');
  fs.writeFileSync(bizPath, 'sentinel-biz', 'utf8');
  fs.writeFileSync(descPath, '{"instanceId":"inst-1"}', 'utf8');

  const lock1 = await acquireSidecarLock(tmpDir, { instanceId: 'inst-1', pid: 1001 });
  assert.equal(lock1.acquired, true);
  assert.equal(lock1.attempts, 1);
  try {
    let fakeNow = 1000;
    const slept = [];
    const lockContend = await acquireSidecarLock(tmpDir, {
      instanceId: 'inst-2',
      pid: 1002,
      now: () => fakeNow,
      sleep: async (ms) => {
        slept.push(ms);
        fakeNow += ms;
      },
      busyTimeoutMs: 10,
      backoffDelaysMs: [10, 15],
      maxWaitMs: 60,
      jitterMaxMs: 5,
    });
    assert.equal(lockContend.acquired, false);
    assert.equal(lockContend.reason, 'busy');
    assert.ok(lockContend.attempts >= 2, `期望至少重试 1 次，实际 attempts=${lockContend.attempts}`);
    assert.ok(slept.length >= 1, '期望触发至少 1 次异步退避等待');
    lockContend.release();
    assert.equal(fs.readFileSync(bizPath, 'utf8'), 'sentinel-biz');
    assert.equal(fs.readFileSync(descPath, 'utf8'), '{"instanceId":"inst-1"}');
  } finally {
    lock1.release();
  }

  const lock2 = await acquireSidecarLock(tmpDir, { instanceId: 'inst-2', pid: 1002 });
  assert.equal(lock2.acquired, true);
  lock2.release();

  // 损坏的锁库（SQLITE_NOTADB）不得被误吞并映射为 busy
  const corruptDir = path.join(tmpDir, 'corrupt');
  fs.mkdirSync(corruptDir, { recursive: true });
  fs.writeFileSync(path.join(corruptDir, 'sidecar-lock.sqlite'), 'not a sqlite db content', 'utf8');
  await assert.rejects(
    () => acquireSidecarLock(corruptDir, { instanceId: 'inst-corrupt', pid: 1003 }),
    (err) => !(err instanceof ContractError && err.code === ERROR_CODES.BUSY) && err?.errcode === 26,
  );
});

test('2. acquireSidecarLock 并发争抢仅允许唯一写者胜出，败者 release 为空操作', async (t) => {
  const dataDir = withTempDir(t, 'ovsr-lock-race-');
  const contenders = await Promise.all(
    Array.from({ length: 5 }, (_, i) =>
      acquireSidecarLock(dataDir, {
        instanceId: `c-${i}`,
        pid: 5000 + i,
        busyTimeoutMs: 10,
        backoffDelaysMs: [10, 15, 20],
        maxWaitMs: 70,
        jitterMaxMs: 5,
      }),
    ),
  );
  const winners = contenders.filter((c) => c.acquired);
  const losers = contenders.filter((c) => !c.acquired);
  try {
    assert.equal(winners.length, 1, '并发争抢只允许唯一写者胜出');
    assert.equal(losers.length, 4);
    for (const loser of losers) {
      assert.equal(loser.reason, 'busy');
      assert.ok(loser.attempts >= 1);
      loser.release();
    }
    assert.equal(fs.existsSync(winners[0].lockPath), true);

    const stillLocked = await acquireSidecarLock(dataDir, {
      instanceId: 'after-loser-release',
      busyTimeoutMs: 5,
      backoffDelaysMs: [5],
      maxWaitMs: 20,
      jitterMaxMs: 0,
    });
    assert.equal(stillLocked.acquired, false);
  } finally {
    // 必须在 t.after(removeDirWithRetry) 之前同步释放锁句柄（node:test t.after 为 FIFO）
    for (const w of winners) w.release();
  }
});

test('3. createProjectRegistry 纯内存映射：查缺、大小写重名、资产越界、前置空格 UNC 与离线目录', (t) => {
  const tmpDir = withTempDir(t, 'ovsr-proj-reg-');
  const projRoot = path.join(tmpDir, 'proj-a');
  fs.mkdirSync(path.join(projRoot, 'fixtures'), { recursive: true });
  fs.writeFileSync(path.join(projRoot, 'fixtures', 'before.png'), 'png', 'utf8');

  const emptyReg = createProjectRegistry();
  assert.deepEqual(emptyReg.listIds(), []);
  throwsContractError(() => emptyReg.resolve('missing'), ERROR_CODES.NOT_FOUND);
  throwsContractError(
    () =>
      createProjectRegistry({
        initialProjects: [
          { projectId: 'dup', root: 'W:\\repo\\a' },
          { projectId: 'DUP', root: 'W:\\repo\\b' },
        ],
      }),
    ERROR_CODES.INVALID_INPUT,
  );

  const registry = createProjectRegistry({
    initialProjects: {
      'proj-a': {
        projectId: 'proj-a',
        root: projRoot,
        desktopProjectId: 'desk-a',
        assets: { 'img-1': { path: 'fixtures/before.png', mimeType: 'image/png' } },
      },
    },
  });
  assert.deepEqual(registry.listIds(), ['proj-a']);
  assert.equal(registry.resolveAsset('proj-a', 'img-1').mimeType, 'image/png');
  throwsContractError(() => registry.resolve('proj-missing'), ERROR_CODES.NOT_FOUND);
  throwsContractError(
    () =>
      createProjectRegistry({
        initialProjects: {
          'proj-bad': {
            projectId: 'proj-bad',
            root: projRoot,
            assets: { bad: { path: '../outside.png', mimeType: 'image/png' } },
          },
        },
      }),
    ERROR_CODES.INVALID_INPUT,
  );
  throwsContractError(
    () =>
      createProjectRegistry({
        initialProjects: { 'proj-unc': { projectId: 'proj-unc', root: '  \\\\server\\share' } },
      }),
    ERROR_CODES.INVALID_INPUT,
  );
  const offlineReg = createProjectRegistry({
    initialProjects: {
      'proj-offline': { projectId: 'proj-offline', root: path.join(tmpDir, 'offline-not-created-yet') },
    },
  });
  assert.deepEqual(offlineReg.listIds(), ['proj-offline']);
});

test('4. createSceneOpener 原生现场打开、缺失/仅 profile 不回退、junction 兼容与前置空格 UNC 拒绝', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-scene-');
  const projRoot = path.join(tmpDir, 'proj-a');
  const wtDir = path.join(tmpDir, 'wt-1');
  fs.mkdirSync(projRoot, { recursive: true });
  fs.mkdirSync(wtDir, { recursive: true });

  const launched = [];
  const openScene = createSceneOpener({
    launchUri: async (uri) => {
      launched.push({ kind: 'uri', uri });
      return true;
    },
    launchFolder: async (dir) => {
      launched.push({ kind: 'dir', dir });
      return true;
    },
  });

  const gptScene = await openScene({
    run: { adapter: 'codex-gpt', title: '调研线程', runId: 'U1', binding: { threadId: 'thread_abc12345' } },
    project: { projectId: 'proj-a' },
    artifact: { evidence: [{ id: 'ev-1' }] },
  });
  assert.equal(gptScene.opened, true);
  assert.equal(gptScene.copyId, 'thread_abc12345');
  assert.equal(launched[0].uri, 'codex://threads/thread_abc12345');

  const wtScene = await openScene({
    run: { adapter: 'agy-acp', title: '实现工作树', runId: 'U2', binding: { worktree: wtDir } },
    project: { projectId: 'proj-a' },
    artifact: null,
  });
  assert.equal(wtScene.opened, true);
  assert.equal(launched[1].dir, wtDir);

  const missingWt = await openScene({
    run: { adapter: 'agy-acp', title: '缺失工作树', runId: 'U3', binding: { worktree: path.join(tmpDir, 'nonexistent-wt') } },
    project: { projectId: 'proj-a' },
    artifact: null,
  });
  assert.equal(missingWt.opened, false);
  assert.ok(missingWt.fallback.includes('不存在'));

  const otherTarget = path.join(tmpDir, 'other-target');
  const junctionWt = path.join(tmpDir, 'wt-junction');
  fs.mkdirSync(otherTarget, { recursive: true });
  let createdRealJunction = false;
  try {
    fs.symlinkSync(otherTarget, junctionWt, 'junction');
    createdRealJunction = true;
  } catch (linkErr) {
    if (linkErr?.code !== 'EPERM') throw linkErr;
  }
  const launchesBeforeJunction = launched.length;
  const realWtDir = path.join(tmpDir, 'wt-real-nested');
  fs.mkdirSync(realWtDir, { recursive: true });
  if (createdRealJunction) {
    const jScene = await openScene({
      run: { adapter: 'agy-acp', title: '联接工作树', runId: 'U4', binding: { worktree: junctionWt } },
      project: { projectId: 'proj-a' },
      artifact: null,
    });
    assert.equal(jScene.opened, true);
    assert.equal(launched.length, launchesBeforeJunction + 1);
  } else {
    t.diagnostic('sidecar/ipc.test#4: 沙盒限制创建 junction（EPERM），验证常规目录与网络路径拦截');
    const okNested = await openScene({
      run: { adapter: 'agy-acp', title: '常规工作树', runId: 'U4', binding: { worktree: realWtDir } },
      project: { projectId: 'proj-a' },
      artifact: null,
    });
    assert.equal(okNested.opened, true);
    assert.equal(launched.length, launchesBeforeJunction + 1);
  }

  const directScene = await openScene({
    run: {
      adapter: 'agy-acp',
      title: '直写任务',
      runId: 'U5',
      input: { purpose: 'implement', isolation: 'direct' },
      binding: {},
    },
    project: { projectId: 'proj-a', root: projRoot },
  });
  assert.equal(directScene.opened, true);
  assert.ok(directScene.label.includes('（项目根目录）'));
  assert.equal(directScene.copyId.toLowerCase(), realpathSafe(projRoot).toLowerCase());

  const profileOnlyCountBefore = launched.length;
  const profileOnlyScene = await openScene({
    run: { adapter: 'agy-acp', title: '缺路由保守按工作树', runId: 'U6', profile: 'neon-xhigh', binding: {} },
    project: { projectId: 'proj-a', root: projRoot },
  });
  assert.equal(profileOnlyScene.opened, false);
  assert.equal(launched.length, profileOnlyCountBefore, '仅有 profile 缺 purpose/isolation 时绝不回退打开 project.root');
  assert.ok(profileOnlyScene.fallback.includes('不会回退到项目根目录'));

  const leadingSpaceUncScene = await openScene({
    run: {
      adapter: 'agy-acp',
      title: '前置空格网络根',
      runId: 'U7',
      input: { purpose: 'implement', isolation: 'direct' },
      binding: {},
    },
    project: { projectId: 'proj-a', root: '   \\\\server\\share' },
  });
  assert.equal(leadingSpaceUncScene.opened, false);
  assert.ok(leadingSpaceUncScene.fallback.includes('不可访问'));
});

test('5. sidecar-client 识别 v4 与旧代 v3 描述符，readHealth 免 Bearer 兼容旧代 v3', async () => {
  const v4Desc = { ipcMajor: 4, features: [...IPC_FEATURES], version: OVERSEER_VERSION, instanceId: 'inst-v4', port: 49110 };
  assert.equal(isV4Descriptor(v4Desc), true);
  assert.equal(isV3Descriptor(v4Desc), false);
  assert.equal(isLegacyDescriptor(v4Desc), false);

  const v3Desc = { ipcMajor: 3, features: ['workspace_v3'], version: OVERSEER_VERSION, instanceId: 'inst-v3-old', port: 49111 };
  assert.equal(isV4Descriptor(v3Desc), false);
  assert.equal(isV3Descriptor(v3Desc), true);
  assert.equal(isLegacyDescriptor(v3Desc), true);

  const hV3 = await readHealth(v3Desc, {
    fetchImpl: async (_url, init) => {
      assert.equal(init.headers.Authorization, undefined);
      return new Response(
        JSON.stringify({
          ok: true,
          ipcMajor: 3,
          features: ['workspace_v3'],
          version: OVERSEER_VERSION,
          instanceId: 'inst-v3-old',
          port: 49111,
          ready: true,
          draining: false,
          activeRuns: 1,
          activeSalons: 2,
          workersRevision: 0,
          workersStatus: 'ok',
          workerWarnings: [],
        }),
        { status: 200, headers: { 'x-overseer-version': OVERSEER_VERSION, 'x-overseer-instance-id': 'inst-v3-old' } },
      );
    },
  });
  assert.equal(hV3.ok, true);
  assert.equal(hV3.health.legacy, true);
  assert.equal(hV3.health.ipcMajor, 3);
  assert.equal(hV3.health.activeSalons, 2);
  assert.equal(hV3.health.activeCases, null);
});
