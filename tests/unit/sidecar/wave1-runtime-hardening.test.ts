// tests/unit/sidecar/wave1-runtime-hardening.test.ts — Wave 1 单元测试（活动节流、统一终态诊断、声明式 Query 校验、Codex 线程命名与项目匹配）

import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  QUERY_VIEWS,
  QUERY_VIEW_ALLOWED_KEYS,
  findDisallowedQueryKeys,
  type StopEvidence,
} from '@ovsr/protocol';
import {
  AcpTransport,
  MAX_TOOL_EVENTS,
  MAX_TOOL_EVENT_TITLE_CHARS,
  listAllDesktopProjects,
  matchDesktopProject,
  upsertToolEvent,
  type AcpToolEvent,
} from '@ovsr/drivers';
import {
  InvalidParamsError,
  defaultNextActionForError,
  validateQueryInput,
  wrapBusinessError,
} from '@ovsr/mcp';
import {
  DIAGNOSTIC_MESSAGE_MAX_CHARS,
  MAX_THREAD_TITLE_CHARS,
  RunActivityTracker,
  buildEarlyExitSettlementInput,
  deriveFallbackProjectName,
  isUnstartedBoundRun,
  mapContractErrorToHttpStatus,
  resolveOutcomeSettlement,
  resolveRunThreadTitle,
} from '@ovsr/sidecar';

const UNSETTLED_EVIDENCE: StopEvidence = {
  protocolStop: false,
  forced: true,
  killExit: 0,
  exitSeen: true,
  closeSeen: true,
  residualRisk: 'descendants_unverified',
};

const SETTLED_EVIDENCE: StopEvidence = {
  protocolStop: true,
  forced: false,
  killExit: null,
  exitSeen: true,
  closeSeen: true,
  residualRisk: null,
};

test('声明式 QUERY_VIEW_ALLOWED_KEYS 与 validateQueryInput：11 视图含 workers、跨视图错传 Fail-Closed (-32602)，list(caseId) 与同值 detail/projection 放行', () => {
  assert.equal(QUERY_VIEWS.length, 11);
  assert.ok(QUERY_VIEW_ALLOWED_KEYS.workers.has('keep'));
  assert.ok(QUERY_VIEW_ALLOWED_KEYS.workers.has('leased'));
  assert.ok(QUERY_VIEW_ALLOWED_KEYS.workers.has('state'));
  assert.ok(QUERY_VIEW_ALLOWED_KEYS.list.has('caseId'));
  assert.ok(QUERY_VIEW_ALLOWED_KEYS.projects.has('includeActivity'));
  assert.ok(QUERY_VIEW_ALLOWED_KEYS.projects.has('includeWorkers'));
  assert.ok(QUERY_VIEW_ALLOWED_KEYS.projects.has('projectId'));
  assert.ok(QUERY_VIEW_ALLOWED_KEYS.projects.has('projectPath'));

  // workers 视图合法参数放行，非法 state/limit/跨视图参数拒收
  assert.equal(validateQueryInput({ view: 'workers', state: 'idle', keep: true, leased: false, limit: 20 })['view'], 'workers');
  assert.throws(() => validateQueryInput({ view: 'workers', state: 'running' }), InvalidParamsError);
  assert.throws(() => validateQueryInput({ view: 'workers', limit: 51 }), InvalidParamsError);
  assert.throws(() => validateQueryInput({ view: 'workers', includeWorkers: true }), InvalidParamsError);

  // 跨视图错传参数全部被 Fail-Closed 拦截
  assert.deepEqual(findDisallowedQueryKeys('status', { view: 'status', runId: 'r1', includeActivity: true }), [
    'includeActivity',
  ]);
  const invalidCases: Array<Record<string, unknown>> = [
    { view: 'status', runId: 'r1', includeActivity: true },
    { view: 'status', runId: 'r1', limit: 10 },
    { view: 'detail', runId: 'r1', detail: 'full' },
    { view: 'list', includeWorkers: true },
    { view: 'list', includeActivity: true },
    { view: 'case_status', caseId: 'c1', detail: 'compact' },
    { view: 'case_detail', caseId: 'c1', projectPath: '/tmp/repo' },
    { view: 'projects', limit: 5 },
    { view: 'artifact', runId: 'r1', detail: 'full' },
    { view: 'request', requestId: 'req-1', caseId: 'c1' },
    { view: 'reconcile', runId: 'r1', cursor: 'abc' },
  ];
  for (const input of invalidCases) {
    assert.throws(
      () => validateQueryInput(input),
      (err: unknown) => err instanceof InvalidParamsError && err.code === -32602,
      `应当拒绝跨视图错传：${JSON.stringify(input)}`,
    );
  }

  // 合规 list(caseId) 与 detail/projection 同值兼容
  const listOut = validateQueryInput({
    view: 'list',
    caseId: 'case-123',
    detail: 'full',
    projection: 'full',
    limit: 25,
  });
  assert.equal(listOut['caseId'], 'case-123');
  assert.equal(listOut['detail'], 'full');
  assert.equal(listOut['projection'], undefined);

  // detail 与 projection 冲突拒收
  assert.throws(
    () => validateQueryInput({ view: 'case_detail', caseId: 'c1', detail: 'compact', projection: 'full' }),
    (err: unknown) =>
      err instanceof InvalidParamsError && err.details?.['reason'] === 'conflicting_projection_detail',
  );

  // 各视图 limit 边界保持精确
  assert.throws(() => validateQueryInput({ view: 'list', limit: 51 }), InvalidParamsError);
  assert.throws(() => validateQueryInput({ view: 'case_list', limit: 51 }), InvalidParamsError);
  assert.throws(() => validateQueryInput({ view: 'case_detail', caseId: 'c1', limit: 501 }), InvalidParamsError);
  assert.throws(() => validateQueryInput({ view: 'artifact', runId: 'r1', limit: 3 }), InvalidParamsError);
  assert.doesNotThrow(() => validateQueryInput({ view: 'case_detail', caseId: 'c1', limit: 500 }));
  assert.doesNotThrow(() => validateQueryInput({ view: 'artifact', runId: 'r1', limit: 4 }));
});

