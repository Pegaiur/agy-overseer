// tests/integration/v5-selfcheck-fixes.test.ts — AGY 实机自检 3 项修复回归（CSS 双栏、跨版本仓库合并、Run 终态 activityText）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DriverRegistry,
  type DriverAdapter,
} from '@ovsr/drivers';
import {
  BLIND_HIDDEN_ACTIVITY_TEXT,
  openStore,
} from '@ovsr/store';
import {
  collectRepoProjectIdAliases,
  normalizeRepoIdentity,
  resolveProjectIdForRepo,
} from '../../packages/sidecar/src/project-id.ts';
import { handleMultiTemplateCaseStart } from '../../packages/sidecar/src/service-case-multi.ts';
import { CaseEngine } from '../../packages/sidecar/src/case-engine.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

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

test('board.css 包含宽屏双栏独立滚动、窄屏内联详情与 >=920px 媒体查询协同规则', () => {
  const css = fs.readFileSync(path.join(REPO_ROOT, 'packages/ui/src/board.css'), 'utf8');
  assert.ok(css.includes('height: 100vh;'));
  assert.ok(css.includes('max-height: 100vh;'));
  assert.ok(css.includes('minmax(360px, 1.05fr) minmax(380px, 1fr)'));
  assert.ok(css.includes('overflow-y: auto;'));
  assert.ok(css.includes('.ov-inline-detail'));
  assert.ok(css.includes('@media (min-width: 920px)'));
});

