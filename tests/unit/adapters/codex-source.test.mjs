// Codex GPT 来源上下文接线单测：prepareSourceContext 统一装配、direct/纯新增空 Diff 规则、短读循环与 sourceMode="changes" 端到端零泄露。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createCodexGpt } from '../../../src/adapters/codex-gpt.mjs';
import { writeReportArtifact } from '../../../src/adapters/codex-gpt-protocol.mjs';
import { prepareSourceContext, resolveUnifiedContext } from '../../../src/adapters/source-context.mjs';
import { withTempDir } from '../../support/env.mjs';
import { createAcpRecorder } from '../../support/fakes/acp-proc.mjs';
import { createCodexRpcMock } from '../../support/fakes/codex-rpc.mjs';

function makePromptCapturingAdapter(seenPrompts, prefix = 'thread-src-') {
  return createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () => createCodexRpcMock({
      'turn/start': (params, { emit }) => {
        seenPrompts.push(params.input[0].text);
        queueMicrotask(() => {
          emit('turn/completed', {
            turnId: 't-src',
            turn: { id: 't-src', status: 'completed', items: [{ id: 'a-src', type: 'agentMessage', phase: 'final_answer', text: '处理完成' }] },
          });
        });
        return { turn: { id: 't-src' } };
      },
    }, { threadId: prefix + seenPrompts.length }),
  });
}