test('settlement-diagnostics：共享 isUnstartedBoundRun(turnId)、保留驱动 originalStatus/Reason、Sidecar 降级补录与脱敏限长 diagnosticMessage', () => {
  // turnId 非空时严禁视为未启动绑定
  assert.equal(isUnstartedBoundRun({ sendState: 'bound', startedAt: null, turnId: null }), true);
  assert.equal(isUnstartedBoundRun({ sendState: 'bound', startedAt: null, turnId: undefined }), true);
  assert.equal(isUnstartedBoundRun({ sendState: 'bound', startedAt: null, turnId: 'turn-1' }), false);
  assert.equal(isUnstartedBoundRun({ sendState: 'bound', startedAt: '2026-01-01T00:00:00Z', turnId: null }), false);

  // 驱动已有 originalStatus/originalReason 时绝不覆写，且脱敏凭据并截断 <= 512 字符
  const longSecretMsg = `auth failed Authorization: Bearer sk-secret-999999 ANTIGRAVITY_CSRF_TOKEN=tok-abc ${'x'.repeat(600)}`;
  const preserved = resolveOutcomeSettlement({
    current: { sendState: 'bound', startedAt: '2026-01-01T00:00:00Z', turnId: 't1' },
    outcome: {
      status: 'blocked',
      reason: 'interaction_unavailable',
      message: longSecretMsg,
      result: {
        originalStatus: 'blocked',
        originalReason: 'driver_first_reason',
        reportText: '绝不可落库的原文',
      },
    },
    recordedStopEvidence: UNSETTLED_EVIDENCE,
    stopError: 'handle.stop failed api_key=leak-key-123',
    artifactPath: null,
    artifactWriteFailed: false,
    includeReportPathAlias: true,
  });
  assert.equal(preserved.effectiveStatus, 'unknown');
  assert.equal(preserved.effectiveReason, 'descendants_unverified');
  assert.equal(preserved.resultPayload['originalStatus'], 'blocked');
  assert.equal(preserved.resultPayload['originalReason'], 'driver_first_reason');
  assert.equal(preserved.resultPayload['reportText'], undefined);
  const diag = String(preserved.resultPayload['diagnosticMessage'] ?? '');
  assert.ok(diag.length > 0 && diag.length <= DIAGNOSTIC_MESSAGE_MAX_CHARS);
  assert.equal(diag.includes('sk-secret-999999'), false);
  assert.equal(diag.includes('tok-abc'), false);
  assert.equal(diag.includes('leak-key-123'), false);

  // Sidecar 侧发生新降级（artifact_write_failed）且驱动未记录原始状态时补录 originalStatus/Reason
  const artDegraded = resolveOutcomeSettlement({
    current: { sendState: 'bound', startedAt: '2026-01-01T00:00:00Z', turnId: null },
    outcome: { status: 'completed', reason: 'end_turn', message: '完成但归档将失败' },
    recordedStopEvidence: SETTLED_EVIDENCE,
    artifactPath: null,
    artifactWriteFailed: true,
    artifactErrorMsg: 'ENOSPC disk full',
    includeReportPathAlias: false,
  });
  assert.equal(artDegraded.effectiveStatus, 'failed');
  assert.equal(artDegraded.effectiveReason, 'artifact_write_failed');
  assert.equal(artDegraded.resultPayload['originalStatus'], 'completed');
  assert.equal(artDegraded.resultPayload['originalReason'], 'end_turn');
  assert.match(String(artDegraded.resultPayload['diagnosticMessage']), /ENOSPC disk full/);

  // 早退结算贯通 stopError 降级为 unknown 并保留 lastToolEvents 与脱敏诊断
  const early = buildEarlyExitSettlementInput({
    runId: 'run-early-1',
    instanceId: 'inst-1',
    current: { sendState: 'none', startedAt: null, turnId: null },
    kind: 'cancelled_before_send',
    reason: 'cancelled_before_send',
    message: '用户取消',
    stopEvidence: null,
    stopError: 'stop timeout Bearer secret-token-xyz',
    lastToolEvents: [{ id: 'tc-1', title: 'read_file', status: 'running' }],
  });
  assert.equal(early.status, 'unknown');
  assert.equal(early.reason, 'stop_failed');
  assert.equal(early.refundBudget, false);
  assert.equal(early.result?.['originalStatus'], 'cancelled');
  assert.equal(early.result?.['originalReason'], 'cancelled_before_send');
  assert.equal(String(early.result?.['diagnosticMessage']).includes('secret-token-xyz'), false);
  assert.deepEqual(early.result?.['toolEvents'], [{ id: 'tc-1', title: 'read_file', status: 'running' }]);
});

