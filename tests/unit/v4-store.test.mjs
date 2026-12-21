// tests/unit/v4-store.test.mjs — Batch 1 v4 4 表 Store 与 Workspace 生命周期单元测试（覆盖 §5 Batch 1 全部验收清单）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ContractError, ERROR_CODES } from '../../src/shared/contract.mjs';
import { ensureCaseSchema, SCHEMA_VERSION } from '../../src/store/cases-schema.mjs';
import { openCaseStore } from '../../src/store/case-store.mjs';
import { createCasesDomain } from '../../src/store/cases.mjs';
import { createPostsDomain } from '../../src/store/posts.mjs';

function makeTmpDir(prefix = 'ovsr-v4-store-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeEnv({ instanceId = 'inst-1', clockStart = 1_700_000_000_000 } = {}) {
  const tmpDir = makeTmpDir();
  const projRoot = path.join(tmpDir, 'repo');
  const dbPath = path.join(tmpDir, 'overseer-v4.sqlite');
  const runsDir = path.join(tmpDir, 'runs-v4');
  fs.mkdirSync(projRoot, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  let now = clockStart;
  let seq = 0;
  const open = (opts = {}) => openCaseStore({
    dbPath,
    runsDir,
    instanceId: opts.instanceId ?? instanceId,
    clock: () => {
      now += 10;
      return now;
    },
    idGenerator: () => `id-${++seq}`,
  });
  const store = open();
  const cleanup = () => {
    try { store.close(); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };
  return { tmpDir, projRoot, dbPath, runsDir, store, open, cleanup };
}

test('1. 空库初始化、4 表 STRICT/索引/PRAGMA、重开持久性与外键强制', () => {
  const env = makeEnv();
  try {
    assert.equal(SCHEMA_VERSION, 5);
    env.store.close();

    const raw = new DatabaseSync(env.dbPath);
    try {
      assert.equal(raw.prepare('PRAGMA user_version').get().user_version, 5);
      const tables = raw
        .prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all();
      assert.deepEqual(tables.map((t) => t.name), ['cases', 'posts', 'runs', 'workspaces']);
      for (const t of tables) {
        assert.match(t.sql, /\bSTRICT\b/i, `${t.name} 必须为 STRICT 表`);
      }

      const idxNames = raw
        .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all()
        .map((r) => r.name);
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

    // 重开校验通过且外键生效（PRAGMA foreign_keys = ON）
    const reopened = env.open();
    try {
      const checkDb = new DatabaseSync(env.dbPath);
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
    } finally {
      reopened.close();
    }

    // 源码零顶层静态 import 'node:sqlite'
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
    for (const rel of [
      'src/store/cases-schema.mjs',
      'src/store/case-store.mjs',
      'src/store/cases.mjs',
      'src/store/cases-workspaces.mjs',
      'src/store/cases-queries.mjs',
      'src/store/posts.mjs',
      'src/store/visibility.mjs',
    ]) {
      const src = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
      assert.equal(/^\s*import\s+.*['"]node:sqlite['"]/m.test(src), false, `${rel} 不得顶层静态导入 node:sqlite`);
    }
  } finally {
    env.cleanup();
  }
});

test('2. 单发最小 3 行写入、跨 actor/conversationId 同号幂等重放、换目标/意图冲突与 case.start(single) 等价重放', () => {
  const env = makeEnv();
  try {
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

    // 校验物理行数：1 cases + 1 control posts + 1 runs（+ 1 workspaces 登记写锁）
    const raw = new DatabaseSync(env.dbPath);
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

    // 换目标 cwd -> REQUEST_CONFLICT
    const otherRoot = path.join(env.tmpDir, 'other-repo');
    fs.mkdirSync(otherRoot, { recursive: true });
    assert.throws(
      () => env.store.startCase({
        input: {
          requestId: 'rq-single-1',
          projectPath: otherRoot,
          purpose: 'implement',
          prompt: '实现功能 X',
          isolation: 'direct',
        },
        project: { projectId: 'other', root: otherRoot },
      }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.REQUEST_CONFLICT,
    );

    // 换业务意图 -> REQUEST_CONFLICT
    assert.throws(
      () => env.store.startCase({
        input: {
          requestId: 'rq-single-1',
          projectPath: env.projRoot,
          purpose: 'implement',
          prompt: '换了不同任务',
          isolation: 'direct',
        },
        project: { projectId: 'proj-repo', root: env.projRoot },
      }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.REQUEST_CONFLICT,
    );

    // getRequest 可查回原回执
    const reqInfo = env.store.getRequest('rq-single-1');
    assert.deepEqual(reqInfo.receipt, startRes.receipt);
  } finally {
    env.cleanup();
  }
});

test('3. 一问多答、重复答复去重、唯一齐卷广播、未公开盲审可见性屏蔽（含 reportPath/切片）与同 Run ask+delivery 共存', () => {
  const env = makeEnv();
  try {
    const start = env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-rl-1',
        template: 'review_loop',
        projectPath: env.projRoot,
        brief: '独立盲审流程',
        members: [
          { id: 'author', profile: 'worker' },
          { id: 'r1', profile: 'gpt-expert' },
          { id: 'r2', profile: 'custom-hermes', adapter: 'hermes-acp' },
        ],
      },
      project: { projectId: 'proj-repo', root: env.projRoot },
      initialRuns: [],
    });
    const caseId = start.receipt.caseId;

    // 追加独立盲审 solicit 帖 Q
    const qPost = env.store.posts.appendSolicit({
      caseId,
      segment: 1,
      fromMember: 'coordinator',
      toMembers: ['r1', 'r2'],
      payload: { question: '请盲审 V1 补丁', independentReview: true },
    });

    const reserved = env.store.reserveRuns({
      caseId,
      triggerPostId: qPost.id,
      runs: [
        { memberId: 'r1', purpose: 'review', access: 'read' },
        { memberId: 'r2', purpose: 'review', access: 'read' },
      ],
    });
    const runR1 = reserved.runs[0];
    const runR2 = reserved.runs[1];

    // 写入磁盘报告文件
    const r1Dir = path.join(env.runsDir, runR1.id);
    fs.mkdirSync(r1Dir, { recursive: true });
    const r1ReportPath = path.join(r1Dir, 'report.md');
    fs.writeFileSync(r1ReportPath, '绝密盲审意见 R1：发现并发竞态 Bug。\n', 'utf8');

    // 同一 Run 先发 ask 再发 delivery / reply 共存（按 (source_run_id, kind) 唯一）
    const askPostRes = env.store.posts.appendRunPost({
      caseId,
      segment: 1,
      kind: 'ask',
      fromMember: 'r1',
      toMembers: ['r2'],
      refPostId: qPost.id,
      sourceRunId: runR1.id,
      payload: { question: '临时询问正文不应泄露' },
    });
    assert.equal(askPostRes.created, true);
    const dupAskRes = env.store.posts.appendRunPost({
      caseId,
      segment: 1,
      kind: 'ask',
      fromMember: 'r1',
      toMembers: ['r2'],
      refPostId: qPost.id,
      sourceRunId: runR1.id,
      payload: { question: '第二次 ask 应被忽略' },
    });
    assert.equal(dupAskRes.created, false);
    assert.equal(dupAskRes.duplicate, true);
    assert.equal(dupAskRes.post.id, askPostRes.post.id);

    // 结算 r1 并写 reply 与 result.preview/reportPath
    const settleR1 = env.store.settleRun({
      runId: runR1.id,
      status: 'completed',
      reason: 'completed',
      activityText: '发现秘密漏洞结论',
      result: {
        preview: 'R1 秘密预览',
        reportPreview: 'R1 秘密报告预览',
        reportPath: r1ReportPath,
      },
      replyPost: {
        fromMember: 'r1',
        refPostId: qPost.id,
        payload: { body: 'R1 完整秘密答卷', preview: 'R1 秘密预览', reportPath: r1ReportPath },
      },
    });
    assert.equal(settleR1.postCreated, true);
    const replyR1Id = settleR1.post.id;

    // 重复答复按 (ref_post_id, from_member) 去重，保留首份
    const dupReply = env.store.posts.appendReply({
      caseId,
      segment: 1,
      fromMember: 'r1',
      refPostId: qPost.id,
      payload: { body: '篡改的第二份 R1 答卷' },
    });
    assert.equal(dupReply.created, false);
    assert.equal(dupReply.duplicate, true);
    assert.equal(dupReply.post.id, replyR1Id);

    // 齐卷广播前：外部读取全部屏蔽 preview / reportPreview / 正文 / reportPath / 切片
    const hiddenRun = env.store.getRun(runR1.id);
    assert.equal(hiddenRun.blindPending, true);
    assert.equal(hiddenRun.preview, null);
    assert.equal(hiddenRun.reportPreview, null);
    assert.equal(hiddenRun.reportPath, null);
    assert.equal(hiddenRun.result, null);
    assert.doesNotMatch(hiddenRun.activityText, /秘密/);

    const hiddenList = env.store.listRuns({ caseId });
    assert.equal(hiddenList.runs.find((r) => r.id === runR1.id).preview, null);

    const hiddenCase = env.store.getCase(caseId);
    assert.equal(hiddenCase.blindReviewPending, true);
    const hiddenReplyInCase = hiddenCase.posts.find((p) => p.id === replyR1Id);
    assert.equal(hiddenReplyInCase.hidden, true);
    assert.equal(hiddenReplyInCase.payload.body, undefined);
    assert.equal(hiddenReplyInCase.payload.preview, undefined);
    assert.equal(hiddenReplyInCase.payload.reportPath, undefined);

    const blockedArtRun = env.store.readArtifact({ runId: runR1.id, kind: 'report' });
    assert.equal(blockedArtRun.hidden, true);
    assert.equal(blockedArtRun.blindPending, true);
    assert.equal(blockedArtRun.content, null);
    assert.equal(blockedArtRun.totalBytes, null);

    const blockedArtPost = env.store.readArtifact({ postId: replyR1Id, kind: 'report' });
    assert.equal(blockedArtPost.hidden, true);
    assert.equal(blockedArtPost.content, null);

    // 未公开盲审 reply / run 禁止用作 close.reviewId 结案依据
    assert.throws(
      () => env.store.controlCase({
        input: { action: 'close', requestId: 'rq-bad-close-1', caseId, expectedRevision: 1, reviewId: replyR1Id },
      }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.INVALID_INPUT,
    );
    assert.throws(
      () => env.store.controlCase({
        input: { action: 'close', requestId: 'rq-bad-close-2', caseId, expectedRevision: 1, reviewId: runR1.id },
      }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.INVALID_INPUT,
    );

    // 同一 Run 再写 delivery 与 ask 共存（source_run_id 相同但 kind 不同）
    const delivRes = env.store.posts.appendRunPost({
      caseId,
      segment: 1,
      kind: 'delivery',
      fromMember: 'r1',
      sourceRunId: runR1.id,
      payload: { summary: '补充交付说明' },
    });
    assert.equal(delivRes.created, true);

    // r2 交卷后写入齐卷 broadcast（且重复 broadcast 去重）
    env.store.posts.appendReply({
      caseId,
      segment: 1,
      fromMember: 'r2',
      refPostId: qPost.id,
      sourceRunId: runR2.id,
      payload: { body: 'R2 答卷' },
    });
    const b1 = env.store.posts.appendBroadcast({
      caseId,
      segment: 1,
      refPostId: qPost.id,
      toMembers: ['author', 'r1', 'r2'],
      payload: { summary: '齐卷公开 R1 与 R2' },
    });
    assert.equal(b1.created, true);
    const b2 = env.store.posts.appendBroadcast({
      caseId,
      segment: 1,
      refPostId: qPost.id,
      payload: { summary: '重复广播应去重' },
    });
    assert.equal(b2.created, false);
    assert.equal(b2.duplicate, true);
    assert.equal(b2.post.id, b1.post.id);

    // 齐卷广播落账后：全面放开可见性与产物切片
    const visibleRun = env.store.getRun(runR1.id);
    assert.equal(visibleRun.hidden, undefined);
    assert.equal(visibleRun.preview, 'R1 秘密预览');
    const visibleArt = env.store.readArtifact({ runId: runR1.id, kind: 'report' });
    assert.equal(visibleArt.hidden, false);
    assert.match(visibleArt.content, /绝密盲审意见 R1/);

    // 此时允许凭公开 reviewId 结案
    const closed = env.store.controlCase({
      input: { action: 'close', requestId: 'rq-ok-close', caseId, expectedRevision: 1, acceptVersion: b1.post.id, reviewId: runR1.id },
    });
    assert.equal(closed.receipt.state, 'closed');
    assert.equal(closed.case.currentV, b1.post.id);
  } finally {
    env.cleanup();
  }
});

test('4. workspaces 同树不同别名 BUSY、waiting 保留原树与 reattachWorkspace 重挂', () => {
  const env = makeEnv();
  try {
    const c1 = env.store.startCase({
      input: {
        requestId: 'rq-w1',
        projectPath: env.projRoot,
        purpose: 'implement',
        prompt: '任务 1 写原树',
        isolation: 'direct',
      },
      project: { projectId: 'p1', root: env.projRoot },
    });
    const run1Id = c1.receipt.runId;
    const case1Id = c1.receipt.caseId;

    // 另一 Case 用不同路径别名（大小写/斜杠/尾斜杠/\\?\ 前缀）写同一物理树 -> BUSY
    const aliasPath = `\\\\?\\${env.projRoot.replace(/\\/g, '/').toLowerCase()}/`;
    assert.throws(
      () => env.store.startCase({
        input: {
          requestId: 'rq-w2-alias',
          projectPath: aliasPath,
          purpose: 'implement',
          prompt: '任务 2 撞锁',
          isolation: 'direct',
        },
        project: { projectId: 'p1', root: aliasPath },
      }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.BUSY,
    );

    // 另一 Case 用 file:// URI 别名 -> 同样 BUSY
    const fileUri = `file:///${env.projRoot.replace(/\\/g, '/')}`;
    assert.throws(
      () => env.store.startCase({
        input: {
          requestId: 'rq-w3-uri',
          projectPath: fileUri,
          purpose: 'implement',
          prompt: '任务 3 URI 撞锁',
          isolation: 'direct',
        },
        project: { projectId: 'p1', root: fileUri },
      }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.BUSY,
    );

    // run1 正常停稳并进入 waiting：writer_run_id 已清空，但 owner_case_id 保留！
    const settled = env.store.settleRun({ runId: run1Id, status: 'completed', reason: 'completed' });
    assert.equal(settled.releasedWorkspaceWrite, true);
    const paused = env.store.controlCase({
      input: { action: 'pause', requestId: 'rq-pause-1', caseId: case1Id, expectedRevision: 1, reason: '等待确认' },
    });
    assert.equal(paused.receipt.state, 'waiting');
    const ws = paused.case.workspaces[0];
    assert.equal(ws.ownerCaseId, case1Id);
    assert.equal(ws.writerRunId, null);

    // waiting 期间其他委托借空档改写同一原树仍返 BUSY
    assert.throws(
      () => env.store.startCase({
        input: {
          requestId: 'rq-hijack',
          projectPath: env.projRoot,
          purpose: 'implement',
          prompt: '试图趁 waiting 抢写',
          isolation: 'direct',
        },
        project: { projectId: 'p1', root: env.projRoot },
      }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.BUSY,
    );

    // 其他 Case 尝试 reattach 该原树 -> BUSY
    const otherCase = env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-other-case',
        template: 'consult',
        projectPath: env.projRoot,
        brief: '只读咨询',
        members: [{ id: 'a1', profile: 'gpt-expert' }],
      },
      project: { projectId: 'p1', root: env.projRoot },
      initialRuns: [],
    });
    assert.throws(
      () => env.store.reattachWorkspace({ caseId: otherCase.receipt.caseId, workspaceId: ws.id }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.BUSY,
    );

    // 原 Case 合法 reattach 原树并恢复（segment 递增）
    const reattached = env.store.reattachWorkspace({ caseId: case1Id, workspaceId: ws.id });
    assert.equal(reattached.id, ws.id);
    assert.equal(reattached.ownerCaseId, case1Id);
    assert.equal(reattached.writerRunId, null);

    const resumed = env.store.controlCase({
      input: { action: 'resume', requestId: 'rq-resume-1', caseId: case1Id, expectedRevision: 2, next: 'rework', extraRuns: 1 },
    });
    assert.equal(resumed.receipt.segment, 2);
    assert.equal(resumed.receipt.revision, 3);
    assert.equal(resumed.receipt.waitId, `${case1Id}.s2`);

    // 过期 revision 重试非幂等请求 -> STALE_CONTROL
    assert.throws(
      () => env.store.controlCase({
        input: { action: 'pause', requestId: 'rq-stale-pause', caseId: case1Id, expectedRevision: 2 },
      }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.STALE_CONTROL,
    );

    // 正常 close 且无写占位 -> 释放 owner_case_id
    const closed = env.store.controlCase({
      input: { action: 'close', requestId: 'rq-close-1', caseId: case1Id, expectedRevision: 3 },
    });
    assert.equal(closed.case.workspaces.length, 0);
  } finally {
    env.cleanup();
  }
});

test('5. 失联 recover 保留 writer_run_id/session_key/memory_key、旧回调不能解锁新写者与 release 显式解锁', () => {
  const env = makeEnv({ instanceId: 'inst-old' });
  try {
    const c1 = env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-lost',
        template: 'single',
        projectPath: env.projRoot,
        brief: '在途写任务',
        members: [{ id: 'm1', profile: 'worker', sessionKey: 'sess-alpha', memoryKey: 'mem-alpha' }],
        workspace: { mode: 'direct' },
      },
      project: { projectId: 'p1', root: env.projRoot },
    });
    const case1Id = c1.receipt.caseId;
    const run1Id = c1.receipt.runId;
    const wsId = c1.case.workspaces[0].id;
    env.store.applyRunEvent({ runId: run1Id, instanceId: 'inst-old', event: { type: 'started', activityText: '正在写文件' } });

    // 模拟 Sidecar 重启，以新实例接管 recover()
    const rec = env.store.recover({ instanceId: 'inst-new' });
    assert.equal(rec.recoveredRunCount, 1);
    assert.deepEqual(rec.recoveredRunIds, [run1Id]);

    const afterRecCase = env.store.getCase(case1Id);
    const afterRecRun = afterRecCase.runs[0];
    assert.equal(afterRecRun.status, 'unknown');
    assert.equal(afterRecRun.reason, 'handle_lost');
    assert.equal(afterRecRun.releasedAt, null, 'recover 绝不能清空 released_at');
    assert.equal(afterRecCase.workspaces[0].writerRunId, run1Id, 'recover 绝不能清空 writer_run_id');

    // 旧实例迟到回调不能修改状态或解锁 writer_run_id
    assert.throws(
      () => env.store.settleRun({ runId: run1Id, instanceId: 'inst-old', status: 'completed' }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.STALE_CONTROL,
    );
    assert.equal(env.store.getCase(case1Id).workspaces[0].writerRunId, run1Id);

    // confirmedStopped=false 拒绝显式释放
    assert.throws(
      () => env.store.controlCase({
        input: { action: 'release', requestId: 'rq-rel-deny', caseId: case1Id, expectedRevision: 1, runId: run1Id, confirmedStopped: false },
      }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.INVALID_INPUT,
    );

    // 显式 release 释放写占位与 session_key/memory_key
    const rel = env.store.controlCase({
      input: {
        action: 'release',
        requestId: 'rq-rel-ok',
        caseId: case1Id,
        expectedRevision: 1,
        runId: run1Id,
        workspaceId: wsId,
        confirmedStopped: true,
        note: '已核实进程退出',
      },
    });
    assert.equal(rel.receipt.releasedWorkspaceWrite, true);
    assert.equal(rel.case.workspaces[0].writerRunId, null);
    assert.notEqual(rel.case.runs[0].releasedAt, null);

    // 再次用旧 run1 回调也不能解锁后来接管的新写者 run2
    env.store.controlCase({
      input: { action: 'close', requestId: 'rq-close-old', caseId: case1Id, expectedRevision: 2 },
    });
    const c2 = env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-new-writer',
        template: 'single',
        projectPath: env.projRoot,
        brief: '新写者接管',
        members: [{ id: 'm1', profile: 'worker', sessionKey: 'sess-alpha', memoryKey: 'mem-alpha' }],
      },
      project: { projectId: 'p1', root: env.projRoot },
    });
    const run2Id = c2.receipt.runId;
    assert.equal(c2.case.workspaces[0].writerRunId, run2Id);
    assert.throws(
      () => env.store.settleRun({ runId: run1Id, instanceId: 'inst-old', status: 'completed' }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.STALE_CONTROL,
    );
    assert.equal(env.store.getCase(c2.receipt.caseId).workspaces[0].writerRunId, run2Id);
  } finally {
    env.cleanup();
  }
});

test('6. session_key / memory_key 跨 waiting Case 互斥、return_holds_json 预算预留结算与退回、segment 递增', () => {
  const env = makeEnv();
  try {
    const c1 = env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-mut-1',
        template: 'consult',
        projectPath: env.projRoot,
        brief: '持独占会话与记忆域',
        maxRuns: 4,
        members: [
          { id: 'h1', profile: 'custom-hermes', adapter: 'hermes-acp', sessionKey: 'sess-shared', memoryKey: 'mem-hermes-1' },
          { id: 'g1', profile: 'gpt-expert' },
        ],
      },
      project: { projectId: 'p1', root: env.projRoot },
      initialRuns: [],
    });
    const case1Id = c1.receipt.caseId;

    // 将 c1 置于 waiting（未关闭）：另一个 Case 尝试抢同一 sessionKey 或 memoryKey -> BUSY
    env.store.controlCase({
      input: { action: 'pause', requestId: 'rq-mut-pause', caseId: case1Id, expectedRevision: 1 },
    });
    assert.throws(
      () => env.store.startCase({
        input: {
          action: 'start',
          requestId: 'rq-mut-clash-sess',
          template: 'single',
          projectPath: env.projRoot,
          brief: '撞 session_key',
          members: [{ id: 'm1', profile: 'gpt-expert', sessionKey: 'sess-shared' }],
        },
        project: { projectId: 'p1', root: env.projRoot },
      }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.BUSY,
    );
    assert.throws(
      () => env.store.startCase({
        input: {
          action: 'start',
          requestId: 'rq-mut-clash-mem',
          template: 'single',
          projectPath: env.projRoot,
          brief: '撞 memory_key',
          members: [{ id: 'm1', profile: 'custom-hermes', adapter: 'hermes-acp', memoryKey: 'mem-hermes-1' }],
        },
        project: { projectId: 'p1', root: env.projRoot },
      }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.BUSY,
    );

    // 恢复 c1：segment 从 1 递增为 2
    const res1 = env.store.controlCase({
      input: { action: 'resume', requestId: 'rq-mut-res', caseId: case1Id, expectedRevision: 2, next: 'continue' },
    });
    assert.equal(res1.receipt.segment, 2);

    // return_holds_json 预留：问 1 人 + returnHold=1 共扣 2（剩余 4 -> 2）
    const askPost = env.store.posts.appendSolicit({
      caseId: case1Id,
      segment: 2,
      fromMember: 'h1',
      toMembers: ['g1'],
      payload: { question: '请核实契约' },
    });
    const rsv = env.store.reserveRuns({
      caseId: case1Id,
      triggerPostId: askPost.id,
      runs: [{ memberId: 'g1', purpose: 'research', access: 'read' }],
      returnHoldForPostId: askPost.id,
      returnHoldCount: 1,
    });
    assert.equal(rsv.remainingRuns, 2);
    assert.deepEqual(rsv.returnHolds, { [String(askPost.id)]: 1 });

    // 超出 remaining_runs 的预留应整笔回滚
    assert.throws(
      () => env.store.reserveRuns({
        caseId: case1Id,
        triggerPostId: askPost.id,
        runs: [
          { memberId: 'h1', purpose: 'research', access: 'read' },
          { memberId: 'g1', purpose: 'research', access: 'read' },
        ],
        returnHoldForPostId: 999,
        returnHoldCount: 1,
      }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.INVALID_INPUT,
    );
    assert.equal(env.store.getCase(case1Id).remainingRuns, 2);

    // 使用 return_holds 返航续跑：不双扣 remaining_runs（保持 2），并清空对应 hold 键
    const retPost = env.store.posts.appendSolicit({
      caseId: case1Id,
      segment: 2,
      fromMember: 'g1',
      toMembers: ['h1'],
      refPostId: askPost.id,
      payload: { returnFromAsk: askPost.id },
    });
    const retRsv = env.store.reserveRuns({
      caseId: case1Id,
      triggerPostId: retPost.id,
      runs: [{ memberId: 'h1', purpose: 'research', access: 'read' }],
      useReturnHoldPostId: askPost.id,
    });
    assert.equal(retRsv.remainingRuns, 2);
    assert.deepEqual(retRsv.returnHolds, {});

    // 另一笔未启动成功的预留退回（含 returnHold 退回）
    const ask2 = env.store.posts.appendSolicit({
      caseId: case1Id,
      segment: 2,
      fromMember: 'h1',
      toMembers: ['g1'],
      payload: { question: '第二个问询' },
    });
    const rsv2 = env.store.reserveRuns({
      caseId: case1Id,
      triggerPostId: ask2.id,
      runs: [{ memberId: 'g1', purpose: 'research', access: 'read' }],
      returnHoldForPostId: ask2.id,
      returnHoldCount: 1,
    });
    assert.equal(rsv2.remainingRuns, 0);
    const refund = env.store.refundBudget({ caseId: case1Id, amount: 1, holdPostId: ask2.id, refundHold: true });
    assert.equal(refund.remainingRuns, 2);
    assert.deepEqual(refund.returnHolds, {});

    // 结算为 unknown 时不释放 session_key/memory_key，即使 close 也不得绕过未释放 Run 占用
    env.store.settleRun({ runId: retRsv.runs[0].id, status: 'unknown', reason: 'stop_unverified' });
    env.store.controlCase({
      input: { action: 'close', requestId: 'rq-mut-close', caseId: case1Id, expectedRevision: 3 },
    });
    assert.throws(
      () => env.store.startCase({
        input: {
          action: 'start',
          requestId: 'rq-after-close-still-held',
          template: 'single',
          projectPath: env.projRoot,
          brief: '未释放 Run 仍应互斥',
          members: [{ id: 'm1', profile: 'custom-hermes', adapter: 'hermes-acp', memoryKey: 'mem-hermes-1' }],
        },
        project: { projectId: 'p1', root: env.projRoot },
      }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.BUSY,
    );

    // 显式 release 后互斥解除
    env.store.controlCase({
      input: { action: 'release', requestId: 'rq-mut-rel', caseId: case1Id, expectedRevision: 4, runId: retRsv.runs[0].id, confirmedStopped: true },
    });
    const afterRel = env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-after-rel-ok',
        template: 'single',
        projectPath: env.projRoot,
        brief: '释放后可复用 memory_key',
        members: [{ id: 'm1', profile: 'custom-hermes', adapter: 'hermes-acp', memoryKey: 'mem-hermes-1' }],
      },
      project: { projectId: 'p1', root: env.projRoot },
    });
    assert.equal(afterRel.receipt.accepted, true);
  } finally {
    env.cleanup();
  }
});

test('7. 回归 P0-1/P0-2：动态键回写与跨 waiting 历史 Run 互斥、同案重复键、workspaces 精确查找与重叠冲突分离', () => {
  const env = makeEnv();
  try {
    // 同案成员重复 sessionKey/memoryKey 在 initialRuns: [] 时即拒绝
    assert.throws(
      () => env.store.startCase({
        input: {
          action: 'start',
          requestId: 'rq-dup-member-sess',
          template: 'consult',
          projectPath: env.projRoot,
          brief: '同案重复键',
          members: [
            { id: 'm1', profile: 'gpt-expert', sessionKey: 'dup-sess' },
            { id: 'm2', profile: 'gpt-expert', sessionKey: 'dup-sess' },
          ],
        },
        project: { projectId: 'p1', root: env.projRoot },
        initialRuns: [],
      }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.BUSY,
    );

    // 成员初始无 key，在 reserveRuns / applyRunEvent('bound') 动态绑定后回写 members_json；
    // 即使 Run 已 released_at 非空，只要所属 Case 仍未关闭（waiting），其他 Case 仍 BUSY
    const c1 = env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-dyn-case',
        template: 'consult',
        projectPath: env.projRoot,
        brief: '动态绑定独占键',
        members: [{ id: 'm1', profile: 'custom-hermes', adapter: 'hermes-acp' }],
      },
      project: { projectId: 'p1', root: env.projRoot },
      initialRuns: [],
    });
    const case1Id = c1.receipt.caseId;
    const q1 = env.store.posts.appendSolicit({
      caseId: case1Id,
      segment: 1,
      fromMember: 'coordinator',
      toMembers: ['m1'],
      payload: { question: '请答复' },
    });
    assert.equal(env.store.getCase(case1Id).currentQ, q1.id, 'appendSolicit 应自动回填 cases.current_q');

    const rsv = env.store.reserveRuns({
      caseId: case1Id,
      triggerPostId: q1.id,
      runs: [{ memberId: 'm1', sessionKey: 'dyn-sess-1' }],
    });
    const dynRunId = rsv.runs[0].id;
    env.store.applyRunEvent({
      runId: dynRunId,
      event: { type: 'bound', memoryKey: 'dyn-mem-1' },
    });
    const syncedMember = env.store.getCase(case1Id, { viewer: 'internal_gather' }).members.find((m) => m.id === 'm1');
    assert.equal(syncedMember.sessionKey, 'dyn-sess-1');
    assert.equal(syncedMember.memoryKey, 'dyn-mem-1');
    // R2：外部投影必须剥离 members 内的 sessionKey / memoryKey
    const extMember = env.store.getCase(case1Id).members.find((m) => m.id === 'm1');
    assert.equal(extMember.sessionKey, undefined);
    assert.equal(extMember.memoryKey, undefined);

    // 正常结算并释放 Run，Case 置 waiting
    const delivered = env.store.settleRun({
      runId: dynRunId,
      status: 'completed',
      reason: 'completed',
      deliveryPost: { payload: { summary: '交付 V1' } },
    });
    assert.equal(env.store.getCase(case1Id).currentV, delivered.post.id, 'settleRun(deliveryPost) 应自动回填 cases.current_v');
    assert.notEqual(delivered.run.releasedAt, null);
    env.store.controlCase({
      input: { action: 'pause', requestId: 'rq-dyn-pause', caseId: case1Id, expectedRevision: 1 },
    });

    // 另一 Case 试图占用已释放但所属 Case 未关闭的 sessionKey / memoryKey -> BUSY
    assert.throws(
      () => env.store.startCase({
        input: {
          action: 'start',
          requestId: 'rq-dyn-clash-s',
          template: 'single',
          projectPath: env.projRoot,
          brief: '抢占已绑定 sessionKey',
          members: [{ id: 'm1', profile: 'gpt-expert', sessionKey: 'dyn-sess-1' }],
        },
        project: { projectId: 'p1', root: env.projRoot },
      }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.BUSY,
    );
    assert.throws(
      () => env.store.startCase({
        input: {
          action: 'start',
          requestId: 'rq-dyn-clash-m',
          template: 'single',
          projectPath: env.projRoot,
          brief: '抢占已绑定 memoryKey',
          members: [{ id: 'm1', profile: 'custom-hermes', adapter: 'hermes-acp', memoryKey: 'dyn-mem-1' }],
        },
        project: { projectId: 'p1', root: env.projRoot },
      }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.BUSY,
    );

    // P0-2: 纯只读 single 不把父目录落为 workspaces 写锁来源
    const parentDir = path.join(env.tmpDir, 'parent-dir');
    const childDir = path.join(parentDir, 'child-dir');
    fs.mkdirSync(childDir, { recursive: true });
    const rawBefore = new DatabaseSync(env.dbPath);
    let wsBefore = 0;
    try { wsBefore = rawBefore.prepare('SELECT COUNT(*) AS n FROM workspaces').get().n; } finally { rawBefore.close(); }
    env.store.startCase({
      input: {
        requestId: 'rq-ro-parent',
        projectPath: parentDir,
        purpose: 'research',
        prompt: '只读调研父目录',
        isolation: 'direct',
      },
      project: { projectId: 'parent', root: parentDir },
    });
    const rawAfter = new DatabaseSync(env.dbPath);
    let wsAfter = 0;
    try { wsAfter = rawAfter.prepare('SELECT COUNT(*) AS n FROM workspaces').get().n; } finally { rawAfter.close(); }
    assert.equal(wsAfter, wsBefore, '纯只读单发不应插入 workspaces 行');

    // P0-2: 持久化真实 gitState='none'，非 Git 父子目录独立成行且不误判 BUSY
    const wsParentNone = env.store.bindWorkspace({
      checkoutRoot: parentDir,
      gitState: 'none',
      ownerCaseId: case1Id,
    });
    assert.equal(wsParentNone.lifecycle.gitState, 'none');
    const childCase = env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-child-none',
        template: 'consult',
        projectPath: childDir,
        brief: '非 Git 子目录写',
        members: [{ id: 'w1', profile: 'worker', access: 'write' }],
      },
      project: { projectId: 'child', root: childDir },
      initialRuns: [],
    });
    const wsChildNone = env.store.bindWorkspace({
      checkoutRoot: childDir,
      gitState: 'none',
      ownerCaseId: childCase.receipt.caseId,
    });
    assert.notEqual(wsChildNone.id, wsParentNone.id, '不得复用父目录 workspace 行');
    assert.equal(wsChildNone.lifecycle.gitState, 'none');

    // P0-2: gitState='unknown' 父目录被占有后，子目录绑定 ownerCaseId / writerRunId 必须触发 BUSY
    const unkParent = path.join(env.tmpDir, 'unk-parent');
    const unkChild = path.join(unkParent, 'unk-child');
    fs.mkdirSync(unkChild, { recursive: true });
    const unkCaseA = env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-unk-a',
        template: 'single',
        projectPath: unkParent,
        brief: '写 unknown 父目录',
        members: [{ id: 'm1', profile: 'worker' }],
      },
      project: { projectId: 'unk-a', root: unkParent },
    });
    assert.equal(unkCaseA.case.workspaces.length, 1);
    assert.throws(
      () => env.store.startCase({
        input: {
          action: 'start',
          requestId: 'rq-unk-b',
          template: 'single',
          projectPath: unkChild,
          brief: '写 unknown 子目录应撞重叠锁',
          members: [{ id: 'm1', profile: 'worker' }],
        },
        project: { projectId: 'unk-b', root: unkChild },
      }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.BUSY,
    );
    assert.throws(
      () => env.store.bindWorkspace({
        checkoutRoot: unkChild,
        ownerCaseId: childCase.receipt.caseId,
      }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.BUSY,
    );
  } finally {
    env.cleanup();
  }
});

