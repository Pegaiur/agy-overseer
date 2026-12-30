// tests/integration/v5-selfcheck-fixes.test.ts — AGY 实机自检 3 项修复回归（CSS 双栏、跨版本仓库合并、Run 终态 activityText）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { realpathSafe } from '@ovsr/platform';
import {
  DriverRegistry,
  type DriverAdapter,
} from '@ovsr/drivers';
import { openStore } from '@ovsr/store';
import { CaseEngine, SidecarService } from '@ovsr/sidecar';
import {
  collectRepoProjectIdAliases,
  normalizeRepoIdentity,
  resolveProjectIdForRepo,
} from '../../packages/sidecar/src/project-id.ts';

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

test('board.css 包含统一多列网格画布与全宽锚定 Popover 独立滚动规则，且无旧双栏/窄栏残留', () => {
  const css = fs.readFileSync(path.join(REPO_ROOT, 'packages/ui/src/board.css'), 'utf8');
  assert.ok(css.includes('height: 100vh;'));
  assert.ok(css.includes('max-height: 100vh;'));
  assert.ok(css.includes('.ov-canvas-stage'));
  assert.ok(css.includes('.ov-card-grid'));
  assert.ok(css.includes('minmax(min(100%, 300px), 1fr)'));
  assert.ok(css.includes('.ov-popover-backdrop'));
  assert.ok(css.includes('.ov-popover-shell'));
  assert.ok(css.includes('.ov-popover-bar'));
  assert.ok(css.includes('.ov-popover-scroll'));
  assert.ok(css.includes('overflow-y: auto;'));
  assert.equal(css.includes('grid-template-columns: 38% 62%;'), false);
  assert.equal(css.includes('.ov-detail-pane'), false);
  assert.equal(css.includes('.ov-drill-bar'), false);
  assert.equal(css.includes('@media (min-width: 920px)'), false);
  assert.equal(css.includes('[data-layout="narrow"]'), false);
});

