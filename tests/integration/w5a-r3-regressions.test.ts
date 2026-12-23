// tests/integration/w5a-r3-regressions.test.ts — Wave 5A R3 盲审 4 项根因定向回归测试

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRuntimeLayout } from '@ovsr/platform';
import { openStore, listBoardRead } from '@ovsr/store';
import { createMcpServer, type SidecarLauncher } from '@ovsr/mcp';

const withTempDir = (prefix: string): string => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

test('W5A-R3-1：overseer_submit_wait 多成员参数封闭校验失败（非法 workspace / independentReview）零 IPC 拒收', async () => {
  const dir = withTempDir('ovsr-w5a-r3-1-');
  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: dir,
    pluginDataDir: path.join(dir, 'data'),
    env: {},
  });
  let sidecarCalls = 0;
  const stubLauncher = {
    async ensureSidecar() {
      sidecarCalls += 1;
      throw new Error('must not start sidecar on validation error');
    },
  } as unknown as SidecarLauncher;
  const server = createMcpServer({ layout, launcher: stubLauncher, env: {} });

  try {
    // 1. review_loop 传入字符串 workspace:"worktree" 必须在入口直接报 -32602 且零 IPC
    const res1 = await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'overseer_submit_wait',
        arguments: {
          action: 'start',
          requestId: 'r3-1-bad-ws',
          template: 'review_loop',
          brief: 'bad workspace test',
          workspace: 'worktree',
          members: [
            { id: 'a', workerId: 'worker', role: 'author', access: 'write' },
            { id: 'r', workerId: 'agy-expert', role: 'reviewer', access: 'read' },
          ],
        },
      },
    });
    assert.equal(res1?.error?.code, -32602);
    assert.equal(sidecarCalls, 0);

    // 2. consult 传入字符串 independentReview:"true" 必须在入口直接报 -32602 且零 IPC
    const res2 = await server.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'overseer_submit_wait',
        arguments: {
          action: 'start',
          requestId: 'r3-1-bad-ir',
          template: 'consult',
          brief: 'bad independentReview test',
          independentReview: 'true',
          members: [{ id: 'p', workerId: 'worker', role: 'peer', access: 'read' }],
        },
      },
    });
    assert.equal(res2?.error?.code, -32602);
    assert.equal(sidecarCalls, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W5A-R3-2：JSON-RPC 取消通知严格保留 ID 原始类型，数字 1 与字符串 "1" 绝不串台', async () => {
  const dir = withTempDir('ovsr-w5a-r3-2-');
  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: dir,
    pluginDataDir: path.join(dir, 'data'),
    env: {},
  });

  let releaseSidecar!: () => void;
  const gate = new Promise<void>((r) => { releaseSidecar = r; });
  let launchCount = 0;
  const stubLauncher = {
    async ensureSidecar() {
      launchCount += 1;
      await gate;
      return { host: '127.0.0.1', port: 1, instanceId: 'inst-x', pid: 1, ipcMajor: 4, profile: 'next' };
    },
  } as unknown as SidecarLauncher;

  const server = createMcpServer({
    layout,
    launcher: stubLauncher,
    env: {},
    ipcTimeouts: { defaultMs: 300, writeMs: 300 },
  });

  try {
    // 并发发起数字 1 与字符串 "1" 两个 submit_wait 请求（都在 ensureSidecar 等待）
    const pNum = server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'overseer_submit_wait',
        arguments: {
          requestId: 'r3-2-num',
          workerId: 'worker',
          brief: 'numeric id request',
          projectPath: dir,
          timeoutSec: 5,
        },
      },
    });
    const pStr = server.handleMessage({
      jsonrpc: '2.0',
      id: '1',
      method: 'tools/call',
      params: {
        name: 'overseer_submit_wait',
        arguments: {
          requestId: 'r3-2-str',
          workerId: 'worker',
          brief: 'string id request',
          projectPath: dir,
          timeoutSec: 5,
        },
      },
    });

    // 等两个请求都进入 inFlight 并卡在 ensureSidecar（带上限防死循环）
    const deadline = Date.now() + 2_000;
    while (launchCount < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(launchCount, 2, '两个合法 submit_wait 请求都应进入 ensureSidecar');

    // 仅取消数字 1
    await server.handleMessage({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 1 },
    });

    releaseSidecar();
    const [resNum, resStr] = await Promise.all([pNum, pStr]);

    // 数字 1 被取消并抑制回包（null），字符串 "1" 不受影响继续走到后续 IPC（返回业务/连接错误而非 null）
    assert.equal(resNum, null, '数字 ID 1 收到取消通知后应被取消并抑制回包');
    assert.notEqual(resStr, null, '字符串 ID "1" 不得被数字 ID 1 的取消通知串台取消');
    assert.equal(resStr?.id, '1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W5A-R3-3：已关闭（closed）旧案含 review_completed 且广播未全员显式 approve 时保守投影为 needs_ruling/review_unverified', async () => {
  const dir = withTempDir('ovsr-w5a-r3-3-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const store = await openStore(dbPath);
  const { DatabaseSync } = await import('node:sqlite');
  const rawDb = new DatabaseSync(dbPath);

  try {
    const now = new Date().toISOString();
    rawDb.prepare(
      `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at, closed_at)
       VALUES ('case-closed-legacy', 'review_loop', 'p1', ?, 'closed legacy review', 'brief', '{}', '[]', 'closed', 'review_completed', 3, 1, 6, '{}', 10, 11, ?, ?, ?)`,
    ).run(repoDir, now, now, now);
    rawDb.prepare(
      `INSERT INTO posts (id, case_id, segment, kind, payload_json, created_at)
       VALUES (11, 'case-closed-legacy', 1, 'question', ?, ?)`,
    ).run(JSON.stringify({ kind: 'solicit', independentReview: true }), now);
    rawDb.prepare(
      `INSERT INTO posts (id, case_id, segment, kind, ref_post_id, payload_json, created_at)
       VALUES (12, 'case-closed-legacy', 1, 'gather', 11, ?, ?)`,
    ).run(
      JSON.stringify({
        kind: 'gather',
        replies: [{ fromMember: 'rev1', action: { action: 'complete', outcome: 'changes_requested' } }],
      }),
      now,
    );
    rawDb.prepare(
      `INSERT INTO posts (id, case_id, segment, kind, request_id, payload_json, receipt_json, created_at)
       VALUES (13, 'case-closed-legacy', 1, 'control', 'req-close-legacy', ?, ?, ?)`,
    ).run(
      JSON.stringify({
        action: 'close',
        exitFact: { v: 1, exitClass: 'converged', reason: 'review_completed' },
      }),
      JSON.stringify({ accepted: true }),
      now,
    );

    const listRes = store.listBoard({ limit: 10 });
    const cList = listRes.cases.find((c) => c.caseId === 'case-closed-legacy');
    assert.ok(cList);
    assert.equal(cList.exit?.class, 'needs_ruling');
    assert.equal(cList.exit?.reason, 'review_unverified');

    const detail = store.queryBoardCaseDetail('case-closed-legacy');
    assert.ok(detail);
    assert.equal(detail.exit?.class, 'needs_ruling');
    assert.equal(detail.exit?.reason, 'review_unverified');
  } finally {
    rawDb.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W5A-R3-4：board_list 带 projectPath 过滤在 140 条历史 Case 下绝不执行无界全量 cases 预扫', async () => {
  const dir = withTempDir('ovsr-w5a-r3-4-');
  const targetRepo = path.join(dir, 'repo-target');
  const otherRepo = path.join(dir, 'repo-other');
  fs.mkdirSync(targetRepo, { recursive: true });
  fs.mkdirSync(otherRepo, { recursive: true });
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const store = await openStore(dbPath);
  const { DatabaseSync } = await import('node:sqlite');
  const rawDb = new DatabaseSync(dbPath);

  try {
    const baseMs = Date.parse('2026-12-01T00:00:00.000Z');
    const stmt = rawDb.prepare(
      `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at)
       VALUES (?, 'single', ?, ?, 't', 'b', '{}', '[]', 'closed', 'single_completed', 1, 1, 0, '{}', 0, 0, ?, ?)`,
    );
    for (let i = 0; i < 140; i += 1) {
      const ts = new Date(baseMs + i * 1000).toISOString();
      const isMatch = i >= 138; // 最新 2 条命中 targetRepo
      stmt.run(
        `case-scan-${String(i).padStart(3, '0')}`,
        isMatch ? 'p-target' : 'p-other',
        isMatch ? targetRepo : otherRepo,
        ts,
        ts,
      );
    }

    const executedSql: string[] = [];
    type DbLike = Parameters<typeof listBoardRead>[0];
    const wrappedDb: DbLike = {
      exec: (sql: string) => rawDb.exec(sql),
      close: () => rawDb.close(),
      prepare: (sql: string) => {
        executedSql.push(sql.replace(/\s+/g, ' ').trim());
        return rawDb.prepare(sql) as unknown as ReturnType<DbLike['prepare']>;
      },
    };

    const res = listBoardRead(wrappedDb, { projectPath: targetRepo, limit: 1 });
    assert.equal(res.cases.length, 1);
    assert.equal(res.cases[0]!.caseId, 'case-scan-139');
    assert.ok(res.casesNextCursor !== null, '第 138 条也命中应返回非空 casesNextCursor');

    // 断言不存在任何无 WHERE / 无 LIMIT 的全量 cases 预扫 SQL
    const unboundedCaseScan = executedSql.find(
      (sql) => /FROM cases\b/i.test(sql) && !/\bLIMIT\b/i.test(sql) && !/\bWHERE\b/i.test(sql),
    );
    assert.equal(unboundedCaseScan, undefined, `禁止无界全量预扫 cases 表：${unboundedCaseScan}`);
  } finally {
    rawDb.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
