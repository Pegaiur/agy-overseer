// tests/architecture/plugin-surface-guard.test.ts — 发行包自解释防过拟合守卫（V6 单轨 10 工具、11 视图与软接口红线）：
// 1. plugin/rules/AGENTS.md 行数/字节硬上限与双通道构建替换（buildBundledRulesAgents）一致性；
// 2. plugin/skills/overseer/SKILL.md 行数/字节硬上限与 V6 核心能力要点覆盖；
// 3. 严禁发行包规则/手册引用仓内专属内部路径（docs/specs/、docs/plan-、packages/）；
// 4. 真实 tools/list（buildCanonicalToolDefinitions + createMcpServer）全部 V6 分支核心字段 description 完整性与防漂移。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CANONICAL_TOOL_NAMES,
  buildCanonicalToolDefinitions,
  type CanonicalToolDefinition,
} from '@ovsr/protocol/tools';
import { createRuntimeLayout } from '@ovsr/platform';
import { createMcpServer } from '@ovsr/mcp';
import { buildBundledRulesAgents } from '../../scripts/build.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const RULES_AGENTS_PATH = path.join(REPO_ROOT, 'plugin', 'rules', 'AGENTS.md');
const SKILL_MD_PATH = path.join(REPO_ROOT, 'plugin', 'skills', 'overseer', 'SKILL.md');

const MAX_RULES_LINES = 12;
const MAX_RULES_BYTES = 2_560;
const MAX_SKILL_LINES = 80;
const MAX_SKILL_BYTES = 12_288;

