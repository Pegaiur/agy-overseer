// tests/unit/protocol/w4-sources-ask-and-self-only.test.ts — Wave 4 协议与 MCP 边界单测（sources[]、ask_peer 4000/16KiB、self_only 5 类拒链与 Schema）

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  MAX_CASE_SOURCES,
  OVSR_ACTION_MAX_ASK_QUESTION_CHARS,
  OVSR_ACTION_MAX_JSON_BYTES,
  buildProtocolExitFact,
  compileCasePlan,
  compileRunTurnSpec,
  normalizeSingleDispatch,
  normalizeValidatedSources,
  parseOvsrAction,
  resolveResumePlan,
  validateOvsrActionObject,
  type ResolveResumePlanInput,
  type SelfOnlyResumeContext,
} from '@ovsr/protocol';
import { buildCanonicalToolDefinitions } from '@ovsr/protocol/tools';
import {
  InvalidParamsError,
  createPeerMcpServer,
  validateCaseInput,
  validateDispatchInput,
  validateSubmitWaitInput,
} from '@ovsr/mcp';
import { parseResumeCaseInput } from '../../../packages/sidecar/src/service-case-multi.ts';

function makeBlindConsultPlan() {
  return compileCasePlan({
    template: 'consult',
    brief: '盲审核验任务',
    independentReview: true,
    members: [
      { id: 'r1', role: 'peer', workerId: 'agy-expert', adapter: 'agy-acp', canAsk: ['r2'], canHandover: ['r2'] },
      { id: 'r2', role: 'peer', workerId: 'gpt-expert', adapter: 'codex-gpt' },
      { id: 'r3', role: 'peer', workerId: 'hermes-acp', adapter: 'hermes-acp' },
    ],
  });
}

function makeHealthySelfOnlyContext(): SelfOnlyResumeContext {
  return {
    solicitPostId: 10,
    broadcastPostId: 11,
    stage: 'consult',
    requiredMembers: ['r1', 'r2'],
    memberStates: {
      r1: { memberId: 'r1', adapter: 'agy-acp', eligible: true, seedRunId: 'run-r1' },
      r2: { memberId: 'r2', adapter: 'codex-gpt', eligible: true, seedRunId: 'run-r2' },
    },
  };
}

