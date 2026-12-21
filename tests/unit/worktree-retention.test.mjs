// ACP worktree 纯容量窗口、身份校验、精确序号比较、health 白名单解码与 v3.0 轻量观察器单元测试。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ADVISORY_CODES,
  sanitizeAdvisoryItem,
} from '../../src/shared/contract.mjs';
import {
  DEFAULT_WORKTREE_CAPACITY,
  WORKTREE_COVERAGE,
  WORKTREE_OTHER_KINDS,
  WORKTREE_PROTECTION_REASONS,
  WORKTREE_STATES,
  buildHealthWorktreeRetention,
  computeBucketMetrics,
  createEmptyOtherCounts,
  createEmptyProtectedBy,
  parseHealthWorktreeRetention,
  pickPrimaryProtectionReason,
  validateWorktreeLifecycle,
} from '../../src/shared/worktree-retention.mjs';
import { readBoundedTextFileStrict } from '../../src/platform/fs-security.mjs';
import { createWorktreeRetentionObserver } from '../../src/sidecar/worktree-retention.mjs';

test('1. 枚举与 N=8 纯容量窗口边界（0/7/8/9 与全保护 7/8/9）', () => {
  assert.equal(DEFAULT_WORKTREE_CAPACITY, 8);
  assert.deepEqual(WORKTREE_STATES, ['unbound', 'unchecked', 'available', 'missing', 'unverified']);
  assert.equal(WORKTREE_STATES.includes('cleaned'), false);
  assert.equal(WORKTREE_STATES.includes('moving'), false);
  assert.equal(WORKTREE_STATES.includes('removing'), false);
  assert.deepEqual(WORKTREE_PROTECTION_REASONS, [
    'changed',
    'active',
    'investigate',
    'occupied',
    'legacy',
    'uncertain',
  ]);
  assert.deepEqual(WORKTREE_OTHER_KINDS, [
    'metadataOnly',
    'missingOnly',
    'directoryOnly',
    'unbound',
    'unattributed',
  ]);
  assert.deepEqual(WORKTREE_COVERAGE, ['not_scanned', 'complete', 'partial', 'unavailable']);

  // C 窗口边界：0 / 7 / 8 / 9
  const cCases = [
    [0, 0, 0, 0, false, false],
    [7, 7, 0, 0, false, false],
    [8, 8, 0, 0, true, false],
    [9, 8, 1, 1, true, true],
  ];
  for (const [cohort, within, overflow, above, isFull, hasOverflow] of cCases) {
    const m = computeBucketMetrics({ cohort, protectedBy: createEmptyProtectedBy() });
    assert.equal(m.present, cohort);
    assert.equal(m.cohort, cohort);
    assert.equal(m.protected, 0);
    assert.equal(m.within, within);
    assert.equal(m.overflow, overflow);
    assert.equal(m.aboveCapacity, above);
    assert.equal(m.isFull, isFull);
    assert.equal(m.hasOverflow, hasOverflow);
  }

  // 全保护边界：C=0, P=7/8/9
  const pCases = [
    [7, 0, 0, false],
    [8, 0, 0, true],
    [9, 0, 1, true],
  ];
  for (const [pCount, overflow, above, isFull] of pCases) {
    const m = computeBucketMetrics({
      cohort: 0,
      protectedBy: { ...createEmptyProtectedBy(), active: pCount },
    });
    assert.equal(m.present, pCount);
    assert.equal(m.within, 0);
    assert.equal(m.overflow, overflow);
    assert.equal(m.aboveCapacity, above);
    assert.equal(m.isFull, isFull);
    assert.equal(m.hasOverflow, false);
  }
});

