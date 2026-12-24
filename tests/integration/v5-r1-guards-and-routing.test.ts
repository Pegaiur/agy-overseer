// tests/integration/v5-r1-guards-and-routing.test.ts — P1-1/P1-2/P1-3/P1-4 回归测试：sidecar-lock.sqlite 持续持锁、路由/写锁、Case 成员/Schema/相对路径拦截、threadId 过滤

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import { buildCanonicalToolDefinitions } from '@ovsr/protocol/tools';
import { assertAbsoluteLocalPathOrFileUri, createRuntimeLayout } from '@ovsr/platform';
import {
  DriverRegistry,
  type DriverAdapter,
  type DriverRunHandle,
} from '@ovsr/drivers';
import { acquireLegacySidecarLockGuard, openStore } from '@ovsr/store';
import { startSidecar } from '@ovsr/sidecar/entry';
import {
  InvalidParamsError,
  createMcpServer,
  validateCaseInput,
  validateDispatchInput,
  validateQueryInput,
} from '@ovsr/mcp';
import { createIsolatedOfflineEnv } from '../support/test-env.ts';

interface SqliteDbCtor {
  new (dbPath: string): {
    exec(sql: string): void;
    prepare(sql: string): {
      run(...args: unknown[]): unknown;
      get(...args: unknown[]): unknown;
      all(...args: unknown[]): unknown[];
    };
    close(): void;
  };
}

async function loadSqliteCtor(): Promise<SqliteDbCtor> {
  const mod = (await import('node:sqlite')) as unknown as { DatabaseSync: SqliteDbCtor };
  return mod.DatabaseSync;
}

interface StubOpts {
  readonly waitGate?: (brief: string) => Promise<void>;
  readonly onStart?: (brief: string) => void;
}

function makeStubRegistry(opts: StubOpts = {}): DriverRegistry {
  const reg = new DriverRegistry();
  for (const id of ['agy-acp', 'codex-gpt'] as const) {
    const stub: DriverAdapter = {
      id,
      label: `Stub ${id}`,
      transport: 'fake',
      implemented: true,
      capabilities: {
        stop: 'protocol',
        supportsImages: true,
        supportsWorktree: true,
        resumeSession: true,
        inlinePeer: true,
      },
      probe: async () => ({ available: true, warnings: [] }),
      start: async (ctx): Promise<DriverRunHandle> => {
        opts.onStart?.(ctx.brief);
        await ctx.hooks?.onBeforeSend?.();
        await ctx.hooks?.onStarted?.({ activityText: 'running' });
        return {
          runId: ctx.runId,
          capabilities: { stop: 'protocol' },
          endTurnReceived: true,
          wait: async () => {
            if (opts.waitGate) await opts.waitGate(ctx.brief);
            return {
              status: 'completed' as const,
              reportText: `stub-ok:${id}:${ctx.purpose}:${ctx.access}:${ctx.brief}`,
              summary: `stub-ok:${id}:${ctx.purpose}:${ctx.access}`,
            };
          },
          stop: async () => ({
            requested: true,
            protocolStop: true,
            forced: false,
            killExit: null,
            exitSeen: true,
            closeSeen: true,
            residualRisk: null,
          }),
        };
      },
    };
    reg.registerAdapter(stub);
  }
  return reg;
}

