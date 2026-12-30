// tests/integration/w2a-worktrees.test.ts — 真实临时 Git 仓 worktrees 创建、原树重挂、scope 裁剪与 ReviewBasis 三态集成测试

import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import {
  isExecutableFile,
  probeHermesCli,
  probeWorkspace,
  resolveGitExecutable,
  spawnManagedProcess,
} from '@ovsr/platform';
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

function withPatchedPath<T>(newPath: string, fn: () => Promise<T>): Promise<T> {
  const prevEntries: Array<[string, string | undefined]> = [];
  for (const key of Object.keys(process.env)) {
    if (key.toUpperCase() === 'PATH') {
      prevEntries.push([key, process.env[key]]);
      delete process.env[key];
    }
  }
  process.env['PATH'] = newPath;
  return fn().finally(() => {
    delete process.env['PATH'];
    for (const [k, v] of prevEntries) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

test('Wave 2.2：PATH 仅含 UNC/ADS git 时 probeWorkspace 与 createWorktreeManager 严格 Fail-Closed 且零子进程拉起', async () => {
  const { root, repo } = initTempGitRepo();
  const baseTempDir = path.join(root, 'wt-temp');
  const runsDir = path.join(root, 'runs-v4');
  const unsafePath =
    process.platform === 'win32'
      ? '\\\\ovsr-unresolvable-host.invalid\\share\\bin;C:\\ovsr-fake:ads'
      : '';

  try {
    // 1. probeWorkspace：用 syncBuiltinESMExports 拦截 execFile 证实零子进程拉起，且诚实落 gitState: 'unknown'
    let execFileCalls = 0;
    const origExecFile = childProcess.execFile;
    childProcess.execFile = ((...args: unknown[]) => {
      execFileCalls += 1;
      return (origExecFile as unknown as (...a: unknown[]) => unknown)(...args);
    }) as typeof childProcess.execFile;
    syncBuiltinESMExports();
    try {
      const probed = await withPatchedPath(unsafePath, () => probeWorkspace(repo));
      assert.equal(execFileCalls, 0, 'resolveGitExecutable 返回 null 时严禁回退裸 git 拉起子进程');
      assert.equal(probed.gitState, 'unknown');
      assert.ok(probed.checkoutKey.startsWith('dir:'));
    } finally {
      childProcess.execFile = origExecFile;
      syncBuiltinESMExports();
    }

    // 2. createWorktreeManager：PATH 仅含 UNC/ADS 时抛 UNSUPPORTED(git_not_found) 且零 execGit 调用
    let spyCalls = 0;
    const mgr = createWorktreeManager({
      baseTempDir,
      runsDir,
      execGit: async () => {
        spyCalls += 1;
        throw new Error('git_not_found 时严禁触发 execGit');
      },
    });
    await withPatchedPath(unsafePath, async () => {
      await assert.rejects(
        () => mgr.createWorktree({ repoCwd: repo }),
        (err: unknown) =>
          err instanceof ContractError &&
          err.code === ERROR_CODES.UNSUPPORTED &&
          err.reason === 'git_not_found',
      );
      await assert.rejects(
        () => mgr.attachExistingWorktree({ worktreePath: repo }),
        (err: unknown) =>
          err instanceof ContractError &&
          err.code === ERROR_CODES.UNSUPPORTED &&
          err.reason === 'git_not_found',
      );
    });
    assert.equal(spyCalls, 0);

    // 3. 显式 override 传 UNC / 设备路径 / NTFS ADS / 空串时抛 INVALID_INPUT 且零 execGit 调用
    for (const badOverride of [
      '',
      '\\\\server\\share\\git.exe',
      '//server/share/git.exe',
      '\\\\.\\pipe\\git.exe',
      'C:\\tools\\git.exe:ads',
    ]) {
      await assert.rejects(
        () => mgr.createWorktree({ repoCwd: repo, gitExe: badOverride }),
        (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
        `应拒收非法显式 gitExe：${badOverride}`,
      );
    }
    assert.equal(spyCalls, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Wave 2.3：Windows 合法本地 git.cmd、原生 git.exe 透传 %VAR% 及 .cmd 空格/中文/()/&/!VAR! 不展开端到端回归', {
  skip: process.platform !== 'win32',
}, async () => {
  const realGitExe = resolveGitExecutable();
  assert.ok(realGitExe && /\.exe$/i.test(realGitExe), 'Windows 测试环境应能解析原生 git.exe');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-w2-cmd 中文 (1) & ^ !OVSR_BANG! '));
  const binDir = path.join(root, 'bin 中文 (1) & !OVSR_BANG!');
  const repoDir = path.join(root, 'repo 中文 (1) & !OVSR_BANG!');
  const wtBase = path.join(root, 'wt-base');
  const runsDir = path.join(root, 'runs');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  const prevBang = process.env['OVSR_BANG'];
  try {
    process.env['OVSR_BANG'] = 'SHOULD_NOT_EXPAND';

    // 1. 构造纯 ASCII 本地 git.cmd 包装器（经 node 透传 argv 至真实 git.exe，免疫 CP437 中文路径乱码）
    const gitForwarder = path.join(binDir, 'git-forward.cjs');
    fs.writeFileSync(
      gitForwarder,
      [
        "const { spawnSync } = require('node:child_process');",
        `const realGit = ${JSON.stringify(realGitExe)};`,
        "const res = spawnSync(realGit, process.argv.slice(2), { stdio: 'inherit', windowsHide: true });",
        'if (res.error) { console.error(res.error.message); process.exit(1); }',
        'process.exit(res.status === null ? 1 : res.status);',
        '',
      ].join('\r\n'),
      'utf8',
    );
    const gitCmdPath = path.join(binDir, 'git.cmd');
    fs.writeFileSync(
      gitCmdPath,
      `@echo off\r\n"${process.execPath}" "%~dp0git-forward.cjs" %*\r\n`,
      'utf8',
    );

    // 初始化真实临时 Git 仓（含中文、空格、()、& 与 !OVSR_BANG!）
    git(repoDir, ['init']);
    git(repoDir, ['config', 'core.autocrlf', 'false']);
    fs.writeFileSync(path.join(repoDir, 'hello.txt'), 'world\n', 'utf8');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'init']);
    const baseCommit = git(repoDir, ['rev-parse', 'HEAD']);

    // 初始化含 %OVSR_BANG% 的真实 Git 仓库，分别实测 git.cmd 拒收与原生 git.exe 放行
    const pctRepoDir = path.join(root, 'repo %OVSR_BANG%');
    fs.mkdirSync(pctRepoDir, { recursive: true });
    git(pctRepoDir, ['init']);
    git(pctRepoDir, ['config', 'core.autocrlf', 'false']);
    fs.writeFileSync(path.join(pctRepoDir, 'hello.txt'), 'pct\n', 'utf8');
    git(pctRepoDir, ['add', '.']);
    git(pctRepoDir, ['commit', '-m', 'pct init']);
    const pctBaseCommit = git(pctRepoDir, ['rev-parse', 'HEAD']);

    // 经 PATH 仅含本地 git.cmd 跑通 probeWorkspace 与 createWorktreeManager 全链路
    await withPatchedPath(binDir, async () => {
      const probed = await probeWorkspace(repoDir);
      assert.equal(probed.gitState, 'git', '本地 git.cmd 应经共享 buildWinCmdSpawnSpec 正常探测');
      assert.ok(probed.checkoutKey.startsWith('git:'));

      const mgr = createWorktreeManager({ baseTempDir: wtBase, runsDir });
      const created = await mgr.createWorktree({ repoCwd: repoDir, baselineCommit: baseCommit });
      assert.equal(created.attached, true);
      const reattached = await mgr.attachExistingWorktree({
        worktreePath: created.worktreePath,
        expectedCheckoutRoot: repoDir,
        baselineCommit: baseCommit,
      });
      assert.equal(reattached.attached, true);
      const inspected = await mgr.inspectChanges({
        worktreePath: created.worktreePath,
        baselineCommit: baseCommit,
      });
      assert.equal(inspected.scopeClipped, true);
      await mgr.removeWorktree({ repoCwd: repoDir, worktreePath: created.worktreePath, force: true });

      // 若真实仓库路径含 %，git.cmd 必须 Fail-Closed 拒收（probeWorkspace 落 unknown，createWorktree 抛 INVALID_INPUT）
      const pctProbe = await probeWorkspace(pctRepoDir);
      assert.equal(pctProbe.gitState, 'unknown');
      await assert.rejects(
        () => mgr.createWorktree({ repoCwd: pctRepoDir, baselineCommit: pctBaseCommit }),
        (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      );
    });

    // 2. 实测 .cmd 空格+中文+()+&+^+!OVSR_BANG!+尾斜杠 逐字原样透传且不展开 !OVSR_BANG!（含小写 comspec）
    const echoScript = path.join(binDir, 'echo-argv.cjs');
    fs.writeFileSync(echoScript, 'console.log(JSON.stringify(process.argv.slice(2)));', 'utf8');
    const echoCmd = path.join(binDir, 'echo (1) & ^ !OVSR_BANG!.cmd');
    fs.writeFileSync(
      echoCmd,
      `@echo off\r\n"${process.execPath}" "%~dp0echo-argv.cjs" %*\r\n`,
      'utf8',
    );
    const trickyArgs = [
      '空格 中文 (1) & ^ !OVSR_BANG!',
      'C:\\路径 空格 (1)\\',
      'a&b',
      '^caret',
    ];
    const comspec = process.env['ComSpec'] ?? process.env['COMSPEC'] ?? 'cmd.exe';
    const childEnv: Record<string, string> = {
      comspec,
      OVSR_BANG: 'SHOULD_NOT_EXPAND',
    };
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = spawnManagedProcess(echoCmd, trickyArgs, {
        cwd: root,
        env: childEnv,
        windowsHide: true,
        platform: 'win32',
      });
      let out = '';
      let err = '';
      child.stdout?.on('data', (c: Buffer) => { out += c.toString('utf8'); });
      child.stderr?.on('data', (c: Buffer) => { err += c.toString('utf8'); });
      child.once('error', reject);
      child.once('close', (code) => {
        if (code === 0) resolve(out.trim());
        else reject(new Error(`echo.cmd 退出码 ${String(code)}: ${err}`));
      });
    });
    assert.deepEqual(JSON.parse(stdout), trickyArgs);

    // .cmd 参数含 % 或 " 时 Fail-Closed 抛 INVALID_INPUT
    for (const bad of ['%OVSR_BANG%', 'has"quote']) {
      assert.throws(
        () =>
          spawnManagedProcess(echoCmd, [bad], {
            cwd: root,
            env: childEnv,
            windowsHide: true,
            platform: 'win32',
          }),
        (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      );
    }

    // 3. 实测 hermes.cmd 探活经共享 buildWinCmdSpawnSpec 正常运行（含小写 comspec 与特殊字符目录）
    const hermesCmd = path.join(binDir, 'hermes.cmd');
    fs.writeFileSync(
      hermesCmd,
      `@echo off\r\n"${process.execPath}" "%~dp0echo-argv.cjs" %*\r\n`,
      'utf8',
    );
    const hermesProbe = await probeHermesCli({
      env: { PATH: binDir, comspec, OVSR_BANG: 'SHOULD_NOT_EXPAND' },
      commonPaths: [],
    });
    assert.equal(hermesProbe.available, true);
    assert.equal(hermesProbe.exe?.toLowerCase(), hermesCmd.toLowerCase());

    // 传入 AbortSignal 且 .cmd 路径含 % 被拒收时，必须平稳返回 hermes_probe_failed，严禁触发 TDZ ReferenceError
    const ac = new AbortController();
    const hermesPctProbe = await probeHermesCli({
      env: { comspec },
      signal: ac.signal,
      resolveExe: () => path.join(pctRepoDir, 'hermes.cmd'),
    });
    assert.equal(hermesPctProbe.available, false);
    assert.equal(hermesPctProbe.reason, 'hermes_probe_failed');

    // 4. 原生 git.exe 经 probeWorkspace 与 createWorktreeManager 真实生产入口放行含 %OVSR_BANG% 的仓库路径且不展开
    await withPatchedPath(path.dirname(realGitExe), async () => {
      const nativeProbe = await probeWorkspace(pctRepoDir);
      assert.equal(nativeProbe.gitState, 'git', '原生 git.exe 应放行含 % 的仓库路径');
      assert.ok(nativeProbe.checkoutRoot.includes('%OVSR_BANG%'), '路径中的 %OVSR_BANG% 不得被展开');
      assert.equal(nativeProbe.checkoutRoot.includes('SHOULD_NOT_EXPAND'), false);

      const nativeMgr = createWorktreeManager({ baseTempDir: wtBase, runsDir });
      const wt = await nativeMgr.createWorktree({
        repoCwd: pctRepoDir,
        baselineCommit: pctBaseCommit,
      });
      assert.equal(wt.attached, true);
      const reattached = await nativeMgr.attachExistingWorktree({
        worktreePath: wt.worktreePath,
        expectedCheckoutRoot: pctRepoDir,
        baselineCommit: pctBaseCommit,
      });
      assert.equal(reattached.attached, true);
      const inspected = await nativeMgr.inspectChanges({
        worktreePath: wt.worktreePath,
        baselineCommit: pctBaseCommit,
      });
      assert.equal(inspected.scopeClipped, true);
      await nativeMgr.removeWorktree({ repoCwd: pctRepoDir, worktreePath: wt.worktreePath, force: true });
    });

    // 5. 若本机存在真实 Microsoft\WindowsApps\hermes.exe 别名，实测真实 fs 下 isExecutableFile 放行；仓库目录链接仍拒收
    const repoJunction = path.resolve('node_modules', '@ovsr', 'protocol');
    assert.equal(isExecutableFile(repoJunction), false);
    const realWinAppsHermes = path.join(
      process.env['LOCALAPPDATA'] ?? '',
      'Microsoft',
      'WindowsApps',
      'hermes.exe',
    );
    let hasRealWinAppsHermes = false;
    if (process.env['LOCALAPPDATA']) {
      try {
        hasRealWinAppsHermes = fs.lstatSync(realWinAppsHermes).isSymbolicLink();
      } catch {
        hasRealWinAppsHermes = false;
      }
    }
    if (hasRealWinAppsHermes) {
      assert.equal(isExecutableFile(realWinAppsHermes), true);
    }
  } finally {
    if (prevBang === undefined) delete process.env['OVSR_BANG'];
    else process.env['OVSR_BANG'] = prevBang;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Wave 3：freezeDelivery 全部 6 类落盘走异步原子写且 files.json 严格最后落盘，写失败必清 .tmp', async () => {
  const { root, repo, baseCommit } = initTempGitRepo();
  const baseTempDir = path.join(root, 'wt-temp');
  const runsDir = path.join(root, 'runs-v4');
  fs.mkdirSync(runsDir, { recursive: true });
  try {
    const mgr = createWorktreeManager({ baseTempDir, runsDir });
    const wt = await mgr.createWorktree({
      repoCwd: repo,
      baselineCommit: baseCommit,
      nameHint: 'w3-async-freeze',
      scope: ['.'],
    });
    fs.writeFileSync(path.join(wt.worktreePath, 'pkg', 'a.ts'), 'export const a = 42;\n', 'utf8');
    fs.writeFileSync(path.join(wt.worktreePath, 'pkg', 'added.ts'), 'export const added = 1;\n', 'utf8');
    fs.writeFileSync(path.join(wt.worktreePath, 'pkg', 'shot.png'), VALID_PNG);

    const renameOrder: string[] = [];
    const origRename = fsp.rename;
    const origWriteFile = fsp.writeFile;
    const runId = 'run-w3-freeze-order';
    const expectedRunDir = path.join(fs.realpathSync.native(runsDir), runId);

    fsp.rename = (async (oldP: fs.PathLike, newP: fs.PathLike) => {
      const target = String(newP);
      if (target.startsWith(expectedRunDir)) {
        renameOrder.push(path.relative(expectedRunDir, target).replaceAll('\\', '/'));
      }
      return origRename(oldP, newP);
    }) as typeof fsp.rename;

    try {
      await mgr.freezeDelivery({
        runId,
        worktreePath: wt.worktreePath,
        baselineCommit: baseCommit,
        runsDir,
        reportText: '# freeze report\n',
        beforeImages: [
          {
            assetId: 'before-1',
            mimeType: 'image/png',
            path: 'pkg/before.png',
            bytes: VALID_PNG.length,
            data: VALID_PNG,
          },
        ],
      });
    } finally {
      fsp.rename = origRename;
    }

    assert.deepEqual(
      renameOrder,
      [
        'diff.patch',
        'report.md',
        'added/pkg/added.ts',
        'added/pkg/shot.png',
        'images/before-1.png',
        'images/after-1.png',
        'files.json',
      ],
      '全部 6 处异步原子落盘必须按序完成且 files.json 严格作为提交标记最后落盘',
    );

    // 写 files.json 的 .tmp 中途抛错：必清 .tmp 且不留下已提交的 files.json
    const failRunId = 'run-w3-freeze-fail';
    const failRunDir = path.join(fs.realpathSync.native(runsDir), failRunId);
    let sawTmp = '';
    fsp.writeFile = (async (p: fs.PathLike, data: unknown, opts?: unknown) => {
      if (typeof p === 'string' && p.includes(`${failRunId}${path.sep}files.json.`) && p.endsWith('.tmp')) {
        sawTmp = p;
        await origWriteFile(p, '{"partial":');
        const err = new Error('simulated disk full') as NodeJS.ErrnoException;
        err.code = 'ENOSPC';
        throw err;
      }
      return origWriteFile(p as never, data as never, opts as never);
    }) as typeof fsp.writeFile;

    try {
      await assert.rejects(
        () =>
          mgr.freezeDelivery({
            runId: failRunId,
            worktreePath: wt.worktreePath,
            baselineCommit: baseCommit,
            runsDir,
            reportText: '# freeze report\n',
          }),
        (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOSPC',
      );
    } finally {
      fsp.writeFile = origWriteFile;
    }
    assert.ok(sawTmp.length > 0);
    assert.equal(fs.existsSync(sawTmp), false, '失败时必须清理 files.json 临时文件');
    assert.equal(fs.existsSync(path.join(failRunDir, 'files.json')), false, '写入失败不得留下已提交的 files.json');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