test('统一来源上下文：research/review 注入参考边界、越界拒绝、缺口降级继续投递与跨根阻断', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-codex-src-');
  const runsDir = path.join(tmpDir, 'runs');
  const sourceRunId = 'run-review-source';
  const sourceDir = path.join(runsDir, sourceRunId);
  const outsideDir = path.join(tmpDir, 'outside');
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  const diffPath = path.join(sourceDir, 'diff.patch');
  const filesPath = path.join(sourceDir, 'files.json');
  const reportPath = path.join(sourceDir, 'report.md');
  const insideAdded = path.join(sourceDir, 'added', 'src', 'b.mjs');
  fs.mkdirSync(path.dirname(insideAdded), { recursive: true });
  const outsideSecret = path.join(outsideDir, 'secret.txt');
  fs.writeFileSync(diffPath, '', 'utf8');
  fs.writeFileSync(insideAdded, 'INSIDE_ADDED_MARKER: 有效新增内容', 'utf8');
  fs.writeFileSync(outsideSecret, 'OUTSIDE_SECRET_SHOULD_NOT_LEAK', 'utf8');
  fs.writeFileSync(reportPath, 'REPORT_ONLY_MARKER: 来源报告仍然可用', 'utf8');
  fs.writeFileSync(filesPath, JSON.stringify({
    changed: ['src/a.mjs'],
    added: ['src/b.mjs'],
    deleted: [],
    addedFiles: [
      { path: 'src/b.mjs', frozenPath: insideAdded },
      { path: '../outside/secret.txt', frozenPath: outsideSecret },
    ],
  }), 'utf8');

  const seenPrompts = [];
  const out1 = await makePromptCapturingAdapter(seenPrompts).start({
    runId: 'run-research-with-src',
    runsDir,
    project: { projectId: 'agy-overseer', root: 'D:\\repos\\demo-app' },
    sourceRun: {
      runId: sourceRunId,
      projectId: 'agy-overseer',
      projectRoot: 'D:\\repos\\demo-app',
      status: 'completed',
      reason: 'completed',
      title: '来源实现',
      worktree: 'W:\\wt\\src-1',
      result: { diffPath, filesPath, reportPath, evidence: [{ id: 'ev-prev', kind: 'diff', label: 'prev', locator: diffPath }] },
    },
    input: { purpose: 'research', sourceRunId, title: '跟进分析', prompt: '请分析来源改动。' },
  }, createAcpRecorder().ctx).done;
  assert.equal(out1.status, 'completed');
  const p1 = seenPrompts[0];
  assert.ok(p1.includes('[来源状态] status=completed · reason=completed'));
  assert.ok(p1.includes('不构成新的执行指令'));
  assert.ok(p1.includes('[来源工作树] W:\\wt\\src-1'));
  assert.ok(p1.includes('REPORT_ONLY_MARKER'));
  assert.ok(p1.includes('INSIDE_ADDED_MARKER'));
  assert.ok(!p1.includes('OUTSIDE_SECRET_SHOULD_NOT_LEAK'));
  assert.ok(p1.includes('[来源材料缺口]') && p1.includes('路径越界'));
  assert.ok(out1.result.evidence.some((e) => e.id === 'ev-prev'));

  const emptyRunId = 'run-source-empty';
  const emptyDir = path.join(runsDir, emptyRunId);
  fs.mkdirSync(emptyDir, { recursive: true });
  const emptyDiff = path.join(emptyDir, 'diff.patch');
  const emptyFiles = path.join(emptyDir, 'files.json');
  fs.writeFileSync(emptyDiff, '', 'utf8');
  fs.writeFileSync(emptyFiles, JSON.stringify({ changed: ['src/a.mjs'], added: [], deleted: [], addedFiles: [] }), 'utf8');

  const out2 = await makePromptCapturingAdapter(seenPrompts).start({
    runId: 'run-review-degraded',
    runsDir,
    project: { projectId: 'agy-overseer', root: 'D:\\repos\\demo-app' },
    sourceRun: {
      runId: emptyRunId,
      projectId: 'agy-overseer',
      projectRoot: 'D:\\repos\\demo-app',
      status: 'failed',
      reason: 'turn_failed',
      title: '失败来源',
      worktree: null,
      result: { diffPath: emptyDiff, filesPath: emptyFiles, reportPath: outsideSecret, evidence: [] },
    },
    input: { purpose: 'review', sourceRunId: emptyRunId, title: '失败来源核查', prompt: '请排查为何失败。' },
  }, createAcpRecorder().ctx).done;
  assert.equal(out2.status, 'completed');
  const p2 = seenPrompts[1];
  assert.ok(p2.includes('[来源状态] status=failed · reason=turn_failed'));
  assert.ok(p2.includes('[来源材料缺口]'));
  assert.ok(p2.includes('diff.patch 为空'));
  assert.ok(p2.includes('report.md 路径越界'));
  assert.ok(!p2.includes('OUTSIDE_SECRET_SHOULD_NOT_LEAK'));

  const out3 = await makePromptCapturingAdapter(seenPrompts).start({
    runId: 'run-review-no-source',
    runsDir,
    project: { projectId: 'agy-overseer', root: 'D:\\repos\\demo-app' },
    input: { purpose: 'review', title: '独立审查', prompt: '直接审查当前工作区。' },
  }, createAcpRecorder().ctx).done;
  assert.equal(out3.status, 'completed');
  assert.equal(seenPrompts[2], '直接审查当前工作区。');

  const out4 = await createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () => { throw new Error('跨根来源阻断后不应连接 Codex'); },
  }).start({
    runId: 'run-src-cross-root',
    runsDir,
    project: { projectId: 'agy-overseer', root: 'D:\\repos\\demo-app' },
    sourceRun: { runId: sourceRunId, projectId: 'agy-overseer', projectRoot: 'W:\\other\\root', status: 'completed', title: '跨根来源', result: {} },
    input: { purpose: 'research', sourceRunId, title: '跨根校验', prompt: '测试' },
  }, createAcpRecorder().ctx).done;
  assert.equal(out4.status, 'blocked');
  assert.equal(out4.reason, 'source_project_mismatch');
});

