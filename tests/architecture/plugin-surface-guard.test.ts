// tests/architecture/plugin-surface-guard.test.ts — 发行包自解释防过拟合守卫（V6 单轨 10 工具、11 视图与软接口红线）：
// 注：不设文档绝对体积硬上限，评审与交付关注每次变更增量是否过多或引入跨层冗余；本测试仅输出文档行数/UTF-8 字节数非阻塞观测值。
// 1. plugin/rules/AGENTS.md 双通道构建替换（buildBundledRulesAgents）一致性与非服务端静默红线覆盖；
// 2. skills/overseer/ 全部文档（SKILL.md 主入口 + 3 同级专题）分层要点覆盖、./*.md 相对链接闭合性与全专题可达性校验；
// 3. 严禁发行包规则/全部 Skill 文档引用仓内专属内部路径（docs/specs/、docs/plan-、packages/）；
// 4. buildBundledReadme 释放说明不含非法的 expectedRevision 参数要求；
// 5. 真实 tools/list（buildCanonicalToolDefinitions + createMcpServer）全部 V6 分支核心字段 description 完整性与防漂移。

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
import { buildBundledReadme, buildBundledRulesAgents } from '../../scripts/build.ts';
import {
  RELEASE_BUNDLE_FILES,
  SKILL_BUNDLE_FILES,
  SKILL_REFERENCE_FILES,
} from '../../scripts/bundle-manifest.ts';
import {
  measureDocMetrics,
  validateDocIsolation,
  validateLayeredSkillDocs,
  validateRulesAgentsGuards,
  validateSkillRelativeLinksAndReachability,
  type SurfaceViolation,
} from '../support/plugin-surface-doc-guards.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const RULES_AGENTS_PATH = path.join(REPO_ROOT, 'plugin', 'rules', 'AGENTS.md');
const SKILL_MD_PATH = path.join(REPO_ROOT, 'plugin', 'skills', 'overseer', 'SKILL.md');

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
    for (const memberKey of ['role', 'purpose', 'profile', 'workerId', 'borrowWorkerId', 'canAsk'] as const) {
      requireFieldDesc(`${ownerLabel}.${fieldKey}[]`, itemProps, memberKey);
    }
    const purposeDesc = readPropDescription(itemProps, 'purpose') ?? '';
    if (
      purposeDesc.includes('research/review/consult 为只读') ||
      !purposeDesc.includes('role="author"') ||
      !purposeDesc.includes('purpose="implement"') ||
      !purposeDesc.includes('verify_loop') ||
      !purposeDesc.includes('read') ||
      !purposeDesc.includes('write') ||
      !purposeDesc.includes('借入') ||
      !purposeDesc.includes('advisor') ||
      !(purposeDesc.includes('沿用') || purposeDesc.includes('继承'))
    ) {
      violations.push({
        rule: 'member-purpose-access-hint',
        detail: `${ownerLabel}.${fieldKey}[].purpose 必须准确区分内联席与借入席默认 purpose（advisor 默认 consult、其余沿用原 Worker）及 role="author"/verify_loop 写权限优先级`,
      });
    }
    const canAskDesc = readPropDescription(itemProps, 'canAsk') ?? '';
    if (
      !canAskDesc.includes('round_robin') ||
      !canAskDesc.includes('open.members') ||
      !canAskDesc.includes('step.addMembers')
    ) {
      violations.push({
        rule: 'member-canask-constraint-placement',
        detail: `${ownerLabel}.${fieldKey}[].canAsk 必须明示非 round_robin 房间提问席须在 open.members 或 step.addMembers 显式配置`,
      });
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
  const openMembersItemProps = ((caseOpenProps?.['members'] as Record<string, unknown> | undefined)?.[
    'items'
  ] as Record<string, unknown> | undefined)?.['properties'] as Readonly<Record<string, unknown>> | undefined;
  const stepAddMembersItemProps = ((caseStepProps?.['addMembers'] as Record<string, unknown> | undefined)?.[
    'items'
  ] as Record<string, unknown> | undefined)?.['properties'] as Readonly<Record<string, unknown>> | undefined;
  if (
    readPropDescription(openMembersItemProps, 'canAsk') !==
    readPropDescription(stepAddMembersItemProps, 'canAsk')
  ) {
    violations.push({
      rule: 'member-canask-drift',
      detail: 'overseer_case(open).members[].canAsk 与 overseer_case(step).addMembers[].canAsk 描述漂移',
    });
  }
  const addMembersDesc = readPropDescription(caseStepProps, 'addMembers') ?? '';
  if (addMembersDesc.includes('建房须显式配')) {
    violations.push({
      rule: 'misplaced-canask-constraint',
      detail: 'overseer_case(step).addMembers 不应再重复误置“建房须显式配 canAsk”约束（已归位至 CASE_MEMBER_SCHEMA.canAsk）',
    });
  }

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
      checkMembersItemDescs('overseer_submit_wait[case_step]', bProps, 'addMembers');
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

test('plugin/rules/AGENTS.md 观测统计、零仓内路径泄漏、非服务端静默红线与双通道构建替换完好无损', (t) => {
  const nextRaw = fs.readFileSync(RULES_AGENTS_PATH, 'utf8');
  const nextRendered = buildBundledRulesAgents('next', REPO_ROOT);
  const releaseRendered = buildBundledRulesAgents('release', REPO_ROOT);

  assert.equal(nextRendered, nextRaw, 'next 通道规则应与源文件一致');

  const nextMetrics = measureDocMetrics(nextRendered);
  const releaseMetrics = measureDocMetrics(releaseRendered);
  t.diagnostic(
    `[doc-metrics] plugin/rules/AGENTS.md(next)=${nextMetrics.lineCount}L/${nextMetrics.byteCount}B, (release)=${releaseMetrics.lineCount}L/${releaseMetrics.byteCount}B`,
  );

  const violations = validateRulesAgentsGuards(nextRendered, releaseRendered);
  assert.deepEqual(violations, [], `规则守卫失败：${JSON.stringify(violations, null, 2)}`);
});

test('plugin/skills/overseer/ 全量文档观测统计、路径泄漏、链接闭合可达性与分层要点覆盖', (t) => {
  const skillDir = path.join(REPO_ROOT, 'plugin', 'skills', 'overseer');
  const diskRelPaths = fs
    .readdirSync(skillDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => `skills/overseer/${entry.name}`)
    .sort();
  const skillDocs = new Map<string, string>();
  const metricsParts: string[] = [];
  for (const relPath of new Set([...SKILL_BUNDLE_FILES, ...diskRelPaths])) {
    const absPath = path.join(REPO_ROOT, 'plugin', ...relPath.split('/'));
    if (!fs.existsSync(absPath)) continue;
    const content = fs.readFileSync(absPath, 'utf8');
    skillDocs.set(relPath, content);
    const m = measureDocMetrics(content);
    metricsParts.push(`${path.posix.basename(relPath)}=${m.lineCount}L/${m.byteCount}B`);
  }
  t.diagnostic(`[doc-metrics] plugin/skills/overseer/: ${metricsParts.join(', ')}`);

  const layeredViolations = validateLayeredSkillDocs(skillDocs);
  assert.deepEqual(
    layeredViolations,
    [],
    `Skill 分层文档守卫失败：${JSON.stringify(layeredViolations, null, 2)}`,
  );

  const skillText = skillDocs.get('skills/overseer/SKILL.md') ?? '';
  const linkViolations = validateSkillRelativeLinksAndReachability({
    docContents: skillDocs,
    skillBundleFiles: SKILL_BUNDLE_FILES,
    referenceFiles: SKILL_REFERENCE_FILES,
    releaseBundleFiles: RELEASE_BUNDLE_FILES,
    existsOnDisk: (rel) => fs.existsSync(path.join(REPO_ROOT, 'plugin', ...rel.split('/'))),
  });
  assert.deepEqual(
    linkViolations,
    [],
    `SKILL.md 链接闭合与全专题可达性守卫失败：${JSON.stringify(linkViolations, null, 2)}`,
  );

  const guidanceViolations = validateSkillQuickRefGuidance(skillText);
  assert.deepEqual(
    guidanceViolations,
    [],
    `SKILL.md 速查表引导守卫失败：${JSON.stringify(guidanceViolations, null, 2)}`,
  );

  for (const profile of ['next', 'release'] as const) {
    const readme = buildBundledReadme(profile);
    assert.ok(
      readme.includes(`${RELEASE_BUNDLE_FILES.length} 文件单层静态包`),
      `buildBundledReadme(${profile}) 必须动态反映 ${RELEASE_BUNDLE_FILES.length} 文件清单`,
    );
    const unknownLine = readme.split(/\r?\n/).find((line) => line.includes('遗留占用')) ?? '';
    assert.ok(
      unknownLine.includes('overseer_dispatch({ action:"release", requestId, runId })'),
      `buildBundledReadme(${profile}) 的 unknown 释放说明必须给出无 expectedRevision 的 release 调用`,
    );
    assert.equal(
      unknownLine.includes('最新 `expectedRevision`'),
      false,
      `buildBundledReadme(${profile}) 不得再要求 release 传递 expectedRevision`,
    );
  }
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

test('负向自检：守卫准确拦截仓内路径泄漏、缺失字段 description 与错位 canAsk 约束', () => {
  for (const leaked of [
    '详见 docs/specs/drivers.md',
    '详见 docs\\specs\\drivers.md',
    '详见 docs/plan-collaboration-portability.md',
    '实现位于 packages/sidecar/src/service.ts',
    '[实现](../../../packages/sidecar/src/service.ts)',
    '[源码](../../../packages/)',
    '详见：packages/sidecar/src/service.ts',
    '详见「packages/protocol/src/intent.ts」',
  ]) {
    assert.ok(
      validateDocIsolation({
        label: 'synthetic-leak',
        content: leaked,
      }).some((v) => v.rule === 'forbidden-internal-path'),
      `必须拦截仓内路径泄漏：${leaked}`,
    );
  }
  assert.deepEqual(
    validateDocIsolation({ label: 'synthetic-safe', content: '参考 Python site-packages/foo 目录' }),
    [],
    '不得误伤 site-packages/ 等非仓内路径单词',
  );

  // 独立验证 AGENTS.md 5 类子串掩盖假绿反例与正常精简措辞放行
  const baseNextRules = buildBundledRulesAgents('next', REPO_ROOT);
  const baseReleaseRules = buildBundledRulesAgents('release', REPO_ROOT);
  const mutations: readonly { readonly target: string; readonly expectedRule: string; readonly nextOnly?: string; readonly releaseOnly?: string }[] = [
    {
      target: '删除独立 MCP 标识 overseer-next',
      expectedRule: 'rules-next-mcp-id',
      nextOnly: baseNextRules.replace('、`overseer-next`', ''),
    },
    {
      target: '删除 release 独立 MCP 标识 overseer',
      expectedRule: 'rules-release-mcp-id',
      releaseOnly: baseReleaseRules.replace('、`overseer`', ''),
    },
    {
      target: '删除建 worktree 先授权',
      expectedRule: 'rules-worktree-auth',
      nextOnly: baseNextRules.replace('；建 `worktree` 先授权', ''),
    },
    {
      target: '删除新建默认 keep:false',
      expectedRule: 'rules-default-keep-false',
      nextOnly: baseNextRules.replace('新建默认 `keep:false`；', ''),
    },
    {
      target: '删除借用禁改 keep:false',
      expectedRule: 'rules-borrow-keep-false',
      nextOnly: baseNextRules.replace('（借用禁改 `keep:false`）', ''),
    },
    {
      target: '删除整条盲审纪律',
      expectedRule: 'rules-blind-no-leak',
      nextOnly: baseNextRules.replace(/^.*盲审.*\r?\n/m, ''),
    },
    {
      target: '删除整条边界纪律',
      expectedRule: 'rules-host-boundary-no-recursion',
      nextOnly: baseNextRules.replace(/^- \*\*边界\*\*.*\r?\n/m, ''),
    },
    {
      target: '删除整条授权纪律',
      expectedRule: 'rules-org-no-implicit-auth',
      nextOnly: baseNextRules.replace(/^- \*\*授权\*\*.*\r?\n/m, ''),
    },
    {
      target: '删除整条授权纪律（Skill 路由）',
      expectedRule: 'rules-read-skill',
      nextOnly: baseNextRules.replace(/^- \*\*授权\*\*.*\r?\n/m, ''),
    },
    {
      target: '删除默认不跨窗续问/借入/退役约束',
      expectedRule: 'rules-no-cross-window-worker',
      nextOnly: baseNextRules.replace('默认不跨窗续问/借入/退役他窗 `workerId`', '操作他窗 `workerId`'),
    },
  ];
  for (const m of mutations) {
    const res = validateRulesAgentsGuards(m.nextOnly ?? baseNextRules, m.releaseOnly ?? baseReleaseRules);
    assert.ok(
      res.some((v) => v.rule === m.expectedRule),
      `假绿拦截失败（${m.target}），期望命中 ${m.expectedRule}，实际：${JSON.stringify(res)}`,
    );
  }
  assert.ok(
    validateRulesAgentsGuards(baseNextRules.replace(/^.*盲审.*\r?\n/m, ''), baseReleaseRules).some(
      (v) => v.rule === 'rules-blind-no-borrowed',
    ),
    '删除整条盲审纪律必须同时拦截借入禁进盲审缺失',
  );
  const rewordedNext = baseNextRules
    .replace('新建默认 `keep:false`', '默认 `keep:false`')
    .replace('建 `worktree` 先授权', '经批准才可建 `worktree`')
    .replace('未广播盲卷禁透出/剧透，借入席禁进盲审', '未公开盲卷严禁跨窗剧透，借入持久席不得参与盲审');
  const rewordedRelease = baseReleaseRules
    .replace('新建默认 `keep:false`', '默认 `keep:false`')
    .replace('建 `worktree` 先授权', '经批准才可建 `worktree`')
    .replace('未广播盲卷禁透出/剧透，借入席禁进盲审', '未公开盲卷严禁跨窗剧透，借入持久席不得参与盲审');
  assert.deepEqual(
    validateRulesAgentsGuards(rewordedNext, rewordedRelease),
    [],
    '正常精简措辞改写应允许通过',
  );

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

  // 4. 误导性的成员 purpose 描述（无条件宣称 research/review/consult 为只读）必须被拦截
  const brokenPurposeDefs = buildCanonicalToolDefinitions('next').map((def) => {
    if (def.name !== 'overseer_case') return def;
    const oneOf = (def.inputSchema.oneOf ?? []).map((b) => {
      const props = { ...((b['properties'] as Record<string, unknown>) ?? {}) };
      if ((props['action'] as Record<string, unknown> | undefined)?.['const'] !== 'open') return b;
      const members = { ...((props['members'] as Record<string, unknown>) ?? {}) };
      const items = { ...((members['items'] as Record<string, unknown>) ?? {}) };
      const itemProps = { ...((items['properties'] as Record<string, unknown>) ?? {}) };
      itemProps['purpose'] = {
        type: 'string',
        minLength: 1,
        description: '成员任务目的（research/review/consult 为只读，implement 为写改动）。',
      };
      items['properties'] = itemProps;
      members['items'] = items;
      props['members'] = members;
      return { ...b, properties: props };
    });
    return { ...def, inputSchema: { ...def.inputSchema, oneOf } };
  });
  assert.ok(
    validateCanonicalToolDescriptions(brokenPurposeDefs).some(
      (v) =>
        v.rule === 'member-purpose-access-hint' &&
        v.detail.includes('overseer_case(open).members[].purpose'),
    ),
    '必须拦截无条件宣称 research/review/consult 为只读的误导性 purpose 描述',
  );

  // 5. 速查表倒置排序或常驻探索行缺失核对（即便顾问行含 access:"read" 干扰）必须被拦截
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

  // 6. 全目录登记、专题内带标题代码文字断链、HTML 注释、跨行代码与嵌套引用围栏假绿负向自检
  const brokenLinkRes = validateSkillRelativeLinksAndReachability({
    docContents: new Map<string, string>([
      [
        'skills/overseer/SKILL.md',
        '[配置](./workers-config.md) `跨行\n[跨窗](./multi-window.md)` <!-- [注释](./multi-window.md) --> [失效](./missing.md) [未打包](./extra.md)\n```md\n> ```\n> [嵌套引用围栏](./multi-window.md)\n> ```\n```',
      ],
      ['skills/overseer/multi-window.md', '详见 [`ops-and-params.md`](./ops-and-param.md "参数")'],
      ['skills/overseer/orphan.md', '# 未登记孤儿文档'],
    ]),
    skillBundleFiles: ['skills/overseer/SKILL.md', 'skills/overseer/workers-config.md', 'skills/overseer/multi-window.md'],
    referenceFiles: ['skills/overseer/workers-config.md', 'skills/overseer/multi-window.md'],
    releaseBundleFiles: ['skills/overseer/SKILL.md', 'skills/overseer/workers-config.md', 'skills/overseer/multi-window.md'],
    existsOnDisk: (rel) => rel !== 'skills/overseer/missing.md' && rel !== 'skills/overseer/ops-and-param.md',
  });
  assert.ok(brokenLinkRes.some((v) => v.rule === 'skill-unregistered-doc' && v.detail.includes('orphan.md')));
  assert.ok(brokenLinkRes.some((v) => v.rule === 'skill-broken-link' && v.detail.includes('missing.md')));
  assert.ok(brokenLinkRes.some((v) => v.rule === 'skill-broken-link' && v.detail.includes('ops-and-param.md')));
  assert.ok(brokenLinkRes.some((v) => v.rule === 'skill-link-not-bundled' && v.detail.includes('extra.md')));
  assert.ok(brokenLinkRes.some((v) => v.rule === 'skill-unreachable-topic' && v.detail.includes('multi-window.md')));
});
