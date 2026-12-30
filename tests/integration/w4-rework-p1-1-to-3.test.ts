// tests/integration/w4-rework-p1-1-to-3.test.ts — Wave 4 返工回归（P1-1 changes 完整交付与尾部二进制拒收）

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