test('P1-1：release 模式全程持有 sidecar-lock.sqlite 排他事务锁，且 symlink/非常规文件/非 BUSY 错误 Fail-Closed', async () => {
  const DatabaseSync = await loadSqliteCtor();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-v43-lock-guard-'));
  const dataDir = path.join(tmpRoot, 'release-data');
  fs.mkdirSync(dataDir, { recursive: true });
  const iso = createIsolatedOfflineEnv({ rootDir: tmpRoot });

  const layout = createRuntimeLayout({ profile: 'release', mode: 'dev', pluginDataDir: dataDir, env: iso.env });
  const lockPath = path.join(dataDir, 'sidecar-lock.sqlite');
  const sidecar = await startSidecar({ layout, env: iso.env, driverRegistry: makeStubRegistry() });
  try {
    assert.equal(fs.existsSync(lockPath), true, 'release 模式必须创建并持有 sidecar-lock.sqlite');
    const probeDb = new DatabaseSync(lockPath);
    try {
      probeDb.exec('PRAGMA busy_timeout = 20;');
      assert.throws(
        () => probeDb.exec('BEGIN IMMEDIATE;'),
        (err: unknown) => /locked|busy/i.test(err instanceof Error ? err.message : String(err)),
        'Sidecar 运行期间并发探针必须命中 SQLITE_BUSY',
      );
    } finally {
      probeDb.close();
    }
  } finally {
    await sidecar.close();
  }

  // close() 后锁立即释放
  const afterCloseDb = new DatabaseSync(lockPath);
  try {
    afterCloseDb.exec('PRAGMA busy_timeout = 50;');
    afterCloseDb.exec('BEGIN IMMEDIATE;');
    afterCloseDb.exec('ROLLBACK;');
  } finally {
    afterCloseDb.close();
  }

  // Fail-Closed 1：目录占位（非常规文件）-> legacy_sidecar_lock_untrusted
  const dirDataDir = path.join(tmpRoot, 'dir-lock-data');
  fs.mkdirSync(path.join(dirDataDir, 'sidecar-lock.sqlite'), { recursive: true });
  await assert.rejects(
    () => acquireLegacySidecarLockGuard(dirDataDir, { createIfMissing: false }),
    (err: unknown) =>
      err instanceof ContractError &&
      err.code === ERROR_CODES.INVALID_INPUT &&
      err.reason === 'legacy_sidecar_lock_untrusted',
  );

  // Fail-Closed 2：symlink/junction -> legacy_sidecar_lock_untrusted（沙盒禁建 Junction 时精确模拟 lstatSync 返回符号链接）
  const symDataDir = path.join(tmpRoot, 'sym-lock-data');
  const symTargetDir = path.join(tmpRoot, 'sym-target-dir');
  fs.mkdirSync(symDataDir, { recursive: true });
  fs.mkdirSync(symTargetDir, { recursive: true });
  const symLockPath = path.join(symDataDir, 'sidecar-lock.sqlite');
  let realSymlink = false;
  try {
    fs.symlinkSync(symTargetDir, symLockPath, process.platform === 'win32' ? 'junction' : 'dir');
    realSymlink = true;
  } catch {
    // 受限 Windows 沙盒 EPERM 时改用 lstatSync 注入复现符号链接分支
  }
  const origLstat = fs.lstatSync;
  if (!realSymlink) {
    (fs as { lstatSync: typeof fs.lstatSync }).lstatSync = ((p: fs.PathLike, opts?: unknown) => {
      if (path.resolve(String(p)) === path.resolve(symLockPath)) {
        return { isSymbolicLink: () => true, isFile: () => false } as fs.Stats;
      }
      return origLstat(p, opts as undefined);
    }) as typeof fs.lstatSync;
  }
  try {
    await assert.rejects(
      () => acquireLegacySidecarLockGuard(symDataDir, { createIfMissing: false }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'legacy_sidecar_lock_untrusted',
    );
  } finally {
    if (!realSymlink) {
      (fs as { lstatSync: typeof fs.lstatSync }).lstatSync = origLstat;
    }
  }

  // Fail-Closed 3：损坏文件（非 BUSY 错误）-> legacy_sidecar_lock_error
  const corruptDataDir = path.join(tmpRoot, 'corrupt-lock-data');
  fs.mkdirSync(corruptDataDir, { recursive: true });
  fs.writeFileSync(path.join(corruptDataDir, 'sidecar-lock.sqlite'), 'not-a-valid-sqlite-database', 'utf8');
  await assert.rejects(
    () => acquireLegacySidecarLockGuard(corruptDataDir, { createIfMissing: false }),
    (err: unknown) =>
      err instanceof ContractError &&
      err.code === ERROR_CODES.SIDECAR_UNAVAILABLE &&
      err.reason === 'legacy_sidecar_lock_error',
  );

  fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('P1-2 & P1-3 & P1-4：路由与写锁、Case 成员/Schema/相对路径拦截、threadId 列表过滤', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-v43-p1-routes-'));
  const dataDir = path.join(tmpRoot, 'data');
  const repoDir = path.join(tmpRoot, 'repo');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  const iso = createIsolatedOfflineEnv({ rootDir: tmpRoot });

  // P1-3 静态 Schema 与相对路径校验
  const defs = buildCanonicalToolDefinitions('release');
  const swDef = defs.find((d) => d.name === 'overseer_submit_wait')!;
  const caseStartBranch = (swDef.inputSchema.oneOf ?? []).find(
    (b) => (b['properties'] as Record<string, any> | undefined)?.['action']?.['const'] === 'start',
  ) as Record<string, any>;
  assert.ok(caseStartBranch, 'overseer_submit_wait 必须包含 case start 分支');
  assert.equal('prompt' in caseStartBranch.properties, false, 'case start 分支不得暴露 prompt');
  assert.ok(caseStartBranch.properties.members?.items, 'case start 分支 members 必须绑定 items');
  assert.equal(caseStartBranch.properties.members.items.additionalProperties, false);

  for (const relPath of ['.', './repo', 'sub/dir']) {
    assert.throws(() => assertAbsoluteLocalPathOrFileUri(relPath), ContractError);
    assert.throws(
      () => validateDispatchInput({ brief: 'hi', requestId: 'req-rel-d', projectPath: relPath }),
      InvalidParamsError,
    );
    assert.throws(
      () => validateCaseInput({ action: 'start', requestId: 'req-rel-c', brief: 'hi', projectPath: relPath }),
      InvalidParamsError,
    );
    assert.throws(
      () => validateQueryInput({ view: 'list', projectPath: relPath }),
      InvalidParamsError,
    );
  }

  let releaseWrite!: () => void;
  const writeGate = new Promise<void>((resolve) => {
    releaseWrite = resolve;
  });
  let workerStartedResolve!: () => void;
  const workerStarted = new Promise<void>((resolve) => {
    workerStartedResolve = resolve;
  });

  const driverRegistry = makeStubRegistry({
    onStart: (brief) => {
      if (brief === 'worker-write-1') workerStartedResolve();
    },
    waitGate: async (brief) => {
      if (brief === 'worker-write-1') await writeGate;
    },
  });

  const layout = createRuntimeLayout({ profile: 'next', mode: 'dev', pluginDataDir: dataDir, env: iso.env });
  const sidecar = await startSidecar({ layout, env: iso.env, driverRegistry });

  try {
    const mcp = createMcpServer({ layout, env: iso.env });
    let idSeq = 1;
    const call = async (name: string, args: Record<string, unknown>) => {
      const resp = await mcp.handleMessage({
        jsonrpc: '2.0',
        id: idSeq++,
        method: 'tools/call',
        params: { name, arguments: args },
      });
      assert.ok(resp && resp.result);
      return (resp.result as { structuredContent: { ok: boolean; data?: any; error?: any } }).structuredContent;
    };

    // P1-2a: { profile: 'worker', prompt } 省略 purpose -> implement/write，同检出并发写返 BUSY
    const w1 = await call('overseer_dispatch', {
      requestId: 'req-p12-w1',
      profile: 'worker',
      prompt: 'worker-write-1',
      projectPath: repoDir,
    });
    assert.equal(w1.ok, true, JSON.stringify(w1));
    await workerStarted;

    const w2 = await call('overseer_dispatch', {
      requestId: 'req-p12-w2',
      profile: 'worker',
      prompt: 'worker-write-2',
      projectPath: repoDir,
    });
    assert.equal(w2.ok, false, '同检出并发写必须返 BUSY');
    assert.equal(w2.error.code, 'BUSY');

    releaseWrite();
    await call('overseer_wait', { targets: [{ kind: 'case', caseId: w1.data.caseId }], mode: 'all', timeoutSec: 10 });
    const w1Status = await call('overseer_query', { view: 'status', runId: w1.data.runId });
    assert.equal(w1Status.data.purpose, 'implement');
    assert.equal(w1Status.data.access, 'write');

    // P1-2b: { profile: 'gpt-expert', prompt } 省略 purpose -> research/read
    const exp = await call('overseer_dispatch', {
      requestId: 'req-p12-exp',
      profile: 'gpt-expert',
      prompt: 'gpt-expert-read',
      projectPath: repoDir,
    });
    assert.equal(exp.ok, true, JSON.stringify(exp));
    await call('overseer_wait', { targets: [{ kind: 'case', caseId: exp.data.caseId }], mode: 'all', timeoutSec: 10 });
    const expStatus = await call('overseer_query', { view: 'status', runId: exp.data.runId });
    assert.equal(expStatus.data.purpose, 'research');
    assert.equal(expStatus.data.access, 'read');

    // P1-2c: { purpose: 'review', prompt } 默认路由 gpt-expert / codex-gpt / read
    const rev = await call('overseer_dispatch', {
      requestId: 'req-p12-rev',
      purpose: 'review',
      prompt: 'default-review-route',
      projectPath: repoDir,
    });
    assert.equal(rev.ok, true, JSON.stringify(rev));
    await call('overseer_wait', { targets: [{ kind: 'case', caseId: rev.data.caseId }], mode: 'all', timeoutSec: 10 });
    const revStatus = await call('overseer_query', { view: 'status', runId: rev.data.runId });
    assert.equal(revStatus.data.adapter, 'codex-gpt');
    assert.equal(revStatus.data.purpose, 'review');
    assert.equal(revStatus.data.access, 'read');

    // P1-3: overseer_case(start) 接受 members 含 alias、role='expert' 及省略 mode 的 workspace: { scope }
    const expertCase = await call('overseer_case', {
      action: 'start',
      requestId: 'req-p13-case',
      template: 'consult',
      brief: 'expert case with scope only',
      projectPath: repoDir,
      workspace: { scope: ['packages/protocol'] },
      members: [{ id: 'exp1', alias: '架构专家', role: 'expert', profile: 'gpt-expert' }],
    });
    assert.equal(expertCase.ok, true, JSON.stringify(expertCase));
    await call('overseer_wait', { targets: [{ kind: 'case', caseId: expertCase.data.caseId }], mode: 'all', timeoutSec: 10 });
    const expertDetail = await call('overseer_query', { view: 'case_detail', caseId: expertCase.data.caseId });
    assert.equal(expertDetail.ok, true);
    assert.equal(expertDetail.data.members[0].alias, '架构专家');
    assert.equal(expertDetail.data.members[0].role, 'expert');
    assert.equal(expertDetail.data.members[0].purpose, 'research');
    assert.equal(expertDetail.data.members[0].access, 'read');
  } finally {
    await sidecar.close();
  }

  // P1-4: overseer_query(list, { threadId }) 排除盲审隐藏运行与 ephemeral 临时 codex-gpt 运行
  const filterStore = await openStore(layout.dbPath);
  const DatabaseSync = await loadSqliteCtor();
  const rawDb = new DatabaseSync(layout.dbPath);
  try {
    const nowIso = new Date().toISOString();
    const tid = 'thr-filter-target-1';
    rawDb.prepare(`
      INSERT INTO cases (
        id, template, project_id, project_root, title, brief,
        actor_subject, conversation_id, config_json, members_json,
        state, reason, revision, segment, remaining_runs, return_holds_json,
        current_v, current_q, created_at, updated_at, closed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'case-thr-filter', 'review_loop', 'proj-thr', repoDir,
      'ThreadId Filter Case', 'Test threadId filtering', 'host', null,
      JSON.stringify({ independentReview: true }),
      JSON.stringify([{ id: 'r1', role: 'reviewer', adapter: 'codex-gpt', purpose: 'review', access: 'read' }]),
      'waiting', null, 1, 1, 2, '{}', 0, 0, nowIso, nowIso, null,
    );

    const hiddenSolicit = rawDb.prepare(`
      INSERT INTO posts (
        case_id, segment, kind, from_member, to_members_json,
        ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'case-thr-filter', 1, 'question', 'host', JSON.stringify(['r1']), null, null, null,
      JSON.stringify({ independentReview: true, title: 'unpublished' }), null, nowIso,
    ) as { lastInsertRowid: number | bigint };
    const hiddenSolicitId = Number(hiddenSolicit.lastInsertRowid);

    const insertRun = rawDb.prepare(`
      INSERT INTO runs (
        id, case_id, segment, trigger_post_id, member_id, workspace_id,
        adapter, purpose, access, instance_id, input_json, execution_json,
        binding_json, session_key, memory_key, turn_id, status, reason,
        send_state, activity_text, result_json,
        created_at, started_at, updated_at, ended_at, released_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    insertRun.run(
      'run-thr-visible', 'case-thr-filter', 1, null, 'r1', null,
      'codex-gpt', 'research', 'read', 'inst-1',
      JSON.stringify({ brief: 'visible', ephemeral: false }), JSON.stringify({ adapter: 'codex-gpt' }),
      JSON.stringify({ threadId: tid }), null, null, null, 'completed', null, 'bound', 'done',
      JSON.stringify({ summary: 'visible run' }), nowIso, nowIso, nowIso, nowIso, nowIso,
    );
    insertRun.run(
      'run-thr-ephemeral', 'case-thr-filter', 1, null, 'r1', null,
      'codex-gpt', 'research', 'read', 'inst-1',
      JSON.stringify({ brief: 'temp', ephemeral: true, ephemeralTriState: 'ephemeral' }),
      JSON.stringify({ adapter: 'codex-gpt' }), JSON.stringify({ threadId: tid }),
      null, null, null, 'completed', null, 'bound', 'done',
      JSON.stringify({ summary: 'ephemeral run' }), nowIso, nowIso, nowIso, nowIso, nowIso,
    );
    insertRun.run(
      'run-thr-blind-hidden', 'case-thr-filter', 1, hiddenSolicitId, 'r1', null,
      'codex-gpt', 'review', 'read', 'inst-1',
      JSON.stringify({ brief: 'blind hidden', ephemeral: false }), JSON.stringify({ adapter: 'codex-gpt' }),
      JSON.stringify({ threadId: tid }), null, null, null, 'completed', null, 'bound', 'done',
      JSON.stringify({ summary: 'hidden blind run' }), nowIso, nowIso, nowIso, nowIso, nowIso,
    );

    const listRes = filterStore.queryListRunsView({ threadId: tid, limit: 20 });
    assert.deepEqual(listRes.runs.map((r) => r.runId), ['run-thr-visible']);
  } finally {
    rawDb.close();
    filterStore.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