test('8. 回归 P1-1/P1-2/P1-3：严格路径与子目录 frozenCwd、reuse/worktree 缺省、recover 旧实例隔离、close 后结算释锁与 release 限定 ws', () => {
  const env = makeEnv({ instanceId: 'inst-a' });
  try {
    // P1-1: 拒绝 UNC / 相对路径
    assert.throws(
      () => env.store.startCase({
        input: { requestId: 'rq-bad-rel', projectPath: './rel-dir', purpose: 'research', prompt: 'x' },
      }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.INVALID_INPUT,
    );
    assert.throws(
      () => env.store.startCase({
        input: { requestId: 'rq-bad-unc', projectPath: '\\\\host\\share\\dir', purpose: 'research', prompt: 'x' },
      }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.INVALID_INPUT,
    );

    // P1-1: 同仓不同子目录重放同 requestId -> REQUEST_CONFLICT
    const subA = path.join(env.projRoot, 'subA');
    const subB = path.join(env.projRoot, 'subB');
    fs.mkdirSync(subA, { recursive: true });
    fs.mkdirSync(subB, { recursive: true });
    const sA = env.store.startCase({
      input: { requestId: 'rq-subdir-idemp', projectPath: subA, purpose: 'research', prompt: '子目录任务', isolation: 'direct' },
      project: { projectId: 'repo', root: env.projRoot, workspace: { cwd: subA, checkoutRoot: env.projRoot } },
    });
    assert.equal(sA.case.projectRoot, subA);
    assert.throws(
      () => env.store.startCase({
        input: { requestId: 'rq-subdir-idemp', projectPath: subB, purpose: 'research', prompt: '子目录任务', isolation: 'direct' },
        project: { projectId: 'repo', root: env.projRoot, workspace: { cwd: subB, checkoutRoot: env.projRoot } },
      }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.REQUEST_CONFLICT,
    );

    // P1-2: worktree 模式未提供隔离目录时不在 startCase 占用主检出 frozenCwd
    const wtStart = env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-wt-defer',
        template: 'single',
        projectPath: env.projRoot,
        brief: '延迟绑定工作树',
        members: [{ id: 'm1', profile: 'worker' }],
        workspace: { mode: 'worktree' },
      },
      project: { projectId: 'repo', root: env.projRoot },
    });
    assert.equal(wtStart.runs[0].workspaceId, null);
    assert.equal(wtStart.case.workspaces.length, 0);

    // P1-2: 新建 Case mode='reuse'（含 initialRuns: []）校验空闲并认领归属；已被占有则 BUSY
    const freeWsDir = path.join(env.tmpDir, 'free-wt');
    fs.mkdirSync(freeWsDir, { recursive: true });
    const freeWs = env.store.bindWorkspace({ checkoutRoot: freeWsDir, kind: 'worktree', gitState: 'git' });
    const reuseOk = env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-reuse-empty',
        template: 'consult',
        projectPath: env.projRoot,
        brief: '新 Case 复用空闲树',
        members: [{ id: 'a1', profile: 'gpt-expert' }],
        workspace: { mode: 'reuse', workspaceId: freeWs.id },
      },
      project: { projectId: 'repo', root: env.projRoot },
      initialRuns: [],
    });
    assert.equal(reuseOk.case.workspaces[0].id, freeWs.id);
    assert.equal(reuseOk.case.workspaces[0].ownerCaseId, reuseOk.receipt.caseId);
    assert.throws(
      () => env.store.startCase({
        input: {
          action: 'start',
          requestId: 'rq-reuse-busy',
          template: 'consult',
          projectPath: env.projRoot,
          brief: '抢占已归属树',
          members: [{ id: 'a1', profile: 'gpt-expert' }],
          workspace: { mode: 'reuse', workspaceId: freeWs.id },
        },
        project: { projectId: 'repo', root: env.projRoot },
        initialRuns: [],
      }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.BUSY,
    );
    assert.throws(
      () => env.store.startCase({
        input: {
          action: 'start',
          requestId: 'rq-reuse-missing',
          template: 'consult',
          projectPath: env.projRoot,
          brief: '复用不存在树',
          members: [{ id: 'a1', profile: 'gpt-expert' }],
          workspace: { mode: 'reuse', workspaceId: 'ws-nonexistent' },
        },
        project: { projectId: 'repo', root: env.projRoot },
        initialRuns: [],
      }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.NOT_FOUND,
    );

    // P1-3: close 后延迟 settleRun 清空 writer_run_id 时同步释放空闲 owner_case_id
    const closeCaseDir = path.join(env.tmpDir, 'close-settle-dir');
    fs.mkdirSync(closeCaseDir, { recursive: true });
    const cLate = env.store.startCase({
      input: {
        requestId: 'rq-close-late',
        projectPath: closeCaseDir,
        purpose: 'implement',
        prompt: '关闭后延迟结算',
        isolation: 'direct',
      },
      project: { projectId: 'late', root: closeCaseDir },
    });
    const lateWsId = cLate.case.workspaces[0].id;
    env.store.controlCase({
      input: { action: 'close', requestId: 'rq-close-late-cmd', caseId: cLate.receipt.caseId, expectedRevision: 1 },
    });
    const stillHeld = env.store.getCase(cLate.receipt.caseId);
    assert.equal(stillHeld.workspaces[0].writerRunId, cLate.receipt.runId, '写占位仍在时不得提前清 owner_case_id');
    env.store.settleRun({ runId: cLate.receipt.runId, instanceId: 'inst-a', status: 'completed' });
    assert.equal(env.store.getCase(cLate.receipt.caseId).workspaces.length, 0, 'closed Case 延迟结算释写锁后应同步释 owner_case_id');

    // P1-3: release 传不匹配 workspaceId 拒错解
    const mismatchDir = path.join(env.tmpDir, 'mismatch-dir');
    fs.mkdirSync(mismatchDir, { recursive: true });
    const cRel = env.store.startCase({
      input: { requestId: 'rq-rel-ws-check', projectPath: mismatchDir, purpose: 'implement', prompt: '校验 workspaceId', isolation: 'direct' },
      project: { projectId: 'rel', root: mismatchDir },
    });
    env.store.settleRun({ runId: cRel.receipt.runId, instanceId: 'inst-a', status: 'unknown', reason: 'forced_stop' });
    assert.throws(
      () => env.store.controlCase({
        input: {
          action: 'release',
          requestId: 'rq-rel-wrong-ws',
          caseId: cRel.receipt.caseId,
          expectedRevision: 1,
          runId: cRel.receipt.runId,
          workspaceId: lateWsId,
          confirmedStopped: true,
        },
      }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.STALE_CONTROL,
    );
    assert.equal(env.store.getCase(cRel.receipt.caseId).workspaces[0].writerRunId, cRel.receipt.runId);
    const relRight = env.store.controlCase({
      input: {
        action: 'release',
        requestId: 'rq-rel-right-ws',
        caseId: cRel.receipt.caseId,
        expectedRevision: 1,
        runId: cRel.receipt.runId,
        workspaceId: cRel.case.workspaces[0].id,
        confirmedStopped: true,
      },
    });
    assert.equal(relRight.receipt.releasedWorkspaceWrite, true);

    // P1-3: recover() 后旧 instanceId 调用 applyRunEvent 与 settleRun 一律 STALE_CONTROL
    env.store.recover({ instanceId: 'inst-b' });
    assert.throws(
      () => env.store.applyRunEvent({ runId: cRel.receipt.runId, instanceId: 'inst-a', event: { type: 'activity', activityText: 'stale' } }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.STALE_CONTROL,
    );
    assert.throws(
      () => env.store.settleRun({ runId: cRel.receipt.runId, instanceId: 'inst-a', status: 'unknown' }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.STALE_CONTROL,
    );
  } finally {
    env.cleanup();
  }
});

test('9. 回归 P1-4：盲审传递闭包（ask 子 Run/子 reply/返航 Run）与 store.posts 默认可见性过滤', () => {
  const env = makeEnv();
  try {
    const start = env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-blind-tc',
        template: 'review_loop',
        projectPath: env.projRoot,
        brief: '盲审传递闭包测试',
        members: [
          { id: 'r1', profile: 'gpt-expert', role: 'reviewer' },
          { id: 'helper', profile: 'custom-hermes', adapter: 'hermes-acp', role: 'advisor' },
        ],
      },
      project: { projectId: 'p1', root: env.projRoot },
      initialRuns: [],
    });
    const caseId = start.receipt.caseId;
    const qPost = env.store.posts.appendSolicit({
      caseId,
      segment: 1,
      fromMember: 'coordinator',
      toMembers: ['r1'],
      payload: { question: '盲审主问', independentReview: true },
    });
    const r1 = env.store.reserveRuns({
      caseId,
      triggerPostId: qPost.id,
      runs: [{ memberId: 'r1', purpose: 'review', access: 'read' }],
    }).runs[0];
    const askPost = env.store.posts.appendRunPost({
      caseId,
      segment: 1,
      kind: 'ask',
      fromMember: 'r1',
      toMembers: ['helper'],
      refPostId: qPost.id,
      sourceRunId: r1.id,
      payload: { question: 'SECRET_ASK_QUESTION' },
    }).post;
    const childRun = env.store.reserveRuns({
      caseId,
      triggerPostId: askPost.id,
      runs: [{ memberId: 'helper', purpose: 'research', access: 'read' }],
    }).runs[0];
    const childReply = env.store.settleRun({
      runId: childRun.id,
      status: 'completed',
      result: { preview: 'SECRET_CHILD_PREVIEW' },
      replyPost: { fromMember: 'helper', refPostId: askPost.id, payload: { body: 'SECRET_CHILD_REPLY' } },
    }).post;
    const retSolicit = env.store.posts.appendSolicit({
      caseId,
      segment: 1,
      fromMember: 'helper',
      toMembers: ['r1'],
      refPostId: askPost.id,
      payload: { returnFromAsk: askPost.id, text: 'SECRET_RETURN_SOLICIT' },
    });
    const retRun = env.store.reserveRuns({
      caseId,
      triggerPostId: retSolicit.id,
      runs: [{ memberId: 'r1', purpose: 'review', access: 'read' }],
    }).runs[0];
    env.store.settleRun({
      runId: retRun.id,
      status: 'completed',
      result: { preview: 'SECRET_RETURN_PREVIEW' },
    });

    // 齐卷广播前：store.posts 默认 viewer='external' 全部屏蔽，传递闭包子 Run/返航 Run 全部屏蔽
    assert.equal(env.store.posts.getPostById(askPost.id).hidden, true);
    assert.equal(env.store.posts.getPostById(askPost.id).payload.question, undefined);
    assert.equal(env.store.posts.getPostById(childReply.id).hidden, true);
    assert.equal(env.store.posts.getPostById(childReply.id).payload.body, undefined);
    assert.equal(env.store.posts.getPostById(retSolicit.id).hidden, true);
    assert.equal(env.store.posts.listPostsByCase(caseId).find((p) => p.id === childReply.id).hidden, true);
    assert.equal(env.store.posts.listRepliesForSolicit(askPost.id)[0].hidden, true);
    assert.equal(env.store.getRun(childRun.id).preview, null);
    assert.equal(env.store.getRun(childRun.id).blindPending, true);
    assert.equal(env.store.getRun(retRun.id).preview, null);
    assert.equal(env.store.getRun(retRun.id).blindPending, true);

    // internal_gather 显式放行原文
    assert.equal(env.store.posts.getPostById(childReply.id, { viewer: 'internal_gather' }).payload.body, 'SECRET_CHILD_REPLY');
    assert.equal(env.store.posts.listPostsByCase(caseId, { viewer: 'internal_gather' }).find((p) => p.id === askPost.id).payload.question, 'SECRET_ASK_QUESTION');
    assert.equal(env.store.posts.listRepliesForSolicit(askPost.id, { viewer: 'internal_gather' })[0].payload.body, 'SECRET_CHILD_REPLY');

    // 齐卷 broadcast 后全部公开
    env.store.posts.appendBroadcast({ caseId, segment: 1, refPostId: qPost.id, payload: { summary: '齐卷' } });
    assert.equal(env.store.posts.getPostById(childReply.id).payload.body, 'SECRET_CHILD_REPLY');
    assert.equal(env.store.getRun(childRun.id).preview, 'SECRET_CHILD_PREVIEW');
    assert.equal(env.store.getRun(retRun.id).preview, 'SECRET_RETURN_PREVIEW');
  } finally {
    env.cleanup();
  }
});