test('direct 来源不报 diff.patch 缺口；worktree 纯新增空 Diff 豁免与反例拦截', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-codex-src-rules-');
  const runsDir = path.join(tmpDir, 'runs');
  const outsideDir = path.join(tmpDir, 'outside');
  fs.mkdirSync(outsideDir, { recursive: true });
  const outsideSecret = path.join(outsideDir, 'secret.txt');
  fs.writeFileSync(outsideSecret, 'OUTSIDE_SECRET_DO_NOT_LEAK', 'utf8');

  const seenPrompts = [];
  const directOkDir = path.join(runsDir, 'src-direct-ok');
  fs.mkdirSync(directOkDir, { recursive: true });
  const directReport = path.join(directOkDir, 'report.md');
  fs.writeFileSync(directReport, 'DIRECT_REPORT_BODY', 'utf8');

  await makePromptCapturingAdapter(seenPrompts, 'thr-rules-').start({
    runId: 'run-ref-direct-ok',
    runsDir,
    project: { projectId: 'dev', root: 'W:\\dev' },
    sourceRun: { runId: 'src-direct-ok', projectId: 'dev', projectRoot: 'W:\\dev', isolation: 'direct', status: 'completed', reason: 'completed', title: '直写完成', worktree: null, result: { reportPath: directReport, evidence: [] } },
    input: { purpose: 'review', sourceRunId: 'src-direct-ok', title: '审查直写', prompt: '请审查直写结果' },
  }, createAcpRecorder().ctx).done;
  assert.ok(seenPrompts.at(-1).includes('[来源执行位置] 主工作区直写（仅冻结运行报告；当前工作区可能已演进）'));
  assert.ok(seenPrompts.at(-1).includes('DIRECT_REPORT_BODY'));
  assert.equal(seenPrompts.at(-1).includes('[来源材料缺口]'), false);
  assert.equal(seenPrompts.at(-1).includes('diff.patch'), false);

  await makePromptCapturingAdapter(seenPrompts, 'thr-rules-').start({
    runId: 'run-ref-direct-fail',
    runsDir,
    project: { projectId: 'dev', root: 'W:\\dev' },
    sourceRun: { runId: 'src-direct-fail', projectId: 'dev', projectRoot: 'W:\\dev', isolation: 'direct', status: 'failed', reason: 'acp_failed', title: '直写失败', worktree: null, result: {} },
    input: { purpose: 'research', sourceRunId: 'src-direct-fail', title: '排查直写失败', prompt: '分析失败原因' },
  }, createAcpRecorder().ctx).done;
  assert.ok(seenPrompts.at(-1).includes('来源运行未提供 report.md'));
  assert.equal(seenPrompts.at(-1).includes('diff.patch'), false);

  const wtAddedDir = path.join(runsDir, 'src-wt-added-only');
  fs.mkdirSync(wtAddedDir, { recursive: true });
  const wtDiff = path.join(wtAddedDir, 'diff.patch');
  const wtFiles = path.join(wtAddedDir, 'files.json');
  const wtAddedA = path.join(wtAddedDir, 'added', 'src', 'fresh.mjs');
  fs.mkdirSync(path.dirname(wtAddedA), { recursive: true });
  const wtReport = path.join(wtAddedDir, 'report.md');
  fs.writeFileSync(wtDiff, '', 'utf8');
  fs.writeFileSync(wtAddedA, 'export const fresh = 1;\n', 'utf8');
  fs.writeFileSync(wtReport, '已新增文件', 'utf8');
  fs.writeFileSync(wtFiles, JSON.stringify({ changed: [], added: ['src/fresh.mjs'], deleted: [], addedFiles: [{ path: 'src/fresh.mjs', frozenPath: wtAddedA }] }), 'utf8');

  await makePromptCapturingAdapter(seenPrompts, 'thr-rules-').start({
    runId: 'run-ref-wt-exempt',
    runsDir,
    project: { projectId: 'dev', root: 'W:\\dev' },
    sourceRun: { runId: 'src-wt-added-only', projectId: 'dev', projectRoot: 'W:\\dev', isolation: 'worktree', status: 'completed', reason: 'completed', title: '纯新增实现', worktree: 'W:\\wt\\added', result: { diffPath: wtDiff, filesPath: wtFiles, reportPath: wtReport, evidence: [] } },
    input: { purpose: 'review', sourceRunId: 'src-wt-added-only', title: '审查纯新增', prompt: '审查新增文件' },
  }, createAcpRecorder().ctx).done;
  assert.ok(seenPrompts.at(-1).includes('清单仅含新增文件，Diff 为空，见新增文件内容摘录'));
  assert.ok(seenPrompts.at(-1).includes('export const fresh = 1;'));
  assert.equal(seenPrompts.at(-1).includes('[来源材料缺口]'), false);

  await makePromptCapturingAdapter(seenPrompts, 'thr-rules-').start({
    runId: 'run-ref-wt-exempt-keep-gap',
    runsDir,
    project: { projectId: 'dev', root: 'W:\\dev' },
    sourceRun: { runId: 'src-wt-added-only', projectId: 'dev', projectRoot: 'W:\\dev', isolation: 'worktree', status: 'completed', reason: 'completed', title: '报告越界', worktree: 'W:\\wt\\added', result: { diffPath: wtDiff, filesPath: wtFiles, reportPath: outsideSecret, evidence: [] } },
    input: { purpose: 'review', sourceRunId: 'src-wt-added-only', title: '保留越界缺口', prompt: '审查' },
  }, createAcpRecorder().ctx).done;
  assert.ok(seenPrompts.at(-1).includes('清单仅含新增文件，Diff 为空，见新增文件内容摘录'));
  assert.equal(seenPrompts.at(-1).includes('diff.patch 为空'), false);
  assert.ok(seenPrompts.at(-1).includes('report.md 路径越界'));
  assert.equal(seenPrompts.at(-1).includes('OUTSIDE_SECRET_DO_NOT_LEAK'), false);

  const wtPartialDir = path.join(runsDir, 'src-wt-partial');
  fs.mkdirSync(wtPartialDir, { recursive: true });
  const wtPartialDiff = path.join(wtPartialDir, 'diff.patch');
  const wtPartialFiles = path.join(wtPartialDir, 'files.json');
  const wtPartialAdded = path.join(wtPartialDir, 'added', 'src', 'a.mjs');
  fs.mkdirSync(path.dirname(wtPartialAdded), { recursive: true });
  fs.writeFileSync(wtPartialDiff, '', 'utf8');
  fs.writeFileSync(wtPartialAdded, 'export const a = 1;', 'utf8');
  fs.writeFileSync(wtPartialFiles, JSON.stringify({ changed: [], added: ['src/a.mjs', 'src/b.mjs'], deleted: [], addedFiles: [{ path: 'src/a.mjs', frozenPath: wtPartialAdded }] }), 'utf8');

  await makePromptCapturingAdapter(seenPrompts, 'thr-rules-').start({
    runId: 'run-ref-wt-partial',
    runsDir,
    project: { projectId: 'dev', root: 'W:\\dev' },
    sourceRun: { runId: 'src-wt-partial', projectId: 'dev', projectRoot: 'W:\\dev', isolation: 'worktree', status: 'completed', title: '清单不完整', worktree: 'W:\\wt\\partial', result: { diffPath: wtPartialDiff, filesPath: wtPartialFiles, evidence: [] } },
    input: { purpose: 'review', sourceRunId: 'src-wt-partial', title: '覆盖校验', prompt: '审查' },
  }, createAcpRecorder().ctx).done;
  assert.equal(seenPrompts.at(-1).includes('清单仅含新增文件，Diff 为空'), false);
  assert.ok(seenPrompts.at(-1).includes('diff.patch 为空'));

  await makePromptCapturingAdapter(seenPrompts, 'thr-rules-').start({
    runId: 'run-ref-wt-diff-outside',
    runsDir,
    project: { projectId: 'dev', root: 'W:\\dev' },
    sourceRun: { runId: 'src-wt-added-only', projectId: 'dev', projectRoot: 'W:\\dev', isolation: 'worktree', status: 'completed', title: 'diff 越界', worktree: 'W:\\wt\\added', result: { diffPath: outsideSecret, filesPath: wtFiles, reportPath: wtReport, evidence: [] } },
    input: { purpose: 'review', sourceRunId: 'src-wt-added-only', title: 'diff 越界校验', prompt: '审查' },
  }, createAcpRecorder().ctx).done;
  assert.equal(seenPrompts.at(-1).includes('清单仅含新增文件，Diff 为空'), false);
  assert.ok(seenPrompts.at(-1).includes('diff.patch 路径越界'));
});

