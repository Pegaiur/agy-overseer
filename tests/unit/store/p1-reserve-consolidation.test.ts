// tests/unit/store/p1-reserve-consolidation.test.ts — P1-5 / P1-7 预留合并与纯校验回归

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  normalizeValidatedSourceSelection,
} from '@ovsr/protocol';
import { foldFrozenCwdKey } from '@ovsr/platform';
import type { NodeSqliteModuleLike } from '../../../packages/store/src/db-types.ts';
import { initializeAndVerifySchema } from '../../../packages/store/src/schema.ts';
import { reserveCaseRunsInCurrentTx, reserveInlinePeerAskTx as reExportedInline } from '../../../packages/store/src/writes-case-reserve.ts';
import { reserveInlinePeerAskTx as directInline } from '../../../packages/store/src/writes-inline-peer.ts';

function mkTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('P1-7：normalizeValidatedSourceSelection 单源拒未配对 sourceMode；foldFrozenCwdKey 折叠规范化', () => {
  assert.deepEqual(normalizeValidatedSourceSelection(undefined, undefined), {
    sourceRunId: undefined,
    sourceMode: undefined,
  });
  assert.deepEqual(normalizeValidatedSourceSelection('  r-1  ', 'default'), {
    sourceRunId: 'r-1',
    sourceMode: 'default',
  });
  assert.throws(
    () => normalizeValidatedSourceSelection(undefined, 'default'),
    (err: unknown) => err instanceof ContractError && err.reason === 'source_run_id_required',
  );
  assert.throws(
    () => normalizeValidatedSourceSelection('   ', 'changes'),
    (err: unknown) => err instanceof ContractError && err.reason === 'source_run_id_required',
  );
  assert.throws(
    () => normalizeValidatedSourceSelection('r-1', 'bogus'),
    (err: unknown) => err instanceof ContractError && err.reason === 'invalid_source_mode',
  );
  assert.equal(foldFrozenCwdKey('C:\\Repo\\Sub\\', 'win32'), foldFrozenCwdKey('c:/repo/sub', 'win32'));
});

test('P1-5：reserveInlinePeerAskTx 重导出一致；writes-advance 与 reserve 共享核心保留广播、ask_return 评审预算与 UNIQUE 降级', async () => {
  assert.equal(reExportedInline, directInline);

  const dir = mkTempDir('ovsr-p1-reserve-');
  const sqlite = (await import('node:sqlite')) as unknown as NodeSqliteModuleLike;
  const db = new sqlite.DatabaseSync(path.join(dir, 'overseer-v4.sqlite'));
  initializeAndVerifySchema(db);
  try {
    const now = new Date().toISOString();
    const members = [
      { id: 'worker', role: 'author', access: 'write', adapter: 'agy-acp' },
      { id: 'reviewer', role: 'reviewer', access: 'read', adapter: 'codex-gpt' },
    ];
    db.prepare(
      `INSERT INTO cases (id, template, project_id, project_root, title, brief, actor_subject, conversation_id, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at)
       VALUES ('c-p1-5', 'review_loop', 'p-1', 'W:/repo', 't', 'b', NULL, NULL, '{}', ?, 'running', NULL, 1, 1, 0, ?, 0, 0, ?, ?)`,
    ).run(JSON.stringify(members), JSON.stringify({ '77': 1 }), now, now);

    const caseRow = {
      id: 'c-p1-5',
      template: 'review_loop' as const,
      state: 'running',
      revision: 1,
      segment: 1,
      remaining_runs: 0,
      return_holds_json: JSON.stringify({ '77': 1 }),
      config_json: '{}',
      members_json: JSON.stringify(members),
      current_q: 0,
    };

    // 1. ask_return 写返工且 remaining_runs=0 < reviewer(1) 时必须拒收 budget_exhausted
    assert.throws(
      () =>
        reserveCaseRunsInCurrentTx(
          db,
          caseRow,
          {
            caseId: 'c-p1-5',
            segment: 1,
            instanceId: 'sc-1',
            kind: 'ask_return',
            stage: 'implement',
            consumeReturnHoldAskPostId: 77,
            runs: [
              { memberId: 'worker', adapter: 'agy-acp', purpose: 'implement', access: 'write' },
            ],
          },
          now,
        ),
      (err: unknown) => err instanceof ContractError && err.reason === 'budget_exhausted',
    );

    // 2. 补足额度后验证 triggerBroadcastPostId 与 ask_gather 不覆盖 turnContext.broadcastPostId
    const res1 = reserveCaseRunsInCurrentTx(
      db,
      { ...caseRow, remaining_runs: 5, return_holds_json: '[]' },
      {
        caseId: 'c-p1-5',
        segment: 1,
        instanceId: 'sc-1',
        kind: 'solicit',
        stage: 'review',
        setCurrentQ: true,
        triggerPost: { kind: 'question', payload: { kind: 'solicit' } },
        triggerBroadcastPostId: 901,
        runBroadcastPostId: 902,
        runTurnBroadcastKind: 'ask_gather',
        runs: [
          {
            memberId: 'reviewer',
            adapter: 'codex-gpt',
            purpose: 'review',
            access: 'read',
            turnContext: { stage: 'review', broadcastPostId: 500 },
          },
        ],
      },
      now,
    );
    assert.ok(res1.triggerPostId !== null);
    const trigRow = db.prepare(`SELECT payload_json FROM posts WHERE id = ?`).get(res1.triggerPostId) as { payload_json: string };
    assert.equal(JSON.parse(trigRow.payload_json).broadcastPostId, 901);
    const runRow = db.prepare(`SELECT input_json FROM runs WHERE id = ?`).get(res1.reservedRunIds[0]!) as { input_json: string };
    const runInput = JSON.parse(runRow.input_json);
    assert.equal(runInput.broadcastPostId, 902);
    assert.equal(runInput.turnContext.broadcastPostId, 500);

    // 3. 复用既有 triggerPostId 重跑同席位触发 UNIQUE 降级（trigger_post_id 置 NULL，锚点留 turnContext.solicitPostId）
    const res2 = reserveCaseRunsInCurrentTx(
      db,
      { ...caseRow, remaining_runs: 4, return_holds_json: '[]', current_q: res1.triggerPostId! },
      {
        caseId: 'c-p1-5',
        segment: 1,
        instanceId: 'sc-1',
        kind: 'resume',
        stage: 'review',
        existingTriggerPostId: res1.triggerPostId!,
        runs: [
          {
            memberId: 'reviewer',
            adapter: 'codex-gpt',
            purpose: 'review',
            access: 'read',
            turnContext: { stage: 'review' },
          },
        ],
      },
      now,
    );
    const retryRun = db
      .prepare(`SELECT trigger_post_id, input_json FROM runs WHERE id = ?`)
      .get(res2.reservedRunIds[0]!) as { trigger_post_id: number | null; input_json: string };
    assert.equal(retryRun.trigger_post_id, null);
    assert.equal(JSON.parse(retryRun.input_json).turnContext.solicitPostId, res1.triggerPostId);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
