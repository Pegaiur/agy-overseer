// tests/architecture/spec-guard.test.ts — Concliude-Lite 轻量活体 Spec 与活动 Plan/Notes 守卫：
// 1. AGENTS.md「活体 Spec 索引」与 docs/specs/*.md 双向一致；
// 2. 活动 docs/plan-*.md 与 docs/plan-*-notes.md 的状态声明与配对关系合规；
// 3. docs/specs/*.md、AGENTS.md、docs/inbox.md 内反引号仓内路径与相对 Markdown 链接真实存在。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const AGENTS_PATH = path.join(REPO_ROOT, 'AGENTS.md');
const DOCS_DIR = path.join(REPO_ROOT, 'docs');
const SPECS_DIR = path.join(DOCS_DIR, 'specs');
const INBOX_REL_PATH = 'docs/inbox.md';

const ALLOWED_PLAN_STATUSES = new Set(['评审中', '施工中']);
const STATUS_LINE_RE = /^> 状态：(.*)$/;
const PLAN_NOTES_RE = /^docs\/plan-(.+)-notes\.md$/;
const PLAN_MAIN_RE = /^docs\/plan-(.+)\.md$/;

const REPO_DIR_PATH_PART =
  '(?:packages|scripts|tests|docs|plugin|\\.github)\\/[A-Za-z0-9._/-]+\\.(?:ts|tsx|mts|mjs|js|json|md|css|yml|yaml)';
const REPO_ROOT_FILE_PART =
  '(?:tsconfig(?:\\.[A-Za-z0-9_-]+)?\\.json|package\\.json|pnpm-(?:workspace|lock)\\.yaml|(?:AGENTS|CONTRIBUTING|README(?:\\.zh-CN)?|INSTALL|CHANGELOG|SECURITY)\\.md)';
const LOCAL_PATH_RE = new RegExp(
  `^(?:${REPO_DIR_PATH_PART}|${REPO_ROOT_FILE_PART})(?:(?:#|:\\d)[^\\s\`]*)?$`,
);
const SKIP_LINK_SCHEME_RE = /^(?:https?:\/\/|mailto:|file:\/\/)/i;
const PLACEHOLDER_RE = /[*<>]|\.\.\./;

const MARKER_WORD = '(?:拟新增|拟建|目标|示例|已删|历史)';
// 前缀标注仅修饰紧随其后的目标；后缀标注仅匹配显式括号/引号包裹的独立词，防止「目标：」同时豁免前后两项
const PREFIX_EXEMPT_RE = new RegExp(`(?:${MARKER_WORD})[：: \\t（(]*$`);
const SUFFIX_EXEMPT_RE = new RegExp(
  `^[ \\t]*(?:（${MARKER_WORD}）|\\(${MARKER_WORD}\\)|「${MARKER_WORD}」|『${MARKER_WORD}』|已删(?=[，。；;,、]|$))`,
);

interface ProseLine {
  readonly lineNumber: number;
  readonly text: string;
}

interface InlineToken {
  readonly kind: 'code' | 'link';
  readonly start: number;
  readonly end: number;
  readonly value: string;
}

interface ReferenceViolation {
  readonly file: string;
  readonly line: number;
  readonly kind: 'backtick-path' | 'markdown-link';
  readonly raw: string;
  readonly resolved: string;
}

function listSpecFiles(): string[] {
  if (!fs.existsSync(SPECS_DIR)) return [];
  return fs
    .readdirSync(SPECS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => `docs/specs/${entry.name}`)
    .sort();
}

