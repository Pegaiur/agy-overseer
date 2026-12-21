// AGY ACP 工作树接线、产物冻结、Git 状态解析、上游来源上下文 containment 与 sourceMode="changes" 单测（零真实 child_process）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAgyAcp } from '../../../src/adapters/agy-acp.mjs';
import { createWorktreeManager } from '../../../src/adapters/worktrees.mjs';
import { assertNoLeaks } from '../../support/asserts.mjs';
import { withTempDir } from '../../support/env.mjs';
import { createAcpRecorder, createFakeAcpProcess } from '../../support/fakes/acp-proc.mjs';
import { PNG, createAcpHarness, directSpec, implementationSpec, makeFakeWorktrees } from './_agy-fixture.mjs';

test('1. P1-11 & P0-05：NUL 中文路径冻结、无 sha256、inspectChanges 去 AD/冲突、严格抛错与空报告语义', async (t) => {
  const tmpDir = withTempDir(t, 'agy-acp-nul-');
  const wt1 = path.join(tmpDir, 'wt1');
  const chinese = '中文新增.txt';
  const image = '图标.png';
  const tracked = '中文变更.txt';
  fs.mkdirSync(wt1, { recursive: true });
  fs.writeFileSync(path.join(wt1, chinese), '中文内容');
  fs.writeFileSync(path.join(wt1, image), PNG);
  const rawDiff = `diff --git a/${tracked} b/${tracked}\n--- a/${tracked}\n+++ b/${tracked}\n@@ -1 +1 @@\n+${'x'.repeat(70 * 1024)}\n+中文 diff`;
  const m1 = createWorktreeManager({
    baseTempDir: tmpDir,
    execGit: async (args) => {
      if (args[0] === 'status') return { exitCode: 0, stdout: `?? ${chinese}\0?? ${image}\0 M ${tracked}\0`, stderr: '' };
      if (args[0] === 'diff' && args.includes('--name-status')) return { exitCode: 0, stdout: `M\0${tracked}\0`, stderr: '' };
      if (args[0] === 'diff') return { exitCode: 0, stdout: rawDiff, stderr: '' };
      return { exitCode: 0, stdout: `${chinese}\0${image}\0`, stderr: '' };
    },
  });
  const c1 = await m1.inspectChanges({ worktreePath: wt1, baselineCommit: 'abc123', scope: [chinese, image, tracked] });
  assert.deepEqual(c1.added, [chinese, image].sort());
  assert.equal(c1.rawDiff, rawDiff);
  assert.equal(Object.hasOwn(c1, 'diffText'), false);
  const f1 = await m1.freezeArtifacts({ runId: 'run-chinese', runsDir: path.join(tmpDir, 'runs'), worktreePath: wt1, changes: c1, reportText: '完成' });
  assert.equal(fs.readFileSync(path.join(f1.artifactDir, 'added', chinese), 'utf8'), '中文内容');
  assert.equal(fs.readFileSync(f1.diffPath, 'utf8'), rawDiff);
  assert.ok(JSON.parse(fs.readFileSync(f1.filesPath, 'utf8')).addedFiles.every((item) => !Object.hasOwn(item, 'sha256')));
  assert.equal(f1.afterEvidences.find((item) => item.label.includes(image)).label, `新增或修改的图片（${image}）`);

  const wt2 = path.join(tmpDir, 'wt2');
  fs.mkdirSync(wt2, { recursive: true });
  const gitInvocations = [];
  const m2 = createWorktreeManager({
    baseTempDir: tmpDir,
    execGit: async (args) => {
      gitInvocations.push(args);
      if (args[0] === 'diff' && args.includes('--name-status')) return { exitCode: 0, stdout: 'D\0same.txt\0M\0kept.txt\0', stderr: '' };
      if (args[0] === 'diff') return { exitCode: 0, stdout: 'diff --git a/kept.txt b/kept.txt\n+ok\n', stderr: '' };
      if (args[0] === 'ls-files') return { exitCode: 0, stdout: 'same.txt\0fresh.txt\0', stderr: '' };
      throw new Error(`inspectChanges 不应调用 git ${args.join(' ')}`);
    },
  });
  const c2 = await m2.inspectChanges({ worktreePath: wt2, baselineCommit: 'base001', scope: ['kept.txt', 'same.txt', 'fresh.txt'] });
  assert.equal(gitInvocations.some((a) => a[0] === 'status'), false);
  assert.deepEqual(c2.deleted, []);
  assert.deepEqual(c2.added, ['fresh.txt', 'same.txt']);
  assert.deepEqual(c2.changed, ['kept.txt']);

  const badPathMgr = createWorktreeManager({
    baseTempDir: tmpDir,
    execGit: async (args) => (args[0] === 'diff' && args.includes('--name-status') ? { exitCode: 0, stdout: 'A\0../evil.txt\0', stderr: '' } : { exitCode: 0, stdout: '', stderr: '' }),
  });
  await assert.rejects(badPathMgr.inspectChanges({ worktreePath: wt2, baselineCommit: 'base001', scope: [] }), /上跳|INVALID_INPUT/);
  await assert.rejects(m2.freezeArtifacts({ runId: 'run-missing-added', runsDir: path.join(tmpDir, 'runs'), worktreePath: wt2, changes: { changed: [], added: ['missing-file.txt'], deleted: [], outOfScope: [], rawDiff: '' } }), /新增文件缺失/);

  const emptyOut = await createAcpHarness(tmpDir, { server: { onPrompt(msg, io) { io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }); } }, worktreeOpts: { changed: [], added: [], deleted: [], rawDiff: '', dirtyScopedFiles: ['src/app.mjs'] } }).run(implementationSpec(tmpDir, 'run-wt-empty'));
  assert.equal(emptyOut.status, 'unknown');
  assert.equal(emptyOut.reason, 'missing_report');
  assert.deepEqual(emptyOut.result.changed, []);
  assert.deepEqual(emptyOut.result.warnings, ['dirty_baseline']);

  const delOut = await createAcpHarness(tmpDir, { server: { onPrompt(msg, io) { io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }); } }, worktreeOpts: { changed: [], added: [], deleted: ['old.mjs'], rawDiff: '' } }).run(implementationSpec(tmpDir, 'run-wt-del-only'));
  assert.equal(delOut.status, 'completed');
  assert.deepEqual(delOut.result.deleted, ['old.mjs']);

  const freezeFailOut = await createAcpHarness(tmpDir, {
    server: {
      onPrompt(msg, io) {
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '报告内容' } } } });
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      },
    },
    worktreeOpts: { changed: ['src/app.mjs'], dirtyScopedFiles: ['src/app.mjs'], freezeThrows: true },
  }).run(implementationSpec(tmpDir, 'run-freeze-fail'));
  assert.equal(freezeFailOut.status, 'unknown');
  assert.equal(freezeFailOut.reason, 'artifact_freeze_failed');
  assert.deepEqual(freezeFailOut.result.changed, ['src/app.mjs']);
  assert.deepEqual(freezeFailOut.result.warnings, ['dirty_baseline']);
  assert.equal(freezeFailOut.result.diffPath, undefined);
  assert.equal(freezeFailOut.result.filesPath, undefined);
});

