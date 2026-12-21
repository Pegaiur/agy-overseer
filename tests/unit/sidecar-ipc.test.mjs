// Sidecar 锁、IPC、项目登记与原生现场单元测试。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ContractError, ERROR_CODES, IPC_FEATURES, IPC_MAJOR, OVERSEER_VERSION } from '../../src/shared/contract.mjs';
import { realpathSafe } from '../../src/platform/fs-security.mjs';
import { startIpc } from '../../src/sidecar/ipc.mjs';
import { acquireSidecarLock } from '../../src/sidecar/lock.mjs';
import { createProjectRegistry } from '../../src/sidecar/projects.mjs';
import { createSceneOpener } from '../../src/sidecar/scene.mjs';

function httpRequest({ port, method, path: reqPath, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    if (body !== null) {
      req.write(body);
    }
    req.end();
  });
}

test('1. acquireSidecarLock 异步退避争用静默失败且不触碰业务库或描述文件', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-lock-'));
  try {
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
      lockContend.release(); // 败者释放为空操作，绝不删锁
      assert.equal(fs.readFileSync(bizPath, 'utf8'), 'sentinel-biz');
      assert.equal(fs.readFileSync(descPath, 'utf8'), '{"instanceId":"inst-1"}');
    } finally {
      lock1.release();
    }

    // 释放后新实例可重新获锁
    const lock2 = await acquireSidecarLock(tmpDir, { instanceId: 'inst-2', pid: 1002 });
    assert.equal(lock2.acquired, true);
    lock2.release();

    // F-02：损坏的锁库（SQLITE_NOTADB）不得被误吞并映射为 busy
    const corruptDir = path.join(tmpDir, 'corrupt');
    fs.mkdirSync(corruptDir, { recursive: true });
    fs.writeFileSync(path.join(corruptDir, 'sidecar-lock.sqlite'), 'not a sqlite db content', 'utf8');
    await assert.rejects(
      () => acquireSidecarLock(corruptDir, { instanceId: 'inst-corrupt', pid: 1003 }),
      (err) => !(err instanceof ContractError && err.code === ERROR_CODES.BUSY) && err?.errcode === 26,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v3.0 createProjectRegistry 仅作纯内存兼容映射（无 projects.json 读写与 ACL 依赖）', () => {
  const emptyReg = createProjectRegistry();
  assert.deepEqual(emptyReg.listIds(), []);
  assert.throws(
    () => emptyReg.resolve('missing'),
    (err) => err instanceof ContractError && err.code === ERROR_CODES.NOT_FOUND,
  );
  assert.throws(
    () =>
      createProjectRegistry({
        initialProjects: [
          { projectId: 'dup', root: 'W:\\repo\\a' },
          { projectId: 'DUP', root: 'W:\\repo\\b' },
        ],
      }),
    (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
  );
});

test('2. startIpc v3.0 ipcMajor:3 免 Bearer、响应头、Origin/Host 防护、256 KiB 限制、sessionRoot 透传与结构化错误字段', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-ipc-'));
  try {
    const secretSentinel = 'INTERNAL_SECRET_SENTINEL_XYZ';
    const seenCalls = [];
    const fakeService = {
      async call({ op, sessionRoot }) {
        seenCalls.push({ op, sessionRoot });
        if (op === 'throw_secret') {
          throw new Error(`内部异常泄漏令牌测试 ${secretSentinel}`);
        }
        if (op === 'structured_err') {
          throw new ContractError(ERROR_CODES.BUSY, '存在冲突任务', {
            requestId: 'req-struct-1',
            reason: 'active_conflict',
            projectId: 'proj-a',
            checkoutRoot: 'W:\\repo\\a',
            accepted: false,
            candidates: [{ projectId: 'proj-a' }],
            conflictingRunIds: ['run-1'],
            alternatives: ['worktree'],
          });
        }
        return { ok: true, data: { op, sessionRoot: sessionRoot ?? null } };
      },
      async drain({ ifInstanceId }) {
        return { draining: true, instanceId: ifInstanceId };
      },
    };

    const ipc = await startIpc({
      dataDir: tmpDir,
      instanceId: 'inst-1',
      service: fakeService,
    });

    try {
      const desc = JSON.parse(fs.readFileSync(ipc.descriptorPath, 'utf8'));
      assert.equal(desc.ipcMajor, IPC_MAJOR);
      assert.deepEqual(desc.features, [...IPC_FEATURES]);
      assert.equal(desc.version, OVERSEER_VERSION);
      assert.equal(desc.instanceId, 'inst-1');
      assert.equal(desc.port, ipc.port);
      assert.equal(desc.token, undefined, 'v3.0 描述文件不应再包含 token');

      const baseHeaders = {
        'X-Overseer-Instance-Id': 'inst-1',
      };

      // /v1/health（免 Bearer）
      const hOk = await httpRequest({
        port: ipc.port,
        method: 'GET',
        path: '/v1/health',
        headers: baseHeaders,
      });
      assert.equal(hOk.status, 200);
      assert.equal(hOk.headers['x-overseer-version'], OVERSEER_VERSION);
      assert.equal(hOk.headers['x-overseer-instance-id'], 'inst-1');
      assert.equal(hOk.json.ipcMajor, IPC_MAJOR);
      assert.deepEqual(hOk.json.features, [...IPC_FEATURES]);
      assert.equal(hOk.json.version, OVERSEER_VERSION);
      assert.equal(hOk.json.instanceId, 'inst-1');
      assert.equal(hOk.json.ready, true);
      assert.equal(hOk.json.draining, false);

      // 无实例头与无 Authorization 亦允许探测 /v1/health
      const hNoHeader = await httpRequest({
        port: ipc.port,
        method: 'GET',
        path: '/v1/health',
        headers: {},
      });
      assert.equal(hNoHeader.status, 200);

      // 错 X-Overseer-Instance-Id / X-Overseer-Instance -> 409
      const hWrongInst = await httpRequest({
        port: ipc.port,
        method: 'GET',
        path: '/v1/health',
        headers: { 'X-Overseer-Instance-Id': 'inst-other' },
      });
      assert.equal(hWrongInst.status, 409);
      assert.equal(hWrongInst.json.error.code, ERROR_CODES.STALE_CONTROL);
      assert.equal(hWrongInst.json.error.instanceMismatch, true);

      // 携带 Origin -> 403
      const hOrigin = await httpRequest({
        port: ipc.port,
        method: 'GET',
        path: '/v1/health',
        headers: { ...baseHeaders, Origin: 'http://evil.example' },
      });
      assert.equal(hOrigin.status, 403);

      // 错误 Host -> 403
      const hBadHost = await httpRequest({
        port: ipc.port,
        method: 'GET',
        path: '/v1/health',
        headers: { ...baseHeaders, Host: 'evil.local:80' },
      });
      assert.equal(hBadHost.status, 403);

      // 未知路由 -> 404，错误方法 -> 405
      const notFound = await httpRequest({
        port: ipc.port,
        method: 'GET',
        path: '/v1/unknown',
        headers: baseHeaders,
      });
      assert.equal(notFound.status, 404);

      const wrongMethod = await httpRequest({
        port: ipc.port,
        method: 'GET',
        path: '/v1/call',
        headers: baseHeaders,
      });
      assert.equal(wrongMethod.status, 405);

      // 超过 256 KiB -> 413
      const oversized = JSON.stringify({
        actor: { role: 'reader', subject: 's1', projectIds: [] },
        op: 'open_board',
        input: { pad: 'x'.repeat(270 * 1024) },
      });
      const tooBig = await httpRequest({
        port: ipc.port,
        method: 'POST',
        path: '/v1/call',
        headers: { ...baseHeaders, 'Content-Type': 'application/json' },
        body: oversized,
      });
      assert.equal(tooBig.status, 413);

      // 异常不回显内部错误栈或敏感值
      const errCall = await httpRequest({
        port: ipc.port,
        method: 'POST',
        path: '/v1/call',
        headers: { ...baseHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ actor: { subject: 'desktop:1' }, op: 'throw_secret', input: {} }),
      });
      assert.equal(errCall.status, 500);
      assert.equal(errCall.text.includes(secretSentinel), false);

      // v3.0 /v1/call 透传可选 sessionRoot
      const rootCall = await httpRequest({
        port: ipc.port,
        method: 'POST',
        path: '/v1/call',
        headers: { ...baseHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          actor: { subject: 'desktop:1' },
          op: 'query',
          input: { view: 'projects' },
          sessionRoot: 'W:\\repo\\a',
        }),
      });
      assert.equal(rootCall.status, 200);
      assert.equal(rootCall.json.data.sessionRoot, 'W:\\repo\\a');
      assert.equal(seenCalls.at(-1).sessionRoot, 'W:\\repo\\a');

      // v3.0 ContractError 透传全部结构化错误字段
      const structErr = await httpRequest({
        port: ipc.port,
        method: 'POST',
        path: '/v1/call',
        headers: { ...baseHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ actor: { subject: 'desktop:1' }, op: 'structured_err', input: {} }),
      });
      assert.equal(structErr.status, 409);
      assert.equal(structErr.json.error.code, ERROR_CODES.BUSY);
      assert.equal(structErr.json.error.reason, 'active_conflict');
      assert.equal(structErr.json.error.projectId, 'proj-a');
      assert.equal(structErr.json.error.checkoutRoot, 'W:\\repo\\a');
      assert.equal(structErr.json.error.accepted, false);
      assert.deepEqual(structErr.json.error.candidates, [{ projectId: 'proj-a' }]);
      assert.deepEqual(structErr.json.error.conflictingRunIds, ['run-1']);
      assert.deepEqual(structErr.json.error.alternatives, ['worktree']);
    } finally {
      await ipc.close();
    }
    assert.equal(fs.existsSync(path.join(tmpDir, 'sidecar-ipc.json')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('3. /v1/admin/reload 忙时拒 409 BUSY，空闲返回 202 并仅清理归属本实例的描述文件', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-reload-'));
  try {
    let busy = true;
    let drainedCalled = false;
    let doneResolve;
    const drainDone = new Promise((r) => {
      doneResolve = r;
    });

    const ipc = await startIpc({
      dataDir: tmpDir,
      instanceId: 'inst-reload',
      service: {
        async call() {
          return { ok: true, data: {} };
        },
        async drain({ ifInstanceId }) {
          if (busy) {
            throw new ContractError(ERROR_CODES.BUSY, '有未释放句柄');
          }
          return { draining: true, instanceId: ifInstanceId };
        },
      },
      onDrainComplete: () => {
        drainedCalled = true;
        doneResolve();
      },
    });

    const headers = {
      'X-Overseer-Instance-Id': 'inst-reload',
      'Content-Type': 'application/json',
    };

    // 忙时 -> 409 BUSY
    const rBusy = await httpRequest({
      port: ipc.port,
      method: 'POST',
      path: '/v1/admin/reload',
      headers,
      body: JSON.stringify({ ifInstanceId: 'inst-reload' }),
    });
    assert.equal(rBusy.status, 409);
    assert.equal(rBusy.json.error.code, ERROR_CODES.BUSY);
    assert.equal(fs.existsSync(ipc.descriptorPath), true);

    // 变为空闲 -> 202 + 删除描述文件 + 触发 onDrainComplete
    busy = false;
    const rIdle = await httpRequest({
      port: ipc.port,
      method: 'POST',
      path: '/v1/admin/reload',
      headers,
      body: JSON.stringify({ ifInstanceId: 'inst-reload' }),
    });
    assert.equal(rIdle.status, 202);
    assert.equal(rIdle.json.draining, true);
    await drainDone;
    assert.equal(drainedCalled, true);
    assert.equal(fs.existsSync(ipc.descriptorPath), false);

    // 验证不误删新实例的描述文件
    const ipc2 = await startIpc({
      dataDir: tmpDir,
      instanceId: 'inst-A',
      service: { call: async () => ({ ok: true, data: {} }), drain: async () => ({ draining: true, instanceId: 'inst-A' }) },
    });
    // 模拟另一实例已替换文件
    fs.writeFileSync(ipc2.descriptorPath, JSON.stringify({ v: 1, instanceId: 'inst-B', port: 9999, token: 't' }), 'utf8');
    await ipc2.close();
    assert.equal(JSON.parse(fs.readFileSync(ipc2.descriptorPath, 'utf8')).instanceId, 'inst-B');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('4. projects.mjs 与 scene.mjs 校验项目隔离、资产越界与原生现场打开回退', async (t) => {
  const realTmpBase = realpathSafe(os.tmpdir());
  const tmpDir = fs.mkdtempSync(path.join(realTmpBase, 'agy-overseer-proj-'));
  try {
    const projRoot = path.join(tmpDir, 'proj-a');
    const wtDir = path.join(tmpDir, 'wt-1');
    fs.mkdirSync(path.join(projRoot, 'fixtures'), { recursive: true });
    fs.mkdirSync(wtDir, { recursive: true });
    fs.writeFileSync(path.join(projRoot, 'fixtures', 'before.png'), 'png', 'utf8');

    const registry = createProjectRegistry({
      initialProjects: {
        'proj-a': {
          projectId: 'proj-a',
          root: projRoot,
          desktopProjectId: 'desk-a',
          assets: {
            'img-1': { path: 'fixtures/before.png', mimeType: 'image/png' },
          },
        },
      },
    });

    assert.deepEqual(registry.listIds(), ['proj-a']);
    assert.equal(registry.resolveAsset('proj-a', 'img-1').mimeType, 'image/png');
    assert.throws(
      () => registry.resolve('proj-missing'),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.NOT_FOUND,
    );
    assert.throws(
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
      (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
    );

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
      run: {
        adapter: 'codex-gpt', title: '调研线程', runId: 'U1',
        binding: { threadId: 'thread_abc12345' },
      },
      project: { projectId: 'proj-a' },
      artifact: { evidence: [{ id: 'ev-1' }] },
    });
    assert.equal(gptScene.opened, true);
    assert.equal(gptScene.copyId, 'thread_abc12345');
    assert.equal(launched[0].uri, 'codex://threads/thread_abc12345');

    const wtScene = await openScene({
      run: {
        adapter: 'agy-acp', title: '实现工作树', runId: 'U2',
        binding: { worktree: wtDir },
      },
      project: { projectId: 'proj-a' },
      artifact: null,
    });
    assert.equal(wtScene.opened, true);
    assert.equal(launched[1].dir, wtDir);

    const missingWt = await openScene({
      run: {
        adapter: 'agy-acp', title: '缺失工作树', runId: 'U3',
        binding: { worktree: path.join(tmpDir, 'nonexistent-wt') },
      },
      project: { projectId: 'proj-a' },
      artifact: null,
    });
    assert.equal(missingWt.opened, false);
    assert.ok(missingWt.fallback.includes('不存在'));

    // v3.0 scene.mjs：允许常规 symlink/junction/8.3 解析，仅拒网络路径与不存在目录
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
        run: {
          adapter: 'agy-acp', title: '联接工作树', runId: 'U4',
          binding: { worktree: junctionWt },
        },
        project: { projectId: 'proj-a' },
        artifact: null,
      });
      assert.equal(jScene.opened, true);
      assert.equal(launched.length, launchesBeforeJunction + 1);
    } else {
      t.diagnostic('sidecar-ipc.test#4: 沙盒限制创建 junction（EPERM），验证常规目录与网络路径拦截');
      const okNested = await openScene({
        run: {
          adapter: 'agy-acp', title: '常规工作树', runId: 'U4',
          binding: { worktree: realWtDir },
        },
        project: { projectId: 'proj-a' },
        artifact: null,
      });
      assert.equal(okNested.opened, true);
      assert.equal(launched.length, launchesBeforeJunction + 1);
    }

    // v2.3 scene.mjs：direct 打开 project.root（带“项目根目录”标签），仅含 profile 缺 purpose/isolation 保守按 worktree 不回退，前置空格 UNC 拒绝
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
      run: {
        adapter: 'agy-acp',
        title: '缺路由保守按工作树',
        runId: 'U6',
        profile: 'neon-xhigh',
        binding: {},
      },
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

    // projects.mjs 拦截前置空格 UNC 根目录，但允许离线本地目录通过初始化字符串规范化
    assert.throws(
      () =>
        createProjectRegistry({
          initialProjects: {
            'proj-unc': { projectId: 'proj-unc', root: '  \\\\server\\share' },
          },
        }),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
    );
    const offlineReg = createProjectRegistry({
      initialProjects: {
        'proj-offline': { projectId: 'proj-offline', root: path.join(tmpDir, 'offline-not-created-yet') },
      },
    });
    assert.deepEqual(offlineReg.listIds(), ['proj-offline']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('6. B1-04 & P2-05: startIpc 兜底异常日志脱敏，绝不泄漏原始异常或凭据到 stderr', async (t) => {
  const realTmpBase = realpathSafe(os.tmpdir());
  const tmpDir = fs.mkdtempSync(path.join(realTmpBase, 'agy-overseer-ipc-b104-'));
  try {
    const stderrChunks = [];
    const writeMock = t.mock.method(process.stderr, 'write', (chunk) => {
      stderrChunks.push(String(chunk));
      return true;
    });
    let callSeq = 0;
    const ipc = await startIpc({
      dataDir: tmpDir,
      instanceId: 'inst-err-log',
      service: {
        async call() {
          callSeq += 1;
          if (callSeq === 1) {
            const e = new TypeError('RAW_SECRET_TOKEN_XYZ_DO_NOT_LOG');
            e.code = 'ETIMEDOUT';
            throw e;
          }
          const e = new Error('RAW_SECRET_TOKEN_UNKNOWN_DO_NOT_LOG');
          e.name = 'SecretCustomTokenErr';
          e.code = 'E_CUSTOM_SECRET_CODE';
          throw e;
        },
        async drain() {
          return { draining: true };
        },
      },
    });
    try {
      const res = await httpRequest({
        port: ipc.port,
        method: 'POST',
        path: '/v1/call',
        headers: {
          'X-Overseer-Instance-Id': 'inst-err-log',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          actor: { role: 'reader', subject: 's1', projectIds: [] },
          op: 'query',
          input: { view: 'projects' },
        }),
      });
      assert.equal(res.status, 500);
      const resUnknown = await httpRequest({
        port: ipc.port,
        method: 'POST',
        path: '/v1/call',
        headers: {
          'X-Overseer-Instance-Id': 'inst-err-log',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          actor: { role: 'reader', subject: 's1', projectIds: [] },
          op: 'secret_custom_op_token',
          input: { view: 'projects' },
        }),
      });
      assert.equal(resUnknown.status, 500);
      const joinedStderr = stderrChunks.join('');
      assert.match(joinedStderr, /stage=ipc_request op=query errType=TypeError code=ETIMEDOUT/);
      assert.match(joinedStderr, /stage=ipc_request op=call errType=UnknownError code=UNKNOWN/);
      assert.equal(joinedStderr.includes('RAW_SECRET_TOKEN_XYZ_DO_NOT_LOG'), false);
      assert.equal(joinedStderr.includes('RAW_SECRET_TOKEN_UNKNOWN_DO_NOT_LOG'), false);
      assert.equal(joinedStderr.includes('SecretCustomTokenErr'), false);
      assert.equal(joinedStderr.includes('E_CUSTOM_SECRET_CODE'), false);
      assert.equal(joinedStderr.includes('secret_custom_op_token'), false);
    } finally {
      writeMock.mock.restore();
      await ipc.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('7. B2-02: /v1/admin/reload 拒绝重复并发重载且仅触发一次 onDrainComplete', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-reload-dup-'));
  try {
    let drainCalls = 0;
    let onDrainCompleteCalls = 0;
    let releaseFirstDrain;
    let resolveDone;
    const drainDone = new Promise((r) => {
      resolveDone = r;
    });

    const ipc = await startIpc({
      dataDir: tmpDir,
      instanceId: 'inst-dup-reload',
      service: {
        async call() {
          return { ok: true, data: {} };
        },
        async drain({ ifInstanceId }) {
          drainCalls += 1;
          await new Promise((r) => {
            releaseFirstDrain = r;
          });
          return { draining: true, instanceId: ifInstanceId };
        },
      },
      onDrainComplete: () => {
        onDrainCompleteCalls += 1;
        resolveDone();
      },
    });

    const headers = {
      'X-Overseer-Instance-Id': 'inst-dup-reload',
      'Content-Type': 'application/json',
    };

    const req1 = httpRequest({
      port: ipc.port,
      method: 'POST',
      path: '/v1/admin/reload',
      headers,
      body: JSON.stringify({ ifInstanceId: 'inst-dup-reload' }),
    });
    await new Promise((r) => setTimeout(r, 20));
    const req2 = await httpRequest({
      port: ipc.port,
      method: 'POST',
      path: '/v1/admin/reload',
      headers,
      body: JSON.stringify({ ifInstanceId: 'inst-dup-reload' }),
    });
    assert.equal(req2.status, 409);
    assert.equal(req2.json.error.code, ERROR_CODES.BUSY);

    releaseFirstDrain();
    const res1 = await req1;
    assert.equal(res1.status, 202);
    assert.equal(res1.json.draining, true);

    await drainDone;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(drainCalls, 1);
    assert.equal(onDrainCompleteCalls, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('8. P2-04 回归：/v1/admin/reload 成功 drain 后客户端异常断连，close 兜底共用 finishDrainOnce 绝不永久停在 draining', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-reload-close-'));
  try {
    let onDrainCompleteCalls = 0;
    let releaseDrain;
    let drainEnteredResolve;
    const drainEntered = new Promise((r) => {
      drainEnteredResolve = r;
    });
    let resolveDone;
    const drainDone = new Promise((r) => {
      resolveDone = r;
    });

    const ipc = await startIpc({
      dataDir: tmpDir,
      instanceId: 'inst-drain-abort',
      service: {
        async call() {
          return { ok: true, data: {} };
        },
        async drain({ ifInstanceId }) {
          drainEnteredResolve();
          await new Promise((r) => {
            releaseDrain = r;
          });
          return { draining: true, instanceId: ifInstanceId };
        },
      },
      onDrainComplete: () => {
        onDrainCompleteCalls += 1;
        resolveDone();
      },
    });

    const body = JSON.stringify({ ifInstanceId: 'inst-drain-abort' });
    const req = http.request({
      host: '127.0.0.1',
      port: ipc.port,
      method: 'POST',
      path: '/v1/admin/reload',
      headers: {
        'X-Overseer-Instance-Id': 'inst-drain-abort',
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body, 'utf8'),
      },
    });
    req.on('error', () => {});
    req.end(body);

    // 等待服务端进入 service.drain() 后主动销毁客户端连接，模拟异常断连
    await drainEntered;
    req.destroy();
    await new Promise((r) => setTimeout(r, 30));

    // 放行 service.drain() 完成，验证 close/destroyed 兜底仍触发且仅触发一次 finishDrainOnce
    releaseDrain();
    await Promise.race([
      drainDone,
      new Promise((_, reject) => setTimeout(() => reject(new Error('onDrainComplete 未触发，疑似永久停在 draining')), 1500)),
    ]);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(onDrainCompleteCalls, 1);
    assert.equal(fs.existsSync(ipc.descriptorPath), false, 'drain 收口后应删除描述文件');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('10. v3.0 IPC 取消 patch 级版本全等锁：descriptor 写入 ipcMajor/features/version，同代异版写读均放行且响应头回显版本与实例', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-ipc-ver-srv-'));
  try {
    const calledOps = [];
    const ipc = await startIpc({
      dataDir: tmpDir,
      instanceId: 'inst-ver-guard',
      service: {
        async call({ op }) {
          calledOps.push(op);
          return { ok: true, data: { op } };
        },
        async drain() {
          return { draining: true };
        },
      },
    });
    try {
      const desc = JSON.parse(fs.readFileSync(ipc.descriptorPath, 'utf8'));
      assert.equal(desc.ipcMajor, IPC_MAJOR);
      assert.deepEqual(desc.features, [...IPC_FEATURES]);
      assert.equal(desc.version, OVERSEER_VERSION, 'sidecar-ipc.json 必须写入当前 OVERSEER_VERSION');
      assert.equal(desc.token, undefined);

      const baseHeaders = {
        'X-Overseer-Instance-Id': 'inst-ver-guard',
        'Content-Type': 'application/json',
      };
      const actor = { subject: 'app-root:1', canRead: true, canDispatch: true, canBoardAct: false, projectIds: ['dev'] };

      // v3.0 按 ipcMajor / features 协商，不再因缺/异 patch 版本头拒 409
      for (const extraHeaders of [{}, { 'X-Overseer-Version': '3.0.1' }, { 'X-Overseer-Version': '3.1.0' }]) {
        const resDispatch = await httpRequest({
          port: ipc.port,
          method: 'POST',
          path: '/v1/call',
          headers: { ...baseHeaders, ...extraHeaders },
          body: JSON.stringify({
            actor,
            op: 'dispatch',
            input: { requestId: 'req-v3-compat', projectId: 'dev', purpose: 'implement', prompt: 'compat', title: 'compat' },
          }),
        });
        assert.equal(resDispatch.status, 200);
        assert.equal(resDispatch.headers['x-overseer-version'], OVERSEER_VERSION);
        assert.equal(resDispatch.headers['x-overseer-instance-id'], 'inst-ver-guard');
      }

      // 错误实例头仍严格返回 409 STALE_CONTROL + instanceMismatch
      const resWrongInst = await httpRequest({
        port: ipc.port,
        method: 'POST',
        path: '/v1/call',
        headers: { 'X-Overseer-Instance-Id': 'other-inst', 'Content-Type': 'application/json' },
        body: JSON.stringify({ actor, op: 'dispatch', input: { requestId: 'req-bad-inst' } }),
      });
      assert.equal(resWrongInst.status, 409);
      assert.equal(resWrongInst.json.error.code, ERROR_CODES.STALE_CONTROL);
      assert.equal(resWrongInst.json.error.instanceMismatch, true);

      assert.deepEqual(calledOps, ['dispatch', 'dispatch', 'dispatch']);
    } finally {
      await ipc.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('/v1/health（v3.0 免 Bearer）透出脱敏 worktreeRetention（无路径/项目名/Run ID/异常泄漏，错实例拒 409）', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-health-ret-'));
  try {
    const completeSample = {
      v: 1,
      mode: 'observe',
      coverage: 'complete',
      capacity: 8,
      buckets: 3,
      fullBuckets: 2,
      overflowBuckets: 1,
      present: 30,
      cohort: 13,
      protected: 17,
      within: 11,
      overflow: 2,
      aboveCapacity: 11,
      protectedBy: { changed: 15, active: 0, investigate: 1, occupied: 1, legacy: 0, uncertain: 0 },
      other: { metadataOnly: 0, missingOnly: 0, directoryOnly: 0, unbound: 0, unattributed: 0 },
      reason: null,
    };

    const ipc = await startIpc({
      dataDir: tmpDir,
      instanceId: 'inst-ret-1',
      service: {
        async call() { return { ok: true, data: {} }; },
        async drain() { return { draining: true, instanceId: 'inst-ret-1' }; },
        getWorktreeRetentionHealth() { return completeSample; },
      },
    });
    try {
      const noHeader = await httpRequest({
        port: ipc.port,
        method: 'GET',
        path: '/v1/health',
        headers: {},
      });
      assert.equal(noHeader.status, 200);

      const wrongInst = await httpRequest({
        port: ipc.port,
        method: 'GET',
        path: '/v1/health',
        headers: { 'X-Overseer-Instance-Id': 'inst-wrong' },
      });
      assert.equal(wrongInst.status, 409);

      const okRes = await httpRequest({
        port: ipc.port,
        method: 'GET',
        path: '/v1/health',
        headers: { 'X-Overseer-Instance-Id': 'inst-ret-1' },
      });
      assert.equal(okRes.status, 200);
      assert.deepEqual(okRes.json.worktreeRetention, completeSample);
      const serialized = JSON.stringify(okRes.json.worktreeRetention);
      for (const forbidden of ['runId', 'projectId', 'projectRoot', 'gitCommonDir', 'worktree', 'C:\\', 'D:\\', 'Error', 'stack']) {
        assert.equal(serialized.includes(forbidden), false, `health 摘要不得包含 ${forbidden}`);
      }
    } finally {
      await ipc.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v4 IPC_MAJOR=4：/v1/health 返回 activeCases/waitingCases、POST /v1/peer-ask 校验 instanceId 与排空保护、ctl 识别旧代 v3 免 Bearer', async () => {
  const { isLegacyDescriptor, isV3Descriptor, isV4Descriptor, readHealth } = await import('../../src/ctl/sidecar-client.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-ipc-v4-'));
  try {
    const peerCalls = [];
    const ipc = await startIpc({
      dataDir: tmpDir,
      instanceId: 'inst-v4-peer',
      service: {
        async call() { return { ok: true, data: {} }; },
        async drain({ ifInstanceId }) { return { draining: true, instanceId: ifInstanceId, waitingCases: 2 }; },
        getHealthCounts() { return { activeRuns: 1, activeCases: 2, waitingCases: 3 }; },
        async handlePeerAsk(payload) {
          peerCalls.push(payload);
          if (payload.peerToken === 'bad') {
            return { ok: false, error: { code: 'UNAUTHORIZED_PEER_TOKEN', message: 'bad token' } };
          }
          return { ok: true, reply: 'peer ok' };
        },
      },
    });
    try {
      const h = await httpRequest({
        port: ipc.port,
        method: 'GET',
        path: '/v1/health',
        headers: { 'X-Overseer-Instance-Id': 'inst-v4-peer' },
      });
      assert.equal(h.status, 200);
      assert.equal(h.json.ipcMajor, 4);
      assert.equal(h.json.activeRuns, 1);
      assert.equal(h.json.activeCases, 2);
      assert.equal(h.json.waitingCases, 3);

      // peer-ask instanceId 失配 -> 409
      const badInst = await httpRequest({
        port: ipc.port,
        method: 'POST',
        path: '/v1/peer-ask',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instanceId: 'wrong-inst', runId: 'r1', peerToken: 't', to: 'm2', question: 'hi' }),
      });
      assert.equal(badInst.status, 409);
      assert.equal(badInst.json.error.code, ERROR_CODES.STALE_CONTROL);
      assert.equal(peerCalls.length, 0);

      // peer-ask bad token -> 401
      const badTok = await httpRequest({
        port: ipc.port,
        method: 'POST',
        path: '/v1/peer-ask',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instanceId: 'inst-v4-peer', runId: 'r1', peerToken: 'bad', to: 'm2', question: 'hi' }),
      });
      assert.equal(badTok.status, 401);
      assert.equal(badTok.json.error.code, 'UNAUTHORIZED_PEER_TOKEN');

      // peer-ask 正常 -> 200
      const okPeer = await httpRequest({
        port: ipc.port,
        method: 'POST',
        path: '/v1/peer-ask',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instanceId: 'inst-v4-peer', runId: 'r1', peerToken: 'good', to: 'm2', question: 'hi' }),
      });
      assert.equal(okPeer.status, 200);
      assert.deepEqual(okPeer.json, { ok: true, reply: 'peer ok' });

      // ctl 识别 v4 与旧代 v3（免 Bearer）
      const v4Desc = { ipcMajor: 4, features: [...IPC_FEATURES], version: OVERSEER_VERSION, instanceId: 'inst-v4-peer', port: ipc.port };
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
          return new Response(JSON.stringify({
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
          }), { status: 200, headers: { 'x-overseer-version': OVERSEER_VERSION, 'x-overseer-instance-id': 'inst-v3-old' } });
        },
      });
      assert.equal(hV3.ok, true);
      assert.equal(hV3.health.legacy, true);
      assert.equal(hV3.health.ipcMajor, 3);
      assert.equal(hV3.health.activeSalons, 2);
      assert.equal(hV3.health.activeCases, null);
    } finally {
      await ipc.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
