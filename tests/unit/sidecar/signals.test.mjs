// tests/unit/sidecar/signals.test.mjs — src/sidecar/signals.mjs 生产信号写入、原子修复、安全校验、限流清理与并发竞态单测。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createRunSignalEmitter, isValidSignalFile } from '../../../src/sidecar/signals.mjs';
import { withTempDir } from '../../support/env.mjs';

test('1. emitSettled 写入无敏 4 字段 JSON、防路径/参数越界、覆盖损坏 0 字节文件与 flush()', async (t) => {
  const root = withTempDir(t, 'ovsr-sig-emit-');
  const signalsDir = path.join(root, 'signals');
  const errors = [];
  const emitter = createRunSignalEmitter({
    signalsDir,
    clock: () => 1_700_000_000_123,
    onError: (err) => errors.push(err.message),
  });

  // 1) 正常落盘：严格仅含 4 个无敏字段
  const res1 = await emitter.emitSettled({ runId: 'run-alpha_1.0', status: 'completed' });
  assert.deepEqual(res1, { ok: true, existed: false });

  const donePath = path.join(signalsDir, 'run-alpha_1.0.done');
  const parsed = JSON.parse(fs.readFileSync(donePath, 'utf8'));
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
  assert.ok((await Promise.all(writes)).every((r) => r.ok === true));

  // 6) 网络路径与相对路径信号目录必须被安全校验拒绝且永不抛错
  for (const badDir of ['\\\\server\\share\\signals', 'relative\\signals']) {
    const badErrors = [];
    const badEmitter = createRunSignalEmitter({
      signalsDir: badDir,
      onError: (err) => badErrors.push(err.message),
    });
    assert.deepEqual(await badEmitter.emitSettled({ runId: 'run-net', status: 'completed', endedAt: 123 }), { ok: false });
    assert.ok(badErrors.length >= 1);
  }
});

function mockRealpath(t, mapPath) {
  const origRealpath = fs.realpathSync;
  const origRealpathNative = origRealpath.native;
  const fakeRealpath = (p, ...rest) => mapPath(p) ?? origRealpath.call(fs, p, ...rest);
  const fakeRealpathNative = (p, ...rest) => {
    const mapped = mapPath(p);
    if (mapped !== null && mapped !== undefined) return mapped;
    return typeof origRealpathNative === 'function'
      ? origRealpathNative.call(origRealpath, p, ...rest)
      : origRealpath.call(fs, p, ...rest);
  };
  const rpMock = t.mock.method(fs, 'realpathSync', fakeRealpath);
  const rpNativeMock = typeof origRealpathNative === 'function'
    ? t.mock.method(origRealpath, 'native', fakeRealpathNative)
    : null;
  return () => {
    rpNativeMock?.mock.restore();
    rpMock.mock.restore();
  };
}

