// tests/unit/drivers/agy-acp-v6-worker.test.ts — V6 AGY Worker 持久目录、m9+ 槽位解限与防符号链接/Junction 校验单测

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  computePersistentGeminiDir,
  computePersistentSessionKey,
  computeWorkerGeminiDir,
  computeWorkerSessionKey,
  verifyPersistentDirOwnership,
} from '@ovsr/drivers';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('computeWorkerGeminiDir / computeWorkerSessionKey 与 m9+ 槽位解除 1..8 硬截断', () => {
  const baseDir = makeTempDir('ovsr-agy-v6-');
  try {
    const workerId = 'wrk-12345678-aaaa-bbbb-cccc-1234567890ab';
    const workerDir = computeWorkerGeminiDir(baseDir, workerId);
    assert.equal(path.basename(workerDir), `gemini-worker-${workerId}`);
    assert.equal(computeWorkerSessionKey(workerId), `agy-dir:worker:${workerId}`);

    // 8 席删 1 补第 9 槽及更高正整数槽位不再被截断回 m8
    const slot9Dir = computePersistentGeminiDir(baseDir, 'case-room-1', 9);
    const slot15Dir = computePersistentGeminiDir(baseDir, 'case-room-1', 15);
    assert.equal(path.basename(slot9Dir), 'gemini-case-case-room-1-m9');
    assert.equal(path.basename(slot15Dir), 'gemini-case-case-room-1-m15');
    assert.equal(computePersistentSessionKey('case-room-1', 9), 'agy-dir:case-room-1:m9');
    assert.equal(computePersistentSessionKey('case-room-1', 15), 'agy-dir:case-room-1:m15');
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('verifyPersistentDirOwnership：兼容借入房内 Worker 锚点、m9+ 内联槽位与跨归属拦截', () => {
  const baseDir = makeTempDir('ovsr-agy-own-');
  try {
    const workerId = 'wrk-abcd1234';
    const roomId = 'case-room-99';

    // 1. 借入持久 Worker 在房间内（caseId=roomId, workerInstanceId=workerId）通过 agy-dir:worker:<workerId> 归属核验
    const okWorker = verifyPersistentDirOwnership({
      baseTempDir: baseDir,
      caseId: roomId,
      workerInstanceId: workerId,
      sessionKey: computeWorkerSessionKey(workerId),
      platform: process.platform,
    });
    assert.equal(okWorker.ok, true);
    if (okWorker.ok) {
      assert.equal(path.basename(okWorker.geminiDir), `gemini-worker-${workerId}`);
      assert.equal(okWorker.sessionKey, `agy-dir:worker:${workerId}`);
    }

    // 2. 异 Worker 冒用锁键被拦截
    const badWorker = verifyPersistentDirOwnership({
      baseTempDir: baseDir,
      caseId: roomId,
      workerInstanceId: 'wrk-other',
      sessionKey: computeWorkerSessionKey(workerId),
      platform: process.platform,
    });
    assert.equal(badWorker.ok, false);

    // 3. m9 内联槽位（超出旧 1..8 上限）通过核验，且槽位不匹配被拦截
    const okSlot9 = verifyPersistentDirOwnership({
      baseTempDir: baseDir,
      caseId: roomId,
      memberSlot: 9,
      sessionKey: computePersistentSessionKey(roomId, 9),
      platform: process.platform,
    });
    assert.equal(okSlot9.ok, true);
    if (okSlot9.ok) {
      assert.equal(path.basename(okSlot9.geminiDir), `gemini-case-${roomId}-m9`);
    }

    const mismatchSlot = verifyPersistentDirOwnership({
      baseTempDir: baseDir,
      caseId: roomId,
      memberSlot: 9,
      sessionKey: computePersistentSessionKey(roomId, 10),
      platform: process.platform,
    });
    assert.equal(mismatchSlot.ok, false);

    // 4. 显式 sessionDir 跨 Case（含 m9）或跨 Worker 被拦截
    const otherCaseDir = path.join(baseDir, 'gemini-case-case-other-m9');
    const otherWorkerDir = path.join(baseDir, 'gemini-worker-wrk-stolen');
    fs.mkdirSync(otherCaseDir, { recursive: true });
    fs.mkdirSync(otherWorkerDir, { recursive: true });

    const crossCase = verifyPersistentDirOwnership({
      baseTempDir: baseDir,
      caseId: roomId,
      explicitSessionDir: otherCaseDir,
      platform: process.platform,
    });
    assert.equal(crossCase.ok, false);

    const crossWorker = verifyPersistentDirOwnership({
      baseTempDir: baseDir,
      caseId: roomId,
      workerInstanceId: workerId,
      explicitSessionDir: otherWorkerDir,
      platform: process.platform,
    });
    assert.equal(crossWorker.ok, false);
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('verifyPersistentDirOwnership：拦截 Worker 持久目录与 m9 目录的符号链接/Junction 逃逸', () => {
  const baseDir = makeTempDir('ovsr-agy-link-');
  const outsideDir = makeTempDir('ovsr-agy-outside-');
  const fsMutable = fs as unknown as { lstatSync: typeof fs.lstatSync };
  const origLstatSync = fsMutable.lstatSync;
  try {
    const workerId = 'wrk-link-target';
    const workerLinkPath = computeWorkerGeminiDir(baseDir, workerId);
    const slot9LinkPath = computePersistentGeminiDir(baseDir, 'case-link-room', 9);
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    let createdRealLink = false;
    try {
      fs.symlinkSync(outsideDir, workerLinkPath, linkType);
      fs.symlinkSync(outsideDir, slot9LinkPath, linkType);
      createdRealLink = true;
    } catch {
      // 受限沙盒不允许创建 Junction 时，创建实体目录并用 lstatSync 精确模拟符号链接判定
      fs.mkdirSync(workerLinkPath, { recursive: true });
      fs.mkdirSync(slot9LinkPath, { recursive: true });
      const simulatedLinks = new Set([
        path.resolve(workerLinkPath).toLowerCase(),
        path.resolve(slot9LinkPath).toLowerCase(),
      ]);
      fsMutable.lstatSync = ((target: fs.PathLike, opts?: fs.StatSyncOptions) => {
        const stat = origLstatSync(target, opts as never);
        if (typeof target === 'string' && simulatedLinks.has(path.resolve(target).toLowerCase())) {
          return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
            isSymbolicLink: () => true,
          });
        }
        return stat;
      }) as typeof fs.lstatSync;
    }

    const resWorker = verifyPersistentDirOwnership({
      baseTempDir: baseDir,
      caseId: workerId,
      workerInstanceId: workerId,
      sessionKey: computeWorkerSessionKey(workerId),
      platform: process.platform,
    });
    assert.equal(resWorker.ok, false, `Worker 持久目录为符号链接/Junction 时必须被拦截（real=${createdRealLink}）`);

    const resSlot9 = verifyPersistentDirOwnership({
      baseTempDir: baseDir,
      caseId: 'case-link-room',
      memberSlot: 9,
      sessionKey: computePersistentSessionKey('case-link-room', 9),
      platform: process.platform,
    });
    assert.equal(resSlot9.ok, false, `m9 内联持久目录为符号链接/Junction 时必须被拦截（real=${createdRealLink}）`);
  } finally {
    fsMutable.lstatSync = origLstatSync;
    fs.rmSync(baseDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});
