// tests/architecture/plugin-surface-guard.test.ts — 发行包自解释防过拟合守卫（V6 单轨 10 工具、11 视图与软接口红线）：
// 注：不设文档或 Schema 绝对体积硬上限，本测试仅通过 t.diagnostic 输出行数/UTF-8 字节数非阻塞观测值。
// 1. plugin/rules/AGENTS.md 双通道构建替换（buildBundledRulesAgents）一致性与非服务端静默红线覆盖；
// 2. skills/overseer/ 全部文档分层要点覆盖、./*.md 相对链接闭合性与全专题可达性校验；
// 3. 严禁发行包规则/全部 Skill 文档引用仓内专属内部路径（docs/specs/、docs/plan-、packages/）；
// 4. buildBundledReadme 释放说明不含非法的 expectedRevision 参数要求；
// 5. 真实 tools/list（buildCanonicalToolDefinitions + createMcpServer）4 路 submit_wait 与全部 V6 分支描述完整性、防漂移与字节观测。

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
import {
  classifySubmitWaitBranch,
  measureToolSchemaMetrics,
  validateCanonicalToolDescriptions,
} from '../support/plugin-surface-tool-guards.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const RULES_AGENTS_PATH = path.join(REPO_ROOT, 'plugin', 'rules', 'AGENTS.md');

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