test('10. Fix Pass 1 Store 回归（P1-2/P1-3/P1-7）：binding提取排他键、轮内ask(parentRunId)盲审遮罩、迟答不改current_v与保护未公开Q', () => {
  const env = makeEnv({ instanceId: 'inst-fp1' });
  try {
    // P1-2: applyRunEvent('bound') 自动从 event.binding 提取 threadId/hermesHome 并同步写 runs 与 members_json，检查跨未关闭 Case 互斥
    const cBind1 = env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-fp1-bind-1',
        template: 'consult',
        projectPath: env.projRoot,
        brief: '动态提取 binding 排他键',
        members: [{ id: 'h1', profile: 'custom-hermes', adapter: 'hermes-acp' }],
      },
      project: { projectId: 'p1', root: env.projRoot },
      initialRuns: [],
    });
    const qBind1 = env.store.posts.appendSolicit({ caseId: cBind1.receipt.caseId, segment: 1, toMembers: ['h1'], payload: {} });
    const runBind1 = env.store.reserveRuns({
      caseId: cBind1.receipt.caseId,
      triggerPostId: qBind1.id,
      runs: [{ memberId: 'h1' }],
    }).runs[0];
    const hermesHomeDir = path.join(env.tmpDir, 'hermes-home-1');
    env.store.applyRunEvent({
      runId: runBind1.id,
      instanceId: 'inst-fp1',
      event: { type: 'bound', binding: { threadId: 'thr-auto-key-1', hermesHome: hermesHomeDir } },
    });
    const syncedRun = env.store.getRun(runBind1.id);
    assert.equal(syncedRun.sessionKey, 'codex-thread:thr-auto-key-1');
    assert.ok(syncedRun.memoryKey && syncedRun.memoryKey.startsWith('hermes-home:'));
    const syncedMember = env.store.getCase(cBind1.receipt.caseId, { viewer: 'internal_gather' }).members[0];
    assert.equal(syncedMember.sessionKey, 'codex-thread:thr-auto-key-1');
    assert.equal(syncedMember.memoryKey, syncedRun.memoryKey);
    const extMember = env.store.getCase(cBind1.receipt.caseId).members[0];
    assert.equal(extMember.sessionKey, undefined);
    assert.equal(extMember.memoryKey, undefined);
    // 另一未关闭 Case 绑定同一 threadId 必返 BUSY
    const cBind2 = env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-fp1-bind-2',
        template: 'consult',
        projectPath: env.projRoot,
        brief: '冲突 binding 键',
        members: [{ id: 'h2', profile: 'gpt-expert' }],
      },
      project: { projectId: 'p1', root: env.projRoot },
      initialRuns: [],
    });
    const qBind2 = env.store.posts.appendSolicit({ caseId: cBind2.receipt.caseId, segment: 1, toMembers: ['h2'], payload: {} });
    const runBind2 = env.store.reserveRuns({
      caseId: cBind2.receipt.caseId,
      triggerPostId: qBind2.id,
      runs: [{ memberId: 'h2' }],
    }).runs[0];
    assert.throws(
      () => env.store.applyRunEvent({
        runId: runBind2.id,
        instanceId: 'inst-fp1',
        event: { type: 'bound', binding: { threadId: 'thr-auto-key-1' } },
      }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.BUSY,
    );

    // P1-3: 轮内 ask（source_run_id IS NULL + payload.parentRunId）纳入盲审传递闭包，且 >100 帖后 blindReviewPending 仍为 true
    const cInline = env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-fp1-inline-mask',
        template: 'review_loop',
        projectPath: env.projRoot,
        brief: '轮内 ask 盲审遮罩与超过 100 帖',
        members: [
          { id: 'r1', role: 'reviewer', profile: 'worker' },
          { id: 'helper', role: 'advisor', profile: 'worker' },
        ],
      },
      project: { projectId: 'p1', root: env.projRoot },
      initialRuns: [],
    });
    const blindQ = env.store.posts.appendSolicit({
      caseId: cInline.receipt.caseId,
      segment: 1,
      toMembers: ['r1'],
      payload: { independentReview: true },
    });
    const r1Run = env.store.reserveRuns({
      caseId: cInline.receipt.caseId,
      triggerPostId: blindQ.id,
      runs: [{ memberId: 'r1', purpose: 'review', access: 'read' }],
    }).runs[0];
    const inlineAsk = env.store.posts.appendRunPost({
      caseId: cInline.receipt.caseId,
      segment: 1,
      kind: 'ask',
      fromMember: 'r1',
      toMembers: ['helper'],
      refPostId: blindQ.id,
      sourceRunId: null,
      payload: { inline: true, parentRunId: r1Run.id, question: 'INLINE_BLIND_SECRET' },
    }).post;
    const inlineChildRun = env.store.reserveRuns({
      caseId: cInline.receipt.caseId,
      triggerPostId: inlineAsk.id,
      runs: [{ memberId: 'helper', purpose: 'research', access: 'read' }],
    }).runs[0];
    const inlineReply = env.store.settleRun({
      runId: inlineChildRun.id,
      instanceId: 'inst-fp1',
      status: 'completed',
      result: { preview: 'INLINE_CHILD_SECRET_PREVIEW' },
      replyPost: { fromMember: 'helper', refPostId: inlineAsk.id, payload: { body: 'INLINE_CHILD_SECRET_BODY' } },
    }).post;
    // 插入 105 条普通帖突破默认 100 帖分页
    for (let i = 0; i < 105; i += 1) {
      env.store.posts.appendSolicit({
        caseId: cInline.receipt.caseId,
        segment: 1,
        toMembers: ['helper'],
        payload: { returnFromAsk: inlineAsk.id, text: `filler-${i}` },
      });
    }
    const cInlineView = env.store.getCase(cInline.receipt.caseId);
    assert.equal(cInlineView.blindReviewPending, true, '超过 100 帖后 blindReviewPending 仍必须为 true');
    assert.equal(cInlineView.currentQ, blindQ.id, 'returnFromAsk 不得覆盖未公开盲审 current_q');
    assert.equal(env.store.posts.getPostById(inlineAsk.id).hidden, true);
    assert.equal(env.store.posts.getPostById(inlineReply.id).hidden, true);
    assert.equal(env.store.getRun(inlineChildRun.id).blindPending, true);
    assert.equal(env.store.getRun(inlineChildRun.id).preview, null);

    // P1-7: 迟到 delivery 不改写已 paused/closed/旧段 cases.current_v
    const cLateV = env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-fp1-late-v',
        template: 'consult',
        projectPath: env.projRoot,
        brief: '迟到交付不覆盖 current_v',
        members: [{ id: 'a1', profile: 'worker' }],
      },
      project: { projectId: 'p1', root: env.projRoot },
      initialRuns: [],
    });
    const qLate = env.store.posts.appendSolicit({ caseId: cLateV.receipt.caseId, segment: 1, toMembers: ['a1'], payload: {} });
    const runLate = env.store.reserveRuns({
      caseId: cLateV.receipt.caseId,
      segment: 1,
      triggerPostId: qLate.id,
      runs: [{ memberId: 'a1' }],
    }).runs[0];
    const pLate = env.store.controlCase({
      input: { action: 'pause', requestId: 'rq-fp1-late-pause', caseId: cLateV.receipt.caseId, expectedRevision: 1 },
    });
    const rLate = env.store.controlCase({
      input: { action: 'resume', requestId: 'rq-fp1-late-res', caseId: cLateV.receipt.caseId, expectedRevision: pLate.receipt.revision, next: 'continue' },
    });
    assert.equal(rLate.receipt.segment, 2);
    const lateDeliv = env.store.settleRun({
      runId: runLate.id,
      instanceId: 'inst-fp1',
      status: 'completed',
      deliveryPost: { payload: { summary: '旧段迟答归档' } },
    });
    assert.equal(lateDeliv.postCreated, true);
    assert.equal(env.store.getCase(cLateV.receipt.caseId).currentV, null, '旧段迟答只归档不得覆盖 current_v');
  } finally {
    env.cleanup();
  }
});

