// tests/unit/drivers/source-context.test.ts — source-context、entryPaths 渲染与 delta 省略、盲审屏蔽与 worktree diff 解析单测

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  classifyWorktreeChanges,
  compareFrozenDeliveries,
  filterUnifiedDiffByScope,
  parseGitLsFilesZ,
  parseGitNameStatusZ,
  prepareCaseContext,
  resolveSourceRunContext,
  resolveUnifiedContext,
  translateScopeToCheckout,
  truncateUtf8Safe,
  wrapSourceContextSections,
} from '@ovsr/drivers';

test('prepareCaseContext 在参考路径之后、静态指南之前渲染 [必读契约与入口] 并在未变 delta 省略', () => {
  const full = prepareCaseContext({
    caseRecord: {
      caseId: 'case-1',
      template: 'review_loop',
      segment: 1,
      brief: 'case brief',
      config: { entryPaths: ['AGENTS.md', 'docs/specs/kernel-store.md'] },
    },
    scope: ['packages/drivers'],
    staticGuides: [{ label: '纪律', text: '遵守单向 DAG' }],
  });

  const wrapped = wrapSourceContextSections(full.sections, full.mode);
  const scopeIdx = wrapped.indexOf('[参考路径]');
  const entryIdx = wrapped.indexOf('[必读契约与入口]');
  const guideIdx = wrapped.indexOf('[静态指南]');
  assert.ok(scopeIdx > 0 && entryIdx > scopeIdx && guideIdx > entryIdx, '段落顺序必须为 参考路径 -> [必读契约与入口] -> 静态指南');
  assert.ok(wrapped.includes('AGENTS.md\ndocs/specs/kernel-store.md'));
  // 不改 scope 且不读文件内容内联
  assert.ok(!wrapped.includes('packages/drivers\nAGENTS.md'));
  assert.deepEqual(full.pendingDeliveryMeta.deliveredEntryPaths, [
    'AGENTS.md',
    'docs/specs/kernel-store.md',
  ]);

  // 同会话 delta 且已实际投递 entryPaths 未变 -> 省略 [必读契约与入口]
  const deltaSame = prepareCaseContext({
    caseRecord: {
      caseId: 'case-1',
      config: { entryPaths: ['AGENTS.md', 'docs/specs/kernel-store.md'] },
    },
    isDelta: true,
    previouslyDeliveredEntryPaths: ['AGENTS.md', 'docs/specs/kernel-store.md'],
    deltaHeader: '[增量轮次]',
  });
  assert.equal(
    deltaSame.sections.some((s) => s.startsWith('[必读契约与入口]')),
    false,
    '同会话 delta 路径未变应省略 [必读契约与入口]',
  );

  // 路径变更 -> delta 重新提供
  const deltaChanged = prepareCaseContext({
    caseRecord: {
      caseId: 'case-1',
      config: { entryPaths: ['AGENTS.md', 'docs/specs/drivers.md'] },
    },
    isDelta: true,
    previouslyDeliveredEntryPaths: ['AGENTS.md', 'docs/specs/kernel-store.md'],
  });
  assert.equal(
    deltaChanged.sections.some((s) => s.startsWith('[必读契约与入口]')),
    true,
    'entryPaths 变更必须重新提供',
  );

  // 显式 omitEntryPaths: true 时严禁将未投递路径写入 deliveredEntryPaths
  const explicitOmit = prepareCaseContext({
    caseRecord: {
      caseId: 'case-1',
      config: { entryPaths: ['AGENTS.md'] },
    },
    omitEntryPaths: true,
  });
  assert.equal(explicitOmit.deliveredEntryPaths, undefined);
  assert.equal('deliveredEntryPaths' in explicitOmit.pendingDeliveryMeta, false);
});

test('prepareCaseContext 盲审屏蔽、预览不计入 deliveredReplyPostIds、优先帖预算分配与恢复展示顺序', () => {
  const bigBody = 'A'.repeat(13_000);
  const res = prepareCaseContext({
    caseRecord: { caseId: 'case-r', brief: 'review' },
    priorityReplyPostId: 30,
    replies: [
      { id: 10, fromMember: 'm1', text: bigBody },
      { id: 20, fromMember: 'm2', blindPending: true, text: 'SECRET_BLIND' },
      { id: 25, fromMember: 'm3', preview: 'preview only body' },
      { id: 30, fromMember: 'm4', text: 'PRIORITY_BODY' },
      { id: 40, fromMember: 'm5', text: bigBody },
    ],
  });

  const combined = res.sections.join('\n');
  assert.equal(combined.includes('SECRET_BLIND'), false, '盲审待公开答卷绝不可泄漏');
  assert.ok(combined.includes('PRIORITY_BODY'));
  // 展示顺序仍保持 #10 在 #30 前
  const idx10 = combined.indexOf('#10');
  const idx30 = combined.indexOf('#30');
  assert.ok(idx10 !== -1 && idx30 !== -1 && idx10 < idx30);
  // #30 优先获满配额完整展示，#25 仅预览不计入，超预算被截断或跳过的项不计入
  assert.ok(res.deliveredReplyPostIds.includes(30));
  assert.equal(res.deliveredReplyPostIds.includes(25), false);
  assert.equal(res.deliveredReplyPostIds.includes(20), false);
});

