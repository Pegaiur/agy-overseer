// Case 模板闭环、报告产物解析与顺序研讨上下文集成测试（零真实 Git、零静态能力覆写）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { prepareCaseContext, wrapSourceContextSections } from '../../../src/adapters/source-context.mjs';
import { isValidSignalFile } from '../../../src/sidecar/signals.mjs';
import { withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';

const CASE_CONTEXT_BUILDER = { prepareCaseContext, wrapSourceContextSections };

test('single 模板自动关闭并写入 delivery、currentV 与段级 .done 信号', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-tpl-single-');
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          finish({ status: 'completed', reportText: `完成:${spec.memberId}` });
        },
      }),
    ],
  });

  const sRes = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-single-1',
      template: 'single',
      brief: '完成单一任务',
      projectPath: projectDir,
      members: [{ id: 'm1', profile: 'worker', purpose: 'research', access: 'read' }],
    },
  });
  assert.equal(sRes.receipt.waitId, `${sRes.receipt.caseId}.s1`);
  await h.assertIdle();
  const sCase = h.store.getCase(sRes.receipt.caseId);
  assert.equal(sCase.state, 'closed');
  const delivery = sCase.posts.find((p) => p.kind === 'delivery');
  assert.ok(delivery);
  assert.equal(sCase.currentV, delivery.id);
  await h.signals.flush(1000);
  assert.equal(
    await isValidSignalFile(path.join(h.signalsDir, `${sCase.id}.s1.done`), `${sCase.id}.s1`, h.signalsDir),
    true,
  );
});

test('consult 模板并行 2 专家收齐唯一 broadcast 后转 waiting', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-tpl-consult-');
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          finish({ status: 'completed', reportText: `完成:${spec.memberId}` });
        },
      }),
      createFakeDriver({
        id: 'codex-gpt',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ threadId: `t-${spec.runId}` });
          finish({ status: 'completed', reportText: `专家意见:${spec.memberId}` });
        },
      }),
    ],
  });

  const cRes = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-consult-1',
      template: 'consult',
      brief: '评估方案风险',
      projectPath: projectDir,
      members: [
        { id: 'e1', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'e2', profile: 'gpt-expert', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const cCase = h.store.getCase(cRes.receipt.caseId);
  assert.equal(cCase.state, 'waiting');
  const cSolicit = cCase.posts.find((p) => p.kind === 'solicit');
  const cBroadcast = cCase.posts.find((p) => p.kind === 'broadcast' && p.refPostId === cSolicit.id);
  assert.ok(cBroadcast);
  assert.equal(cBroadcast.payload.replies.length, 2);
});

test('salon blind_parallel 首轮盲写互不可见，齐卷公开后交替发言收敛 @blind', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-tpl-sal-blind-');
  const calls = [];
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          calls.push({ memberId: spec.memberId, phase: spec.input?.phase, prompt: spec.rawPrompt });
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 's2' && spec.input?.phase === 'salon_turn') {
            finish({
              status: 'completed',
              reportText: '同意收敛方案。\n\n```ovsr-action\n{"action":"complete","message":"done"}\n```',
            });
            return;
          }
          if (spec.input?.phase === 'salon_blind') {
            finish({ status: 'completed', reportText: `盲写观点来自 ${spec.memberId}` });
            return;
          }
          finish({ status: 'completed', reportText: `完成:${spec.memberId}` });
        },
      }),
    ],
  });

  const salBlind = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-salon-blind-1',
      template: 'salon',
      startMode: 'blind_parallel',
      salonEnd: 'explicit',
      maxRuns: 6,
      brief: '讨论架构权衡',
      projectPath: projectDir,
      members: [
        { id: 's1', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const sbCase = h.store.getCase(salBlind.receipt.caseId);
  assert.equal(sbCase.state, 'waiting');
  assert.equal(sbCase.reason, 'salon_completed');
  const blindBc = sbCase.posts.find((p) => p.kind === 'broadcast');
  assert.ok(blindBc);
  assert.equal(blindBc.payload.replies.length, 2);

  const blindPrompts = calls.filter((c) => c.phase === 'salon_blind');
  assert.equal(blindPrompts.length, 2);
  for (const bp of blindPrompts) {
    assert.equal(bp.prompt.includes('盲写观点来自'), false);
  }
  const s2Turn = calls.find((c) => c.memberId === 's2' && c.phase === 'salon_turn');
  assert.ok(s2Turn);
  assert.ok(s2Turn.prompt.includes('盲写观点来自 s1'));
  assert.ok(s2Turn.prompt.includes('盲写观点来自 s2'));
});