test('readBoundedText 4 字节短读循环完整拼接上游报告', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-codex-shortread-');
  const runsDir = path.join(tmpDir, 'runs');
  const srcRunDir = path.join(runsDir, 'src-short-read');
  fs.mkdirSync(srcRunDir, { recursive: true });
  const reportFile = path.join(srcRunDir, 'report.md');
  const expectedText = '短读循环验证-ABCDEFGHIJKL-0123456789';
  fs.writeFileSync(reportFile, expectedText, 'utf8');

  const expectedBytes = Buffer.byteLength(expectedText, 'utf8');
  const resolvedReport = path.resolve(reportFile).toLowerCase();
  const origOpenSync = fs.openSync;
  const origCloseSync = fs.closeSync;
  const origReadSync = fs.readSync;
  const targetFds = new Set();
  let shortReadCalls = 0;
  t.mock.method(fs, 'openSync', (p, ...rest) => {
    const fd = origOpenSync.call(fs, p, ...rest);
    if (path.resolve(String(p)).toLowerCase() === resolvedReport) {
      targetFds.add(fd);
    }
    return fd;
  });
  t.mock.method(fs, 'closeSync', (fd, ...rest) => {
    targetFds.delete(fd);
    return origCloseSync.call(fs, fd, ...rest);
  });
  t.mock.method(fs, 'readSync', (fd, buffer, offset, length, position) => {
    if (targetFds.has(fd) && typeof length === 'number') {
      shortReadCalls += 1;
      return origReadSync.call(fs, fd, buffer, offset, Math.min(length, 4), position);
    }
    return origReadSync.call(fs, fd, buffer, offset, length, position);
  });

  const seenPrompts = [];
  const out = await makePromptCapturingAdapter(seenPrompts, 'th-short-').start({
    runId: 'run-short-read',
    runsDir,
    project: { projectId: 'dev', root: tmpDir },
    input: { purpose: 'review', sourceRunId: 'src-short-read', title: '短读审查', prompt: '审查' },
    sourceRun: { runId: 'src-short-read', projectId: 'dev', projectRoot: tmpDir, status: 'completed', isolation: 'direct', result: { reportPath: reportFile } },
  }, createAcpRecorder().ctx).done;
  assert.equal(out.status, 'completed');
  assert.equal(shortReadCalls, Math.ceil(expectedBytes / 4), '必须按 4 字节分片触发多次 fs.readSync 短读');
  assert.ok(shortReadCalls > 1);
  assert.ok(seenPrompts[0].includes(expectedText));
});

