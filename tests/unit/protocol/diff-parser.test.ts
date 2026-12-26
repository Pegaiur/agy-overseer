// tests/unit/protocol/diff-parser.test.ts — @ovsr/protocol/ui 纯字符串 Git Unified Diff 解析器单元测试（零 Buffer / 零 node:* / 零 DOM）

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractDiffSectionPaths,
  parseDiffGitHeaderPaths,
  parseUnifiedDiff,
  unquoteGitPath,
} from '@ovsr/protocol/ui';

test('多文件标准 unified diff：增删行统计、hunk 行号、元信息行与 sectionHeading 解析', () => {
  const raw = [
    'diff --git a/src/alpha.ts b/src/alpha.ts',
    'index 1111111..2222222 100644',
    '--- a/src/alpha.ts',
    '+++ b/src/alpha.ts',
    '@@ -10,3 +10,4 @@ export function greet() {',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 20;',
    '+const c = 30;',
    ' return a + b;',
    '\\ No newline at end of file',
    'diff --git a/src/beta.ts b/src/beta.ts',
    'index 3333333..4444444 100644',
    '--- a/src/beta.ts',
    '+++ b/src/beta.ts',
    '@@ -1 +1,2 @@',
    ' keep',
    '+added',
    '',
  ].join('\n');

  const parsed = parseUnifiedDiff(raw);
  assert.equal(parsed.truncated, false);
  assert.equal(parsed.truncatedReason, null);
  assert.equal(parsed.incompleteTail, false);
  assert.equal(parsed.omittedFileCount, 0);
  assert.equal(parsed.omittedLineCount, 0);
  assert.equal(parsed.files.length, 2);
  assert.equal(parsed.totalAdditions, 3);
  assert.equal(parsed.totalDeletions, 1);

  const f0 = parsed.files[0]!;
  assert.equal(f0.oldPath, 'src/alpha.ts');
  assert.equal(f0.newPath, 'src/alpha.ts');
  assert.equal(f0.displayPath, 'src/alpha.ts');
  assert.equal(f0.status, 'modified');
  assert.equal(f0.isBinary, false);
  assert.equal(f0.additions, 2);
  assert.equal(f0.deletions, 1);
  assert.equal(f0.incompleteTail, false);
  assert.equal(f0.hunks.length, 1);

  const h0 = f0.hunks[0]!;
  assert.equal(h0.oldStart, 10);
  assert.equal(h0.oldCount, 3);
  assert.equal(h0.newStart, 10);
  assert.equal(h0.newCount, 4);
  assert.equal(h0.sectionHeading, 'export function greet() {');
  assert.equal(h0.incomplete, false);
  assert.deepEqual(
    h0.lines.map((l) => [l.kind, l.oldLineNumber, l.newLineNumber, l.text]),
    [
      ['context', 10, 10, 'const a = 1;'],
      ['del', 11, null, 'const b = 2;'],
      ['add', null, 11, 'const b = 20;'],
      ['add', null, 12, 'const c = 30;'],
      ['context', 12, 13, 'return a + b;'],
      ['meta', null, null, '\\ No newline at end of file'],
    ],
  );

  const f1 = parsed.files[1]!;
  assert.equal(f1.hunks[0]!.oldCount, 1);
  assert.equal(f1.hunks[0]!.newCount, 2);
  assert.equal(f1.additions, 1);
  assert.equal(f1.deletions, 0);
});

test('Git C-escape 引号路径、八进制 UTF-8 中文/Emoji、空格、尾随空格与含 " b/" 路径解析', () => {
  // 八进制 UTF-8: 中文 = \344\270\255\346\226\207, 😀 = \360\237\230\200
  assert.equal(
    unquoteGitPath('"a/\\344\\270\\255\\346\\226\\207/\\360\\237\\230\\200 \\"q\\"\\tname\\\\x.ts"'),
    'a/中文/😀 "q"\tname\\x.ts',
  );
  // 字面 Unicode / emoji 代理对在引号内不得被切裂
  assert.equal(unquoteGitPath('"a/目录/🚀 rocket.ts"'), 'a/目录/🚀 rocket.ts');
  // 合法尾随空格与路径内含 " b/"
  assert.deepEqual(parseDiffGitHeaderPaths('diff --git a/pkg/a b/file.ts b/pkg/a b/file.ts'), {
    oldPath: 'pkg/a b/file.ts',
    newPath: 'pkg/a b/file.ts',
  });
  assert.deepEqual(parseDiffGitHeaderPaths('diff --git a/pkg/space  b/pkg/space '), {
    oldPath: 'pkg/space ',
    newPath: 'pkg/space ',
  });

  const raw = [
    'diff --git "a/\\344\\270\\255\\346\\226\\207/my file.ts" "b/\\344\\270\\255\\346\\226\\207/my file.ts"',
    'index 1111111..2222222 100644',
    '--- "a/\\344\\270\\255\\346\\226\\207/my file.ts"',
    '+++ "b/\\344\\270\\255\\346\\226\\207/my file.ts"',
    '@@ -1,1 +1,1 @@',
    '-old',
    '+new',
    'diff --git a/pkg/a b/demo.ts b/pkg/a b/demo.ts',
    '--- a/pkg/a b/demo.ts',
    '+++ b/pkg/a b/demo.ts',
    '@@ -1,1 +1,1 @@',
    '-x',
    '+y',
  ].join('\n');

  const pairs = extractDiffSectionPaths(raw);
  assert.deepEqual(pairs, [
    { oldPath: '中文/my file.ts', newPath: '中文/my file.ts' },
    { oldPath: 'pkg/a b/demo.ts', newPath: 'pkg/a b/demo.ts' },
  ]);

  const parsed = parseUnifiedDiff(raw);
  assert.deepEqual(
    parsed.files.map((f) => f.displayPath),
    ['中文/my file.ts', 'pkg/a b/demo.ts'],
  );
  assert.equal(parsed.incompleteTail, false);
});

