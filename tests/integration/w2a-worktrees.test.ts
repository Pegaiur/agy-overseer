// tests/integration/w2a-worktrees.test.ts — 真实临时 Git 仓 worktrees 创建、原树重挂、scope 裁剪与 ReviewBasis 三态集成测试

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildLiveReviewBasis,
  buildUnavailableReviewBasis,
  createWorktreeManager,
} from '@ovsr/drivers';

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'OVSR Test',
      GIT_AUTHOR_EMAIL: 'ovsr@test.local',
      GIT_COMMITTER_NAME: 'OVSR Test',
      GIT_COMMITTER_EMAIL: 'ovsr@test.local',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}

function initTempGitRepo(): { readonly root: string; readonly repo: string; readonly baseCommit: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-wt-int-'));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, 'pkg'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'other'), { recursive: true });

  git(repo, ['init']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(repo, 'pkg', 'a.ts'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'pkg', 'del.ts'), 'export const del = true;\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'other', 'outside.ts'), 'export const out = 1;\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'other', 'rename-src.ts'), 'export const renameSrc = "unchanged-content";\n', 'utf8');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'init']);
  const baseCommit = git(repo, ['rev-parse', 'HEAD']);
  return { root, repo, baseCommit };
}

test('worktrees 创建隔离脏改动、原树重挂双向校验（禁 add/reset/clean）、scope 裁剪与冻结交付', async () => {
  const { root, repo, baseCommit } = initTempGitRepo();
  const baseTempDir = path.join(root, 'wt-temp');
  const runsDir = path.join(root, 'runs-v4');

  try {
    // 主检出故意留脏改动，确认 createWorktree 基于基线提交 --detach 不复制脏改动
    fs.writeFileSync(path.join(repo, 'pkg', 'a.ts'), 'export const a = 999; // dirty main\n', 'utf8');

    const mgr = createWorktreeManager({ baseTempDir, runsDir });
    const created = await mgr.createWorktree({
      repoCwd: path.join(repo, 'pkg'),
      baselineCommit: baseCommit,
      nameHint: 'case-wt-1',
      scope: ['.'],
    });
    assert.equal(created.attached, true);
    assert.equal(created.kind, 'worktree');
    assert.equal(created.cwdRel, 'pkg');
    assert.equal(created.baseline.commitRef, baseCommit);
    assert.equal(
      fs.readFileSync(path.join(created.worktreePath, 'pkg', 'a.ts'), 'utf8'),
      'export const a = 1;\n',
      '新建 worktree 严禁复制主检出脏改动',
    );

    // 在工作树内同时制造范围内/范围外改动、新增文件、删除文件与 after PNG 图片
    fs.writeFileSync(path.join(created.worktreePath, 'pkg', 'a.ts'), 'export const a = 2;\n', 'utf8');
    fs.unlinkSync(path.join(created.worktreePath, 'pkg', 'del.ts'));
    fs.writeFileSync(path.join(created.worktreePath, 'pkg', 'new-file.ts'), 'export const n = 3;\n', 'utf8');
    fs.writeFileSync(path.join(created.worktreePath, 'pkg', 'after.png'), VALID_PNG);
    fs.writeFileSync(path.join(created.worktreePath, 'other', 'outside.ts'), 'export const out = 2;\n', 'utf8');

    // 原树重挂双向校验：保留所有未提交改动，严禁 add/reset/clean
    const reattached = await mgr.attachExistingWorktree({
      worktreePath: created.worktreePath,
      expectedCheckoutRoot: repo,
      cwdRel: 'pkg',
      baselineCommit: baseCommit,
      scope: ['.'],
    });
    assert.equal(reattached.attached, true);
    assert.equal(reattached.preverified, true);
    assert.equal(reattached.kind, 'worktree');
    assert.equal(
      fs.readFileSync(path.join(created.worktreePath, 'pkg', 'new-file.ts'), 'utf8'),
      'export const n = 3;\n',
      '原树重挂严禁清理未提交新增文件',
    );

    // 非法重挂（越界 cwdRel、非法 baselineCommit 与无关仓库）均被拒绝
    await assert.rejects(
      () =>
        mgr.attachExistingWorktree({
          worktreePath: created.worktreePath,
          cwdRel: '../escape',
        }),
      /cwdRel/,
    );
    await assert.rejects(
      () =>
        mgr.attachExistingWorktree({
          worktreePath: created.worktreePath,
          baselineCommit: '--exec=evil',
        }),
      /baselineCommit/,
    );

    // inspectChanges + scope 裁剪（cwdRel='pkg', scope=['.'] -> 仅保留 pkg/*，other/outside.ts 入 outOfScope）
    const inspected = await mgr.inspectChanges({
      worktreePath: created.worktreePath,
      baselineCommit: baseCommit,
      cwdRel: 'pkg',
      scope: ['.'],
    });
    assert.equal(inspected.scopeClipped, true);
    assert.deepEqual(inspected.changed, ['pkg/a.ts']);
    assert.deepEqual(inspected.added, ['pkg/after.png', 'pkg/new-file.ts']);
    assert.deepEqual(inspected.deleted, ['pkg/del.ts']);
    assert.deepEqual(inspected.outOfScope, ['other/outside.ts']);
    assert.ok(inspected.diffText.includes('pkg/a.ts'));
    assert.equal(inspected.diffText.includes('other/outside.ts'), false);

    // 冻结首次交付（files.json / diff.patch / added/* / report.md / before+after 图片）
    const frozen1 = await mgr.freezeDelivery({
      runId: 'run-v1',
      worktreePath: created.worktreePath,
      baselineCommit: baseCommit,
      cwdRel: 'pkg',
      scope: ['.'],
      reportText: '# Delivery v1\n',
      beforeImages: [
        {
          assetId: 'before-1',
          mimeType: 'image/png',
          path: 'before.png',
          bytes: VALID_PNG.length,
          data: new Uint8Array(VALID_PNG),
        },
      ],
      inspected,
    });
    assert.equal(frozen1.reviewBasis.kind, 'frozen');
    if (frozen1.reviewBasis.kind === 'frozen') {
      assert.equal(frozen1.reviewBasis.hasChanges, true);
      assert.equal(frozen1.reviewBasis.changedCount, 1);
      assert.equal(frozen1.reviewBasis.addedCount, 2);
      assert.equal(frozen1.reviewBasis.deletedCount, 1);
      assert.equal(frozen1.reviewBasis.outOfScopeCount, 1);
    }
    assert.ok(fs.existsSync(frozen1.filesPath));
    assert.ok(fs.existsSync(frozen1.diffPath));
    assert.ok(frozen1.reportPath && fs.existsSync(frozen1.reportPath));
    assert.equal(frozen1.beforeImages.length, 1);
    assert.equal(frozen1.afterImages.length, 1);

    // rework 对比 1：内容完全未变 -> frozen 且 hasChanges: false
    const frozenSame = await mgr.freezeDelivery({
      runId: 'run-v2-same',
      worktreePath: created.worktreePath,
      baselineCommit: baseCommit,
      cwdRel: 'pkg',
      scope: ['.'],
      previousDelivery: {
        runId: frozen1.runId,
        filesPath: frozen1.filesPath,
        diffPath: frozen1.diffPath,
      },
    });
    assert.equal(frozenSame.reviewBasis.kind, 'frozen');
    if (frozenSame.reviewBasis.kind === 'frozen') {
      assert.equal(frozenSame.reviewBasis.hasChanges, false, '与上一有效交付逐字节一致必须判 hasChanges: false');
      assert.equal(frozenSame.reviewBasis.comparedToRunId, 'run-v1');
    }

    // rework 对比 2：修改新增文件内容 -> frozen 且 hasChanges: true
    fs.writeFileSync(path.join(created.worktreePath, 'pkg', 'new-file.ts'), 'export const n = 4;\n', 'utf8');
    const frozenChanged = await mgr.freezeDelivery({
      runId: 'run-v3-changed',
      worktreePath: created.worktreePath,
      baselineCommit: baseCommit,
      cwdRel: 'pkg',
      scope: ['.'],
      previousDelivery: {
        runId: frozen1.runId,
        filesPath: frozen1.filesPath,
        diffPath: frozen1.diffPath,
      },
    });
    assert.equal(frozenChanged.reviewBasis.kind, 'frozen');
    if (frozenChanged.reviewBasis.kind === 'frozen') {
      assert.equal(frozenChanged.reviewBasis.hasChanges, true);
    }

    // rework 对比 3：上一交付缺失 diff.patch -> unavailable（绝不假定无变化）
    const frozenUnavail = await mgr.freezeDelivery({
      runId: 'run-v4-unavail',
      worktreePath: created.worktreePath,
      baselineCommit: baseCommit,
      cwdRel: 'pkg',
      scope: ['.'],
      previousDelivery: {
        runId: 'run-missing',
        filesPath: frozen1.filesPath,
        diffPath: path.join(runsDir, 'nonexistent.patch'),
      },
    });
    assert.equal(frozenUnavail.reviewBasis.kind, 'unavailable');

    // 验证启用 color.ui=always / color.diff=always 与 diff.noprefix=true / diff.mnemonicPrefix=true 时补丁不丢失
    git(created.worktreePath, ['config', 'color.ui', 'always']);
    git(created.worktreePath, ['config', 'color.diff', 'always']);
    git(created.worktreePath, ['config', 'diff.noprefix', 'true']);
    git(created.worktreePath, ['config', 'diff.mnemonicPrefix', 'true']);
    const prefixInspected = await mgr.inspectChanges({
      worktreePath: created.worktreePath,
      baselineCommit: baseCommit,
      cwdRel: 'pkg',
      scope: ['.'],
    });
    assert.ok(prefixInspected.diffText.includes('pkg/a.ts'), 'color.ui=always 与 noprefix/mnemonicPrefix 仓库配置不得丢失范围内补丁');
    assert.equal(/\x1b\[/.test(prefixInspected.diffText), false, '机器消费的 diff 严禁包含 ANSI 颜色转义序列');

    // 验证传入子目录作为 expectedCheckoutRoot 被拒绝
    await assert.rejects(
      () =>
        mgr.attachExistingWorktree({
          worktreePath: created.worktreePath,
          expectedCheckoutRoot: path.join(repo, 'pkg'),
          cwdRel: 'pkg',
        }),
      /顶层目录/,
    );

    // 验证真实 git mv 跨 scope 重命名在真实 Git 仓端到端触发 R100 与 scopeGaps
    git(created.worktreePath, ['mv', 'other/rename-src.ts', 'pkg/moved-in.ts']);
    const renameInspected = await mgr.inspectChanges({
      worktreePath: created.worktreePath,
      baselineCommit: baseCommit,
      cwdRel: 'pkg',
      scope: ['.'],
    });
    assert.ok(
      renameInspected.added.includes('pkg/moved-in.ts') &&
        renameInspected.outOfScope.includes('other/rename-src.ts'),
      '跨 scope git mv 须分别落入范围内 added 与范围外 outOfScope',
    );
    assert.equal(renameInspected.scopeGaps.length, 1);
    assert.equal(renameInspected.scopeGaps[0]?.kind, 'rename');
    assert.equal(renameInspected.scopeGaps[0]?.direction, 'out_to_in');
    assert.equal(renameInspected.diffText.includes('other/rename-src.ts'), false);

    // ReviewBasis live 与 unavailable 辅助函数核验
    const liveBasis = buildLiveReviewBasis({ workspaceId: 'ws-1', scope: ['pkg'] });
    assert.equal(liveBasis.kind, 'live');
    assert.equal('changedCount' in liveBasis, false, 'live 态严禁伪造 0/0/0 计数');
    const unavailBasis = buildUnavailableReviewBasis('missing_baseline_commit');
    assert.equal(unavailBasis.kind, 'unavailable');

    await mgr.removeWorktree({ repoCwd: repo, worktreePath: created.worktreePath, force: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