test('salon sequential 顺序发言注入上一席原文且只组装一次上下文', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-tpl-sal-seq-');
  const seqPrompts = [];
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          seqPrompts.push({
            memberId: spec.memberId,
            prompt: spec.rawPrompt,
            embedded: spec.caseContextEmbeddedInRawPrompt,
          });
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 's1') {
            finish({ status: 'completed', reportText: 'FIRST_SEAT_UNIQUE_POINT_ALPHA' });
            return;
          }
          finish({
            status: 'completed',
            reportText: '同意收敛。\n\n```ovsr-action\n{"action":"complete","message":"done"}\n```',
          });
        },
      }),
    ],
  });

  const salSeq = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-salon-seq-1',
      template: 'salon',
      startMode: 'sequential',
      salonEnd: 'explicit',
      maxRuns: 4,
      brief: '顺序讨论接口命名',
      projectPath: projectDir,
      members: [
        { id: 's1', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const sqCase = h.store.getCase(salSeq.receipt.caseId);
  assert.equal(sqCase.state, 'waiting');
  assert.equal(sqCase.reason, 'salon_completed');
  assert.deepEqual(seqPrompts.map((c) => c.memberId), ['s1', 's2']);
  assert.ok(seqPrompts[1].prompt.includes('FIRST_SEAT_UNIQUE_POINT_ALPHA'));
  assert.equal(seqPrompts[1].embedded, true);
});

test('salon 全轮次（含盲写齐卷第 2 轮与 resume/continue）均强制只读', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-tpl-sal-ro-');
  const seenAccess = [];
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          seenAccess.push({ memberId: spec.memberId, phase: spec.input?.phase, access: spec.input?.access });
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          finish({
            status: 'completed',
            reportText: spec.input?.phase === 'salon_blind'
              ? `盲写观点来自 ${spec.memberId}`
              : `回复 ${spec.memberId}\n\n\`\`\`ovsr-action\n{"action":"complete","message":"done"}\n\`\`\``,
          });
        },
      }),
    ],
  });

  const salStart = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-b1-salon-ro',
      template: 'salon',
      startMode: 'blind_parallel',
      maxRuns: 6,
      brief: 'salon 只读一致性',
      projectPath: projectDir,
      members: [
        { id: 's1', profile: 'worker', purpose: 'research', access: 'write' },
        { id: 's2', profile: 'worker', purpose: 'research', access: 'write' },
      ],
    },
  });
  await h.assertIdle();
  const afterRound2 = h.store.getCase(salStart.receipt.caseId);
  assert.equal(afterRound2.state, 'waiting');
  assert.equal(afterRound2.reason, 'salon_converged');

  await h.resume({
    requestId: 'req-b1-salon-continue-1',
    caseId: salStart.receipt.caseId,
    expectedRevision: afterRound2.revision,
    next: 'continue',
    message: '继续只读发言',
  });
  await h.assertIdle();
  const afterFirstResume = h.store.getCase(salStart.receipt.caseId);
  if (seenAccess.filter((x) => x.phase === 'salon_turn').length < 2) {
    // 首次 resume 若先触发第 2 轮 turnSolicit 补广播并再次落 waiting，再 resume 一次进入 continue -> salon_turn 分支
    await h.resume({
      requestId: 'req-b1-salon-continue-2',
      caseId: salStart.receipt.caseId,
      expectedRevision: afterFirstResume.revision,
      next: 'continue',
      message: '继续只读发言',
    });
    await h.assertIdle();
  }

  const blindEntries = seenAccess.filter((x) => x.phase === 'salon_blind');
  const turnEntries = seenAccess.filter((x) => x.phase === 'salon_turn');
  const finalSalon = h.store.getCase(salStart.receipt.caseId);
  assert.equal(blindEntries.length, 2);
  assert.equal(turnEntries.length, 4, 'unanimous 模式下应覆盖齐卷第 2 轮与 resume/continue 第 3 轮全员只读 salon_turn');
  assert.ok([...blindEntries, ...turnEntries].every((x) => x.access === 'read'));
  assert.equal(finalSalon.runs.length, 6);
  assert.ok(finalSalon.runs.every((r) => r.access === 'read'));
});