test('11. Fix Pass 3 Store 回归（R2/P1-2/P1-7/P1-10）：外部投影剥离动态排他键、reserve_keys 等价互斥、保护盲审 Q 与原子预占 stop requestId', () => {
  const env = makeEnv({ instanceId: 'inst-fp3' });
  try {
    // R2：未公开盲审期间 getCase / listCases / listBoard / getBoardDetail 外部投影不得泄漏 sessionKey / memoryKey / threadId
    const cR2 = env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-fp3-r2',
        template: 'review_loop',
        projectPath: env.projRoot,
        brief: '盲审成员键剥离',
        members: [
          { id: 'r1', role: 'reviewer', profile: 'gpt-expert' },
          { id: 'r2', role: 'reviewer', profile: 'worker' },
        ],
      },
      project: { projectId: 'p1', root: env.projRoot },
      initialRuns: [],
    });
    const qBlind = env.store.posts.appendSolicit({
      caseId: cR2.receipt.caseId,
      segment: 1,
      toMembers: ['r1', 'r2'],
      payload: { independentReview: true },
    });
    const rsvBlind = env.store.reserveRuns({
      caseId: cR2.receipt.caseId,
      triggerPostId: qBlind.id,
      runs: [{ memberId: 'r1', purpose: 'review', access: 'read' }],
    });
    env.store.applyRunEvent({
      runId: rsvBlind.runs[0].id,
      instanceId: 'inst-fp3',
      event: { type: 'bound', binding: { threadId: 'thr-blind-secret-xyz' }, memoryKey: 'hermes:case:secret-xyz' },
    });
    // 内部视图保留排他键用于互斥
    const internalMember = env.store.getCase(cR2.receipt.caseId, { viewer: 'internal_gather' }).members[0];
    assert.equal(internalMember.sessionKey, 'codex-thread:thr-blind-secret-xyz');
    assert.equal(internalMember.memoryKey, 'hermes:case:secret-xyz');
    // 全部外部视图绝不泄漏
    for (const viewObj of [
      env.store.getCase(cR2.receipt.caseId),
      env.store.listCases().cases.find((c) => c.id === cR2.receipt.caseId),
      env.store.listBoard().cases.find((c) => c.id === cR2.receipt.caseId),
      env.store.getBoardDetail({ caseId: cR2.receipt.caseId }),
    ]) {
      const json = JSON.stringify(viewObj);
      assert.equal(json.includes('thr-blind-secret-xyz'), false);
      assert.equal(json.includes('hermes:case:secret-xyz'), false);
      assert.equal(viewObj.members[0].sessionKey, undefined);
      assert.equal(viewObj.members[0].memoryKey, undefined);
    }

    // P1-2：reserve_keys 不改 send_state，且 codex-thread:<id> 与 <id> 互认互斥
    const cP12A = env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-fp3-p12-a',
        template: 'single',
        projectPath: env.projRoot,
        brief: '预登记排他键 A',
        members: [{ id: 'g1', profile: 'gpt-expert' }],
      },
      project: { projectId: 'p1', root: env.projRoot },
    });
    env.store.applyRunEvent({
      runId: cP12A.receipt.runId,
      instanceId: 'inst-fp3',
      event: { type: 'reserve_keys', sessionKey: 'codex-thread:thr-pre-1', memoryKey: 'hermes:project:proj-pre-1' },
    });
    const runPreA = env.store.getRun(cP12A.receipt.runId);
    assert.equal(runPreA.sendState, 'none');
    assert.equal(runPreA.sessionKey, 'codex-thread:thr-pre-1');
    // 后续 bound 回报裸 threadId 保留规范前缀
    env.store.applyRunEvent({
      runId: cP12A.receipt.runId,
      instanceId: 'inst-fp3',
      event: { type: 'bound', binding: { threadId: 'thr-pre-1' } },
    });
    assert.equal(env.store.getRun(cP12A.receipt.runId).sessionKey, 'codex-thread:thr-pre-1');
    // 另一未关闭 Case 绑定裸 thr-pre-1 必须 BUSY
    const cP12B = env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-fp3-p12-b',
        template: 'single',
        projectPath: env.projRoot,
        brief: '冲突 B',
        members: [{ id: 'g2', profile: 'gpt-expert' }],
      },
      project: { projectId: 'p1', root: env.projRoot },
    });
    assert.throws(
      () => env.store.applyRunEvent({
        runId: cP12B.receipt.runId,
        instanceId: 'inst-fp3',
        event: { type: 'reserve_keys', sessionKey: 'thr-pre-1' },
      }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.BUSY,
    );

    // P1-7：存在未公开盲审 Q 时拒绝 resume(next='review') 且不递增段号/版本，appendSolicit 亦不覆盖 current_q
    const pausedR2 = env.store.controlCase({
      input: { action: 'pause', requestId: 'rq-fp3-p17-pause', caseId: cR2.receipt.caseId, expectedRevision: 1 },
    });
    assert.throws(
      () => env.store.controlCase({
        input: { action: 'resume', requestId: 'rq-fp3-p17-res', caseId: cR2.receipt.caseId, expectedRevision: pausedR2.receipt.revision, next: 'review' },
      }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.STALE_CONTROL,
    );
    const afterRefused = env.store.getCase(cR2.receipt.caseId);
    assert.equal(afterRefused.state, 'waiting');
    assert.equal(afterRefused.segment, 1);
    assert.equal(afterRefused.revision, pausedR2.receipt.revision);
    assert.equal(afterRefused.currentQ, qBlind.id);
    env.store.posts.appendSolicit({
      caseId: cR2.receipt.caseId,
      segment: 1,
      toMembers: ['r2'],
      payload: { independentReview: true },
    });
    assert.equal(env.store.getCase(cR2.receipt.caseId).currentQ, qBlind.id);

    // P1-10：reserveStopControl 校验失败不留脏记录；预占后并发 dispatch 复用 requestId 必返 REQUEST_CONFLICT；finalizeStopControl 原地定稿
    assert.throws(
      () => env.store.reserveStopControl({ input: { requestId: 'rq-fp3-stop-bad', caseId: 'case-missing' } }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.NOT_FOUND,
    );
    assert.equal(env.store.getRequest('rq-fp3-stop-bad'), null);

    const rsvStop = env.store.reserveStopControl({
      actor: { subject: 'board' },
      input: { requestId: 'rq-fp3-stop-ok', caseId: cP12B.receipt.caseId, expectedRevision: 1 },
    });
    assert.equal(rsvStop.replayed, false);
    assert.equal(rsvStop.pending, true);
    assert.equal(env.store.getRequest('rq-fp3-stop-ok').receipt.pending, true);
    assert.throws(
      () => env.store.startCase({
        input: {
          action: 'start',
          requestId: 'rq-fp3-stop-ok',
          template: 'single',
          projectPath: env.projRoot,
          brief: '抢占 stop requestId',
          members: [{ id: 'x', profile: 'worker' }],
        },
        project: { projectId: 'p1', root: env.projRoot },
      }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.REQUEST_CONFLICT,
    );
    const fin = env.store.finalizeStopControl({
      requestId: 'rq-fp3-stop-ok',
      receipt: { requestId: 'rq-fp3-stop-ok', caseId: cP12B.receipt.caseId, state: 'waiting', revision: 2, segment: 1, stoppedRunIds: [], unresolvedRunIds: [] },
    });
    assert.equal(fin.alreadyFinalized, false);
    assert.equal(fin.receipt.pending, undefined);
    assert.equal(fin.receipt.state, 'waiting');
    const replayStop = env.store.reserveStopControl({
      input: { requestId: 'rq-fp3-stop-ok', caseId: cP12B.receipt.caseId, expectedRevision: 1 },
    });
    assert.equal(replayStop.replayed, true);
    assert.equal(replayStop.pending, false);
    assert.equal(replayStop.receipt.state, 'waiting');
  } finally {
    env.cleanup();
  }
});

test('12. 收口回归（P1-11/N2/N6）：preStartBlocked 退款边界、盲审三态放行失败重审且封存旧卷、recover 收口 pending stop 控制帖', () => {
  const env = makeEnv({ instanceId: 'inst-final-1' });
  try {
    // --- P1-11: 表驱动 preStartBlocked 退款边界（none/bound + preStartBlocked 退款，unknown / 未标记禁退） ---
    const refundMatrix = [
      { key: 'none-psb', sendState: 'none', status: 'blocked', preStartBlocked: true, expectedRemaining: 3, isWrite: true, expectWriteReleased: true },
      { key: 'bound-psb', sendState: 'bound', status: 'blocked', preStartBlocked: true, expectedRemaining: 3, isWrite: false, expectWriteReleased: false },
      { key: 'bound-nopsb', sendState: 'bound', status: 'blocked', preStartBlocked: false, expectedRemaining: 2, isWrite: false, expectWriteReleased: false },
      { key: 'unknown-norefund', sendState: 'none', status: 'unknown', preStartBlocked: false, expectedRemaining: 2, isWrite: true, expectWriteReleased: false },
    ];
    for (const row of refundMatrix) {
      const cRow = env.store.startCase({
        input: {
          action: 'start',
          requestId: `rq-fin-${row.key}`,
          template: 'single',
          maxRuns: 3,
          projectPath: env.projRoot,
          brief: `退款矩阵 ${row.key}`,
          members: [{ id: 'm1', profile: row.sendState === 'bound' ? 'gpt-expert' : 'worker' }],
        },
        project: { projectId: 'p1', root: env.projRoot },
      });
      assert.equal(env.store.getCase(cRow.receipt.caseId).remainingRuns, 2);
      if (row.sendState === 'bound') {
        env.store.applyRunEvent({
          runId: cRow.receipt.runId,
          instanceId: 'inst-final-1',
          event: { type: 'bound', binding: { threadId: `thr-fin-${row.key}` } },
        });
        assert.equal(env.store.getRun(cRow.receipt.runId).sendState, 'bound');
      }
      const settledRow = env.store.settleRun({
        runId: cRow.receipt.runId,
        instanceId: 'inst-final-1',
        status: row.status,
        reason: row.status === 'unknown' ? 'process_still_alive' : 'busy',
        preStartBlocked: row.preStartBlocked,
      });
      assert.equal(env.store.getCase(cRow.receipt.caseId).remainingRuns, row.expectedRemaining, row.key);
      assert.equal(settledRow.releasedWorkspaceWrite, row.expectWriteReleased, row.key);
      const needsRelease = row.isWrite && !row.expectWriteReleased;
      if (needsRelease) {
        assert.equal(env.store.getCase(cRow.receipt.caseId).workspaces[0].writerRunId, cRow.receipt.runId, 'unknown 不得释写锁');
        // 清理写占位避免影响后续用例
        env.store.controlCase({
          input: { action: 'release', requestId: `rq-rel-${row.key}`, caseId: cRow.receipt.caseId, expectedRevision: 1, runId: cRow.receipt.runId, confirmedStopped: true },
        });
      }
      env.store.controlCase({
        input: { action: 'close', requestId: `rq-cls-${row.key}`, caseId: cRow.receipt.caseId, expectedRevision: needsRelease ? 2 : 1 },
      });
    }

    // --- N2: 盲审三态（in_flight / ready_to_publish 阻止，failed_incomplete 允许显式重审且旧卷永久封存） ---
    const cN2 = env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-fin-n2',
        template: 'review_loop',
        maxRuns: 6,
        projectPath: env.projRoot,
        brief: '盲审三态测试',
        members: [
          { id: 'author', role: 'author', profile: 'worker' },
          { id: 'r1', role: 'reviewer', profile: 'worker' },
          { id: 'r2', role: 'reviewer', profile: 'gpt-expert' },
        ],
      },
      project: { projectId: 'p1', root: env.projRoot },
      initialRuns: [],
    });
    const q1 = env.store.posts.appendSolicit({
      caseId: cN2.receipt.caseId,
      segment: 1,
      toMembers: ['r1', 'r2'],
      payload: { independentReview: true, phase: 'review' },
    });
    const rsvQ1 = env.store.reserveRuns({
      caseId: cN2.receipt.caseId,
      segment: 1,
      triggerPostId: q1.id,
      runs: [
        { memberId: 'r1', purpose: 'review', access: 'read' },
        { memberId: 'r2', purpose: 'review', access: 'read' },
      ],
      instanceId: 'inst-final-1',
    });
    // r1 完成答卷，r2 仍在途 -> in_flight 阻断 resume(next='review')
    env.store.settleRun({
      runId: rsvQ1.runs[0].id,
      instanceId: 'inst-final-1',
      status: 'completed',
      result: { preview: 'OLD_Q1_SECRET_REPLY' },
      replyPost: { fromMember: 'r1', refPostId: q1.id, payload: { text: 'OLD_Q1_SECRET_REPLY' } },
    });
    const p1 = env.store.controlCase({
      input: { action: 'pause', requestId: 'rq-n2-p1', caseId: cN2.receipt.caseId, expectedRevision: 1 },
    });
    assert.throws(
      () => env.store.controlCase({
        input: { action: 'resume', requestId: 'rq-n2-r-blk1', caseId: cN2.receipt.caseId, expectedRevision: p1.receipt.revision, next: 'review' },
      }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.STALE_CONTROL,
    );
    // r2 也写回答卷但未广播 -> ready_to_publish 仍阻断 resume(next='review')
    const cN2Ready = env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-fin-n2-ready',
        template: 'review_loop',
        maxRuns: 6,
        projectPath: env.projRoot,
        brief: '齐卷待公开阻断测试',
        members: [
          { id: 'author', role: 'author', profile: 'worker' },
          { id: 'r1', role: 'reviewer', profile: 'worker' },
        ],
      },
      project: { projectId: 'p1', root: env.projRoot },
      initialRuns: [],
    });
    const qReady = env.store.posts.appendSolicit({
      caseId: cN2Ready.receipt.caseId,
      segment: 1,
      toMembers: ['r1'],
      payload: { independentReview: true, phase: 'review' },
    });
    const rsvReady = env.store.reserveRuns({
      caseId: cN2Ready.receipt.caseId,
      segment: 1,
      triggerPostId: qReady.id,
      runs: [{ memberId: 'r1', purpose: 'review', access: 'read' }],
      instanceId: 'inst-final-1',
    });
    env.store.settleRun({
      runId: rsvReady.runs[0].id,
      instanceId: 'inst-final-1',
      status: 'completed',
      replyPost: { fromMember: 'r1', refPostId: qReady.id, payload: { text: 'READY_SECRET' } },
    });
    const pReady = env.store.controlCase({
      input: { action: 'pause', requestId: 'rq-n2-p-ready', caseId: cN2Ready.receipt.caseId, expectedRevision: 1 },
    });
    assert.throws(
      () => env.store.controlCase({
        input: { action: 'resume', requestId: 'rq-n2-r-blk2', caseId: cN2Ready.receipt.caseId, expectedRevision: pReady.receipt.revision, next: 'review' },
      }),
      (e) => e instanceof ContractError && e.code === ERROR_CODES.STALE_CONTROL,
    );
    // 将 cN2 的 r2 终结为 failed（缺必答卷且全部终态 -> failed_incomplete）-> 允许显式 resume(next='review')
    env.store.settleRun({
      runId: rsvQ1.runs[1].id,
      instanceId: 'inst-final-1',
      status: 'failed',
      reason: 'reviewer_crash',
    });
    const resN2 = env.store.controlCase({
      input: { action: 'resume', requestId: 'rq-n2-r-ok', caseId: cN2.receipt.caseId, expectedRevision: p1.receipt.revision, next: 'review' },
    });
    assert.equal(resN2.case.state, 'running');
    assert.equal(resN2.case.segment, 2);
    const q2 = env.store.posts.appendSolicit({
      caseId: cN2.receipt.caseId,
      segment: 2,
      toMembers: ['r1', 'r2'],
      payload: { independentReview: true, phase: 'review' },
    });
    assert.equal(env.store.getCase(cN2.receipt.caseId).currentQ, q2.id, '失败盲审显式重审后 current_q 应推进至新 Q2');
    // 即使 Q2 后续广播公开，Q1 旧答卷仍永久封存
    env.store.posts.appendReply({ caseId: cN2.receipt.caseId, segment: 2, fromMember: 'r1', refPostId: q2.id, payload: { text: 'Q2_PUBLIC_R1' } });
    env.store.posts.appendReply({ caseId: cN2.receipt.caseId, segment: 2, fromMember: 'r2', refPostId: q2.id, payload: { text: 'Q2_PUBLIC_R2' } });
    env.store.posts.appendBroadcast({ caseId: cN2.receipt.caseId, segment: 2, refPostId: q2.id, payload: { kind: 'gather' } });
    const extCaseAfterQ2 = env.store.getCase(cN2.receipt.caseId, { viewer: 'external' });
    const oldReply = extCaseAfterQ2.posts.find((p) => p.kind === 'reply' && p.refPostId === q1.id);
    assert.equal(oldReply.hidden, true, '旧 Q1 未广播答卷须永久保持封存');
    assert.equal(oldReply.blindPending, true);
    assert.equal(oldReply.payload.text, undefined);
    const newReply = extCaseAfterQ2.posts.find((p) => p.kind === 'reply' && p.refPostId === q2.id && p.fromMember === 'r1');
    assert.equal(newReply.payload.text, 'Q2_PUBLIC_R1');

    // --- N6: recover() 原地收口旧实例遗留的 pending: true 停止预占控制帖 ---
    env.store.reserveStopControl({
      actor: { subject: 'board' },
      input: { requestId: 'rq-n6-stop-case', caseId: cN2Ready.receipt.caseId, expectedRevision: pReady.receipt.revision },
    });
    env.store.reserveStopControl({
      actor: { subject: 'board' },
      input: { requestId: 'rq-n6-stop-run', runId: rsvReady.runs[0].id },
    });
    const rec = env.store.recover({ instanceId: 'inst-final-2' });
    assert.equal(rec.recoveredStopCount, 2);
    assert.ok(rec.recoveredStopRequestIds.includes('rq-n6-stop-case'));
    assert.ok(rec.recoveredStopRequestIds.includes('rq-n6-stop-run'));

    const recCaseStop = env.store.getRequest('rq-n6-stop-case').receipt;
    assert.equal(recCaseStop.ok, true);
    assert.equal(recCaseStop.pending, false);
    assert.equal(recCaseStop.recovered, true);
    assert.equal(recCaseStop.status, 'unknown');
    assert.equal(recCaseStop.reason, 'sidecar_restarted_during_stop');
    assert.equal(recCaseStop.unresolved, true);
    assert.equal(recCaseStop.target, 'case');
    assert.equal(recCaseStop.requestId, 'rq-n6-stop-case');

    const recRunStop = env.store.getRequest('rq-n6-stop-run').receipt;
    assert.equal(recRunStop.ok, true);
    assert.equal(recRunStop.pending, false);
    assert.equal(recRunStop.recovered, true);
    assert.equal(recRunStop.status, 'unknown');
    assert.equal(recRunStop.reason, 'sidecar_restarted_during_stop');
    assert.equal(recRunStop.unresolved, true);
    assert.equal(recRunStop.target, 'run');
    assert.equal(recRunStop.runId, rsvReady.runs[0].id);

    // 重放同号 stop 直接幂等返回终态 unknown 回执，不卡在 pending: true
    const replayN6 = env.store.reserveStopControl({
      input: { requestId: 'rq-n6-stop-run', runId: rsvReady.runs[0].id },
    });
    assert.equal(replayN6.replayed, true);
    assert.equal(replayN6.pending, false);
    assert.equal(replayN6.receipt.status, 'unknown');
  } finally {
    env.cleanup();
  }
});

