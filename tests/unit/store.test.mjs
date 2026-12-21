// v4 4 表统一 Store 入口（src/store/index.mjs）单元测试：
// 覆盖 openStore/openCaseStore 升正、SCHEMA_VERSION=5、listBoard/getBoardDetail 盲审遮蔽、
// listProjects 计数与工作树统计、listWorkspacesForRetention、pendingWakes、recover()、readArtifact UTF-8 分段与零静态 node:sqlite。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ContractError, ERROR_CODES } from '../../src/shared/contract.mjs';
import {
  REQUIRED_TABLES,
  SCHEMA_VERSION,
  openCaseStore,
  openStore,
} from '../../src/store/index.mjs';

function makeEnv(prefix = 'ovsr-v4-store-entry-') {
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const dbPath = path.join(tmpDir, 'overseer-v4.sqlite');
  const runsDir = path.join(tmpDir, 'runs-v4');
  fs.mkdirSync(runsDir, { recursive: true });
  let now = 1_700_000_000_000;
  let seq = 0;
  const store = openStore({
    dbPath,
    runsDir,
    instanceId: 'inst-1',
    clock: () => (now += 100),
    idGenerator: () => `id-${++seq}`,
  });
  store.recover({ instanceId: 'inst-1' });
  return {
    tmpDir,
    dbPath,
    runsDir,
    store,
    cleanup() {
      try { store.close(); } catch {}
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test('1. openStore 正式升正为 openCaseStore（SCHEMA_VERSION=5，4 张 STRICT 表，零静态 node:sqlite）', () => {
  assert.equal(openStore, openCaseStore);
  assert.equal(SCHEMA_VERSION, 5);
  assert.deepEqual([...REQUIRED_TABLES], ['cases', 'workspaces', 'runs', 'posts']);

  const env = makeEnv();
  try {
    assert.equal(path.resolve(env.store.getRunsDir()).toLowerCase(), path.resolve(env.runsDir).toLowerCase());
    assert.deepEqual(env.store.getHealthCounts(), { activeRuns: 0, activeCases: 0, waitingCases: 0 });
    assert.equal(env.store.hasActiveRuns(), false);
  } finally {
    env.cleanup();
  }

  // 验证 src/store/index.mjs 与全部子模块均无顶层静态 import 'node:sqlite'
  const storeDir = new URL('../../src/store/', import.meta.url);
  for (const name of fs.readdirSync(storeDir).filter((n) => n.endsWith('.mjs'))) {
    const src = fs.readFileSync(new URL(name, storeDir), 'utf8');
    assert.equal(/^\s*import\s+[^;]*['"]node:sqlite['"]/m.test(src), false, `src/store/${name} 禁止静态导入 node:sqlite`);
  }
});

test('2. listBoard / getBoardDetail / readArtifact 严格经过单一盲审可见性过滤器', () => {
  const env = makeEnv();
  try {
    const projRoot = path.join(env.tmpDir, 'repo');
    fs.mkdirSync(projRoot, { recursive: true });

    const created = env.store.startCase({
      actor: { subject: 'desktop', conversationId: 'conv-1' },
      input: {
        action: 'start',
        requestId: 'req-blind-1',
        template: 'review_loop',
        projectPath: projRoot,
        brief: '独立盲审测试',
        members: [
          { id: 'author', profile: 'worker' },
          { id: 'rev1', profile: 'gpt-expert' },
        ],
      },
      project: { projectId: 'repo', root: projRoot },
      initialRuns: [],
    });
    const caseId = created.case.id;

    const qPost = env.store.posts.appendSolicit({
      caseId,
      segment: 1,
      fromMember: null,
      toMembers: ['rev1'],
      payload: { independentReview: true, phase: 'review' },
    });
    const reserved = env.store.reserveRuns({
      caseId,
      segment: 1,
      triggerPostId: qPost.id,
      runs: [{ memberId: 'rev1', purpose: 'review', access: 'read', adapter: 'codex-gpt' }],
      instanceId: 'inst-1',
    });
    const revRun = reserved.runs[0];
    assert.equal(env.store.listBoard({ scope: 'all' }).cases[0].activeRunCount, 1);
    assert.equal(env.store.listCases({ projection: 'compact' }).cases[0].activeRunCount, 1);
    assert.equal(env.store.getCase(caseId).activeRunCount, 1);
    const runDir = path.join(env.runsDir, revRun.id);
    fs.mkdirSync(runDir, { recursive: true });
    const reportPath = path.join(runDir, 'report.md');
    fs.writeFileSync(reportPath, '绝密盲审意见：发现严重问题 XYZ', 'utf8');

    env.store.settleRun({
      runId: revRun.id,
      instanceId: 'inst-1',
      status: 'completed',
      result: {
        preview: '绝密预览 XYZ',
        reportPreview: '绝密报告预览 XYZ',
        reportPath,
      },
      replyPost: {
        fromMember: 'rev1',
        refPostId: qPost.id,
        payload: { text: '绝密盲审正文 XYZ', body: '绝密盲审正文 XYZ' },
      },
    });

    // 齐卷 broadcast 前：listBoard / getBoardDetail / readArtifact(runId & postId) 一律屏蔽
    const boardBefore = env.store.listBoard({ scope: 'all' });
    const maskedRun = boardBefore.runs.find((r) => r.id === revRun.id);
    assert.equal(maskedRun.blindPending, true);
    assert.equal(maskedRun.preview, null);
    assert.equal(maskedRun.reportPreview, null);
    assert.equal(maskedRun.reportTruncated, false);
    assert.equal(maskedRun.hasReport, false);
    assert.equal(maskedRun.canOpenScene, false);
    assert.equal(maskedRun.hasScene, false);
    assert.equal(maskedRun.reportPath, null);
    assert.equal(boardBefore.cases[0].blindReviewPending, true);
    assert.equal(boardBefore.cases[0].activeRunCount, 0);
    assert.equal(env.store.getCase(caseId).activeRunCount, 0);

    const detailRunBefore = env.store.getBoardDetail({ runId: revRun.id });
    assert.equal(detailRunBefore.blindPending, true);
    assert.equal(detailRunBefore.preview, null);
    assert.equal(detailRunBefore.reportPreview, null);
    assert.equal(detailRunBefore.reportTruncated, false);
    assert.equal(detailRunBefore.hasReport, false);
    assert.equal(detailRunBefore.canOpenScene, false);

    const detailCaseBefore = env.store.getBoardDetail({ caseId });
    const maskedReply = detailCaseBefore.posts.find((p) => p.kind === 'reply');
    assert.equal(maskedReply.blindPending, true);
    assert.equal(JSON.stringify(maskedReply).includes('绝密'), false);

    const artRunBefore = env.store.readArtifact({ runId: revRun.id, kind: 'report' });
    assert.equal(artRunBefore.blindPending, true);
    assert.equal(artRunBefore.content, null);

    const artPostBefore = env.store.readArtifact({ postId: maskedReply.id, kind: 'report' });
    assert.equal(artPostBefore.blindPending, true);
    assert.equal(artPostBefore.content, null);

    // 齐卷 broadcast 落账后：全部外部视图解锁原内容
    env.store.posts.appendBroadcast({
      caseId,
      segment: 1,
      refPostId: qPost.id,
      toMembers: ['author'],
      payload: { kind: 'gather' },
    });

    const boardAfter = env.store.listBoard({ scope: 'all' });
    const unmaskedRun = boardAfter.runs.find((r) => r.id === revRun.id);
    assert.equal(unmaskedRun.preview, '绝密预览 XYZ');
    assert.equal(unmaskedRun.reportPreview, '绝密报告预览 XYZ');
    assert.equal(unmaskedRun.hasReport, true);
    assert.equal(unmaskedRun.canStop, false);
    assert.equal(unmaskedRun.canOpenScene, true);
    const detailRunAfter = env.store.getBoardDetail({ runId: revRun.id });
    assert.equal(detailRunAfter.hasReport, true);
    assert.equal(detailRunAfter.reportPreview, '绝密报告预览 XYZ');
    assert.equal(detailRunAfter.reportTruncated, true);
    assert.equal(detailRunAfter.canOpenScene, true);
    assert.ok(detailRunAfter.reportBytes > Buffer.byteLength('绝密报告预览 XYZ', 'utf8'));
    const artAfter = env.store.readArtifact({ runId: revRun.id, kind: 'report' });
    assert.equal(artAfter.blindPending, false);
    assert.ok(artAfter.content.includes('绝密盲审意见'));
  } finally {
    env.cleanup();
  }
});

test('3. listProjects 计数/工作树统计、listWorkspacesForRetention、listWorkspaceHistory 与 pendingWakes/recover 持久化', () => {
  const env = makeEnv();
  try {
    const projRoot = path.join(env.tmpDir, 'proj-a');
    const wtRoot = path.join(env.tmpDir, 'wt-a');
    fs.mkdirSync(projRoot, { recursive: true });
    fs.mkdirSync(wtRoot, { recursive: true });

    const created = env.store.startCase({
      actor: { subject: 'desktop', conversationId: 'conv-p' },
      input: {
        requestId: 'req-p-1',
        purpose: 'implement',
        profile: 'worker',
        projectPath: projRoot,
        prompt: '实现功能',
      },
      kind: 'dispatch',
      project: { projectId: 'proj-a', root: projRoot },
    });
    const caseId = created.case.id;
    const runId = created.runs[0].id;

    env.store.bindWorkspace({
      checkoutRoot: wtRoot,
      repoKey: 'git-common:w:\\dev\\proj-a\\.git',
      kind: 'worktree',
      ownerCaseId: caseId,
      writerRunId: runId,
    });

    // 活跃计数与绑定 threadId
    assert.deepEqual(env.store.getHealthCounts(), { activeRuns: 1, activeCases: 1, waitingCases: 0 });
    assert.equal(env.store.hasActiveRuns(), true);
    env.store.applyRunEvent({
      runId,
      instanceId: 'inst-1',
      event: { type: 'bound', binding: { threadId: 'thr-lease-1' } },
    });
    assert.equal(env.store.getRun(runId).sessionKey, 'codex-thread:thr-lease-1');

    const projRes = env.store.listProjects({ projectPath: projRoot });
    assert.equal(projRes.projects.length, 1);
    assert.equal(projRes.projects[0].activeRunCount, 1);
    assert.equal(projRes.projects[0].activeCaseCount, 1);
    assert.equal(projRes.projects[0].waitingCaseCount, 0);
    assert.equal(projRes.projects[0].worktreeCount, 1);
    assert.equal(projRes.projects[0].activeWorktreeCount, 1);
    assert.equal(projRes.projects[0].occupiedWorktreeCount, 1);
    assert.equal(projRes.projects[0].isFocused, true);

    const history = env.store.listWorkspaceHistory();
    assert.equal(history.length, 1);
    assert.equal(history[0].activeRuns, 1);
    assert.equal(history[0].activeCases, 1);
    assert.equal(history[0].waitingCases, 0);

    const retPage = env.store.listWorkspacesForRetention({ limit: 10 });
    const wtItem = retPage.items.find((i) => i.kind === 'worktree');
    assert.ok(wtItem);
    assert.equal(wtItem.ownerCaseId, caseId);
    assert.equal(wtItem.writerRunId, runId);
    assert.equal(wtItem.writerRunStatus, 'starting');

    // 模拟崩溃恢复至 inst-2：标记 unknown/handle_lost，保留 writer_run_id 与 pendingWakes
    const rec = env.store.recover({ instanceId: 'inst-2' });
    assert.equal(rec.recoveredRunCount, 1);
    const wakes = env.store.listPendingWakes();
    assert.equal(wakes.length, 1);
    assert.equal(wakes[0].caseId, caseId);
    assert.equal(wakes[0].waitId, runId);
    assert.equal(wakes[0].status, 'unknown');

    assert.equal(env.store.clearPendingWake({ caseId, waitId: runId }), true);
    assert.equal(env.store.listPendingWakes().length, 0);

    // 未找到的 request/board_detail 诚实返回 null / NOT_FOUND
    assert.equal(env.store.getRequest('req-missing'), null);
    assert.throws(
      () => env.store.getBoardDetail({ runId: 'run-missing' }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.NOT_FOUND,
    );
  } finally {
    env.cleanup();
  }
});

test('4. readArtifact UTF-8 多字节边界安全切片与越界路径拒绝', () => {
  const env = makeEnv();
  try {
    const projRoot = path.join(env.tmpDir, 'repo');
    fs.mkdirSync(projRoot, { recursive: true });
    const created = env.store.startCase({
      input: {
        requestId: 'req-utf8-1',
        purpose: 'implement',
        profile: 'worker',
        projectPath: projRoot,
        prompt: 'UTF-8 测试',
      },
      kind: 'dispatch',
      project: { projectId: 'repo', root: projRoot },
    });
    const runId = created.runs[0].id;
    const runDir = path.join(env.runsDir, runId);
    fs.mkdirSync(runDir, { recursive: true });
    const reportPath = path.join(runDir, 'report.md');
    const text = '你好世界🚀测试文本';
    fs.writeFileSync(reportPath, text, 'utf8');
    env.store.settleRun({
      runId,
      instanceId: 'inst-1',
      status: 'completed',
      result: { reportPath },
    });
    env.store.controlCase({
      input: {
        action: 'close',
        requestId: 'req-utf8-close-1',
        caseId: created.case.id,
        expectedRevision: created.case.revision,
      },
    });

    const parts = [];
    let offset = 0;
    while (true) {
      const slice = env.store.readArtifact({ runId, kind: 'report', offset, limit: 5 });
      parts.push(slice.content);
      if (!slice.hasMore) break;
      offset = slice.nextOffset;
    }
    assert.equal(parts.join(''), text);

    // 伪造越界路径必须拒绝 INVALID_INPUT
    const created2 = env.store.startCase({
      input: {
        requestId: 'req-utf8-bad',
        purpose: 'implement',
        profile: 'worker',
        projectPath: projRoot,
        prompt: '越界测试',
      },
      kind: 'dispatch',
      project: { projectId: 'repo', root: projRoot },
    });
    const badRunId = created2.runs[0].id;
    const secretFile = path.join(env.tmpDir, 'secret.md');
    fs.writeFileSync(secretFile, 'SECRET', 'utf8');
    env.store.settleRun({
      runId: badRunId,
      instanceId: 'inst-1',
      status: 'completed',
      result: { reportPath: secretFile },
    });
    assert.throws(
      () => env.store.readArtifact({ runId: badRunId, kind: 'report' }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.INVALID_INPUT,
    );
  } finally {
    env.cleanup();
  }
});

test('5. P2-3 listBoard 独立 casesNextCursor 分页游标与筛选哈希隔离', () => {
  const env = makeEnv();
  try {
    const projRoot = path.join(env.tmpDir, 'proj-paged');
    fs.mkdirSync(projRoot, { recursive: true });
    const createdIds = [];
    for (let i = 1; i <= 5; i += 1) {
      const res = env.store.startCase({
        actor: { subject: 'desktop', conversationId: 'conv-p' },
        input: {
          action: 'start',
          requestId: `req-page-${i}`,
          template: 'single',
          projectPath: projRoot,
          brief: `任务 ${i}`,
          members: [{ id: 'm1', profile: 'worker', purpose: 'research', access: 'read' }],
        },
        project: { projectId: 'proj-paged', root: projRoot },
      });
      createdIds.push(res.case.id);
    }

    const page1 = env.store.listBoard({ scope: 'all', limit: 2 });
    assert.equal(page1.cases.length, 2);
    assert.ok(typeof page1.casesNextCursor === 'string' && page1.casesNextCursor.length > 0);
    assert.ok(typeof page1.nextCursor === 'string' && page1.nextCursor.length > 0);
    assert.equal(page1.casesNextCursor !== page1.nextCursor, true);

    const page2 = env.store.listBoard({ scope: 'all', limit: 2, casesCursor: page1.casesNextCursor });
    assert.equal(page2.cases.length, 2);
    assert.ok(typeof page2.casesNextCursor === 'string' && page2.casesNextCursor.length > 0);

    const page3 = env.store.listBoard({ scope: 'all', limit: 2, casesCursor: page2.casesNextCursor });
    assert.equal(page3.cases.length, 1);
    assert.equal(page3.casesNextCursor, null);

    const collectedIds = [...page1.cases, ...page2.cases, ...page3.cases].map((c) => c.id);
    assert.deepEqual(new Set(collectedIds), new Set(createdIds));

    // 换筛选条件复用 casesCursor 必须抛 STALE_CONTROL
    assert.throws(
      () => env.store.listBoard({ scope: 'conversation', conversationId: 'conv-p', limit: 2, casesCursor: page1.casesNextCursor }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.STALE_CONTROL,
    );
  } finally {
    env.cleanup();
  }
});

test('6. Batch 1：recover 事务回滚不改 activeInstanceId，readArtifact(postId, diff) 缺失 diffPath 不回落正文', () => {
  const env = makeEnv('ovsr-batch1-store-');
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  let auxDb = null;
  try {
    const projRoot = path.join(env.tmpDir, 'repo');
    fs.mkdirSync(projRoot, { recursive: true });
    const created = env.store.startCase({
      actor: { subject: 'desktop', conversationId: 'conv-b1' },
      input: {
        action: 'start',
        requestId: 'req-b1-1',
        template: 'single',
        projectPath: projRoot,
        brief: 'Batch 1 store 边界测试',
        members: [{ id: 'm1', profile: 'worker', purpose: 'research', access: 'read' }],
      },
      project: { projectId: 'repo', root: projRoot },
    });
    const runId = created.runs[0].id;
    const replyRes = env.store.settleRun({
      runId,
      instanceId: 'inst-1',
      status: 'completed',
      result: { preview: '正文预览' },
      replyPost: {
        fromMember: 'm1',
        payload: { body: '这是报告正文，不是 diff' },
      },
    });
    const postId = replyRes.post.id;

    // 缺失 diffPath 时 kind='diff' 必须返回空切片，不得回落正文；kind='report' 仍允许回落正文
    const diffEmpty = env.store.readArtifact({ postId, kind: 'diff' });
    assert.equal(diffEmpty.content, '');
    assert.equal(diffEmpty.totalBytes, 0);
    assert.equal(diffEmpty.hasMore, false);
    assert.equal(diffEmpty.nextOffset, null);

    const reportInline = env.store.readArtifact({ postId, kind: 'report' });
    assert.equal(reportInline.content, '这是报告正文，不是 diff');

    // 再开一个在途 Run，并用触发器强制 recover() 事务回滚，验证 activeInstanceId 未被提前污染
    const created2 = env.store.startCase({
      actor: { subject: 'desktop', conversationId: 'conv-b1' },
      input: {
        action: 'start',
        requestId: 'req-b1-2',
        template: 'single',
        projectPath: projRoot,
        brief: 'Batch 1 recover 回滚测试',
        members: [{ id: 'm1', profile: 'worker', purpose: 'research', access: 'read' }],
      },
      project: { projectId: 'repo', root: projRoot },
    });
    const run2Id = created2.runs[0].id;

    auxDb = new DatabaseSync(env.dbPath);
    auxDb.exec(`CREATE TRIGGER fail_recover_update BEFORE UPDATE ON runs BEGIN SELECT RAISE(ABORT, 'recover_tx_fail'); END;`);
    assert.throws(() => env.store.recover({ instanceId: 'inst-rollback' }), /recover_tx_fail/);
    auxDb.exec('DROP TRIGGER fail_recover_update;');

    // 事务回滚后，inst-rollback 不得成为生效实例，原 inst-1 仍可合法推进事件
    assert.throws(
      () => env.store.applyRunEvent({ runId: run2Id, instanceId: 'inst-rollback', event: { type: 'sending' } }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.STALE_CONTROL,
    );
    const okEv = env.store.applyRunEvent({ runId: run2Id, instanceId: 'inst-1', event: { type: 'sending' } });
    assert.equal(okEv.sendState, 'sending');
  } finally {
    try { auxDb?.close(); } catch {}
    env.cleanup();
  }
});