test('2. 目录占位拒绝、目录外 .done 符号链接拒绝与本地软链/Junction signalsDir 正常发射校验', async (t) => {
  const root = withTempDir(t, 'ovsr-sig-sym-');
  const signalsDir = path.join(root, 'signals');
  fs.mkdirSync(signalsDir, { recursive: true });
  const errors = [];
  const emitter = createRunSignalEmitter({
    signalsDir,
    clock: () => 1_700_000_000_000,
    onError: (err) => errors.push(err.message),
  });

  // 1) 目录占位于 .done：拒绝覆盖与读取
  const dirTarget = path.join(signalsDir, 'run-isdir.done');
  fs.mkdirSync(dirTarget);
  assert.deepEqual(await emitter.emitSettled({ runId: 'run-isdir', status: 'completed' }), { ok: false });
  assert.equal(await isValidSignalFile(dirTarget, 'run-isdir', signalsDir), false);

  // 2) 指向 signalsDir 外的 .done 符号链接须被 realpath 父目录核验拦截（无权限时同步 mock realpathSync 与 .native）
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
  } else {
    fs.writeFileSync(symPath, JSON.stringify({ v: 1, runId: 'run-sym', status: 'completed', endedAt: 123 }), 'utf8');
    const restoreRealpath = mockRealpath(t, (p) => (String(p).toLowerCase().endsWith('run-sym.done') ? realFile : null));
    try {
      assert.equal(await isValidSignalFile(symPath, 'run-sym', signalsDir), false);
    } finally {
      restoreRealpath();
    }
  }

  // 3) 本地软链/Junction signalsDir 正常 emitSettled 与 isValidSignalFile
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
    assert.deepEqual(await linkEmitter.emitSettled({ runId: 'run-link-ok', status: 'completed' }), { ok: true, existed: false });
    assert.equal(await isValidSignalFile(path.join(linkSignalsDir, 'run-link-ok.done'), 'run-link-ok', linkSignalsDir), true);
  } else {
    fs.mkdirSync(linkSignalsDir, { recursive: true });
    const rewriteLinkDir = (p) => {
      const s = String(p);
      if (s.toLowerCase() === linkSignalsDir.toLowerCase()) return realSignalsTarget;
      const prefix = `${linkSignalsDir.toLowerCase()}${path.sep}`;
      if (s.toLowerCase().startsWith(prefix)) {
        return path.join(realSignalsTarget, s.slice(linkSignalsDir.length + 1));
      }
      return null;
    };
    const restoreDirRealpath = mockRealpath(t, rewriteLinkDir);
    try {
      const linkEmitter = createRunSignalEmitter({
        signalsDir: linkSignalsDir,
        clock: () => 1_700_000_000_456,
        onError: (err) => errors.push(err.message),
      });
      assert.deepEqual(await linkEmitter.emitSettled({ runId: 'run-link-ok', status: 'completed' }), { ok: true, existed: false });
      const targetDonePath = path.join(realSignalsTarget, 'run-link-ok.done');
      assert.equal(fs.existsSync(targetDonePath), true);
      assert.equal(await isValidSignalFile(targetDonePath, 'run-link-ok', linkSignalsDir), true);
    } finally {
      restoreDirRealpath();
    }
  }
  assert.ok(errors.length >= 1);
});

test('3. prune() 严防误删非 Overseer 文件，精准清理过期 tmp、过期/损坏 .done 与超限合法 .done', async (t) => {
  const root = withTempDir(t, 'ovsr-sig-prune-');
  const signalsDir = path.join(root, 'signals');
  const now = 1_700_000_000_000;

  // 目录尚未创建时 prune() 静默跳过且不自动创建目录
  const emitterMissing = createRunSignalEmitter({ signalsDir, clock: () => now });
  assert.deepEqual(await emitterMissing.prune(), { prunedTmp: 0, prunedExpired: 0, prunedOverflow: 0 });
  assert.equal(fs.existsSync(signalsDir), false);

  fs.mkdirSync(signalsDir, { recursive: true });
  const emitter = createRunSignalEmitter({ signalsDir, maxAgeMs: 100_000, maxFiles: 2, clock: () => now });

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

  const oldTmp = path.join(signalsDir, 'run-old.1234.abcdef012345.overseer-sig.tmp');
  const freshTmp = path.join(signalsDir, 'run-fresh.1234.abcdef012345.overseer-sig.tmp');
  fs.writeFileSync(oldTmp, '{}', 'utf8');
  fs.writeFileSync(freshTmp, '{}', 'utf8');
  fs.utimesSync(oldTmp, (now - 700_000) / 1000, (now - 700_000) / 1000);
  fs.utimesSync(freshTmp, (now - 60_000) / 1000, (now - 60_000) / 1000);

  const expiredDone = path.join(signalsDir, 'run-expired.done');
  const expiredCorruptDone = path.join(signalsDir, 'run-corrupt-old.done');
  fs.writeFileSync(expiredDone, JSON.stringify({ v: 1, runId: 'run-expired', status: 'completed', endedAt: now - 200_000 }), 'utf8');
  fs.writeFileSync(expiredCorruptDone, '', 'utf8');
  fs.utimesSync(expiredDone, (now - 200_000) / 1000, (now - 200_000) / 1000);
  fs.utimesSync(expiredCorruptDone, (now - 200_000) / 1000, (now - 200_000) / 1000);

  for (const item of [
    { id: 'run-keep-oldest', age: 50_000 },
    { id: 'run-keep-mid', age: 30_000 },
    { id: 'run-keep-newest', age: 10_000 },
  ]) {
    const p = path.join(signalsDir, `${item.id}.done`);
    fs.writeFileSync(p, JSON.stringify({ v: 1, runId: item.id, status: 'completed', endedAt: now - item.age }), 'utf8');
    fs.utimesSync(p, (now - item.age) / 1000, (now - item.age) / 1000);
  }

  assert.deepEqual(await emitter.prune(), { prunedTmp: 1, prunedExpired: 2, prunedOverflow: 1 });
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
});