test('跨版本同仓库 projectId 复用、可读 slug 生成、direct workspace 去重与 queryProjectsView 聚合合并', async () => {
  const tmpDir = realpathSafe(fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-selfcheck-proj-')));
  const sampleRepoDir = path.join(tmpDir, 'sample-repo');
  fs.mkdirSync(sampleRepoDir, { recursive: true });
  const sampleRepoPosix = realpathSafe(sampleRepoDir).replaceAll('\\', '/');
  const sampleRepoWin = sampleRepoPosix.replaceAll('/', '\\');
  const sampleRepoLower = sampleRepoPosix.toLowerCase();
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
      'sample-repo',
      sampleRepoWin,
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
      sampleRepoPosix,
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
      `git:${sampleRepoWin}`,
      sampleRepoWin,
      `git:${sampleRepoWin}\\.git`,
      '2026-01-01T00:00:00.000Z',
      '2026-01-02T00:00:00.000Z',
    );

    // 1. queryProjectsView 自动按规范化路径合并聚合（优先非 proj- 可读 ID，累加计数、取最新更新时间）
    const pvAll = store.queryProjectsView();
    assert.equal(pvAll.projects.length, 1);
    assert.equal(pvAll.projects[0]!.projectId, 'sample-repo');
    assert.equal(pvAll.projects[0]!.caseCount, 2);
    assert.equal(pvAll.projects[0]!.activeCaseCount, 1);
    assert.equal(pvAll.projects[0]!.lastUpdatedAt, '2026-01-05T00:00:00.000Z');

    // 按历史 hash projectId 查询也能命中合并项目
    const pvByHash = store.queryProjectsView({ projectId: 'proj-fece7d0cdbbe' });
    assert.equal(pvByHash.projects.length, 1);
    assert.equal(pvByHash.projects[0]!.projectId, 'sample-repo');
    assert.equal(pvByHash.projects[0]!.caseCount, 2);

    // 2. resolveProjectIdForRepo：复用已有非 proj- ID；全新仓库生成可读 slug；同名不同路径加短 hash 消歧
    assert.equal(
      resolveProjectIdForRepo({
        store,
        repoKey: `git:${sampleRepoLower}/.git`,
        projectRoot: sampleRepoPosix,
      }),
      'sample-repo',
    );
    assert.equal(
      resolveProjectIdForRepo({
        store,
        repoKey: 'git:c:/work/brand-new-repo/.git',
        projectRoot: 'C:/work/brand-new-repo',
      }),
      'brand-new-repo',
    );
    const disambiguated = resolveProjectIdForRepo({
      store,
      repoKey: 'git:d:/other/sample-repo/.git',
      projectRoot: 'D:/other/sample-repo',
    });
    assert.match(disambiguated, /^sample-repo-[0-9a-f]{6}$/);

    // 中文仓库保留可读 basename，仅同名不同路径冲突时追加短 hash 消歧
    assert.equal(
      resolveProjectIdForRepo({
        store,
        repoKey: 'git:c:/work/中文项目/.git',
        projectRoot: 'C:/work/中文项目',
      }),
      '中文项目',
    );
    assert.match(
      resolveProjectIdForRepo({
        store: {
          listProjects: () => [
            {
              projectId: '中文项目',
              projectRoot: 'C:/work/中文项目',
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
      normalizeRepoIdentity(`git-common:${sampleRepoWin}\\.git`),
      normalizeRepoIdentity(`git:${sampleRepoLower}/.git`),
    );
    assert.equal(
      collectRepoProjectIdAliases({
        store,
        repoKey: `git-common:${sampleRepoWin}\\.git`,
        projectRoot: sampleRepoPosix,
      }).has('proj-fece7d0cdbbe'),
      true,
    );

    // 3. 新建 Case 使用正斜杠 + 小写盘符路径，应复用既有反斜杠 direct workspace，不新建重复记录
    store.startCase({
      requestId: 'req-reuse-ws-single',
      instanceId: 'inst-1',
      projectId: 'sample-repo',
      projectRoot: sampleRepoPosix,
      frozenCwd: sampleRepoLower,
      title: 'Reuse direct ws',
      brief: 'test',
      canonicalIntent: 'single:reuse-ws',
      adapter: 'agy-acp',
      purpose: 'research',
      access: 'read',
      workspace: {
        cwd: sampleRepoLower,
        checkoutRoot: sampleRepoPosix,
        checkoutKey: `git:${sampleRepoLower}`,
        repoKey: `git:${sampleRepoLower}/.git`,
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
      `git-common:${sampleRepoWin.toLowerCase()}\\.git`,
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
    const service = new SidecarService({
      engine,
      store,
      drivers: stubReg,
      probeWorkspaceFn: async () => ({
        cwd: sampleRepoPosix,
        checkoutRoot: sampleRepoPosix,
        checkoutKey: `git:${sampleRepoLower}`,
        repoKey: `git:${sampleRepoLower}/.git`,
        cwdRel: '.',
        gitState: 'git',
      }),
    });
    const reused = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-multi-reuse-legacy',
        brief: 'reuse legacy direct workspace',
        projectId: 'proj-fece7d0cdbbe',
        workspace: { mode: 'reuse', workspaceId: 'ws-v43-direct' },
        members: [
          { id: 'c1', role: 'advisor', adapter: 'agy-acp' },
          { id: 'c2', role: 'advisor', adapter: 'codex-gpt' },
        ],
      },
    })) as { accepted: boolean; caseId: string; runIds: string[] };
    assert.equal(reused.accepted, true);
    assert.equal(store.queryCaseStatus(reused.caseId)!.projectId, 'sample-repo');
    for (let i = 0; i < 100; i += 1) {
      const done = reused.runIds.every((id: string) => {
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
    // Wave 2 去敌手硬锁：外部与内部视图均直出终态可读文案
    assert.equal(store.queryRunStatus(rCodex!, 'external')!.activityText, 'GPT 回复已完成');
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