test('W4-U1：sources[] 校验（1–8 项、三态互斥、禁 audience、与 sourceRunId/sourceMode 互斥、canonicalIntent 保序）', () => {
  assert.equal(MAX_CASE_SOURCES, 8);

  const normalized = normalizeValidatedSources([
    { caseId: 'case-a', label: '圆桌结论' },
    { runId: 'run-b', mode: 'changes', label: '冻结补丁' },
    { postId: 42 },
  ]);
  assert.equal(normalized?.length, 3);
  assert.deepEqual(normalized, [
    { kind: 'case', caseId: 'case-a', label: '圆桌结论' },
    { kind: 'run', runId: 'run-b', mode: 'changes', label: '冻结补丁' },
    { kind: 'post', postId: 42 },
  ]);

  // 空数组或 >8 项拒收
  assert.throws(
    () => normalizeValidatedSources([]),
    (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
  );
  assert.throws(
    () =>
      normalizeValidatedSources(
        Array.from({ length: 9 }, (_, i) => ({ postId: i + 1 })),
      ),
    (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
  );

  // 三态未互斥或全空拒收
  assert.throws(
    () => normalizeValidatedSources([{ caseId: 'c1', runId: 'r1' }]),
    (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
  );
  assert.throws(
    () => normalizeValidatedSources([{ label: '空项' }]),
    (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
  );

  // Phase 1 严禁开放公开 audience 参数，以及 mode 仅允许搭配 runId
  assert.throws(
    () => normalizeValidatedSources([{ caseId: 'c1', audience: 'all' }]),
    (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
  );
  assert.throws(
    () => normalizeValidatedSources([{ caseId: 'c1', mode: 'changes' }]),
    (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
  );

  // 与顶层 sourceRunId / sourceMode 严格互斥
  assert.throws(
    () => normalizeValidatedSources([{ postId: 1 }], { sourceRunId: 'run-1' }),
    (err: unknown) => err instanceof ContractError && err.reason === 'conflicting_source_inputs',
  );
  assert.throws(
    () => normalizeValidatedSources([{ postId: 1 }], { sourceMode: 'changes' }),
    (err: unknown) => err instanceof ContractError && err.reason === 'conflicting_source_inputs',
  );

  // canonicalIntent 严格保持 sources[] 顺序（顺序不同则 canonicalIntent 不同，且仅纳入请求入参）
  const planAB = compileCasePlan({
    template: 'consult',
    brief: '交接顺序测试',
    members: [{ id: 'a1', workerId: 'agy-acp' }],
    sources: [{ caseId: 'case-1' }, { postId: 7 }],
  });
  const planBA = compileCasePlan({
    template: 'consult',
    brief: '交接顺序测试',
    members: [{ id: 'a1', workerId: 'agy-acp' }],
    sources: [{ postId: 7 }, { caseId: 'case-1' }],
  });
  assert.notEqual(planAB.canonicalIntent, planBA.canonicalIntent);
  assert.ok(planAB.canonicalIntent.includes('"sources":[{"caseId":"case-1"},{"postId":7}]'));

  const singleA = normalizeSingleDispatch({
    brief: '单席多源交接',
    sources: [{ runId: 'run-x', mode: 'changes' }, { postId: 9, label: '评审要点' }],
  });
  assert.ok(
    singleA.canonicalIntent.includes(
      '"sources":[{"mode":"changes","runId":"run-x"},{"label":"评审要点","postId":9}]',
    ),
  );

  // MCP 边界同步校验
  assert.doesNotThrow(() =>
    validateDispatchInput({
      brief: '单席多源',
      requestId: 'req-src-1',
      sources: [{ caseId: 'case-1' }],
    }),
  );
  assert.throws(
    () =>
      validateDispatchInput({
        brief: '互斥冲突',
        requestId: 'req-src-2',
        sourceRunId: 'run-1',
        sources: [{ caseId: 'case-1' }],
      }),
    InvalidParamsError,
  );
  assert.throws(
    () =>
      validateDispatchInput({
        brief: '禁 audience',
        requestId: 'req-src-3',
        sources: [{ caseId: 'case-1', audience: 'producer' }],
      }),
    InvalidParamsError,
  );
});

test('W4-U2：ask_peer 独立上限 4000 字 + 动作 JSON 16 KiB（不放宽 ask_human/complete/handover）+ peer-mcp 对齐', async () => {
  assert.equal(OVSR_ACTION_MAX_ASK_QUESTION_CHARS, 4000);
  assert.equal(OVSR_ACTION_MAX_JSON_BYTES, 16_384);

  // 4000 字 ask_peer 放行，4001 字拒收
  const q4000 = '问'.repeat(4000);
  const okAsk = validateOvsrActionObject({ action: 'ask_peer', to: ['rev1'], question: q4000 });
  assert.equal(okAsk.ok, true);

  const badAsk = validateOvsrActionObject({ action: 'ask_peer', to: ['rev1'], question: '问'.repeat(4001) });
  assert.equal(badAsk.ok, false);

  // ask_human / complete.message / handover.nextStep 维持 2000 字上限不顺带放宽
  assert.equal(
    validateOvsrActionObject({ action: 'ask_human', question: '人'.repeat(2001) }).ok,
    false,
  );
  assert.equal(
    validateOvsrActionObject({ action: 'complete', message: '完'.repeat(2001) }).ok,
    false,
  );
  assert.equal(
    validateOvsrActionObject({ action: 'handover', to: 'm2', nextStep: '交'.repeat(2001) }).ok,
    false,
  );

  // 16 KiB 动作 JSON 放行（4000 汉字约 12 KiB UTF-8 + refs），超过 16 KiB 拒收
  const jsonInside16k = JSON.stringify({
    action: 'ask_peer',
    to: ['rev1'],
    question: q4000,
    refs: ['#12', 'packages/protocol/src/sources.ts'],
  });
  assert.ok(Buffer.byteLength(jsonInside16k, 'utf8') > 8192);
  assert.ok(Buffer.byteLength(jsonInside16k, 'utf8') <= 16_384);
  const parsedInside = parseOvsrAction(`正文\n\n\`\`\`ovsr-action\n${jsonInside16k}\n\`\`\``);
  assert.equal(parsedInside.ok, true);

  const hugeRefs = Array.from({ length: 16 }, (_, i) => `${i}-${'x'.repeat(500)}`);
  const jsonOver16k = JSON.stringify({
    action: 'ask_peer',
    to: ['rev1'],
    question: q4000,
    refs: hugeRefs,
  });
  assert.ok(Buffer.byteLength(jsonOver16k, 'utf8') > 16_384);
  const parsedOver = parseOvsrAction(`正文\n\n\`\`\`ovsr-action\n${jsonOver16k}\n\`\`\``);
  assert.equal(parsedOver.ok, false);

  // peer-mcp tools/list Schema 与 tools/call 校验同步对齐 4000 字
  const peerServer = createPeerMcpServer({
    parentRunId: 'run-parent',
    token: 'tok-test',
    port: 1,
    instanceId: 'sc-test',
    profile: 'next',
  });
  const listRes = await peerServer.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/list',
  });
  const tools = (listRes?.result as { tools: Array<{ inputSchema: { properties: { question: { maxLength: number } } } }> }).tools;
  assert.equal(tools[0]!.inputSchema.properties.question.maxLength, 4000);

  const overPeerCall = await peerServer.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'ask_peer',
      arguments: { to: 'rev1', question: '超'.repeat(4001) },
    },
  });
  assert.equal(overPeerCall?.error?.code, -32602);
});

test('W4-U3：resolveResumePlan(historyScope="self_only") 5 类 Fail-Closed 拒链、合法放行与 CompiledTurnSpec 隔离边界', () => {
  const plan = makeBlindConsultPlan();
  const baseInput: ResolveResumePlanInput = {
    plan,
    caseState: 'waiting',
    currentV: 0,
    currentQ: 10,
    remainingRuns: 6,
    unresolvedRunIds: [],
    exitFact: buildProtocolExitFact({
      class: 'converged',
      reason: 'consult_gathered',
      anchor: { stage: 'consult', solicitPostId: 10, broadcastPostId: 11 },
    }),
    historyScope: 'self_only',
    targetMembers: ['r1'],
    selfOnlyContext: makeHealthySelfOnlyContext(),
  };

  // 合法放行：默认 messageScope='turn'，writesWorkspace=false，historyScope='self_only'
  const okPlan = resolveResumePlan({ ...baseInput, message: '请仅增量复核边界 X' });
  assert.equal(okPlan.kind, 'continue');
  assert.equal(okPlan.historyScope, 'self_only');
  assert.equal(okPlan.writesWorkspace, false);
  assert.equal(okPlan.messageScope, 'turn');
  assert.deepEqual(okPlan.targetMembers, ['r1']);

  // CompiledTurnSpec：self_only 严禁开放同伴通信（ask_peer/handover/inlinePeer），开启 allowSessionResume
  const turnSpec = compileRunTurnSpec({
    plan,
    member: plan.members[0]!,
    memberId: 'r1',
    access: 'read',
    turnContext: { stage: 'consult', solicitPostId: 10, broadcastPostId: 11 },
    resumeKind: 'continue',
    historyScope: 'self_only',
  });
  assert.equal(turnSpec.historyVisibility, 'self_only');
  assert.equal(turnSpec.sessionLifespan, 'persistent_reuse');
  assert.equal(turnSpec.allowSessionResume, true);
  assert.equal(turnSpec.blindIsolated, false);
  assert.equal(turnSpec.allowedActions.askPeer, false);
  assert.equal(turnSpec.allowedActions.handover, false);
  assert.equal(turnSpec.allowedActions.inlinePeer, false);

  // 必填 targetMembers、禁 public、禁非 continue
  assert.throws(
    () => resolveResumePlan({ ...baseInput, targetMembers: undefined }),
    (err: unknown) => err instanceof ContractError && err.reason === 'self_only_requires_target_members',
  );
  assert.throws(
    () => resolveResumePlan({ ...baseInput, message: '禁止 public', messageScope: 'public' }),
    (err: unknown) => err instanceof ContractError && err.reason === 'message_scope_forbidden_for_self_only',
  );
  assert.throws(
    () => resolveResumePlan({ ...baseInput, next: 'review' }),
    (err: unknown) => err instanceof ContractError && err.reason === 'invalid_self_only_next',
  );

  // 拒链 ①：缺卷 / 未完整广播
  assert.throws(
    () =>
      resolveResumePlan({
        ...baseInput,
        selfOnlyContext: { ...makeHealthySelfOnlyContext(), broadcastMissing: true },
      }),
    (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL && err.reason === 'self_only_blind_unpublished',
  );

  // 拒链 ②：局部公开（incomplete）
  assert.throws(
    () =>
      resolveResumePlan({
        ...baseInput,
        selfOnlyContext: { ...makeHealthySelfOnlyContext(), broadcastIncomplete: true },
      }),
    (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL && err.reason === 'self_only_partial_broadcast',
  );

  // 拒链 ③：原答卷未被选中或已被重跑替代
  for (const reason of ['self_only_reply_not_selected', 'self_only_seed_superseded'] as const) {
    assert.throws(
      () =>
        resolveResumePlan({
          ...baseInput,
          selfOnlyContext: {
            ...makeHealthySelfOnlyContext(),
            memberStates: {
              r1: { memberId: 'r1', adapter: 'agy-acp', eligible: false, reason },
            },
          },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL && err.reason === reason,
    );
  }

  // 拒链 ④：广播后已受公开历史污染
  assert.throws(
    () =>
      resolveResumePlan({
        ...baseInput,
        selfOnlyContext: {
          ...makeHealthySelfOnlyContext(),
          memberStates: {
            r1: {
              memberId: 'r1',
              adapter: 'agy-acp',
              eligible: false,
              reason: 'self_only_public_history_polluted',
            },
          },
        },
      }),
    (err: unknown) =>
      err instanceof ContractError &&
      err.code === ERROR_CODES.STALE_CONTROL &&
      err.reason === 'self_only_public_history_polluted',
  );

  // 拒链 ⑤：驱动不支持自动会话复用 / 原 seed 会话链已断（严禁冷启降级）
  assert.throws(
    () =>
      resolveResumePlan({
        ...baseInput,
        targetMembers: ['r3'],
        selfOnlyContext: {
          ...makeHealthySelfOnlyContext(),
          requiredMembers: ['r1', 'r2', 'r3'],
          memberStates: {
            r3: {
              memberId: 'r3',
              adapter: 'hermes-acp',
              eligible: false,
              reason: 'self_only_adapter_unsupported',
            },
          },
        },
      }),
    (err: unknown) =>
      err instanceof ContractError &&
      err.code === ERROR_CODES.UNSUPPORTED &&
      err.reason === 'self_only_adapter_unsupported',
  );
  assert.throws(
    () =>
      resolveResumePlan({
        ...baseInput,
        selfOnlyContext: {
          ...makeHealthySelfOnlyContext(),
          memberStates: {
            r1: {
              memberId: 'r1',
              adapter: 'agy-acp',
              eligible: false,
              reason: 'self_only_seed_chain_broken',
            },
          },
        },
      }),
    (err: unknown) =>
      err instanceof ContractError &&
      err.code === ERROR_CODES.STALE_CONTROL &&
      err.reason === 'self_only_seed_chain_broken',
  );

  // MCP / Sidecar 入口一致校验
  const baseResume = {
    action: 'resume',
    requestId: 'req-so-1',
    caseId: 'case-1',
    expectedRevision: 2,
  };
  assert.throws(() => validateCaseInput({ ...baseResume, historyScope: 'self_only' }), /targetMembers/);
  assert.throws(
    () =>
      validateCaseInput({
        ...baseResume,
        historyScope: 'self_only',
        targetMembers: ['r1'],
        message: '禁 public',
        messageScope: 'public',
      }),
    /public/,
  );
  assert.throws(
    () =>
      validateSubmitWaitInput({
        ...baseResume,
        historyScope: 'self_only',
        targetMembers: ['r1'],
        next: 'review',
        timeoutSec: 30,
      }),
    /continue/,
  );
  assert.equal(
    parseResumeCaseInput({
      ...baseResume,
      historyScope: 'self_only',
      targetMembers: ['r1'],
      message: '增量复核',
    }).historyScope,
    'self_only',
  );
});

test('W4-U4：MCP 工具 Schema 开放 sources、historyScope 与 W5 retention（中文 description 完整），且不提前暴露 Phase 2 / audience', () => {
  const defs = buildCanonicalToolDefinitions('next');
  const collectBranchProps = (schema: Record<string, unknown>): Array<Record<string, unknown>> => {
    const out: Array<Record<string, unknown>> = [];
    if (schema['properties'] && typeof schema['properties'] === 'object') {
      out.push(schema['properties'] as Record<string, unknown>);
    }
    const branches = (schema['oneOf'] ?? schema['anyOf']) as Array<Record<string, unknown>> | undefined;
    if (Array.isArray(branches)) {
      for (const b of branches) {
        if (b['properties'] && typeof b['properties'] === 'object') {
          out.push(b['properties'] as Record<string, unknown>);
        }
      }
    }
    return out;
  };

  const dispatchBranches = collectBranchProps(
    defs.find((d) => d.name === 'overseer_dispatch')!.inputSchema as unknown as Record<string, unknown>,
  );
  const caseBranches = collectBranchProps(
    defs.find((d) => d.name === 'overseer_case')!.inputSchema as unknown as Record<string, unknown>,
  );
  const submitWaitBranches = collectBranchProps(
    defs.find((d) => d.name === 'overseer_submit_wait')!.inputSchema as unknown as Record<string, unknown>,
  );

  for (const branch of [...dispatchBranches, ...caseBranches, ...submitWaitBranches]) {
    assert.equal(branch['standbySeats'], undefined, '写入口严禁暴露只读查询投影 standbySeats');
    assert.equal(branch['cadence'], undefined, 'Phase 1 严禁提前暴露 Phase 2 cadence');
    assert.equal(branch['read_post'], undefined, 'Phase 1 严禁提前暴露 Phase 2 read_post');
    if (branch['sources']) {
      const srcProp = branch['sources'] as Record<string, unknown>;
      assert.ok(typeof srcProp['description'] === 'string' && srcProp['description'].length > 10);
      const items = srcProp['items'] as { properties?: Record<string, unknown> } | undefined;
      assert.equal(items?.properties?.['audience'], undefined, 'Phase 1 严禁暴露 sources[].audience');
    }
  }

  assert.ok(dispatchBranches.some((b) => Boolean(b['sources'])), 'overseer_dispatch 必须暴露 sources');
  assert.ok(caseBranches.some((b) => Boolean(b['sources'])), 'overseer_case(start) 必须暴露 sources');
  assert.ok(submitWaitBranches.some((b) => Boolean(b['sources'])), 'overseer_submit_wait 必须暴露 sources');

  for (const branches of [caseBranches, submitWaitBranches]) {
    const hsBranch = branches.find((b) => Boolean(b['historyScope']));
    assert.ok(hsBranch, 'resume 分支必须暴露 historyScope');
    const hsProp = hsBranch!['historyScope'] as Record<string, unknown>;
    assert.ok(typeof hsProp['description'] === 'string' && hsProp['description'].length > 10);
    assert.deepEqual(hsProp['enum'], ['self_only']);
  }
});