test('新增、删除、重命名、复制与二进制文件状态与路径分类', () => {
  const raw = [
    'diff --git a/src/new-file.ts b/src/new-file.ts',
    'new file mode 100644',
    'index 0000000..1234567',
    '--- /dev/null',
    '+++ b/src/new-file.ts',
    '@@ -0,0 +1,2 @@',
    '+line1',
    '+line2',
    'diff --git a/src/old-file.ts b/src/old-file.ts',
    'deleted file mode 100644',
    'index 7654321..0000000',
    '--- a/src/old-file.ts',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    '-gone1',
    '-gone2',
    'diff --git a/src/before name.ts b/src/after name.ts',
    'similarity index 100%',
    'rename from src/before name.ts',
    'rename to src/after name.ts',
    'diff --git a/assets/logo.png b/assets/logo.png',
    'index 0000000..abcdef0 100644',
    'Binary files /dev/null and b/assets/logo.png differ',
    'diff --git a/src/origin.ts b/src/copied.ts',
    'similarity index 95%',
    'copy from src/origin.ts',
    'copy to src/copied.ts',
    '--- a/src/origin.ts',
    '+++ b/src/copied.ts',
    '@@ -1,1 +1,2 @@',
    ' same',
    '+extra',
  ].join('\n');

  const parsed = parseUnifiedDiff(raw);
  assert.equal(parsed.incompleteTail, false);
  assert.equal(parsed.files.length, 5);

  const [added, deleted, renamed, binary, copied] = parsed.files;
  assert.equal(added!.status, 'added');
  assert.equal(added!.displayPath, 'src/new-file.ts');
  assert.equal(added!.additions, 2);
  assert.equal(added!.deletions, 0);

  assert.equal(deleted!.status, 'deleted');
  assert.equal(deleted!.displayPath, 'src/old-file.ts');
  assert.equal(deleted!.additions, 0);
  assert.equal(deleted!.deletions, 2);

  assert.equal(renamed!.status, 'renamed');
  assert.equal(renamed!.oldPath, 'src/before name.ts');
  assert.equal(renamed!.newPath, 'src/after name.ts');
  assert.equal(renamed!.displayPath, 'src/after name.ts');
  assert.equal(renamed!.incompleteTail, false);

  assert.equal(binary!.isBinary, true);
  assert.equal(binary!.displayPath, 'assets/logo.png');
  assert.equal(binary!.hunks.length, 0);
  assert.equal(binary!.incompleteTail, false);

  assert.equal(copied!.status, 'copied');
  assert.equal(copied!.oldPath, 'src/origin.ts');
  assert.equal(copied!.newPath, 'src/copied.ts');
  assert.equal(copied!.additions, 1);
});

test('32 KiB 字节切片截断优雅容错：未闭合 hunk、半截 diff/@@ 头与源截断标记均不抛异常', () => {
  // 1. 未闭合 hunk（声明 5 行新内容仅收到 2 行且无尾部换行）
  const cutMidHunk = [
    'diff --git a/src/big.ts b/src/big.ts',
    '--- a/src/big.ts',
    '+++ b/src/big.ts',
    '@@ -1,3 +1,5 @@',
    ' ctx1',
    '+add_partial_half_line',
  ].join('\n');
  const p1 = parseUnifiedDiff(cutMidHunk);
  assert.equal(p1.files.length, 1);
  assert.equal(p1.incompleteTail, true);
  assert.equal(p1.files[0]!.incompleteTail, true);
  assert.equal(p1.files[0]!.hunks[0]!.incomplete, true);

  // 2. 截断在半截 diff --git 头或半截 @@ 头
  const cutHeader = [
    'diff --git a/src/ok.ts b/src/ok.ts',
    '--- a/src/ok.ts',
    '+++ b/src/ok.ts',
    '@@ -1,1 +1,1 @@',
    '-a',
    '+b',
    'diff --git a/src/cut-mid-head',
  ].join('\n');
  const p2 = parseUnifiedDiff(cutHeader);
  assert.equal(p2.files.length, 2);
  assert.equal(p2.files[0]!.incompleteTail, false);
  assert.equal(p2.files[1]!.incompleteTail, true);
  assert.equal(p2.incompleteTail, true);

  const cutHunkHeader = [
    'diff --git a/src/half.ts b/src/half.ts',
    '--- a/src/half.ts',
    '+++ b/src/half.ts',
    '@@ -10,20 +10,',
  ].join('\n');
  const p3 = parseUnifiedDiff(cutHunkHeader);
  assert.equal(p3.files.length, 1);
  assert.equal(p3.files[0]!.incompleteTail, true);
  assert.equal(p3.incompleteTail, true);

  // 3. worktrees.ts 4 MiB 源截断标记不被误判为代码行，并标记 truncated + source_marker
  const withSourceMarker = [
    'diff --git a/src/huge.ts b/src/huge.ts',
    '--- a/src/huge.ts',
    '+++ b/src/huge.ts',
    '@@ -1,2 +1,10 @@',
    ' keep',
    '+row1',
    '',
    '# [diff truncated at 4194304 bytes; original 9000000 bytes]',
    '',
  ].join('\n');
  const p4 = parseUnifiedDiff(withSourceMarker);
  assert.equal(p4.truncated, true);
  assert.equal(p4.truncatedReason, 'source_marker');
  assert.equal(p4.incompleteTail, true);
  assert.equal(p4.files[0]!.hunks[0]!.lines.length, 2);
});

