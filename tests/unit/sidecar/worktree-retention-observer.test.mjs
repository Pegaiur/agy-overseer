// tests/unit/sidecar/worktree-retention-observer.test.mjs — readBoundedTextFileStrict 与轻量观察器单测（mock store，零 Git）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { DEFAULT_WORKTREE_CAPACITY } from '../../../src/shared/worktree-retention.mjs';
import { readBoundedTextFileStrict } from '../../../src/platform/fs-security.mjs';
import { createWorktreeRetentionObserver } from '../../../src/sidecar/worktree-retention.mjs';
import { withTempDir } from '../../support/env.mjs';

test('readBoundedTextFileStrict 常规有界文本读取（正常、截断、二进制、非法 UTF-8、网络与缺失路径）', (t) => {
  const tmpDir = withTempDir(t, 'ovsr-fs-ret-');
  const childDir = path.join(tmpDir, 'wt-run-1');
  fs.mkdirSync(childDir);

  const okFile = path.join(childDir, 'meta.txt');
  fs.writeFileSync(okFile, 'gitdir: C:/x\n', 'utf8');
  const rOk = readBoundedTextFileStrict({ targetPath: okFile, maxBytes: 64 });
  assert.equal(rOk.ok, true);
  assert.equal(rOk.text, 'gitdir: C:/x\n');

  const rTrunc = readBoundedTextFileStrict({ targetPath: okFile, maxBytes: 4 });
  assert.equal(rTrunc.ok, false);
  assert.equal(rTrunc.reason, 'truncated');

  const binFile = path.join(childDir, 'bin.txt');
  fs.writeFileSync(binFile, Buffer.from([0x61, 0x00, 0x62]));
  assert.equal(readBoundedTextFileStrict({ targetPath: binFile, maxBytes: 64 }).reason, 'binary');

  const badUtf8 = path.join(childDir, 'bad.txt');
  fs.writeFileSync(badUtf8, Buffer.from([0x80, 0xff]));
  assert.equal(readBoundedTextFileStrict({ targetPath: badUtf8, maxBytes: 64 }).reason, 'invalid_utf8');

  assert.equal(readBoundedTextFileStrict({ targetPath: '\\\\server\\share\\x.txt', maxBytes: 64 }).reason, 'network');
  assert.equal(readBoundedTextFileStrict({ targetPath: path.join(childDir, 'missing.txt'), maxBytes: 64 }).reason, 'missing');
});

