// tests/architecture/spec-guard.test.ts — Concliude-Lite 轻量活体 Spec 守卫：
// 1. AGENTS.md「活体 Spec 索引」与 docs/specs/*.md 双向一致；
// 2. docs/specs/*.md 内引用的仓内代码/测试/文档路径真实存在。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const AGENTS_PATH = path.join(REPO_ROOT, 'AGENTS.md');
const SPECS_DIR = path.join(REPO_ROOT, 'docs', 'specs');

function listSpecFiles(): string[] {
  if (!fs.existsSync(SPECS_DIR)) return [];
  return fs
    .readdirSync(SPECS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => `docs/specs/${entry.name}`)
    .sort();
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

function stripFencedCodeBlocks(markdown: string): string {
  return markdown.replace(/^```[\s\S]*?^```[ \t]*$/gm, '');
}

const LOCAL_PATH_RE =
  /^(?:packages|scripts|tests|docs)\/[A-Za-z0-9._/-]+\.(?:ts|mts|mjs|js|json|md)(?:(?:#|:\d)[^\s`]*)?$/;

function extractLocalPathRefs(markdown: string): string[] {
  const prose = stripFencedCodeBlocks(markdown);
  const refs = new Set<string>();
  for (const match of prose.matchAll(/`([^`\r\n]+)`/g)) {
    const token = match[1].trim();
    if (!LOCAL_PATH_RE.test(token)) continue;
    if (token.includes('*') || token.includes('<') || token.includes('>') || token.includes('...')) {
      continue;
    }
    const cleanRelPath = token.replace(/(?:#.*|:\d.*)$/, '');
    refs.add(cleanRelPath);
  }
  return [...refs].sort();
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

test('docs/specs/*.md 中反引号引用的仓内路径均真实存在', () => {
  const missing: string[] = [];
  for (const relSpec of listSpecFiles()) {
    const content = fs.readFileSync(path.join(REPO_ROOT, relSpec), 'utf8');
    for (const refPath of extractLocalPathRefs(content)) {
      if (!fs.existsSync(path.join(REPO_ROOT, refPath))) {
        missing.push(`${relSpec} -> ${refPath}`);
      }
    }
  }
  assert.deepEqual(missing, [], `活体 Spec 存在失效路径引用：\n- ${missing.join('\n- ')}`);
});