test('2. worktrees 管理：--show-toplevel、非 Git/子目录缺失 HEAD、空 scope、超时、目录清理与 inspectGitStatus', async (t) => {
  const tmpDir = withTempDir(t, 'agy-acp-wt-');
  const repoRoot = path.join(tmpDir, 'repo');
  const subDir = path.join(repoRoot, 'packages', 'sub');
  const nonGitDir = path.join(tmpDir, 'non-git');
  fs.mkdirSync(subDir, { recursive: true });
  fs.mkdirSync(nonGitDir, { recursive: true });

  const calls = [];
  const manager = createWorktreeManager({
    baseTempDir: tmpDir,
    execGit: async (args, cwd) => {
      calls.push({ args, cwd });
      if (args[0] === 'rev-parse' && args.includes('--show-toplevel')) {
        return cwd.toLowerCase() === nonGitDir.toLowerCase()
          ? { exitCode: 128, stdout: '', stderr: 'fatal: not a git repository' }
          : { exitCode: 0, stdout: `${repoRoot}\n`, stderr: '' };
      }
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { exitCode: 0, stdout: 'abc1234\n', stderr: '' };
      if (args[0] === 'status') return { exitCode: 0, stdout: ' M src/App.mjs\0 M docs/a.md\0', stderr: '' };
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });
  const prepared = await manager.prepareWorktree({ projectRoot: repoRoot, runId: 'run-dirty', scope: process.platform === 'win32' ? ['SRC/app.mjs'] : ['src/App.mjs'] });
  assert.deepEqual(prepared.dirtyScopedFiles, ['src/App.mjs']);
  assert.equal(prepared.worktreePath.endsWith('wt-run-dirty'), true);
  assert.equal(calls.some((c) => c.args.includes('--abbrev-ref')), false);
  assert.equal(calls.some((c) => c.args[0] === 'worktree' && c.args[1] === 'add' && c.args[2] === '--detach'), true);
  assert.deepEqual((await manager.prepareWorktree({ projectRoot: repoRoot, runId: 'run-dirty-all', scope: [] })).dirtyScopedFiles, ['src/App.mjs', 'docs/a.md']);

  await assert.rejects(manager.prepareWorktree({ projectRoot: nonGitDir, runId: 'run-nongit', scope: [] }), (err) => err.code === 'worktree_prepare_failed' && err.message.length <= 240);
  await assert.rejects(
    manager.prepareWorktree({ projectRoot: subDir, runId: 'run-subdir', scope: [] }),
    (err) => err.code === 'worktree_prepare_failed' && err.message.includes('packages/sub') && err.message.includes('不存在') && err.message.includes('已拒绝退回直写') && typeof err.plannedWorktreePath === 'string',
  );

  const acpAdapter = createAgyAcp({ resolveExe: () => 'fake-agy.exe', worktrees: manager, spawnProcess: () => { throw new Error('准备失败不应启动子进程'); } });
  const failOutcome = await acpAdapter.start(implementationSpec(nonGitDir, 'run-nongit-acp'), createAcpRecorder().ctx).done;
  assert.equal(failOutcome.status, 'failed');
  assert.equal(failOutcome.reason, 'worktree_prepare_failed');
  assert.ok(failOutcome.message.length > 0 && failOutcome.message.length <= 240);

  const timeoutMgr = createWorktreeManager({ baseTempDir: tmpDir, gitTimeoutMs: 15, execGit: () => new Promise(() => {}) });
  await assert.rejects(timeoutMgr.prepareWorktree({ projectRoot: repoRoot, runId: 'run-timeout', scope: ['src'] }), (err) => err.code === 'worktree_prepare_failed' && /超时/.test(err.message));

  const gemDir = manager.createIsolatedGeminiDir('cleanup-case');
  assert.throws(() => manager.createIsolatedGeminiDir('cleanup-case'), /EEXIST|exist/i);
  assert.throws(() => manager.cleanupIsolatedGeminiDir(path.join(gemDir, 'nested')), /直接子目录/);
  assert.throws(() => manager.cleanupIsolatedGeminiDir(path.join(tmpDir, 'wt-run-dirty')), /直接子目录/);
  assert.throws(() => manager.cleanupIsolatedGeminiDir(path.join(os.tmpdir(), 'gemini-other')), /直接子目录/);
  manager.cleanupIsolatedGeminiDir(gemDir);
  assert.equal(fs.existsSync(gemDir), false);

  // P1-02：inspectGitStatus 超 512 字符、前导空格、__proto__ null-proto 字典与非法路径拒收
  const deepRel = `${'nested-segment/'.repeat(36)}deep-file.mjs`;
  const leadingSpaceRel = ' leading-space.txt';
  const wtValid = createWorktreeManager({
    baseTempDir: tmpDir,
    runsDir: path.join(tmpDir, 'runs'),
    execGit: async (args) => (args[0] === 'rev-parse' ? { exitCode: 0, stdout: `${repoRoot}\n`, stderr: '' } : { exitCode: 0, stdout: `?? ${deepRel}\0 M ${leadingSpaceRel}\0?? __proto__\0`, stderr: '' }),
  });
  const okSnap = await wtValid.inspectGitStatus(repoRoot);
  assert.equal(okSnap.ok, true);
  assert.ok(Object.hasOwn(okSnap.entries, deepRel));
  assert.ok(Object.hasOwn(okSnap.entries, leadingSpaceRel));
  assert.ok(Object.hasOwn(okSnap.entries, '__proto__'));
  assert.equal(Object.getPrototypeOf(okSnap.entries), null);

  for (const badStdout of ['?? ../escape.txt\0', '?? C:/outside.txt\0', ' M truncated-without-nul']) {
    const wtBad = createWorktreeManager({
      baseTempDir: tmpDir,
      runsDir: path.join(tmpDir, 'runs'),
      execGit: async (args) => (args[0] === 'rev-parse' ? { exitCode: 0, stdout: `${repoRoot}\n`, stderr: '' } : { exitCode: 0, stdout: badStdout, stderr: '' }),
    });
    const badSnap = await wtBad.inspectGitStatus(repoRoot);
    assert.equal(badSnap.ok, false);
    assert.equal(badSnap.error, 'git_path_unparseable');
  }
});

test('3. ACP 上游来源上下文与 containment 校验：三类 isolation、null/undefined、6144B 边界、中文跨界与缺口', async (t) => {
  const tmpDir = withTempDir(t, 'agy-acp-containment-');
  const runsDir = path.join(tmpDir, 'runs');
  const srcDir = path.join(runsDir, 'src-run-1');
  const outsideDir = path.join(tmpDir, 'outside');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  const insideReport = path.join(srcDir, 'report.md');
  const outsideSecret = path.join(outsideDir, 'secret.md');
  fs.writeFileSync(insideReport, 'VALID_UPSTREAM_REPORT', 'utf8');
  fs.writeFileSync(outsideSecret, 'TOP_SECRET_OUTSIDE_FILE', 'utf8');

  async function runWithSource(sourceRun, extraInput = {}) {
    let promptSeen = '';
    const harness = createAcpHarness(tmpDir, {
      server: {
        onPrompt(msg, io) {
          promptSeen = msg.params?.prompt?.find((b) => b.type === 'text')?.text || '';
          io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } } } });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        },
      },
    });
    const out = await harness.run({ ...directSpec(tmpDir, `run-c-${Math.random().toString(36).slice(2, 7)}`, extraInput), runsDir, sourceRun });
    assert.equal(out.status, 'completed');
    return promptSeen;
  }

  const legacyPrompt = await runWithSource({ runId: 'src-run-1', result: { reportPath: insideReport } });
  assert.ok(legacyPrompt.includes('[来源运行] runId=src-run-1'));
  assert.ok(legacyPrompt.includes('[来源状态] status=未提供 · reason=未提供 · isolation=未提供'));
  assert.ok(legacyPrompt.includes('尚需核实'));
  assert.ok(legacyPrompt.includes('[上游参考报告摘录]\nVALID_UPSTREAM_REPORT'));
  assert.equal(legacyPrompt.includes('[上游参考截断]'), false);

  const directSrcPrompt = await runWithSource({ runId: 'src-run-1', status: 'completed', reason: 'completed', isolation: 'direct', result: { reportPath: insideReport } }, { scope: ['src/a.mjs'], prompt: '下游原始指令' });
  assert.ok(directSrcPrompt.includes('[来源状态] status=completed · reason=completed · isolation=direct'));
  assert.equal(directSrcPrompt.includes('Diff'), false);
  assert.ok(
    directSrcPrompt.indexOf('[参考路径] src/a.mjs') < directSrcPrompt.indexOf('[来源运行] runId=src-run-1') &&
      directSrcPrompt.indexOf('[来源运行] runId=src-run-1') < directSrcPrompt.indexOf('[来源状态]') &&
      directSrcPrompt.indexOf('[来源状态]') < directSrcPrompt.indexOf('[来源说明]') &&
      directSrcPrompt.indexOf('[来源说明]') < directSrcPrompt.indexOf('[上游参考报告摘录]') &&
      directSrcPrompt.indexOf('[上游参考报告摘录]') < directSrcPrompt.indexOf('下游原始指令'),
  );

  const wtSrcPrompt = await runWithSource({ runId: 'src-run-1', status: 'completed', reason: 'completed', isolation: 'worktree', result: { reportPath: insideReport } });
  assert.ok(wtSrcPrompt.includes('未读取 Diff、变更清单与新增文件'));

  const gptSrcPrompt = await runWithSource({ runId: 'src-run-1', status: 'completed', reason: null, isolation: null, result: { reportPath: insideReport } });
  assert.ok(gptSrcPrompt.includes('[来源状态] status=completed · reason=null · isolation=null'));
  assert.equal(gptSrcPrompt.includes('未提供'), false);

  for (const [st, rsn] of [['failed', 'test_failed'], ['blocked', 'permission_rejected'], ['cancelled', 'cancelled'], ['unknown', 'forced_stop']]) {
    const p = await runWithSource({ runId: 'src-run-1', status: st, reason: rsn, isolation: 'worktree', result: { reportPath: insideReport } });
    assert.ok(p.includes(`[来源状态] status=${st} · reason=${rsn} · isolation=worktree`));
    assert.ok(p.includes('尚需核实'));
    assert.ok(p.includes('VALID_UPSTREAM_REPORT'));
  }

  const exactDir = path.join(runsDir, 'src-run-exact');
  fs.mkdirSync(exactDir, { recursive: true });
  const exact6144 = path.join(exactDir, 'report.md');
  fs.writeFileSync(exact6144, 'A'.repeat(6144), 'utf8');
  assert.equal((await runWithSource({ runId: 'src-run-exact', status: 'completed', reason: 'completed', isolation: 'direct', result: { reportPath: exact6144 } })).includes('[上游参考截断]'), false);

  const crossDir = path.join(runsDir, 'src-run-cross');
  fs.mkdirSync(crossDir, { recursive: true });
  const crossUtf8 = path.join(crossDir, 'report.md');
  fs.writeFileSync(crossUtf8, `${'B'.repeat(6143)}中`, 'utf8');
  const crossPrompt = await runWithSource({ runId: 'src-run-cross', status: 'completed', reason: 'completed', isolation: 'direct', result: { reportPath: crossUtf8 } });
  assert.equal(crossPrompt.includes('\uFFFD'), false);
  assert.ok(crossPrompt.includes('[上游参考截断] 已包含 6143/6146 B，末尾可能缺失'));

  const spacesDir = path.join(runsDir, 'src-run-spaces');
  fs.mkdirSync(spacesDir, { recursive: true });
  const leadingSpaces = path.join(spacesDir, 'report.md');
  fs.writeFileSync(leadingSpaces, `${' '.repeat(6144)}LATE_BODY`, 'utf8');
  const blankHeadPrompt = await runWithSource({ runId: 'src-run-spaces', status: 'completed', reason: 'completed', isolation: 'direct', result: { reportPath: leadingSpaces } });
  assert.equal(blankHeadPrompt.includes('[上游参考报告摘录]'), false);
  assert.equal(blankHeadPrompt.includes('[上游参考截断]'), false);
  assert.ok(blankHeadPrompt.includes('[上游参考缺口]') && blankHeadPrompt.includes('6144'));

  const emptyDir = path.join(runsDir, 'src-run-empty');
  fs.mkdirSync(emptyDir, { recursive: true });
  const emptyReport = path.join(emptyDir, 'report.md');
  fs.writeFileSync(emptyReport, '   \n\t  ', 'utf8');
  assert.ok((await runWithSource({ runId: 'src-run-empty', result: { reportPath: emptyReport } })).includes('为空'));

  const escapePrompt = await runWithSource({ runId: 'src-run-1', result: { reportPath: outsideSecret } });
  assertNoLeaks(escapePrompt, ['TOP_SECRET_OUTSIDE_FILE', outsideSecret], '越界报告缺口');
  assert.ok(escapePrompt.includes('越界'));

  const missingDir = path.join(runsDir, 'src-run-missing');
  fs.mkdirSync(missingDir, { recursive: true });
  assert.ok((await runWithSource({ runId: 'src-run-missing', result: { reportPath: path.join(missingDir, 'report.md') } })).includes('缺失'));
});

