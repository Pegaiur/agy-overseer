// tests/integration/v5-release-p0-regressions.test.ts — v5.0.0 推版前 P0 回归测试：ovsr-peer env:[] 与 v4.4.1 旧工作树迁移后 reuse 重挂

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  compileCasePlan,
} from '@ovsr/protocol';
import {
  createSignalsStore,
  probeWorkspace,
  realpathSafe,
} from '@ovsr/platform';
import {
  DriverRegistry,
  createFakeDriver,
  createWorktreeManager,
} from '@ovsr/drivers';
import { openStore } from '@ovsr/store';
import { CaseEngine, SidecarService } from '@ovsr/sidecar';
import { PeerInlineHub } from '../../packages/sidecar/src/peer-inline.ts';
import { prepareRunBeforeDriverStart } from '../../packages/sidecar/src/dispatch-context.ts';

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

const LEGACY_V441_DDL = `
CREATE TABLE cases (
  id TEXT PRIMARY KEY,
  template TEXT NOT NULL CHECK(template IN ('single', 'consult', 'review_loop', 'salon')),
  project_id TEXT NOT NULL,
  project_root TEXT NOT NULL,
  title TEXT NOT NULL,
  brief TEXT NOT NULL,
  actor_subject TEXT,
  conversation_id TEXT,
  config_json TEXT NOT NULL CHECK(json_valid(config_json)),
  members_json TEXT NOT NULL CHECK(json_valid(members_json)),
  state TEXT NOT NULL CHECK(state IN ('running', 'waiting', 'closed')),
  reason TEXT,
  revision INTEGER NOT NULL CHECK(revision >= 1),
  segment INTEGER NOT NULL CHECK(segment >= 1),
  remaining_runs INTEGER NOT NULL CHECK(remaining_runs >= 0),
  return_holds_json TEXT,
  current_v INTEGER,
  current_q INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  closed_at INTEGER
) STRICT;

CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  checkout_key TEXT NOT NULL UNIQUE,
  checkout_root TEXT NOT NULL,
  repo_key TEXT,
  kind TEXT NOT NULL CHECK(kind IN ('direct', 'worktree')),
  base_commit TEXT,
  owner_case_id TEXT REFERENCES cases(id),
  writer_run_id TEXT,
  lifecycle_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  case_id TEXT NOT NULL REFERENCES cases(id),
  segment INTEGER NOT NULL CHECK(segment >= 1),
  kind TEXT NOT NULL CHECK(kind IN ('control', 'delivery', 'solicit', 'reply', 'ask', 'handover', 'broadcast')),
  from_member TEXT,
  to_members_json TEXT CHECK(to_members_json IS NULL OR json_valid(to_members_json)),
  ref_post_id INTEGER REFERENCES posts(id),
  source_run_id TEXT,
  request_id TEXT,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  receipt_json TEXT CHECK(receipt_json IS NULL OR json_valid(receipt_json)),
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL REFERENCES cases(id),
  segment INTEGER NOT NULL CHECK(segment >= 1),
  trigger_post_id INTEGER REFERENCES posts(id),
  member_id TEXT NOT NULL,
  workspace_id TEXT REFERENCES workspaces(id),
  adapter TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK(purpose IN ('research', 'implement', 'review')),
  access TEXT NOT NULL CHECK(access IN ('read', 'write')),
  instance_id TEXT NOT NULL,
  input_json TEXT NOT NULL CHECK(json_valid(input_json)),
  execution_json TEXT NOT NULL CHECK(json_valid(execution_json)),
  binding_json TEXT,
  session_key TEXT,
  memory_key TEXT,
  turn_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('starting', 'running', 'stopping', 'completed', 'blocked', 'failed', 'cancelled', 'unknown')),
  reason TEXT,
  send_state TEXT NOT NULL CHECK(send_state IN ('none', 'sending', 'bound')),
  activity_text TEXT,
  result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  updated_at INTEGER NOT NULL,
  ended_at INTEGER,
  released_at INTEGER
) STRICT;

CREATE UNIQUE INDEX posts_request_uq ON posts(request_id) WHERE request_id IS NOT NULL;
CREATE INDEX cases_list_idx ON cases(updated_at DESC, id DESC);
CREATE INDEX runs_case_idx ON runs(case_id, created_at ASC, id ASC);
CREATE INDEX posts_case_idx ON posts(case_id, id ASC);
PRAGMA user_version = 5;
`;

