// tests/integration/v5-r1-guards-and-routing.test.ts — P1-1/P1-2/P1-3/P1-4 回归测试：sidecar-lock.sqlite 持续持锁、路由/写锁、Case 成员/Schema/相对路径拦截、threadId 过滤

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import http from 'node:http';
import {
  ContractError,
  ERROR_CODES,
  normalizeSingleDispatch,
} from '@ovsr/protocol';
import { buildCanonicalToolDefinitions } from '@ovsr/protocol/tools';
import {
  assertAbsoluteLocalPathOrFileUri,
  assertNoActiveLegacySidecar,
  createRuntimeLayout,
  drainLegacySidecar,
  foldPathKey,
  realpathSafe,
} from '@ovsr/platform';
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
  const caseOpenBranch = (swDef.inputSchema.oneOf ?? []).find(
    (b) => (b['properties'] as Record<string, any> | undefined)?.['action']?.['const'] === 'open',
  ) as Record<string, any>;
  assert.ok(caseOpenBranch, 'overseer_submit_wait 必须包含 case open 分支');
  assert.equal('prompt' in caseOpenBranch.properties, false, 'case open 分支不得暴露 prompt');
  assert.ok(caseOpenBranch.properties.members?.items, 'case open 分支 members 必须绑定 items');
  assert.equal(caseOpenBranch.properties.members.items.additionalProperties, false);

  for (const relPath of ['.', './repo', 'sub/dir']) {
    assert.throws(() => assertAbsoluteLocalPathOrFileUri(relPath), ContractError);
    assert.throws(
      () => validateDispatchInput({ brief: 'hi', requestId: 'req-rel-d', projectPath: relPath }),
      InvalidParamsError,
    );
    assert.throws(
      () =>
        validateCaseInput({
          action: 'open',
          requestId: 'req-rel-c',
          brief: 'hi',
          members: [{ id: 'm1', adapter: 'agy-acp' }],
          projectPath: relPath,
        }),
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

    // P1-2a: { profile: 'worker', brief } 省略 purpose -> implement/write，同检出并发写返 BUSY
    const w1 = await call('overseer_dispatch', {
      requestId: 'req-p12-w1',
      profile: 'worker',
      brief: 'worker-write-1',
      projectPath: repoDir,
    });
    assert.equal(w1.ok, true, JSON.stringify(w1));
    await workerStarted;

    const w2 = await call('overseer_dispatch', {
      requestId: 'req-p12-w2',
      profile: 'worker',
      brief: 'worker-write-2',
      projectPath: repoDir,
    });
    assert.equal(w2.ok, false, '同检出并发写必须返 BUSY');
    assert.equal(w2.error.code, 'BUSY');

    releaseWrite();
    await call('overseer_wait', { targets: [{ kind: 'case', caseId: w1.data.caseId }], mode: 'all', timeoutSec: 10 });
    const w1Status = await call('overseer_query', { view: 'status', runId: w1.data.runId });
    assert.equal(w1Status.data.purpose, 'implement');
    assert.equal(w1Status.data.access, 'write');

    // P1-2b: { profile: 'gpt-expert', brief } 省略 purpose -> research/read
    const exp = await call('overseer_dispatch', {
      requestId: 'req-p12-exp',
      profile: 'gpt-expert',
      brief: 'gpt-expert-read',
      projectPath: repoDir,
    });
    assert.equal(exp.ok, true, JSON.stringify(exp));
    await call('overseer_wait', { targets: [{ kind: 'case', caseId: exp.data.caseId }], mode: 'all', timeoutSec: 10 });
    const expStatus = await call('overseer_query', { view: 'status', runId: exp.data.runId });
    assert.equal(expStatus.data.purpose, 'research');
    assert.equal(expStatus.data.access, 'read');

    // P1-2c: { purpose: 'review', brief } 默认路由 gpt-expert / codex-gpt / read
    const rev = await call('overseer_dispatch', {
      requestId: 'req-p12-rev',
      purpose: 'review',
      brief: 'default-review-route',
      projectPath: repoDir,
    });
    assert.equal(rev.ok, true, JSON.stringify(rev));
    await call('overseer_wait', { targets: [{ kind: 'case', caseId: rev.data.caseId }], mode: 'all', timeoutSec: 10 });
    const revStatus = await call('overseer_query', { view: 'status', runId: rev.data.runId });
    assert.equal(revStatus.data.adapter, 'codex-gpt');
    assert.equal(revStatus.data.purpose, 'review');
    assert.equal(revStatus.data.access, 'read');

    // P1-3: overseer_case(open) 接受 members 含 alias、role='expert' 及省略 mode 的 workspace: { scope }
    const expertCase = await call('overseer_case', {
      action: 'open',
      requestId: 'req-p13-case',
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
    assert.deepEqual(
      listRes.runs.map((r) => r.runId).sort(),
      ['run-thr-blind-hidden', 'run-thr-visible'],
      '非临时盲审 Run 外部可见，临时 Run 仍被严格排除',
    );
  } finally {
    rawDb.close();
    filterStore.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('R2 回归：worker 改绑 codex-gpt 仍保持 implement/write 写锁、drain 拒绝空 409 与瞬态 503 误判、旧 worker/review 幂等重放', async () => {
  const DatabaseSync = await loadSqliteCtor();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-r2-regress-'));
  const dataDir = path.join(tmpRoot, 'data');
  const repoDir = path.join(tmpRoot, 'repo');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  const iso = createIsolatedOfflineEnv({ rootDir: tmpRoot });

  // 1. workers.json v2 将 worker 改绑至 codex-gpt：省略 purpose 仍须解析为 implement/write 且并发写返 BUSY
  const workersPath = path.join(dataDir, 'workers.json');
  fs.writeFileSync(
    workersPath,
    JSON.stringify({
      schemaVersion: 2,
      revision: 1,
      slots: {
        worker: { adapter: 'codex-gpt', model: 'gpt-5.4-custom', effort: 'high', enabled: true },
      },
    }),
    'utf8',
  );
  let releaseRebound!: () => void;
  const reboundGate = new Promise<void>((r) => { releaseRebound = r; });
  let reboundStartedResolve!: () => void;
  const reboundStarted = new Promise<void>((r) => { reboundStartedResolve = r; });
  const layout = createRuntimeLayout({ profile: 'next', mode: 'dev', pluginDataDir: dataDir, env: iso.env });
  const sidecar = await startSidecar({
    layout,
    env: iso.env,
    driverRegistry: makeStubRegistry({
      onStart: (b) => { if (b === 'rebound-write-1') reboundStartedResolve(); },
      waitGate: async (b) => { if (b === 'rebound-write-1') await reboundGate; },
    }),
  });
  try {
    const mcp = createMcpServer({ layout, env: iso.env });
    let idSeq = 1;
    const call = async (name: string, args: Record<string, unknown>) => {
      const resp = await mcp.handleMessage({
        jsonrpc: '2.0', id: idSeq++, method: 'tools/call', params: { name, arguments: args },
      });
      return (resp!.result as { structuredContent: { ok: boolean; data?: any; error?: any } }).structuredContent;
    };

    const r1 = await call('overseer_dispatch', {
      requestId: 'req-rebound-1', profile: 'worker', brief: 'rebound-write-1', projectPath: repoDir,
    });
    assert.equal(r1.ok, true, JSON.stringify(r1));
    await reboundStarted;

    const r2 = await call('overseer_dispatch', {
      requestId: 'req-rebound-2', profile: 'worker', brief: 'rebound-write-2', projectPath: repoDir,
    });
    assert.equal(r2.ok, false, '改绑 Codex 的 worker 同检出并发写必须返回 BUSY');
    assert.equal(r2.error.code, 'BUSY');

    releaseRebound();
    await call('overseer_wait', { targets: [{ kind: 'case', caseId: r1.data.caseId }], mode: 'all', timeoutSec: 10 });
    const st1 = await call('overseer_query', { view: 'status', runId: r1.data.runId });
    assert.equal(st1.data.adapter, 'codex-gpt');
    assert.equal(st1.data.purpose, 'implement');
    assert.equal(st1.data.access, 'write');

    // 2. 预置基线历史 control(start) 帖：经内部 Sidecar 直连验证历史 V5 幂等重放；经 MCP 验证 V6 dispatch 幂等与冲突
    const rawDb = new DatabaseSync(layout.dbPath);
    try {
      const frozenCwd = foldPathKey(realpathSafe(repoDir));
      const now = '2026-01-01T00:00:00.000Z';
      const wNorm = normalizeSingleDispatch({ brief: 'legacy worker', adapter: 'agy-acp', profile: 'worker' });
      const rvNorm = normalizeSingleDispatch({ brief: 'legacy review', adapter: 'agy-acp', purpose: 'review' });
      const imNorm = normalizeSingleDispatch({ brief: 'legacy impl', adapter: 'agy-acp', purpose: 'implement' });
      const insCase = rawDb.prepare(
        `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at)
         VALUES (?, 'single', 'proj-leg', ?, 'Legacy', ?, '{}', '[]', 'closed', 'single_completed', 1, 1, 0, '{}', 1, 0, ?, ?)`,
      );
      const insPost = rawDb.prepare(
        `INSERT INTO posts (case_id, segment, kind, request_id, payload_json, receipt_json, created_at)
         VALUES (?, 1, 'control', ?, ?, ?, ?)`,
      );
      insCase.run('case-leg-worker', realpathSafe(repoDir), 'legacy worker', now, now);
      insPost.run(
        'case-leg-worker', 'req-leg-worker',
        JSON.stringify({ action: 'start', template: 'single', intent: { adapter: 'agy-acp', workerId: 'worker' }, canonicalIntent: wNorm.canonicalIntent, frozenCwd }),
        JSON.stringify({ accepted: true, requestId: 'req-leg-worker', caseId: 'case-leg-worker', runId: 'run-leg-w', segment: 1, revision: 1, waitId: 'case-leg-worker.s1' }),
        now,
      );
      insCase.run('case-leg-review', realpathSafe(repoDir), 'legacy review', now, now);
      insPost.run(
        'case-leg-review', 'req-leg-review',
        JSON.stringify({ action: 'start', template: 'single', intent: { adapter: 'agy-acp' }, canonicalIntent: rvNorm.canonicalIntent, frozenCwd }),
        JSON.stringify({ accepted: true, requestId: 'req-leg-review', caseId: 'case-leg-review', runId: 'run-leg-r', segment: 1, revision: 1, waitId: 'case-leg-review.s1' }),
        now,
      );
      insCase.run('case-leg-impl', realpathSafe(repoDir), 'legacy impl', now, now);
      insPost.run(
        'case-leg-impl', 'req-leg-impl',
        JSON.stringify({
          action: 'start', template: 'single',
          intent: { adapter: 'agy-acp', explicitAdapter: null, explicitPurpose: 'implement', members: [{ id: 'm1', adapter: 'agy-acp', explicitAdapter: null, explicitPurpose: 'implement' }] },
          canonicalIntent: imNorm.canonicalIntent, frozenCwd,
        }),
        JSON.stringify({ accepted: true, requestId: 'req-leg-impl', caseId: 'case-leg-impl', runId: 'run-leg-i', segment: 1, revision: 1, waitId: 'case-leg-impl.s1' }),
        now,
      );
    } finally {
      rawDb.close();
    }

    const callSidecarHttp = async (op: string, input: Record<string, unknown>) => {
      const resp = await fetch(`http://${sidecar.runtime.host}:${sidecar.runtime.port}/v1/call`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op, input }),
      });
      return (await resp.json()) as { ok: boolean; data?: any; error?: { code?: string } };
    };

    const repW = await callSidecarHttp('dispatch', {
      requestId: 'req-leg-worker', profile: 'worker', prompt: 'legacy worker', projectPath: repoDir,
    });
    assert.equal(repW.ok, true, JSON.stringify(repW));
    assert.equal(repW.data.replayed, true);
    assert.equal(repW.data.caseId, 'case-leg-worker');

    const repR = await callSidecarHttp('dispatch', {
      requestId: 'req-leg-review', purpose: 'review', prompt: 'legacy review', projectPath: repoDir,
    });
    assert.equal(repR.ok, true, JSON.stringify(repR));
    assert.equal(repR.data.replayed, true);
    assert.equal(repR.data.caseId, 'case-leg-review');

    // B4-1：历史无 workerId 的 implement 旧帖重放兼容，意图变更仍报 REQUEST_CONFLICT
    const repI = await callSidecarHttp('dispatch', {
      requestId: 'req-leg-impl', purpose: 'implement', brief: 'legacy impl', projectPath: repoDir,
    });
    assert.equal(repI.ok, true, JSON.stringify(repI));
    assert.equal(repI.data.replayed, true);
    assert.equal(repI.data.caseId, 'case-leg-impl');
    const repIConflict = await callSidecarHttp('dispatch', {
      requestId: 'req-leg-impl', purpose: 'implement', brief: 'legacy impl modified', projectPath: repoDir,
    });
    assert.equal(repIConflict.ok, false);
    assert.equal(repIConflict.error?.code, 'REQUEST_CONFLICT');

    // B4-1：省 profile/workerId/adapter 传 purpose: 'implement' 默认走 worker 槽并冻结重绑配置
    const b41Impl = await call('overseer_dispatch', {
      requestId: 'req-b41-impl', purpose: 'implement', brief: 'implement via worker slot', projectPath: repoDir,
    });
    assert.equal(b41Impl.ok, true, JSON.stringify(b41Impl));
    await call('overseer_wait', { targets: [{ kind: 'case', caseId: b41Impl.data.caseId }], mode: 'all', timeoutSec: 10 });
    const b41Det = await call('overseer_query', { view: 'detail', runId: b41Impl.data.runId });
    assert.equal(b41Det.data.adapter, 'codex-gpt');
    assert.equal(b41Det.data.purpose, 'implement');
    assert.equal(b41Det.data.access, 'write');
    assert.equal(b41Det.data.execution?.workerId, 'worker');
    assert.equal(b41Det.data.execution?.model, 'gpt-5.4-custom');
    assert.equal(b41Det.data.execution?.thoughtLevel, 'high');
    assert.equal(b41Det.data.execution?.mode, null);

    // 省略 purpose 保持原 consult/read/agy-acp 默认语义不变
    const b41Consult = await call('overseer_dispatch', {
      requestId: 'req-b41-consult', brief: 'default consult', projectPath: repoDir,
    });
    assert.equal(b41Consult.ok, true, JSON.stringify(b41Consult));
    await call('overseer_wait', { targets: [{ kind: 'case', caseId: b41Consult.data.caseId }], mode: 'all', timeoutSec: 10 });
    const cDet = await call('overseer_query', { view: 'detail', runId: b41Consult.data.runId });
    assert.equal(cDet.data.adapter, 'agy-acp');
    assert.equal(cDet.data.purpose, 'consult');
    assert.equal(cDet.data.access, 'read');

    // 热重绑 worker 槽至 agy-acp 后旧 requestId 仍无损重放；真实意图变更仍报 REQUEST_CONFLICT
    fs.writeFileSync(
      workersPath,
      JSON.stringify({ schemaVersion: 2, revision: 2, slots: { worker: { adapter: 'agy-acp', model: 'gemini-4-neon', effort: 'high', enabled: true } } }),
      'utf8',
    );
    const replayRebound = await call('overseer_dispatch', {
      requestId: 'req-b41-impl', purpose: 'implement', brief: 'implement via worker slot', projectPath: repoDir,
    });
    assert.equal(replayRebound.ok, true, JSON.stringify(replayRebound));
    assert.equal(replayRebound.data.replayed, true);
    assert.equal(replayRebound.data.caseId, b41Impl.data.caseId);
    const conflictBrief = await call('overseer_dispatch', {
      requestId: 'req-b41-impl', purpose: 'implement', brief: 'changed brief', projectPath: repoDir,
    });
    assert.equal(conflictBrief.ok, false);
    assert.equal(conflictBrief.error.code, 'REQUEST_CONFLICT');
    const conflictPurpose = await call('overseer_dispatch', {
      requestId: 'req-b41-impl', purpose: 'review', brief: 'implement via worker slot', projectPath: repoDir,
    });
    assert.equal(conflictPurpose.ok, false);
    assert.equal(conflictPurpose.error.code, 'REQUEST_CONFLICT');

    // 热禁用 worker 槽后：新 implement 被拦截，已有 requestId 仍可重放
    fs.writeFileSync(
      workersPath,
      JSON.stringify({ schemaVersion: 2, revision: 3, slots: { worker: { adapter: 'agy-acp', model: 'gemini-4-neon', effort: 'high', enabled: false } } }),
      'utf8',
    );
    const disabledRes = await call('overseer_dispatch', {
      requestId: 'req-b41-disabled', purpose: 'implement', brief: 'should be blocked', projectPath: repoDir,
    });
    assert.equal(disabledRes.ok, false, 'worker 槽禁用时省参 implement 必须被拦截');
    assert.equal(disabledRes.error?.reason, 'worker_disabled');
    const replayDisabled = await call('overseer_dispatch', {
      requestId: 'req-b41-impl', purpose: 'implement', brief: 'implement via worker slot', projectPath: repoDir,
    });
    assert.equal(replayDisabled.ok, true);
    assert.equal(replayDisabled.data.replayed, true);
  } finally {
    await sidecar.close();
  }

  // 3. drainLegacySidecar 严格拒绝空正文 HTTP 409 与瞬态 HTTP 503 误判
  let healthCalls = 0;
  let reloadMode: 'empty409' | 'flaky503' = 'empty409';
  const legacyDir = path.join(tmpRoot, 'legacy-drain-dir');
  fs.mkdirSync(legacyDir, { recursive: true });
  const srv = http.createServer((req, res) => {
    const pathname = (req.url ?? '/').split('?')[0];
    if (req.method === 'GET' && pathname === '/v1/health') {
      healthCalls += 1;
      if (reloadMode === 'flaky503' && healthCalls === 2) {
        res.writeHead(503);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ipcMajor: 4, version: '4.3.0', instanceId: 'leg-r2', activeRuns: 0, ready: true, draining: false }));
      return;
    }
    if (req.method === 'POST' && pathname === '/v1/admin/reload') {
      req.resume();
      req.on('end', () => {
        if (reloadMode === 'empty409') {
          res.writeHead(409);
          res.end();
          return;
        }
        res.writeHead(202, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, draining: true }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  try {
    const addr = srv.address();
    assert.ok(addr && typeof addr !== 'string');
    fs.writeFileSync(
      path.join(legacyDir, 'sidecar-ipc.json'),
      JSON.stringify({ ipcMajor: 4, version: '4.3.0', instanceId: 'leg-r2', port: addr.port }),
      'utf8',
    );
    await assert.rejects(
      () => drainLegacySidecar(legacyDir, { timeoutMs: 400 }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.BUSY && err.reason === 'legacy_sidecar_busy',
    );

    healthCalls = 0;
    reloadMode = 'flaky503';
    await assert.rejects(
      () => drainLegacySidecar(legacyDir, { timeoutMs: 400 }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.BUSY && err.reason === 'legacy_sidecar_drain_timeout',
    );
  } finally {
    await new Promise<void>((resolve) => { srv.close(() => resolve()); srv.closeAllConnections?.(); });
  }

  // 4. 未识别 profile 拼写错误（gpt-expetr）必须被拒绝；maxRuns Schema 与运行时上限严格对齐 64
  const defs = buildCanonicalToolDefinitions('release');
  const caseDef = defs.find((d) => d.name === 'overseer_case')!;
  const caseOpenOneOf = (caseDef.inputSchema.oneOf ?? []).find(
    (b) => (b['properties'] as Record<string, any> | undefined)?.['action']?.['const'] === 'open',
  ) as Record<string, any>;
  assert.equal(caseOpenOneOf.properties.maxRuns.maximum, 64);
  const swDef = defs.find((d) => d.name === 'overseer_submit_wait')!;
  const swOpenOneOf = (swDef.inputSchema.oneOf ?? []).find(
    (b) => (b['properties'] as Record<string, any> | undefined)?.['action']?.['const'] === 'open',
  ) as Record<string, any>;
  assert.equal(swOpenOneOf.properties.maxRuns.maximum, 64);

  const typoSidecar = await startSidecar({ layout, env: iso.env, driverRegistry: makeStubRegistry() });
  try {
    const mcp = createMcpServer({ layout, env: iso.env });
    const resp = await mcp.handleMessage({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: {
        name: 'overseer_dispatch',
        arguments: { requestId: 'req-typo-slot', profile: 'gpt-expetr', brief: 'oops typo', projectPath: repoDir },
      },
    });
    const sc = (resp!.result as { structuredContent: { ok: boolean; error?: any } }).structuredContent;
    assert.equal(sc.ok, false, '未识别的 profile 严禁默认派发为写任务');
    assert.equal(sc.error.code, 'INVALID_INPUT');
    assert.equal(sc.error.reason, 'unknown_worker_slot');
  } finally {
    await typoSidecar.close();
  }

  // 5. 健康检查返回 HTTP 503 或缺 instanceId 的 200 时均 Fail-Closed 不误判离线
  let uncertainMode: 'always503' | 'missingInstanceId' = 'always503';
  const uncertainDir = path.join(tmpRoot, 'uncertain-legacy-dir');
  fs.mkdirSync(uncertainDir, { recursive: true });
  const uSrv = http.createServer((req, res) => {
    const pathname = (req.url ?? '/').split('?')[0];
    if (req.method === 'GET' && pathname === '/v1/health') {
      if (uncertainMode === 'always503') {
        res.writeHead(503);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, activeRuns: 1 }));
      return;
    }
    res.writeHead(202);
    res.end();
  });
  await new Promise<void>((resolve) => uSrv.listen(0, '127.0.0.1', () => resolve()));
  try {
    const addr = uSrv.address();
    assert.ok(addr && typeof addr !== 'string');
    fs.writeFileSync(
      path.join(uncertainDir, 'sidecar-ipc.json'),
      JSON.stringify({ ipcMajor: 4, version: '4.3.0', instanceId: 'leg-unc', port: addr.port }),
      'utf8',
    );
    await assert.rejects(
      () => assertNoActiveLegacySidecar(uncertainDir, { timeoutMs: 300 }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.BUSY && err.reason === 'legacy_sidecar_uncertain',
    );
    await assert.rejects(
      () => drainLegacySidecar(uncertainDir, { timeoutMs: 300 }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.BUSY && err.reason === 'legacy_sidecar_uncertain',
    );

    uncertainMode = 'missingInstanceId';
    await assert.rejects(
      () => assertNoActiveLegacySidecar(uncertainDir, { timeoutMs: 300 }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.BUSY && err.reason === 'legacy_sidecar_uncertain',
    );
    await assert.rejects(
      () => drainLegacySidecar(uncertainDir, { timeoutMs: 300 }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.BUSY && err.reason === 'legacy_sidecar_uncertain',
    );
  } finally {
    await new Promise<void>((resolve) => { uSrv.close(() => resolve()); uSrv.closeAllConnections?.(); });
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
