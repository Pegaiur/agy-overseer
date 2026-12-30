// tests/support/plugin-surface-doc-guards.ts — 发行包文档观测统计、路径泄漏扫描与 AGENTS.md 独立防线守卫辅助（零 test 导入）

export interface SurfaceViolation {
  readonly rule: string;
  readonly detail: string;
}

export const FORBIDDEN_INTERNAL_PATH_PATTERNS: readonly { readonly label: string; readonly re: RegExp }[] = [
  { label: 'docs/specs/', re: /docs[/\\]specs[/\\]/i },
  { label: 'docs/plan-', re: /docs[/\\]plan-/i },
  { label: 'packages/', re: /(?<![A-Za-z0-9_-])packages[/\\]/i },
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
    re: /组织(?:关系|归属)[^\n]*(?:不授|非)[^\n]*写锁[^\n]*接管[^\n]*释放[^\n]*强停/,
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

const FENCE_OPEN_RE = /^((?:[ \t]*>[ \t]?)*)[ \t]*(`{3,}|~{3,})/;
const RELATIVE_MD_TARGET_RE = /^\(\.\/([^)#?\s]+\.md)(?:[#?][^)\s]*)?(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/;

function countQuoteDepth(prefix: string): number {
  let count = 0;
  for (const ch of prefix) {
    if (ch === '>') count += 1;
  }
  return count;
}

/** 提取真实 Markdown 正文中的同级 ./xxx.md 链接目标（跳过围栏/嵌套引用围栏、HTML 注释与单/跨行代码跨度，同时保留链接文字内行内代码与可选标题）。 */
export function extractRelativeMdLinks(content: string): string[] {
  const targets: string[] = [];
  const lines = content.split(/\r?\n/);
  let fenceChar = '';
  let fenceLen = 0;
  let fenceQuoteDepth = 0;
  const visibleLines: string[] = [];

  for (const rawLine of lines) {
    const fenceMatch = rawLine.match(FENCE_OPEN_RE);
    if (fenceChar) {
      const closeRe = new RegExp(`^((?:[ \\t]*>[ \\t]?)*)[ \\t]*${fenceChar}{${fenceLen},}[ \\t]*$`);
      const closeMatch = rawLine.match(closeRe);
      if (closeMatch && countQuoteDepth(closeMatch[1]!) <= fenceQuoteDepth) {
        fenceChar = '';
        fenceLen = 0;
        fenceQuoteDepth = 0;
      }
      visibleLines.push('');
      continue;
    }
    if (fenceMatch) {
      const quotePrefix = fenceMatch[1]!;
      const marker = fenceMatch[2]!;
      const rest = rawLine.slice(fenceMatch[0].length);
      if (marker[0] !== '`' || !rest.includes('`')) {
        fenceChar = marker[0]!;
        fenceLen = marker.length;
        fenceQuoteDepth = countQuoteDepth(quotePrefix);
        visibleLines.push('');
        continue;
      }
    }
    visibleLines.push(rawLine);
  }

  const text = visibleLines.join('\n');
  let i = 0;
  while (i < text.length) {
    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4);
      if (end === -1) break;
      i = end + 3;
      continue;
    }
    if (text[i] === '`') {
      let tickLen = 1;
      while (text[i + tickLen] === '`') tickLen += 1;
      const closing = text.indexOf('`'.repeat(tickLen), i + tickLen);
      i = closing === -1 ? i + tickLen : closing + tickLen;
      continue;
    }
    if (text[i] === '[' && text[i - 1] !== '!') {
      let j = i + 1;
      let foundClose = -1;
      while (j < text.length && text[j] !== '\n') {
        if (text[j] === '\\') {
          j += 2;
          continue;
        }
        if (text[j] === '`') {
          let tickLen = 1;
          while (text[j + tickLen] === '`') tickLen += 1;
          const closing = text.indexOf('`'.repeat(tickLen), j + tickLen);
          j = closing === -1 ? j + tickLen : closing + tickLen;
          continue;
        }
        if (text[j] === ']') {
          foundClose = j;
          break;
        }
        j += 1;
      }
      if (foundClose > i + 1) {
        const targetMatch = text.slice(foundClose + 1).match(RELATIVE_MD_TARGET_RE);
        if (targetMatch) {
          targets.push(targetMatch[1]!);
          i = foundClose + 1 + targetMatch[0].length;
          continue;
        }
      }
    }
    i += 1;
  }
  return targets;
}

/** 校验全目录 Skill 文档登记闭合、每篇同级相对链接有效性（状态机剥离代码/注释）与主入口全专题可达性。 */
export function validateSkillRelativeLinksAndReachability(params: {
  readonly docContents: ReadonlyMap<string, string>;
  readonly skillBundleFiles: readonly string[];
  readonly referenceFiles: readonly string[];
  readonly releaseBundleFiles: readonly string[];
  readonly existsOnDisk: (relBundlePath: string) => boolean;
}): SurfaceViolation[] {
  const violations: SurfaceViolation[] = [];
  const bundleSet = new Set<string>(params.releaseBundleFiles);
  const skillBundleSet = new Set<string>(params.skillBundleFiles);
  const entryLinkedRelPaths = new Set<string>();

  for (const [relPath, rawContent] of params.docContents.entries()) {
    if (!skillBundleSet.has(relPath)) {
      violations.push({
        rule: 'skill-unregistered-doc',
        detail: `磁盘存在未登记到 SKILL_BUNDLE_FILES 的同级文档：plugin/${relPath}`,
      });
    }
    for (const fileName of extractRelativeMdLinks(rawContent)) {
      const targetRelPath = `skills/overseer/${fileName}`;
      if (relPath === 'skills/overseer/SKILL.md') {
        entryLinkedRelPaths.add(targetRelPath);
      }
      if (!params.existsOnDisk(targetRelPath)) {
        violations.push({
          rule: 'skill-broken-link',
          detail: `plugin/${relPath} 引用的同级相对链接不存在：./${fileName}`,
        });
      }
      if (!bundleSet.has(targetRelPath)) {
        violations.push({
          rule: 'skill-link-not-bundled',
          detail: `plugin/${relPath} 引用的同级文档未列入 RELEASE_BUNDLE_FILES：${targetRelPath}`,
        });
      }
    }
  }

  for (const refPath of params.referenceFiles) {
    if (!entryLinkedRelPaths.has(refPath)) {
      violations.push({
        rule: 'skill-unreachable-topic',
        detail: `同级专题文档未被 SKILL.md 真实 Markdown 链接索引引用：${refPath}`,
      });
    }
  }
  return violations;
}

