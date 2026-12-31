// tests/unit/ui/wave4b-observability-and-retry-draft.test.ts — Wave 4B UI 只读观测派生与 resume:retry 零工具名草稿纯单测（零 Node I/O）

import assert from 'node:assert/strict';
import test from 'node:test';
import type { BoardCompactCaseProjection, BoardRunProjection } from '@ovsr/protocol/ui';
import {
  buildCaseActionContextDraft,
  containsInternalToolToken,
  validateHostContextDraft,
} from '@ovsr/ui';
import {
  deriveRunConfigDiagnosticsDisplay,
  deriveRunDeliveryAssessmentDisplay,
  deriveRunInteractionDisplay,
  deriveRunLivenessDisplay,
} from '../../../packages/ui/src/run-observability.ts';

function makeCase(overrides: Partial<BoardCompactCaseProjection> = {}): BoardCompactCaseProjection {
  return {
    caseId: 'case-w4b-ui',
    template: 'review_loop',
    projectId: 'proj-1',
    projectRoot: '/demo/repo',
    title: '写交付未核实重试测试',
    state: 'waiting',
    reason: 'write_delivery_unverified',
    revision: 3,
    segment: 1,
    waitId: 'case-w4b-ui.s1',
    remainingRuns: 4,
    blindReviewPending: false,
    blockingBlind: { blocked: false, state: null, solicitPostId: null },
    unresolvedRunIds: [],
    exit: {
      class: 'needs_ruling',
      reason: 'write_delivery_unverified',
      anchor: { stage: 'implement', cycle: 0, sourceRunId: 'run-w4b-1' },
      suggestedActions: ['step:retry', 'close'],
    },
    activeRunCount: 0,
    conversationId: null,
    createdAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T00:01:00.000Z',
    closedAt: null,
    ...overrides,
  };
}

function makeRun(overrides: Partial<BoardRunProjection> = {}): BoardRunProjection {
  return {
    id: 'run-w4b-1',
    runId: 'run-w4b-1',
    caseId: 'case-w4b-ui',
    segment: 1,
    triggerPostId: null,
    memberId: 'author',
    workspaceId: 'ws-1',
    adapter: 'codex-gpt',
    purpose: 'implement',
    access: 'write',
    instanceId: 'inst-1',
    input: {},
    execution: {},
    binding: {},
    sessionKey: null,
    memoryKey: null,
    turnId: null,
    status: 'completed',
    reason: 'end_turn',
    sendState: 'sent',
    activityText: null,
    result: null,
    createdAt: '2026-12-28T00:00:00.000Z',
    startedAt: '2026-12-28T00:00:01.000Z',
    updatedAt: '2026-12-28T00:00:10.000Z',
    endedAt: '2026-12-28T00:00:10.000Z',
    releasedAt: '2026-12-28T00:00:10.000Z',
    projectId: 'proj-1',
    conversationId: null,
    canStop: false,
    hasScene: false,
    canOpenScene: false,
    preview: null,
    reportPreview: null,
    reportTruncated: false,
    hasReport: false,
    hasDiff: false,
    reportBytes: 0,
    diffBytes: 0,
    reportPath: null,
    diffPath: null,
    beforeCount: 0,
    afterCount: 0,
    ...overrides,
  };
}

test('buildCaseActionContextDraft：step:retry 生成纯自然语言草稿且零内部工具名', () => {
  const built = buildCaseActionContextDraft({
    caseItem: makeCase(),
    action: 'step:retry',
  });
  assert.equal(built.ok, true);
  if (!built.ok) return;

  assert.equal(built.draft.key, 'case:case-w4b-ui:step:retry:r3');
  assert.ok(built.draft.label.includes('重试当前写阶段'));
  assert.ok(built.draft.text.includes('写阶段'));
  assert.equal(validateHostContextDraft(built.draft).ok, true);
  assert.equal(containsInternalToolToken(built.draft.label), false);
  assert.equal(containsInternalToolToken(built.draft.description), false);
  assert.equal(containsInternalToolToken(built.draft.text), false);
});