test('4. sourceMode="changes" 前置阻断矩阵与 direct 核查（旧现场已移走零建树、缺件启前阻断）', async (t) => {
  const tmpDir = withTempDir(t, 'agy-acp-changes-');
  const runsDir = path.join(tmpDir, 'runs');
  const projRoot = path.join(tmpDir, 'repo');
  fs.mkdirSync(projRoot, { recursive: true });
  const srcRunId = 'run-acp-wt-src';
  const srcArchive = path.join(runsDir, srcRunId);
  const addedFile = path.join(srcArchive, 'added', 'src', 'piece.mjs');
  fs.mkdirSync(path.dirname(addedFile), { recursive: true });
  fs.writeFileSync(addedFile, 'export const piece = 1;\n', 'utf8');
  const reportPath = path.join(srcArchive, 'report.md');
  fs.writeFileSync(reportPath, 'SECRET_ACP_SOURCE_REPORT', 'utf8');
  const diffPath = path.join(srcArchive, 'diff.patch');
  fs.writeFileSync(diffPath, '--- a/src/m.mjs\n+++ b/src/m.mjs\n@@ -1 +1 @@\n-before\n+after\n', 'utf8');
  const filesPath = path.join(srcArchive, 'files.json');
  fs.writeFileSync(filesPath, JSON.stringify({ changed: ['src/m.mjs'], added: ['src/piece.mjs'], deleted: [], outOfScope: ['SECRET_ACP_OOS.txt'], addedFiles: [{ path: 'src/piece.mjs', frozenPath: addedFile, bytes: 24, truncated: false }] }), 'utf8');

  const blockCases = [
    { name: 'source_run_missing', spec: { runId: 'run-blk-missing', runsDir, project: { projectId: 'dev', root: projRoot }, input: { profile: 'worker', isolation: 'worktree', prompt: '盲审', sourceRunId: 'missing-id', sourceMode: 'changes' }, sourceRun: null }, expectedReason: 'source_run_missing' },
    { name: 'source_project_mismatch', spec: { runId: 'run-blk-proj', runsDir, project: { projectId: 'dev', root: projRoot }, input: { profile: 'worker', isolation: 'worktree', prompt: '盲审', sourceRunId: srcRunId, sourceMode: 'changes' }, sourceRun: { runId: srcRunId, projectId: 'other-proj', projectRoot: path.join(tmpDir, 'other-repo'), isolation: 'worktree', result: { filesPath, diffPath } } }, expectedReason: 'source_project_mismatch' },
    { name: 'source_isolation_unsupported', spec: { runId: 'run-blk-iso', runsDir, project: { projectId: 'dev', root: projRoot }, input: { profile: 'worker', isolation: 'worktree', prompt: '盲审', sourceRunId: srcRunId, sourceMode: 'changes' }, sourceRun: { runId: srcRunId, projectId: 'dev', projectRoot: projRoot, isolation: 'direct', result: { filesPath, diffPath } } }, expectedReason: 'source_isolation_unsupported' },
    { name: 'source_artifacts_unavailable', spec: { runId: 'run-blk-art', runsDir, project: { projectId: 'dev', root: projRoot }, input: { profile: 'worker', isolation: 'worktree', prompt: '盲审', sourceRunId: srcRunId, sourceMode: 'changes' }, sourceRun: { runId: srcRunId, projectId: 'dev', projectRoot: projRoot, isolation: 'worktree', result: { filesPath, diffPath: reportPath } } }, expectedReason: 'source_artifacts_unavailable' },
  ];
  for (const tc of blockCases) {
    let prepareCalls = 0;
    let createGeminiCalls = 0;
    let spawnCalls = 0;
    const adapter = createAgyAcp({
      resolveExe: () => 'fake-agy.exe',
      worktrees: {
        async prepareWorktree() { prepareCalls += 1; throw new Error('不应建树'); },
        createIsolatedGeminiDir() { createGeminiCalls += 1; throw new Error('不应建目录'); },
        cleanupIsolatedGeminiDir() {},
      },
      spawnProcess() { spawnCalls += 1; throw new Error('不应起进程'); },
    });
    const out = await adapter.start(tc.spec, createAcpRecorder().ctx).done;
    assert.equal(out.status, 'blocked', tc.name);
    assert.equal(out.reason, tc.expectedReason, tc.name);
    assert.equal(prepareCalls, 0, tc.name);
    assert.equal(createGeminiCalls, 0, tc.name);
    assert.equal(spawnCalls, 0, tc.name);
  }

  let prepareCalls = 0;
  const baseWt = makeFakeWorktrees(tmpDir);
  const wt = { ...baseWt, async prepareWorktree(...args) { prepareCalls += 1; return baseWt.prepareWorktree(...args); } };
  const seenCwds = [];
  const seenPrompts = [];
  const hOk = createAcpHarness(tmpDir, {
    worktrees: wt,
    server: {
      sessionId: 'sess-d7-ok',
      initial: { model: 'gemini-helium', thought: 'high', mode: 'auto' },
      onPrompt(msg, io) {
        seenPrompts.push(msg.params.prompt[0].text);
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-d7-ok', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'D7 核查完成。' } } } });
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      },
    },
    onSpawn(opts) { seenCwds.push(opts.cwd); },
    onClientMsg(msg, io, { server }) { if (msg.method === 'session/new') seenCwds.push(msg.params.cwd); server.handler(msg, io); },
  });
  const okOut = await hOk.run({
    runId: 'run-d7-check-ok',
    runsDir,
    project: { projectId: 'dev', root: projRoot },
    input: { purpose: 'research', profile: 'worker', isolation: 'direct', sourceRunId: srcRunId, sourceMode: 'changes', prompt: '请只读对照 HEAD 核查冻结变更。' },
    sourceRun: { runId: srcRunId, projectId: 'dev', projectRoot: projRoot, status: 'failed', reason: 'timeout', isolation: 'worktree', title: 'SECRET_ACP_TITLE', worktree: 'C:\\secret\\acp-wt', result: { preview: 'SECRET_ACP_PREVIEW', reportPath, filesPath, diffPath } },
  });
  assert.equal(okOut.status, 'completed');
  assert.equal(prepareCalls, 0);
  assert.deepEqual(seenCwds, [projRoot, projRoot]);
  assert.ok(seenPrompts[0].includes('+after'));
  assert.ok(seenPrompts[0].includes('export const piece = 1;'));
  assertNoLeaks(seenPrompts[0], ['SECRET_ACP_SOURCE_REPORT', 'SECRET_ACP_TITLE', 'SECRET_ACP_PREVIEW', 'SECRET_ACP_OOS.txt', 'C:\\secret\\acp-wt', diffPath, filesPath, reportPath, addedFile, srcArchive]);

  fs.unlinkSync(diffPath);
  let spawns = 0;
  const hMiss = createAcpHarness(tmpDir, {
    worktrees: wt,
    spawnProcess: () => { spawns += 1; return createFakeAcpProcess(hOk.server.handler); },
  });
  const missOut = await hMiss.run({
    runId: 'run-d7-check-miss',
    runsDir,
    project: { projectId: 'dev', root: projRoot },
    input: { purpose: 'research', profile: 'worker', isolation: 'direct', sourceRunId: srcRunId, sourceMode: 'changes', prompt: '核查缺件' },
    sourceRun: { runId: srcRunId, projectId: 'dev', projectRoot: projRoot, status: 'failed', reason: 'timeout', isolation: 'worktree', result: { filesPath, diffPath } },
  });
  assert.equal(missOut.status, 'blocked');
  assert.equal(missOut.reason, 'source_artifacts_unavailable');
  assert.equal(prepareCalls, 0);
  assert.equal(spawns, 0);
});
