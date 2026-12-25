// tests/unit/ui/markdown-ast.test.ts — 零外部依赖有界安全 Markdown AST 解析器单测（纳入 test:portable）

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isSafeMarkdownHref,
  parseMarkdownAst,
} from '../../../packages/ui/src/markdown-ast.ts';

test('parseMarkdownAst 支持标题 h1-h6、段落、列表、GFM 任务列表、引用、水平线与围栏代码块', () => {
  const md = [
    '# H1 标题',
    '###### H6 标题',
    '',
    '普通段落包含 **加粗**、*斜体*、~~删除线~~ 与 `inlineCode()`。',
    '',
    '---',
    '',
    '> 引用内容含 **重点**',
    '',
    '- [x] 已完成任务',
    '- [ ] 未完成任务',
    '- 普通无序项',
    '',
    '2. 第二项',
    '3. 第三项',
    '',
    '```ts',
    'const x: number = 1;',
    '```',
  ].join('\n');

  const doc = parseMarkdownAst(md);
  assert.equal(doc.truncated, false);
  assert.equal(doc.reason, null);
  assert.equal(doc.fallbackText, null);

  assert.equal(doc.blocks[0]?.kind, 'heading');
  assert.equal(doc.blocks[0]?.kind === 'heading' ? doc.blocks[0].level : 0, 1);
  assert.equal(doc.blocks[1]?.kind, 'heading');
  assert.equal(doc.blocks[1]?.kind === 'heading' ? doc.blocks[1].level : 0, 6);

  const para = doc.blocks[2];
  assert.equal(para?.kind, 'paragraph');
  if (para?.kind === 'paragraph') {
    const kinds = para.children.map((n) => n.kind);
    assert.ok(kinds.includes('strong'));
    assert.ok(kinds.includes('em'));
    assert.ok(kinds.includes('del'));
    assert.ok(kinds.includes('code'));
  }

  assert.equal(doc.blocks[3]?.kind, 'hr');
  assert.equal(doc.blocks[4]?.kind, 'blockquote');

  const ul = doc.blocks[5];
  assert.equal(ul?.kind, 'list');
  if (ul?.kind === 'list') {
    assert.equal(ul.ordered, false);
    assert.equal(ul.items.length, 3);
    assert.equal(ul.items[0]?.checked, true);
    assert.equal(ul.items[1]?.checked, false);
    assert.equal(ul.items[2]?.checked, null);
  }

  const ol = doc.blocks[6];
  assert.equal(ol?.kind, 'list');
  if (ol?.kind === 'list') {
    assert.equal(ol.ordered, true);
    assert.equal(ol.start, 2);
    assert.equal(ol.items.length, 2);
  }

  const code = doc.blocks[7];
  assert.equal(code?.kind, 'code_block');
  if (code?.kind === 'code_block') {
    assert.equal(code.lang, 'ts');
    assert.equal(code.code, 'const x: number = 1;');
  }
});

test('parseMarkdownAst 支持 GFM 表格（表头/对齐/行/转义管道符与行内格式）', () => {
  const md = [
    '| 模块 | 状态 | 体积 |',
    '| :--- | :---: | ---: |',
    '| `board.html` | **PASS** | 680 KiB |',
    '| a \\| b | OK | 12 KiB |',
  ].join('\n');

  const doc = parseMarkdownAst(md);
  assert.equal(doc.truncated, false);
  assert.equal(doc.blocks.length, 1);

  const table = doc.blocks[0];
  assert.equal(table?.kind, 'table');
  if (table?.kind === 'table') {
    assert.deepEqual(table.alignments, ['left', 'center', 'right']);
    assert.equal(table.header.length, 3);
    assert.equal(table.rows.length, 2);
    assert.equal(table.rows[0]?.[0]?.[0]?.kind, 'code');
    assert.equal(table.rows[0]?.[1]?.[0]?.kind, 'strong');
    assert.deepEqual(table.rows[1]?.[0], [{ kind: 'text', text: 'a | b' }]);
  }
});

test('链接协议白名单仅放行 https:// / http:// / mailto:，拒绝 javascript:/data:/vbscript: 并降级纯文本', () => {
  assert.equal(isSafeMarkdownHref('https://example.com/a'), true);
  assert.equal(isSafeMarkdownHref('http://example.com/b'), true);
  assert.equal(isSafeMarkdownHref('mailto:dev@example.com'), true);

  for (const bad of [
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    'java\tscript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'mailto:',
    '',
  ]) {
    assert.equal(isSafeMarkdownHref(bad), false, `危险协议必须被拒绝：${bad}`);
  }

  const doc = parseMarkdownAst(
    '[ok](https://example.com) [mail](mailto:a@b.com) [xss](javascript:alert(1)) [d](data:text/html,x) [vb](vbscript:1)',
  );
  assert.equal(doc.truncated, false);
  const para = doc.blocks[0];
  assert.equal(para?.kind, 'paragraph');
  if (para?.kind === 'paragraph') {
    const links = para.children.filter((n) => n.kind === 'link');
    assert.equal(links.length, 2);
    assert.equal(links[0]?.kind === 'link' ? links[0].href : '', 'https://example.com');
    assert.equal(links[1]?.kind === 'link' ? links[1].href : '', 'mailto:a@b.com');
    const serialized = JSON.stringify(para.children);
    assert.equal(serialized.includes('javascript:'), false);
    assert.equal(serialized.includes('data:text/html'), false);
    assert.equal(serialized.includes('vbscript:'), false);
  }
});

test('超出字符上限或 AST 节点上限时安全降级纯文本并标记 truncated=true', () => {
  const longText = 'A'.repeat(200);
  const charTrunc = parseMarkdownAst(longText, { maxChars: 100 });
  assert.equal(charTrunc.truncated, true);
  assert.equal(charTrunc.reason, 'char_limit');
  assert.deepEqual(charTrunc.blocks, []);
  assert.equal(charTrunc.fallbackText, longText);

  const manyLines = Array.from({ length: 40 }, (_, i) => `- item **${i}**`).join('\n');
  const nodeTrunc = parseMarkdownAst(manyLines, { maxNodes: 15 });
  assert.equal(nodeTrunc.truncated, true);
  assert.equal(nodeTrunc.reason, 'node_limit');
  assert.deepEqual(nodeTrunc.blocks, []);
  assert.equal(nodeTrunc.fallbackText, manyLines);
});

test('100 列 x 100 行稀疏空单元格表格严格计入节点预算并触发 2000 节点上限降级', () => {
  const cols = 100;
  const rows = 100;
  const header = `|${Array.from({ length: cols }, () => '').join('|')}|`;
  const sep = `|${Array.from({ length: cols }, () => '-').join('|')}|`;
  const bodyRow = `|${Array.from({ length: cols }, () => '').join('|')}|`;
  const sparseTable = [header, sep, ...Array.from({ length: rows }, () => bodyRow)].join('\n');

  const doc = parseMarkdownAst(sparseTable);
  assert.equal(doc.truncated, true, '100x100 稀疏表格含 10,000+ 单元格，必须触发节点预算降级');
  assert.equal(doc.reason, 'node_limit');
  assert.deepEqual(doc.blocks, []);
  assert.equal(doc.fallbackText, sparseTable);
});