const LAYERED_SKILL_SNIPPETS: readonly {
  readonly relPath: string;
  readonly items: readonly { readonly label: string; readonly token: string }[];
}[] = [
  {
    relPath: 'skills/overseer/SKILL.md',
    items: [
      { label: 'L0 协作意图速查', token: '协作意图' },
      { label: '持久探索 keep:true', token: 'keep:true' },
      { label: '运行期 workerId', token: 'workerId' },
      { label: '持久退役 retire', token: 'action:"retire"' },
      { label: '统一释放 release', token: 'action:"release"' },
      { label: 'unknown 人工确认物理停稳', token: '人工确认底层进程物理停稳' },
      { label: 'workers 视图', token: 'view:"workers"' },
      { label: '轮转策略 round_robin', token: 'policy:"round_robin"' },
      { label: '写审闭环 verify_loop', token: 'policy:"verify_loop"' },
      { label: '顾问席角色', token: 'advisor' },
      { label: '同伴问询', token: 'ask_peer' },
      { label: '跨案 sources[]', token: 'sources[]' },
      { label: '上游交接 sourceRunId', token: 'sourceRunId' },
      { label: '上游模式 sourceMode', token: 'sourceMode' },
      { label: '图片能力感知', token: 'imagePaths' },
      { label: '未附图片诚实说明', token: '[未附图片附件说明]' },
      { label: '目标业务仓 projectPath', token: 'projectPath' },
      { label: '区分历史登记项目', token: '历史登记项目列表' },
      { label: '兄弟会话归属边界', token: 'conversationId' },
      { label: '首审反馈模板', token: '【仅评审席首次评审适用】' },
      { label: '盲审未公开轻提示边界', token: 'blindReviewPending:false' },
      { label: '动态增席 addMembers', token: 'addMembers' },
      { label: '动态移席 removeMembers', token: 'removeMembers' },
      { label: '非 round_robin 提问授权 canAsk', token: '显式配 `canAsk`' },
    ],
  },
  {
    relPath: 'skills/overseer/multi-window.md',
    items: [
      { label: '同仓兄弟会话线索', token: 'conflictingCaseIds' },
      { label: '共享 Sidecar 活跃预检', token: 'includeActivity:true' },
      { label: '盲审未公开轻提示边界', token: 'blindReviewPending:false' },
      { label: '盲审 gather 引用 post', token: 'refPostId' },
      { label: '盲审 gather 回复清单', token: 'replyPostIds' },
      { label: '盲审防剧透排除 ask_gather', token: 'ask_gather' },
      { label: '换窗接棒 S1→S2', token: 'S1→S2' },
      { label: '迟到裁决 expectedRevision', token: 'expectedRevision' },
    ],
  },
  {
    relPath: 'skills/overseer/ops-and-params.md',
    items: [
      { label: '共享 Sidecar 活跃预检', token: 'includeActivity:true' },
      { label: '活跃运行清零核验', token: 'activeRuns===0' },
      { label: '未解决 unknown 核验', token: 'isUnresolvedUnknown' },
      { label: '旧版回退扫描拒绝警示', token: 'target_unknown_entries' },
      { label: 'BUSY 溯源', token: 'conflictingCaseIds' },
      { label: '写后不确定核实', token: 'write_uncertain' },
      { label: 'unknown 跳过停稳说明', token: '会跳过未解决 `unknown`' },
      { label: 'unknown 人工确认物理停稳', token: '人工确认底层进程物理停稳' },
      { label: 'release 直接调用签名', token: 'overseer_dispatch({ action:"release", requestId, runId' },
      { label: 'Codex 持久开关限制', token: '纯 ACP 不可传 `ephemeral`' },
      { label: '纯变更 step 同步返回', token: 'executed:false' },
      { label: '动态增席 addMembers', token: 'addMembers' },
      { label: '动态移席 removeMembers', token: 'removeMembers' },
    ],
  },
];

/** 按归属文档分层校验主入口与各专题文档的核心能力要点与隔离红线。 */
export function validateLayeredSkillDocs(
  docContents: ReadonlyMap<string, string>,
): SurfaceViolation[] {
  const violations: SurfaceViolation[] = [];
  for (const [relPath, content] of docContents.entries()) {
    violations.push(...validateDocIsolation({ label: `plugin/${relPath}`, content }));
  }
  for (const group of LAYERED_SKILL_SNIPPETS) {
    const content = docContents.get(group.relPath);
    if (content === undefined) {
      violations.push({
        rule: 'skill-missing-doc',
        detail: `缺少归属 Skill 文档：plugin/${group.relPath}`,
      });
      continue;
    }
    for (const item of group.items) {
      if (!content.includes(item.token)) {
        violations.push({
          rule: 'skill-missing-topic-point',
          detail: `plugin/${group.relPath} 缺少关键能力要点【${item.label}】：${item.token}`,
        });
      }
    }
  }
  return violations;
}