function listActivePlanFiles(): Map<string, string> {
  const files = new Map<string, string>();
  if (!fs.existsSync(DOCS_DIR)) return files;
  const entries = fs
    .readdirSync(DOCS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.startsWith('plan-') && entry.name.endsWith('.md'))
    .map((entry) => entry.name)
    .sort();
  for (const name of entries) {
    const relPath = `docs/${name}`;
    files.set(relPath, fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8'));
  }
  return files;
}

function extractIndexedSpecs(agentsMarkdown: string): string[] {
  const sectionMatch = /^## 活体 Spec 索引\r?\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(agentsMarkdown);
  assert.ok(sectionMatch, 'AGENTS.md 缺少「## 活体 Spec 索引」章节。');

  const section = sectionMatch[1];
  const indexed = new Set<string>();
  for (const line of section.split(/\r?\n/)) {
    if (!line.trimStart().startsWith('|')) continue;
    for (const match of line.matchAll(/docs\/specs\/[A-Za-z0-9][A-Za-z0-9._-]*\.md/g)) {
      indexed.add(match[0]);
    }
  }
  return [...indexed].sort();
}

/** 逐行剥离 fenced code block（保留真实 1-based 行号，兼容 ``` 与 ~~~）。 */
function extractProseLines(markdown: string): ProseLine[] {
  const result: ProseLine[] = [];
  const rawLines = markdown.split(/\r?\n/);
  let activeFence: { readonly char: string; readonly length: number } | null = null;

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const rest = fenceMatch[2];
      if (!activeFence) {
        activeFence = { char: marker[0], length: marker.length };
        continue;
      }
      if (marker[0] === activeFence.char && marker.length >= activeFence.length && rest.trim() === '') {
        activeFence = null;
        continue;
      }
    }
    if (!activeFence) {
      result.push({ lineNumber: i + 1, text: line });
    }
  }
  return result;
}

/** 单遍扫描单行内的反引号代码段与 Markdown 链接，避免二者相互干扰。 */
function scanInlineTokens(line: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  let i = 0;

  while (i < line.length) {
    if (line[i] === '\\' && i + 1 < line.length) {
      i += 2;
      continue;
    }

    if (line[i] === '`') {
      let tickEnd = i;
      while (tickEnd < line.length && line[tickEnd] === '`') tickEnd += 1;
      const tickLen = tickEnd - i;
      let search = tickEnd;
      let closeStart = -1;
      while (search < line.length) {
        if (line[search] === '`') {
          let runEnd = search;
          while (runEnd < line.length && line[runEnd] === '`') runEnd += 1;
          if (runEnd - search === tickLen) {
            closeStart = search;
            break;
          }
          search = runEnd;
          continue;
        }
        search += 1;
      }
      if (closeStart !== -1) {
        tokens.push({
          kind: 'code',
          start: i,
          end: closeStart + tickLen,
          value: line.slice(tickEnd, closeStart),
        });
        i = closeStart + tickLen;
        continue;
      }
      i = tickEnd;
      continue;
    }

    if (line[i] === '[') {
      let j = i + 1;
      let bracketDepth = 1;
      while (j < line.length && bracketDepth > 0) {
        if (line[j] === '\\' && j + 1 < line.length) {
          j += 2;
          continue;
        }
        if (line[j] === '[') bracketDepth += 1;
        else if (line[j] === ']') bracketDepth -= 1;
        j += 1;
      }
      if (bracketDepth === 0 && line[j] === '(') {
        let k = j + 1;
        let parenDepth = 1;
        while (k < line.length && parenDepth > 0) {
          if (line[k] === '\\' && k + 1 < line.length) {
            k += 2;
            continue;
          }
          if (line[k] === '(') parenDepth += 1;
          else if (line[k] === ')') parenDepth -= 1;
          k += 1;
        }
        if (parenDepth === 0) {
          tokens.push({
            kind: 'link',
            start: i,
            end: k,
            value: line.slice(j + 1, k - 1),
          });
          i = k;
          continue;
        }
      }
    }

    i += 1;
  }

  return tokens;
}

/** 仅依据紧邻单个目标前后的拟议/历史标注判定豁免，绝不整行跳过。 */
function isLocallyExempt(line: string, start: number, end: number): boolean {
  const before = line.slice(Math.max(0, start - 24), start);
  const after = line.slice(end, Math.min(line.length, end + 32));
  return PREFIX_EXEMPT_RE.test(before) || SUFFIX_EXEMPT_RE.test(after);
}