test('13. 终审 P1-1 回归：Codex 成员裸 sessionKey 与 codex-thread:<id> 双向互斥且兼容未迁移旧库裸行', () => {
  const env = makeEnv({ instanceId: 'inst-p1-sess' });
  try {
    // 1) 正向：case.start 成员传入裸 sessionKey -> 自动规范为 codex-thread:<id>，阻断后续 dispatch(threadId)
    const cBare = env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-bare-start-1',
        template: 'consult',
        maxRuns: 3,
        projectPath: env.projRoot,
        brief: '裸 sessionKey 规范化',
        members: [{ id: 'g1', profile: 'gpt-expert', sessionKey: 'thr-bare-1' }],
      },
      project: { projectId: 'p1', root: env.projRoot },
      initialRuns: [],
    });
    const internalBare = env.store.getCase(cBare.receipt.caseId, { viewer: 'internal_gather' });
    assert.equal(internalBare.members[0].sessionKey, 'codex-thread:thr-bare-1');
    assert.throws(
      () =>
        env.store.startCase({
          input: {
            requestId: 'rq-bare-dispatch-1',
            profile: 'gpt-expert',
            threadId: 'thr-bare-1',
            projectPath: env.projRoot,
            prompt: '同线程冲突',
          },
          project: { projectId: 'p1', root: env.projRoot },
        }),
      (err) => err?.code === ERROR_CODES.BUSY,
    );

    // 2) 反向：dispatch(threadId) 在先 -> 阻断后续 case.start 传入裸 sessionKey
    env.store.startCase({
      input: {
        requestId: 'rq-bare-dispatch-2',
        profile: 'gpt-expert',
        threadId: 'thr-bare-2',
        projectPath: env.projRoot,
        prompt: '先占规范线程',
      },
      project: { projectId: 'p1', root: env.projRoot },
    });
    assert.throws(
      () =>
        env.store.startCase({
          input: {
            action: 'start',
            requestId: 'rq-bare-start-2',
            template: 'consult',
            maxRuns: 3,
            projectPath: env.projRoot,
            brief: '裸 sessionKey 反向冲突',
            members: [{ id: 'g1', profile: 'gpt-expert', sessionKey: 'thr-bare-2' }],
          },
          project: { projectId: 'p1', root: env.projRoot },
          initialRuns: [],
        }),
      (err) => err?.code === ERROR_CODES.BUSY,
    );

    // 3) 兼容既有未迁移 SCHEMA_VERSION=5 库中裸 threadId 行（runs.session_key 与 members_json）
    const cLegacy = env.store.startCase({
      input: {
        requestId: 'rq-bare-legacy-1',
        profile: 'gpt-expert',
        threadId: 'thr-legacy-db',
        projectPath: env.projRoot,
        prompt: '模拟旧库裸行',
      },
      project: { projectId: 'p1', root: env.projRoot },
    });
    const rawDb = new DatabaseSync(env.dbPath);
    try {
      const rawMembers = JSON.parse(
        rawDb.prepare('SELECT members_json FROM cases WHERE id = ?').get(cLegacy.receipt.caseId).members_json,
      );
      rawMembers[0].sessionKey = 'thr-legacy-db';
      rawDb.prepare('UPDATE cases SET members_json = ? WHERE id = ?').run(JSON.stringify(rawMembers), cLegacy.receipt.caseId);
      rawDb.prepare('UPDATE runs SET session_key = ? WHERE id = ?').run('thr-legacy-db', cLegacy.receipt.runId);
    } finally {
      rawDb.close();
    }
    assert.throws(
      () =>
        env.store.startCase({
          input: {
            requestId: 'rq-bare-legacy-2',
            profile: 'gpt-expert',
            threadId: 'thr-legacy-db',
            projectPath: env.projRoot,
            prompt: '新派发须被旧裸行拦停',
          },
          project: { projectId: 'p1', root: env.projRoot },
        }),
      (err) => err?.code === ERROR_CODES.BUSY,
    );

    // 4) applyRunEvent(bound) 遇旧裸行收敛至规范前缀 codex-thread:<id>
    env.store.applyRunEvent({
      runId: cLegacy.receipt.runId,
      instanceId: 'inst-p1-sess',
      event: { type: 'bound', binding: { threadId: 'thr-legacy-db' } },
    });
    assert.equal(env.store.getRun(cLegacy.receipt.runId).sessionKey, 'codex-thread:thr-legacy-db');
  } finally {
    env.cleanup();
  }
});

