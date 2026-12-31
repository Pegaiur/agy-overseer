// tests/unit/store/workspace-locks.test.ts — Wave 1 写锁 4 态分类、混合重叠、NOT_FOUND 精确区分、SAVEPOINT 隔离与 session-keys 盲审去侧信道单测

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  PROTOCOL_EXIT_ANCHOR_KEYS,
  PROTOCOL_EXIT_FACT_KEYS,
  canonicalIntent,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import {
  acquireWorkspaceWriteLock,
  assertWriteLockAvailable,
  checkSessionAndMemoryConflicts,
  openStore,
} from '@ovsr/store';

const NOW = '2026-04-01T00:00:00.000Z';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeWs(
  checkoutRoot: string,
  gitState: WorkspaceProbeResult['gitState'] = 'git',
  gitProbeAnchor?: string,
): WorkspaceProbeResult {
  const norm = checkoutRoot.replaceAll('\\', '/');
  const keyPrefix = gitState === 'git' ? 'git' : gitState === 'unknown' ? 'unknown' : 'dir';
  return {
    cwd: norm,
    checkoutRoot: norm,
    checkoutKey: `${keyPrefix}:${norm.toLowerCase()}`,
    repoKey: `repo:${norm.toLowerCase()}`,
    cwdRel: '.',
    gitState,
    ...(gitProbeAnchor ? { gitProbeAnchor } : {}),
  };
}

async function openTestDbPair(dir: string) {
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const store = await openStore(dbPath);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  return { store, db };
}

function seedCase(
  db: import('node:sqlite').DatabaseSync,
  input: {
    id: string;
    template?: 'single' | 'consult' | 'review_loop' | 'salon';
    state?: 'running' | 'waiting' | 'closed';
    config?: Record<string, unknown>;
    members?: Array<Record<string, unknown>>;
    remainingRuns?: number;
  },
): void {
  db.prepare(
    `INSERT INTO cases (
       id, template, project_id, project_root, title, brief,
       actor_subject, conversation_id, config_json, members_json,
       state, reason, revision, segment, remaining_runs,
       return_holds_json, current_v, current_q, created_at, updated_at, closed_at
     ) VALUES (?, ?, 'proj-1', 'C:/Repo', 't', 'b', NULL, NULL, ?, ?, ?, NULL, 1, 1, ?, '{}', 0, 0, ?, ?, NULL)`,
  ).run(
    input.id,
    input.template ?? 'single',
    JSON.stringify(input.config ?? { maxRuns: 5 }),
    JSON.stringify(input.members ?? [{ id: 'm1', role: 'worker', adapter: 'fake', purpose: 'implement', access: 'write' }]),
    input.state ?? 'running',
    input.remainingRuns ?? 5,
    NOW,
    NOW,
  );
}