test('v4 轻量观察器：归组、保护原因、N=8 容量统计与 revalidateRun 即时更新', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-wt-ret-obs-');
  const wtDirs = Array.from({ length: 8 }, (_, i) => {
    const d = path.join(tmpDir, `wt-${i}`);
    fs.mkdirSync(d);
    return d;
  });
  const otherWt = path.join(tmpDir, 'wt-other');
  fs.mkdirSync(otherWt);
  const missingWt = path.join(tmpDir, 'wt-missing');
  const fileAsWt = path.join(tmpDir, 'wt-file');
  fs.writeFileSync(fileAsWt, 'not-a-dir', 'utf8');

  const repoA = 'git-common:w:\\dev\\repo-a\\.git';
  const items = [
    ...wtDirs.slice(0, 7).map((dir, idx) => ({
      workspaceId: `ws-a-${idx}`,
      kind: 'worktree',
      checkoutRoot: dir,
      repoKey: repoA,
      ownerCaseId: null,
      ownerCaseState: null,
      ownerProjectId: 'repo-a',
      ownerProjectRoot: 'W:\\dev\\repo-a',
      writerRunId: null,
      writerRunStatus: null,
      writerRunReleasedAt: null,
    })),
    {
      workspaceId: 'ws-a-active',
      kind: 'worktree',
      checkoutRoot: wtDirs[7],
      repoKey: repoA.toUpperCase(),
      ownerCaseId: 'case-active',
      ownerCaseState: 'running',
      ownerProjectId: 'repo-a-sub',
      ownerProjectRoot: 'W:\\dev\\repo-a\\sub',
      writerRunId: 'r-a-active',
      writerRunStatus: 'running',
      writerRunReleasedAt: null,
    },
    {
      workspaceId: 'ws-a-missing',
      kind: 'worktree',
      checkoutRoot: missingWt,
      repoKey: repoA,
      ownerCaseId: null,
      ownerCaseState: null,
      ownerProjectId: 'repo-a',
      ownerProjectRoot: 'W:\\dev\\repo-a',
      writerRunId: null,
      writerRunStatus: null,
      writerRunReleasedAt: null,
    },
    {
      workspaceId: 'ws-a-file-as-dir',
      kind: 'worktree',
      checkoutRoot: fileAsWt,
      repoKey: repoA,
      ownerCaseId: null,
      ownerCaseState: null,
      ownerProjectId: 'repo-a',
      ownerProjectRoot: 'W:\\dev\\repo-a',
      writerRunId: null,
      writerRunStatus: null,
      writerRunReleasedAt: null,
    },
    {
      workspaceId: 'ws-a-unbound',
      kind: 'worktree',
      checkoutRoot: '',
      repoKey: repoA,
      ownerCaseId: null,
      ownerCaseState: null,
      ownerProjectId: 'repo-a',
      ownerProjectRoot: 'W:\\dev\\repo-a',
      writerRunId: null,
      writerRunStatus: null,
      writerRunReleasedAt: null,
    },
    {
      workspaceId: 'ws-b-waiting',
      kind: 'worktree',
      checkoutRoot: otherWt,
      repoKey: null,
      ownerCaseId: 'case-b-wait',
      ownerCaseState: 'waiting',
      ownerProjectId: 'repo-b',
      ownerProjectRoot: 'W:\\dev\\Repo-B',
      writerRunId: null,
      writerRunStatus: null,
      writerRunReleasedAt: null,
    },
    {
      workspaceId: 'ws-direct-skip',
      kind: 'direct',
      checkoutRoot: otherWt,
      repoKey: null,
      ownerCaseId: null,
      ownerCaseState: null,
      ownerProjectId: 'repo-b',
      ownerProjectRoot: 'W:\\dev\\Repo-B',
      writerRunId: null,
      writerRunStatus: null,
      writerRunReleasedAt: null,
    },
  ];

  const observer = createWorktreeRetentionObserver({
    store: {
      listWorkspacesForRetention: ({ cursor }) => (cursor ? { items: [], nextCursor: null } : { items, nextCursor: null }),
      getRun: (runId) => (runId === 'r-a-0' ? { id: 'r-a-0', caseId: 'c-0', workspaceId: 'ws-a-0' } : null),
      getCase: (caseId) => (caseId === 'c-0' ? { id: 'c-0', workspaces: [{ id: 'ws-a-0', kind: 'worktree', checkoutRoot: wtDirs[0] }] } : null),
    },
    capacity: DEFAULT_WORKTREE_CAPACITY,
    platform: 'win32',
  });
  t.after(() => observer.dispose());

  assert.equal(observer.getHealthSummary().coverage, 'not_scanned');
  assert.deepEqual(observer.getProjectWorktreeBuffer('repo-a'), { state: 'unknown', capacity: 8, present: null });

  const health = await observer.runScan();
  assert.equal(health.coverage, 'complete');
  assert.equal(health.buckets, 2);
  assert.equal(health.fullBuckets, 1);
  assert.equal(health.present, 9);
  assert.equal(health.cohort, 7);
  assert.equal(health.protected, 2);
  assert.equal(health.protectedBy.active, 1);
  assert.equal(health.protectedBy.occupied, 1);
  assert.equal(health.other.missingOnly, 2);
  assert.equal(health.other.unbound, 1);

  assert.deepEqual(observer.getProjectWorktreeBuffer(repoA), { state: 'full', capacity: 8, present: 8 });
  assert.deepEqual(observer.getProjectWorktreeBuffer('repo-a-sub'), { state: 'full', capacity: 8, present: 8 });
  assert.deepEqual(observer.getProjectWorktreeBuffer('w:\\dev\\repo-b'), { state: 'room', capacity: 8, present: 1 });
  assert.deepEqual(observer.getProjectWorktreeBuffer('unseen-project'), { state: 'room', capacity: 8, present: 0 });

  assert.equal(observer.observeWorktree({ workspaceId: 'ws-a-0' }).worktreeState, 'available');
  assert.equal(observer.observeWorktree({ runId: 'r-a-active' }).worktreeRetentionItem.primaryProtection, 'active');
  assert.equal(observer.observeWorktree({ workspaceId: 'ws-b-waiting' }).worktreeRetentionItem.primaryProtection, 'occupied');
  assert.equal(observer.observeWorktree({ workspaceId: 'ws-a-missing' }).worktreeState, 'missing');
  assert.equal(observer.observeWorktree({ workspaceId: 'ws-a-unbound' }).worktreeState, 'unbound');

  fs.rmSync(wtDirs[0], { recursive: true, force: true });
  const reval = await observer.revalidateRun('r-a-0');
  assert.equal(reval.applies, true);
  assert.equal(reval.worktreeState, 'missing');
  assert.equal(observer.observeWorktree({ runId: 'r-a-0' }).worktreeState, 'missing');

  const inspected = await observer.inspectTargetWorktree({ projectId: 'repo-a', repoKey: repoA });
  assert.deepEqual(inspected.worktreeBuffer, { state: 'full', capacity: 8, present: 8 });
  observer.dispose();
  assert.equal(observer.getHealthSummary().coverage, 'not_scanned');
});