test('14. Batch 3 P0-5：reserveRuns({ triggerPost }) 单事务原子化回滚（零孤儿帖/零 current_q 污染/零误占幂等位）', () => {
  const env = makeEnv({ instanceId: 'inst-b3-atomic' });
  try {
    // 14a) 盲审 solicit + 预算不足整事务回滚
    const cBlind = env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-b3-blind-1',
        template: 'consult',
        maxRuns: 1,
        projectPath: env.projRoot,
        brief: '盲审单事务回滚',
        members: [
          { id: 'r1', profile: 'worker', purpose: 'review', access: 'read' },
          { id: 'r2', profile: 'worker', purpose: 'review', access: 'read' },
        ],
      },
      project: { projectId: 'p1', root: env.projRoot },
      initialRuns: [],
    });
    const blindCaseId = cBlind.receipt.caseId;
    const beforeBlind = env.store.getCase(blindCaseId, { viewer: 'internal_gather' });
    assert.throws(
      () =>
        env.store.reserveRuns({
          caseId: blindCaseId,
          segment: 1,
          expectedCaseState: 'running',
          expectedSegment: 1,
          triggerPost: {
            kind: 'solicit',
            fromMember: null,
            toMembers: ['r1', 'r2'],
            payload: { independentReview: true, phase: 'review' },
          },
          runs: [
            { memberId: 'r1', purpose: 'review', access: 'read', adapter: 'agy-acp' },
            { memberId: 'r2', purpose: 'review', access: 'read', adapter: 'agy-acp' },
          ],
          instanceId: 'inst-b3-atomic',
        }),
      (err) => err?.code === ERROR_CODES.INVALID_INPUT && err?.details?.reason === 'budget_exhausted',
    );
    const afterBlindFail = env.store.getCase(blindCaseId, { viewer: 'internal_gather' });
    assert.equal(afterBlindFail.currentQ, beforeBlind.currentQ);
    assert.equal(afterBlindFail.blindReviewPending, false);
    assert.equal(afterBlindFail.remainingRuns, 1);
    assert.equal(afterBlindFail.posts.filter((p) => p.kind === 'solicit').length, 0);
    assert.equal(afterBlindFail.runs.length, 0);

    // 14b) ask + returnHoldCount 因 BUSY 回滚不误占 (source_run_id, kind) 幂等位，重试成功后再重复报 duplicate_action
    const cPeer = env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-b3-peer-1',
        template: 'consult',
        maxRuns: 4,
        projectPath: env.projRoot,
        brief: 'ask 单事务回滚',
        members: [
          { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['m2'] },
          { id: 'm2', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
      project: { projectId: 'p1', root: env.projRoot },
      initialRuns: [],
    });
    const peerCaseId = cPeer.receipt.caseId;
    const initSolicit = env.store.posts.appendSolicit({
      caseId: peerCaseId,
      segment: 1,
      toMembers: ['m1'],
      payload: { phase: 'consult' },
    });
    const m1Run = env.store.reserveRuns({
      caseId: peerCaseId,
      segment: 1,
      triggerPostId: initSolicit.id,
      runs: [{ memberId: 'm1', purpose: 'research', access: 'read', adapter: 'agy-acp', sessionKey: 'sess-b3-hold' }],
      instanceId: 'inst-b3-atomic',
    }).runs[0];
    const origRunInput = { phase: 'ask_reply', inline: false, question: 'q?' };
    const runSpecs = [{ memberId: 'm2', purpose: 'research', access: 'read', adapter: 'agy-acp', sessionKey: 'sess-b3-hold', input: origRunInput }];
    assert.throws(
      () =>
        env.store.reserveRuns({
          caseId: peerCaseId,
          segment: 1,
          expectedCaseState: 'running',
          expectedSegment: 1,
          triggerPost: {
            kind: 'ask',
            fromMember: 'm1',
            toMembers: ['m2'],
            refPostId: initSolicit.id,
            sourceRunId: m1Run.id,
            inputPostIdField: 'askPostId',
            payload: { inline: false, question: 'q?' },
          },
          runs: runSpecs,
          instanceId: 'inst-b3-atomic',
          returnHoldCount: 1,
        }),
      (err) => err?.code === ERROR_CODES.BUSY && err?.details?.reason === 'session_key_busy',
    );
    const afterAskFail = env.store.getCase(peerCaseId, { viewer: 'internal_gather' });
    assert.equal(afterAskFail.posts.filter((p) => p.kind === 'ask').length, 0);
    assert.equal(afterAskFail.remainingRuns, 3);
    assert.deepEqual(afterAskFail.returnHolds, {});
    assert.equal(Object.hasOwn(origRunInput, 'askPostId'), false, '失败不应污染调用方 runSpecs.input');

    // 换用空闲 sessionKey 以同一 sourceRunId 重试应成功（零误报 duplicate_action）
    const okAsk = env.store.reserveRuns({
      caseId: peerCaseId,
      segment: 1,
      expectedCaseState: 'running',
      expectedSegment: 1,
      triggerPost: {
        kind: 'ask',
        fromMember: 'm1',
        toMembers: ['m2'],
        refPostId: initSolicit.id,
        sourceRunId: m1Run.id,
        inputPostIdField: 'askPostId',
        payload: { inline: false, question: 'q?' },
      },
      runs: [{ memberId: 'm2', purpose: 'research', access: 'read', adapter: 'agy-acp', sessionKey: 'sess-b3-free', input: { phase: 'ask_reply' } }],
      instanceId: 'inst-b3-atomic',
      returnHoldCount: 1,
    });
    assert.equal(okAsk.triggerPost.kind, 'ask');
    assert.equal(okAsk.runs[0].triggerPostId, okAsk.triggerPost.id);
    assert.equal(okAsk.runs[0].input.askPostId, okAsk.triggerPost.id);
    assert.equal(okAsk.returnHolds[String(okAsk.triggerPost.id)], 1);
    assert.equal(okAsk.remainingRuns, 1);

    // 真正重复提交相同 (source_run_id, 'ask') 须明确拒绝 duplicate_action
    assert.throws(
      () =>
        env.store.reserveRuns({
          caseId: peerCaseId,
          segment: 1,
          triggerPost: {
            kind: 'ask',
            fromMember: 'm1',
            toMembers: ['m2'],
            refPostId: initSolicit.id,
            sourceRunId: m1Run.id,
            inputPostIdField: 'askPostId',
            payload: { inline: false, question: 'q?' },
          },
          runs: [{ memberId: 'm2', purpose: 'research', access: 'read', adapter: 'agy-acp', input: { phase: 'ask_reply' } }],
          instanceId: 'inst-b3-atomic',
          returnHoldCount: 1,
        }),
      (err) => err?.code === ERROR_CODES.REQUEST_CONFLICT && err?.details?.reason === 'duplicate_action',
    );

    // 14c) handover 因 STALE_CONTROL 回滚不落孤儿 handover 帖
    const cPaused = env.store.getCase(peerCaseId, { viewer: 'internal_gather' });
    env.store.controlCase({
      input: { action: 'pause', requestId: 'rq-b3-pause-1', caseId: peerCaseId, expectedRevision: cPaused.revision },
    });
    assert.throws(
      () =>
        env.store.reserveRuns({
          caseId: peerCaseId,
          segment: 1,
          expectedCaseState: 'running',
          expectedSegment: 1,
          triggerPost: {
            kind: 'handover',
            fromMember: 'm1',
            toMembers: ['m2'],
            refPostId: initSolicit.id,
            sourceRunId: m1Run.id,
            inputPostIdField: 'handoverPostId',
            payload: { nextStep: 'handoff' },
          },
          runs: [{ memberId: 'm2', purpose: 'research', access: 'read', adapter: 'agy-acp', input: { phase: 'handover' } }],
          instanceId: 'inst-b3-atomic',
        }),
      (err) => err?.code === ERROR_CODES.STALE_CONTROL,
    );
    const afterHandoverFail = env.store.getCase(peerCaseId, { viewer: 'internal_gather' });
    assert.equal(afterHandoverFail.posts.filter((p) => p.kind === 'handover').length, 0);
  } finally {
    env.cleanup();
  }
});