function normalizeLinkDestination(rawDestination: string): string {
  const trimmed = rawDestination.trim();
  if (trimmed === '') return '';
  if (trimmed.startsWith('<')) {
    const closeIdx = trimmed.indexOf('>');
    if (closeIdx > 1) return trimmed.slice(1, closeIdx).trim();
  }
  const spaceIdx = trimmed.search(/[ \t]/);
  return spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
}

/** 纯内存校验 docs/ 根目录活动 Plan 与 Notes 的命名、唯一状态行与配对规则。 */
function validateActivePlansAndNotes(planFiles: ReadonlyMap<string, string>): string[] {
  const errors: string[] = [];
  const mainPlans = new Map<string, string>();
  const notesPlans = new Map<string, string>();

  for (const relPath of [...planFiles.keys()].sort()) {
    const notesMatch = PLAN_NOTES_RE.exec(relPath);
    if (notesMatch) {
      notesPlans.set(notesMatch[1], relPath);
      continue;
    }
    const mainMatch = PLAN_MAIN_RE.exec(relPath);
    if (mainMatch) {
      mainPlans.set(mainMatch[1], relPath);
    }
  }

  for (const [topic, notesPath] of notesPlans.entries()) {
    if (topic.endsWith('-notes')) {
      errors.push(`${notesPath}: topic 不得以 -notes 结尾。`);
    }
    if (!mainPlans.has(topic)) {
      errors.push(`${notesPath}: 存在孤立 Notes，缺少对应主 Plan docs/plan-${topic}.md。`);
    }
  }

  for (const [topic, planPath] of mainPlans.entries()) {
    const content = planFiles.get(planPath) ?? '';
    const statuses: string[] = [];
    for (const { text } of extractProseLines(content)) {
      const match = STATUS_LINE_RE.exec(text.trimEnd());
      if (match) {
        statuses.push(match[1].trim());
      }
    }

    if (statuses.length === 0) {
      errors.push(`${planPath}: 缺少整行状态声明（仅允许「> 状态：评审中」或「> 状态：施工中」）。`);
      continue;
    }
    if (statuses.length > 1) {
      errors.push(`${planPath}: 存在重复状态声明（${statuses.length} 处：${statuses.join(' / ')}）。`);
      continue;
    }

    const status = statuses[0];
    if (!ALLOWED_PLAN_STATUSES.has(status)) {
      errors.push(`${planPath}: 非法状态声明「> 状态：${status}」（仅允许「评审中」或「施工中」）。`);
      continue;
    }

    if (status === '施工中' && !notesPlans.has(topic)) {
      errors.push(`${planPath}: 状态为「施工中」，缺少配对笔记 docs/plan-${topic}-notes.md。`);
    }
  }

  return errors;
}