test('resolveUnifiedContext 与 changes/default 模式校验（含 caseContextEmbeddedInRawPrompt 不吞 sourceRun）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-src-ctx-'));
  try {
    const runsDir = path.join(dir, 'runs-v4');
    const run1Dir = path.join(runsDir, 'run-src-1');
    fs.mkdirSync(path.join(run1Dir, 'added'), { recursive: true });
    fs.writeFileSync(path.join(run1Dir, 'report.md'), '上游报告正文', 'utf8');
    const addedPath = path.join(run1Dir, 'added', 'new.ts');
    fs.writeFileSync(addedPath, 'export const x = 1;\n', 'utf8');
    fs.writeFileSync(path.join(run1Dir, 'diff.patch'), '', 'utf8');
    fs.writeFileSync(
      path.join(run1Dir, 'files.json'),
      JSON.stringify({
        changed: [],
        added: ['new.ts'],
        deleted: [],
        outOfScope: [],
        addedFiles: [
          {
            path: 'new.ts',
            frozenPath: addedPath,
            truncated: false,
            bytes: Buffer.byteLength('export const x = 1;\n', 'utf8'),
          },
        ],
      }),
      'utf8',
    );

    // 1. changes 模式纯新增允许空 diff，且绝不暴露 report.md
    const changesOk = resolveSourceRunContext({
      sourceRun: {
        runId: 'run-src-1',
        status: 'completed',
        workspaceKind: 'worktree',
        checkoutKey: 'git:c:/repo',
      },
      sourceMode: 'changes',
      runsDir,
      targetCheckoutKey: 'git:c:/repo',
    });
    assert.equal(changesOk.ok, true);
    if (changesOk.ok) {
      assert.equal(changesOk.sections.join('\n').includes('上游报告正文'), false);
      assert.equal(changesOk.pendingDeliveryMeta.deliveredSourceRunId, 'run-src-1');
      assert.equal(changesOk.pendingDeliveryMeta.deliveredSourceMode, 'changes');
    }

    // 2. caseContextEmbeddedInRawPrompt=true 只跳过重复嵌入 case 段落，绝不吞掉显式 sourceRun
    const caseCtx = prepareCaseContext({
      caseRecord: { caseId: 'c1', brief: 'case brief' },
      replies: [{ id: 7, fromMember: 'm1', text: 'reply 7' }],
    });
    const unified = resolveUnifiedContext({
      caseContext: caseCtx,
      caseContextEmbeddedInRawPrompt: true,
      sourceRun: {
        runId: 'run-src-1',
        status: 'completed',
        workspaceKind: 'worktree',
        checkoutKey: 'git:c:/repo',
      },
      sourceMode: 'default',
      runsDir,
      targetCheckoutKey: 'git:c:/repo',
    });
    assert.equal(unified.ok, true);
    if (unified.ok) {
      assert.ok(unified.sections.join('\n').includes('上游报告正文'));
      assert.equal(unified.sections.join('\n').includes('case brief'), false);
      assert.deepEqual(unified.pendingDeliveryMeta.deliveredReplyPostIds, [7]);
      assert.equal(unified.pendingDeliveryMeta.deliveredSourceRunId, 'run-src-1');
      assert.equal(unified.pendingDeliveryMeta.deliveredSourceMode, 'default');
    }

    // 3. 盲审未公开 sourceRun 必须阻断
    const blockedBlind = resolveSourceRunContext({
      sourceRun: { runId: 'run-src-1', status: 'completed', blindPending: true },
      runsDir,
    });
    assert.equal(blockedBlind.ok, false);

    // 4. files.json 与空 diff 矛盾时阻断
    const badRunDir = path.join(runsDir, 'run-bad');
    fs.mkdirSync(badRunDir, { recursive: true });
    fs.writeFileSync(path.join(badRunDir, 'diff.patch'), '', 'utf8');
    fs.writeFileSync(
      path.join(badRunDir, 'files.json'),
      JSON.stringify({ changed: ['a.ts'], added: [], deleted: [], outOfScope: [], addedFiles: [] }),
      'utf8',
    );
    const contradiction = resolveSourceRunContext({
      sourceRun: { runId: 'run-bad', status: 'completed', workspaceKind: 'worktree' },
      sourceMode: 'changes',
      runsDir,
    });
    assert.equal(contradiction.ok, false);

    // 5. 0/0/0 清单配非空 diff 必须阻断
    const zeroMismatchDir = path.join(runsDir, 'run-zero-diff');
    fs.mkdirSync(zeroMismatchDir, { recursive: true });
    fs.writeFileSync(path.join(zeroMismatchDir, 'diff.patch'), 'diff --git a/x.ts b/x.ts\n+1\n', 'utf8');
    fs.writeFileSync(
      path.join(zeroMismatchDir, 'files.json'),
      JSON.stringify({ changed: [], added: [], deleted: [], outOfScope: [], addedFiles: [] }),
      'utf8',
    );
    assert.equal(
      resolveSourceRunContext({
        sourceRun: { runId: 'run-zero-diff', status: 'completed', workspaceKind: 'worktree' },
        sourceMode: 'changes',
        runsDir,
      }).ok,
      false,
    );

    // 6. 互换两个等长新增文件的 frozenPath 必须被精确路径锚定拦截
    const swapDir = path.join(runsDir, 'run-swap');
    fs.mkdirSync(path.join(swapDir, 'added'), { recursive: true });
    const swapA = path.join(swapDir, 'added', 'a.ts');
    const swapB = path.join(swapDir, 'added', 'b.ts');
    fs.writeFileSync(swapA, 'AAAA', 'utf8');
    fs.writeFileSync(swapB, 'BBBB', 'utf8');
    fs.writeFileSync(path.join(swapDir, 'diff.patch'), '', 'utf8');
    fs.writeFileSync(
      path.join(swapDir, 'files.json'),
      JSON.stringify({
        changed: [],
        added: ['a.ts', 'b.ts'],
        deleted: [],
        outOfScope: [],
        addedFiles: [
          { path: 'a.ts', frozenPath: swapB, truncated: false, bytes: 4 },
          { path: 'b.ts', frozenPath: swapA, truncated: false, bytes: 4 },
        ],
      }),
      'utf8',
    );
    assert.equal(
      resolveSourceRunContext({
        sourceRun: { runId: 'run-swap', status: 'completed', workspaceKind: 'worktree' },
        sourceMode: 'changes',
        runsDir,
      }).ok,
      false,
    );

    // 7. 截断的新增文件在 prepareCaseContext 中必须置 incomplete: true 并输出 [材料缺口] 与 [不完整提醒]
    const truncDir = path.join(runsDir, 'run-trunc-added');
    fs.mkdirSync(path.join(truncDir, 'added'), { recursive: true });
    const bigAdded = path.join(truncDir, 'added', 'big.ts');
    fs.writeFileSync(bigAdded, 'Z'.repeat(5_000), 'utf8');
    fs.writeFileSync(path.join(truncDir, 'diff.patch'), '', 'utf8');
    fs.writeFileSync(
      path.join(truncDir, 'files.json'),
      JSON.stringify({
        changed: [],
        added: ['big.ts'],
        deleted: [],
        outOfScope: [],
        addedFiles: [{ path: 'big.ts', frozenPath: bigAdded, truncated: false, bytes: 5_000 }],
      }),
      'utf8',
    );
    const truncCtx = prepareCaseContext({
      caseRecord: { caseId: 'c-trunc' },
      runsDir,
      delivery: {
        sourceRunId: 'run-trunc-added',
        reviewBasis: {
          kind: 'frozen',
          filesPath: path.join(truncDir, 'files.json'),
          diffPath: path.join(truncDir, 'diff.patch'),
          hasChanges: true,
          changedCount: 0,
          addedCount: 1,
          deletedCount: 0,
        },
      },
    });
    assert.equal(truncCtx.incomplete, true);
    assert.ok(truncCtx.gaps.length > 0);
    assert.ok(truncCtx.sections.some((s) => s.startsWith('[不完整提醒]')));

    // 8. compareFrozenDeliveries 缺件（manifest.added 有项但 addedFiles 缺失）必须返回 unavailable
    const missAddDir = path.join(runsDir, 'run-miss-add');
    fs.mkdirSync(missAddDir, { recursive: true });
    fs.writeFileSync(path.join(missAddDir, 'diff.patch'), '', 'utf8');
    const missManifestPath = path.join(missAddDir, 'files.json');
    fs.writeFileSync(
      missManifestPath,
      JSON.stringify({ changed: [], added: ['ghost.ts'], deleted: [], outOfScope: [], addedFiles: [] }),
      'utf8',
    );
    const cmpRes = compareFrozenDeliveries(
      { filesPath: missManifestPath, diffPath: path.join(missAddDir, 'diff.patch') },
      { filesPath: missManifestPath, diffPath: path.join(missAddDir, 'diff.patch') },
    );
    assert.equal(cmpRes.status, 'unavailable');
    assert.equal(cmpRes.reason, 'comparison_added_file_missing');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('worktree-diff-parse 支持超长/空格路径、未跟踪覆盖删除、跨 scope 重命名 gap 与 UTF-8 安全截断', () => {
  const longName = `pkg/${'a'.repeat(530)}.ts`;
  const spacedName = 'pkg/ leading-trailing .ts ';
  const nameStatus = parseGitNameStatusZ(
    `M\0${longName}\0R100\0outside/old.ts\0pkg/in.ts\0D\0${spacedName}\0`,
  );
  const untracked = parseGitLsFilesZ(`${spacedName}\0outside/extra.txt\0`);
  const scopes = translateScopeToCheckout(['.'], 'pkg');
  assert.deepEqual(scopes, ['pkg']);

  const classified = classifyWorktreeChanges({
    nameStatus,
    untracked,
    checkoutScopes: scopes,
    platform: 'win32',
  });
  assert.deepEqual(classified.changed, [longName]);
  // 同路径未跟踪覆盖删除分类
  assert.deepEqual(classified.added, [spacedName, 'pkg/in.ts'].sort());
  assert.deepEqual(classified.deleted, []);
  assert.deepEqual(classified.outOfScope, ['outside/extra.txt', 'outside/old.ts']);
  assert.equal(classified.scopeGaps.length, 1);
  assert.equal(classified.scopeGaps[0]?.direction, 'out_to_in');

  // 二次 unified diff 过滤丢弃跨范围 rename 并记录 scopeGap
  const rawDiff = [
    'diff --git a/pkg/ok.ts b/pkg/ok.ts',
    '--- a/pkg/ok.ts',
    '+++ b/pkg/ok.ts',
    '@@ -1 +1 @@',
    '-a',
    '+b',
    'diff --git a/outside/old.ts b/pkg/in.ts',
    'rename from outside/old.ts',
    'rename to pkg/in.ts',
    'diff --git a/outside/other.ts b/outside/other.ts',
    '--- a/outside/other.ts',
    '+++ b/outside/other.ts',
    '@@ -1 +1 @@',
    '-x',
    '+y',
  ].join('\n');

  const filtered = filterUnifiedDiffByScope(rawDiff, ['pkg'], 'win32');
  assert.ok(filtered.diffText.includes('pkg/ok.ts'));
  assert.equal(filtered.diffText.includes('outside/other.ts'), false);
  assert.equal(filtered.diffText.includes('outside/old.ts'), false);
  assert.equal(filtered.scopeGaps.length, 1);

  // 兼容混合引号、noprefix 与 mnemonicPrefix 头
  const mixedDiff = [
    'diff --git a/pkg/ok.ts "b/pkg/ok 2.ts"',
    '--- a/pkg/ok.ts',
    '+++ "b/pkg/ok 2.ts"',
    '@@ -1 +1 @@',
    '-1',
    '+2',
    'diff --git pkg/np.ts pkg/np.ts',
    '--- pkg/np.ts',
    '+++ pkg/np.ts',
    '@@ -1 +1 @@',
    '-a',
    '+b',
  ].join('\n');
  const mixedFiltered = filterUnifiedDiffByScope(mixedDiff, ['pkg'], 'win32');
  assert.ok(mixedFiltered.diffText.includes('pkg/ok 2.ts'));
  assert.ok(mixedFiltered.diffText.includes('pkg/np.ts'));

  // UTF-8 截断绝不切裂中文多字节或代理对
  const utf8Sample = '你好😀世界';
  const trunc = truncateUtf8Safe(utf8Sample, 8);
  assert.equal(trunc.truncated, true);
  assert.equal(trunc.text, '你好');
  assert.equal(Buffer.byteLength(trunc.text, 'utf8'), 6);
});
