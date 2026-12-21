// tests/unit/shared/worktree-retention.test.mjs — 纯容量窗口、身份校验、health 白名单解码与 advisories 脱敏单测（跨平台纯共享层）。
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ADVISORY_CODES,
  sanitizeAdvisoryItem,
} from '../../../src/shared/contract.mjs';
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
} from '../../../src/shared/worktree-retention.mjs';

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

  for (const [cohort, within, overflow, above, isFull, hasOverflow] of [
    [0, 0, 0, 0, false, false],
    [7, 7, 0, 0, false, false],
    [8, 8, 0, 0, true, false],
    [9, 8, 1, 1, true, true],
  ]) {
    const m = computeBucketMetrics({ cohort, protectedBy: createEmptyProtectedBy() });
    assert.deepEqual(
      [m.present, m.cohort, m.protected, m.within, m.overflow, m.aboveCapacity, m.isFull, m.hasOverflow],
      [cohort, cohort, 0, within, overflow, above, isFull, hasOverflow],
    );
  }

  for (const [pCount, overflow, above, isFull] of [
    [7, 0, 0, false],
    [8, 0, 0, true],
    [9, 0, 1, true],
  ]) {
    const m = computeBucketMetrics({
      cohort: 0,
      protectedBy: { ...createEmptyProtectedBy(), active: pCount },
    });
    assert.deepEqual(
      [m.present, m.within, m.overflow, m.aboveCapacity, m.isFull, m.hasOverflow],
      [pCount, 0, overflow, above, isFull, false],
    );
  }
});

test('2. 三仓算例聚合与甲仓 C→P 转换', () => {
  const summary = buildHealthWorktreeRetention({
    coverage: 'complete',
    capacity: 8,
    buckets: [
      computeBucketMetrics({
        cohort: 10,
        protectedBy: { ...createEmptyProtectedBy(), changed: 3, occupied: 1, investigate: 1 },
      }),
      computeBucketMetrics({
        cohort: 0,
        protectedBy: { ...createEmptyProtectedBy(), changed: 12 },
      }),
      computeBucketMetrics({
        cohort: 3,
        protectedBy: createEmptyProtectedBy(),
      }),
    ],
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

  const bucketAAfter = computeBucketMetrics({
    cohort: 9,
    protectedBy: { ...createEmptyProtectedBy(), changed: 4, occupied: 1, investigate: 1 },
  });
  assert.deepEqual(
    [bucketAAfter.present, bucketAAfter.within, bucketAAfter.overflow, bucketAAfter.aboveCapacity, bucketAAfter.isFull, bucketAAfter.hasOverflow],
    [15, 8, 1, 7, true, true],
  );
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
  assert.equal(validateWorktreeLifecycle({ ...validLc, removal: null }).status, 'unsupported_removal');
  assert.equal(validateWorktreeLifecycle({ v: 99, removal: {} }).status, 'unsupported_removal');
});

test('5. parseHealthWorktreeRetention 严格白名单解码与矛盾计数负例矩阵', () => {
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

  const notScanned = buildHealthWorktreeRetention({ coverage: 'not_scanned' });
  assert.equal(parseHealthWorktreeRetention(notScanned).ok, true);
  assert.equal(notScanned.present, null);
  assert.equal(notScanned.fullBuckets, null);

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

  const badCases = [
    null,
    { ...fullSample, v: 2 },
    { ...fullSample, mode: 'cleanup' },
    { ...fullSample, runId: 'leak' },
    { ...fullSample, present: -1 },
    { ...fullSample, present: 30.5 },
    { ...fullSample, present: 29 },
    { ...fullSample, within: 12, overflow: 2 },
    { ...fullSample, protectedBy: { ...fullSample.protectedBy, changed: 14 } },
    { ...fullSample, fullBuckets: 1, overflowBuckets: 2 },
    { ...fullSample, fullBuckets: 0, aboveCapacity: 1 },
    { ...fullSample, aboveCapacity: 1, overflow: 2 },
    { ...fullSample, reason: 'budget_exceeded' },
    { ...fullSample, observed: null },
    { ...partialSample, present: 0 },
    { ...notScanned, buckets: 0 },
    { ...partialSample, reason: 'arbitrary_text' },
    { ...partialSample, observed: null },
    { ...notScanned, observed: null },
    { ...notScanned, observed: partialSample.observed },
    { v: 1, mode: 'observe', coverage: 'unavailable', capacity: 8, buckets: null, fullBuckets: null, overflowBuckets: null, present: null, cohort: null, protected: null, within: null, overflow: null, aboveCapacity: null, protectedBy: null, other: null, reason: 'scan_failed', observed: null },
    { v: 1, mode: 'observe', coverage: 'unavailable', capacity: 8, buckets: null, fullBuckets: null, overflowBuckets: null, present: null, cohort: null, protected: null, within: null, overflow: null, aboveCapacity: null, protectedBy: null, other: null, reason: 'scan_failed', observed: partialSample.observed },
    { ...partialSample, observed: { ...partialSample.observed, present: 999 } },
  ];
  for (const bad of badCases) {
    assert.equal(parseHealthWorktreeRetention(bad).ok, false, JSON.stringify(bad));
  }
});

test('6. advisories 白名单重建（剥离未知 code 与一切嵌套字段）', () => {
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