test('run-observability：liveness / configDiagnostics / interaction / deliveryAssessment 只读派生与历史缺项零破坏兼容', () => {
  // 1. 历史缺项 Run 全部返回 null
  const legacyRun = makeRun({ binding: {}, result: {} });
  assert.equal(deriveRunLivenessDisplay(legacyRun), null);
  assert.equal(deriveRunConfigDiagnosticsDisplay(legacyRun), null);
  assert.equal(deriveRunInteractionDisplay(legacyRun), null);
  assert.equal(deriveRunDeliveryAssessmentDisplay(legacyRun), null);

  // 2. 完整观测字段派生
  const fullRun = makeRun({
    binding: {
      observed: {
        sandbox: 'workspaceWrite',
        sandboxDetail: {
          mode: 'workspace-write',
          rawType: 'workspaceWrite',
          networkAccess: false,
          writableRootsCount: 2,
        },
      },
      gatewayState: 'capabilityDeclared',
      configDiagnostics: {
        model: { requested: 'gpt-5', observed: 'gpt-5', status: 'confirmed' },
        mode: {
          requested: 'auto',
          observed: 'default',
          status: 'unsupported',
          allowedValues: ['default', 'plan'],
          allowedValuesTruncated: false,
          allowedValuesTotal: 2,
        },
      },
    },
    result: {
      liveness: {
        phase: 'streaming',
        lastFrameAt: '2026-12-28T00:00:08.000Z',
        lastProgressAt: '2026-12-28T00:00:07.000Z',
        lastKind: 'agent_message_chunk',
        remoteState: 'active',
        lastProbeAt: '2026-12-28T00:00:09.000Z',
        silenceExtensionsUsed: 1,
      },
      interaction: {
        consecutiveDenied: 2,
        totalDenied: 3,
        writeDenied: 1,
        lastDeniedTool: 'apply_patch',
        lastDeniedAt: '2026-12-28T00:00:06.000Z',
        tripped: false,
      },
      deliveryAssessment: {
        effective: false,
        reason: 'write_delivery_unverified',
        reviewBasisKind: 'live',
        hasReport: true,
      },
    },
  });

  const liveness = deriveRunLivenessDisplay(fullRun);
  assert.deepEqual(liveness, {
    phase: 'streaming',
    lastFrameAt: '2026-12-28T00:00:08.000Z',
    lastProgressAt: '2026-12-28T00:00:07.000Z',
    lastKind: 'agent_message_chunk',
    remoteState: 'active',
    lastProbeAt: '2026-12-28T00:00:09.000Z',
    silenceExtensionsUsed: 1,
  });

  const configDiag = deriveRunConfigDiagnosticsDisplay(fullRun);
  assert.ok(configDiag);
  assert.equal(configDiag.entries.length, 2);
  assert.equal(configDiag.entries[0]?.key, 'model');
  assert.equal(configDiag.entries[0]?.statusLabel, '已确认');
  assert.equal(configDiag.entries[1]?.key, 'mode');
  assert.equal(configDiag.entries[1]?.statusLabel, '不支持');
  assert.deepEqual(configDiag.entries[1]?.allowedValues, ['default', 'plan']);
  assert.equal(configDiag.sandbox, 'workspaceWrite');
  assert.equal(configDiag.sandboxDetail?.writableRootsCount, 2);
  assert.equal(configDiag.gatewayState, 'capabilityDeclared');
  assert.equal(configDiag.gatewayStateLabel, '已声明网关能力');

  const interaction = deriveRunInteractionDisplay(fullRun);
  assert.deepEqual(interaction, {
    consecutiveDenied: 2,
    totalDenied: 3,
    writeDenied: 1,
    lastDeniedTool: 'apply_patch',
    lastDeniedAt: '2026-12-28T00:00:06.000Z',
    tripped: false,
  });

  const assessment = deriveRunDeliveryAssessmentDisplay(fullRun);
  assert.ok(assessment);
  assert.equal(assessment.effective, false);
  assert.equal(assessment.statusLabel, '交付未核实');
  assert.equal(assessment.tone, 'amber');
  assert.equal(assessment.reason, 'write_delivery_unverified');
  assert.ok(assessment.reasonLabel?.includes('写交付未核实'));
  assert.equal(assessment.reviewBasisKind, 'live');
  assert.equal(assessment.hasReport, true);
});

test('deriveRunConfigDiagnosticsDisplay：allowedValuesTruncated / allowedValuesTotal 与空数组边界', () => {
  const diagRun = makeRun({
    binding: {
      configDiagnostics: {
        mode: {
          requested: 'auto',
          observed: 'default',
          status: 'unsupported',
          allowedValues: ['default', 'accept-edits', 'plan'],
          allowedValuesTruncated: true,
          allowedValuesTotal: 36,
        },
        effort: {
          requested: 'xhigh',
          observed: 'high',
          status: 'mismatch',
          allowedValues: ['low', 'high'],
          allowedValuesTruncated: true,
        },
        model: {
          requested: 'demo-a',
          observed: 'demo-b',
          status: 'mismatch',
          allowedValues: ['demo-a', 'demo-b'],
          allowedValuesTruncated: false,
          allowedValuesTotal: 2,
        },
        sandbox: {
          requested: 'full',
          observed: 'workspace-write',
          status: 'unsupported',
          allowedValues: [],
          allowedValuesTruncated: true,
          allowedValuesTotal: 0,
        },
      },
    },
  });

  const configDiag = deriveRunConfigDiagnosticsDisplay(diagRun);
  assert.ok(configDiag);

  const byKey = new Map(configDiag.entries.map((entry) => [entry.key, entry]));
  assert.deepEqual(byKey.get('mode')?.allowedValues, ['default', 'accept-edits', 'plan']);
  assert.equal(byKey.get('mode')?.allowedValuesTruncated, true);
  assert.equal(byKey.get('mode')?.allowedValuesTotal, 36);

  assert.deepEqual(byKey.get('effort')?.allowedValues, ['low', 'high']);
  assert.equal(byKey.get('effort')?.allowedValuesTruncated, true);
  assert.equal(byKey.get('effort')?.allowedValuesTotal, undefined);

  assert.deepEqual(byKey.get('model')?.allowedValues, ['demo-a', 'demo-b']);
  assert.equal(byKey.get('model')?.allowedValuesTruncated, undefined);
  assert.equal(byKey.get('model')?.allowedValuesTotal, 2);

  assert.equal(byKey.get('sandbox')?.allowedValues, undefined);
  assert.equal(byKey.get('sandbox')?.allowedValuesTruncated, true);
  assert.equal(byKey.get('sandbox')?.allowedValuesTotal, 0);
});
