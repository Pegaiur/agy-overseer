// tests/unit/store/workspace-locks.test.mjs — workspaces 路径别名 BUSY、原树重挂、非 Git/unknown 重叠锁、reuse 认领与关闭释锁。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ERROR_CODES } from '../../../src/shared/contract.mjs';
import { throwsContractError } from '../../support/asserts.mjs';
import { createStoreFixture } from './_fixture.mjs';

test('同树路径别名（大小写/斜杠/尾斜杠/\\?\\ 前缀与 file:// URI）均触发写锁 BUSY', (t) => {
  const env = createStoreFixture(t);
  env.store.startCase({
    input: {
      requestId: 'rq-w1',
      projectPath: env.projRoot,
      purpose: 'implement',
      prompt: '任务 1 写原树',
      isolation: 'direct',
    },
    project: { projectId: 'p1', root: env.projRoot },
  });

  const aliasPath = `\\\\?\\${env.projRoot.replace(/\\/g, '/').toLowerCase()}/`;
  const fileUri = `file:///${env.projRoot.replace(/\\/g, '/')}`;
  for (const [idx, candidate] of [aliasPath, fileUri].entries()) {
    throwsContractError(
      () => env.store.startCase({
        input: {
          requestId: `rq-w-alias-${idx}`,
          projectPath: candidate,
          purpose: 'implement',
          prompt: `别名撞锁 ${idx}`,
          isolation: 'direct',
        },
        project: { projectId: 'p1', root: candidate },
      }),
      ERROR_CODES.BUSY,
    );
  }
});

test('waiting 保留原树归属拒他案抢写与重挂，原案 reattach/resume 递增段号并拒过期 revision', (t) => {
  const env = createStoreFixture(t);
  const c1 = env.store.startCase({
    input: {
      requestId: 'rq-owner-1',
      projectPath: env.projRoot,
      purpose: 'implement',
      prompt: '任务 1 写原树',
      isolation: 'direct',
    },
    project: { projectId: 'p1', root: env.projRoot },
  });
  const case1Id = c1.receipt.caseId;

  const settled = env.store.settleRun({ runId: c1.receipt.runId, status: 'completed', reason: 'completed' });
  assert.equal(settled.releasedWorkspaceWrite, true);
  const paused = env.store.controlCase({
    input: { action: 'pause', requestId: 'rq-pause-1', caseId: case1Id, expectedRevision: 1, reason: '等待确认' },
  });
  assert.equal(paused.receipt.state, 'waiting');
  const ws = paused.case.workspaces[0];
  assert.equal(ws.ownerCaseId, case1Id);
  assert.equal(ws.writerRunId, null);

  // waiting 期间他案抢写与重挂均返 BUSY
  throwsContractError(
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
    ERROR_CODES.BUSY,
  );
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
  throwsContractError(
    () => env.store.reattachWorkspace({ caseId: otherCase.receipt.caseId, workspaceId: ws.id }),
    ERROR_CODES.BUSY,
  );

  // 原案重挂并恢复，段号与版本递增；过期 revision 拒 STALE_CONTROL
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

  throwsContractError(
    () => env.store.controlCase({
      input: { action: 'pause', requestId: 'rq-stale-pause', caseId: case1Id, expectedRevision: 2 },
    }),
    ERROR_CODES.STALE_CONTROL,
  );

  const closed = env.store.controlCase({
    input: { action: 'close', requestId: 'rq-close-1', caseId: case1Id, expectedRevision: 3 },
  });
  assert.equal(closed.case.workspaces.length, 0);
});

test('纯只读 single 不插 workspaces 行；非 Git 父子目录独立成行，unknown 父目录对子目录施加重叠锁', (t) => {
  const env = createStoreFixture(t);
  const parentDir = path.join(env.tmpDir, 'parent-dir');
  const childDir = path.join(parentDir, 'child-dir');
  fs.mkdirSync(childDir, { recursive: true });

  const ownerCase = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-owner-ro',
      template: 'consult',
      projectPath: parentDir,
      brief: '只读父案',
      members: [{ id: 'm1', profile: 'worker', access: 'read' }],
    },
    project: { projectId: 'parent', root: parentDir },
    initialRuns: [],
  });

  const raw = env.openAuxDb();
  let wsBefore = 0;
  let wsAfter = 0;
  try {
    wsBefore = raw.prepare('SELECT COUNT(*) AS n FROM workspaces').get().n;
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
    wsAfter = raw.prepare('SELECT COUNT(*) AS n FROM workspaces').get().n;
  } finally {
    raw.close();
  }
  assert.equal(wsAfter, wsBefore, '纯只读单发不应插入 workspaces 行');

  const wsParentNone = env.store.bindWorkspace({
    checkoutRoot: parentDir,
    gitState: 'none',
    ownerCaseId: ownerCase.receipt.caseId,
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
  assert.notEqual(wsChildNone.id, wsParentNone.id, '非 Git 子目录不得复用父目录 workspace 行');
  assert.equal(wsChildNone.lifecycle.gitState, 'none');

  // gitState='unknown' 父目录被占有后，子目录 startCase 与 bindWorkspace 均触发 BUSY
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
  throwsContractError(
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
    ERROR_CODES.BUSY,
  );
  throwsContractError(
    () => env.store.bindWorkspace({
      checkoutRoot: unkChild,
      ownerCaseId: childCase.receipt.caseId,
    }),
    ERROR_CODES.BUSY,
  );
});

test('worktree 模式延迟绑定主检出；mode=reuse 认领空闲树并拒绝忙树与不存在树', (t) => {
  const env = createStoreFixture(t);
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

  throwsContractError(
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
    ERROR_CODES.BUSY,
  );
  throwsContractError(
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
    ERROR_CODES.NOT_FOUND,
  );
});

test('closed Case 仍有写占位时保留 owner_case_id，延迟结算释写锁时同步释放归属', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-a' });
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
  env.store.controlCase({
    input: { action: 'close', requestId: 'rq-close-late-cmd', caseId: cLate.receipt.caseId, expectedRevision: 1 },
  });
  const stillHeld = env.store.getCase(cLate.receipt.caseId);
  assert.equal(stillHeld.workspaces[0].writerRunId, cLate.receipt.runId);
  env.store.settleRun({ runId: cLate.receipt.runId, instanceId: 'inst-a', status: 'completed' });
  assert.equal(env.store.getCase(cLate.receipt.caseId).workspaces.length, 0);
});