test('跨版本同仓库 projectId 复用、可读 slug 生成、direct workspace 去重与 queryProjectsView 聚合合并', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-selfcheck-proj-'));
  const dbPath = path.join(tmpDir, 'overseer-v4.sqlite');
  const store = await openStore(dbPath);
  const DatabaseSync = await loadSqliteCtor();
  const rawDb = new DatabaseSync(dbPath);

  try {
    // 种子：模拟 v4.3.0 迁移记录（反斜杠 + 可读 projectId）与 v5.0.0 分裂记录（正斜杠 + proj-<hash>）
    rawDb.prepare(
      `INSERT INTO cases (
         id, template, project_id, project_root, title, brief, config_json, members_json,
         state, reason, revision, segment, remaining_runs, return_holds_json,
         current_v, current_q, created_at, updated_at, closed_at
       ) VALUES (?, 'single', ?, ?, ?, 'brief', '{}', '[]', ?, NULL, 1, 1, 2, '{}', 0, 0, ?, ?, ?)`,
    ).run(
      'case-v43',
      'agy-overseer-next',
      'W:\\dev\\repos\\agy-overseer-next',
      'Legacy v4.3 case',
      'closed',
      '2026-01-01T00:00:00.000Z',
      '2026-01-02T00:00:00.000Z',
      '2026-01-02T00:00:00.000Z',
    );
    rawDb.prepare(
      `INSERT INTO cases (
         id, template, project_id, project_root, title, brief, config_json, members_json,
         state, reason, revision, segment, remaining_runs, return_holds_json,
         current_v, current_q, created_at, updated_at, closed_at
       ) VALUES (?, 'single', ?, ?, ?, 'brief', '{}', '[]', ?, NULL, 1, 1, 2, '{}', 0, 0, ?, ?, NULL)`,
    ).run(
      'case-v50',
      'proj-fece7d0cdbbe',
      'W:/dev/repos/agy-overseer-next',
      'Split v5.0 case',
      'waiting',
      '2026-01-03T00:00:00.000Z',
      '2026-01-05T00:00:00.000Z',
    );
    // 种子：v4.3.0 反斜杠 direct workspace
    rawDb.prepare(
      `INSERT INTO workspaces (
         id, checkout_key, checkout_root, repo_key, kind, base_commit,
         owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'direct', NULL, NULL, NULL, '{}', ?, ?)`,
    ).run(
      'ws-v43-direct',
      'git:W:\\dev\\repos\\agy-overseer-next',
      'W:\\dev\\repos\\agy-overseer-next',
      'git:W:\\dev\\repos\\agy-overseer-next\\.git',
      '2026-01-01T00:00:00.000Z',
      '2026-01-02T00:00:00.000Z',
    );

    // 1. queryProjectsView 自动按规范化路径合并聚合（优先非 proj- 可读 ID，累加计数、取最新更新时间）
    const pvAll = store.queryProjectsView();
    assert.equal(pvAll.projects.length, 1);
    assert.equal(pvAll.projects[0]!.projectId, 'agy-overseer-next');
    assert.equal(pvAll.projects[0]!.caseCount, 2);
    assert.equal(pvAll.projects[0]!.activeCaseCount, 1);
    assert.equal(pvAll.projects[0]!.lastUpdatedAt, '2026-01-05T00:00:00.000Z');

    // 按历史 hash projectId 查询也能命中合并项目
    const pvByHash = store.queryProjectsView({ projectId: 'proj-fece7d0cdbbe' });
    assert.equal(pvByHash.projects.length, 1);
    assert.equal(pvByHash.projects[0]!.projectId, 'agy-overseer-next');
    assert.equal(pvByHash.projects[0]!.caseCount, 2);

    // 2. resolveProjectIdForRepo：复用已有非 proj- ID；全新仓库生成可读 slug；同名不同路径加短 hash 消歧
    assert.equal(
      resolveProjectIdForRepo({
        store,
        repoKey: 'git:w:/dev/repos/agy-overseer-next/.git',
        projectRoot: 'W:/dev/repos/agy-overseer-next',
      }),
      'agy-overseer-next',
    );
    assert.equal(
      resolveProjectIdForRepo({
        store,
        repoKey: 'git:w:/dev/repos/brand-new-repo/.git',
        projectRoot: 'W:/dev/repos/brand-new-repo',
      }),
      'brand-new-repo',
    );
    const disambiguated = resolveProjectIdForRepo({
      store,
      repoKey: 'git:d:/other/agy-overseer-next/.git',
      projectRoot: 'D:/other/agy-overseer-next',
    });
    assert.match(disambiguated, /^agy-overseer-next-[0-9a-f]{6}$/);

    // 中文仓库保留可读 basename，仅同名不同路径冲突时追加短 hash 消歧
    assert.equal(
      resolveProjectIdForRepo({
        store,
        repoKey: 'git:w:/dev/repos/中文项目/.git',
        projectRoot: 'W:/dev/repos/中文项目',
      }),
      '中文项目',
    );
    assert.match(
      resolveProjectIdForRepo({
        store: {
          listProjects: () => [
            {
              projectId: '中文项目',
              projectRoot: 'W:/dev/repos/中文项目',
              caseCount: 1,
              activeCaseCount: 0,
              lastUpdatedAt: '2026-01-01T00:00:00.000Z',
            },
          ],
        },
        repoKey: 'git:d:/other/中文项目/.git',
        projectRoot: 'D:/other/中文项目',
      }),
      /^中文项目-[0-9a-f]{6}$/,
    );
    assert.equal(
      normalizeRepoIdentity('git-common:W:\\dev\\repos\\agy-overseer-next\\.git'),
      normalizeRepoIdentity('git:w:/dev/repos/agy-overseer-next/.git'),
    );
    assert.equal(
      collectRepoProjectIdAliases({
        store,
        repoKey: 'git-common:W:\\dev\\repos\\agy-overseer-next\\.git',
        projectRoot: 'W:/dev/repos/agy-overseer-next',
      }).has('proj-fece7d0cdbbe'),
      true,
    );

    // 3. 新建 Case 使用正斜杠 + 小写盘符路径，应复用既有反斜杠 direct workspace，不新建重复记录
    store.startCase({
      requestId: 'req-reuse-ws-single',
      instanceId: 'inst-1',
      projectId: 'agy-overseer-next',
      projectRoot: 'W:/dev/repos/agy-overseer-next',
      frozenCwd: 'w:/dev/repos/agy-overseer-next',
      title: 'Reuse direct ws',
      brief: 'test',
      canonicalIntent: 'single:reuse-ws',
      adapter: 'agy-acp',
      purpose: 'research',
      access: 'read',
      workspace: {
        cwd: 'w:/dev/repos/agy-overseer-next',
        checkoutRoot: 'W:/dev/repos/agy-overseer-next',
        checkoutKey: 'git:w:/dev/repos/agy-overseer-next',
        repoKey: 'git:w:/dev/repos/agy-overseer-next/.git',
        cwdRel: '.',
        gitState: 'git',
      },
      workspaceKind: 'direct',
    });

    const wsCount = rawDb.prepare(`SELECT COUNT(*) AS cnt FROM workspaces WHERE kind = 'direct'`).get() as {
      cnt: number;
    };
    assert.equal(Number(wsCount.cnt), 1, '同仓库反斜杠/正斜杠路径不应新建重复 direct workspace');

    // 4. 跨版本多成员 workspace reuse：旧 git-common: + 反斜杠 repoKey 与历史 hash projectId 均应正常重挂
    rawDb.prepare(`UPDATE workspaces SET repo_key = ? WHERE id = ?`).run(
      'git-common:w:\\dev\\repos\\agy-overseer-next\\.git',
      'ws-v43-direct',
    );
    const stubReg = new DriverRegistry();
    for (const id of ['agy-acp', 'codex-gpt'] as const) {
      const stub: DriverAdapter = {
        id,
        label: `Stub ${id}`,
        transport: 'fake',
        implemented: true,
        capabilities: { stop: 'protocol', supportsWorktree: true },
        probe: async () => ({ available: true, warnings: [] }),
        start: async (ctx) => ({
          runId: ctx.runId,
          capabilities: { stop: 'protocol' },
          endTurnReceived: true,
          wait: async () => ({ status: 'completed' as const, summary: 'ok' }),
          stop: async () => ({
            requested: true,
            protocolStop: true,
            forced: false,
            killExit: null,
            exitSeen: true,
            closeSeen: true,
            residualRisk: null,
          }),
        }),
      };
      stubReg.registerAdapter(stub);
    }
    const engine = new CaseEngine({
      instanceId: 'inst-reuse',
      store,
      drivers: stubReg,
      signals: {
        writeDone: async () => '',
        readDone: () => ({ v: 1 as const, runId: '', status: 'completed' as const, endedAt: '' }),
        prune: () => 0,
      },
    });
    const reused = await handleMultiTemplateCaseStart({
      input: {
        requestId: 'req-multi-reuse-legacy',
        template: 'consult',
        brief: 'reuse legacy direct workspace',
        workspace: { mode: 'reuse', workspaceId: 'ws-v43-direct' },
        members: [
          { id: 'c1', role: 'advisor', workerId: 'agy-acp' },
          { id: 'c2', role: 'advisor', workerId: 'codex-gpt' },
        ],
      },
      resolvedWorkspace: {
        cwd: tmpDir,
        explicitProjectId: 'proj-fece7d0cdbbe',
        hasCallerPath: true,
      },
      store,
      engine,
      drivers: stubReg,
      probeWorkspaceFn: async () => ({
        cwd: 'W:/dev/repos/agy-overseer-next',
        checkoutRoot: 'W:/dev/repos/agy-overseer-next',
        checkoutKey: 'git:w:/dev/repos/agy-overseer-next',
        repoKey: 'git:w:/dev/repos/agy-overseer-next/.git',
        cwdRel: '.',
        gitState: 'git',
      }),
      assertNotDraining: () => {},
    });
    assert.equal(reused.accepted, true);
    assert.equal(store.queryCaseStatus(reused.caseId)!.projectId, 'agy-overseer-next');
    for (let i = 0; i < 100; i += 1) {
      const done = reused.runIds.every((id) => {
        const st = store.queryRunStatus(id)?.status;
        return st === 'completed' || st === 'failed' || st === 'cancelled' || st === 'blocked' || st === 'unknown';
      });
      if (done) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    await engine.disposeAll();
  } finally {
    rawDb.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Run 终态落库统一收口 activityText（single / multi / recover），且不破坏盲审读屏蔽', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-selfcheck-act-'));
  const dbPath = path.join(tmpDir, 'overseer-v4.sqlite');
  const store = await openStore(dbPath);
  const ws = (suffix: string) => ({
    cwd: path.join(tmpDir, suffix),
    checkoutRoot: path.join(tmpDir, suffix),
    checkoutKey: `dir:${path.join(tmpDir, suffix)}`,
    repoKey: `dir:${path.join(tmpDir, suffix)}`,
    cwdRel: '.',
    gitState: 'non_git' as const,
  });

  try {
    // 1. single 路径覆盖全部 5 种终态 + codex-gpt 专属文案
    const singleCases: Array<{
      reqId: string;
      adapter: string;
      status: 'completed' | 'failed' | 'cancelled' | 'blocked' | 'unknown';
      expectedText: string;
    }> = [
      { reqId: 'act-s-codex-ok', adapter: 'codex-gpt', status: 'completed', expectedText: 'GPT 回复已完成' },
      { reqId: 'act-s-agy-ok', adapter: 'agy-acp', status: 'completed', expectedText: '执行完成' },
      { reqId: 'act-s-fail', adapter: 'agy-acp', status: 'failed', expectedText: '执行失败' },
      { reqId: 'act-s-cancel', adapter: 'agy-acp', status: 'cancelled', expectedText: '已取消' },
      { reqId: 'act-s-block', adapter: 'agy-acp', status: 'blocked', expectedText: '已阻塞' },
      { reqId: 'act-s-unk', adapter: 'agy-acp', status: 'unknown', expectedText: '状态待核实' },
    ];

    for (const sc of singleCases) {
      const started = store.startCase({
        requestId: sc.reqId,
        instanceId: 'inst-1',
        projectId: 'act-proj',
        projectRoot: tmpDir,
        frozenCwd: tmpDir,
        title: sc.reqId,
        brief: 'test',
        canonicalIntent: `single:${sc.reqId}`,
        adapter: sc.adapter,
        purpose: 'research',
        access: 'read',
        workspace: ws(sc.reqId),
        workspaceKind: 'direct',
      });
      store.markBeforeSend({ runId: started.runId, instanceId: 'inst-1' });
      store.markStarted({ runId: started.runId, instanceId: 'inst-1', activityText: 'prompt_sent' });
      store.commitRunSettlementAndAdvance({
        runId: started.runId,
        instanceId: 'inst-1',
        status: sc.status,
      });
      const detail = store.queryRunDetail(started.runId)!;
      assert.equal(detail.activityText, sc.expectedText, `${sc.reqId} 终态 activityText 不匹配`);
    }

    // 2. recover() 将遗留运行置 unknown 时同步收口为「状态待核实」
    const orphan = store.startCase({
      requestId: 'act-recover',
      instanceId: 'inst-old',
      projectId: 'act-proj',
      projectRoot: tmpDir,
      frozenCwd: tmpDir,
      title: 'orphan',
      brief: 'test',
      canonicalIntent: 'single:act-recover',
      adapter: 'agy-acp',
      purpose: 'research',
      access: 'read',
      workspace: ws('act-recover'),
      workspaceKind: 'direct',
    });
    store.markStarted({ runId: orphan.runId, instanceId: 'inst-old', activityText: 'turn_started' });
    store.recover({ instanceId: 'inst-new' });
    assert.equal(store.queryRunDetail(orphan.runId)!.activityText, '状态待核实');

    // 3. multi 路径（settleRunAndAdvanceWithSavepoint）+ 盲审未公开读屏蔽不受影响
    const multiStarted = store.startMultiMemberCase({
      requestId: 'act-multi-blind',
      instanceId: 'inst-1',
      projectId: 'act-proj',
      projectRoot: tmpDir,
      frozenCwd: tmpDir,
      workspace: ws('act-multi'),
      workspaceKind: 'direct',
      planInput: {
        template: 'consult',
        brief: 'blind check',
        independentReview: true,
        members: [
          { id: 'c1', role: 'advisor', workerId: 'codex-gpt', adapter: 'codex-gpt' },
          { id: 'c2', role: 'advisor', workerId: 'agy-acp', adapter: 'agy-acp' },
        ],
      },
    });
    const [rCodex, rAgy] = multiStarted.runIds;
    store.markStarted({ runId: rCodex!, instanceId: 'inst-1', activityText: 'prompt_sent' });
    store.markStarted({ runId: rAgy!, instanceId: 'inst-1', activityText: 'turn_started' });
    store.settleRunAndAdvanceWithSavepoint({
      runId: rCodex!,
      instanceId: 'inst-1',
      status: 'completed',
      reply: { refPostId: multiStarted.solicitPostId!, payload: { summary: 'codex done' } },
    });
    // 齐卷前外部视图仍被盲审屏蔽；内部视图已是终态可读文案
    assert.equal(store.queryRunStatus(rCodex!, 'external')!.activityText, BLIND_HIDDEN_ACTIVITY_TEXT);
    assert.equal(store.queryRunStatus(rCodex!, 'internal_gather')!.activityText, 'GPT 回复已完成');

    store.settleRunAndAdvanceWithSavepoint({
      runId: rAgy!,
      instanceId: 'inst-1',
      status: 'failed',
    });
    assert.equal(store.queryRunStatus(rAgy!, 'internal_gather')!.activityText, '执行失败');
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