/** 纯内存校验文档集合内的反引号仓内路径（按仓根）与相对 Markdown 链接（按来源目录）。 */
function validateDocReferences(
  files: ReadonlyMap<string, string>,
  exists: (relPath: string) => boolean,
): ReferenceViolation[] {
  const violations: ReferenceViolation[] = [];

  for (const [relFile, content] of [...files.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const sourceDir = path.posix.dirname(relFile);

    for (const { lineNumber, text } of extractProseLines(content)) {
      for (const token of scanInlineTokens(text)) {
        if (token.kind === 'code') {
          const raw = token.value.trim();
          if (!LOCAL_PATH_RE.test(raw)) continue;
          if (PLACEHOLDER_RE.test(raw)) continue;
          if (isLocallyExempt(text, token.start, token.end)) continue;

          const resolved = raw.replace(/(?:#.*|:\d.*)$/, '');
          if (!exists(resolved)) {
            violations.push({
              file: relFile,
              line: lineNumber,
              kind: 'backtick-path',
              raw,
              resolved,
            });
          }
          continue;
        }

        const rawDest = normalizeLinkDestination(token.value);
        if (rawDest === '' || rawDest.startsWith('#') || SKIP_LINK_SCHEME_RE.test(rawDest)) {
          continue;
        }
        const withoutQueryOrAnchor = rawDest.replace(/[?#].*$/, '');
        if (withoutQueryOrAnchor === '' || PLACEHOLDER_RE.test(withoutQueryOrAnchor)) {
          continue;
        }
        if (isLocallyExempt(text, token.start, token.end)) continue;

        const normalized = path.posix.normalize(path.posix.join(sourceDir, withoutQueryOrAnchor));
        const lookupPath = normalized === '/' ? normalized : normalized.replace(/\/+$/, '');
        const valid =
          !lookupPath.startsWith('../') &&
          lookupPath !== '..' &&
          !path.posix.isAbsolute(lookupPath) &&
          exists(lookupPath);

        if (!valid) {
          violations.push({
            file: relFile,
            line: lineNumber,
            kind: 'markdown-link',
            raw: rawDest,
            resolved: normalized,
          });
        }
      }
    }
  }

  return violations;
}

function repoPathExists(relPath: string): boolean {
  return fs.existsSync(path.join(REPO_ROOT, relPath));
}

function formatRefViolations(violations: readonly ReferenceViolation[]): string {
  return violations
    .map((v) => `${v.file}:${v.line} [${v.kind}] ${v.raw} -> ${v.resolved}`)
    .join('\n- ');
}

test('AGENTS.md 活体 Spec 索引与 docs/specs/*.md 双向一致', () => {
  const agentsText = fs.readFileSync(AGENTS_PATH, 'utf8');
  const indexed = extractIndexedSpecs(agentsText);
  const actual = listSpecFiles();
  assert.deepEqual(
    indexed,
    actual,
    `AGENTS.md 索引 [${indexed.join(', ')}] 与 docs/specs/*.md [${actual.join(', ')}] 不一致。`,
  );
});

test('活动 docs/plan-*.md 与配对 notes 状态及配对关系合规', () => {
  const errors = validateActivePlansAndNotes(listActivePlanFiles());
  assert.deepEqual(errors, [], `活动 Plan/Notes 守卫失败：\n- ${errors.join('\n- ')}`);
});

test('docs/specs/*.md、AGENTS.md 与 docs/inbox.md 中路径与相对链接均真实存在', () => {
  const docs = new Map<string, string>();
  docs.set('AGENTS.md', fs.readFileSync(AGENTS_PATH, 'utf8'));
  const inboxAbs = path.join(REPO_ROOT, INBOX_REL_PATH);
  assert.ok(fs.existsSync(inboxAbs), '缺少 docs/inbox.md。');
  docs.set(INBOX_REL_PATH, fs.readFileSync(inboxAbs, 'utf8'));
  for (const relSpec of listSpecFiles()) {
    docs.set(relSpec, fs.readFileSync(path.join(REPO_ROOT, relSpec), 'utf8'));
  }

  const violations = validateDocReferences(docs, repoPathExists);
  assert.deepEqual(
    violations,
    [],
    `文档路径或相对链接存在失效引用：\n- ${formatRefViolations(violations)}`,
  );
});

test('负向自检：活动 Plan/Notes 状态与配对守卫准确拦截异常并放行合法情形', () => {
  // 缺失状态行
  assert.equal(
    validateActivePlansAndNotes(new Map([['docs/plan-alpha.md', '# plan-alpha\n']])).length,
    1,
  );
  // 重复状态行
  assert.equal(
    validateActivePlansAndNotes(
      new Map([['docs/plan-alpha.md', '# plan-alpha\n> 状态：评审中\n> 状态：施工中\n']]),
    ).length,
    1,
  );
  // 非法状态（如「已完成」）
  assert.equal(
    validateActivePlansAndNotes(
      new Map([['docs/plan-alpha.md', '# plan-alpha\n> 状态：已完成\n']]),
    ).length,
    1,
  );
  // 施工中缺配对 notes
  assert.equal(
    validateActivePlansAndNotes(
      new Map([['docs/plan-alpha.md', '# plan-alpha\n> 状态：施工中\n']]),
    ).length,
    1,
  );
  // 评审中无 notes 放行（允许存在未勾选 checkbox 与数字标题，不要求 frontmatter）
  assert.deepEqual(
    validateActivePlansAndNotes(
      new Map([
        ['docs/plan-alpha.md', '# plan-alpha\n> 状态：评审中\n## 1. 任务\n- [ ] 待办项\n'],
      ]),
    ),
    [],
  );
  // 施工中且有配对 notes 放行
  assert.deepEqual(
    validateActivePlansAndNotes(
      new Map([
        ['docs/plan-alpha.md', '# plan-alpha\n> 状态：施工中\n'],
        ['docs/plan-alpha-notes.md', '# notes\n## 待跟进\n'],
      ]),
    ),
    [],
  );
  // 孤立 notes
  assert.equal(
    validateActivePlansAndNotes(
      new Map([['docs/plan-orphan-notes.md', '# orphan\n']]),
    ).length,
    1,
  );
  // topic 以 -notes 结尾的双层 notes
  assert.ok(
    validateActivePlansAndNotes(
      new Map([['docs/plan-foo-notes-notes.md', '# bad\n']]),
    ).some((msg) => msg.includes('-notes')),
  );
});

test('负向自检：路径与相对链接守卫拦截失效引用，拟议/历史标注仅豁免紧邻单个目标', () => {
  const existing = new Set([
    'docs/specs',
    'docs/specs/real.md',
    'docs/inbox.md',
    'packages/ui/src/board.css',
    'plugin/plugin.json',
    'tsconfig.node.json',
  ]);
  const exists = (relPath: string): boolean => existing.has(relPath);

  const syntheticDocs = new Map<string, string>([
    [
      'AGENTS.md',
      [
        '合法目录 [specs](docs/specs/) 与合法样式 `packages/ui/src/board.css` 与外链 [x](https://example.com) 与 [m](mailto:a@b.c) 与 [f](file:///x) 与 [a](#sec)。',
        '合法仓内配置 `plugin/plugin.json`、`tsconfig.node.json` 与裸文件名 `plugin.json`、`workers.json`、`board.html`、`report.md`、`rules/AGENTS.md`、`runtime/run-mcp.mjs`、`dist/board.html`。',
        '失效仓内配置 `plugin/missing.json` 与 `tsconfig.missing.json` 必须拦截。',
        '```markdown',
        '代码块内失效引用 `docs/fake-in-fence.md` 与 [fake](docs/nope.md) 必须跳过。',
        '```',
        '失效反引号 `packages/missing/src/index.ts#sym` 与失效行号 `tests/missing.ts:12`。',
        '拟新增 `docs/new-only.md`，同行真实失效 `docs/real-missing.md` 不得漏检。',
        '目标：[拟建文件](docs/proposed.md) 与 [真实坏链](docs/specs/missing.md?v=1#top)。',
        '依据 [现行说明](missing.md) 目标：[草案](future.md)。',
        '[旧稿](old.md)已删，见 [现行说明](missing2.md)。',
        '`docs/old-file.md`（已删）以及 `docs/still-missing.md`；示例：`docs/demo.md`，见 [bad](docs/broken.md)。',
        '历史 `docs/removed.md` 与占位 `docs/plan-<topic>.md` / `docs/specs/*.md` / [p](docs/.../x.md)。',
      ].join('\n'),
    ],
    [
      'docs/specs/sub.md',
      [
        '同级 [real](real.md) 与上级 [inbox](../inbox.md) 合法；越界 [escape](../../../outside.md) 必须拦截。',
      ].join('\n'),
    ],
  ]);

  const violations = validateDocReferences(syntheticDocs, exists);
  const resolvedSet = violations.map((v) => v.resolved).sort();
  assert.deepEqual(resolvedSet, [
    '../outside.md',
    'docs/broken.md',
    'docs/real-missing.md',
    'docs/specs/missing.md',
    'docs/still-missing.md',
    'missing.md',
    'missing2.md',
    'packages/missing/src/index.ts',
    'plugin/missing.json',
    'tests/missing.ts',
    'tsconfig.missing.json',
  ]);
});
