// tests/integration/w4-rework-p1-1-to-3.test.ts — Wave 4 返工回归（P1-1 changes 完整交付、P1-2 隔离脱敏与 reconcile 拦截、P1-3 连续二次 self_only）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import { loadRequiredFrozenChangesArchive } from '@ovsr/platform';
import {
  createW4ReworkHarness,
  makeTempDir,
  waitUntil,
} from '../support/w4-rework-harness.ts';

test('P1-1：sources[].mode="changes" 20 KiB 完整直达、70 KiB 与不完整归档受理期零副作用 Fail-Closed', async () => {
  const dir = makeTempDir('ovsr-w4-p1-1-');
  const h = await createW4ReworkHarness(dir, () => ({
    reportText: 'CONSUMED_CHANGES_OK\n\n```ovsr-action\n{"action":"complete"}\n```',
  }));
  const { DatabaseSync } = await import('node:sqlite');
  const rawDb = new DatabaseSync(h.dbPath);

  try {
    const now = new Date().toISOString();
    const folded = h.repoDir.replaceAll('\\', '/').toLowerCase();
    rawDb.prepare(
      `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at)
       VALUES ('case-src-wt', 'single', 'p1', ?, 'wt', 'wt', '{}', '[]', 'closed', 'completed', 2, 1, 0, '{}', 0, 0, ?, ?)`,
    ).run(h.repoDir, now, now);
    rawDb.prepare(
      `INSERT INTO workspaces (id, checkout_key, checkout_root, repo_key, kind, base_commit, owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at)
       VALUES ('ws-wt', ?, ?, ?, 'worktree', 'abc123', NULL, NULL, ?, ?, ?)`,
    ).run(`dir:${folded}`, path.join(dir, 'wt-dir'), `dir:${folded}`, JSON.stringify({ sourceCheckoutRoot: h.repoDir }), now, now);

    const seedWorktreeRun = (
      runId: string,
      diffText: string,
      addedBody?: string,
      extraManifest: Record<string, unknown> = {},
    ) => {
      rawDb.prepare(
        `INSERT INTO runs (id, case_id, segment, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, status, reason, send_state, created_at, updated_at, ended_at, released_at)
         VALUES (?, 'case-src-wt', 1, 'm1', 'ws-wt', 'agy-acp', 'implement', 'write', 'old', '{}', '{}', '{}', 'completed', 'completed', 'bound', ?, ?, ?, ?)`,
      ).run(runId, now, now, now, now);
      const rDir = path.join(h.runsDir, runId);
      fs.mkdirSync(rDir, { recursive: true });
      fs.writeFileSync(path.join(rDir, 'diff.patch'), diffText, 'utf8');
      const added: string[] = [];
      const addedFiles: Array<Record<string, unknown>> = [];
      if (addedBody !== undefined) {
        const aDir = path.join(rDir, 'added');
        fs.mkdirSync(aDir, { recursive: true });
        const aFile = path.join(aDir, 'extra.ts');
        fs.writeFileSync(aFile, addedBody, 'utf8');
        added.push('extra.ts');
        addedFiles.push({
          path: 'extra.ts',
          frozenPath: aFile,
          bytes: Buffer.byteLength(addedBody, 'utf8'),
          truncated: false,
        });
      }
      fs.writeFileSync(
        path.join(rDir, 'files.json'),
        JSON.stringify({
          changed: ['src/x.ts'],
          added,
          deleted: [],
          outOfScope: [],
          addedFiles,
          diffTruncated: false,
          ...extraManifest,
        }),
        'utf8',
      );
    };

    const mkDiff = (payload: string) =>
      `diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1 @@\n-old\n+${payload}\n`;

    // (a) 20 KiB 文本补丁 + 新增文件 -> 100% 完整直达且记账
    seedWorktreeRun('run-wt-20k', mkDiff(`H20K_${'X'.repeat(20_000)}_T20K`), `ADD_HEAD_${'Y'.repeat(4_000)}_ADD_TAIL`);
    const ok20k = (await h.service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-p1-1-20k',
        brief: '审查 20 KiB 变更',
        adapter: 'agy-acp',
        projectPath: h.repoDir,
        sources: [{ runId: 'run-wt-20k', mode: 'changes' }],
      },
    })) as { caseId: string; runId: string };
    await waitUntil(() => h.store.queryRunStatus(ok20k.runId)?.status === 'completed');
    const call20k = h.calls.find((c) => c.runId === ok20k.runId)!;
    assert.ok(call20k.prompt.includes('H20K_') && call20k.prompt.includes('_T20K'), '20 KiB 合法补丁必须 100% 完整直达');
    assert.ok(call20k.prompt.includes('ADD_HEAD_') && call20k.prompt.includes('_ADD_TAIL'), '新增文件正文必须完整直达');
    const rd20k = h.store.queryRunDetail(ok20k.runId, 'internal_gather')!;
    assert.deepEqual(rd20k.binding['deliveredSourceKeys'], ['run:run-wt-20k:changes']);

    // (b) 70 KiB 文本补丁 -> 受理期直接 TOO_LARGE，零建案/零落库
    seedWorktreeRun('run-wt-70k', mkDiff('Z'.repeat(70_000)));
    const caseCountBefore = h.store.listCases({}).items.length;
    await assert.rejects(
      () =>
        h.service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'req-p1-1-70k',
            brief: '拒绝 70 KiB 补丁',
            adapter: 'agy-acp',
            projectPath: h.repoDir,
            sources: [{ runId: 'run-wt-70k', mode: 'changes' }],
          },
        }),
      (err: unknown) =>
        err instanceof ContractError && err.code === ERROR_CODES.TOO_LARGE && err.reason === 'source_too_large',
    );
    assert.equal(h.store.listCases({}).items.length, caseCountBefore, '70 KiB 超限拒收必须零落库');

    // (c) 含 diffTruncated: true 的不完整归档 -> 受理期直接 Fail-Closed 拒收
    seedWorktreeRun('run-wt-trunc', mkDiff('SMALL'), undefined, { diffTruncated: true });
    await assert.rejects(
      () =>
        h.service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'req-p1-1-trunc',
            brief: '拒绝截断归档',
            adapter: 'agy-acp',
            projectPath: h.repoDir,
            sources: [{ runId: 'run-wt-trunc', mode: 'changes' }],
          },
        }),
      (err: unknown) => err instanceof ContractError && err.reason === 'changes_archive_incomplete',
    );
    assert.equal(h.store.listCases({}).items.length, caseCountBefore);
  } finally {
    rawDb.close();
    h.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-2 & P1-3：review_loop 连续两次合法 self_only 放行 + 整条 seed/self_only 链外部脱敏（含 pendingThreadId）与外部 reconcile 拒收', async () => {
  const dir = makeTempDir('ovsr-w4-p1-23-');
  const h = await createW4ReworkHarness(dir, (_ctx, meta) => {
    if (meta.memberId === 'author') {
      return { reportText: 'AUTHOR_IMPL_DONE\n\n```ovsr-action\n{"action":"complete"}\n```' };
    }
    return {
      reportText: `REVIEW_BY_${meta.memberId}_${meta.prompt.length}\n\n\`\`\`ovsr-action\n{"action":"complete","outcome":"changes_requested"}\n\`\`\``,
    };
  });

  try {
    const started = (await h.service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-p123-start',
        template: 'review_loop',
        brief: '实现并双席盲审模块 M',
        projectPath: h.repoDir,
        maxRuns: 16,
        members: [
          { id: 'author', role: 'author', workerId: 'agy-expert', adapter: 'agy-acp', access: 'write' },
          { id: 'rev_gpt', role: 'reviewer', workerId: 'gpt-expert', adapter: 'codex-gpt', access: 'read' },
          { id: 'rev_agy', role: 'reviewer', workerId: 'agy-expert', adapter: 'agy-acp', access: 'read' },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => h.store.queryCaseStatus(started.caseId)?.state === 'waiting');

    const detail0 = h.store.queryCaseDetailAllPosts(started.caseId, { viewer: 'internal_gather' })!;
    const gptSeed = detail0.runs.find((r) => r.memberId === 'rev_gpt')!;
    const agySeed = detail0.runs.find((r) => r.memberId === 'rev_agy')!;
    const gptSeedInternal = h.store.queryRunDetail(gptSeed.runId, 'internal_gather')!;
    const gptSeedThreadId = String(gptSeedInternal.binding['threadId']);
    assert.ok(gptSeedThreadId.startsWith('thr-rev_gpt-'));

    // P1-2(a): 外部 reconcile 拒收隔离持久盲审 seed，但保留 internal_gather 内部查询能力
    await assert.rejects(
      () => h.service.handleCall({ op: 'query', input: { view: 'reconcile', runId: gptSeed.runId } }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.UNSUPPORTED &&
        err.reason === 'reconcile_isolated_blind_unsupported',
    );
    const internalReconcileSeed = h.store.queryReconcileTarget(gptSeed.runId, 'internal_gather');
    assert.equal(internalReconcileSeed.threadId, gptSeedThreadId);

    // 第 1 次合法 self_only 增量复核
    const rev1 = h.store.queryCaseStatus(started.caseId)!.revision;
    const callsBefore1 = h.calls.length;
    await h.service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-p123-so1',
        caseId: started.caseId,
        expectedRevision: rev1,
        historyScope: 'self_only',
        targetMembers: ['rev_gpt', 'rev_agy'],
        message: '第 1 次同席增量复核边界 X',
      },
    });
    await waitUntil(() => h.store.queryCaseStatus(started.caseId)?.state === 'waiting' && h.calls.length === callsBefore1 + 2);

    const gptSo1Call = h.calls.filter((c) => c.memberId === 'rev_gpt')[1]!;
    const agySo1Call = h.calls.filter((c) => c.memberId === 'rev_agy')[1]!;
    assert.equal(gptSo1Call.resumedFromRunId, gptSeed.runId);
    assert.equal(gptSo1Call.threadId, gptSeedThreadId);
    assert.equal(agySo1Call.resumedFromRunId, agySeed.runId);

    // P1-3: 连续第 2 次合法 self_only 增量复核必须正常放行并续聊链尾（不再误报 self_only_seed_chain_broken）
    const rev2 = h.store.queryCaseStatus(started.caseId)!.revision;
    const callsBefore2 = h.calls.length;
    await h.service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-p123-so2',
        caseId: started.caseId,
        expectedRevision: rev2,
        historyScope: 'self_only',
        targetMembers: ['rev_gpt', 'rev_agy'],
        message: '第 2 次同席增量复核边界 Y',
      },
    });
    await waitUntil(() => h.store.queryCaseStatus(started.caseId)?.state === 'waiting' && h.calls.length === callsBefore2 + 2);

    const gptSo2Call = h.calls.filter((c) => c.memberId === 'rev_gpt')[2]!;
    const agySo2Call = h.calls.filter((c) => c.memberId === 'rev_agy')[2]!;
    assert.equal(gptSo2Call.resumedFromRunId, gptSo1Call.runId, '第 2 次 self_only 必须接续第 1 次 self_only 链尾');
    assert.equal(gptSo2Call.threadId, gptSeedThreadId);
    assert.equal(agySo2Call.resumedFromRunId, agySo1Call.runId);
    assert.ok(gptSo2Call.prompt.includes('第 2 次同席增量复核边界 Y'));
    assert.equal(gptSo2Call.prompt.includes('REVIEW_BY_rev_agy'), false, '第 2 次 self_only 仍严禁注入他席答卷');

    // P1-2(b)(c): 验证整条 seed -> self_only1 -> self_only2 外部 detail / board / list / reconcile 全部彻底脱敏（含 pendingThreadId）
    for (const runId of [
      gptSeed.runId,
      gptSo1Call.runId,
      gptSo2Call.runId,
      agySeed.runId,
      agySo1Call.runId,
      agySo2Call.runId,
    ]) {
      const extDetail = (await h.service.handleCall({
        op: 'query',
        input: { view: 'detail', runId },
      })) as { binding: Record<string, unknown>; sessionKey: string | null };
      assert.equal(extDetail.binding['threadId'], undefined, `${runId} 外部 detail 禁露 threadId`);
      assert.equal(extDetail.binding['pendingThreadId'], undefined, `${runId} 外部 detail 禁露 pendingThreadId`);
      assert.equal(extDetail.binding['acpSessionId'], undefined, `${runId} 外部 detail 禁露 acpSessionId`);
      assert.equal(extDetail.binding['geminiDir'], undefined, `${runId} 外部 detail 禁露 geminiDir`);
      assert.equal(extDetail.sessionKey, null, `${runId} 外部 detail 禁露 sessionKey`);

      const boardDetail = (await h.service.handleCall({
        op: 'board_detail',
        input: { runId },
      })) as { threadId?: string; sessionKey: string | null; binding: Record<string, unknown> };
      assert.equal(boardDetail.threadId, undefined, `${runId} board_detail 禁露 threadId`);
      assert.equal(boardDetail.binding['pendingThreadId'], undefined, `${runId} board_detail 禁露 pendingThreadId`);
      assert.equal(boardDetail.binding['acpSessionId'], undefined);
      assert.equal(boardDetail.sessionKey, null);
    }

    const boardCaseDetail = (await h.service.handleCall({
      op: 'board_detail',
      input: { caseId: started.caseId },
    })) as { runs: Array<{ runId: string; threadId?: string; sessionKey: string | null; binding: Record<string, unknown> }> };
    for (const emb of boardCaseDetail.runs.filter((r) => r.runId !== detail0.runs.find((x) => x.memberId === 'author')?.runId)) {
      assert.equal(emb.threadId, undefined, `board_detail(caseId).runs[${emb.runId}] 禁露 threadId`);
      assert.equal(emb.binding['pendingThreadId'], undefined, `board_detail(caseId).runs[${emb.runId}] 禁露 pendingThreadId`);
      assert.equal(emb.binding['acpSessionId'], undefined);
      assert.equal(emb.sessionKey, null);
    }

    for (const gptRunId of [gptSo1Call.runId, gptSo2Call.runId]) {
      await assert.rejects(
        () => h.service.handleCall({ op: 'query', input: { view: 'reconcile', runId: gptRunId } }),
        (err: unknown) =>
          err instanceof ContractError &&
          err.code === ERROR_CODES.UNSUPPORTED &&
          err.reason === 'reconcile_isolated_blind_unsupported',
      );
    }

    const listByThread = (await h.service.handleCall({
      op: 'query',
      input: { view: 'list', detail: 'full', threadId: gptSeedThreadId },
    })) as { runs: readonly unknown[] };
    assert.equal(listByThread.runs.length, 0, '外部 list 按内部盲审 threadId 过滤必须返回空集');

    // P1-2 补充：含真实 codex://threads/<id> 的 result.evidence 在外部 detail/board_detail 必须脱敏，内部保留
    const { DatabaseSync } = await import('node:sqlite');
    const rawDb = new DatabaseSync(h.dbPath);
    try {
      const targetRunId = gptSo1Call.runId;
      const row = rawDb.prepare('SELECT result_json FROM runs WHERE id = ?').get(targetRunId) as { result_json: string };
      const parsed = JSON.parse(row.result_json) as Record<string, unknown>;
      parsed['evidence'] = [`codex://threads/${gptSeedThreadId}`, 'artifact://kept-evidence'];
      rawDb.prepare('UPDATE runs SET result_json = ? WHERE id = ?').run(JSON.stringify(parsed), targetRunId);

      const extAfter = (await h.service.handleCall({
        op: 'query',
        input: { view: 'detail', runId: targetRunId },
      })) as { result: { evidence?: string[] } | null };
      assert.deepEqual(extAfter.result?.evidence, ['artifact://kept-evidence'], '外部 detail 必须剥离 codex://threads/ URI');

      const boardAfter = (await h.service.handleCall({
        op: 'board_detail',
        input: { runId: targetRunId },
      })) as { result: { evidence?: string[] } | null };
      assert.deepEqual(boardAfter.result?.evidence, ['artifact://kept-evidence'], '外部 board_detail 必须剥离 codex://threads/ URI');

      const internalAfter = h.store.queryRunDetail(targetRunId, 'internal_gather')!;
      assert.deepEqual(internalAfter.result?.['evidence'], [`codex://threads/${gptSeedThreadId}`, 'artifact://kept-evidence']);
    } finally {
      rawDb.close();
    }
  } finally {
    h.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-1 补充：新增文件尾部（>8192 字节之后）存在 NUL 或非法 UTF-8 字节时全缓冲拒收且不损坏解码', () => {
  const dir = makeTempDir('ovsr-w4-p1-1-bin-');
  try {
    const runDir = path.join(dir, 'run-tail-bin');
    const addedDir = path.join(runDir, 'added');
    fs.mkdirSync(addedDir, { recursive: true });
    const binPath = path.join(addedDir, 'tail-bin.dat');
    const payload = Buffer.concat([Buffer.alloc(8_192, 0x41), Buffer.from([0x00, 0xff])]);
    fs.writeFileSync(binPath, payload);
    fs.writeFileSync(path.join(runDir, 'diff.patch'), '', 'utf8');
    fs.writeFileSync(
      path.join(runDir, 'files.json'),
      JSON.stringify({
        changed: [],
        added: ['tail-bin.dat'],
        deleted: [],
        outOfScope: [],
        addedFiles: [{ path: 'tail-bin.dat', frozenPath: binPath, bytes: payload.byteLength, truncated: false }],
      }),
      'utf8',
    );
    const loaded = loadRequiredFrozenChangesArchive({ runsDir: dir, runId: 'run-tail-bin' });
    assert.equal(loaded.ok, false, '超过 8192 字节采样的尾部 NUL/非法 UTF-8 必须被全缓冲拒收');
    if (!loaded.ok) {
      assert.equal(loaded.code, 'incomplete');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
