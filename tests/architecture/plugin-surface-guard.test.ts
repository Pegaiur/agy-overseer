// tests/architecture/plugin-surface-guard.test.ts — 发行包自解释防过拟合守卫：
// 1. plugin/rules/AGENTS.md 行数/字节硬上限与双通道构建替换（buildBundledRulesAgents）一致性；
// 2. plugin/skills/overseer/SKILL.md 行数/字节硬上限与核心能力要点覆盖；
// 3. 严禁发行包规则/手册引用仓内专属内部路径（docs/specs/、docs/plan-、packages/）；
// 4. 真实 tools/list（buildCanonicalToolDefinitions + createMcpServer）各分支核心字段 description 完整性与防漂移。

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

  const dispatchProps = dispatchDef?.inputSchema.properties;
  const dispatchSharedFields = [
    'retention',
    'entryPaths',
    'imagePaths',
    'sourceRunId',
    'sourceMode',
    'sources',
    'workspace',
  ] as const;
  const dispatchSelectorFields = ['projectPath', 'cwd', 'projectId'] as const;

  for (const key of [...dispatchSelectorFields, ...dispatchSharedFields] as const) {
    if (!readPropDescription(dispatchProps, key)) {
      violations.push({
        rule: 'missing-field-description',
        detail: `overseer_dispatch.${key} 缺少非空 description`,
      });
    }
  }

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

  // overseer_case 全部 5 个动作分支（start / pause / resume / close / release）逐一核验
  const caseBranches = (caseDef?.inputSchema.oneOf ?? []) as readonly Readonly<Record<string, unknown>>[];
  const caseBranchByAction = new Map<string, Readonly<Record<string, unknown>>>();
  for (const b of caseBranches) {
    const props = b['properties'] as Readonly<Record<string, unknown>> | undefined;
    const actionConst = (props?.['action'] as Record<string, unknown> | undefined)?.['const'];
    if (typeof actionConst === 'string') caseBranchByAction.set(actionConst, props ?? {});
  }
  const expectedCaseActions = ['start', 'pause', 'resume', 'close', 'release'] as const;
  for (const act of expectedCaseActions) {
    if (!caseBranchByAction.has(act)) {
      violations.push({
        rule: 'case-branches',
        detail: `overseer_case 缺少动作分支 action="${act}"`,
      });
    }
  }

  const caseStartProps = caseBranchByAction.get('start');
  for (const key of [...dispatchSelectorFields, ...dispatchSharedFields] as const) {
    requireFieldDesc('overseer_case(start)', caseStartProps, key, dispatchProps, 'overseer_dispatch');
  }
  for (const key of ['workspacePath', 'targetPath', 'peerMode', 'salonEnd', 'maxRounds'] as const) {
    requireFieldDesc('overseer_case(start)', caseStartProps, key);
  }

  for (const key of ['requestId', 'caseId', 'expectedRevision', 'reason'] as const) {
    requireFieldDesc('overseer_case(pause)', caseBranchByAction.get('pause'), key);
  }
  const caseResumeProps = caseBranchByAction.get('resume');
  for (const key of ['requestId', 'caseId', 'expectedRevision', 'next', 'message', 'messageScope', 'reason'] as const) {
    requireFieldDesc('overseer_case(resume)', caseResumeProps, key);
  }
  for (const key of ['requestId', 'caseId', 'expectedRevision', 'reason', 'summary'] as const) {
    requireFieldDesc('overseer_case(close)', caseBranchByAction.get('close'), key);
  }
  for (const key of ['requestId', 'caseId', 'runId', 'expectedRevision', 'confirmedStopped', 'reason'] as const) {
    requireFieldDesc('overseer_case(release)', caseBranchByAction.get('release'), key);
  }

  const checkMembersItemDescs = (
    ownerLabel: string,
    props: Readonly<Record<string, unknown>> | undefined,
  ): void => {
    const membersProp = props?.['members'] as Record<string, unknown> | undefined;
    const itemProps = (membersProp?.['items'] as Record<string, unknown> | undefined)?.[
      'properties'
    ] as Readonly<Record<string, unknown>> | undefined;
    for (const memberKey of ['role', 'canAsk'] as const) {
      requireFieldDesc(`${ownerLabel}.members[]`, itemProps, memberKey);
    }
  };
  checkMembersItemDescs('overseer_case(start)', caseStartProps);

  // overseer_submit_wait 全部 6 个 oneOf 分支按真实动作与选择器身份识别并逐项核验
  const swBranches = (submitWaitDef?.inputSchema.oneOf ?? []) as readonly Readonly<
    Record<string, unknown>
  >[];
  if (swBranches.length !== 6) {
    violations.push({
      rule: 'submit-wait-branches',
      detail: `overseer_submit_wait 应有 6 个 oneOf 分支，实际为 ${swBranches.length}`,
    });
  }
  const seenSwKinds = new Set<string>();
  for (const branch of swBranches) {
    const bProps = branch['properties'] as Readonly<Record<string, unknown>> | undefined;
    const bReq = (branch['required'] as readonly string[] | undefined) ?? [];
    const actionConst = (bProps?.['action'] as Record<string, unknown> | undefined)?.['const'];

    if (actionConst === 'resume') {
      seenSwKinds.add('case_resume');
      for (const k of ['requestId', 'caseId', 'expectedRevision', 'next', 'message', 'messageScope', 'reason'] as const) {
        requireFieldDesc('overseer_submit_wait[case_resume]', bProps, k, caseResumeProps, 'overseer_case(resume)');
      }
      requireFieldDesc('overseer_submit_wait[case_resume]', bProps, 'timeoutSec');
      continue;
    }
    if (actionConst === 'start') {
      seenSwKinds.add('case_start');
      for (const k of [...dispatchSelectorFields, ...dispatchSharedFields] as const) {
        requireFieldDesc('overseer_submit_wait[case_start]', bProps, k, dispatchProps, 'overseer_dispatch');
      }
      for (const k of ['workspacePath', 'targetPath', 'peerMode', 'salonEnd', 'maxRounds'] as const) {
        requireFieldDesc('overseer_submit_wait[case_start]', bProps, k, caseStartProps, 'overseer_case(start)');
      }
      requireFieldDesc('overseer_submit_wait[case_start]', bProps, 'timeoutSec');
      checkMembersItemDescs('overseer_submit_wait[case_start]', bProps);
      continue;
    }

    const selectorKey = bReq.find((k) => (dispatchSelectorFields as readonly string[]).includes(k));
    const kind = selectorKey ? `dispatch_${selectorKey}` : 'dispatch_omitted';
    seenSwKinds.add(kind);
    const label = `overseer_submit_wait[${kind}]`;
    for (const k of dispatchSharedFields) {
      requireFieldDesc(label, bProps, k, dispatchProps, 'overseer_dispatch');
    }
    requireFieldDesc(label, bProps, 'timeoutSec');
    if (selectorKey) {
      requireFieldDesc(label, bProps, selectorKey, dispatchProps, 'overseer_dispatch');
    }
  }
  for (const expectedKind of [
    'dispatch_projectPath',
    'dispatch_cwd',
    'dispatch_projectId',
    'dispatch_omitted',
    'case_start',
    'case_resume',
  ] as const) {
    if (!seenSwKinds.has(expectedKind)) {
      violations.push({
        rule: 'submit-wait-branches',
        detail: `overseer_submit_wait 缺少分支 ${expectedKind}`,
      });
    }
  }

  // overseer_query 必须明确区分历史登记项目列表与当前工作区
  const queryToolDesc = queryDef?.description ?? '';
  const queryViewDesc = readPropDescription(queryDef?.inputSchema.properties, 'view') ?? '';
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

  // 双通道标识与跨仓防误派底线校验（对齐 gate6-release-and-takeover.test.ts）
  assert.ok(nextRendered.includes('AGY Overseer (Next)'));
  assert.ok(nextRendered.includes('overseer-next'));
  assert.ok(nextRendered.includes('agy-overseer-next-worktrees'));

  assert.equal(releaseRendered.includes('AGY Overseer (Next)'), false);
  assert.equal(releaseRendered.includes('overseer-next'), false);
  assert.equal(releaseRendered.includes('agy-overseer-next'), false);
  assert.ok(releaseRendered.includes('AGY Overseer'));
  assert.ok(releaseRendered.includes('agy-overseer-worktrees'));

  assert.ok(nextRendered.includes('projectPath'), '规则必须包含目标业务仓显式 projectPath 底线');
  assert.ok(nextRendered.includes('query(projects)'), '规则必须提醒勿凭 query(projects) 猜测当前仓');
});