test('RunActivityTracker：leading+trailing 节流、指纹去重、STALE_CONTROL 吞错、onStarted 冲刷对齐与 takeAndDispose 防倒覆盖', async () => {
  let fakeNow = 10_000;
  const calls: Array<{
    readonly runId: string;
    readonly activityText?: string | null;
    readonly toolEvents?: readonly Readonly<Record<string, unknown>>[];
  }> = [];
  let throwStale = false;

  const tracker = new RunActivityTracker({
    instanceId: 'inst-1',
    intervalMs: 40,
    now: () => fakeNow,
    store: {
      recordRunActivity(input) {
        if (throwStale) {
          throw new ContractError(ERROR_CODES.STALE_CONTROL, 'run terminal');
        }
        calls.push({
          runId: input.runId,
          activityText: input.activityText,
          toolEvents: input.toolEvents,
        });
      },
    },
  });

  try {
    // 1. leading 立即落盘
    tracker.record('r1', {
      text: '读取文件 A',
      toolEvents: [{ id: 't1', title: 'read A', status: 'running' }],
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.activityText, '读取文件 A');

    // 2. 相同负载指纹去重（不重复写入）
    fakeNow += 100;
    tracker.record('r1', {
      text: '读取文件 A',
      toolEvents: [{ id: 't1', title: 'read A', status: 'running' }],
    });
    assert.equal(calls.length, 1);

    // 3. 窗口内快速连续更新合并为单次 trailing，且 onStarted 立即冲刷
    tracker.record('r1', {
      text: '读取文件 B',
      toolEvents: [{ id: 't1', title: 'read A', status: 'completed' }],
    });
    assert.equal(calls.length, 2); // 因为 fakeNow 已过 100ms >= 40ms，触发 leading
    fakeNow += 5;
    tracker.record('r1', {
      text: '读取文件 C',
      toolEvents: [{ id: 't2', title: 'read C', status: 'running' }],
    });
    assert.equal(calls.length, 2); // 窗口内挂起

    // onStarted 完成后立即冲刷内存更新快照并对齐去重基线
    tracker.reconcileAfterStarted('r1', 'prompt_sent');
    assert.equal(calls.length, 3);
    assert.equal(calls[2]!.activityText, '读取文件 C');

    // 4. 窗口内新事件排入 trailing，但结算前 takeAndDispose 取消挂起定时器并回收最后快照
    fakeNow += 5;
    tracker.record('r1', {
      text: '工具 D',
      toolEvents: [{ id: 't3', title: 'tool D', status: 'running' }],
    });
    assert.equal(calls.length, 3);
    const recovered = tracker.takeAndDispose('r1');
    assert.equal(recovered?.activityText, '工具 D');
    assert.deepEqual(recovered?.toolEvents, [{ id: 't3', title: 'tool D', status: 'running' }]);

    // 等待超过节流窗口 + 迟到 record 均绝不再写入 Store
    await new Promise((r) => setTimeout(r, 70));
    tracker.record('r1', { text: '迟到活动' });
    assert.equal(calls.length, 3);

    // 5. STALE_CONTROL 被吞掉绝不抛错污染主 Run
    throwStale = true;
    assert.doesNotThrow(() => tracker.record('r2', { text: '已终态写入' }));
  } finally {
    tracker.disposeAll();
  }
});

test('upsertToolEvent 在入口统一裁剪字段长度并维持 <= 64 条有界快照', () => {
  const events: AcpToolEvent[] = [];
  upsertToolEvent(events, {
    id: 'tc-long',
    title: `prefix\n${'A'.repeat(300)}`,
    status: 'in_progress\r\n' + 'S'.repeat(100),
  });
  assert.equal(events.length, 1);
  assert.ok(events[0]!.title.length <= MAX_TOOL_EVENT_TITLE_CHARS);
  assert.equal(events[0]!.title.includes('\n'), false);
  assert.ok(events[0]!.status.length <= 64);

  for (let i = 0; i < MAX_TOOL_EVENTS + 10; i += 1) {
    upsertToolEvent(events, { id: `ev-${i}`, title: `title-${i}`, status: 'completed' });
  }
  assert.equal(events.length, MAX_TOOL_EVENTS);
  assert.equal(events[events.length - 1]!.id, `ev-${MAX_TOOL_EVENTS + 9}`);
});

test('resolveRunThreadTitle 与 deriveFallbackProjectName：单发/多成员后缀预留 <= 120 与盲审中性脱敏', () => {
  const singleTitle = resolveRunThreadTitle({
    caseTitle: '修复数据库锁竞态问题',
    brief: '详细简报',
    caseId: 'case-12345678-aaaa',
    template: 'single',
    memberId: 'm1',
    isBlindTurn: false,
  });
  assert.equal(singleTitle, '修复数据库锁竞态问题');

  // 多成员超长主标题先为后缀预留长度，总长严格 <= 120 且完整保留后缀
  const multiTitle = resolveRunThreadTitle({
    caseTitle: '超长主标题'.repeat(40),
    brief: 'ignored',
    caseId: 'case-12345678-bbbb',
    template: 'review_loop',
    alias: 'strict-reviewer',
    memberId: 'r1',
    isBlindTurn: false,
  });
  assert.ok(multiTitle.length <= MAX_THREAD_TITLE_CHARS);
  assert.ok(multiTitle.endsWith(' · strict-reviewer'));

  // 盲审轮（含 salon_blind 持久 seed）强制中性脱敏，严禁泄漏 brief 或敏感别名
  const blindTitle = resolveRunThreadTitle({
    caseTitle: '机密方案标题',
    brief: '绝密简报内容不应出现',
    caseId: 'case-abcdef12-9999',
    template: 'salon',
    alias: 'secret-alias',
    memberId: 'm2',
    isBlindTurn: true,
  });
  assert.equal(blindTitle, 'OVSR · salon · abcdef12 · m2');
  assert.equal(blindTitle.includes('机密'), false);
  assert.equal(blindTitle.includes('secret-alias'), false);

  assert.equal(deriveFallbackProjectName('C:\\Work\\agy-overseer\\'), 'agy-overseer');
  assert.equal(deriveFallbackProjectName('/srv/repos/demo-app'), 'demo-app');
});

test('listAllDesktopProjects 兼容 data/projects/items 与 roots[]/root 及 matchDesktopProject 优先级与同名跨盘防误配', async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const transport = new AcpTransport({ stdin, stdout, defaultTimeoutMs: 2_000 });

  stdin.on('data', (chunk) => {
    const lines = chunk.toString('utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      const msg = JSON.parse(line) as { id: number; params?: { cursor?: string } };
      if (!msg.params?.cursor) {
        stdout.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              data: [
                {
                  id: 'p-data-1',
                  name: 'agy-overseer',
                  roots: ['C:\\Repos\\agy-overseer', { path: 'C:\\Repos\\agy-overseer-sub' }],
                },
                {
                  id: 'p-data-2',
                  name: 'shared-name',
                  roots: [{ root: 'D:\\Other\\shared-name' }],
                },
              ],
              nextCursor: 'page-2',
            },
          })}\n`,
        );
      } else {
        stdout.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              items: [
                {
                  id: 'p-item-3',
                  name: 'shared-name',
                  root: 'E:\\Mirror\\shared-name',
                },
              ],
            },
          })}\n`,
        );
      }
    }
  });

  const listed = await listAllDesktopProjects(transport, 2_000);
  transport.close();

  assert.equal(listed.length, 3);
  assert.deepEqual(listed[0]!.roots, ['C:\\Repos\\agy-overseer', 'C:\\Repos\\agy-overseer-sub']);
  assert.deepEqual(listed[1]!.roots, ['D:\\Other\\shared-name']);
  assert.deepEqual(listed[2]!.roots, ['E:\\Mirror\\shared-name']);

  // 精确匹配 roots[] 任一项（Windows 大小写折叠）
  const exactSub = matchDesktopProject(listed, {
    cwd: 'c:\\repos\\agy-overseer-sub',
    platform: 'win32',
  });
  assert.equal(exactSub?.id, 'p-data-1');

  // 最长祖先优先于同名 fallbackProjectName
  const byPathOverFallback = matchDesktopProject(listed, {
    cwd: 'D:\\Other\\shared-name\\packages\\core',
    fallbackProjectName: 'agy-overseer',
    platform: 'win32',
  });
  assert.equal(byPathOverFallback?.id, 'p-data-2');

  // 路径未命中且存在明确异盘根证据时，严禁按目录基名误配到他盘同名项目（返回 null）
  const crossDriveUnmatched = matchDesktopProject(listed, {
    cwd: 'Z:\\Unmapped\\agy-overseer',
    fallbackProjectName: 'agy-overseer',
    platform: 'win32',
  });
  assert.equal(crossDriveUnmatched, null);
  // 同盘未命中但唯一命中无异盘冲突项目时可兜底
  const sameDriveFallback = matchDesktopProject(listed, {
    cwd: 'C:\\Unmapped\\agy-overseer',
    fallbackProjectName: 'agy-overseer',
    platform: 'win32',
  });
  assert.equal(sameDriveFallback?.id, 'p-data-1');

  // 路径未命中且同名跨盘项目不唯一时，fallbackProjectName 严禁误配（返回 null）
  const ambiguousFallback = matchDesktopProject(listed, {
    cwd: 'F:\\Third\\shared-name',
    fallbackProjectName: 'shared-name',
    platform: 'win32',
  });
  assert.equal(ambiguousFallback, null);

  // 显式 explicitProject 优先级高于路径
  const explicit = matchDesktopProject(listed, {
    cwd: 'D:\\Other\\shared-name',
    explicitProject: 'p-data-1',
    platform: 'win32',
  });
  assert.equal(explicit?.id, 'p-data-1');
});