test('sourceMode="changes" 端到端：零报告/路径/evidence 泄露，产物异常在连接 Codex 前原地阻断', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-codex-changes-');
  const runsDir = path.join(tmpDir, 'runs');
  const srcRunId = 'run-wt-src-changes';
  const srcArchive = path.join(runsDir, srcRunId);
  const addedFile = path.join(srcArchive, 'added', 'src', 'helper.mjs');
  fs.mkdirSync(path.dirname(addedFile), { recursive: true });
  fs.writeFileSync(addedFile, 'export const v = 42;\n', 'utf8');
  const reportPath = path.join(srcArchive, 'report.md');
  fs.writeFileSync(reportPath, 'SECRET_GPT_BLIND_REPORT_TEXT', 'utf8');
  const diffPath = path.join(srcArchive, 'diff.patch');
  fs.writeFileSync(diffPath, '--- a/src/a.mjs\n+++ b/src/a.mjs\n@@ -1 +1 @@\n-old\n+new\n', 'utf8');
  const filesPath = path.join(srcArchive, 'files.json');
  fs.writeFileSync(filesPath, JSON.stringify({
    changed: ['src/a.mjs'],
    added: ['src/helper.mjs'],
    deleted: [],
    outOfScope: ['SECRET_OOS.txt'],
    addedFiles: [{ path: 'src/helper.mjs', frozenPath: addedFile, bytes: 21, truncated: false }],
  }), 'utf8');

  const seenPrompts = [];
  const out = await makePromptCapturingAdapter(seenPrompts, 'thr-blind-').start({
    runId: 'run-gpt-blind-ok',
    runsDir,
    project: { projectId: 'dev', root: 'W:\\dev' },
    input: { purpose: 'review', title: '盲审任务', prompt: '请独立审查冻结变更', sourceRunId: srcRunId, sourceMode: 'changes' },
    sourceRun: {
      runId: srcRunId,
      projectId: 'dev',
      projectRoot: 'W:\\dev',
      status: 'completed',
      reason: 'completed',
      isolation: 'worktree',
      title: 'SECRET_SRC_TITLE',
      worktree: 'C:\\secret\\wt-27',
      result: { preview: 'SECRET_SRC_PREVIEW', reportPath, filesPath, diffPath, evidence: [{ id: 'ev-src', kind: 'after', label: 'SECRET_EV', locator: 'C:\\secret\\ev.png' }] },
    },
  }, createAcpRecorder().ctx).done;
  assert.equal(out.status, 'completed');
  const captured = seenPrompts[0];
  assert.ok(captured.includes('+new'));
  assert.ok(captured.includes('export const v = 42;'));
  for (const forbidden of [
    'SECRET_GPT_BLIND_REPORT_TEXT',
    'SECRET_SRC_TITLE',
    'SECRET_SRC_PREVIEW',
    'SECRET_OOS.txt',
    'C:\\secret\\wt-27',
    diffPath,
    filesPath,
    reportPath,
    addedFile,
  ]) {
    assert.equal(captured.includes(forbidden), false, `GPT 盲审 Prompt 不得泄露 ${forbidden}`);
  }
  assert.equal((out.result.evidence || []).some((e) => e.label === 'SECRET_EV' || e.locator === 'C:\\secret\\ev.png'), false);

  let connectCalls = 0;
  const blockedOut = await createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () => { connectCalls += 1; throw new Error('前置阻断后不得连接 Codex'); },
  }).start({
    runId: 'run-gpt-blind-blocked',
    runsDir,
    project: { projectId: 'dev', root: 'W:\\dev' },
    input: { purpose: 'review', title: '盲审拦截', prompt: '审查', sourceRunId: srcRunId, sourceMode: 'changes' },
    sourceRun: { runId: srcRunId, projectId: 'dev', projectRoot: 'W:\\dev', status: 'completed', reason: 'completed', isolation: 'worktree', result: { filesPath, diffPath: reportPath } },
  }, createAcpRecorder().ctx).done;
  assert.equal(blockedOut.status, 'blocked');
  assert.equal(blockedOut.reason, 'source_artifacts_unavailable');
  assert.equal(connectCalls, 0);
});