test('15. Batch 5：30 Case + 30 Run 零 N+1/零重复预编译、LEFT JOIN 列别名隔离、盲审屏蔽与统一 refundBudgetInTx', () => {
  const tmpDir = makeTmpDir('ovsr-batch5-store-');
  const runsDir = path.join(tmpDir, 'runs-v4');
  fs.mkdirSync(runsDir, { recursive: true });
  const rawDb = new DatabaseSync(':memory:');
  ensureCaseSchema(rawDb);

  let prepareCalls = 0;
  let queryCalls = 0;
  const origPrepare = rawDb.prepare.bind(rawDb);
  rawDb.prepare = (sql) => {
    prepareCalls += 1;
    const stmt = origPrepare(sql);
    const origAll = stmt.all.bind(stmt);
    const origGet = stmt.get.bind(stmt);
    stmt.all = (...args) => {
      queryCalls += 1;
      return origAll(...args);
    };
    stmt.get = (...args) => {
      queryCalls += 1;
      return origGet(...args);
    };
    return stmt;
  };

  let now = 1_700_000_000_000;
  let seq = 0;
  let activeInstanceId = 'inst-b5';
  const ctx = {
    db: rawDb,
    resolvedRunsDir: runsDir,
    clock: () => (now += 10),
    idGenerator: () => `b5-${++seq}`,
    getActiveInstanceId: () => activeInstanceId,
    setActiveInstanceId: (next) => { activeInstanceId = next; },
    isClosed: () => false,
    assertOpen() {},
    withTx(fn) {
      rawDb.exec('BEGIN IMMEDIATE;');
      try {
        const res = fn();
        rawDb.exec('COMMIT;');
        return res;
      } catch (err) {
        try { rawDb.exec('ROLLBACK;'); } catch {}
        throw err;
      }
    },
    close() { rawDb.close(); },
  };
  const postsDomain = createPostsDomain(ctx);
  const casesDomain = createCasesDomain(ctx, postsDomain);
  const store = { ...casesDomain, posts: postsDomain.methods };
  const preparesAfterInit = prepareCalls;

  try {
    // 构造 30 个 Case 与 30 个 Run（偶数 Case 有活跃 Run 且绑定 worktree；第 0 个 Case 附带未公开盲审 Q+reply）
    const caseIds = [];
    const runIds = [];
    let blindRunId = null;
    let blindCaseId = null;
    let sampleRun = null;
    let sampleWs = null;
    for (let i = 0; i < 30; i += 1) {
      const projRoot = path.join(tmpDir, `repo-${i}`);
      const wtRoot = path.join(tmpDir, `wt-${i}`);
      fs.mkdirSync(projRoot, { recursive: true });
      fs.mkdirSync(wtRoot, { recursive: true });
      const created = store.startCase({
        input: {
          action: 'start',
          requestId: `rq-b5-${i}`,
          template: i === 0 ? 'review_loop' : 'single',
          projectPath: projRoot,
          brief: `任务 ${i}`,
          maxRuns: 4,
          members: i === 0
            ? [{ id: 'author', profile: 'worker' }, { id: 'rev', profile: 'gpt-expert' }]
            : [{ id: 'm1', profile: 'worker', purpose: 'research', access: 'read' }],
        },
        project: { projectId: `proj-${i}`, root: projRoot },
        initialRuns: i === 0 ? [] : undefined,
      });
      const cid = created.case.id;
      caseIds.push(cid);
      if (i === 0) {
        blindCaseId = cid;
        const q = store.posts.appendSolicit({
          caseId: cid,
          segment: 1,
          toMembers: ['rev'],
          payload: { independentReview: true, phase: 'review' },
        });
        const rsv = store.reserveRuns({
          caseId: cid,
          segment: 1,
          triggerPostId: q.id,
          runs: [{ memberId: 'rev', purpose: 'review', access: 'read', adapter: 'codex-gpt' }],
          instanceId: 'inst-b5',
        });
        blindRunId = rsv.runs[0].id;
        runIds.push(blindRunId);
        const ws = store.bindWorkspace({
          checkoutRoot: wtRoot,
          kind: 'worktree',
          ownerCaseId: cid,
          attachRunId: blindRunId,
          instanceId: 'inst-b5',
        });
        assert.ok(ws.id);
        store.settleRun({
          runId: blindRunId,
          instanceId: 'inst-b5',
          status: 'completed',
          result: { preview: '绝密盲审预览 B5', reportPreview: '绝密报告 B5', reportPath: path.join(runsDir, blindRunId, 'report.md') },
          replyPost: { fromMember: 'rev', refPostId: q.id, payload: { body: '绝密正文 B5' } },
        });
      } else {
        const rid = created.runs[0].id;
        runIds.push(rid);
        const ws = store.bindWorkspace({
          checkoutRoot: wtRoot,
          kind: 'worktree',
          ownerCaseId: cid,
          attachRunId: rid,
          instanceId: 'inst-b5',
        });
        if (i % 2 === 1) {
          store.settleRun({ runId: rid, instanceId: 'inst-b5', status: 'completed' });
        }
        if (i === 1) {
          sampleRun = store.getRun(rid);
          sampleWs = ws;
        }
      }
    }

    // 0) 初始化完成后首次 startCase 与首次 resume(next='review') 必须零新增 db.prepare
    assert.equal(prepareCalls, preparesAfterInit, '初始化完成后首次 startCase 等写路径不应触发新的 db.prepare');
    const pausedForResume = store.controlCase({
      input: { action: 'pause', requestId: 'rq-b5-pause-1', caseId: caseIds[1], expectedRevision: 1 },
    });
    store.controlCase({
      input: {
        action: 'resume',
        requestId: 'rq-b5-resume-1',
        caseId: caseIds[1],
        expectedRevision: pausedForResume.receipt.revision,
        next: 'review',
      },
    });
    assert.equal(prepareCalls, preparesAfterInit, '初始化完成后首次 resume(next=review) 不应触发新的 db.prepare');

    // 1) 首次 listBoard 预热缓存，二次调用必须零新增 prepare 且查询次数 <= 5
    queryCalls = 0;
    const board1 = store.listBoard({ scope: 'all', limit: 30 });
    assert.equal(board1.cases.length, 30);
    assert.equal(board1.runs.length, 30);
    assert.ok(queryCalls <= 5, `首次 30+30 listBoard 查询数应 <= 5，实际 ${queryCalls}`);

    const preparesBeforeWarm = prepareCalls;
    queryCalls = 0;
    const board2 = store.listBoard({ scope: 'all', limit: 30 });
    assert.equal(prepareCalls, preparesBeforeWarm, '热态 listBoard 不应触发新的 db.prepare');
    assert.ok(queryCalls <= 5, `热态 30+30 listBoard 查询数应 <= 5，实际 ${queryCalls}`);

    // 2) LEFT JOIN workspaces 列别名隔离与 activeRunCount 准确性
    const joinedSample = board2.runs.find((r) => r.id === sampleRun.id);
    assert.equal(joinedSample.id, sampleRun.id);
    assert.equal(joinedSample.createdAt, sampleRun.createdAt);
    assert.equal(joinedSample.updatedAt, sampleRun.updatedAt);
    assert.equal(joinedSample.worktree, sampleWs.checkoutRoot);
    assert.equal(joinedSample.hasScene, true);
    for (let i = 0; i < 30; i += 1) {
      const c = board2.cases.find((item) => item.id === caseIds[i]);
      const expectedActive = i !== 0 && i % 2 === 0 ? 1 : 0;
      assert.equal(c.activeRunCount, expectedActive, `Case ${i} activeRunCount 不匹配`);
    }

    // 3) 盲审可见性屏蔽在 listBoard / listCases / listRuns / getBoardDetail 保持 100% 一致
    const maskedInBoard = board2.runs.find((r) => r.id === blindRunId);
    assert.equal(maskedInBoard.blindPending, true);
    assert.equal(maskedInBoard.preview, null);
    assert.equal(maskedInBoard.reportPreview, null);
    assert.equal(maskedInBoard.reportPath, null);
    assert.equal(maskedInBoard.hasReport, false);
    assert.equal(maskedInBoard.canOpenScene, false);
    assert.equal(board2.cases.find((c) => c.id === blindCaseId).blindReviewPending, true);

    // 4) listCases / listRuns / getBoardDetail 零 N+1 与热态零新增 prepare
    store.listCases({ limit: 30 });
    const prepBeforeCases = prepareCalls;
    queryCalls = 0;
    const cases2 = store.listCases({ limit: 30 });
    assert.equal(prepareCalls, prepBeforeCases, '热态 listCases 不应触发新的 db.prepare');
    assert.ok(queryCalls <= 4, `热态 30 listCases 查询数应 <= 4，实际 ${queryCalls}`);
    assert.equal(cases2.cases.find((c) => c.id === blindCaseId).blindReviewPending, true);

    store.listRuns({ limit: 30 });
    const prepBeforeRuns = prepareCalls;
    queryCalls = 0;
    const runs2 = store.listRuns({ limit: 30 });
    assert.equal(prepareCalls, prepBeforeRuns, '热态 listRuns 不应触发新的 db.prepare');
    assert.ok(queryCalls <= 3, `热态 30 listRuns 查询数应 <= 3，实际 ${queryCalls}`);
    assert.equal(runs2.runs.find((r) => r.id === blindRunId).preview, null);

    store.getBoardDetail({ runId: sampleRun.id });
    const prepBeforeDetail = prepareCalls;
    queryCalls = 0;
    const detail2 = store.getBoardDetail({ runId: sampleRun.id });
    assert.equal(prepareCalls, prepBeforeDetail, '热态 getBoardDetail 不应触发新的 db.prepare');
    assert.ok(queryCalls <= 3, `热态 getBoardDetail 查询数应 <= 3，实际 ${queryCalls}`);
    assert.equal(detail2.workspace.id, sampleWs.id);
    assert.equal(detail2.id, sampleRun.id);
    assert.equal(detail2.updatedAt, sampleRun.updatedAt);

    const maskedDetail = store.getBoardDetail({ runId: blindRunId });
    assert.equal(maskedDetail.blindPending, true);
    assert.equal(maskedDetail.preview, null);
    assert.equal(maskedDetail.reportPath, null);
    assert.equal(maskedDetail.hasReport, false);
    assert.equal(maskedDetail.canOpenScene, false);

    // 5) 统一 refundBudgetInTx 边界验证（refundHold:false / settleRun preStartBlocked / unknown 不退款）
    const refundCaseRoot = path.join(tmpDir, 'repo-refund');
    fs.mkdirSync(refundCaseRoot, { recursive: true });
    const rc = store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-b5-refund',
        template: 'consult',
        projectPath: refundCaseRoot,
        brief: '退款边界测试',
        maxRuns: 6,
        members: [{ id: 'a', profile: 'worker' }, { id: 'b', profile: 'gpt-expert' }],
      },
      project: { projectId: 'proj-refund', root: refundCaseRoot },
      initialRuns: [],
    });
    const rCid = rc.case.id;
    const p1 = store.posts.appendSolicit({ caseId: rCid, segment: 1, fromMember: 'a', toMembers: ['b'], payload: { q: 1 } });
    store.reserveRuns({
      caseId: rCid,
      triggerPostId: p1.id,
      runs: [{ memberId: 'b', purpose: 'research', access: 'read' }],
      returnHoldForPostId: p1.id,
      returnHoldCount: 1,
    });
    // remainingRuns: 6 - 2 = 4, holds: { p1: 1 }
    const noRefundHold = store.refundBudget({ caseId: rCid, amount: 0, holdPostId: p1.id, refundHold: false });
    assert.equal(noRefundHold.remainingRuns, 4);
    assert.equal(noRefundHold.refunded, 0);
    assert.deepEqual(noRefundHold.returnHolds, {});

    const p2 = store.posts.appendSolicit({ caseId: rCid, segment: 1, fromMember: 'a', toMembers: ['b'], payload: { q: 2 } });
    const rsv2 = store.reserveRuns({
      caseId: rCid,
      triggerPostId: p2.id,
      runs: [{ memberId: 'b', purpose: 'research', access: 'read' }],
      returnHoldForPostId: p2.id,
      returnHoldCount: 1,
    });
    // remainingRuns: 4 - 2 = 2, holds: { p2: 1 }
    store.settleRun({
      runId: rsv2.runs[0].id,
      instanceId: 'inst-b5',
      status: 'failed',
      preStartBlocked: true,
      returnHoldPostId: p2.id,
    });
    const afterPreStart = store.getCase(rCid);
    assert.equal(afterPreStart.remainingRuns, 4);
    assert.deepEqual(afterPreStart.returnHolds, {});

    const p3 = store.posts.appendSolicit({ caseId: rCid, segment: 1, fromMember: 'a', toMembers: ['b'], payload: { q: 3 } });
    const rsv3 = store.reserveRuns({
      caseId: rCid,
      triggerPostId: p3.id,
      runs: [{ memberId: 'b', purpose: 'research', access: 'read' }],
      returnHoldForPostId: p3.id,
      returnHoldCount: 1,
    });
    // remainingRuns: 4 - 2 = 2, holds: { p3: 1 } — unknown 绝不退回
    store.settleRun({
      runId: rsv3.runs[0].id,
      instanceId: 'inst-b5',
      status: 'unknown',
      refundBudget: true,
      preStartBlocked: true,
      returnHoldPostId: p3.id,
    });
    const afterUnknown = store.getCase(rCid);
    assert.equal(afterUnknown.remainingRuns, 2);
    assert.deepEqual(afterUnknown.returnHolds, { [String(p3.id)]: 1 });

    // 6) 子域单向无环依赖守卫
    const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..');
    const wsSrc = fs.readFileSync(path.join(repoRoot, 'src/store/cases-workspaces.mjs'), 'utf8');
    const qSrc = fs.readFileSync(path.join(repoRoot, 'src/store/cases-queries.mjs'), 'utf8');
    assert.equal(/from '\.\/(?:cases|cases-queries|posts|visibility)\.mjs'/.test(wsSrc), false);
    assert.equal(/from '\.\/cases\.mjs'/.test(qSrc), false);
  } finally {
    try { rawDb.close(); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