test('2. 三仓算例聚合与甲仓 C→P 转换（精确对齐联合评审稿与检查清单 JSON）', () => {
  const bucketA = computeBucketMetrics({
    cohort: 10,
    protectedBy: { ...createEmptyProtectedBy(), changed: 3, occupied: 1, investigate: 1 },
  });
  const bucketB = computeBucketMetrics({
    cohort: 0,
    protectedBy: { ...createEmptyProtectedBy(), changed: 12 },
  });
  const bucketC = computeBucketMetrics({
    cohort: 3,
    protectedBy: createEmptyProtectedBy(),
  });

  const summary = buildHealthWorktreeRetention({
    coverage: 'complete',
    capacity: 8,
    buckets: [bucketA, bucketB, bucketC],
    other: createEmptyOtherCounts(),
  });

  assert.deepEqual(summary, {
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
    protectedBy: {
      changed: 15,
      active: 0,
      investigate: 1,
      occupied: 1,
      legacy: 0,
      uncertain: 0,
    },
    other: {
      metadataOnly: 0,
      missingOnly: 0,
      directoryOnly: 0,
      unbound: 0,
      unattributed: 0,
    },
    reason: null,
  });

  // 甲仓再发现一个 C 项有改动：C=9, P=6, 在盘 15, 溢出 1, 仍满载
  const bucketAAfter = computeBucketMetrics({
    cohort: 9,
    protectedBy: { ...createEmptyProtectedBy(), changed: 4, occupied: 1, investigate: 1 },
  });
  assert.equal(bucketAAfter.present, 15);
  assert.equal(bucketAAfter.within, 8);
  assert.equal(bucketAAfter.overflow, 1);
  assert.equal(bucketAAfter.aboveCapacity, 7);
  assert.equal(bucketAAfter.isFull, true);
  assert.equal(bucketAAfter.hasOverflow, true);
});

test('3. 多重保护主原因优先级', () => {
  assert.equal(pickPrimaryProtectionReason(['uncertain', 'legacy', 'occupied']), 'occupied');
  assert.equal(pickPrimaryProtectionReason(['occupied', 'investigate', 'active', 'changed']), 'changed');
  assert.equal(pickPrimaryProtectionReason(['legacy', 'active']), 'active');
  assert.equal(pickPrimaryProtectionReason(['uncertain']), 'uncertain');
  assert.equal(pickPrimaryProtectionReason([]), null);
});

test('4. worktreeLifecycle v1 校验与 removal 保留键防护', () => {
  const validLc = {
    v: 1,
    gitCommonDir: 'W:\\dev\\repo\\.git',
    commonIdentity: { dev: '2116375842', ino: '8444249303528120' },
    adminName: 'wt-run-1',
    adminIdentity: { dev: '2116375842', ino: '8444249303528121' },
    treeIdentity: { dev: '2116375842', ino: '8444249303528122' },
  };
  assert.equal(validateWorktreeLifecycle(validLc).status, 'valid');
  assert.equal(validateWorktreeLifecycle(undefined).status, 'absent');
  assert.equal(validateWorktreeLifecycle(null).status, 'invalid');
  assert.equal(validateWorktreeLifecycle({ ...validLc, v: 2 }).status, 'invalid');
  assert.equal(validateWorktreeLifecycle({ ...validLc, extra: 1 }).status, 'invalid');
  assert.equal(validateWorktreeLifecycle({ ...validLc, gitCommonDir: '\\\\server\\share\\.git' }).status, 'invalid');
  assert.equal(validateWorktreeLifecycle({ ...validLc, gitCommonDir: '\\\\?\\UNC\\server\\share\\.git' }).status, 'invalid');
  assert.equal(validateWorktreeLifecycle({ ...validLc, gitCommonDir: '\\\\.\\pipe\\test' }).status, 'invalid');
  assert.equal(validateWorktreeLifecycle({ ...validLc, gitCommonDir: '/posix/repo/.git' }).status, 'invalid');
  assert.equal(validateWorktreeLifecycle({ ...validLc, gitCommonDir: 'C:\\repo\\.git:stream' }).status, 'invalid');
  assert.equal(validateWorktreeLifecycle({ ...validLc, gitCommonDir: '\\\\?\\C:\\repo\\.git' }).status, 'valid');
  assert.equal(validateWorktreeLifecycle({ ...validLc, adminName: '../evil' }).status, 'invalid');
  assert.equal(validateWorktreeLifecycle({ ...validLc, adminName: 'CON.txt' }).status, 'invalid');
  assert.equal(validateWorktreeLifecycle({ ...validLc, adminName: 'bad.' }).status, 'invalid');
  assert.equal(validateWorktreeLifecycle({ ...validLc, adminName: 'bad ' }).status, 'invalid');
  assert.equal(validateWorktreeLifecycle({ ...validLc, commonIdentity: { dev: '01', ino: '2' } }).status, 'invalid');
  assert.equal(validateWorktreeLifecycle({ ...validLc, treeIdentity: { dev: 1, ino: '2' } }).status, 'invalid');

  // 即使 removal 为空或版本未知，只要出现即判 unsupported_removal
  assert.equal(validateWorktreeLifecycle({ ...validLc, removal: null }).status, 'unsupported_removal');
  assert.equal(validateWorktreeLifecycle({ v: 99, removal: {} }).status, 'unsupported_removal');
});