const FORBIDDEN_INTERNAL_PATH_PATTERNS: readonly { readonly label: string; readonly re: RegExp }[] = [
  { label: 'docs/specs/', re: /docs\/specs\//i },
  { label: 'docs/plan-', re: /docs\/plan-/i },
  { label: 'packages/', re: /(?:^|[\s`'("([])packages\/[A-Za-z0-9_-]+/m },
];

interface SurfaceViolation {
  readonly rule: string;
  readonly detail: string;
}

function countNonTrailingEmptyLines(content: string): number {
  const lines = content.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines.length;
}

function validateDocBudgetAndIsolation(params: {
  readonly label: string;
  readonly content: string;
  readonly maxLines: number;
  readonly maxBytes: number;
}): SurfaceViolation[] {
  const violations: SurfaceViolation[] = [];
  const lineCount = countNonTrailingEmptyLines(params.content);
  const byteCount = Buffer.byteLength(params.content, 'utf8');

  if (lineCount > params.maxLines) {
    violations.push({
      rule: 'max-lines',
      detail: `${params.label} 行数 ${lineCount} 超出硬上限 ${params.maxLines}`,
    });
  }
  if (byteCount > params.maxBytes) {
    violations.push({
      rule: 'max-bytes',
      detail: `${params.label} UTF-8 字节数 ${byteCount} 超出硬上限 ${params.maxBytes}`,
    });
  }
  for (const forbidden of FORBIDDEN_INTERNAL_PATH_PATTERNS) {
    if (forbidden.re.test(params.content)) {
      violations.push({
        rule: 'forbidden-internal-path',
        detail: `${params.label} 禁止引用仓内专属路径：${forbidden.label}`,
      });
    }
  }
  return violations;
}

function readPropDescription(
  props: Readonly<Record<string, unknown>> | undefined,
  key: string,
): string | null {
  const prop = props?.[key];
  if (!prop || typeof prop !== 'object' || Array.isArray(prop)) return null;
  const desc = (prop as Record<string, unknown>)['description'];
  if (typeof desc !== 'string' || desc.trim().length === 0) return null;
  return desc.trim();
}

function validateCanonicalToolDescriptions(
  defs: readonly CanonicalToolDefinition[],
): SurfaceViolation[] {
  const violations: SurfaceViolation[] = [];
  const byName = new Map(defs.map((d) => [d.name, d]));

  if (defs.length !== CANONICAL_TOOL_NAMES.length) {
    violations.push({
      rule: 'tool-count',
      detail: `规范工具数量应为 ${CANONICAL_TOOL_NAMES.length}，实际为 ${defs.length}`,
    });
  }

  for (const def of defs) {
    if (typeof def.description !== 'string' || def.description.trim().length === 0) {
      violations.push({ rule: 'tool-description', detail: `工具 ${def.name} 缺少 description` });
    }
  }

  const dispatchDef = byName.get('overseer_dispatch');
  const caseDef = byName.get('overseer_case');
  const submitWaitDef = byName.get('overseer_submit_wait');
  const queryDef = byName.get('overseer_query');
  const stopDef = byName.get('overseer_stop');

  const requireFieldDesc = (
    ownerLabel: string,
    props: Readonly<Record<string, unknown>> | undefined,
    key: string,
    baselineProps?: Readonly<Record<string, unknown>>,
    baselineLabel?: string,
  ): void => {
    const desc = readPropDescription(props, key);
    if (!desc) {
      violations.push({
        rule: 'missing-field-description',
        detail: `${ownerLabel}.${key} 缺少非空 description`,
      });
      return;
    }
    if (baselineProps && readPropDescription(baselineProps, key) !== desc) {
      violations.push({
        rule: 'description-drift',
        detail: `${ownerLabel}.${key} 与 ${baselineLabel ?? '基准'}.${key} 描述漂移`,
      });
    }
  };

  // 1. overseer_dispatch 4 个 V6 oneOf 分支（create / continue / retire / release）
  const dispatchBranches = (dispatchDef?.inputSchema.oneOf ?? []) as readonly Readonly<Record<string, unknown>>[];
  if (dispatchBranches.length !== 4) {
    violations.push({
      rule: 'dispatch-branches',
      detail: `overseer_dispatch 应有 4 个 oneOf 分支，实际为 ${dispatchBranches.length}`,
    });
  }
  const dispatchBranchMap = new Map<string, Readonly<Record<string, unknown>>>();
  for (const b of dispatchBranches) {
    const props = b['properties'] as Readonly<Record<string, unknown>> | undefined;
    const req = (b['required'] as readonly string[] | undefined) ?? [];
    const actionConst = (props?.['action'] as Record<string, unknown> | undefined)?.['const'];
    if (actionConst === 'retire' || actionConst === 'release') {
      dispatchBranchMap.set(actionConst, props ?? {});
    } else if (req.includes('workerId')) {
      dispatchBranchMap.set('continue', props ?? {});
    } else {
      dispatchBranchMap.set('create', props ?? {});
    }
  }
  for (const kind of ['create', 'continue', 'retire', 'release'] as const) {
    if (!dispatchBranchMap.has(kind)) {
      violations.push({
        rule: 'dispatch-branches',
        detail: `overseer_dispatch 缺少分支 ${kind}`,
      });
    }
  }

  const dispatchCreateProps = dispatchBranchMap.get('create');
  const dispatchContinueProps = dispatchBranchMap.get('continue');
  const dispatchSelectorFields = ['projectPath', 'cwd', 'projectId'] as const;
  const sharedRunFields = [
    'brief',
    'entryPaths',
    'imagePaths',
    'sourceRunId',
    'sourceMode',
    'sources',
    'workspace',
  ] as const;

  for (const key of [...dispatchSelectorFields, ...sharedRunFields, 'profile', 'keep', 'mode'] as const) {
    requireFieldDesc('overseer_dispatch(create)', dispatchCreateProps, key);
  }
  if (dispatchCreateProps && ('retention' in dispatchCreateProps || 'prompt' in dispatchCreateProps)) {
    violations.push({
      rule: 'deprecated-dispatch-fields',
      detail: 'overseer_dispatch(create) 严禁残留废弃字段 retention 或 prompt',
    });
  }
  for (const key of ['workerId', 'brief', 'keep', 'sources', 'mode'] as const) {
    requireFieldDesc('overseer_dispatch(continue)', dispatchContinueProps, key);
  }
  for (const key of ['action', 'requestId', 'workerId', 'reason'] as const) {
    requireFieldDesc('overseer_dispatch(retire)', dispatchBranchMap.get('retire'), key);
  }
  for (const key of ['action', 'requestId', 'runId', 'reason', 'note'] as const) {
    requireFieldDesc('overseer_dispatch(release)', dispatchBranchMap.get('release'), key);
  }

  // 2. overseer_case 严格收敛为 3 个动作分支（open / step / close）
  const caseBranches = (caseDef?.inputSchema.oneOf ?? []) as readonly Readonly<Record<string, unknown>>[];
  const caseBranchByAction = new Map<string, Readonly<Record<string, unknown>>>();
  for (const b of caseBranches) {
    const props = b['properties'] as Readonly<Record<string, unknown>> | undefined;
    const actionConst = (props?.['action'] as Record<string, unknown> | undefined)?.['const'];
    if (typeof actionConst === 'string') caseBranchByAction.set(actionConst, props ?? {});
  }
  if (caseBranches.length !== 3 || caseBranchByAction.size !== 3) {
    violations.push({
      rule: 'case-branches',
      detail: `overseer_case 应精确有 3 个动作分支（open/step/close），实际为 ${caseBranches.length}`,
    });
  }
  for (const act of ['open', 'step', 'close'] as const) {
    if (!caseBranchByAction.has(act)) {
      violations.push({ rule: 'case-branches', detail: `overseer_case 缺少动作分支 action="${act}"` });
    }
  }
  for (const deprecated of ['start', 'pause', 'resume', 'release'] as const) {
    if (caseBranchByAction.has(deprecated)) {
      violations.push({
        rule: 'deprecated-case-action',
        detail: `overseer_case 严禁保留已废弃动作 action="${deprecated}"`,
      });
    }
  }

  const caseOpenProps = caseBranchByAction.get('open');
  for (const key of [...dispatchSelectorFields, ...sharedRunFields] as const) {
    requireFieldDesc('overseer_case(open)', caseOpenProps, key, dispatchCreateProps, 'overseer_dispatch(create)');
  }
  for (const key of ['workspacePath', 'targetPath', 'policy', 'blind', 'end', 'maxRounds', 'maxReworks', 'peerMode'] as const) {
    requireFieldDesc('overseer_case(open)', caseOpenProps, key);
  }

  const caseStepProps = caseBranchByAction.get('step');
  for (const key of [
    'requestId',
    'caseId',
    'expectedRevision',
    'addMembers',
    'removeMembers',
    'extraRuns',
    'publish',
    'blind',
    'next',
    'message',
    'reason',
  ] as const) {
    requireFieldDesc('overseer_case(step)', caseStepProps, key);
  }
  for (const key of ['requestId', 'caseId', 'expectedRevision', 'reason', 'summary'] as const) {
    requireFieldDesc('overseer_case(close)', caseBranchByAction.get('close'), key);
  }

  const checkMembersItemDescs = (
    ownerLabel: string,
    props: Readonly<Record<string, unknown>> | undefined,
    fieldKey: 'members' | 'addMembers' = 'members',
  ): void => {
    const membersProp = props?.[fieldKey] as Record<string, unknown> | undefined;
    const itemProps = (membersProp?.['items'] as Record<string, unknown> | undefined)?.[
      'properties'
    ] as Readonly<Record<string, unknown>> | undefined;
    for (const memberKey of ['role', 'profile', 'workerId', 'borrowWorkerId', 'canAsk'] as const) {
      requireFieldDesc(`${ownerLabel}.${fieldKey}[]`, itemProps, memberKey);
    }
    if (itemProps && 'canHandover' in itemProps) {
      violations.push({
        rule: 'deprecated-member-field',
        detail: `${ownerLabel}.${fieldKey}[] 严禁残留已废弃字段 canHandover`,
      });
    }
  };
  checkMembersItemDescs('overseer_case(open)', caseOpenProps, 'members');
  checkMembersItemDescs('overseer_case(step)', caseStepProps, 'addMembers');

  // 3. overseer_stop 必须包含 workerId / runId / caseId 描述
  const stopProps = stopDef?.inputSchema.properties;
  for (const key of ['runId', 'workerId', 'caseId', 'requestId', 'reason'] as const) {
    requireFieldDesc('overseer_stop', stopProps, key);
  }

  // 4. overseer_submit_wait 全部 7 个 oneOf 分支按真实动作与选择器识别并核验零漂移
  const swBranches = (submitWaitDef?.inputSchema.oneOf ?? []) as readonly Readonly<Record<string, unknown>>[];
  if (swBranches.length !== 7) {
    violations.push({
      rule: 'submit-wait-branches',
      detail: `overseer_submit_wait 应有 7 个 oneOf 分支，实际为 ${swBranches.length}`,
    });
  }
  const seenSwKinds = new Set<string>();
  for (const branch of swBranches) {
    const bProps = branch['properties'] as Readonly<Record<string, unknown>> | undefined;
    const bReq = (branch['required'] as readonly string[] | undefined) ?? [];
    const actionConst = (bProps?.['action'] as Record<string, unknown> | undefined)?.['const'];

    if (actionConst === 'step') {
      seenSwKinds.add('case_step');
      for (const k of ['requestId', 'caseId', 'expectedRevision', 'publish', 'blind', 'next', 'message', 'reason'] as const) {
        requireFieldDesc('overseer_submit_wait[case_step]', bProps, k, caseStepProps, 'overseer_case(step)');
      }
      requireFieldDesc('overseer_submit_wait[case_step]', bProps, 'timeoutSec');
      continue;
    }
    if (actionConst === 'open') {
      seenSwKinds.add('case_open');
      for (const k of [...dispatchSelectorFields, ...sharedRunFields] as const) {
        requireFieldDesc('overseer_submit_wait[case_open]', bProps, k, dispatchCreateProps, 'overseer_dispatch(create)');
      }
      for (const k of ['workspacePath', 'targetPath', 'policy', 'blind', 'end', 'maxRounds', 'peerMode'] as const) {
        requireFieldDesc('overseer_submit_wait[case_open]', bProps, k, caseOpenProps, 'overseer_case(open)');
      }
      requireFieldDesc('overseer_submit_wait[case_open]', bProps, 'timeoutSec');
      checkMembersItemDescs('overseer_submit_wait[case_open]', bProps, 'members');
      continue;
    }
    if (bReq.includes('workerId')) {
      seenSwKinds.add('dispatch_continue');
      for (const k of ['workerId', 'brief', 'keep', 'sources', 'mode'] as const) {
        requireFieldDesc('overseer_submit_wait[dispatch_continue]', bProps, k, dispatchContinueProps, 'overseer_dispatch(continue)');
      }
      requireFieldDesc('overseer_submit_wait[dispatch_continue]', bProps, 'timeoutSec');
      continue;
    }

    const selectorKey = bReq.find((k) => (dispatchSelectorFields as readonly string[]).includes(k));
    const kind = selectorKey ? `dispatch_${selectorKey}` : 'dispatch_omitted';
    seenSwKinds.add(kind);
    const label = `overseer_submit_wait[${kind}]`;
    for (const k of [...sharedRunFields, 'profile', 'keep'] as const) {
      requireFieldDesc(label, bProps, k, dispatchCreateProps, 'overseer_dispatch(create)');
    }
    requireFieldDesc(label, bProps, 'timeoutSec');
    if (selectorKey) {
      requireFieldDesc(label, bProps, selectorKey, dispatchCreateProps, 'overseer_dispatch(create)');
    }
  }
  for (const expectedKind of [
    'dispatch_projectPath',
    'dispatch_cwd',
    'dispatch_projectId',
    'dispatch_omitted',
    'dispatch_continue',
    'case_open',
    'case_step',
  ] as const) {
    if (!seenSwKinds.has(expectedKind)) {
      violations.push({
        rule: 'submit-wait-branches',
        detail: `overseer_submit_wait 缺少分支 ${expectedKind}`,
      });
    }
  }

  // 5. overseer_query 11 视图（含 workers）及历史登记项目清晰度核验
  const queryToolDesc = queryDef?.description ?? '';
  const queryProps = queryDef?.inputSchema.properties;
  const queryViewDesc = readPropDescription(queryProps, 'view') ?? '';
  const queryViewEnum = ((queryProps?.['view'] as Record<string, unknown> | undefined)?.['enum'] ?? []) as readonly string[];
  if (!queryViewEnum.includes('workers') || queryViewEnum.length !== 11) {
    violations.push({
      rule: 'query-workers-view',
      detail: `overseer_query.view 应包含 11 个视图含 workers，实际为 ${queryViewEnum.length}`,
    });
  }
  for (const key of ['keep', 'leased', 'state'] as const) {
    requireFieldDesc('overseer_query', queryProps, key);
  }
  if (!queryToolDesc.includes('历史登记项目') || !queryToolDesc.includes('当前工作区')) {
    violations.push({
      rule: 'query-projects-clarity',
      detail: 'overseer_query 描述必须明确区分历史登记项目列表与当前工作区',
    });
  }
  if (!queryViewDesc.includes('历史登记项目') || !queryViewDesc.includes('当前工作区')) {
    violations.push({
      rule: 'query-projects-clarity',
      detail: 'overseer_query.view 描述必须明确区分历史登记项目列表与当前工作区',
    });
  }

  return violations;
}

function validateSkillQuickRefGuidance(skillText: string): SurfaceViolation[] {
  const violations: SurfaceViolation[] = [];
  const tableStart = skillText.indexOf('| 协作意图 |');
  const nextSection = skillText.indexOf('\n## 2.');
  const quickRefTable =
    tableStart >= 0 && nextSection > tableStart ? skillText.slice(tableStart, nextSection) : '';
  const tableLines = quickRefTable.split(/\r?\n/);
  const persistentLineIdx = tableLines.findIndex((line) => line.trimStart().startsWith('| 常驻探索'));
  const oneShotLineIdx = tableLines.findIndex((line) => line.trimStart().startsWith('| 单发一次性任务'));
  const persistentLine = persistentLineIdx >= 0 ? tableLines[persistentLineIdx]! : '';
  if (persistentLineIdx < 0 || oneShotLineIdx < 0 || oneShotLineIdx <= persistentLineIdx) {
    violations.push({
      rule: 'quickref-persistent-priority',
      detail: 'SKILL.md 第 1 节速查表必须将「| 常驻探索」行排在「| 单发一次性任务」行之前',
    });
  }
  if (!/profile:"worker"[^\n]*purpose:"research"[^\n]*默认可写/.test(persistentLine)) {
    violations.push({
      rule: 'quickref-worker-readonly-warning',
      detail: 'SKILL.md 速查表「常驻探索」行必须明示 profile:"worker" 查代码必传 purpose:"research"（否则默认可写）',
    });
  }
  if (!persistentLine.includes('access:"read"')) {
    violations.push({
      rule: 'quickref-readonly-reuse-check',
      detail: 'SKILL.md 速查表「常驻探索」行复用常驻席必须明示核对 access:"read" 防误复用可写实例',
    });
  }
  return violations;
}

test('plugin/rules/AGENTS.md 体积硬上限、零仓内路径泄漏与双通道构建替换完好无损', () => {
  const nextRaw = fs.readFileSync(RULES_AGENTS_PATH, 'utf8');
  const nextRendered = buildBundledRulesAgents('next', REPO_ROOT);
  const releaseRendered = buildBundledRulesAgents('release', REPO_ROOT);

  assert.equal(nextRendered, nextRaw, 'next 通道规则应与源文件一致');

  const violations = [
    ...validateDocBudgetAndIsolation({
      label: 'plugin/rules/AGENTS.md(next)',
      content: nextRendered,
      maxLines: MAX_RULES_LINES,
      maxBytes: MAX_RULES_BYTES,
    }),
    ...validateDocBudgetAndIsolation({
      label: 'plugin/rules/AGENTS.md(release)',
      content: releaseRendered,
      maxLines: MAX_RULES_LINES,
      maxBytes: MAX_RULES_BYTES,
    }),
  ];
  assert.deepEqual(violations, [], `规则守卫失败：${JSON.stringify(violations, null, 2)}`);

  assert.ok(nextRendered.includes('AGY Overseer (Next)'));
  assert.ok(nextRendered.includes('overseer-next'));
  assert.ok(nextRendered.includes('agy-overseer-next-worktrees'));

  assert.equal(releaseRendered.includes('AGY Overseer (Next)'), false);
  assert.equal(releaseRendered.includes('overseer-next'), false);
  assert.equal(releaseRendered.includes('agy-overseer-next'), false);
  assert.ok(releaseRendered.includes('AGY Overseer'));
  assert.ok(releaseRendered.includes('agy-overseer-worktrees'));

  assert.ok(nextRendered.includes('projectPath'), '规则必须包含目标业务仓显式 projectPath 底线');
  assert.ok(
    nextRendered.includes('按 `workerId` 续问禁传路径/`profile`'),
    '规则必须明示按 workerId 续问禁传路径与 profile',
  );
  assert.ok(nextRendered.includes('query(projects)'), '规则必须提醒勿凭 query(projects) 猜测当前仓');
  assert.ok(nextRendered.includes('view:"workers"'), '规则必须涵盖 workers 视图发现持久 Worker');
  assert.ok(nextRendered.includes('keep:true'), '规则必须包含显式查询优先常驻 keep:true 引导');
  assert.ok(nextRendered.includes('access:"read"'), '规则必须限定只读查询复用 access:"read" 常驻席');
  assert.ok(nextRendered.includes('advisor'), '规则必须涵盖借入进房当 advisor 免带话引导');
  assert.ok(
    nextRendered.includes('`step`/`close` 带 `expectedRevision`，`open` 不传'),
    '规则必须精确区分 step/close 带 expectedRevision、open 不传',
  );
  assert.ok(nextRendered.includes('action:"release"'), '规则必须涵盖统一按 runId 释放占用');
});

test('plugin/skills/overseer/SKILL.md 体积硬上限、零仓内路径泄漏与 V6 关键能力要点完整覆盖', () => {
  const skillText = fs.readFileSync(SKILL_MD_PATH, 'utf8');
  const violations = validateDocBudgetAndIsolation({
    label: 'plugin/skills/overseer/SKILL.md',
    content: skillText,
    maxLines: MAX_SKILL_LINES,
    maxBytes: MAX_SKILL_BYTES,
  });
  assert.deepEqual(violations, [], `SKILL.md 守卫失败：${JSON.stringify(violations, null, 2)}`);

  const requiredSnippets: readonly { readonly label: string; readonly token: string }[] = [
    { label: 'L0 协作意图速查', token: '协作意图' },
    { label: '持久探索 keep:true', token: 'keep:true' },
    { label: '运行期 workerId', token: 'workerId' },
    { label: '持久退役 retire', token: 'action:"retire"' },
    { label: '统一释放 release', token: 'action:"release"' },
    { label: 'workers 视图', token: 'view:"workers"' },
    { label: '轮转策略 round_robin', token: 'policy:"round_robin"' },
    { label: '写审闭环 verify_loop', token: 'policy:"verify_loop"' },
    { label: 'Codex 持久开关限制', token: '纯 ACP 不可传 `ephemeral`' },
    { label: '顾问席角色', token: 'advisor' },
    { label: '同伴问询', token: 'ask_peer' },
    { label: '跨案 sources[]', token: 'sources[]' },
    { label: '上游交接 sourceRunId', token: 'sourceRunId' },
    { label: '上游模式 sourceMode', token: 'sourceMode' },
    { label: '图片能力感知', token: 'imagePaths' },
    { label: '未附图片诚实说明', token: '[未附图片附件说明]' },
    { label: '目标业务仓 projectPath', token: 'projectPath' },
    { label: '区分历史登记项目', token: '历史登记项目列表' },
    { label: '同仓兄弟会话线索', token: 'conflictingCaseIds' },
    { label: '兄弟会话归属边界', token: 'conversationId' },
    { label: '共享 Sidecar 活跃预检', token: 'includeActivity:true' },
    { label: '盲审未公开轻提示边界', token: 'blindReviewPending:false' },
    { label: '纯变更 step 同步返回', token: 'executed:false' },
    { label: '动态增席 addMembers', token: 'addMembers' },
    { label: '动态移席 removeMembers', token: 'removeMembers' },
    { label: '非 round_robin 提问授权 canAsk', token: '显式配 `canAsk`' },
  ];

  for (const item of requiredSnippets) {
    assert.ok(
      skillText.includes(item.token),
      `plugin/skills/overseer/SKILL.md 缺少关键能力要点【${item.label}】：${item.token}`,
    );
  }

  const guidanceViolations = validateSkillQuickRefGuidance(skillText);
  assert.deepEqual(
    guidanceViolations,
    [],
    `SKILL.md 速查表引导守卫失败：${JSON.stringify(guidanceViolations, null, 2)}`,
  );
});

test('真实 tools/list 与 buildCanonicalToolDefinitions 核心分支字段 description 完整且无漂移', async () => {
  for (const profile of ['next', 'release'] as const) {
    const defs = buildCanonicalToolDefinitions(profile);
    const violations = validateCanonicalToolDescriptions(defs);
    assert.deepEqual(
      violations,
      [],
      `profile=${profile} 工具定义描述守卫失败：${JSON.stringify(violations, null, 2)}`,
    );
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-surface-guard-'));
  try {
    const layout = createRuntimeLayout({ profile: 'next', rootDir: REPO_ROOT, pluginDataDir: tmpDir });
    const mcp = createMcpServer({ layout });
    const res = await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const listedTools = ((res?.result as { tools?: CanonicalToolDefinition[] } | undefined)?.tools ??
      []) as readonly CanonicalToolDefinition[];
    assert.deepEqual(
      listedTools.map((t) => t.name),
      [...CANONICAL_TOOL_NAMES],
      '真实 tools/list 必须精确返回 10 个规范 MCP 工具',
    );
    const wireViolations = validateCanonicalToolDescriptions(listedTools);
    assert.deepEqual(
      wireViolations,
      [],
      `真实 tools/list 描述守卫失败：${JSON.stringify(wireViolations, null, 2)}`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('负向自检：守卫准确拦截超行数、超字节、仓内路径泄漏与缺失字段 description', () => {
  const overLines = Array.from({ length: MAX_RULES_LINES + 1 }, (_, i) => `line-${i}`).join('\n');
  assert.ok(
    validateDocBudgetAndIsolation({
      label: 'synthetic-rules',
      content: overLines,
      maxLines: MAX_RULES_LINES,
      maxBytes: MAX_RULES_BYTES,
    }).some((v) => v.rule === 'max-lines'),
  );

  const overBytes = '汉'.repeat(Math.ceil(MAX_RULES_BYTES / 3) + 10);
  assert.ok(
    validateDocBudgetAndIsolation({
      label: 'synthetic-rules-bytes',
      content: overBytes,
      maxLines: MAX_RULES_LINES,
      maxBytes: MAX_RULES_BYTES,
    }).some((v) => v.rule === 'max-bytes'),
  );

  for (const leaked of [
    '详见 docs/specs/drivers.md',
    '详见 docs/plan-collaboration-portability.md',
    '实现位于 packages/sidecar/src/service.ts',
  ]) {
    assert.ok(
      validateDocBudgetAndIsolation({
        label: 'synthetic-leak',
        content: leaked,
        maxLines: MAX_SKILL_LINES,
        maxBytes: MAX_SKILL_BYTES,
      }).some((v) => v.rule === 'forbidden-internal-path'),
      `必须拦截仓内路径泄漏：${leaked}`,
    );
  }

  // 1. 缺失 dispatch(create) 关键字段 description 必须被拦截
  const brokenDefs = buildCanonicalToolDefinitions('next').map((def) => {
    if (def.name !== 'overseer_dispatch') return def;
    const oneOf = (def.inputSchema.oneOf ?? []).map((b, i) => {
      if (i !== 0) return b;
      const props = { ...((b['properties'] as Record<string, unknown>) ?? {}) };
      props['imagePaths'] = { type: 'array', items: { type: 'string' } };
      return { ...b, properties: props };
    });
    return { ...def, inputSchema: { ...def.inputSchema, oneOf } };
  });
  assert.ok(
    validateCanonicalToolDescriptions(brokenDefs).some(
      (v) => v.rule === 'missing-field-description' && v.detail.includes('imagePaths'),
    ),
  );

  // 2. 缺失 submit_wait 选择器分支（dispatch_projectId）的 projectId description 必须被拦截
  const brokenSwProjectId = buildCanonicalToolDefinitions('next').map((def) => {
    if (def.name !== 'overseer_submit_wait') return def;
    const oneOf = (def.inputSchema.oneOf ?? []).map((b, i) => {
      if (i !== 2) return b;
      const props = { ...((b['properties'] as Record<string, unknown>) ?? {}) };
      props['projectId'] = { type: 'string', minLength: 1 };
      return { ...b, properties: props };
    });
    return { ...def, inputSchema: { ...def.inputSchema, oneOf } };
  });
  assert.ok(
    validateCanonicalToolDescriptions(brokenSwProjectId).some(
      (v) =>
        v.rule === 'missing-field-description' &&
        v.detail.includes('overseer_submit_wait[dispatch_projectId].projectId'),
    ),
  );

  // 3. 缺失 overseer_case(close).reason description 必须被拦截
  const brokenCaseClose = buildCanonicalToolDefinitions('next').map((def) => {
    if (def.name !== 'overseer_case') return def;
    const oneOf = (def.inputSchema.oneOf ?? []).map((b) => {
      const props = { ...((b['properties'] as Record<string, unknown>) ?? {}) };
      if ((props['action'] as Record<string, unknown> | undefined)?.['const'] !== 'close') return b;
      props['reason'] = { type: 'string' };
      return { ...b, properties: props };
    });
    return { ...def, inputSchema: { ...def.inputSchema, oneOf } };
  });
  assert.ok(
    validateCanonicalToolDescriptions(brokenCaseClose).some(
      (v) => v.rule === 'missing-field-description' && v.detail.includes('overseer_case(close).reason'),
    ),
  );

  // 4. 速查表倒置排序或常驻探索行缺失核对（即便顾问行含 access:"read" 干扰）必须被拦截
  const swappedQuickRef = [
    '---',
    'description: 常驻探索、单发',
    '---',
    '| 协作意图 | 调用 | 要点 |',
    '| 单发一次性任务 | x | y |',
    '| 常驻探索 | `purpose:"research"` | 仅示例无防误写与只读核对 |',
    '| 动态调席 | `addMembers:[{ role:"advisor", access:"read" }]` | 含干扰项 |',
    '',
    '## 2. 正文',
  ].join('\n');
  const swappedViolations = validateSkillQuickRefGuidance(swappedQuickRef);
  assert.ok(swappedViolations.some((v) => v.rule === 'quickref-persistent-priority'));
  assert.ok(swappedViolations.some((v) => v.rule === 'quickref-worker-readonly-warning'));
  assert.ok(swappedViolations.some((v) => v.rule === 'quickref-readonly-reuse-check'));
});