test('观察器回归：未知写占位标 uncertain、repoKey/折叠根合并与对象查询去重', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-wt-ret-mix-');
  const mkWt = (name) => {
    const d = path.join(tmpDir, name);
    fs.mkdirSync(d);
    return d;
  };
  const wt1 = mkWt('wt-1');
  const wt2 = mkWt('wt-2');
  const wt3 = mkWt('wt-3');
  const wtOnlyRoot = mkWt('wt-only-root');
  const mixRepoKey = 'git-common:w:\\dev\\mix-repo\\.git';

  const items = [
    {
      workspaceId: 'ws-mix-1',
      kind: 'worktree',
      checkoutRoot: wt1,
      repoKey: null,
      ownerCaseId: null,
      ownerCaseState: null,
      ownerProjectId: 'mix-old',
      ownerProjectRoot: 'W:/Dev/Mix-Repo/',
      writerRunId: null,
      writerRunStatus: null,
      writerRunReleasedAt: null,
    },
    {
      workspaceId: 'ws-mix-2',
      kind: 'worktree',
      checkoutRoot: wt2,
      repoKey: null,
      ownerCaseId: 'case-unk',
      ownerCaseState: 'closed',
      ownerProjectId: 'mix-old',
      ownerProjectRoot: 'w:\\dev\\mix-repo',
      writerRunId: 'r-unk',
      writerRunStatus: 'unknown',
      writerRunReleasedAt: null,
    },
    {
      workspaceId: 'ws-mix-3',
      kind: 'worktree',
      checkoutRoot: wt3,
      repoKey: 'GIT-COMMON:W:/DEV/MIX-REPO/.GIT',
      ownerCaseId: null,
      ownerCaseState: null,
      ownerProjectId: 'mix-new',
      ownerProjectRoot: 'W:\\dev\\mix-repo',
      writerRunId: null,
      writerRunStatus: null,
      writerRunReleasedAt: null,
    },
    {
      workspaceId: 'ws-only-root',
      kind: 'worktree',
      checkoutRoot: wtOnlyRoot,
      repoKey: null,
      ownerCaseId: null,
      ownerCaseState: null,
      ownerProjectId: 'only-root',
      ownerProjectRoot: 'W:/Dev/Only-Root/',
      writerRunId: null,
      writerRunStatus: null,
      writerRunReleasedAt: null,
    },
  ];

  const observer = createWorktreeRetentionObserver({
    store: {
      listWorkspacesForRetention: ({ cursor }) => (cursor ? { items: [], nextCursor: null } : { items, nextCursor: null }),
    },
    capacity: DEFAULT_WORKTREE_CAPACITY,
    platform: 'win32',
  });
  t.after(() => observer.dispose());

  const health = await observer.runScan();
  assert.equal(health.coverage, 'complete');
  assert.equal(health.buckets, 2);
  assert.equal(health.present, 4);
  assert.equal(health.protectedBy.uncertain, 1);
  assert.equal(observer.observeWorktree({ runId: 'r-unk' }).worktreeRetentionItem.primaryProtection, 'uncertain');

  assert.deepEqual(
    observer.getProjectWorktreeBuffer({
      repoKey: mixRepoKey,
      checkoutRoot: 'W:/dev/Mix-Repo/',
      projectId: 'mix-new',
    }),
    { state: 'room', capacity: 8, present: 3 },
  );
  assert.deepEqual(
    observer.getProjectWorktreeBuffer({
      repoKey: 'git-common:w:\\dev\\unseen\\.git',
      checkoutRoot: 'W:\\dev\\unseen',
      projectId: 'only-root',
    }),
    { state: 'room', capacity: 8, present: 0 },
  );
});