test('5. parseHealthWorktreeRetention 严格白名单解码（含部分盘点 null 语义与矛盾计数负例）', () => {
  const fullSample = {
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
    protectedBy: {
      changed: 15, active: 0, investigate: 1,
      occupied: 1, legacy: 0, uncertain: 0,
    },
    other: {
      metadataOnly: 0, missingOnly: 0, directoryOnly: 0,
      unbound: 0, unattributed: 0,
    },
    reason: null,
  };
  assert.equal(parseHealthWorktreeRetention(fullSample).ok, true);

  // 未扫描：全域总量必须为 null
  const notScanned = buildHealthWorktreeRetention({ coverage: 'not_scanned' });
  assert.equal(parseHealthWorktreeRetention(notScanned).ok, true);
  assert.equal(notScanned.present, null);
  assert.equal(notScanned.fullBuckets, null);

  // 检查清单部分盘点验收例：甲仓中断，乙/丙仓完成
  const partialSample = buildHealthWorktreeRetention({
    coverage: 'partial',
    capacity: 8,
    reason: 'budget_exceeded',
    observedBuckets: [
      computeBucketMetrics({ cohort: 0, protectedBy: { ...createEmptyProtectedBy(), changed: 12 } }),
      computeBucketMetrics({ cohort: 3, protectedBy: createEmptyProtectedBy() }),
    ],
    observedOther: createEmptyOtherCounts(),
  });
  const parsedPartial = parseHealthWorktreeRetention(partialSample);
  assert.equal(parsedPartial.ok, true);
  assert.equal(parsedPartial.value.present, null);
  assert.equal(parsedPartial.value.fullBuckets, null);
  assert.deepEqual(
    [
      parsedPartial.value.observed.present,
      parsedPartial.value.observed.cohort,
      parsedPartial.value.observed.protected,
      parsedPartial.value.observed.within,
      parsedPartial.value.observed.overflow,
      parsedPartial.value.observed.aboveCapacity,
      parsedPartial.value.observed.overflowBuckets,
      parsedPartial.value.observed.fullBuckets,
    ],
    [15, 3, 12, 3, 0, 4, 0, 1],
  );

  // 负例矩阵
  const badCases = [
    null,
    { ...fullSample, v: 2 },
    { ...fullSample, mode: 'cleanup' },
    { ...fullSample, runId: 'leak' },
    { ...fullSample, present: -1 },
    { ...fullSample, present: 30.5 },
    { ...fullSample, present: 29 }, // present != cohort + protected
    { ...fullSample, within: 12, overflow: 2 }, // cohort != within + overflow
    { ...fullSample, protectedBy: { ...fullSample.protectedBy, changed: 14 } }, // sum != protected
    { ...fullSample, fullBuckets: 1, overflowBuckets: 2 }, // overflowBuckets > fullBuckets
    { ...fullSample, fullBuckets: 0, aboveCapacity: 1 }, // fullBuckets=0 contradiction
    { ...fullSample, aboveCapacity: 1, overflow: 2 }, // aboveCapacity < overflow
    { ...fullSample, reason: 'budget_exceeded' }, // complete with reason
    { ...fullSample, observed: null }, // complete with observed
    { ...partialSample, present: 0 }, // partial fake zero
    { ...notScanned, buckets: 0 }, // not_scanned fake zero
    { ...partialSample, reason: 'arbitrary_text' }, // non-enum reason
    { ...partialSample, observed: null }, // partial observed null
    { ...notScanned, observed: null }, // not_scanned observed null
    { ...notScanned, observed: partialSample.observed }, // not_scanned with observed object
    { v: 1, mode: 'observe', coverage: 'unavailable', capacity: 8, buckets: null, fullBuckets: null, overflowBuckets: null, present: null, cohort: null, protected: null, within: null, overflow: null, aboveCapacity: null, protectedBy: null, other: null, reason: 'scan_failed', observed: null }, // unavailable observed null
    { v: 1, mode: 'observe', coverage: 'unavailable', capacity: 8, buckets: null, fullBuckets: null, overflowBuckets: null, present: null, cohort: null, protected: null, within: null, overflow: null, aboveCapacity: null, protectedBy: null, other: null, reason: 'scan_failed', observed: partialSample.observed }, // unavailable with observed object
    { ...partialSample, observed: { ...partialSample.observed, present: 999 } }, // bad observed invariant
  ];
  for (const bad of badCases) {
    assert.equal(parseHealthWorktreeRetention(bad).ok, false, JSON.stringify(bad));
  }
});