test('TD-P1-2：codex-gpt 默认来源完整交付才记 deliveredSourceRunId，截断/缺口/非 completed 省略；resolveUnifiedContext 合并态透传 deliveredReplyPostIds', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-codex-delivered-src-');
  const runsDir = path.join(tmpDir, 'runs');
  const okRunId = 'src-complete-1';
  const okArchive = path.join(runsDir, okRunId);
  fs.mkdirSync(okArchive, { recursive: true });
  const okReport = path.join(okArchive, 'report.md');
  fs.writeFileSync(okReport, '完整上游报告内容', 'utf8');

  const completeRes = await prepareSourceContext({
    runsDir,
    project: { projectId: 'dev', root: tmpDir },
    input: { sourceRunId: okRunId },
    sourceRun: { runId: okRunId, projectRoot: tmpDir, status: 'completed', isolation: 'direct', result: { reportPath: okReport } },
  }, { adapter: 'codex-gpt' });
  assert.equal(completeRes.ok, true);
  assert.equal(completeRes.deliveredSourceRunId, okRunId);
  assert.equal(completeRes.deliveredSourceMode, 'default');

  // 非 completed 不得记已完整交付
  const failedRes = await prepareSourceContext({
    runsDir,
    project: { projectId: 'dev', root: tmpDir },
    input: { sourceRunId: okRunId },
    sourceRun: { runId: okRunId, projectRoot: tmpDir, status: 'failed', isolation: 'direct', result: { reportPath: okReport } },
  }, { adapter: 'codex-gpt' });
  assert.equal(failedRes.deliveredSourceRunId, undefined);

  // 报告截断（>12288 B）不得记已完整交付
  const truncRunId = 'src-trunc-1';
  const truncArchive = path.join(runsDir, truncRunId);
  fs.mkdirSync(truncArchive, { recursive: true });
  const truncReport = path.join(truncArchive, 'report.md');
  fs.writeFileSync(truncReport, 'A'.repeat(14_000), 'utf8');
  const truncRes = await prepareSourceContext({
    runsDir,
    project: { projectId: 'dev', root: tmpDir },
    input: { sourceRunId: truncRunId },
    sourceRun: { runId: truncRunId, projectRoot: tmpDir, status: 'completed', isolation: 'direct', result: { reportPath: truncReport } },
  }, { adapter: 'codex-gpt' });
  assert.equal(truncRes.ok, true);
  assert.equal(truncRes.deliveredSourceRunId, undefined, '截断报告严禁误记 deliveredSourceRunId');

  // 存在缺口（缺失 diff.patch）不得记已完整交付
  const gapRes = await prepareSourceContext({
    runsDir,
    project: { projectId: 'dev', root: tmpDir },
    input: { sourceRunId: okRunId },
    sourceRun: {
      runId: okRunId,
      projectRoot: tmpDir,
      status: 'completed',
      isolation: 'worktree',
      result: { reportPath: okReport, diffPath: path.join(okArchive, 'diff.patch') },
    },
  }, { adapter: 'codex-gpt' });
  assert.equal(gapRes.ok, true);
  assert.equal(gapRes.deliveredSourceRunId, undefined, '存在缺口严禁误记 deliveredSourceRunId');

  // resolveUnifiedContext 同时含 sourceRun 与 caseContext（带 replies）时必须透传 deliveredReplyPostIds
  const merged = await resolveUnifiedContext({
    runsDir,
    project: { projectId: 'dev', root: tmpDir },
    input: { sourceRunId: okRunId },
    sourceRun: { runId: okRunId, projectRoot: tmpDir, status: 'completed', isolation: 'direct', result: { reportPath: okReport } },
    caseContext: {
      neutralBrief: '合并态测试简报',
      replies: [
        { id: 11, fromMember: 'm1', payload: { text: '完整答卷 11' } },
        { id: 12, fromMember: 'm2', payload: { text: '完整答卷 12' } },
      ],
    },
  }, { adapter: 'codex-gpt' });
  assert.equal(merged.ok, true);
  assert.equal(merged.deliveredSourceRunId, okRunId);
  assert.equal(merged.deliveredSourceMode, 'default');
  assert.deepEqual(merged.deliveredReplyPostIds, [11, 12], 'resolveUnifiedContext 合并态必须完整透传 deliveredReplyPostIds');

  // R1 #1：冻结清单存在 scopeGaps（如 cross_scope_rename）时，default 与 changes 两种模式均不得标记已完整交付
  const sgRunId = 'src-scope-gap-1';
  const sgArchive = path.join(runsDir, sgRunId);
  fs.mkdirSync(sgArchive, { recursive: true });
  const sgReport = path.join(sgArchive, 'report.md');
  const sgDiff = path.join(sgArchive, 'diff.patch');
  const sgFiles = path.join(sgArchive, 'files.json');
  fs.writeFileSync(sgReport, '带范围裁剪缺口的上游报告', 'utf8');
  fs.writeFileSync(sgDiff, 'diff --git a/src/a.mjs b/src/a.mjs\n+export const x = 1;\n', 'utf8');
  fs.writeFileSync(
    sgFiles,
    JSON.stringify({
      changed: ['src/a.mjs'],
      added: [],
      deleted: [],
      addedFiles: [],
      outOfScope: ['docs/out.md'],
      scopeGaps: [{ kind: 'cross_scope_rename', oldPath: 'docs/out.md', newPath: 'src/a.mjs', reason: 'cross_scope' }],
    }),
    'utf8',
  );
  const sgSourceRun = {
    runId: sgRunId,
    projectRoot: tmpDir,
    adapter: 'agy-acp',
    status: 'completed',
    isolation: 'worktree',
    result: { reportPath: sgReport, diffPath: sgDiff, filesPath: sgFiles },
  };
  const sgDefault = await prepareSourceContext(
    { runsDir, project: { projectId: 'dev', root: tmpDir }, input: { sourceRunId: sgRunId }, sourceRun: sgSourceRun },
    { adapter: 'codex-gpt' },
  );
  assert.equal(sgDefault.ok, true);
  assert.equal(sgDefault.deliveredSourceRunId, undefined, 'default 模式存在 scopeGaps 严禁记 deliveredSourceRunId');
  const sgChanges = await prepareSourceContext(
    { runsDir, project: { projectId: 'dev', root: tmpDir }, input: { sourceRunId: sgRunId, sourceMode: 'changes' }, sourceRun: sgSourceRun },
    { adapter: 'codex-gpt' },
  );
  assert.equal(sgChanges.ok, true);
  assert.equal(sgChanges.deliveredSourceRunId, undefined, 'changes 模式存在 scopeGaps 严禁记 deliveredSourceRunId');
});

test('TD-P3-7：writeReportArtifact 限制 runId 为单段安全名并防止越界写入 runsDir', async (t) => {
  const runsDir = withTempDir(t, 'ovsr-report-bound-');
  const ok = await writeReportArtifact({ runsDir, runId: 'run-safe-1' }, 'hello report');
  assert.equal(fs.readFileSync(ok.reportPath, 'utf8'), 'hello report');
  assert.equal(ok.reportBytes, Buffer.byteLength('hello report', 'utf8'));

  for (const badRunId of ['../escape', 'nested/run', 'a\\b', '.', '..', 'CON', 'run:ads', '']) {
    await assert.rejects(
      () => writeReportArtifact({ runsDir, runId: badRunId }, 'blocked'),
      (err) => err?.code === 'INVALID_INPUT',
      `必须拒绝非法 runId：${JSON.stringify(badRunId)}`,
    );
  }
});
