// tests/unit/store/schema-idempotency.test.mjs — Schema 初始化/版本/外键、跨端幂等重放、REQUEST_CONFLICT 与 stop 预占原子性。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ERROR_CODES } from '../../../src/shared/contract.mjs';
import {
  REQUIRED_TABLES,
  SCHEMA_VERSION,
  openCaseStore,
  openStore,
} from '../../../src/store/index.mjs';
import { throwsContractError } from '../../support/asserts.mjs';
import { createStoreFixture } from './_fixture.mjs';

test('openStore 正式升正为 openCaseStore（SCHEMA_VERSION=5，4 张 STRICT 表与必需索引）', (t) => {
  assert.equal(openStore, openCaseStore);
  assert.equal(SCHEMA_VERSION, 5);
  assert.deepEqual([...REQUIRED_TABLES], ['cases', 'workspaces', 'runs', 'posts']);

  const env = createStoreFixture(t, { clockStepMs: 100, autoRecover: true });
  assert.equal(path.resolve(env.store.getRunsDir()).toLowerCase(), path.resolve(env.runsDir).toLowerCase());
  assert.deepEqual(env.store.getHealthCounts(), { activeRuns: 0, activeCases: 0, waitingCases: 0 });
  assert.equal(env.store.hasActiveRuns(), false);

  env.close();
  const raw = env.openAuxDb();
  try {
    assert.equal(raw.prepare('PRAGMA user_version').get().user_version, 5);
    const tables = raw
      .prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all();
    assert.deepEqual(tables.map((row) => row.name), ['cases', 'posts', 'runs', 'workspaces']);
    for (const row of tables) {
      assert.match(row.sql, /\bSTRICT\b/i, `${row.name} 必须为 STRICT 表`);
    }

    const idxNames = raw
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((row) => row.name);
    for (const expected of [
      'posts_request_uq',
      'posts_run_kind_uq',
      'posts_reply_uq',
      'posts_gather_uq',
      'runs_active_session_uq',
      'runs_active_memory_uq',
      'cases_list_idx',
      'runs_case_idx',
      'runs_list_idx',
      'posts_case_idx',
    ]) {
      assert.ok(idxNames.includes(expected), `缺少索引 ${expected}`);
    }
  } finally {
    raw.close();
  }
});

test('重开数据库保持持久性且 PRAGMA foreign_keys 拒绝孤儿帖', (t) => {
  const env = createStoreFixture(t);
  const { store: reopened } = env.reopen();
  const checkDb = env.openAuxDb();
  try {
    checkDb.exec('PRAGMA foreign_keys = ON;');
    assert.throws(() => {
      checkDb
        .prepare(
          `INSERT INTO posts (case_id, segment, kind, payload_json, created_at)
           VALUES ('missing-case', 1, 'solicit', '{}', 1)`,
        )
        .run();
    }, /FOREIGN KEY/i);
  } finally {
    checkDb.close();
  }
  assert.deepEqual(reopened.listCases().cases, []);
  assert.deepEqual(reopened.listProjects().projects, []);
});

test('单发最小写入物理行数正确，跨 actor/conversationId 幂等重放并与 case.start(single) 等价', (t) => {
  const env = createStoreFixture(t);
  const startRes = env.store.startCase({
    actor: { subject: 'app-a', conversationId: 'conv-1' },
    input: {
      requestId: 'rq-single-1',
      projectPath: env.projRoot,
      purpose: 'implement',
      prompt: '实现功能 X',
      isolation: 'direct',
      waitMs: 5000,
      projection: 'compact',
    },
    project: { projectId: 'proj-repo', root: env.projRoot },
  });
  assert.equal(startRes.replayed, false);
  assert.deepEqual(Object.keys(startRes.receipt).sort(), [
    'accepted',
    'caseId',
    'requestId',
    'revision',
    'runId',
    'segment',
    'waitId',
  ]);
  assert.equal(startRes.receipt.segment, 1);
  assert.equal(startRes.receipt.revision, 1);
  assert.equal(startRes.receipt.waitId, `${startRes.receipt.caseId}.s1`);

  // 1 cases + 1 control posts + 1 runs（+ 1 workspaces 登记写锁）
  const raw = env.openAuxDb();
  try {
    assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM cases').get().n, 1);
    assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM posts').get().n, 1);
    assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM runs').get().n, 1);
    assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM workspaces').get().n, 1);
  } finally {
    raw.close();
  }

  // 跨 actor_subject / conversation_id + 改展示参数 + 等价 case.start(single) -> 幂等重放
  const replayRes = env.store.startCase({
    actor: { subject: 'app-b', conversationId: 'conv-2' },
    input: {
      action: 'start',
      requestId: 'rq-single-1',
      template: 'single',
      projectPath: env.projRoot,
      brief: '实现功能 X',
      members: [{ profile: 'worker' }],
      workspace: { mode: 'direct' },
      title: '不同展示标题',
      waitTimeoutMs: 60000,
    },
    project: { projectId: 'proj-repo', root: env.projRoot },
  });
  assert.equal(replayRes.replayed, true);
  assert.deepEqual(replayRes.receipt, startRes.receipt);

  // 省略目标仍沿用原冻结目录重放成功
  const replayNoTarget = env.store.startCase({
    actor: { subject: 'cli-c', conversationId: null },
    input: {
      requestId: 'rq-single-1',
      purpose: 'implement',
      prompt: '实现功能 X',
      isolation: 'direct',
    },
    hasExplicitTarget: false,
  });
  assert.equal(replayNoTarget.replayed, true);
  assert.deepEqual(replayNoTarget.receipt, startRes.receipt);

  assert.deepEqual(env.store.getRequest('rq-single-1').receipt, startRes.receipt);
  assert.equal(env.store.getRequest('req-missing'), null);
});