test('盲审回归（P1-1 / P1-2）：诊断脱敏私密绝对路径与 JSON 引号凭据，SQLite 持续锁错时节流窗口仍生效', async () => {
  const { resolveOutcomeSettlement, buildEarlyExitSettlementInput } = await import(
    '../../../packages/sidecar/src/settlement-diagnostics.ts'
  );
  const { RunActivityTracker } = await import(
    '../../../packages/sidecar/src/activity-throttle.ts'
  );

  // P1-1：私密绝对路径、JSON 引号凭据与 artifactError/earlyExit 副本均须脱敏
  const settled = resolveOutcomeSettlement({
    current: { sendState: 'bound', startedAt: '2026-12-26T00:00:00.000Z', turnId: 't-1' },
    outcome: {
      status: 'completed',
      reason: 'end_turn',
      message: 'Failed at C:\\Users\\alice\\AppData\\Local\\Temp\\gemini-1 with {"password":"super-secret-value","api_key":"sk-123456"}',
    },
    recordedStopEvidence: undefined,
    artifactPath: null,
    artifactWriteFailed: true,
    artifactErrorMsg: 'ENOENT /Users/alice/.codex/auth.json {"authorization":"Bearer tok_999999"}',
  });
  const diag = String(settled.resultPayload['diagnosticMessage'] ?? '');
  const artErr = String(settled.resultPayload['artifactError'] ?? '');
  assert.equal(diag.includes('C:\\Users\\alice'), false);
  assert.equal(diag.includes('super-secret-value'), false);
  assert.equal(diag.includes('sk-123456'), false);
  assert.equal(artErr.includes('/Users/alice'), false);
  assert.equal(artErr.includes('tok_999999'), false);
  assert.ok(diag.includes('<redacted-path>') && diag.includes('[REDACTED]'));
  assert.ok(artErr.includes('<redacted-path>') && artErr.includes('[REDACTED]'));

  const early = buildEarlyExitSettlementInput({
    runId: 'r-early-redact',
    instanceId: 'sc-1',
    current: { sendState: 'none', startedAt: null, turnId: null },
    kind: 'start_failure',
    reason: 'adapter_start_error',
    message: 'open C:\\Users\\bob\\secret.key {"password":"pw-secret"}',
    stopEvidence: null,
  });
  const earlySummary = String((early.result as Record<string, unknown>)['summary'] ?? '');
  const earlyError = String((early.result as Record<string, unknown>)['error'] ?? '');
  assert.equal(earlySummary.includes('C:\\Users\\bob'), false);
  assert.equal(earlyError.includes('pw-secret'), false);

  // P1-2：持续抛出 database is locked 时，同一节流窗口内 50 次调用仅尝试 1 次写库
  let now = 10_000;
  let attempts = 0;
  const tracker = new RunActivityTracker({
    instanceId: 'sc-lock',
    intervalMs: 1_500,
    now: () => now,
    store: {
      recordRunActivity() {
        attempts += 1;
        throw new Error('database is locked');
      },
    },
  });
  for (let i = 0; i < 50; i += 1) {
    tracker.record('r-lock', { text: `step-${i}` });
  }
  assert.equal(attempts, 1, '同一节流窗口内持续失败不得重复冲入 BEGIN IMMEDIATE');
  // 推进时钟跨过节流窗口后再触发，才允许下一次尝试
  now += 1_600;
  tracker.record('r-lock', { text: 'step-next-window' });
  assert.equal(attempts, 2);
  tracker.disposeAll();
});