test('TD-P1-9：inspectTargetWorktree 在后台扫描在途时复用单飞合并等待，不跳过等待误返 unknown', async (t) => {
  const tmpDir = withTempDir(t, 'wt-ret-singleflight-');
  const wt1 = path.join(tmpDir, 'wt-sf-1');
  fs.mkdirSync(wt1, { recursive: true });
  const repoKey = 'git-common:w:\\dev\\sf-repo\\.git';

  let listCalls = 0;
  let releasePage = null;
  const pageHold = new Promise((resolve) => {
    releasePage = resolve;
  });

  const store = {
    async listWorkspacesForRetention({ cursor }) {
      listCalls += 1;
      await pageHold;
      if (cursor) return { items: [], nextCursor: null };
      return {
        items: [
          {
            workspaceId: 'ws-sf-1',
            kind: 'worktree',
            checkoutRoot: wt1,
            repoKey,
            ownerCaseId: null,
            ownerCaseState: null,
            ownerProjectId: 'sf-proj',
            ownerProjectRoot: 'W:\\dev\\sf-repo',
            writerRunId: null,
            writerRunStatus: null,
            writerRunReleasedAt: null,
          },
        ],
        nextCursor: null,
      };
    },
  };

  let statCalls = 0;
  const fsImpl = {
    statSync(p) {
      statCalls += 1;
      return fs.statSync(p);
    },
  };

  const observer = createWorktreeRetentionObserver({
    store,
    capacity: 2,
    fsImpl,
    platform: 'win32',
  });
  t.after(() => {
    releasePage?.();
    observer.dispose();
  });

  // 启动后台扫描并确认 activeScanPromise 真实在途、快照仍 stale
  const bgScan = observer.triggerScan({ reason: 'startup' });
  assert.ok(bgScan, 'triggerScan 应返回在途扫描 Promise');
  assert.ok(observer.getActiveScanPromise(), '后台扫描挂起期间 activeScanPromise 必须非空');
  assert.equal(observer.getHealthSummary().coverage, 'not_scanned');

  // 扫描在途期间并发调用 inspectTargetWorktree：必须复用单飞等待而非跳过返回 unknown
  let inspectSettledEarly = false;
  const inspectPromise = observer
    .inspectTargetWorktree({
      projectId: 'sf-proj',
      repoKey,
      projectRoot: 'W:\\dev\\sf-repo',
    })
    .then((res) => {
      inspectSettledEarly = true;
      return res;
    });
  await Promise.resolve();
  assert.equal(inspectSettledEarly, false, '后台扫描未完成前 inspectTargetWorktree 必须等待单飞扫描');

  releasePage();
  const [inspectRes] = await Promise.all([inspectPromise, bgScan]);
  assert.equal(listCalls, 1, '单飞合并不得触发二次全表扫描');
  assert.equal(statCalls, 1);
  assert.deepEqual(inspectRes.worktreeBuffer, { state: 'room', capacity: 2, present: 1 });
});

test('TD-P2-7：revalidateRun 闭案后优先调用 store.getWorkspaceById O(1) 主键查询而非全表扫描', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-ret-pk-');
  const wtDir = path.join(tmpDir, 'wt-closed');
  fs.mkdirSync(wtDir, { recursive: true });

  let pkCalls = 0;
  let scanCalls = 0;
  const store = {
    getRun: () => ({ id: 'run-closed-1', caseId: 'case-closed-1', workspaceId: 'ws-pk-1', binding: {} }),
    getCase: () => ({ id: 'case-closed-1', state: 'closed', workspaces: [] }),
    getWorkspaceById: (id) => {
      pkCalls += 1;
      return id === 'ws-pk-1' ? { id: 'ws-pk-1', kind: 'worktree', checkoutRoot: wtDir } : null;
    },
    listWorkspacesForRetention: () => {
      scanCalls += 1;
      throw new Error('不应触发 O(N) listWorkspacesForRetention 扫描');
    },
  };

  const observer = createWorktreeRetentionObserver({ store });
  const res = await observer.revalidateRun('run-closed-1');
  assert.equal(pkCalls, 1);
  assert.equal(scanCalls, 0);
  assert.equal(res.applies, true);
  assert.equal(res.worktreeState, 'available');
  assert.equal(res.verifiedWorktreePath, wtDir);
  observer.dispose();
});