test('长历史顺序 salon 必保留紧邻上一席原文并诚实披露材料不完整', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-tpl-sal-hist-');
  let turnIdx = 0;
  let lastSeatPrompt = '';
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          turnIdx += 1;
          if (turnIdx <= 5) {
            finish({ status: 'completed', reportText: `HIST_${turnIdx}_${String.fromCharCode(0x41 + turnIdx).repeat(10000)}` });
            return;
          }
          if (turnIdx === 6) {
            finish({ status: 'completed', reportText: 'IMMEDIATE_PREV_SEAT_TOKEN_98765' });
            return;
          }
          lastSeatPrompt = spec.rawPrompt;
          finish({ status: 'completed', reportText: 'done\n\n```ovsr-action\n{"action":"complete"}\n```' });
        },
      }),
    ],
  });

  await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-p113-e2e-sal',
      template: 'salon',
      startMode: 'sequential',
      maxRuns: 8,
      brief: '长历史顺序研讨上一席优先',
      projectPath: projectDir,
      members: [
        { id: 's1', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  assert.ok(lastSeatPrompt.includes('IMMEDIATE_PREV_SEAT_TOKEN_98765'), '顺序 salon 第 7 席必须看到紧邻第 6 席原文');
  assert.equal(lastSeatPrompt.includes('HIST_1_'), false, '超出 24576 字符预算时最旧历史应被诚实裁剪');
  assert.ok(lastSeatPrompt.includes('[材料不完整提醒]'), '裁剪历史后必须诚实披露材料不完整');
});

test('review_loop 对同一齐卷 broadcast 连续两次 manual resume(next=rework) 不撞唯一键', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-tpl-rw-twice-');
  let reworkCount = 0;
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.phase === 'rework') {
            reworkCount += 1;
            finish({
              status: 'completed',
              reportText: `返工第 ${reworkCount} 次\n\n\`\`\`ovsr-action\n{"action":"complete","outcome":"changed"}\n\`\`\``,
            });
            return;
          }
          finish({ status: 'completed', reportText: spec.memberId === 'author' ? 'V1' : '通过，无需修改。' });
        },
      }),
    ],
  });

  const rl2 = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-p16-rework-twice',
      template: 'review_loop',
      brief: '二次返工验证',
      projectPath: projectDir,
      maxRuns: 6,
      maxReworks: 0,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  let cRl = h.store.getCase(rl2.receipt.caseId);
  await h.resume({
    requestId: 'req-p16-rw-1',
    caseId: cRl.id,
    expectedRevision: cRl.revision,
    next: 'rework',
  });
  await h.assertIdle();
  cRl = h.store.getCase(cRl.id);
  await h.resume({
    requestId: 'req-p16-rw-2',
    caseId: cRl.id,
    expectedRevision: cRl.revision,
    next: 'rework',
  });
  await h.assertIdle();
  cRl = h.store.getCase(cRl.id);
  assert.equal(reworkCount, 2);
  assert.equal(cRl.state, 'waiting');
  // 新协议下返工显式 changed 会同段自动触发盲审，无控制块盲审落 review_unverified
  assert.equal(cRl.reason, 'review_unverified');
});