test('盲审回归（P2-2 / P2-3）：resume.reason 幂等重放保留，Sidecar 直连拒绝非法 list.caseId', async () => {
  const { openStore } = await import('../../../packages/store/src/index.ts');
  const { handleFullQueryView } = await import('../../../packages/sidecar/src/service-query.ts');
  const { createDefaultDriverRegistry } = await import('../../../packages/drivers/src/index.ts');

  const store = await openStore(':memory:');
  try {
    const started = store.startCase({
      requestId: 'req-w1-p2-start',
      instanceId: 'sc-p2',
      projectId: 'proj-p2',
      projectRoot: '/tmp/proj-p2',
      frozenCwd: '/tmp/proj-p2',
      title: 'p2-title',
      brief: 'brief',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      workspace: {
        cwd: '/tmp/proj-p2',
        checkoutKey: 'git:/tmp/proj-p2',
        checkoutRoot: '/tmp/proj-p2',
        repoKey: 'git:/tmp/proj-p2/.git',
        gitState: 'git',
        cwdRel: '.',
        gitProbeAnchor: '/tmp/proj-p2',
      },
      canonicalIntent: '{"brief":"brief"}',
    });
    store.commitRunSettlementAndAdvance({
      runId: started.runId,
      instanceId: 'sc-p2',
      status: 'failed',
      reason: 'test_enter_waiting',
      result: {},
      stopEvidence: null,
      deliveryPayload: null,
    });
    const r1 = store.resumeCase({
      requestId: 'req-w1-p2-resume',
      caseId: started.caseId,
      expectedRevision: 2,
      next: 'continue',
      extraRuns: 1,
      reason: 'operator_reopen_reason',
    });
    assert.equal(r1.reason, 'operator_reopen_reason');
    const r2 = store.resumeCase({
      requestId: 'req-w1-p2-resume',
      caseId: started.caseId,
      expectedRevision: 2,
      next: 'continue',
      extraRuns: 1,
      reason: 'operator_reopen_reason',
    });
    assert.equal(r2.replayed, true);
    assert.equal(r2.reason, 'operator_reopen_reason', '幂等重放必须恢复已落盘的 reason');

    // P2-3：Sidecar 直连传入空串或非字符串 caseId 必须报 INVALID_INPUT，绝不静默返回全库 Run
    const drivers = createDefaultDriverRegistry();
    await assert.rejects(
      () => handleFullQueryView({ input: { view: 'list', caseId: '' }, store, drivers }),
      (err: unknown) => (err as { code?: string }).code === 'INVALID_INPUT',
    );
    await assert.rejects(
      () => handleFullQueryView({ input: { view: 'list', caseId: 5 }, store, drivers }),
      (err: unknown) => (err as { code?: string }).code === 'INVALID_INPUT',
    );
  } finally {
    store.close();
  }
});

