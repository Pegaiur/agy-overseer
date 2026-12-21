// 事件信号发射器（signals.mjs）与测试等待辅助（wait-runs.mjs）单元测试。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { realpathSafe } from '../../src/platform/fs-security.mjs';
import { createRunSignalEmitter, isValidSignalFile } from '../../src/sidecar/signals.mjs';
import { waitForRuns } from '../helpers/wait-runs.mjs';

function makeTmpDir(prefix = 'agy-overseer-signals-test-') {
  return realpathSafe(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test('1. emitSettled 写入无敏 4 字段 JSON、防路径/参数越界、覆盖损坏 0 字节文件与 flush()', async () => {
  const root = makeTmpDir();
  const signalsDir = path.join(root, 'signals');
  const errors = [];
  const emitter = createRunSignalEmitter({
    signalsDir,
    clock: () => 1_700_000_000_123,
    onError: (err) => errors.push(err.message),
  });

  try {
    // 1) 正常落盘：严格仅含 4 个无敏字段
    const res1 = await emitter.emitSettled({ runId: 'run-alpha_1.0', status: 'completed' });
    assert.deepEqual(res1, { ok: true, existed: false });

    const donePath = path.join(signalsDir, 'run-alpha_1.0.done');
    const raw = fs.readFileSync(donePath, 'utf8');
    const parsed = JSON.parse(raw);
    assert.deepEqual(Object.keys(parsed).sort(), ['endedAt', 'runId', 'status', 'v']);
    assert.deepEqual(parsed, {
      v: 1,
      runId: 'run-alpha_1.0',
      status: 'completed',
      endedAt: 1_700_000_000_123,
    });
    assert.equal(await isValidSignalFile(donePath, 'run-alpha_1.0', signalsDir), true);

    // 2) 合法 .done 已存在时返回 existed: true 且不覆盖原时间戳
    const res2 = await emitter.emitSettled({
      runId: 'run-alpha_1.0',
      status: 'failed',
      endedAt: 1_700_000_999_999,
    });
    assert.deepEqual(res2, { ok: true, existed: true });
    assert.equal(JSON.parse(fs.readFileSync(donePath, 'utf8')).status, 'completed');

    // 3) 损坏的 0 字节常规 .done 文件应通过原子 rename 覆盖修复
    const corruptPath = path.join(signalsDir, 'run-corrupt.done');
    fs.writeFileSync(corruptPath, '', 'utf8');
    assert.equal(fs.statSync(corruptPath).size, 0);
    const repaired = await emitter.emitSettled({
      runId: 'run-corrupt',
      status: 'failed',
      endedAt: 1_700_000_001_000,
    });
    assert.deepEqual(repaired, { ok: true, existed: false });
    assert.deepEqual(JSON.parse(fs.readFileSync(corruptPath, 'utf8')), {
      v: 1,
      runId: 'run-corrupt',
      status: 'failed',
      endedAt: 1_700_000_001_000,
    });

    // 4) 非法 runId / 非终态 status / 含 .. 的 runId 均拒绝并不抛错
    assert.deepEqual(await emitter.emitSettled({ runId: '../escape', status: 'completed' }), { ok: false });
    assert.deepEqual(await emitter.emitSettled({ runId: 'a..b', status: 'completed' }), { ok: false });
    assert.deepEqual(await emitter.emitSettled({ runId: 'run-active', status: 'running' }), { ok: false });
    assert.deepEqual(await emitter.emitSettled({ runId: 'run-bad-ts', status: 'completed', endedAt: 1.5 }), { ok: false });
    assert.ok(errors.length >= 4);

    // 5) 并发写与 flush() 有界等待全部 pendingWrites 完成
    const writes = [
      emitter.emitSettled({ runId: 'run-flush-1', status: 'completed', endedAt: 100 }),
      emitter.emitSettled({ runId: 'run-flush-2', status: 'unknown', endedAt: 200 }),
      emitter.emitSettled({ runId: 'run-flush-3', status: 'cancelled', endedAt: 300 }),
    ];
    const flushed = await emitter.flush(2000);
    assert.equal(flushed.timedOut, false);
    assert.equal(flushed.pending, 0);
    const results = await Promise.all(writes);
    assert.ok(results.every((r) => r.ok === true));

    // 6) 网络路径与相对路径信号目录必须被安全校验拒绝且永不抛错
    for (const badDir of ['\\\\server\\share\\signals', 'relative\\signals']) {
      const badErrors = [];
      const badEmitter = createRunSignalEmitter({
        signalsDir: badDir,
        onError: (err) => badErrors.push(err.message),
      });
      const badRes = await badEmitter.emitSettled({ runId: 'run-net', status: 'completed', endedAt: 123 });
      assert.deepEqual(badRes, { ok: false });
      assert.ok(badErrors.length >= 1);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('2. 目录占位拒绝、目录外 .done 符号链接拒绝、本地软链/Junction signalsDir 正常收发', async (t) => {
  const root = makeTmpDir();
  const signalsDir = path.join(root, 'signals');
  fs.mkdirSync(signalsDir, { recursive: true });
  const errors = [];
  const emitter = createRunSignalEmitter({
    signalsDir,
    clock: () => 1_700_000_000_000,
    onError: (err) => errors.push(err.message),
  });

  try {
    // 1) 目录占位于 .done：真实文件系统直接验证拒绝覆盖与读取
    const dirTarget = path.join(signalsDir, 'run-isdir.done');
    fs.mkdirSync(dirTarget);
    const dirRes = await emitter.emitSettled({ runId: 'run-isdir', status: 'completed' });
    assert.deepEqual(dirRes, { ok: false });
    assert.equal(await isValidSignalFile(dirTarget, 'run-isdir', signalsDir), false);

    // 2) 指向 signalsDir 外的 .done 符号链接仍须被 realpath 父目录核验拦截（无权限时 mock realpathSync）
    const realFile = path.join(root, 'outside.json');
    fs.writeFileSync(realFile, JSON.stringify({ v: 1, runId: 'run-sym', status: 'completed', endedAt: 123 }), 'utf8');
    const symPath = path.join(signalsDir, 'run-sym.done');

    let createdRealSymlink = false;
    try {
      fs.symlinkSync(realFile, symPath);
      createdRealSymlink = true;
    } catch {
      createdRealSymlink = false;
    }

    if (createdRealSymlink) {
      assert.equal(await isValidSignalFile(symPath, 'run-sym', signalsDir), false);
      const waitRes = await waitForRuns({
        runIds: ['run-sym'],
        signalsDir,
        timeoutMs: 80,
        pollIntervalMs: 20,
      });
      assert.equal(waitRes.timedOut, true);
      assert.equal(waitRes.done.length, 0);
    } else {
      fs.writeFileSync(symPath, JSON.stringify({ v: 1, runId: 'run-sym', status: 'completed', endedAt: 123 }), 'utf8');
      const origRealpath = fs.realpathSync;
      const origRealpathNative = fs.realpathSync.native;
      const fakeRealpath = (p, ...rest) => {
        if (String(p).toLowerCase().endsWith('run-sym.done')) return realFile;
        return origRealpath.call(fs, p, ...rest);
      };
      fakeRealpath.native = (p, ...rest) => {
        if (String(p).toLowerCase().endsWith('run-sym.done')) return realFile;
        return typeof origRealpathNative === 'function'
          ? origRealpathNative.call(fs.realpathSync, p, ...rest)
          : origRealpath.call(fs, p, ...rest);
      };
      const rpMock = t.mock.method(fs, 'realpathSync', fakeRealpath);
      try {
        assert.equal(await isValidSignalFile(symPath, 'run-sym', signalsDir), false);
        const waitRes = await waitForRuns({
          runIds: ['run-sym'],
          signalsDir,
          timeoutMs: 80,
          pollIntervalMs: 20,
        });
        assert.equal(waitRes.timedOut, true);
        assert.equal(waitRes.done.length, 0);
      } finally {
        rpMock.mock.restore();
      }
    }

    // 3) 本地软链/Junction signalsDir 应正常 emit 与 waitForRuns 收发
    const realSignalsTarget = path.join(root, 'real-signals-target');
    fs.mkdirSync(realSignalsTarget, { recursive: true });
    const linkSignalsDir = path.join(root, 'signals-link');
    let linkedRealDir = false;
    try {
      fs.symlinkSync(realSignalsTarget, linkSignalsDir, process.platform === 'win32' ? 'junction' : 'dir');
      linkedRealDir = true;
    } catch {
      linkedRealDir = false;
    }

    if (linkedRealDir) {
      const linkEmitter = createRunSignalEmitter({
        signalsDir: linkSignalsDir,
        clock: () => 1_700_000_000_456,
        onError: (err) => errors.push(err.message),
      });
      const emitRes = await linkEmitter.emitSettled({ runId: 'run-link-ok', status: 'completed' });
      assert.deepEqual(emitRes, { ok: true, existed: false });
      assert.equal(await isValidSignalFile(path.join(linkSignalsDir, 'run-link-ok.done'), 'run-link-ok', linkSignalsDir), true);
      const waitRes = await waitForRuns({
        runIds: ['run-link-ok'],
        signalsDir: linkSignalsDir,
        timeoutMs: 500,
        pollIntervalMs: 20,
      });
      assert.equal(waitRes.ok, true);
      assert.deepEqual(waitRes.done, [{ runId: 'run-link-ok', status: 'completed', endedAt: 1_700_000_000_456 }]);
    } else {
      fs.mkdirSync(linkSignalsDir, { recursive: true });
      const origRealpath = fs.realpathSync;
      const origRealpathNative = fs.realpathSync.native;
      const rewriteLinkDir = (p) => {
        const s = String(p);
        if (s.toLowerCase() === linkSignalsDir.toLowerCase()) return realSignalsTarget;
        const prefix = `${linkSignalsDir.toLowerCase()}${path.sep}`;
        if (s.toLowerCase().startsWith(prefix)) {
          return path.join(realSignalsTarget, s.slice(linkSignalsDir.length + 1));
        }
        return null;
      };
      const fakeDirRealpath = (p, ...rest) => {
        const mapped = rewriteLinkDir(p);
        if (mapped) return mapped;
        return origRealpath.call(fs, p, ...rest);
      };
      fakeDirRealpath.native = (p, ...rest) => {
        const mapped = rewriteLinkDir(p);
        if (mapped) return mapped;
        return typeof origRealpathNative === 'function'
          ? origRealpathNative.call(fs.realpathSync, p, ...rest)
          : origRealpath.call(fs, p, ...rest);
      };
      const rpDirMock = t.mock.method(fs, 'realpathSync', fakeDirRealpath);
      try {
        const linkEmitter = createRunSignalEmitter({
          signalsDir: linkSignalsDir,
          clock: () => 1_700_000_000_456,
          onError: (err) => errors.push(err.message),
        });
        const emitRes = await linkEmitter.emitSettled({ runId: 'run-link-ok', status: 'completed' });
        assert.deepEqual(emitRes, { ok: true, existed: false });
        assert.equal(fs.existsSync(path.join(realSignalsTarget, 'run-link-ok.done')), true);
        const waitRes = await waitForRuns({
          runIds: ['run-link-ok'],
          signalsDir: linkSignalsDir,
          timeoutMs: 500,
          pollIntervalMs: 20,
        });
        assert.equal(waitRes.ok, true);
        assert.deepEqual(waitRes.done, [{ runId: 'run-link-ok', status: 'completed', endedAt: 1_700_000_000_456 }]);
      } finally {
        rpDirMock.mock.restore();
      }
    }

    assert.ok(errors.length >= 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('3. prune() 严防误删非 Overseer 命名文件，精准清理过期 tmp、过期/损坏 .done 与超限合法 .done', async () => {
  const root = makeTmpDir();
  const signalsDir = path.join(root, 'signals');
  let now = 1_700_000_000_000;

  try {
    // 目录尚未创建时 prune() 应静默跳过且不自动创建目录
    const emitterMissing = createRunSignalEmitter({ signalsDir, clock: () => now });
    const missingStats = await emitterMissing.prune();
    assert.deepEqual(missingStats, { prunedTmp: 0, prunedExpired: 0, prunedOverflow: 0 });
    assert.equal(fs.existsSync(signalsDir), false);

    fs.mkdirSync(signalsDir, { recursive: true });
    const emitter = createRunSignalEmitter({
      signalsDir,
      maxAgeMs: 100_000,
      maxFiles: 2,
      clock: () => now,
    });

    // 非 Overseer 命名文件（无论多旧）绝不允许被删除
    const keepFooTmp = path.join(signalsDir, 'foo.tmp');
    const keepOtherTxt = path.join(signalsDir, 'other.txt');
    const keepBadDoneName = path.join(signalsDir, 'bad..name.done');
    const keepDir = path.join(signalsDir, 'keep-dir.done');
    fs.writeFileSync(keepFooTmp, 'important', 'utf8');
    fs.writeFileSync(keepOtherTxt, 'keep', 'utf8');
    fs.writeFileSync(keepBadDoneName, 'keep', 'utf8');
    fs.mkdirSync(keepDir);
    const ancientSec = (now - 999_999_999) / 1000;
    fs.utimesSync(keepFooTmp, ancientSec, ancientSec);
    fs.utimesSync(keepOtherTxt, ancientSec, ancientSec);
    fs.utimesSync(keepBadDoneName, ancientSec, ancientSec);

    // 残留 .overseer-sig.tmp：超过 10 分钟的删，未超过的留
    const oldTmp = path.join(signalsDir, 'run-old.1234.abcdef012345.overseer-sig.tmp');
    const freshTmp = path.join(signalsDir, 'run-fresh.1234.abcdef012345.overseer-sig.tmp');
    fs.writeFileSync(oldTmp, '{}', 'utf8');
    fs.writeFileSync(freshTmp, '{}', 'utf8');
    fs.utimesSync(oldTmp, (now - 700_000) / 1000, (now - 700_000) / 1000);
    fs.utimesSync(freshTmp, (now - 60_000) / 1000, (now - 60_000) / 1000);

    // 过期合法 .done 与过期损坏 .done
    const expiredDone = path.join(signalsDir, 'run-expired.done');
    const expiredCorruptDone = path.join(signalsDir, 'run-corrupt-old.done');
    fs.writeFileSync(
      expiredDone,
      JSON.stringify({ v: 1, runId: 'run-expired', status: 'completed', endedAt: now - 200_000 }),
      'utf8',
    );
    fs.writeFileSync(expiredCorruptDone, '', 'utf8');
    fs.utimesSync(expiredDone, (now - 200_000) / 1000, (now - 200_000) / 1000);
    fs.utimesSync(expiredCorruptDone, (now - 200_000) / 1000, (now - 200_000) / 1000);

    // 3 个未过期的合法 .done，maxFiles = 2 时最旧的应被裁剪
    const keepIds = [
      { id: 'run-keep-oldest', age: 50_000 },
      { id: 'run-keep-mid', age: 30_000 },
      { id: 'run-keep-newest', age: 10_000 },
    ];
    for (const item of keepIds) {
      const p = path.join(signalsDir, `${item.id}.done`);
      fs.writeFileSync(
        p,
        JSON.stringify({ v: 1, runId: item.id, status: 'completed', endedAt: now - item.age }),
        'utf8',
      );
      fs.utimesSync(p, (now - item.age) / 1000, (now - item.age) / 1000);
    }

    const stats = await emitter.prune();
    assert.deepEqual(stats, { prunedTmp: 1, prunedExpired: 2, prunedOverflow: 1 });

    // 验证保留与清理集合完全准确
    assert.equal(fs.existsSync(keepFooTmp), true);
    assert.equal(fs.existsSync(keepOtherTxt), true);
    assert.equal(fs.existsSync(keepBadDoneName), true);
    assert.equal(fs.existsSync(keepDir), true);
    assert.equal(fs.existsSync(freshTmp), true);
    assert.equal(fs.existsSync(oldTmp), false);
    assert.equal(fs.existsSync(expiredDone), false);
    assert.equal(fs.existsSync(expiredCorruptDone), false);
    assert.equal(fs.existsSync(path.join(signalsDir, 'run-keep-oldest.done')), false);
    assert.equal(fs.existsSync(path.join(signalsDir, 'run-keep-mid.done')), true);
    assert.equal(fs.existsSync(path.join(signalsDir, 'run-keep-newest.done')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('4. waitForRuns 生命周期：缺席目录不建目录且有界超时、出现恢复、重建重挂、超时前最后一次扫描与 AbortSignal 清理', async () => {
  const root = makeTmpDir();
  try {
    // 4a) 目录始终不存在：不得创建目录，按超时有界返回 timedOut: true
    const neverDir = path.join(root, 'never-exists');
    const missRes = await waitForRuns({
      runIds: ['run-missing-1'],
      signalsDir: neverDir,
      timeoutMs: 120,
      dirWaitIntervalMs: 30,
      pollIntervalMs: 30,
    });
    assert.equal(fs.existsSync(neverDir), false);
    assert.deepEqual(missRes, {
      ok: false,
      mode: 'any',
      timedOut: true,
      done: [],
      pending: ['run-missing-1'],
    });

    // 4b) 挂载前目录缺失，稍后创建目录并落盘信号，自动挂载恢复唤醒
    const appearDir = path.join(root, 'appear-later');
    setTimeout(() => {
      fs.mkdirSync(appearDir, { recursive: true });
      fs.writeFileSync(
        path.join(appearDir, 'run-appear.done'),
        JSON.stringify({ v: 1, runId: 'run-appear', status: 'completed', endedAt: 111 }),
        'utf8',
      );
    }, 60);
    const appearRes = await waitForRuns({
      runIds: ['run-appear'],
      signalsDir: appearDir,
      timeoutMs: 2000,
      dirWaitIntervalMs: 30,
      pollIntervalMs: 40,
    });
    assert.deepEqual(appearRes, {
      ok: true,
      mode: 'any',
      timedOut: false,
      done: [{ runId: 'run-appear', status: 'completed', endedAt: 111 }],
      pending: [],
    });

    // 4c) 目录被删除后重建：watcher 重挂并捕获重建后写入的信号
    const recreateDir = path.join(root, 'recreate-dir');
    fs.mkdirSync(recreateDir, { recursive: true });
    setTimeout(() => {
      fs.rmSync(recreateDir, { recursive: true, force: true });
      setTimeout(() => {
        fs.mkdirSync(recreateDir, { recursive: true });
        fs.writeFileSync(
          path.join(recreateDir, 'run-recreated.done'),
          JSON.stringify({ v: 1, runId: 'run-recreated', status: 'failed', endedAt: 222 }),
          'utf8',
        );
      }, 40);
    }, 40);
    const recreateRes = await waitForRuns({
      runIds: ['run-recreated'],
      signalsDir: recreateDir,
      timeoutMs: 2500,
      dirWaitIntervalMs: 30,
      pollIntervalMs: 35,
    });
    assert.deepEqual(recreateRes, {
      ok: true,
      mode: 'any',
      timedOut: false,
      done: [{ runId: 'run-recreated', status: 'failed', endedAt: 222 }],
      pending: [],
    });

    // 4d) 超时前最后一次同步扫描：dirWaitIntervalMs 远大于 timeoutMs，确保仅靠超时前最终同步扫描命中
    const lastScanDir = path.join(root, 'last-scan');
    setTimeout(() => {
      fs.mkdirSync(lastScanDir, { recursive: true });
      fs.writeFileSync(
        path.join(lastScanDir, 'run-last-scan.done'),
        JSON.stringify({ v: 1, runId: 'run-last-scan', status: 'unknown', endedAt: 333 }),
        'utf8',
      );
    }, 45);
    const lastScanRes = await waitForRuns({
      runIds: ['run-last-scan'],
      signalsDir: lastScanDir,
      timeoutMs: 140,
      dirWaitIntervalMs: 5000,
      pollIntervalMs: 5000,
    });
    assert.deepEqual(lastScanRes, {
      ok: true,
      mode: 'any',
      timedOut: false,
      done: [{ runId: 'run-last-scan', status: 'unknown', endedAt: 333 }],
      pending: [],
    });

    // 4e) AbortSignal 完整清理：中止后立即 reject 且支持已中止信号直接返回
    const ac = new AbortController();
    const abortDir = path.join(root, 'abort-dir');
    fs.mkdirSync(abortDir, { recursive: true });
    setTimeout(() => ac.abort(new Error('manual_cancel')), 40);
    await assert.rejects(
      () =>
        waitForRuns({
          runIds: ['run-never'],
          signalsDir: abortDir,
          timeoutMs: 10_000,
          pollIntervalMs: 500,
          signal: ac.signal,
        }),
      (err) => err?.message === 'manual_cancel',
    );
    await assert.rejects(
      () => waitForRuns({ runIds: ['run-never'], signalsDir: abortDir, signal: ac.signal }),
      (err) => err?.message === 'manual_cancel',
    );

    // 4f) mode=all 与仅保留白名单 3 字段（剥离恶意多余字段）
    const allDir = path.join(root, 'all-dir');
    fs.mkdirSync(allDir, { recursive: true });
    fs.writeFileSync(
      path.join(allDir, 'r-1.done'),
      JSON.stringify({ v: 1, runId: 'r-1', status: 'completed', endedAt: 10, extra: 'secret' }),
      'utf8',
    );
    setTimeout(() => {
      fs.writeFileSync(
        path.join(allDir, 'r-2.done'),
        JSON.stringify({ v: 1, runId: 'r-2', status: 'cancelled', endedAt: 20 }),
        'utf8',
      );
    }, 45);
    const allRes = await waitForRuns({
      runIds: ['r-1', 'r-2', 'r-1'],
      mode: 'all',
      signalsDir: allDir,
      timeoutMs: 2000,
      pollIntervalMs: 30,
    });
    assert.deepEqual(allRes, {
      ok: true,
      mode: 'all',
      timedOut: false,
      done: [
        { runId: 'r-1', status: 'completed', endedAt: 10 },
        { runId: 'r-2', status: 'cancelled', endedAt: 20 },
      ],
      pending: [],
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('5. v2.4.0 沙龙 awaiting_human 唤醒信号：emitSettled、isValidSignalFile 与 waitForRuns 全链路兼容 4 字段白名单', async () => {
  const root = makeTmpDir();
  const signalsDir = path.join(root, 'signals');
  const emitter = createRunSignalEmitter({ signalsDir, clock: () => 1_700_000_555_000 });
  try {
    const waitId = 'salon-abc12345.s1';
    const emitted = await emitter.emitSettled({ runId: waitId, status: 'awaiting_human' });
    assert.deepEqual(emitted, { ok: true, existed: false });

    const donePath = path.join(signalsDir, `${waitId}.done`);
    assert.equal(await isValidSignalFile(donePath, waitId, signalsDir), true);
    const parsed = JSON.parse(fs.readFileSync(donePath, 'utf8'));
    assert.deepEqual(parsed, {
      v: 1,
      runId: waitId,
      status: 'awaiting_human',
      endedAt: 1_700_000_555_000,
    });

    const waitRes = await waitForRuns({
      runIds: [waitId],
      mode: 'any',
      signalsDir,
      timeoutMs: 1000,
      pollIntervalMs: 25,
    });
    assert.deepEqual(waitRes, {
      ok: true,
      mode: 'any',
      timedOut: false,
      done: [{ runId: waitId, status: 'awaiting_human', endedAt: 1_700_000_555_000 }],
      pending: [],
    });

    // v4 Case waiting 唤醒信号亦合法
    const waitCaseRes = await emitter.emitSettled({ runId: 'case-abc12345.s1', status: 'waiting' });
    assert.deepEqual(waitCaseRes, { ok: true, existed: false });
    assert.equal(await isValidSignalFile(path.join(signalsDir, 'case-abc12345.s1.done'), 'case-abc12345.s1', signalsDir), true);

    // 非法进行态（starting/running/stopping）依然被拒绝
    assert.deepEqual(await emitter.emitSettled({ runId: 'salon-bad.s1', status: 'running' }), { ok: false });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('6. B2-02: prune 先判过期再解析 JSON、纳入 flush 待决集合不自等，且防并发重写竞态误删', async (t) => {
  const root = makeTmpDir();
  const signalsDir = path.join(root, 'signals');
  fs.mkdirSync(signalsDir, { recursive: true });
  let now = 1_700_000_000_000;

  try {
    // 7a) 过期文件在 prune 中先判 ageMs > maxAgeMs，绝不调用 readFile 解析其 JSON
    const emitter = createRunSignalEmitter({
      signalsDir,
      maxAgeMs: 100_000,
      maxFiles: 10,
      clock: () => now,
    });
    const expiredPath = path.join(signalsDir, 'run-exp-noread.done');
    const freshPath = path.join(signalsDir, 'run-fresh-read.done');
    fs.writeFileSync(expiredPath, '{invalid-json', 'utf8');
    fs.writeFileSync(
      freshPath,
      JSON.stringify({ v: 1, runId: 'run-fresh-read', status: 'completed', endedAt: now - 10_000 }),
      'utf8',
    );
    fs.utimesSync(expiredPath, (now - 200_000) / 1000, (now - 200_000) / 1000);
    fs.utimesSync(freshPath, (now - 10_000) / 1000, (now - 10_000) / 1000);

    const readTargets = [];
    const origReadFile = fs.promises.readFile;
    const readMock = t.mock.method(fs.promises, 'readFile', async (p, ...rest) => {
      readTargets.push(path.basename(String(p)));
      return origReadFile.call(fs.promises, p, ...rest);
    });
    try {
      const stats = await emitter.prune();
      assert.deepEqual(stats, { prunedTmp: 0, prunedExpired: 1, prunedOverflow: 0 });
      assert.equal(fs.existsSync(expiredPath), false);
      assert.equal(fs.existsSync(freshPath), true);
      assert.equal(readTargets.includes('run-exp-noread.done'), false, '过期文件不应读取或解析 JSON');
      assert.equal(readTargets.includes('run-fresh-read.done'), true, '未过期文件仍需解析校验');
    } finally {
      readMock.mock.restore();
    }

    // 7b) prune 纳入 flush 待决集合且 flush 不自等
    let releaseReaddir;
    const origReaddir = fs.promises.readdir;
    let interceptOnce = true;
    const readdirMock = t.mock.method(fs.promises, 'readdir', async (dir, ...rest) => {
      if (interceptOnce && path.resolve(String(dir)).toLowerCase() === path.resolve(signalsDir).toLowerCase()) {
        interceptOnce = false;
        await new Promise((r) => { releaseReaddir = r; });
      }
      return origReaddir.call(fs.promises, dir, ...rest);
    });
    try {
      let pruneFinished = false;
      const prunePromise = emitter.prune().then((s) => {
        pruneFinished = true;
        return s;
      });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(pruneFinished, false);

      // 短超时应返回 timedOut: true 且 pending >= 1
      const timed = await emitter.flush(20);
      assert.equal(timed.timedOut, true);
      assert.ok(timed.pending >= 1);

      // 放行 readdir 后 flush 应等待 prune 完成并归零
      const waitFlush = emitter.flush(2000);
      releaseReaddir();
      const flushed = await waitFlush;
      assert.equal(flushed.timedOut, false);
      assert.equal(flushed.pending, 0);
      await prunePromise;
      assert.equal(pruneFinished, true);
    } finally {
      readdirMock.mock.restore();
    }

    // 7c) 启动补发与 prune 并发竞态：过期损坏 .done 正在被 emitSettled 重写时，prune 绝不删除新重写文件
    const racePath = path.join(signalsDir, 'run-replay-race.done');
    fs.writeFileSync(racePath, '', 'utf8');
    fs.utimesSync(racePath, (now - 300_000) / 1000, (now - 300_000) / 1000);

    const emitTask = emitter.emitSettled({
      runId: 'run-replay-race',
      status: 'awaiting_human',
      endedAt: now,
    });
    const pruneTask = emitter.prune();
    const [emitRes] = await Promise.all([emitTask, pruneTask]);
    assert.equal(emitRes.ok, true);
    assert.equal(fs.existsSync(racePath), true, '并发 prune 不得误删刚补发重写的新信号文件');
    const parsed = JSON.parse(fs.readFileSync(racePath, 'utf8'));
    assert.equal(parsed.status, 'awaiting_human');
    assert.equal(parsed.runId, 'run-replay-race');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