test('4. awaiting_human 与 v4 waiting 唤醒信号兼容 4 字段白名单，进行态依然被拒绝', async (t) => {
  const root = withTempDir(t, 'ovsr-sig-wake-');
  const signalsDir = path.join(root, 'signals');
  const emitter = createRunSignalEmitter({ signalsDir, clock: () => 1_700_000_555_000 });

  const waitId = 'salon-abc12345.s1';
  assert.deepEqual(await emitter.emitSettled({ runId: waitId, status: 'awaiting_human' }), { ok: true, existed: false });
  const donePath = path.join(signalsDir, `${waitId}.done`);
  assert.equal(await isValidSignalFile(donePath, waitId, signalsDir), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(donePath, 'utf8')), {
    v: 1,
    runId: waitId,
    status: 'awaiting_human',
    endedAt: 1_700_000_555_000,
  });

  assert.deepEqual(await emitter.emitSettled({ runId: 'case-abc12345.s1', status: 'waiting' }), { ok: true, existed: false });
  assert.equal(await isValidSignalFile(path.join(signalsDir, 'case-abc12345.s1.done'), 'case-abc12345.s1', signalsDir), true);
  assert.deepEqual(await emitter.emitSettled({ runId: 'salon-bad.s1', status: 'running' }), { ok: false });
});

test('5. prune 先判过期再解析 JSON、纳入 flush 待决集合不自等，且防并发重写竞态误删', async (t) => {
  const root = withTempDir(t, 'ovsr-sig-race-');
  const signalsDir = path.join(root, 'signals');
  fs.mkdirSync(signalsDir, { recursive: true });
  const now = 1_700_000_000_000;
  const emitter = createRunSignalEmitter({ signalsDir, maxAgeMs: 100_000, maxFiles: 10, clock: () => now });

  // 5a) 过期文件先判 ageMs > maxAgeMs，不调用 readFile 解析 JSON
  const expiredPath = path.join(signalsDir, 'run-exp-noread.done');
  const freshPath = path.join(signalsDir, 'run-fresh-read.done');
  fs.writeFileSync(expiredPath, '{invalid-json', 'utf8');
  fs.writeFileSync(freshPath, JSON.stringify({ v: 1, runId: 'run-fresh-read', status: 'completed', endedAt: now - 10_000 }), 'utf8');
  fs.utimesSync(expiredPath, (now - 200_000) / 1000, (now - 200_000) / 1000);
  fs.utimesSync(freshPath, (now - 10_000) / 1000, (now - 10_000) / 1000);

  const readTargets = [];
  const origReadFile = fs.promises.readFile;
  const readMock = t.mock.method(fs.promises, 'readFile', async (p, ...rest) => {
    readTargets.push(path.basename(String(p)));
    return origReadFile.call(fs.promises, p, ...rest);
  });
  try {
    assert.deepEqual(await emitter.prune(), { prunedTmp: 0, prunedExpired: 1, prunedOverflow: 0 });
    assert.equal(fs.existsSync(expiredPath), false);
    assert.equal(fs.existsSync(freshPath), true);
    assert.equal(readTargets.includes('run-exp-noread.done'), false);
    assert.equal(readTargets.includes('run-fresh-read.done'), true);
  } finally {
    readMock.mock.restore();
  }

  // 5b) prune 纳入 flush 待决集合且 flush 不自等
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

    const timed = await emitter.flush(20);
    assert.equal(timed.timedOut, true);
    assert.ok(timed.pending >= 1);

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

  // 5c) 启动补发与 prune 并发竞态：过期损坏 .done 正在重写时不被误删
  const racePath = path.join(signalsDir, 'run-replay-race.done');
  fs.writeFileSync(racePath, '', 'utf8');
  fs.utimesSync(racePath, (now - 300_000) / 1000, (now - 300_000) / 1000);

  const [emitRes] = await Promise.all([
    emitter.emitSettled({ runId: 'run-replay-race', status: 'awaiting_human', endedAt: now }),
    emitter.prune(),
  ]);
  assert.equal(emitRes.ok, true);
  assert.equal(fs.existsSync(racePath), true);
  const parsed = JSON.parse(fs.readFileSync(racePath, 'utf8'));
  assert.equal(parsed.status, 'awaiting_human');
  assert.equal(parsed.runId, 'run-replay-race');
});