test('review_loop 45KiB 报告结构化 outcome 触发返工，无控制块正文落 review_unverified（零正则误判）', async (t) => {
  const projectDirA = withTempDir(t, 'ovsr-tpl-verdict-a-');
  const projectDirB = withTempDir(t, 'ovsr-tpl-verdict-b-');
  const body45k = (tag, suffix = '') => `${tag}_${'甲'.repeat(15000)}${suffix}`;
  const reworkSeen = new Set();

  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.phase === 'implement') {
            finish({ status: 'completed', reportText: 'impl v1' });
            return;
          }
          if (spec.input?.phase === 'review') {
            if (spec.rawPrompt.includes('TAIL_STRUCT_OUTCOME')) {
              finish({
                status: 'completed',
                reportText: body45k('REV', '\n结论：需要修改并发边界\n\n```ovsr-action\n{"action":"complete","outcome":"changes_requested"}\n```'),
              });
              return;
            }
            finish({
              status: 'completed',
              reportText: `${'概述说明'.repeat(120)}\n\nVerdict: revise\n请修正边界条件。`,
            });
            return;
          }
          reworkSeen.add(spec.caseId);
          finish({ status: 'completed', reportText: 'rework done\n\n```ovsr-action\n{"action":"complete","outcome":"changed"}\n```' });
        },
      }),
    ],
  });

  const rlStruct = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-verdict-zh-45k',
      template: 'review_loop',
      maxRuns: 4,
      maxReworks: 1,
      brief: 'TAIL_STRUCT_OUTCOME',
      projectPath: projectDirA,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  const rlProseOnly = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-verdict-en-revise',
      template: 'review_loop',
      maxRuns: 5,
      maxReworks: 1,
      brief: 'PROSE_NO_OUTCOME',
      projectPath: projectDirB,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h.assertIdle();

  const cStruct = h.store.getCase(rlStruct.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(reworkSeen.has(cStruct.id), true, '结构化 outcome=changes_requested 必须触发返工');
  const revReply = cStruct.posts.find((p) => p.kind === 'reply' && p.fromMember === 'r1');
  assert.equal(revReply.payload.verdict, 'changes_requested');
  assert.equal(cStruct.reason, 'max_reworks_reached', '返工后同段自动复审因达 maxReworks 上限停 max_reworks_reached');

  const cProse = h.store.getCase(rlProseOnly.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(reworkSeen.has(cProse.id), false, '无控制块纯正文严禁经正则触发返工');
  assert.equal(cProse.reason, 'review_unverified');
});

test('双 45KiB 报告齐卷后 case_detail 远低于 512KiB 且完整原文可经 artifact 读取', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-tpl-45k-');
  const body45k = (tag) => `${tag}_${'甲'.repeat(15000)}`;
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          finish({ status: 'completed', reportText: body45k(`CONSULT_${spec.memberId}`) });
        },
      }),
    ],
  });

  const cRes = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-fp3-r1-45k',
      template: 'consult',
      brief: '双 45KiB 报告齐卷体积上限验证',
      projectPath: projectDir,
      members: [
        { id: 'e1', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'e2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const detail = h.store.getCase(cRes.receipt.caseId);
  const detailBytes = Buffer.byteLength(JSON.stringify(detail), 'utf8');
  assert.ok(detailBytes < 64 * 1024, `双 45KiB 报告齐卷后 case_detail 应远低于 512 KiB，实际 ${detailBytes} B`);

  for (const r of detail.runs) {
    assert.equal(r.result.reportText, undefined);
    const art = h.store.readArtifact({ runId: r.id, kind: 'report', offset: 0, limit: 65536 });
    assert.ok(art.totalBytes > 40 * 1024, `完整 45KiB 原文应仍可经 artifact 读取，实际 ${art.totalBytes} B`);
  }
  const replies = detail.posts.filter((p) => p.kind === 'reply');
  assert.equal(replies.length, 2);
  for (const rp of replies) {
    for (const field of ['text', 'body', 'rawReport', 'bodyText']) {
      assert.equal(rp.payload[field], undefined);
    }
    assert.ok(rp.payload.reportPath);
    assert.ok(rp.payload.artifactDir);
  }
  const bc = detail.posts.find((p) => p.kind === 'broadcast');
  assert.equal(bc.payload.replyPostIds.length, 2);
  assert.equal(bc.payload.replies.length, 2);
  for (const snap of bc.payload.replies) {
    for (const field of ['text', 'body', 'rawReport', 'bodyText']) {
      assert.equal(snap.payload[field], undefined);
    }
    assert.ok(snap.payload.reportPath);
  }
});