test('同 requestId 变更目标目录、同仓子目录或业务意图返回 REQUEST_CONFLICT，并拒绝相对/UNC 路径', (t) => {
  const env = createStoreFixture(t);
  env.store.startCase({
    input: {
      requestId: 'rq-conflict-1',
      projectPath: env.projRoot,
      purpose: 'implement',
      prompt: '实现功能 X',
      isolation: 'direct',
    },
    project: { projectId: 'proj-repo', root: env.projRoot },
  });

  const otherRoot = path.join(env.tmpDir, 'other-repo');
  fs.mkdirSync(otherRoot, { recursive: true });
  throwsContractError(
    () => env.store.startCase({
      input: {
        requestId: 'rq-conflict-1',
        projectPath: otherRoot,
        purpose: 'implement',
        prompt: '实现功能 X',
        isolation: 'direct',
      },
      project: { projectId: 'other', root: otherRoot },
    }),
    ERROR_CODES.REQUEST_CONFLICT,
  );
  throwsContractError(
    () => env.store.startCase({
      input: {
        requestId: 'rq-conflict-1',
        projectPath: env.projRoot,
        purpose: 'implement',
        prompt: '换了不同任务',
        isolation: 'direct',
      },
      project: { projectId: 'proj-repo', root: env.projRoot },
    }),
    ERROR_CODES.REQUEST_CONFLICT,
  );

  // 拒绝相对路径与 UNC 路径
  for (const badPath of ['./rel-dir', '\\\\host\\share\\dir']) {
    throwsContractError(
      () => env.store.startCase({
        input: { requestId: `rq-bad-${badPath.length}`, projectPath: badPath, purpose: 'research', prompt: 'x' },
      }),
      ERROR_CODES.INVALID_INPUT,
    );
  }

  // 同仓不同子目录冻结独立 frozenCwd，重放同 requestId 必返 REQUEST_CONFLICT
  const subA = path.join(env.projRoot, 'subA');
  const subB = path.join(env.projRoot, 'subB');
  fs.mkdirSync(subA, { recursive: true });
  fs.mkdirSync(subB, { recursive: true });
  const sA = env.store.startCase({
    input: { requestId: 'rq-subdir-idemp', projectPath: subA, purpose: 'research', prompt: '子目录任务', isolation: 'direct' },
    project: { projectId: 'repo', root: env.projRoot, workspace: { cwd: subA, checkoutRoot: env.projRoot } },
  });
  assert.equal(sA.case.projectRoot, subA);
  throwsContractError(
    () => env.store.startCase({
      input: { requestId: 'rq-subdir-idemp', projectPath: subB, purpose: 'research', prompt: '子目录任务', isolation: 'direct' },
      project: { projectId: 'repo', root: env.projRoot, workspace: { cwd: subB, checkoutRoot: env.projRoot } },
    }),
    ERROR_CODES.REQUEST_CONFLICT,
  );
});

test('原子预占 stop requestId：校验失败不留脏记录，并发复用报 REQUEST_CONFLICT，定稿后幂等重放', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-stop' });
  throwsContractError(
    () => env.store.reserveStopControl({ input: { requestId: 'rq-stop-bad', caseId: 'case-missing' } }),
    ERROR_CODES.NOT_FOUND,
  );
  assert.equal(env.store.getRequest('rq-stop-bad'), null);

  const c = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-stop-target',
      template: 'single',
      projectPath: env.projRoot,
      brief: '待停止委托',
      members: [{ id: 'g1', profile: 'gpt-expert' }],
    },
    project: { projectId: 'p1', root: env.projRoot },
  });

  const rsvStop = env.store.reserveStopControl({
    actor: { subject: 'board' },
    input: { requestId: 'rq-stop-ok', caseId: c.receipt.caseId, expectedRevision: 1 },
  });
  assert.equal(rsvStop.replayed, false);
  assert.equal(rsvStop.pending, true);
  assert.equal(env.store.getRequest('rq-stop-ok').receipt.pending, true);

  throwsContractError(
    () => env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-stop-ok',
        template: 'single',
        projectPath: env.projRoot,
        brief: '抢占 stop requestId',
        members: [{ id: 'x', profile: 'worker' }],
      },
      project: { projectId: 'p1', root: env.projRoot },
    }),
    ERROR_CODES.REQUEST_CONFLICT,
  );

  const fin = env.store.finalizeStopControl({
    requestId: 'rq-stop-ok',
    receipt: {
      requestId: 'rq-stop-ok',
      caseId: c.receipt.caseId,
      state: 'waiting',
      revision: 2,
      segment: 1,
      stoppedRunIds: [],
      unresolvedRunIds: [],
    },
  });
  assert.equal(fin.alreadyFinalized, false);
  assert.equal(fin.receipt.pending, undefined);
  assert.equal(fin.receipt.state, 'waiting');

  const replayStop = env.store.reserveStopControl({
    input: { requestId: 'rq-stop-ok', caseId: c.receipt.caseId, expectedRevision: 1 },
  });
  assert.equal(replayStop.replayed, true);
  assert.equal(replayStop.pending, false);
  assert.equal(replayStop.receipt.state, 'waiting');
});
