// tests/support/plugin-surface-doc-guards.ts — 发行包文档观测统计、路径泄漏扫描与 AGENTS.md 独立防线守卫辅助（零 test 导入）

export interface SurfaceViolation {
  readonly rule: string;
  readonly detail: string;
}

export const FORBIDDEN_INTERNAL_PATH_PATTERNS: readonly { readonly label: string; readonly re: RegExp }[] = [
  { label: 'docs/specs/', re: /docs\/specs\//i },
  { label: 'docs/plan-', re: /docs\/plan-/i },
  { label: 'packages/', re: /(?<![A-Za-z0-9_-])packages\//i },
];

function countNonTrailingEmptyLines(content: string): number {
  const lines = content.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines.length;
}

export function measureDocMetrics(
  content: string,
): { readonly lineCount: number; readonly byteCount: number } {
  return {
    lineCount: countNonTrailingEmptyLines(content),
    byteCount: Buffer.byteLength(content, 'utf8'),
  };
}

export function validateDocIsolation(params: {
  readonly label: string;
  readonly content: string;
}): SurfaceViolation[] {
  const violations: SurfaceViolation[] = [];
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

const STANDALONE_NEXT_MCP_RE = /(?<![A-Za-z0-9-])overseer-next(?![A-Za-z0-9-])/;
const STANDALONE_RELEASE_MCP_RE = /(?<![A-Za-z0-9-])overseer(?![A-Za-z0-9-])/;

const RULES_SAFEGUARD_CHECKS: readonly {
  readonly rule: string;
  readonly detail: string;
  readonly re: RegExp;
}[] = [
  {
    rule: 'rules-host-boundary-no-recursion',
    detail: '规则必须明确读写审批归宿主且 Worker 不递归边界',
    re: /(?:读写|审批)[^\n]*宿主[^\n]*(?:不递归|防递归)|(?:不递归|防递归)[^\n]*(?:读写|审批)[^\n]*宿主/,
  },
  { rule: 'rules-single-spine', detail: '规则必须保留单 OVSR 对人负责主轴原则', re: /单\s*OVSR\s*对人负责/ },
  {
    rule: 'rules-org-no-implicit-auth',
    detail: '规则必须明确组织关系不授予写锁/接管/释放/强停权',
    re: /组织(?:关系|归属)[^\n]*(?:不授|非)[^\n]*(?:写锁|接管|释放|强停)/,
  },
  {
    rule: 'rules-read-skill',
    detail: '规则必须引导按需阅读 overseer Skill',
    re: /`?overseer`?\s*Skill/,
  },
  { rule: 'rules-explicit-query', detail: '规则必须明确显式查询触发常驻优先', re: /显式查询/ },
  { rule: 'rules-project-path', detail: '规则必须包含目标业务仓显式 projectPath 底线', re: /projectPath/ },
  { rule: 'rules-query-projects', detail: '规则必须提醒勿凭 query(projects) 猜测当前仓', re: /query\(projects\)/ },
  { rule: 'rules-workers-view', detail: '规则必须涵盖 workers 视图发现持久 Worker', re: /view:"workers"/ },
  { rule: 'rules-keep-true', detail: '规则必须包含显式查询优先常驻 keep:true 引导', re: /keep:true/ },
  {
    rule: 'rules-default-keep-false',
    detail: '规则必须独立注明新建默认 keep:false',
    re: /(?:默认[^；，。、（）\n]{0,8}`?keep:false`?|`?keep:false`?[^；，。、（）\n]{0,8}默认)/,
  },
  {
    rule: 'rules-borrow-keep-false',
    detail: '规则必须独立注明借用禁改 keep:false',
    re: /(?:借用|借入)[^；，。、\n]{0,8}`?keep:false`?/,
  },
  { rule: 'rules-access-read', detail: '规则必须限定只读查询复用 access:"read" 常驻席', re: /access:"read"/ },
  {
    rule: 'rules-worker-default-write',
    detail: '规则必须显式提示 profile:"worker" 省略 purpose 默认可写',
    re: /profile:"worker"[^\n]*默认可写/,
  },
  { rule: 'rules-advisor', detail: '规则必须涵盖借入进房当 advisor 免带话引导', re: /advisor/ },
  {
    rule: 'rules-worktree-auth',
    detail: '规则必须独立注明新建 worktree 先获授权（不得被工作树目录名掩盖）',
    re: /(?<![A-Za-z0-9-])worktree(?![A-Za-z0-9-])[^；，。\n]*(?:授权|允许|批准)|(?:授权|允许|批准)[^；，。\n]*(?<![A-Za-z0-9-])worktree(?![A-Za-z0-9-])/,
  },
  {
    rule: 'rules-blind-no-leak',
    detail: '规则必须明确未广播盲卷严禁宿主透出或跨窗剧透',
    re: /盲卷[^；，。\n]*(?:禁|严禁|不得)[^；，。\n]*(?:透出|泄露|剧透)/,
  },
  {
    rule: 'rules-blind-no-borrowed',
    detail: '规则必须明确借入持久席禁进盲审',
    re: /借入[^；，。\n]*(?:禁|严禁|不得)[^；，。\n]*盲审/,
  },
  { rule: 'rules-write-uncertain', detail: '规则必须涵盖写后不确定禁盲重投', re: /write_uncertain/ },
  {
    rule: 'rules-manual-stop-confirm',
    detail: '规则必须显式要求释放 unknown 前人工确认底层进程物理停稳',
    re: /人工确认底层进程物理停稳/,
  },
  { rule: 'rules-release-action', detail: '规则必须涵盖统一按 runId 释放占用', re: /action:"release"/ },
  {
    rule: 'rules-active-unknown',
    detail: '规则必须涵盖热刷/接管核 activeRuns 与 unknown',
    re: /activeRuns[^\n]*unknown|unknown[^\n]*activeRuns/,
  },
  {
    rule: 'rules-no-cross-window-worker',
    detail: '规则必须明确默认不跨窗续问/借入/退役他窗 workerId',
    re: /(?:不|禁|严禁|不得)跨窗[^\n]*(?:续问|借入|退役)/,
  },
  {
    rule: 'rules-conversation-id-cascade',
    detail: '规则必须涵盖禁覆写子窗 conversationId 与默认不级联',
    re: /conversationId[^\n]*默认不级联|默认不级联[^\n]*conversationId/,
  },
];

/** 校验双通道 AGENTS.md 独立通道标识替换与全部非服务端静默红线（防子串掩盖假绿）。 */
export function validateRulesAgentsGuards(
  nextRendered: string,
  releaseRendered: string,
): SurfaceViolation[] {
  const violations: SurfaceViolation[] = [
    ...validateDocIsolation({ label: 'plugin/rules/AGENTS.md(next)', content: nextRendered }),
    ...validateDocIsolation({ label: 'plugin/rules/AGENTS.md(release)', content: releaseRendered }),
  ];

  const nextChannelLine =
    nextRendered.split(/\r?\n/).find((line) => line.includes('PLUGIN_DATA')) ?? '';
  const releaseChannelLine =
    releaseRendered.split(/\r?\n/).find((line) => line.includes('PLUGIN_DATA')) ?? '';

  if (!nextRendered.includes('AGY Overseer (Next)')) {
    violations.push({ rule: 'rules-next-display-name', detail: 'next 通道缺少 AGY Overseer (Next)' });
  }
  if (!nextChannelLine) {
    violations.push({ rule: 'rules-next-plugin-data', detail: 'next 通道缺少 PLUGIN_DATA 标识' });
  }
  if (!STANDALONE_NEXT_MCP_RE.test(nextChannelLine)) {
    violations.push({
      rule: 'rules-next-mcp-id',
      detail: 'next 通道隔离行缺少独立 MCP 标识 overseer-next',
    });
  }
  if (!nextChannelLine.includes('agy-overseer-next-worktrees')) {
    violations.push({
      rule: 'rules-next-worktree-dir',
      detail: 'next 通道隔离行缺少 agy-overseer-next-worktrees',
    });
  }

  if (releaseRendered.includes('AGY Overseer (Next)')) {
    violations.push({ rule: 'rules-release-leak-display', detail: 'release 通道残留 AGY Overseer (Next)' });
  }
  if (releaseRendered.includes('overseer-next')) {
    violations.push({ rule: 'rules-release-leak-mcp', detail: 'release 通道残留 overseer-next' });
  }
  if (releaseRendered.includes('agy-overseer-next')) {
    violations.push({ rule: 'rules-release-leak-plugin', detail: 'release 通道残留 agy-overseer-next' });
  }
  if (!releaseRendered.includes('AGY Overseer')) {
    violations.push({ rule: 'rules-release-display-name', detail: 'release 通道缺少 AGY Overseer' });
  }
  if (!STANDALONE_RELEASE_MCP_RE.test(releaseChannelLine)) {
    violations.push({
      rule: 'rules-release-mcp-id',
      detail: 'release 通道隔离行缺少独立 MCP 标识 overseer',
    });
  }
  if (!releaseChannelLine.includes('agy-overseer-worktrees')) {
    violations.push({
      rule: 'rules-release-worktree-dir',
      detail: 'release 通道隔离行缺少 agy-overseer-worktrees',
    });
  }

  for (const check of RULES_SAFEGUARD_CHECKS) {
    if (!check.re.test(nextRendered)) {
      violations.push({ rule: check.rule, detail: check.detail });
    }
  }
  return violations;
}