test('plugin/skills/overseer/SKILL.md 体积硬上限、零仓内路径泄漏与关键能力要点完整覆盖', () => {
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
    { label: '三类审查选型', token: '三类审查选型' },
    { label: '盲审续审', token: 'independentReview:true' },
    { label: '非盲持续核验', token: 'independentReview:false' },
    { label: 'Codex 持久开关限制', token: '纯 ACP 不可传 `ephemeral`' },
    { label: '写审闭环', token: 'review_loop' },
    { label: '顾问席角色', token: 'advisor' },
    { label: '同伴问询', token: 'ask_peer' },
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
  ];

  for (const item of requiredSnippets) {
    assert.ok(
      skillText.includes(item.token),
      `plugin/skills/overseer/SKILL.md 缺少关键能力要点【${item.label}】：${item.token}`,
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

  // 经真实 createMcpServer 触发 tools/list（离线零 Sidecar 拉起），验证线缆返回结构与单源定义一致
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

  // 1. 缺失 dispatch 关键字段 description 必须被拦截
  const brokenDefs = buildCanonicalToolDefinitions('next').map((def) => {
    if (def.name !== 'overseer_dispatch') return def;
    const props = { ...(def.inputSchema.properties ?? {}) };
    props['imagePaths'] = { type: 'array', items: { type: 'string' } };
    return { ...def, inputSchema: { ...def.inputSchema, properties: props } };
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

  // 3. 缺失 overseer_case 非 start 分支（close.reason）description 必须被拦截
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
});
