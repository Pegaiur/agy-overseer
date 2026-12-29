// tests/integration/v5-r4-final-fixes.test.ts — 定点收口回归：规范驱动槽位、explicitPurpose 重放防绕过、file:// host、maxRuns 对齐、损坏 descriptor 与 v4.3 kind 覆盖

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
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
  decodeLocalPathOrFileUri,
  drainLegacySidecar,
} from '@ovsr/platform';
import {
  DriverRegistry,
  type DriverAdapter,
  type DriverRunHandle,
} from '@ovsr/drivers';
import { openStore, resolveAuthorizedArtifactPath } from '@ovsr/store';
import { startSidecar } from '@ovsr/sidecar/entry';
import {
  InvalidParamsError,
  createMcpServer,
  validateDispatchInput,
  validateSubmitWaitInput,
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

function makeStubRegistry(started: Array<{ adapter: string; purpose: string; access: string; brief: string }>): DriverRegistry {
  const reg = new DriverRegistry();
  for (const id of ['agy-acp', 'codex-gpt', 'hermes-acp'] as const) {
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
        started.push({ adapter: id, purpose: ctx.purpose, access: ctx.access, brief: ctx.brief });
        await ctx.hooks?.onBeforeSend?.();
        await ctx.hooks?.onStarted?.({ activityText: 'running' });
        return {
          runId: ctx.runId,
          capabilities: { stop: 'protocol' },
          endTurnReceived: true,
          wait: async () => ({
            status: 'completed' as const,
            reportText: `stub-ok:${id}:${ctx.purpose}:${ctx.access}`,
            summary: `stub-ok:${id}:${ctx.purpose}:${ctx.access}`,
          }),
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

async function callTool(
  mcp: ReturnType<typeof createMcpServer>,
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<{ ok: boolean; data?: Record<string, any>; error?: Record<string, any> }> {
  const resp = await mcp.handleMessage({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  return (resp!.result as { structuredContent: { ok: boolean; data?: Record<string, any>; error?: Record<string, any> } })
    .structuredContent;
}

async function waitRunTerminal(
  mcp: ReturnType<typeof createMcpServer>,
  runId: string,
): Promise<void> {
  await callTool(mcp, 900, 'overseer_wait', {
    targets: [{ kind: 'run', runId }],
    timeoutSec: 10,
  });
}

test('P1-1 与 P1-2：规范驱动名槽位禁回落 agy-acp，且新控制帖显式 purpose:consult 禁被省略写请求绕过', async () => {
  // 纯协议层归一化校验
  const nCodex = normalizeSingleDispatch({ brief: 'hello codex', profile: 'codex-gpt' });
  assert.equal(nCodex.adapter, 'codex-gpt');
  assert.equal(nCodex.workerId, 'codex-gpt');
  const nHermes = normalizeSingleDispatch({ brief: 'hello hermes', workerId: 'hermes-acp' });
  assert.equal(nHermes.adapter, 'hermes-acp');
  assert.equal(nHermes.workerId, 'hermes-acp');
  assert.throws(
    () => normalizeSingleDispatch({ brief: 'mismatch', profile: 'codex-gpt', adapter: 'agy-acp' }),
    (err: unknown) =>
      err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'adapter_slot_mismatch',
  );

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-v5-r4-p1-'));
  const dataDir = path.join(tmpRoot, 'data');
  const repoDir = path.join(tmpRoot, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const iso = createIsolatedOfflineEnv({ rootDir: tmpRoot });
  const layout = createRuntimeLayout({ profile: 'next', mode: 'dev', pluginDataDir: dataDir, env: iso.env });
  const started: Array<{ adapter: string; purpose: string; access: string; brief: string }> = [];
  const sidecar = await startSidecar({ layout, env: iso.env, driverRegistry: makeStubRegistry(started) });
  const mcp = createMcpServer({ layout, env: iso.env });
  const DatabaseSync = await loadSqliteCtor();
  try {
    // P1-1a: profile='codex-gpt' 未传 adapter -> 必走 codex-gpt（research/read）且幂等重放成功
    const rCodex = await callTool(mcp, 1, 'overseer_dispatch', {
      requestId: 'req-r4-codex-slot',
      profile: 'codex-gpt',
      brief: 'check codex slot',
      projectPath: repoDir,
    });
    assert.equal(rCodex.ok, true);
    await waitRunTerminal(mcp, rCodex.data!['runId']);
    assert.equal(started.at(-1)!.adapter, 'codex-gpt');
    assert.equal(started.at(-1)!.purpose, 'research');
    assert.equal(started.at(-1)!.access, 'read');

    const rCodexReplay = await callTool(mcp, 2, 'overseer_dispatch', {
      requestId: 'req-r4-codex-slot',
      profile: 'codex-gpt',
      brief: 'check codex slot',
      projectPath: repoDir,
    });
    assert.equal(rCodexReplay.ok, true);
    assert.equal(rCodexReplay.data!['replayed'], true);

    // P1-1b: workerId='hermes-acp' 未传 adapter -> 必走 hermes-acp（consult/read）
    const rHermes = await callTool(mcp, 3, 'overseer_dispatch', {
      requestId: 'req-r4-hermes-slot',
      workerId: 'hermes-acp',
      brief: 'check hermes slot',
      projectPath: repoDir,
    });
    assert.equal(rHermes.ok, true);
    await waitRunTerminal(mcp, rHermes.data!['runId']);
    assert.equal(started.at(-1)!.adapter, 'hermes-acp');
    assert.equal(started.at(-1)!.purpose, 'consult');
    assert.equal(started.at(-1)!.access, 'read');

    // P1-1c: 规范驱动槽位配不一致显式 adapter -> INVALID_INPUT (adapter_slot_mismatch)
    const rMismatch = await callTool(mcp, 4, 'overseer_dispatch', {
      requestId: 'req-r4-mismatch',
      profile: 'codex-gpt',
      adapter: 'agy-acp',
      brief: 'should fail',
      projectPath: repoDir,
    });
    assert.equal(rMismatch.ok, false);
    assert.equal(rMismatch.error!['code'], ERROR_CODES.INVALID_INPUT);
    assert.equal(rMismatch.error!['reason'], 'adapter_slot_mismatch');

    // P1-1d: 重放时换规范驱动槽位 -> REQUEST_CONFLICT；配不一致 adapter -> INVALID_INPUT
    const rCodexConflictSlot = await callTool(mcp, 5, 'overseer_dispatch', {
      requestId: 'req-r4-codex-slot',
      profile: 'hermes-acp',
      brief: 'check codex slot',
      projectPath: repoDir,
    });
    assert.equal(rCodexConflictSlot.ok, false);
    assert.equal(rCodexConflictSlot.error!['code'], ERROR_CODES.REQUEST_CONFLICT);

    const rCodexConflictAdapter = await callTool(mcp, 6, 'overseer_dispatch', {
      requestId: 'req-r4-codex-slot',
      profile: 'codex-gpt',
      adapter: 'agy-acp',
      brief: 'check codex slot',
      projectPath: repoDir,
    });
    assert.equal(rCodexConflictAdapter.ok, false);
    assert.equal(rCodexConflictAdapter.error!['code'], ERROR_CODES.INVALID_INPUT);
    assert.equal(rCodexConflictAdapter.error!['reason'], 'adapter_slot_mismatch');

    // P1-2a: 新控制帖显式 purpose='consult' + profile='worker' -> 重放省略 purpose（默认 implement/write）必报 REQUEST_CONFLICT
    const rConsult = await callTool(mcp, 7, 'overseer_dispatch', {
      requestId: 'req-r4-explicit-consult',
      profile: 'worker',
      purpose: 'consult',
      brief: 'read only consult',
      projectPath: repoDir,
    });
    assert.equal(rConsult.ok, true);
    await waitRunTerminal(mcp, rConsult.data!['runId']);
    assert.equal(started.at(-1)!.purpose, 'consult');
    assert.equal(started.at(-1)!.access, 'read');

    const rBypassAttempt = await callTool(mcp, 8, 'overseer_dispatch', {
      requestId: 'req-r4-explicit-consult',
      profile: 'worker',
      brief: 'read only consult',
      projectPath: repoDir,
    });
    assert.equal(rBypassAttempt.ok, false);
    assert.equal(rBypassAttempt.error!['code'], ERROR_CODES.REQUEST_CONFLICT);

    const rConsultReplay = await callTool(mcp, 9, 'overseer_dispatch', {
      requestId: 'req-r4-explicit-consult',
      profile: 'worker',
      purpose: 'consult',
      brief: 'read only consult',
      projectPath: repoDir,
    });
    assert.equal(rConsultReplay.ok, true);
    assert.equal(rConsultReplay.data!['replayed'], true);

    // P1-2b: 核验 control 帖已写入 explicitPurpose 与 explicitAdapter；移除 explicitPurpose 后兼容旧历史控制帖重放
    const db = new DatabaseSync(layout.dbPath);
    try {
      const codexPost = db
        .prepare("SELECT payload_json FROM posts WHERE request_id = 'req-r4-codex-slot' AND kind = 'control'")
        .get() as { payload_json: string };
      const codexPayload = JSON.parse(codexPost.payload_json) as Record<string, any>;
      assert.equal(codexPayload.intent.adapter, 'codex-gpt');
      assert.equal(codexPayload.intent.explicitAdapter, null);
      assert.equal(codexPayload.intent.explicitPurpose, null);

      const consultPost = db
        .prepare("SELECT id, payload_json FROM posts WHERE request_id = 'req-r4-explicit-consult' AND kind = 'control'")
        .get() as { id: number; payload_json: string };
      const consultPayload = JSON.parse(consultPost.payload_json) as Record<string, any>;
      assert.equal(consultPayload.intent.explicitPurpose, 'consult');

      delete consultPayload.intent.explicitPurpose;
      db.prepare('UPDATE posts SET payload_json = ? WHERE id = ?').run(
        JSON.stringify(consultPayload),
        consultPost.id,
      );
    } finally {
      db.close();
    }

    const rLegacyReplay = await callTool(mcp, 10, 'overseer_dispatch', {
      requestId: 'req-r4-explicit-consult',
      profile: 'worker',
      brief: 'read only consult',
      projectPath: repoDir,
    });
    assert.equal(rLegacyReplay.ok, true);
    assert.equal(rLegacyReplay.data!['replayed'], true);

    // P1-2c: codex-gpt 显式 consult 后省略 purpose（默认 research）-> REQUEST_CONFLICT
    const rCodexConsult = await callTool(mcp, 11, 'overseer_dispatch', {
      requestId: 'req-r4-codex-consult',
      adapter: 'codex-gpt',
      purpose: 'consult',
      brief: 'codex consult',
      projectPath: repoDir,
    });
    assert.equal(rCodexConsult.ok, true);
    await waitRunTerminal(mcp, rCodexConsult.data!['runId']);
    const rCodexOmitPurpose = await callTool(mcp, 12, 'overseer_dispatch', {
      requestId: 'req-r4-codex-consult',
      adapter: 'codex-gpt',
      brief: 'codex consult',
      projectPath: repoDir,
    });
    assert.equal(rCodexOmitPurpose.ok, false);
    assert.equal(rCodexOmitPurpose.error!['code'], ERROR_CODES.REQUEST_CONFLICT);

    // 跨版本历史回落重放回归：模拟 6d1b71e 生成的历史控制帖（codex-gpt / hermes-acp / agy-acp 均被旧版落为 adapter='agy-acp'）
    const legacyDb = new DatabaseSync(layout.dbPath);
    try {
      for (const [reqId, profile, storedPurpose] of [
        ['req-r4-codex-slot', 'codex-gpt', 'research'],
        ['req-r4-hermes-slot', 'hermes-acp', 'consult'],
      ] as const) {
        const row = legacyDb
          .prepare('SELECT id, payload_json FROM posts WHERE request_id = ? AND kind = ?')
          .get(reqId, 'control') as { id: number; payload_json: string };
        const p = JSON.parse(row.payload_json) as Record<string, any>;
        p.intent.adapter = 'agy-acp';
        p.intent.explicitAdapter = null;
        delete p.intent.explicitPurpose;
        if (Array.isArray(p.intent.members) && p.intent.members[0]) {
          p.intent.members[0].adapter = 'agy-acp';
          p.intent.members[0].explicitAdapter = null;
          delete p.intent.members[0].explicitPurpose;
        }
        const ci = JSON.parse(p.canonicalIntent) as Record<string, any>;
        ci.adapter = 'agy-acp';
        ci.purpose = storedPurpose;
        if (ci.member) {
          ci.member.adapter = 'agy-acp';
          ci.member.purpose = storedPurpose;
        }
        p.canonicalIntent = JSON.stringify(ci);
        legacyDb.prepare('UPDATE posts SET payload_json = ? WHERE id = ?').run(JSON.stringify(p), row.id);
      }
    } finally {
      legacyDb.close();
    }

    const rLegacyCodex = await callTool(mcp, 13, 'overseer_dispatch', {
      requestId: 'req-r4-codex-slot',
      profile: 'codex-gpt',
      brief: 'check codex slot',
      projectPath: repoDir,
    });
    assert.equal(rLegacyCodex.ok, false);
    assert.equal(rLegacyCodex.error!['code'], ERROR_CODES.REQUEST_CONFLICT);

    const rLegacyHermes = await callTool(mcp, 14, 'overseer_dispatch', {
      requestId: 'req-r4-hermes-slot',
      workerId: 'hermes-acp',
      brief: 'check hermes slot',
      projectPath: repoDir,
    });
    assert.equal(rLegacyHermes.ok, false);
    assert.equal(rLegacyHermes.error!['code'], ERROR_CODES.REQUEST_CONFLICT);

    const rAgySlot = await callTool(mcp, 15, 'overseer_dispatch', {
      requestId: 'req-r4-agy-slot',
      profile: 'agy-acp',
      brief: 'check agy slot',
      projectPath: repoDir,
    });
    assert.equal(rAgySlot.ok, true);
    await waitRunTerminal(mcp, rAgySlot.data!['runId']);
    const rAgySlotReplay = await callTool(mcp, 16, 'overseer_dispatch', {
      requestId: 'req-r4-agy-slot',
      profile: 'agy-acp',
      brief: 'check agy slot',
      projectPath: repoDir,
    });
    assert.equal(rAgySlotReplay.ok, true);
    assert.equal(rAgySlotReplay.data!['replayed'], true);
  } finally {
    await sidecar.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('边界 3a/3b：file:// 拒绝远程 UNC host；overseer_submit_wait 各分支 maxRuns 与运行时校验 100% 一致', () => {
  // 3a: 本地 file:// 允许，远程 host 拒绝
  const localDir = os.tmpdir();
  assert.equal(path.resolve(assertAbsoluteLocalPathOrFileUri(pathToFileURL(localDir).href)), path.resolve(localDir));
  for (const remoteUri of [
    'file://example.invalid/share/folder',
    'file://10.0.0.1/c$/repo',
  ]) {
    assert.throws(
      () => assertAbsoluteLocalPathOrFileUri(remoteUri),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'remote_file_uri_host',
    );
    assert.throws(
      () => validateDispatchInput({ brief: 'x', projectPath: remoteUri }),
      InvalidParamsError,
    );
  }
  // localhost（大小写不敏感）允许正常解码
  if (process.platform === 'win32') {
    assert.equal(decodeLocalPathOrFileUri('file://LOCALHOST/C:/repo'), 'C:\\repo');
  } else {
    assert.equal(decodeLocalPathOrFileUri('file://LOCALHOST/tmp/repo'), '/tmp/repo');
  }

  // 3b: overseer_submit_wait 全分支 Schema 统一 maxRuns 上限为 64；运行时无 requestId 严格 1..64，带 requestId 允许 65..100 进入幂等查询且 >100 入口直拒
  const defs = buildCanonicalToolDefinitions('release');
  const swDef = defs.find((d) => d.name === 'overseer_submit_wait')!;
  const branches = (swDef.inputSchema.oneOf ?? []) as Array<Record<string, any>>;
  const dispatchBranches = branches.filter(
    (b) => !b['properties']?.['action'],
  );
  assert.equal(dispatchBranches.length, 4);
  for (const b of dispatchBranches) {
    assert.equal(b['properties']['maxRuns']['maximum'], 64);
  }
  const caseStartBranch = branches.find((b) => b['properties']?.['action']?.['const'] === 'start')!;
  assert.equal(caseStartBranch['properties']['maxRuns']['maximum'], 64);

  assert.doesNotThrow(() => validateSubmitWaitInput({ brief: 'ok', projectPath: localDir, maxRuns: 64 }));
  assert.throws(() => validateSubmitWaitInput({ brief: 'bad', projectPath: localDir, maxRuns: 65 }), InvalidParamsError);
  assert.doesNotThrow(() =>
    validateSubmitWaitInput({ requestId: 'req-sw-legacy-80', brief: 'replay', projectPath: localDir, maxRuns: 80 }),
  );
  assert.throws(
    () => validateSubmitWaitInput({ requestId: 'req-sw-101', brief: 'bad', projectPath: localDir, maxRuns: 101 }),
    InvalidParamsError,
  );
  assert.doesNotThrow(() =>
    validateSubmitWaitInput({ action: 'start', requestId: 'req-sw-64', brief: 'ok', projectPath: localDir, maxRuns: 64 }),
  );
  assert.doesNotThrow(() =>
    validateSubmitWaitInput({ action: 'start', requestId: 'req-sw-legacy-65', brief: 'replay', projectPath: localDir, maxRuns: 65 }),
  );
  assert.throws(
    () => validateSubmitWaitInput({ action: 'start', requestId: 'req-sw-101', brief: 'bad', projectPath: localDir, maxRuns: 101 }),
    InvalidParamsError,
  );
});

test('边界 3c：sidecar-ipc.json 缺失与损坏严格区分；migrate-v43 以 legacyKind 覆盖冲突的 payload.kind', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-v5-r4-3c-'));
  const DatabaseSync = await loadSqliteCtor();
  try {
    // ENOENT 视为离线
    const missingDir = path.join(tmpRoot, 'missing');
    fs.mkdirSync(missingDir, { recursive: true });
    await assertNoActiveLegacySidecar(missingDir);
    assert.deepEqual(await drainLegacySidecar(missingDir), { hadLegacy: false, drained: false });

    // 空文件 / 截断 JSON / 非对象 / 缺字段 一律 Fail-Closed 抛 BUSY/legacy_sidecar_uncertain
    for (const [name, content] of [
      ['empty', ''],
      ['truncated', '{"port":123'],
      ['array', '[]'],
      ['missing-fields', '{"port":99999}'],
    ] as const) {
      const badDir = path.join(tmpRoot, `bad-${name}`);
      fs.mkdirSync(badDir, { recursive: true });
      fs.writeFileSync(path.join(badDir, 'sidecar-ipc.json'), content, 'utf8');
      await assert.rejects(
        () => assertNoActiveLegacySidecar(badDir),
        (err: unknown) =>
          err instanceof ContractError &&
          err.code === ERROR_CODES.BUSY &&
          err.reason === 'legacy_sidecar_uncertain',
      );
      await assert.rejects(
        () => drainLegacySidecar(badDir),
        (err: unknown) =>
          err instanceof ContractError &&
          err.code === ERROR_CODES.BUSY &&
          err.reason === 'legacy_sidecar_uncertain',
      );
    }

    // migrate-v43: ask/handover 载荷若已含冲突 kind 字段，迁移后必须以 legacyKind 为准
    const dbPath = path.join(tmpRoot, 'legacy-v43.sqlite');
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      CREATE TABLE cases (
        id TEXT PRIMARY KEY, template TEXT NOT NULL, project_id TEXT NOT NULL, project_root TEXT NOT NULL,
        title TEXT NOT NULL, brief TEXT NOT NULL, actor_subject TEXT, conversation_id TEXT,
        config_json TEXT NOT NULL, members_json TEXT NOT NULL, state TEXT NOT NULL, reason TEXT,
        revision INTEGER NOT NULL, segment INTEGER NOT NULL, remaining_runs INTEGER NOT NULL,
        return_holds_json TEXT NOT NULL DEFAULT '{}', current_v INTEGER NOT NULL DEFAULT 0,
        current_q INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, closed_at INTEGER
      ) STRICT;
      CREATE TABLE workspaces (
        id TEXT PRIMARY KEY, checkout_key TEXT NOT NULL, checkout_root TEXT NOT NULL, repo_key TEXT NOT NULL,
        kind TEXT NOT NULL, base_commit TEXT, owner_case_id TEXT, writer_run_id TEXT,
        lifecycle_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE posts (
        id INTEGER PRIMARY KEY AUTOINCREMENT, case_id TEXT NOT NULL, segment INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('control','delivery','solicit','reply','ask','handover','broadcast')),
        from_member TEXT, to_members_json TEXT, ref_post_id INTEGER, source_run_id TEXT, request_id TEXT,
        payload_json TEXT NOT NULL, receipt_json TEXT, created_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE runs (
        id TEXT PRIMARY KEY, case_id TEXT NOT NULL, segment INTEGER NOT NULL, trigger_post_id INTEGER,
        member_id TEXT NOT NULL, workspace_id TEXT, adapter TEXT NOT NULL,
        purpose TEXT NOT NULL CHECK (purpose IN ('research','implement','review')),
        access TEXT NOT NULL, instance_id TEXT NOT NULL, input_json TEXT NOT NULL, execution_json TEXT NOT NULL,
        binding_json TEXT NOT NULL DEFAULT '{}', session_key TEXT, memory_key TEXT, turn_id TEXT,
        status TEXT NOT NULL, reason TEXT, send_state TEXT NOT NULL, activity_text TEXT, result_json TEXT,
        created_at INTEGER NOT NULL, started_at INTEGER, updated_at INTEGER NOT NULL, ended_at INTEGER, released_at INTEGER
      ) STRICT;
      PRAGMA user_version = 5;
    `);
    const now = Date.now();
    rawDb.prepare(`
      INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, revision, segment, remaining_runs, created_at, updated_at)
      VALUES ('case-1', 'salon', 'p1', ?, 't', 'b', '{}', '[]', 'closed', 1, 1, 0, ?, ?)
    `).run(tmpRoot, now, now);
    rawDb.prepare(`
      INSERT INTO posts (id, case_id, segment, kind, from_member, payload_json, created_at)
      VALUES (1, 'case-1', 1, 'ask', 'm1', ?, ?)
    `).run(JSON.stringify({ kind: 'spoofed', question: 'why' }), now);
    rawDb.prepare(`
      INSERT INTO posts (id, case_id, segment, kind, from_member, payload_json, created_at)
      VALUES (2, 'case-1', 1, 'handover', 'm1', ?, ?)
    `).run(JSON.stringify({ kind: 'other', note: 'pass' }), now);
    rawDb.close();

    const store = await openStore(dbPath);
    store.close();

    const checkDb = new DatabaseSync(dbPath);
    try {
      const rows = checkDb.prepare('SELECT id, kind, payload_json FROM posts ORDER BY id ASC').all() as Array<{
        id: number;
        kind: string;
        payload_json: string;
      }>;
      assert.equal(rows.length, 2);
      assert.equal(rows[0]!.kind, 'question');
      assert.equal(JSON.parse(rows[0]!.payload_json)['kind'], 'ask');
      assert.equal(JSON.parse(rows[0]!.payload_json)['question'], 'why');
      assert.equal(rows[1]!.kind, 'question');
      assert.equal(JSON.parse(rows[1]!.payload_json)['kind'], 'handover');
      assert.equal(JSON.parse(rows[1]!.payload_json)['note'], 'pass');
    } finally {
      checkDb.close();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('C8-3 跨 Run 产物授权边界：runs/A -> runs/B 符号链接/Junction、跨 Run 路径、非白名单扩展名与缺 source_run_id 均 Fail-Closed 拒读', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-c83-symlink-'));
  const runsDir = path.join(tmpRoot, 'runs-v4');
  const runBDir = path.join(runsDir, 'run-b');
  const runADir = path.join(runsDir, 'run-a');
  const runCDir = path.join(runsDir, 'run-c');
  fs.mkdirSync(runBDir, { recursive: true });
  fs.mkdirSync(runCDir, { recursive: true });

  const runBReport = path.join(runBDir, 'report.md');
  const runBDiff = path.join(runBDir, 'diff.patch');
  const runCSecretTxt = path.join(runCDir, 'secret.txt');
  fs.writeFileSync(runBReport, 'RUN_B_SECRET_REPORT\n', 'utf8');
  fs.writeFileSync(runBDiff, '--- a/x\n+++ b/x\n', 'utf8');
  fs.writeFileSync(runCSecretTxt, 'NOT_A_MARKDOWN_FILE\n', 'utf8');

  // 1. 构造 runs/run-a -> runs/run-b 目录 Junction/Symlink（受限沙盒 EPERM 时用 lstatSync + realpathSync.native 精确复现同一路径重定向）
  let realSymlink = false;
  try {
    fs.symlinkSync(runBDir, runADir, process.platform === 'win32' ? 'junction' : 'dir');
    realSymlink = true;
  } catch {
    fs.mkdirSync(runADir, { recursive: true });
  }
  const symlinkedRunAReport = path.join(runADir, 'report.md');
  const origLstat = fs.lstatSync;
  const origRealpathNative = fs.realpathSync.native;
  const resolvedRunADir = path.resolve(runADir).toLowerCase();
  const resolvedSymlinkReport = path.resolve(symlinkedRunAReport).toLowerCase();
  if (!realSymlink) {
    (fs as { lstatSync: typeof fs.lstatSync }).lstatSync = ((p: fs.PathLike, opts?: unknown) => {
      if (path.resolve(String(p)).toLowerCase() === resolvedRunADir) {
        return { isSymbolicLink: () => true, isDirectory: () => true, isFile: () => false } as fs.Stats;
      }
      return origLstat(p, opts as undefined);
    }) as typeof fs.lstatSync;
    (fs.realpathSync as { native: typeof fs.realpathSync.native }).native = ((
      p: fs.PathLike,
      opts?: unknown,
    ) => {
      const key = path.resolve(String(p)).toLowerCase();
      if (key === resolvedRunADir) return origRealpathNative(runBDir);
      if (key === resolvedSymlinkReport) return origRealpathNative(runBReport);
      return origRealpathNative(p, opts as undefined);
    }) as typeof fs.realpathSync.native;
  }

  const dbPath = path.join(tmpRoot, 'overseer-v4.sqlite');
  const store = await openStore(dbPath);
  const DatabaseSync = await loadSqliteCtor();
  try {
    // resolveAuthorizedArtifactPath 直接断言
    assert.equal(resolveAuthorizedArtifactPath(symlinkedRunAReport, 'report', 'run-a', runsDir), null);
    assert.equal(resolveAuthorizedArtifactPath(runBReport, 'report', 'run-c', runsDir), null);
    assert.equal(resolveAuthorizedArtifactPath(runCSecretTxt, 'report', 'run-c', runsDir), null);
    assert.ok(resolveAuthorizedArtifactPath(runBReport, 'report', 'run-b', runsDir));
    assert.ok(resolveAuthorizedArtifactPath(runBDiff, 'diff', 'run-b', runsDir));

    // 写入 run-a（指向 runs/run-a/report.md 经 junction 指向 run-b）、run-b（合法）、run-c（非白名单 secret.txt）与缺 source_run_id 帖子
    const raw = new DatabaseSync(dbPath);
    const nowIso = '2025-10-10T00:00:00.000Z';
    try {
      raw.prepare(`
        INSERT INTO cases (
          id, template, project_id, project_root, title, brief,
          config_json, members_json, state, revision, segment, remaining_runs,
          return_holds_json, current_v, current_q, created_at, updated_at
        ) VALUES ('case-c83', 'single', 'proj-c83', ?, 'c83', 'c83', '{}', '[]', 'closed', 1, 1, 0, '{}', 0, 0, ?, ?)
      `).run(tmpRoot, nowIso, nowIso);
      const insRun = raw.prepare(`
        INSERT INTO runs (
          id, case_id, segment, member_id, adapter, purpose, access, instance_id,
          input_json, execution_json, binding_json, status, send_state, result_json,
          created_at, updated_at, ended_at, released_at
        ) VALUES (?, 'case-c83', 1, 'm1', 'agy-acp', 'consult', 'read', 'sc-1',
                  '{}', '{}', '{}', 'completed', 'bound', ?, ?, ?, ?, ?)
      `);
      insRun.run('run-a', JSON.stringify({ reportPath: symlinkedRunAReport }), nowIso, nowIso, nowIso, nowIso);
      insRun.run('run-b', JSON.stringify({ reportPath: runBReport, diffPath: runBDiff }), nowIso, nowIso, nowIso, nowIso);
      insRun.run('run-c', JSON.stringify({ reportPath: runCSecretTxt }), nowIso, nowIso, nowIso, nowIso);
      raw.prepare(`
        INSERT INTO posts (id, case_id, segment, kind, from_member, source_run_id, payload_json, created_at)
        VALUES
          (501, 'case-c83', 1, 'delivery', 'm1', 'run-b', ?, ?),
          (502, 'case-c83', 1, 'delivery', 'm1', NULL, ?, ?)
      `).run(
        JSON.stringify({ reportPath: runBReport }),
        nowIso,
        JSON.stringify({ reportPath: runBReport }),
        nowIso,
      );
    } finally {
      raw.close();
    }

    // queryArtifactView：runs/run-a -> runs/run-b junction 跨 Run 拒读
    assert.throws(
      () => store.queryArtifactView({ runId: 'run-a', kind: 'report', runsDir }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'artifact_path_escape',
    );
    // queryBoardArtifactSlice：同样拒读返回空串 0 字节
    const boardSlice = store.queryBoardArtifactSlice({ runId: 'run-a', artifactKind: 'report', runsDir });
    assert.equal(boardSlice.content, '');
    assert.equal(boardSlice.totalBytes, 0);

    // 非白名单扩展名 secret.txt 拒读
    assert.throws(
      () => store.queryArtifactView({ runId: 'run-c', kind: 'report', runsDir }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'artifact_path_escape',
    );

    // postId 缺 source_run_id（502）Fail-Closed 拒读；有合法 source_run_id（501）成功读取
    assert.throws(
      () => store.queryArtifactView({ postId: 502, kind: 'report', runsDir }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'artifact_path_escape',
    );
    const okPost = store.queryArtifactView({ postId: 501, kind: 'report', runsDir });
    assert.equal(okPost.runId, 'run-b');
    assert.equal(okPost.content, 'RUN_B_SECRET_REPORT\n');

    const okDiff = store.queryArtifactView({ runId: 'run-b', kind: 'diff', runsDir });
    assert.equal(okDiff.content, '--- a/x\n+++ b/x\n');
  } finally {
    (fs as { lstatSync: typeof fs.lstatSync }).lstatSync = origLstat;
    (fs.realpathSync as { native: typeof fs.realpathSync.native }).native = origRealpathNative;
    store.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