test('有界保护：maxFiles 与 maxLines 精确截断并统计省略数量，兼容空输入与裸 unified 片段', () => {
  assert.deepEqual(parseUnifiedDiff('   \n\t '), {
    files: [],
    totalAdditions: 0,
    totalDeletions: 0,
    truncated: false,
    truncatedReason: null,
    incompleteTail: false,
    omittedFileCount: 0,
    omittedLineCount: 0,
  });

  // 裸 unified diff（无 diff --git 头）
  const bare = ['--- a/x.ts', '+++ b/x.ts', '@@ -1,1 +1,1 @@', '-old', '+new'].join('\n');
  const bareParsed = parseUnifiedDiff(bare);
  assert.equal(bareParsed.files.length, 1);
  assert.equal(bareParsed.files[0]!.displayPath, 'x.ts');
  assert.equal(bareParsed.files[0]!.additions, 1);

  // maxFiles 有界保护：5 个文件限 2 个
  const fiveFiles = Array.from({ length: 5 }, (_, idx) =>
    [
      `diff --git a/f${idx}.ts b/f${idx}.ts`,
      `--- a/f${idx}.ts`,
      `+++ b/f${idx}.ts`,
      '@@ -1,1 +1,2 @@',
      ' ctx',
      `+add-${idx}`,
    ].join('\n'),
  ).join('\n');

  const cappedFiles = parseUnifiedDiff(fiveFiles, { maxFiles: 2 });
  assert.equal(cappedFiles.files.length, 2);
  assert.equal(cappedFiles.truncated, true);
  assert.equal(cappedFiles.truncatedReason, 'max_files');
  assert.equal(cappedFiles.omittedFileCount, 3);
  assert.equal(cappedFiles.omittedLineCount, 6);

  // maxLines 有界保护：共 10 行 hunk 内容限 4 行
  const cappedLines = parseUnifiedDiff(fiveFiles, { maxLines: 4 });
  const totalRenderedLines = cappedLines.files.reduce(
    (sum, f) => sum + f.hunks.reduce((hs, h) => hs + h.lines.length, 0),
    0,
  );
  assert.equal(totalRenderedLines, 4);
  assert.equal(cappedLines.truncated, true);
  assert.equal(cappedLines.truncatedReason, 'max_lines');
  assert.equal(cappedLines.omittedLineCount, 6);
  assert.equal(cappedLines.omittedFileCount, 3);
});

test('32 KiB 真实字节切片落在超长新增行中段时，结合 hasMore 精准标出未完尾行与切片截断', () => {
  const longPatch = [
    'diff --git a/big.txt b/big.txt',
    '--- a/big.txt',
    '+++ b/big.txt',
    '@@ -1 +1 @@',
    '-short-old',
    `+${'x'.repeat(40_000)}`,
  ].join('\n');

  const firstSlice = Buffer.from(longPatch, 'utf8').subarray(0, 32_768).toString('utf8');
  const slicedParsed = parseUnifiedDiff(firstSlice, { hasMore: true });
  assert.equal(slicedParsed.files.length, 1);
  assert.equal(slicedParsed.truncated, true);
  assert.equal(slicedParsed.truncatedReason, 'slice_has_more');
  assert.equal(slicedParsed.incompleteTail, true);
  assert.equal(slicedParsed.files[0]!.incompleteTail, true);
  assert.equal(slicedParsed.files[0]!.hunks[0]!.incomplete, true);

  const fullParsed = parseUnifiedDiff(longPatch, { hasMore: false });
  assert.equal(fullParsed.truncated, false);
  assert.equal(fullParsed.truncatedReason, null);
  assert.equal(fullParsed.incompleteTail, false);
  assert.equal(fullParsed.files[0]!.incompleteTail, false);
  assert.equal(fullParsed.files[0]!.hunks[0]!.incomplete, false);
});