test('真实 tools/list 与 buildCanonicalToolDefinitions 核心分支字段 description 完整、无漂移与字节观测', async (t) => {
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
      listedTools.map((tool) => tool.name),
      [...CANONICAL_TOOL_NAMES],
      '真实 tools/list 必须精确返回 10 个规范 MCP 工具',
    );
    const wireViolations = validateCanonicalToolDescriptions(listedTools);
    assert.deepEqual(
      wireViolations,
      [],
      `真实 tools/list 描述守卫失败：${JSON.stringify(wireViolations, null, 2)}`,
    );

    // 仅输出非阻塞 UTF-8 字节观测指标，不设绝对字节硬上限失败断言
    const metrics = measureToolSchemaMetrics(listedTools);
    const perToolText = metrics.perToolCompactBytes.map((item) => `${item.name}=${item.bytes}B`).join(', ');
    t.diagnostic(
      `[schema-metrics] total(compact)=${metrics.totalCompactBytes}B, total(pretty)=${metrics.totalPrettyBytes}B, overseer_submit_wait(pretty)=${metrics.submitWaitPrettyBytes}B`,
    );
    t.diagnostic(`[schema-metrics] per-tool(compact): ${perToolText}`);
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

  // 1. 缺失 dispatch(create) 关键字段 description 必须被拦截（按语义定位，零下标耦合）
  const brokenDefs = buildCanonicalToolDefinitions('next').map((def) => {
    if (def.name !== 'overseer_dispatch') return def;
    const oneOf = (def.inputSchema.oneOf ?? []).map((b) => {
      const props = { ...((b['properties'] as Record<string, unknown>) ?? {}) };
      const req = (b['required'] as readonly string[] | undefined) ?? [];
      if ('action' in props || req.includes('workerId')) return b;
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

  // 1b. 评审复现反例：purpose 误标默认只读、case_open 缺必需字段、case_step.additionalProperties:true 及交接/图片/轮转核心语义缺失均须被拦截
  const brokenDispatchPurpose = buildCanonicalToolDefinitions('next').map((def) => {
    if (def.name !== 'overseer_dispatch') return def;
    const oneOf = (def.inputSchema.oneOf ?? []).map((b) => {
      const props = { ...((b['properties'] as Record<string, unknown>) ?? {}) };
      const req = (b['required'] as readonly string[] | undefined) ?? [];
      if ('action' in props || req.includes('workerId')) return b;
      props['purpose'] = { type: 'string', minLength: 1, description: 'profile:"worker" 省略 purpose 默认只读' };
      return { ...b, properties: props };
    });
    return { ...def, inputSchema: { ...def.inputSchema, oneOf } };
  });
  assert.ok(
    validateCanonicalToolDescriptions(brokenDispatchPurpose).some((v) => v.rule === 'dispatch-purpose-default-write'),
  );
  const brokenCaseOpenReq = buildCanonicalToolDefinitions('next').map((def) => {
    if (def.name !== 'overseer_submit_wait') return def;
    const oneOf = (def.inputSchema.oneOf ?? []).map((b) => {
      if (classifySubmitWaitBranch(b) !== 'case_open') return b;
      return { ...b, required: ['action', 'requestId', 'brief'] };
    });
    return { ...def, inputSchema: { ...def.inputSchema, oneOf } };
  });
  assert.ok(
    validateCanonicalToolDescriptions(brokenCaseOpenReq).some((v) => v.rule === 'submit-wait-open-closed'),
  );
  const brokenCaseStepOpen = buildCanonicalToolDefinitions('next').map((def) => {
    if (def.name !== 'overseer_submit_wait') return def;
    const oneOf = (def.inputSchema.oneOf ?? []).map((b) => {
      if (classifySubmitWaitBranch(b) !== 'case_step') return b;
      return { ...b, additionalProperties: true };
    });
    return { ...def, inputSchema: { ...def.inputSchema, oneOf } };
  });
  assert.ok(
    validateCanonicalToolDescriptions(brokenCaseStepOpen).some((v) => v.rule === 'submit-wait-step-closed'),
  );
  const brokenSwPurposeDrift = buildCanonicalToolDefinitions('next').map((def) => {
    if (def.name !== 'overseer_submit_wait') return def;
    const oneOf = (def.inputSchema.oneOf ?? []).map((b) => {
      if (classifySubmitWaitBranch(b) !== 'dispatch_create') return b;
      const props = { ...((b['properties'] as Record<string, unknown>) ?? {}) };
      props['purpose'] = { type: 'string', minLength: 1, description: 'drifted' };
      return { ...b, properties: props };
    });
    return { ...def, inputSchema: { ...def.inputSchema, oneOf } };
  });
  assert.ok(
    validateCanonicalToolDescriptions(brokenSwPurposeDrift).some(
      (v) => v.rule === 'description-drift' && v.detail.includes('purpose'),
    ),
  );

  // 1c. 评审复现反例：嵌套共享字段 workspace.mode 单独丢失授权提示、或 keep/submit_wait 丢失「本会话」限定均须被拦截
  const brokenNestedWsMode = buildCanonicalToolDefinitions('next').map((def) => {
    if (def.name !== 'overseer_submit_wait') return def;
    const oneOf = (def.inputSchema.oneOf ?? []).map((b) => {
      if (classifySubmitWaitBranch(b) !== 'dispatch_create') return b;
      const props = { ...((b['properties'] as Record<string, unknown>) ?? {}) };
      const ws = { ...((props['workspace'] as Record<string, unknown>) ?? {}) };
      const wsProps = { ...((ws['properties'] as Record<string, unknown>) ?? {}) };
      wsProps['mode'] = { ...((wsProps['mode'] as Record<string, unknown>) ?? {}), description: 'direct/worktree/reuse' };
      ws['properties'] = wsProps;
      props['workspace'] = ws;
      return { ...b, properties: props };
    });
    return { ...def, inputSchema: { ...def.inputSchema, oneOf } };
  });
  assert.ok(
    validateCanonicalToolDescriptions(brokenNestedWsMode).some(
      (v) => v.rule === 'description-drift' && v.detail.includes('workspace.mode'),
    ),
  );
  const brokenSwCrossWindow = buildCanonicalToolDefinitions('next').map((def) => {
    if (def.name !== 'overseer_submit_wait') return def;
    return { ...def, description: '调研优先复用 access:"read" 或 keep:true。' };
  });
  assert.ok(
    validateCanonicalToolDescriptions(brokenSwCrossWindow).some((v) => v.rule === 'same-session-reuse-hint'),
  );
  const brokenKeepCrossWindow = buildCanonicalToolDefinitions('next').map((def) => {
    if (def.name !== 'overseer_dispatch') return def;
    const oneOf = (def.inputSchema.oneOf ?? []).map((b) => {
      const props = { ...((b['properties'] as Record<string, unknown>) ?? {}) };
      const req = (b['required'] as readonly string[] | undefined) ?? [];
      if ('action' in props || req.includes('workerId')) return b;
      props['keep'] = { type: 'boolean', description: '先查 workers 复用同仓只读空闲 access:"read"' };
      return { ...b, properties: props };
    });
    return { ...def, inputSchema: { ...def.inputSchema, oneOf } };
  });
  assert.ok(
    validateCanonicalToolDescriptions(brokenKeepCrossWindow).some((v) => v.rule === 'same-session-reuse-hint'),
  );

  // 2. 缺失 submit_wait dispatch_create 分支的 projectId description 必须被拦截（按语义定位，零下标耦合）
  const brokenSwProjectId = buildCanonicalToolDefinitions('next').map((def) => {
    if (def.name !== 'overseer_submit_wait') return def;
    const oneOf = (def.inputSchema.oneOf ?? []).map((b) => {
      if (classifySubmitWaitBranch(b) !== 'dispatch_create') return b;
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
        v.detail.includes('overseer_submit_wait[dispatch_create].projectId'),
    ),
  );

  // 2b. submit_wait dispatch_create 缺失任一选择器两两互斥子句必须被拦截
  const brokenSwMutex = buildCanonicalToolDefinitions('next').map((def) => {
    if (def.name !== 'overseer_submit_wait') return def;
    const oneOf = (def.inputSchema.oneOf ?? []).map((b) => {
      if (classifySubmitWaitBranch(b) !== 'dispatch_create') return b;
      return { ...b, not: { anyOf: [{ required: ['projectPath', 'cwd'] }] } };
    });
    return { ...def, inputSchema: { ...def.inputSchema, oneOf } };
  });
  assert.ok(
    validateCanonicalToolDescriptions(brokenSwMutex).some((v) => v.rule === 'submit-wait-selector-mutex'),
  );

  // 2c. submit_wait 分支数非 4、出现 $defs/$ref、dispatch_continue 泄漏 profile 或缺失兼容别名均须被拦截
  const brokenSwCount = buildCanonicalToolDefinitions('next').map((def) => {
    if (def.name !== 'overseer_submit_wait') return def;
    return { ...def, inputSchema: { ...def.inputSchema, oneOf: [...(def.inputSchema.oneOf ?? []), { type: 'object', properties: {} }] } };
  });
  assert.ok(
    validateCanonicalToolDescriptions(brokenSwCount).some((v) => v.rule === 'submit-wait-branches'),
  );
  const brokenRef = buildCanonicalToolDefinitions('next').map((def) => {
    if (def.name !== 'overseer_query') return def;
    return { ...def, inputSchema: { ...def.inputSchema, $defs: {} } as typeof def.inputSchema };
  });
  assert.ok(
    validateCanonicalToolDescriptions(brokenRef).some((v) => v.rule === 'forbidden-schema-ref'),
  );
  const brokenContinue = buildCanonicalToolDefinitions('next').map((def) => {
    if (def.name !== 'overseer_submit_wait') return def;
    const oneOf = (def.inputSchema.oneOf ?? []).map((b) => {
      if (classifySubmitWaitBranch(b) !== 'dispatch_continue') return b;
      const props = { ...((b['properties'] as Record<string, unknown>) ?? {}), profile: { type: 'string', description: 'leak' } };
      return { ...b, properties: props };
    });
    return { ...def, inputSchema: { ...def.inputSchema, oneOf } };
  });
  assert.ok(
    validateCanonicalToolDescriptions(brokenContinue).some(
      (v) => v.rule === 'submit-wait-continue-closed' && v.detail.includes('profile'),
    ),
  );
  const brokenAlias = buildCanonicalToolDefinitions('next').map((def) => {
    if (def.name !== 'overseer_query') return def;
    const props = { ...(def.inputSchema.properties ?? {}) };
    delete props['detail'];
    return { ...def, inputSchema: { ...def.inputSchema, properties: props } };
  });
  assert.ok(
    validateCanonicalToolDescriptions(brokenAlias).some(
      (v) => v.rule === 'missing-alias-field' && v.detail.includes('detail'),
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