test('无内联 reportText 时从 reportPath 全文解析尾部 ovsr-action，超 512KiB 截断诚实停步', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-tpl-rfile-');
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          const dir = path.join(h.storeHarness.runsDir, spec.runId);
          fs.mkdirSync(dir, { recursive: true });
          const rp = path.join(dir, 'report.md');
          if (spec.rawPrompt.includes('SHORT_REPORT_ACTION')) {
            const filler = '背景分析。'.repeat(200);
            fs.writeFileSync(rp, `${filler}\n\n\`\`\`ovsr-action\n{"action":"ask_human","question":"需要人工确认"}\n\`\`\`\n`, 'utf8');
          } else if (spec.rawPrompt.includes('HUGE_VALID_TAIL')) {
            const prefix = '中'.repeat(180_000);
            fs.writeFileSync(rp, `${prefix}\n\n\`\`\`ovsr-action\n{"action":"ask_human","question":"超长尾部拍板"}\n\`\`\`\n`, 'utf8');
          } else {
            const prefix = '中'.repeat(180_000);
            fs.writeFileSync(rp, `${prefix}\n纯超长正文无控制块。\n`, 'utf8');
          }
          finish({ status: 'completed', result: { reportPath: rp, preview: 'truncated' } });
        },
      }),
    ],
  });

  const rfShort = await h.startCase({
    input: { action: 'start', requestId: 'req-rf-short', template: 'single', brief: 'SHORT_REPORT_ACTION', projectPath: projectDir, members: [{ id: 'm1', profile: 'worker', purpose: 'research', access: 'read' }] },
  });
  const rfHugeOk = await h.startCase({
    input: { action: 'start', requestId: 'req-rf-huge-ok', template: 'single', brief: 'HUGE_VALID_TAIL', projectPath: projectDir, members: [{ id: 'm1', profile: 'worker', purpose: 'research', access: 'read' }] },
  });
  const rfHugeProse = await h.startCase({
    input: { action: 'start', requestId: 'req-rf-huge-prose', template: 'salon', startMode: 'sequential', maxRuns: 3, brief: 'HUGE_PROSE_ONLY', projectPath: projectDir, members: [{ id: 'm1', profile: 'worker', purpose: 'research', access: 'read' }, { id: 'm2', profile: 'worker', purpose: 'research', access: 'read' }] },
  });
  await h.assertIdle();

  assert.equal(h.store.getCase(rfShort.receipt.caseId).state, 'waiting');
  assert.equal(h.store.getCase(rfShort.receipt.caseId).reason, 'ask_human');
  assert.equal(h.store.getCase(rfHugeOk.receipt.caseId).state, 'waiting');
  assert.equal(h.store.getCase(rfHugeOk.receipt.caseId).reason, 'ask_human');
  const proseCase = h.store.getCase(rfHugeProse.receipt.caseId);
  assert.equal(proseCase.state, 'waiting');
  assert.equal(proseCase.reason, 'action_parse_incomplete');
  assert.equal(proseCase.runs.length, 1, '非单发超长截断未确认完整性时绝不得按隐式 complete 推进下一席');
});

test('畸形 ovsr-action 原文保留于 report 产物并转 waiting(invalid_action)', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-tpl-malformed-');
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          finish({ status: 'completed', reportText: '正文原文保留。\n\n```ovsr-action\n{bad json\n```' });
        },
      }),
    ],
  });

  const mRes = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-malformed-1',
      template: 'single',
      brief: '畸形动作保留原文',
      projectPath: projectDir,
      members: [{ id: 'm1', profile: 'worker', purpose: 'research', access: 'read' }],
    },
  });
  await h.assertIdle();
  const mCase = h.store.getCase(mRes.receipt.caseId);
  assert.equal(mCase.state, 'waiting');
  assert.equal(mCase.reason, 'invalid_action');
  const deliv = mCase.posts.find((p) => p.kind === 'delivery');
  assert.equal(deliv.payload.rawReport, undefined);
  assert.equal(deliv.payload.body, undefined);
  assert.equal(deliv.payload.text, undefined);
  assert.ok(deliv.payload.preview.includes('正文原文保留'));
  assert.equal(deliv.payload.actionError.executed, false);
  const malArt = h.store.readArtifact({ runId: deliv.sourceRunId, kind: 'report' });
  assert.ok(malArt.content.includes('正文原文保留'));
  assert.ok(malArt.content.includes('{bad json'));
});