function initGitRepo(dir: string): string {
  const opts = { cwd: dir, stdio: 'pipe' as const };
  execFileSync('git', ['init', '-b', 'main'], opts);
  execFileSync('git', ['config', 'user.email', 'test@ovsr.local'], opts);
  execFileSync('git', ['config', 'user.name', 'OVSR Test'], opts);
  fs.writeFileSync(path.join(dir, 'app.ts'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], opts);
  execFileSync('git', ['commit', '-m', 'init'], opts);
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`waitUntil 超时（${timeoutMs}ms）。`);
}

test('P0-A1：PeerInlineHub.prepareForParentRun 构造的 ovsr-peer mcpServers 必须包含 env: []', async () => {
  const store = await openStore(':memory:');
  try {
    const drivers = new DriverRegistry().registerAdapter(
      createFakeDriver({
        id: 'hermes-acp',
        capabilities: { stop: 'protocol', inlinePeer: true },
      }),
    );
    const hub = new PeerInlineHub({
      instanceId: 'sc-peer-env',
      store,
      drivers,
      launchChildRun: () => {},
      cancelChildRun: () => {},
    });
    hub.setEndpoint({
      port: 43210,
      mcpEntryPath: 'C:/plugin/runtime/run-mcp.mjs',
      profile: 'next',
    });

    const plan = compileCasePlan({
      template: 'consult',
      brief: 'check peer env',
      peerMode: 'inline',
      members: [
        { id: 'h1', role: 'advisor', workerId: 'hermes-acp', adapter: 'hermes-acp', inlinePeer: true, canAsk: ['h2'] },
        { id: 'h2', role: 'advisor', workerId: 'hermes-acp', adapter: 'hermes-acp', inlinePeer: true },
      ],
    });
    const prep = hub.prepareForParentRun({
      parentRunId: 'run-parent-1',
      caseId: 'case-peer-1',
      segment: 1,
      plan,
      member: plan.members[0]!,
      workspaceId: null,
    });

    assert.equal(prep.inlinePeerActive, true);
    assert.ok(Array.isArray(prep.mcpServers) && prep.mcpServers.length === 1);
    assert.equal(prep.mcpServers[0]!['name'], 'ovsr-peer');
    assert.deepEqual(prep.mcpServers[0]!['env'], []);
  } finally {
    store.close();
  }
});