test('6. readBoundedTextFileStrict 常规有界文本读取（正常、截断、NUL 二进制、非法 UTF-8 与网络路径拦截）', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-fs-ret-'));
  try {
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
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('7. advisories 白名单重建（剥离未知 code 与一切嵌套字段）', () => {
  assert.deepEqual(ADVISORY_CODES, ['active_case_overlap', 'worktree_buffer_full']);

  const rebuilt = sanitizeAdvisoryItem(
    {
      code: 'worktree_buffer_full',
      projectIds: ['proj-b', 'proj-a', 'proj-a', 'proj-secret', ''],
      contacts: [{ runId: 'leak', conversationId: 'conv-leak' }],
      present: 9,
      path: 'C:\\leak',
    },
    ['proj-a', 'proj-b'],
  );
  assert.deepEqual(rebuilt, {
    code: 'worktree_buffer_full',
    projectIds: ['proj-a', 'proj-b'],
  });
  assert.deepEqual(Object.keys(rebuilt), ['code', 'projectIds']);

  assert.equal(sanitizeAdvisoryItem({ code: 'unknown_code', projectIds: ['proj-a'] }, ['proj-a']), null);
  assert.equal(sanitizeAdvisoryItem({ code: 'active_case_overlap', projectIds: ['proj-denied'] }, ['proj-a']), null);
  assert.equal(sanitizeAdvisoryItem({ code: 'active_case_overlap', projectIds: 'proj-a' }, ['proj-a']), null);
  assert.equal(sanitizeAdvisoryItem(null, ['proj-a']), null);
});

test('8. v4 轻量 worktree-retention 观察器：基于 workspaces.owner_case_id/writer_run_id 归组、保护原因与 N=8 容量统计', async () => {
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-wt-ret-v4-')));
  try {
    const wtDirs = [];
    for (let i = 0; i < 8; i += 1) {
      const d = path.join(tmpDir, `wt-${i}`);
      fs.mkdirSync(d);
      wtDirs.push(d);
    }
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
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('9. P1-2 回归：v4 workspaces 未知写占位标 uncertain、repoKey/折叠根合并与对象查询去重', async () => {
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-wt-ret-mix-')));
  try {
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
    observer.dispose();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