function seedWorkspace(
  db: import('node:sqlite').DatabaseSync,
  input: {
    id: string;
    checkoutKey: string;
    checkoutRoot: string;
    ownerCaseId?: string | null;
    writerRunId?: string | null;
    lifecycle?: Record<string, unknown>;
  },
): void {
  db.prepare(
    `INSERT INTO workspaces (
       id, checkout_key, checkout_root, repo_key, kind, base_commit,
       owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at
     ) VALUES (?, ?, ?, 'repo:1', 'direct', NULL, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.checkoutKey,
    input.checkoutRoot,
    input.ownerCaseId ?? null,
    input.writerRunId ?? null,
    JSON.stringify(input.lifecycle ?? { gitState: 'git' }),
    NOW,
    NOW,
  );
}

function seedRun(
  db: import('node:sqlite').DatabaseSync,
  input: {
    id: string;
    caseId: string;
    memberId?: string;
    workspaceId?: string | null;
    adapter?: string;
    access?: 'read' | 'write';
    status: string;
    releasedAt?: string | null;
    sessionKey?: string | null;
    memoryKey?: string | null;
    triggerPostId?: number | null;
    inputJson?: Record<string, unknown>;
    bindingJson?: Record<string, unknown>;
  },
): void {
  db.prepare(
    `INSERT INTO runs (
       id, case_id, segment, trigger_post_id, member_id, workspace_id,
       adapter, purpose, access, instance_id,
       input_json, execution_json, binding_json,
       session_key, memory_key, turn_id,
       status, reason, send_state, activity_text, result_json,
       created_at, started_at, updated_at, ended_at, released_at
     ) VALUES (?, ?, 1, ?, ?, ?, ?, 'implement', ?, 'sc-1', ?, '{}', ?, ?, ?, NULL, ?, NULL, 'bound', NULL, NULL, ?, ?, ?, NULL, ?)`,
  ).run(
    input.id,
    input.caseId,
    input.triggerPostId ?? null,
    input.memberId ?? 'm1',
    input.workspaceId ?? null,
    input.adapter ?? 'fake',
    input.access ?? 'write',
    JSON.stringify(input.inputJson ?? {}),
    JSON.stringify(input.bindingJson ?? {}),
    input.sessionKey ?? null,
    input.memoryKey ?? null,
    input.status,
    NOW,
    NOW,
    NOW,
    input.releasedAt === undefined ? null : input.releasedAt,
  );
}

function captureContractError(fn: () => void): ContractError {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof ContractError, `期望抛出 ContractError，实际：${String(err)}`);
    return err;
  }
  assert.fail('期望抛出 ContractError，但未抛出');
}

test('4 态占位分类（活跃写 / 未释放 unknown / 遗留写锁占位 / 等待归属）与 details.next 契约', async () => {
  const dir = makeTempDir('ovsr-wlocks-4state-');
  const { store, db } = await openTestDbPair(dir);
  try {
    seedCase(db, { id: 'case-active', state: 'running' });
    seedCase(db, { id: 'case-unk', state: 'waiting' });
    seedCase(db, { id: 'case-legacy-term', state: 'waiting' });
    seedCase(db, { id: 'case-legacy-rel', state: 'waiting' });
    seedCase(db, { id: 'case-legacy-miss', state: 'waiting' });
    seedCase(db, { id: 'case-owner-wait', state: 'waiting' });
    seedCase(db, { id: 'case-owner-run', state: 'running' });
    seedCase(db, { id: 'case-target', state: 'running' });

    // 1. 活跃写：starting / running / stopping -> next='wait'，省略 unresolvedRunIds，严禁 suggestedActions
    seedWorkspace(db, {
      id: 'ws-active',
      checkoutKey: 'git:c:/repo-active',
      checkoutRoot: 'C:/Repo-Active',
      ownerCaseId: 'case-active',
      writerRunId: 'run-active-1',
    });
    seedRun(db, { id: 'run-active-1', caseId: 'case-active', workspaceId: 'ws-active', status: 'running' });
    const errActive = captureContractError(() =>
      assertWriteLockAvailable(db, 'case-target', makeWs('C:/Repo-Active')),
    );
    assert.equal(errActive.code, ERROR_CODES.BUSY);
    assert.equal(errActive.reason, 'workspace_busy');
    assert.equal(errActive.details?.['next'], 'wait');
    assert.deepEqual(errActive.details?.['conflictingRunIds'], ['run-active-1']);
    assert.deepEqual(errActive.details?.['conflictingCaseIds'], ['case-active']);
    assert.equal('unresolvedRunIds' in (errActive.details ?? {}), false);
    assert.equal('suggestedActions' in (errActive.details ?? {}), false);

    // 2. 未释放 unknown -> 同时入 conflictingRunIds 与 unresolvedRunIds，next='release'
    seedWorkspace(db, {
      id: 'ws-unk',
      checkoutKey: 'git:c:/repo-unk',
      checkoutRoot: 'C:/Repo-Unk',
      ownerCaseId: 'case-unk',
      writerRunId: 'run-unk-1',
    });
    seedRun(db, {
      id: 'run-unk-1',
      caseId: 'case-unk',
      workspaceId: 'ws-unk',
      status: 'unknown',
      releasedAt: null,
    });
    const errUnk = captureContractError(() =>
      assertWriteLockAvailable(db, 'case-target', makeWs('C:/Repo-Unk')),
    );
    assert.equal(errUnk.code, ERROR_CODES.BUSY);
    assert.equal(errUnk.details?.['next'], 'release');
    assert.deepEqual(errUnk.details?.['conflictingRunIds'], ['run-unk-1']);
    assert.deepEqual(errUnk.details?.['unresolvedRunIds'], ['run-unk-1']);
    assert.deepEqual(errUnk.details?.['conflictingCaseIds'], ['case-unk']);

    // 3a. 遗留写锁占位（已终态非 unknown：completed）-> Fail-Closed 报 BUSY、绝不入 unresolvedRunIds、next='query_status'
    seedWorkspace(db, {
      id: 'ws-leg-term',
      checkoutKey: 'git:c:/repo-leg-term',
      checkoutRoot: 'C:/Repo-Leg-Term',
      ownerCaseId: 'case-legacy-term',
      writerRunId: 'run-leg-completed',
    });
    seedRun(db, {
      id: 'run-leg-completed',
      caseId: 'case-legacy-term',
      workspaceId: 'ws-leg-term',
      status: 'completed',
      releasedAt: NOW,
    });
    const errLegTerm = captureContractError(() =>
      assertWriteLockAvailable(db, 'case-target', makeWs('C:/Repo-Leg-Term')),
    );
    assert.equal(errLegTerm.code, ERROR_CODES.BUSY);
    assert.equal(errLegTerm.details?.['next'], 'query_status');
    assert.deepEqual(errLegTerm.details?.['conflictingRunIds'], ['run-leg-completed']);
    assert.deepEqual(errLegTerm.details?.['conflictingCaseIds'], ['case-legacy-term']);
    assert.equal('unresolvedRunIds' in (errLegTerm.details ?? {}), false);
    assert.ok(errLegTerm.message.includes('遗留写锁占位（run 状态：completed）'));

    // 3b. 遗留写锁占位（已释放 unknown：released_at 非空）-> 绝不入 unresolvedRunIds
    seedWorkspace(db, {
      id: 'ws-leg-rel',
      checkoutKey: 'git:c:/repo-leg-rel',
      checkoutRoot: 'C:/Repo-Leg-Rel',
      ownerCaseId: 'case-legacy-rel',
      writerRunId: 'run-leg-unk-rel',
    });
    seedRun(db, {
      id: 'run-leg-unk-rel',
      caseId: 'case-legacy-rel',
      workspaceId: 'ws-leg-rel',
      status: 'unknown',
      releasedAt: NOW,
    });
    const errLegRel = captureContractError(() =>
      assertWriteLockAvailable(db, 'case-target', makeWs('C:/Repo-Leg-Rel')),
    );
    assert.equal(errLegRel.details?.['next'], 'query_status');
    assert.deepEqual(errLegRel.details?.['conflictingRunIds'], ['run-leg-unk-rel']);
    assert.equal('unresolvedRunIds' in (errLegRel.details ?? {}), false);
    assert.ok(errLegRel.message.includes('遗留写锁占位（run 状态：unknown）'));

    // 3c. 遗留写锁占位（run 缺失）-> message 标 missing、绝不入 unresolvedRunIds
    seedWorkspace(db, {
      id: 'ws-leg-miss',
      checkoutKey: 'git:c:/repo-leg-miss',
      checkoutRoot: 'C:/Repo-Leg-Miss',
      ownerCaseId: 'case-legacy-miss',
      writerRunId: 'run-ghost-404',
    });
    const errLegMiss = captureContractError(() =>
      assertWriteLockAvailable(db, 'case-target', makeWs('C:/Repo-Leg-Miss')),
    );
    assert.equal(errLegMiss.details?.['next'], 'query_status');
    assert.deepEqual(errLegMiss.details?.['conflictingRunIds'], ['run-ghost-404']);
    assert.deepEqual(errLegMiss.details?.['conflictingCaseIds'], ['case-legacy-miss']);
    assert.equal('unresolvedRunIds' in (errLegMiss.details ?? {}), false);
    assert.ok(errLegMiss.message.includes('遗留写锁占位（run 状态：missing）'));

    // 4. 等待归属（writer_run_id = NULL，区分 Case 状态 waiting vs running）-> 仅 conflictingCaseIds，省略 conflictingRunIds
    seedWorkspace(db, {
      id: 'ws-owner-wait',
      checkoutKey: 'git:c:/repo-owner-wait',
      checkoutRoot: 'C:/Repo-Owner-Wait',
      ownerCaseId: 'case-owner-wait',
      writerRunId: null,
    });
    const errOwnerWait = captureContractError(() =>
      assertWriteLockAvailable(db, 'case-target', makeWs('C:/Repo-Owner-Wait')),
    );
    assert.equal(errOwnerWait.details?.['next'], 'query_status');
    assert.equal('conflictingRunIds' in (errOwnerWait.details ?? {}), false);
    assert.equal('unresolvedRunIds' in (errOwnerWait.details ?? {}), false);
    assert.deepEqual(errOwnerWait.details?.['conflictingCaseIds'], ['case-owner-wait']);
    assert.ok(errOwnerWait.message.includes('等待归属（Case 状态：waiting）'));

    seedWorkspace(db, {
      id: 'ws-owner-run',
      checkoutKey: 'git:c:/repo-owner-run',
      checkoutRoot: 'C:/Repo-Owner-Run',
      ownerCaseId: 'case-owner-run',
      writerRunId: null,
    });
    const errOwnerRun = captureContractError(() =>
      assertWriteLockAvailable(db, 'case-target', makeWs('C:/Repo-Owner-Run')),
    );
    assert.equal(errOwnerRun.details?.['next'], 'query_status');
    assert.ok(errOwnerRun.message.includes('等待归属（Case 状态：running）'));
  } finally {
    db.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('混合重叠路径全量遍历（ORDER BY w.id ASC、不提前 return、r.case_id 与 w.owner_case_id 双收集、foldWorkspaceKey 与 gitProbeAnchor）', async () => {
  const dir = makeTempDir('ovsr-wlocks-mix-');
  const { store, db } = await openTestDbPair(dir);
  try {
    seedCase(db, { id: 'case-r1', state: 'running' });
    seedCase(db, { id: 'case-w1', state: 'waiting' });
    seedCase(db, { id: 'case-u1', state: 'waiting' });
    seedCase(db, { id: 'case-o1', state: 'waiting' });
    seedCase(db, { id: 'case-new', state: 'running' });

    // ws-01（父目录）: 未释放 unknown，且 r.case_id !== w.owner_case_id，两者均须保留
    seedWorkspace(db, {
      id: 'ws-01',
      checkoutKey: 'git:c:/mix',
      checkoutRoot: 'C:/Mix',
      ownerCaseId: 'case-w1',
      writerRunId: 'run-u1',
    });
    seedRun(db, { id: 'run-u1', caseId: 'case-u1', workspaceId: 'ws-01', status: 'unknown', releasedAt: null });

    // ws-02（子目录 A）: 异案等待归属
    seedWorkspace(db, {
      id: 'ws-02',
      checkoutKey: 'git:c:/mix/sub-a',
      checkoutRoot: 'C:/Mix/sub-a',
      ownerCaseId: 'case-o1',
      writerRunId: null,
    });

    // 验证「未释放 unknown + 等待归属」混合（无活跃写）-> next='query_status'，全量汇总
    const mixNoActive = captureContractError(() =>
      assertWriteLockAvailable(db, 'case-new', makeWs('C:/Mix')),
    );
    assert.equal(mixNoActive.details?.['next'], 'query_status');
    assert.deepEqual(mixNoActive.details?.['conflictingRunIds'], ['run-u1']);
    assert.deepEqual(mixNoActive.details?.['unresolvedRunIds'], ['run-u1']);
    assert.deepEqual(mixNoActive.details?.['conflictingCaseIds'], ['case-u1', 'case-w1', 'case-o1']);

    // ws-03（子目录 B，经 gitProbeAnchor 重叠）: 活跃写 -> 混合含活跃写时 next='wait'，严禁提前 return 漏掉 ws-01/ws-02
    seedWorkspace(db, {
      id: 'ws-03',
      checkoutKey: 'unknown:c:/other/anchor-only',
      checkoutRoot: 'C:/Other/Anchor-Only',
      ownerCaseId: 'case-r1',
      writerRunId: 'run-r1',
      lifecycle: { gitState: 'unknown', gitProbeAnchor: 'C:/Mix/sub-b' },
    });
    seedRun(db, { id: 'run-r1', caseId: 'case-r1', workspaceId: 'ws-03', status: 'starting' });

    const mixWithActive = captureContractError(() =>
      assertWriteLockAvailable(db, 'case-new', makeWs('C:/Mix')),
    );
    assert.equal(mixWithActive.details?.['next'], 'wait');
    assert.deepEqual(mixWithActive.details?.['conflictingRunIds'], ['run-u1', 'run-r1']);
    assert.deepEqual(mixWithActive.details?.['unresolvedRunIds'], ['run-u1']);
    assert.deepEqual(mixWithActive.details?.['conflictingCaseIds'], [
      'case-u1',
      'case-w1',
      'case-o1',
      'case-r1',
    ]);

    // 验证 foldWorkspaceKey（大小写与反斜杠等价）及 workspaceId 直接命中
    const foldedHit = captureContractError(() =>
      assertWriteLockAvailable(db, 'case-new', {
        checkoutKey: 'GIT:C:\\MIX\\SUB-A',
        checkoutRoot: 'C:/Unrelated/Root',
      }),
    );
    assert.deepEqual(foldedHit.details?.['conflictingCaseIds'], ['case-o1']);

    const byIdHit = captureContractError(() =>
      assertWriteLockAvailable(db, 'case-new', {
        workspaceId: 'ws-02',
        checkoutKey: 'git:c:/completely-different',
        checkoutRoot: 'C:/Completely-Different',
      }),
    );
    assert.deepEqual(byIdHit.details?.['conflictingCaseIds'], ['case-o1']);
  } finally {
    db.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('wsId 缺失报 NOT_FOUND（绝不误报 BUSY）、同案空闲 owner 复用与 SAVEPOINT 局部回滚不污染 ExitFact', async () => {
  const dir = makeTempDir('ovsr-wlocks-notfound-sp-');
  const { store, db } = await openTestDbPair(dir);
  try {
    seedCase(db, { id: 'case-self', state: 'running', remainingRuns: 4 });
    seedCase(db, { id: 'case-other', state: 'running', remainingRuns: 4 });

    // 1. acquireWorkspaceWriteLock 缺失 wsId -> NOT_FOUND
    const nfDirect = captureContractError(() =>
      acquireWorkspaceWriteLock(db, {
        workspaceId: 'ws-does-not-exist',
        caseId: 'case-self',
        runId: 'run-self-1',
        now: NOW,
      }),
    );
    assert.equal(nfDirect.code, ERROR_CODES.NOT_FOUND);
    assert.equal(nfDirect.reason, 'workspace_not_found');

    // 2. reserveCaseRunsTx 缺失 wsId -> 抛 NOT_FOUND（不被 SAVEPOINT 当成 BUSY 吞为 waiting/fault/workspace_busy）
    const nfReserve = captureContractError(() =>
      store.reserveCaseRuns({
        caseId: 'case-self',
        segment: 1,
        instanceId: 'sc-1',
        kind: 'resume',
        stage: 'implement',
        runs: [
          {
            runId: 'run-missing-ws',
            memberId: 'm1',
            adapter: 'fake',
            purpose: 'implement',
            access: 'write',
            workspaceId: 'ws-missing-999',
          },
        ],
      }),
    );
    assert.equal(nfReserve.code, ERROR_CODES.NOT_FOUND);
    assert.equal(store.queryCaseStatus('case-self')?.state, 'running');

    // 3. settleRunAndAdvanceWithSavepointTx 缺失 wsId -> 抛 NOT_FOUND
    seedWorkspace(db, {
      id: 'ws-self',
      checkoutKey: 'git:c:/self-repo',
      checkoutRoot: 'C:/Self-Repo',
      ownerCaseId: 'case-self',
      writerRunId: null,
    });
    // 同案空闲 owner 复用（writer_run_id=NULL && owner_case_id===case-self）必须直接加锁成功
    acquireWorkspaceWriteLock(db, {
      workspaceId: 'ws-self',
      caseId: 'case-self',
      runId: 'run-self-hold',
      now: NOW,
    });
    seedRun(db, {
      id: 'run-self-hold',
      caseId: 'case-self',
      workspaceId: 'ws-self',
      status: 'running',
    });
    const nfAdvance = captureContractError(() =>
      store.settleRunAndAdvanceWithSavepoint({
        runId: 'run-self-hold',
        instanceId: 'sc-1',
        status: 'completed',
        planAdvance: () => ({
          reserve: {
            kind: 'rework',
            stage: 'rework',
            runs: [
              {
                runId: 'run-adv-missing-ws',
                memberId: 'm1',
                adapter: 'fake',
                purpose: 'rework',
                access: 'write',
                workspaceId: 'ws-missing-adv',
              },
            ],
          },
        }),
      }),
    );
    assert.equal(nfAdvance.code, ERROR_CODES.NOT_FOUND);

    // 4. SAVEPOINT 遇真实写锁冲突局部回滚至 waiting/fault/workspace_busy，且 ExitFact 严格封闭不泄露路径/案号/诊断文案
    seedWorkspace(db, {
      id: 'ws-busy-child',
      checkoutKey: 'git:c:/self-repo/child',
      checkoutRoot: 'C:/Self-Repo/child',
      ownerCaseId: 'case-other',
      writerRunId: 'run-other-active',
    });
    seedRun(db, {
      id: 'run-other-active',
      caseId: 'case-other',
      workspaceId: 'ws-busy-child',
      status: 'running',
    });

    const spRes = store.settleRunAndAdvanceWithSavepoint({
      runId: 'run-self-hold',
      instanceId: 'sc-1',
      status: 'completed',
      planAdvance: () => ({
        reserve: {
          kind: 'rework',
          stage: 'rework',
          runs: [
            {
              runId: 'run-adv-blocked',
              memberId: 'm1',
              adapter: 'fake',
              purpose: 'rework',
              access: 'write',
              workspaceId: 'ws-self',
            },
          ],
        },
      }),
    });
    assert.equal(spRes.savepointRolledBack, true);
    assert.equal(spRes.caseState, 'waiting');
    assert.equal(spRes.exitFact?.class, 'fault');
    assert.equal(spRes.exitFact?.reason, 'workspace_busy');
    const serializedExit = JSON.stringify(spRes.exitFact);
    assert.equal(serializedExit.includes('C:/Self-Repo'), false, 'ExitFact 严禁写入冲突路径');
    assert.equal(serializedExit.includes('case-other'), false, 'ExitFact 严禁写入异案 ID');
    assert.equal(serializedExit.includes('run-other-active'), false, 'ExitFact 严禁写入异案 Run ID');
    assert.equal(serializedExit.includes('严禁静默建树'), false, 'ExitFact 严禁写入诊断文案');

    const statusView = store.queryCaseStatus('case-self');
    assert.equal(statusView?.state, 'waiting');
    assert.equal(statusView?.exit?.reason, 'workspace_busy');
    for (const k of Object.keys(spRes.exitFact!)) {
      assert.ok((PROTOCOL_EXIT_FACT_KEYS as readonly string[]).includes(k), `ExitFact 越界键：${k}`);
    }
    for (const k of Object.keys(spRes.exitFact!.anchor)) {
      assert.ok((PROTOCOL_EXIT_ANCHOR_KEYS as readonly string[]).includes(k), `ExitFact.anchor 越界键：${k}`);
    }
  } finally {
    db.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('session-keys.ts：Step 2 补齐 conflictingCaseIds 与 Step 2/3a/3b 盲审公开资格判定（去侧信道）', async () => {
  const dir = makeTempDir('ovsr-sess-blind-');
  const { store, db } = await openTestDbPair(dir);
  try {
    const ws = makeWs('C:/Repo-Blind');

    // A. 公开活跃 Run（Step 2）：session_key / threadId / memory_key 均透传 conflictingRunIds + conflictingCaseIds
    const pubStart = store.startCase({
      requestId: 'req-pub-1',
      instanceId: 'sc-1',
      projectId: 'proj-1',
      projectRoot: 'C:/Repo-Blind',
      frozenCwd: 'C:/Repo-Blind',
      workspace: ws,
      title: 'public',
      brief: 'public run',
      adapter: 'codex-gpt',
      purpose: 'consult',
      access: 'read',
      canonicalIntent: canonicalIntent({ action: 'start', brief: 'public run' }),
      sessionKey: 'codex-thread:thr_pub_active',
      memoryKey: 'mem:pub-active',
    });

    const pubSessErr = captureContractError(() =>
      checkSessionAndMemoryConflicts(
        db,
        [{ adapter: 'codex-gpt', sessionKey: 'codex-thread:thr_pub_active' }],
        { currentCaseId: 'case-probe' },
      ),
    );
    assert.equal(pubSessErr.code, ERROR_CODES.BUSY);
    assert.equal(pubSessErr.reason, 'session_busy');
    assert.deepEqual(pubSessErr.details?.['conflictingRunIds'], [pubStart.runId]);
    assert.deepEqual(pubSessErr.details?.['conflictingCaseIds'], [pubStart.caseId]);

    const pubMemErr = captureContractError(() =>
      checkSessionAndMemoryConflicts(
        db,
        [{ adapter: 'codex-gpt', memoryKey: 'mem:pub-active' }],
        { currentCaseId: 'case-probe' },
      ),
    );
    assert.equal(pubMemErr.code, ERROR_CODES.BUSY);
    assert.equal(pubMemErr.reason, 'memory_busy');
    assert.deepEqual(pubMemErr.details?.['conflictingRunIds'], [pubStart.runId]);
    assert.deepEqual(pubMemErr.details?.['conflictingCaseIds'], [pubStart.caseId]);

    // B. 独立盲审 consult（Step 3a 名册保护）：保持 BUSY/session_busy 阻断，抑制 conflictingCaseIds 与敏感键回显
    const blindConsult = store.startMultiMemberCase({
      requestId: 'req-blind-consult',
      instanceId: 'sc-1',
      projectId: 'proj-1',
      projectRoot: 'C:/Repo-Blind',
      frozenCwd: 'C:/Repo-Blind',
      workspace: ws,
      planInput: {
        template: 'consult',
        brief: 'blind consult',
        independentReview: true,
        members: [
          {
            id: 'a1',
            role: 'advisor',
            profile: 'codex-gpt',
            adapter: 'codex-gpt',
            sessionKey: 'codex-thread:thr_secret_consult_1',
          },
          {
            id: 'a2',
            role: 'advisor',
            profile: 'codex-gpt',
            adapter: 'codex-gpt',
            sessionKey: 'codex-thread:thr_secret_consult_2',
          },
        ],
      },
    });

    // 外部去敌手硬锁后，盲审名册冲突同样返回真实 conflictingCaseIds 与 sessionKey 诊断
    const blindConsultErr = captureContractError(() =>
      checkSessionAndMemoryConflicts(
        db,
        [{ adapter: 'codex-gpt', sessionKey: 'codex-thread:thr_secret_consult_1' }],
        { currentCaseId: 'case-probe' },
      ),
    );
    assert.equal(blindConsultErr.code, ERROR_CODES.BUSY);
    assert.equal(blindConsultErr.reason, 'session_busy');
    assert.deepEqual(blindConsultErr.details?.['conflictingCaseIds'], [blindConsult.caseId]);

    // C. salon_blind 未广播（Step 2 活跃盲审 Run + Step 3a 名册 + Step 3b 历史盲审 Run）
    const salonBlind = store.startMultiMemberCase({
      requestId: 'req-salon-blind',
      instanceId: 'sc-1',
      projectId: 'proj-1',
      projectRoot: 'C:/Repo-Blind',
      frozenCwd: 'C:/Repo-Blind',
      workspace: ws,
      planInput: {
        template: 'salon',
        brief: 'blind salon',
        startMode: 'blind_parallel',
        members: [
          {
            id: 'p1',
            role: 'peer',
            profile: 'codex-gpt',
            adapter: 'codex-gpt',
            sessionKey: 'codex-thread:thr_salon_blind_1',
          },
          {
            id: 'p2',
            role: 'peer',
            profile: 'codex-gpt',
            adapter: 'codex-gpt',
            sessionKey: 'codex-thread:thr_salon_blind_2',
          },
        ],
      },
    });

    // Step 2: 活跃盲审 Run 正常返回 conflictingRunIds / conflictingCaseIds（仍严格 BUSY 阻断并发抢占）
    const salonActiveErr = captureContractError(() =>
      checkSessionAndMemoryConflicts(
        db,
        [{ adapter: 'codex-gpt', sessionKey: 'codex-thread:thr_salon_blind_1' }],
        { currentCaseId: 'case-probe' },
      ),
    );
    assert.equal(salonActiveErr.code, ERROR_CODES.BUSY);
    assert.equal(salonActiveErr.reason, 'session_busy');
    assert.deepEqual(salonActiveErr.details?.['conflictingRunIds'], [salonBlind.runIds[0]!]);
    assert.deepEqual(salonActiveErr.details?.['conflictingCaseIds'], [salonBlind.caseId]);

    // 模拟 p1 写完盲审历史 Run（已 released 但未 publish 广播），且名册不声明 threadId（直接落 Step 3b）
    db.prepare(`UPDATE runs SET status = 'completed', released_at = ?, binding_json = ? WHERE id = ?`).run(
      NOW,
      JSON.stringify({ threadId: 'thr_salon_hist_3b' }),
      salonBlind.runIds[0]!,
    );
    const salon3bErr = captureContractError(() =>
      checkSessionAndMemoryConflicts(
        db,
        [{ adapter: 'codex-gpt', pendingThreadId: 'thr_salon_hist_3b' }],
        { currentCaseId: 'case-probe' },
      ),
    );
    assert.equal(salon3bErr.code, ERROR_CODES.BUSY);
    assert.equal(salon3bErr.reason, 'session_busy');
    assert.deepEqual(salon3bErr.details?.['conflictingRunIds'], [salonBlind.runIds[0]!]);
    assert.deepEqual(salon3bErr.details?.['conflictingCaseIds'], [salonBlind.caseId]);

    // 广播公开 blindConsult 后：恢复公开资格，正常透出 conflictingCaseIds
    db.prepare(
      `INSERT INTO posts (case_id, segment, kind, to_members_json, ref_post_id, payload_json, created_at)
       VALUES (?, 1, 'gather', '["a1","a2"]', ?, '{"kind":"gather","independentReview":true}', ?)`,
    ).run(blindConsult.caseId, blindConsult.solicitPostId, NOW);

    const afterPubErr = captureContractError(() =>
      checkSessionAndMemoryConflicts(
        db,
        [{ adapter: 'codex-gpt', sessionKey: 'codex-thread:thr_secret_consult_1' }],
        { currentCaseId: 'case-probe' },
      ),
    );
    assert.equal(afterPubErr.code, ERROR_CODES.BUSY);
    assert.equal(afterPubErr.reason, 'session_busy');
    assert.deepEqual(afterPubErr.details?.['conflictingCaseIds'], [blindConsult.caseId]);

    // D. 返工回归：salon_blind 持久首轮保留显式 member.threadId 预留互斥（无 sessionKey 同批撞线程必报 BUSY/session_busy）；正式盲 consult 仍清空预留线程
    const dupSalonErr = captureContractError(() =>
      store.startMultiMemberCase({
        requestId: 'req-salon-dup-tid',
        instanceId: 'sc-1',
        projectId: 'proj-1',
        projectRoot: 'C:/Repo-Blind',
        frozenCwd: 'C:/Repo-Blind',
        workspace: ws,
        planInput: {
          template: 'salon',
          brief: 'salon blind dup threadId',
          startMode: 'blind_parallel',
          members: [
            { id: 'p1', role: 'peer', profile: 'codex-gpt', adapter: 'codex-gpt', threadId: 'thr_salon_dup_shared' },
            { id: 'p2', role: 'peer', profile: 'codex-gpt', adapter: 'codex-gpt', threadId: 'thr_salon_dup_shared' },
          ],
        },
      }),
    );
    assert.equal(dupSalonErr.code, ERROR_CODES.BUSY);
    assert.equal(dupSalonErr.reason, 'session_busy');

    const dupSalonV6Err = captureContractError(() =>
      store.openV6Room({
        requestId: 'req-salon-v6-dup-tid',
        instanceId: 'sc-1',
        projectId: 'proj-1',
        projectRoot: 'C:/Repo-Blind',
        frozenCwd: 'C:/Repo-Blind',
        workspace: ws,
        policy: 'round_robin',
        blind: true,
        brief: 'v6 salon blind dup threadId',
        members: [
          { id: 'p1', role: 'peer', adapter: 'codex-gpt', threadId: 'thr_salon_v6_dup_shared' },
          { id: 'p2', role: 'peer', adapter: 'codex-gpt', threadId: 'thr_salon_v6_dup_shared' },
        ],
      }),
    );
    assert.equal(dupSalonV6Err.code, ERROR_CODES.BUSY);
    assert.equal(dupSalonV6Err.reason, 'session_busy');

    const blindConsultSameTid = store.startMultiMemberCase({
      requestId: 'req-consult-blind-same-tid',
      instanceId: 'sc-1',
      projectId: 'proj-1',
      projectRoot: 'C:/Repo-Blind',
      frozenCwd: 'C:/Repo-Blind',
      workspace: ws,
      planInput: {
        template: 'consult',
        brief: 'formal blind consult clears pendingThreadId',
        independentReview: true,
        members: [
          { id: 'c1', role: 'advisor', profile: 'codex-gpt', adapter: 'codex-gpt', threadId: 'thr_consult_blind_ignored' },
          { id: 'c2', role: 'advisor', profile: 'codex-gpt', adapter: 'codex-gpt', threadId: 'thr_consult_blind_ignored' },
        ],
      },
    });
    for (const rid of blindConsultSameTid.runIds) {
      const rInt = store.queryRunDetail(rid, 'internal_gather')!;
      assert.equal(rInt.sessionKey, null);
      assert.equal(rInt.binding['pendingThreadId'], undefined);
      assert.equal(rInt.binding['isolatedBlind'], true);
      assert.equal(rInt.input['ephemeral'], true);
      assert.equal(rInt.input['threadId'], 'thr_consult_blind_ignored');
    }
  } finally {
    db.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