test('P0-A2：v4.4.1 旧 worktree（缺失 sourceCheckoutRoot + 反斜杠 checkoutKey）迁移后可从原仓 reuse 成功，且跨仓与真实漂移仍被拒绝', async () => {
  const DatabaseSync = await loadSqliteCtor();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-p0-v441-reuse-'));
  const repoA = path.join(tmpRoot, 'repoA');
  const repoB = path.join(tmpRoot, 'repoB');
  const wtDir = path.join(tmpRoot, 'wt-legacy-a');
  const dataDir = path.join(tmpRoot, 'data');
  const runsDir = path.join(dataDir, 'runs-v4');
  const signalsDir = path.join(dataDir, 'signals');
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const baseCommitA = initGitRepo(repoA);
  initGitRepo(repoB);
  execFileSync('git', ['worktree', 'add', '--detach', wtDir, baseCommitA], {
    cwd: repoA,
    stdio: 'pipe',
  });

  const realRepoA = realpathSafe(repoA);
  const realWtDir = realpathSafe(wtDir);
  const winBackslashWt = realWtDir.replaceAll('/', '\\');
  const winBackslashRepoA = realRepoA.replaceAll('/', '\\');
  const winBackslashCommonA = path.join(realRepoA, '.git').replaceAll('/', '\\');
  const dbPath = path.join(dataDir, 'overseer-v4.sqlite');

  // 1. 构造 v4.4.1 风格旧库：worktree 缺失 sourceCheckoutRoot、owner_case_id 已释放为 NULL，
  //    仅历史 runs->cases 关联到原仓 repoA，且 checkout_key / repo_key 使用 Windows 反斜杠格式
  const seedDb = new DatabaseSync(dbPath);
  const ts = 1_760_000_000_000;
  try {
    seedDb.exec('PRAGMA foreign_keys = ON;');
    seedDb.exec(LEGACY_V441_DDL);
    seedDb.prepare(
      `INSERT INTO cases (
        id, template, project_id, project_root, title, brief, config_json, members_json,
        state, reason, revision, segment, remaining_runs, return_holds_json,
        current_v, current_q, created_at, updated_at, closed_at
      ) VALUES (?, 'review_loop', 'repoa', ?, 'Legacy v4.4.1 WT Case', 'legacy brief', '{}', '[]',
        'closed', NULL, 2, 1, 0, NULL, NULL, NULL, ?, ?, ?)`,
    ).run('case-v441-wt', winBackslashRepoA, ts, ts + 2000, ts + 2000);

    seedDb.prepare(
      `INSERT INTO workspaces (
        id, checkout_key, checkout_root, repo_key, kind, base_commit,
        owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'worktree', ?, NULL, NULL, ?, ?, ?)`,
    ).run(
      'ws-v441-wt',
      `git:${winBackslashWt.toLowerCase()}`,
      winBackslashWt,
      `git-common:${winBackslashCommonA.toLowerCase()}`,
      baseCommitA,
      JSON.stringify({ worktreePath: winBackslashWt, worktreeCwd: winBackslashWt, cwdRel: '.' }),
      ts,
      ts + 1000,
    );

    seedDb.prepare(
      `INSERT INTO runs (
        id, case_id, segment, trigger_post_id, member_id, workspace_id,
        adapter, purpose, access, instance_id, input_json, execution_json,
        binding_json, session_key, memory_key, turn_id, status, reason,
        send_state, activity_text, result_json,
        created_at, started_at, updated_at, ended_at, released_at
      ) VALUES (?, 'case-v441-wt', 1, NULL, 'author', 'ws-v441-wt',
        'agy-acp', 'implement', 'write', 'old-v441-sc', '{}', '{}', '{}', NULL, NULL, NULL,
        'completed', NULL, 'bound', 'done', '{}', ?, ?, ?, ?, ?)`,
    ).run('run-v441-wt-1', ts, ts + 100, ts + 1000, ts + 1000, ts + 1000);
  } finally {
    seedDb.close();
  }

  const store = await openStore(dbPath);
  const worktreeManager = createWorktreeManager({ baseTempDir: tmpRoot, runsDir });
  const executedCwds: string[] = [];
  const driver = createFakeDriver({
    id: 'agy-acp',
    capabilities: { stop: 'protocol', supportsWorktree: true, inlinePeer: true },
    onStart: async (ctrl, ctx) => {
      await ctrl.triggerBeforeSend();
      await ctrl.triggerStarted();
      executedCwds.push(ctx.cwd ?? '');
      ctrl.complete({ reportText: 'reused-ok' });
    },
  });
  const registry = new DriverRegistry().registerAdapter(driver);
  const signals = createSignalsStore(signalsDir);
  const engine = new CaseEngine({
    instanceId: 'sc-v5-reuse',
    store,
    drivers: registry,
    signals,
    runsDir,
    worktreeManager,
  });
  const service = new SidecarService({
    engine,
    store,
    drivers: registry,
    worktreeManager,
    probeWorkspaceFn: probeWorkspace,
  });

  try {
    // 2. 迁移后已自动回填 sourceCheckoutRoot
    const migratedWs = store.queryWorkspace('ws-v441-wt');
    assert.ok(migratedWs);
    assert.equal(
      String(migratedWs.lifecycle['sourceCheckoutRoot'] ?? '').replaceAll('\\', '/').toLowerCase(),
      realRepoA.replaceAll('\\', '/').toLowerCase(),
    );

    // 3. 从原仓 repoA 发起多成员 reuse -> 成功进入执行并完成（不误报 source_checkout_mismatch 或 worktree_identity_drift）
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-reuse-v441-ok',
        template: 'consult',
        brief: 'reattach migrated v4.4.1 worktree',
        projectPath: repoA,
        workspace: { mode: 'reuse', workspaceId: 'ws-v441-wt' },
        members: [{ id: 'm1', role: 'advisor', workerId: 'agy-acp', adapter: 'agy-acp', access: 'read' }],
      },
    })) as { accepted: boolean; caseId: string; runIds: string[] };
    assert.equal(started.accepted, true);
    await waitUntil(() => store.queryRunStatus(started.runIds[0]!)?.status === 'completed');
    assert.equal(executedCwds.length, 1);

    // 4. 即使已迁移库中 lifecycle 仍缺失 sourceCheckoutRoot，service-case-multi 也能从关联项目根/repoKey 恢复，同时严格拒绝跨仓 repoB
    const rawDb = new DatabaseSync(dbPath);
    try {
      rawDb
        .prepare(`UPDATE workspaces SET lifecycle_json = '{}' WHERE id = 'ws-v441-wt'`)
        .run();
    } finally {
      rawDb.close();
    }

    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'start',
            requestId: 'req-reuse-cross-repo-reject',
            template: 'consult',
            brief: 'cross repo reuse must fail',
            projectPath: repoB,
            workspace: { mode: 'reuse', workspaceId: 'ws-v441-wt' },
            members: [{ id: 'm1', role: 'advisor', workerId: 'agy-acp', adapter: 'agy-acp', access: 'read' }],
          },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'source_checkout_mismatch',
    );

    const startedFallback = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-reuse-v441-fallback-ok',
        template: 'consult',
        brief: 'reattach when lifecycle lacks sourceCheckoutRoot',
        projectPath: repoA,
        workspace: { mode: 'reuse', workspaceId: 'ws-v441-wt' },
        members: [{ id: 'm1', role: 'advisor', workerId: 'agy-acp', adapter: 'agy-acp', access: 'read' }],
      },
    })) as { accepted: boolean; runIds: string[] };
    assert.equal(startedFallback.accepted, true);
    await waitUntil(() => store.queryRunStatus(startedFallback.runIds[0]!)?.status === 'completed');

    // 5. 真实检出身份漂移（expectedLockedCheckout.checkoutKey 指向其他工作树）仍必须被拒报 worktree_identity_drift
    const driftRes = await prepareRunBeforeDriverStart({
      req: {
        runId: 'run-drift-check',
        caseId: started.caseId,
        segment: 1,
        memberId: 'm1',
        role: 'advisor',
        adapter: 'agy-acp',
        purpose: 'research',
        access: 'read',
        brief: 'drift check',
        ephemeralTriState: 'unspecified',
        cwd: realWtDir,
        cwdRel: '.',
        reuseWorktree: {
          worktreePath: realWtDir,
          expectedCheckoutRoot: realRepoA,
          cwdRel: '.',
          baselineCommit: baseCommitA,
        },
        expectedLockedCheckout: {
          checkoutRoot: realWtDir,
          checkoutKey: `git:${path.join(tmpRoot, 'wt-different-path').replaceAll('/', '\\').toLowerCase()}`,
          sourceCheckoutRoot: realRepoA,
        },
      },
      instanceId: 'sc-v5-reuse',
      store,
      runsDir,
      worktreeManager,
      onAfterReuseAttach: async () => {},
    });
    assert.equal(driftRes.ok, false);
    if (!driftRes.ok) {
      assert.equal(driftRes.reason, 'worktree_identity_drift');
    }
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('P0-A2b：v4.4.1 从仓库子目录发起的旧 worktree 迁移后从 config_json.workspace.checkoutRoot 恢复来源根，原仓重挂成功并在子目录执行', async () => {
  const DatabaseSync = await loadSqliteCtor();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-p0-v441-subdir-reuse-'));
  const repoA = path.join(tmpRoot, 'repoA');
  const repoB = path.join(tmpRoot, 'repoB');
  const wtDir = path.join(tmpRoot, 'wt-legacy-subdir');
  const dataDir = path.join(tmpRoot, 'data');
  const runsDir = path.join(dataDir, 'runs-v4');
  const signalsDir = path.join(dataDir, 'signals');
  fs.mkdirSync(path.join(repoA, 'packages', 'ui'), { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  fs.writeFileSync(path.join(repoA, 'packages', 'ui', 'index.ts'), 'export const x = 1;\n', 'utf8');
  const baseCommitA = initGitRepo(repoA);
  initGitRepo(repoB);
  execFileSync('git', ['worktree', 'add', '--detach', wtDir, baseCommitA], {
    cwd: repoA,
    stdio: 'pipe',
  });

  const realRepoA = realpathSafe(repoA);
  const realRepoASubdir = path.join(realRepoA, 'packages', 'ui');
  const realWtDir = realpathSafe(wtDir);
  const realWtSubdir = path.join(realWtDir, 'packages', 'ui');
  const winBackslashWt = realWtDir.replaceAll('/', '\\');
  const winBackslashWtSubdir = realWtSubdir.replaceAll('/', '\\');
  const winBackslashRepoA = realRepoA.replaceAll('/', '\\');
  const winBackslashRepoASubdir = realRepoASubdir.replaceAll('/', '\\');
  const winBackslashCommonA = path.join(realRepoA, '.git').replaceAll('/', '\\');
  const dbPath = path.join(dataDir, 'overseer-v4.sqlite');

  const seedDb = new DatabaseSync(dbPath);
  const ts = 1_760_000_000_000;
  try {
    seedDb.exec('PRAGMA foreign_keys = ON;');
    seedDb.exec(LEGACY_V441_DDL);
    seedDb.prepare(
      `INSERT INTO cases (
        id, template, project_id, project_root, title, brief, config_json, members_json,
        state, reason, revision, segment, remaining_runs, return_holds_json,
        current_v, current_q, created_at, updated_at, closed_at
      ) VALUES (?, 'review_loop', 'ui', ?, 'Legacy v4.4.1 Subdir WT Case', 'legacy brief', ?, '[]',
        'closed', NULL, 2, 1, 0, NULL, NULL, NULL, ?, ?, ?)`,
    ).run(
      'case-v441-subdir-wt',
      winBackslashRepoASubdir,
      JSON.stringify({
        workspace: {
          mode: 'worktree',
          cwd: winBackslashRepoASubdir,
          checkoutRoot: winBackslashRepoA,
          cwdRel: 'packages/ui',
        },
      }),
      ts,
      ts + 2000,
      ts + 2000,
    );

    seedDb.prepare(
      `INSERT INTO workspaces (
        id, checkout_key, checkout_root, repo_key, kind, base_commit,
        owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'worktree', ?, NULL, NULL, ?, ?, ?)`,
    ).run(
      'ws-v441-subdir-wt',
      `git:${winBackslashWt.toLowerCase()}`,
      winBackslashWt,
      `git-common:${winBackslashCommonA.toLowerCase()}`,
      baseCommitA,
      JSON.stringify({
        worktreePath: winBackslashWt,
        worktreeCwd: winBackslashWtSubdir,
        cwdRel: 'packages/ui',
      }),
      ts,
      ts + 1000,
    );

    seedDb.prepare(
      `INSERT INTO runs (
        id, case_id, segment, trigger_post_id, member_id, workspace_id,
        adapter, purpose, access, instance_id, input_json, execution_json,
        binding_json, session_key, memory_key, turn_id, status, reason,
        send_state, activity_text, result_json,
        created_at, started_at, updated_at, ended_at, released_at
      ) VALUES (?, 'case-v441-subdir-wt', 1, NULL, 'author', 'ws-v441-subdir-wt',
        'agy-acp', 'implement', 'write', 'old-v441-sc', '{}', '{}', '{}', NULL, NULL, NULL,
        'completed', NULL, 'bound', 'done', '{}', ?, ?, ?, ?, ?)`,
    ).run('run-v441-subdir-wt-1', ts, ts + 100, ts + 1000, ts + 1000, ts + 1000);
  } finally {
    seedDb.close();
  }

  const store = await openStore(dbPath);
  const worktreeManager = createWorktreeManager({ baseTempDir: tmpRoot, runsDir });
  const executedCwds: string[] = [];
  const driver = createFakeDriver({
    id: 'agy-acp',
    capabilities: { stop: 'protocol', supportsWorktree: true, inlinePeer: true },
    onStart: async (ctrl, ctx) => {
      await ctrl.triggerBeforeSend();
      await ctrl.triggerStarted();
      executedCwds.push(ctx.worktree?.worktreeCwd ?? ctx.cwd ?? '');
      ctrl.complete({ reportText: 'subdir-reused-ok' });
    },
  });
  const registry = new DriverRegistry().registerAdapter(driver);
  const signals = createSignalsStore(signalsDir);
  const engine = new CaseEngine({
    instanceId: 'sc-v5-subdir-reuse',
    store,
    drivers: registry,
    signals,
    runsDir,
    worktreeManager,
  });
  const service = new SidecarService({
    engine,
    store,
    drivers: registry,
    worktreeManager,
    probeWorkspaceFn: probeWorkspace,
  });

  try {
    // 1. 迁移后 sourceCheckoutRoot 必须恢复为真实检出根 repoA，而非子目录 repoA/packages/ui
    const migratedWs = store.queryWorkspace('ws-v441-subdir-wt');
    assert.ok(migratedWs);
    assert.equal(
      String(migratedWs.lifecycle['sourceCheckoutRoot'] ?? '').replaceAll('\\', '/').toLowerCase(),
      realRepoA.replaceAll('\\', '/').toLowerCase(),
    );

    // 2. 复挂统一三态优先级：显式传原仓根 -> cwdRel='.' 在工作树根执行；省略路径 -> 回落 lifecycle.cwdRel 在 packages/ui 执行
    const startedRoot = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-reuse-v441-subdir-root-ok',
        template: 'consult',
        brief: 'reattach migrated subdirectory v4.4.1 worktree at repo root',
        projectPath: repoA,
        workspace: { mode: 'reuse', workspaceId: 'ws-v441-subdir-wt' },
        members: [{ id: 'm1', role: 'advisor', workerId: 'agy-acp', adapter: 'agy-acp', access: 'read' }],
      },
    })) as { accepted: boolean; runIds: string[] };
    assert.equal(startedRoot.accepted, true);
    await waitUntil(() => store.queryRunStatus(startedRoot.runIds[0]!)?.status === 'completed');
    assert.equal(executedCwds.length, 1);
    assert.equal(
      executedCwds[0]!.replaceAll('\\', '/').toLowerCase(),
      realWtDir.replaceAll('\\', '/').toLowerCase(),
    );

    const startedOmitted = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-reuse-v441-subdir-omitted-ok',
        template: 'consult',
        brief: 'reattach migrated subdirectory v4.4.1 worktree omitting path',
        workspace: { mode: 'reuse', workspaceId: 'ws-v441-subdir-wt' },
        members: [{ id: 'm1', role: 'advisor', workerId: 'agy-acp', adapter: 'agy-acp', access: 'read' }],
      },
    })) as { accepted: boolean; runIds: string[] };
    assert.equal(startedOmitted.accepted, true);
    await waitUntil(() => store.queryRunStatus(startedOmitted.runIds[0]!)?.status === 'completed');
    assert.equal(executedCwds.length, 2);
    assert.equal(
      executedCwds[1]!.replaceAll('\\', '/').toLowerCase(),
      realWtSubdir.replaceAll('\\', '/').toLowerCase(),
    );

    // 3. 即使已迁移库中 lifecycle 缺失 sourceCheckoutRoot（仅保留子目录项目记录），跨仓 repoB 仍被拒，原仓 repoA 可恢复重挂
    const rawDb = new DatabaseSync(dbPath);
    try {
      rawDb
        .prepare(`UPDATE workspaces SET lifecycle_json = '{}' WHERE id = 'ws-v441-subdir-wt'`)
        .run();
    } finally {
      rawDb.close();
    }

    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'start',
            requestId: 'req-reuse-subdir-cross-repo-reject',
            template: 'consult',
            brief: 'cross repo reuse must fail',
            projectPath: repoB,
            workspace: { mode: 'reuse', workspaceId: 'ws-v441-subdir-wt' },
            members: [{ id: 'm1', role: 'advisor', workerId: 'agy-acp', adapter: 'agy-acp', access: 'read' }],
          },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'source_checkout_mismatch',
    );

    const startedFallback = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-reuse-subdir-fallback-ok',
        template: 'consult',
        brief: 'reattach subdirectory worktree without persisted sourceCheckoutRoot',
        projectPath: repoA,
        workspace: { mode: 'reuse', workspaceId: 'ws-v441-subdir-wt' },
        members: [{ id: 'm1', role: 'advisor', workerId: 'agy-acp', adapter: 'agy-acp', access: 'read' }],
      },
    })) as { accepted: boolean; runIds: string[] };
    assert.equal(startedFallback.accepted, true);
    await waitUntil(() => store.queryRunStatus(startedFallback.runIds[0]!)?.status === 'completed');
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