test('盲审回归（P1-2 / P1-3）：含空格引文密钥/路径脱敏、多成员早退脱敏与慢锁退避节流', async () => {
  const { sanitizeEngineLogText } = await import('../../../packages/sidecar/src/agy-session-cleanup.ts');
  const { openStore } = await import('../../../packages/store/src/index.ts');
  const { CaseEngine } = await import('../../../packages/sidecar/src/case-engine.ts');

  // P1-2a：带空格的引文凭据与引文/含空格路径均不得泄出尾段
  const rawLeak =
    'err "password":"secret_head secret_tail" Authorization: Bearer "tok_part1 tok_part2" path="C:\\Program Files\\Secret Dir\\cred.json" posix="/Users/alice/My Private Docs/key.pem"';
  const cleaned = sanitizeEngineLogText(rawLeak, 512);
  for (const forbidden of ['secret_head', 'secret_tail', 'tok_part1', 'tok_part2', 'Secret Dir', 'cred.json', 'My Private Docs', 'key.pem']) {
    assert.equal(cleaned.includes(forbidden), false, `脱敏文本不得残留敏感片段：${forbidden}（实际：${cleaned}）`);
  }

  // P1-3：recordRunActivity 同步耗时跨过节流窗口（模拟 SQLite busy_timeout=2000ms）时，必须按结束时刻记录退避，严禁下一次 record 立刻再次同步阻塞
  let now = 10_000;
  let slowAttempts = 0;
  const slowTracker = new RunActivityTracker({
    instanceId: 'sc-slow-lock',
    intervalMs: 1_500,
    now: () => now,
    store: {
      recordRunActivity: () => {
        slowAttempts += 1;
        now += 2_000;
        throw new Error('database is locked');
      },
    },
  });
  for (let i = 0; i < 5; i += 1) {
    slowTracker.record('r-slow-lock', { text: `step-${i}` });
  }
  assert.equal(slowAttempts, 1, '慢锁返回后应按结束时刻退避，同窗口后续 4 次事件不得继续同步冲入');
  now += 1_500;
  slowTracker.record('r-slow-lock', { text: 'after-cooldown' });
  assert.equal(slowAttempts, 2);
  slowTracker.disposeAll();

  // P1-2b：多成员早退（start 抛含密钥与路径错误）落盘的 summary / preview / diagnosticMessage 均已脱敏
  const store = await openStore(':memory:');
  const engine = new CaseEngine({
    store,
    instanceId: 'sc-early-redact',
    runsDir: '/tmp/runs-early-redact',
    worktreesDir: '/tmp/wt-early-redact',
    signals: { writeDone: async () => {}, prune: () => {} } as never,
    drivers: {
      hasAdapter: () => true,
      getAdapter: () => ({
        adapter: 'agy-acp',
        capabilities: { stop: 'process' },
        start: async () => {
          throw new Error('spawn failed "api_key":"top secret val" at "C:\\Program Files\\Vault Dir\\secret.env"');
        },
      }),
      disposeAll: async () => {},
    } as never,
  });
  try {
    const started = engine.startMultiMemberCase({
      requestId: 'req-early-multi-redact',
      caseId: 'case-early-multi-redact',
      instanceId: 'sc-early-redact',
      frozenCwd: '/tmp/proj-early',
      projectId: 'proj-early',
      projectRoot: '/tmp/proj-early',
      workspace: {
        cwd: '/tmp/proj-early',
        checkoutRoot: '/tmp/proj-early',
        checkoutKey: 'dir:/tmp/proj-early',
        repoKey: 'dir:/tmp/proj-early',
        cwdRel: '.',
        gitState: 'non_git',
      },
      workspaceKind: 'direct',
      planInput: {
        template: 'consult',
        title: 'early redact test',
        brief: 'check early exit redaction',
        maxRuns: 2,
        independentReview: false,
        members: [{ id: 'm1', role: 'advisor', workerId: 'agy-acp', adapter: 'agy-acp' }],
      },
      runIdsByMember: { m1: 'run-early-m1' },
    });
    // 等待异步早退结算完成
    for (let i = 0; i < 40; i += 1) {
      const snap = store.queryRunStatus('run-early-m1');
      if (snap && snap.status !== 'starting' && snap.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const detail = store.queryRunDetail('run-early-m1', 'internal_gather')!;
    assert.equal(detail.status, 'unknown');
    const serialized = JSON.stringify(detail.result);
    for (const forbidden of ['top secret val', 'Vault Dir', 'secret.env']) {
      assert.equal(serialized.includes(forbidden), false, `多成员早退落盘结果不得泄露：${forbidden}`);
    }
    assert.ok(started.caseId === 'case-early-multi-redact');
  } finally {
    await engine.disposeAll();
    store.close();
  }
});

test('Wave 1：HTTP/next 映射同步、三层停稳优先级不覆写上层具体原因与 expectedRevision 补齐 revision_mismatch', async () => {
  // 1. HTTP 状态码与 MCP 默认 next 映射
  assert.equal(mapContractErrorToHttpStatus(ERROR_CODES.DEADLINE_EXCEEDED), 504);
  assert.equal(mapContractErrorToHttpStatus(ERROR_CODES.CANCELLED), 409);
  assert.equal(defaultNextActionForError(ERROR_CODES.DEADLINE_EXCEEDED), 'query_status');
  assert.equal(defaultNextActionForError(ERROR_CODES.CANCELLED), 'query_status');
  assert.equal(defaultNextActionForError(ERROR_CODES.WRITE_UNCERTAIN, 'req-1'), 'query_request');
  assert.equal(defaultNextActionForError(ERROR_CODES.WRITE_UNCERTAIN), 'query_status');
  assert.equal(defaultNextActionForError(ERROR_CODES.WRITE_UNCERTAIN, '   '), 'query_status');

  const wuNoReq = wrapBusinessError(new ContractError(ERROR_CODES.WRITE_UNCERTAIN, '写后断连'));
  assert.equal(wuNoReq.structuredContent.ok, false);
  assert.equal(wuNoReq.structuredContent.error.code, 'INTERNAL_ERROR');
  assert.equal(wuNoReq.structuredContent.error.next, 'query_status');

  const wuWithReq = wrapBusinessError(
    new ContractError(ERROR_CODES.WRITE_UNCERTAIN, '写后断连', { details: { requestId: 'req-w1' } }),
  );
  assert.equal(wuWithReq.structuredContent.ok, false);
  assert.equal(wuWithReq.structuredContent.error.next, 'query_request');

  const deadlineWrapped = wrapBusinessError(new ContractError(ERROR_CODES.DEADLINE_EXCEEDED, '总截止超时'));
  assert.equal(deadlineWrapped.structuredContent.ok, false);
  assert.equal(deadlineWrapped.structuredContent.error.code, 'INTERNAL_ERROR');
  assert.equal(deadlineWrapped.structuredContent.error.next, 'query_status');

  const cancelledWrapped = wrapBusinessError(new ContractError(ERROR_CODES.CANCELLED, '已取消'));
  assert.equal(cancelledWrapped.structuredContent.ok, false);
  assert.equal(cancelledWrapped.structuredContent.error.code, 'STALE_CONTROL');
  assert.equal(cancelledWrapped.structuredContent.error.next, 'query_status');

  // 2. Sidecar 停稳降级：无 stopError 落 stop_proof_incomplete；不覆写上层具体 unknown 原因；有 stopError 升级 stop_proof_incomplete
  const unsettledNoRisk: StopEvidence = {
    protocolStop: false, forced: false, killExit: null, exitSeen: false, closeSeen: false, residualRisk: null,
  };
  const noErrRes = resolveOutcomeSettlement({
    current: { sendState: 'bound', startedAt: '2026-01-01T00:00:00Z', turnId: 't1' },
    outcome: { status: 'completed', reason: 'end_turn' },
    recordedStopEvidence: unsettledNoRisk,
    artifactPath: null,
    artifactWriteFailed: false,
  });
  assert.equal(noErrRes.effectiveStatus, 'unknown');
  assert.equal(noErrRes.effectiveReason, 'stop_proof_incomplete');
  assert.equal(noErrRes.resultPayload['originalStatus'], 'completed');

  const preservedUpper = resolveOutcomeSettlement({
    current: { sendState: 'bound', startedAt: '2026-01-01T00:00:00Z', turnId: 't1' },
    outcome: { status: 'unknown', reason: 'deadline_exceeded' },
    recordedStopEvidence: unsettledNoRisk,
    artifactPath: null,
    artifactWriteFailed: false,
  });
  assert.equal(preservedUpper.effectiveReason, 'deadline_exceeded');

  const upgradedStopErr = resolveOutcomeSettlement({
    current: { sendState: 'bound', startedAt: '2026-01-01T00:00:00Z', turnId: 't1' },
    outcome: { status: 'unknown', reason: 'stop_proof_incomplete' },
    recordedStopEvidence: unsettledNoRisk,
    stopError: 'kill EPERM',
    artifactPath: null,
    artifactWriteFailed: false,
  });
  assert.equal(upgradedStopErr.effectiveReason, 'stop_failed');
  assert.equal(upgradedStopErr.resultPayload['originalStatus'], undefined);
  assert.equal(upgradedStopErr.resultPayload['originalReason'], 'stop_proof_incomplete');

  const earlyNoStopErr = buildEarlyExitSettlementInput({
    runId: 'run-e-proof',
    instanceId: 'sc-1',
    current: { sendState: 'none', startedAt: null, turnId: null },
    kind: 'cancelled_before_send',
    reason: 'cancelled_before_send',
    message: '取消但未停稳',
    stopEvidence: unsettledNoRisk,
  });
  assert.equal(earlyNoStopErr.status, 'unknown');
  assert.equal(earlyNoStopErr.reason, 'stop_proof_incomplete');

  // 3. RunRuntimeState.dispatchHandleStop 捕获空消息错误时经 resolveUnsettledStopReason 兜底 stop_failed
  const { RunRuntimeState } = await import('../../../packages/sidecar/src/run-runtime-state.ts');
  const runtimeState = new RunRuntimeState();
  await runtimeState.dispatchHandleStop(
    'run-empty-err',
    {
      runId: 'run-empty-err',
      capabilities: { stop: 'process' },
      endTurnReceived: false,
      stop: async () => {
        throw new Error('');
      },
      wait: async () => ({ status: 'unknown' }),
    },
    'user_stop',
  );
  assert.equal(runtimeState.stopErrorsByRun.get('run-empty-err'), 'stop_failed');
});
