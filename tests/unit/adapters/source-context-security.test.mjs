// source-context 路径边界、清单一致性与重锚定单测：非 worktree/别名变异阻断、重解析点兼容、短路径祖先重锚定与长历史 priorityReplyPostId。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  FILES_JSON_READ_BYTES,
  MAX_FROZEN_ADDED_FILE_BYTES,
  prepareCaseContext,
  prepareSourceContext,
} from '../../../src/adapters/source-context.mjs';
import { withTempDir } from '../../support/env.mjs';
import { createArchiveFixture, makeChangesSpec } from './_source-context-fixture.mjs';

function mockRealpath(t, mapPath, { nativeError = null } = {}) {
  const origRealpath = fs.realpathSync;
  const origRealpathNative = origRealpath.native;
  const fakeRealpath = (p, ...rest) => mapPath(p) ?? origRealpath.call(fs, p, ...rest);
  const fakeRealpathNative = (p, ...rest) => {
    if (nativeError) {
      const mapped = mapPath(p);
      if (mapped !== null && mapped !== undefined) throw nativeError;
    } else {
      const mapped = mapPath(p);
      if (mapped !== null && mapped !== undefined) return mapped;
    }
    return typeof origRealpathNative === 'function'
      ? origRealpathNative.call(origRealpath, p, ...rest)
      : origRealpath.call(fs, p, ...rest);
  };
  const rpMock = t.mock.method(fs, 'realpathSync', fakeRealpath);
  const rpNativeMock = typeof origRealpathNative === 'function'
    ? t.mock.method(origRealpath, 'native', fakeRealpathNative)
    : null;
  return () => {
    rpNativeMock?.mock.restore();
    rpMock.mock.restore();
  };
}

test('sourceMode="changes" 安全边界：非 worktree、缺 runsDir、单字段别名变异、重解析点/硬链接与非法 JSON', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-sc-sec-');
  const newBody = 'export const n = 1;\n';
  const otherBody = 'export const o = 2;\n';

  await t.test('非 worktree 与缺失 runsDir 纵深阻断', async () => {
    for (const badIso of ['direct', null, undefined]) {
      const res = await prepareSourceContext({
        runsDir: path.join(tmpDir, 'runs'),
        project: { projectId: 'proj-1', root: 'W:\\dev\\proj-1' },
        input: { sourceRunId: 'run-iso', sourceMode: 'changes' },
        sourceRun: { runId: 'run-iso', projectId: 'proj-1', projectRoot: 'W:\\dev\\proj-1', isolation: badIso, result: {} },
      }, { adapter: 'codex-gpt' });
      assert.equal(res.ok, false);
      assert.equal(res.reason, 'source_isolation_unsupported');
    }
    const fixNoRunsDir = createArchiveFixture(tmpDir, 'run-no-runsdir', { filesObj: { changed: [], added: [], deleted: [], addedFiles: [] }, diffText: '' });
    const resNoRunsDir = await prepareSourceContext({ ...makeChangesSpec(fixNoRunsDir, 'run-no-runsdir'), runsDir: '' }, { adapter: 'agy-acp' });
    assert.equal(resNoRunsDir.ok, false);
    assert.equal(resNoRunsDir.reason, 'source_artifacts_unavailable');
  });

  await t.test('archiveDir 为 Junction 或符号链接目录时按中立边界正常读取（EPERM 下拆双路径断言）', async (st) => {
    const outsideSecretDir = path.join(tmpDir, 'SECRET_OUTSIDE_ARCHIVE');
    fs.mkdirSync(outsideSecretDir, { recursive: true });
    fs.writeFileSync(path.join(outsideSecretDir, 'files.json'), JSON.stringify({ changed: [], added: [], deleted: [], addedFiles: [] }));
    fs.writeFileSync(path.join(outsideSecretDir, 'diff.patch'), '');
    const junctionRunsDir = path.join(tmpDir, 'runs-junc');
    fs.mkdirSync(junctionRunsDir, { recursive: true });
    const junctionArchiveDir = path.join(junctionRunsDir, 'run-junc');
    let createdArchiveJunction = false;
    try {
      fs.symlinkSync(outsideSecretDir, junctionArchiveDir, 'junction');
      createdArchiveJunction = true;
    } catch (err) {
      if (err?.code !== 'EPERM') throw err;
    }
    if (!createdArchiveJunction) {
      fs.mkdirSync(junctionArchiveDir, { recursive: true });
      fs.writeFileSync(path.join(junctionArchiveDir, 'files.json'), JSON.stringify({ changed: [], added: [], deleted: [], addedFiles: [] }));
      fs.writeFileSync(path.join(junctionArchiveDir, 'diff.patch'), '');
    }
    const spec = {
      runsDir: junctionRunsDir,
      project: { projectId: 'proj-1', root: 'W:\\dev\\proj-1' },
      input: { sourceRunId: 'run-junc', sourceMode: 'changes' },
      sourceRun: { runId: 'run-junc', projectId: 'proj-1', projectRoot: 'W:\\dev\\proj-1', isolation: 'worktree', status: 'completed', reason: 'completed', result: { filesPath: path.join(junctionArchiveDir, 'files.json'), diffPath: path.join(junctionArchiveDir, 'diff.patch') } },
    };
    if (createdArchiveJunction) {
      assert.equal((await prepareSourceContext(spec, { adapter: 'codex-gpt' })).ok, true);
      return;
    }
    const normJunc = path.win32.resolve(junctionArchiveDir).toLowerCase();
    const origLstat = fs.lstatSync;
    const lstatMock = st.mock.method(fs, 'lstatSync', (p, ...rest) => {
      const info = origLstat.call(fs, p, ...rest);
      return path.win32.resolve(String(p)).toLowerCase() === normJunc
        ? Object.assign(Object.create(Object.getPrototypeOf(info)), info, { isSymbolicLink: () => true, isDirectory: () => false })
        : info;
    });
    try {
      assert.equal((await prepareSourceContext(spec, { adapter: 'codex-gpt' })).ok, true);
    } finally {
      lstatMock.mock.restore();
    }
    const juncPrefix = normJunc + '\\';
    const mapJuncPath = (p) => {
      const normP = path.win32.resolve(String(p));
      const lowP = normP.toLowerCase();
      if (lowP === normJunc) return outsideSecretDir;
      if (lowP.startsWith(juncPrefix)) return path.win32.join(outsideSecretDir, normP.slice(juncPrefix.length));
      return null;
    };
    const restoreRealpath = mockRealpath(st, mapJuncPath);
    try {
      assert.equal((await prepareSourceContext(spec, { adapter: 'codex-gpt' })).ok, true);
    } finally {
      restoreRealpath();
    }
    const restoreRealpathFallback = mockRealpath(st, mapJuncPath, {
      nativeError: Object.assign(new Error('EPERM'), { code: 'EPERM' }),
    });
    try {
      assert.equal((await prepareSourceContext(spec, { adapter: 'codex-gpt' })).ok, true);
    } finally {
      restoreRealpathFallback();
    }
  });

  await t.test('干净基准双适配器通过与单字段路径别名变异拦截（filesPath/diffPath/frozenPath）', async () => {
    assert.equal(Buffer.byteLength(newBody, 'utf8'), Buffer.byteLength(otherBody, 'utf8'));
    const aliasNewPath = path.join(tmpDir, 'runs', 'run-alias-clean', 'added', 'new.mjs');
    const aliasOtherPath = path.join(tmpDir, 'runs', 'run-alias-clean', 'added', 'other.mjs');
    const cleanManifest = {
      changed: ['a.mjs'],
      added: ['new.mjs', 'other.mjs'],
      deleted: [],
      outOfScope: [],
      addedFiles: [
        { path: 'new.mjs', frozenPath: aliasNewPath, bytes: Buffer.byteLength(newBody, 'utf8'), truncated: false },
        { path: 'other.mjs', frozenPath: aliasOtherPath, bytes: Buffer.byteLength(otherBody, 'utf8'), truncated: false },
      ],
    };
    const fixAlias = createArchiveFixture(tmpDir, 'run-alias-clean', { filesObj: cleanManifest, diffText: '+ok\n', addedContents: { 'new.mjs': newBody, 'other.mjs': otherBody }, reportText: JSON.stringify(cleanManifest) });
    const cleanSpec = makeChangesSpec(fixAlias, 'run-alias-clean');
    for (const adapter of ['codex-gpt', 'agy-acp']) {
      assert.equal((await prepareSourceContext(cleanSpec, { adapter })).ok, true);
    }
    assert.equal((await prepareSourceContext(makeChangesSpec(fixAlias, 'run-alias-clean', { filesPath: fixAlias.filesPath, diffPath: fixAlias.reportPath }), { adapter: 'codex-gpt' })).reason, 'source_artifacts_unavailable');
    assert.equal((await prepareSourceContext(makeChangesSpec(fixAlias, 'run-alias-clean', { filesPath: fixAlias.reportPath, diffPath: fixAlias.diffPath }), { adapter: 'agy-acp' })).reason, 'source_artifacts_unavailable');

    const aliasAddNewPath = path.join(tmpDir, 'runs', 'run-alias-added', 'added', 'new.mjs');
    const cleanAddedManifest = { changed: ['a.mjs'], added: ['new.mjs'], deleted: [], outOfScope: [], addedFiles: [{ path: 'new.mjs', frozenPath: aliasAddNewPath, bytes: Buffer.byteLength(newBody, 'utf8'), truncated: false }] };
    const fixAddedAlias = createArchiveFixture(tmpDir, 'run-alias-added', { filesObj: cleanAddedManifest, diffText: '+ok\n', addedContents: { 'new.mjs': newBody }, reportText: newBody });
    assert.equal((await prepareSourceContext(makeChangesSpec(fixAddedAlias, 'run-alias-added'), { adapter: 'codex-gpt' })).ok, true);
    fs.writeFileSync(fixAddedAlias.filesPath, JSON.stringify({ ...cleanAddedManifest, addedFiles: [{ path: 'new.mjs', frozenPath: fixAddedAlias.reportPath, bytes: Buffer.byteLength(newBody, 'utf8'), truncated: false }] }), 'utf8');
    assert.equal((await prepareSourceContext(makeChangesSpec(fixAddedAlias, 'run-alias-added'), { adapter: 'codex-gpt' })).reason, 'source_artifacts_unavailable');

    fs.writeFileSync(fixAlias.filesPath, JSON.stringify({ ...cleanManifest, addedFiles: [{ path: 'new.mjs', frozenPath: aliasOtherPath, bytes: Buffer.byteLength(otherBody, 'utf8'), truncated: false }, cleanManifest.addedFiles[1]] }), 'utf8');
    assert.equal((await prepareSourceContext(cleanSpec, { adapter: 'codex-gpt' })).reason, 'source_artifacts_unavailable');
    fs.writeFileSync(fixAlias.filesPath, JSON.stringify(cleanManifest), 'utf8');
    assert.equal((await prepareSourceContext(cleanSpec, { adapter: 'codex-gpt' })).ok, true);
  });

  await t.test('硬链接 nlink > 1 与 added/ Junction 正常读取，超限或非法 files.json 阻断', async (st) => {
    const fixLink = createArchiveFixture(tmpDir, 'run-hardlink', {
      filesObj: { changed: ['a.mjs'], added: ['new.mjs'], deleted: [], addedFiles: [{ path: 'new.mjs', frozenPath: path.join(tmpDir, 'runs', 'run-hardlink', 'added', 'new.mjs'), bytes: Buffer.byteLength(newBody, 'utf8'), truncated: false }] },
      diffText: '+clean diff\n',
      addedContents: { 'new.mjs': newBody },
      reportText: 'SECRET_HARDLINK_REPORT_BODY',
    });
    const linkSpec = makeChangesSpec(fixLink, 'run-hardlink');
    const normDiff = path.win32.resolve(fixLink.diffPath).toLowerCase();
    const origOpen = fs.openSync;
    const origFstat = fs.fstatSync;
    const fds = new Set();
    const openMock = st.mock.method(fs, 'openSync', (p, ...rest) => {
      const fd = origOpen.call(fs, p, ...rest);
      if (path.win32.resolve(String(p)).toLowerCase() === normDiff) fds.add(fd);
      return fd;
    });
    const fstatMock = st.mock.method(fs, 'fstatSync', (fd, ...rest) => {
      const info = origFstat.call(fs, fd, ...rest);
      return fds.has(fd) ? Object.assign(Object.create(Object.getPrototypeOf(info)), info, { nlink: 2n }) : info;
    });
    try {
      assert.equal((await prepareSourceContext(linkSpec, { adapter: 'codex-gpt' })).ok, true);
    } finally {
      fstatMock.mock.restore();
      openMock.mock.restore();
    }

    const fixAddedJunc = createArchiveFixture(tmpDir, 'run-added-junc', {
      filesObj: { changed: [], added: ['report.md'], deleted: [], addedFiles: [{ path: 'report.md', frozenPath: path.join(tmpDir, 'runs', 'run-added-junc', 'added', 'report.md') }] },
      diffText: '',
      reportText: 'LEAK_VIA_ADDED_JUNCTION',
    });
    fs.mkdirSync(fixAddedJunc.addedDir, { recursive: true });
    fs.writeFileSync(path.join(fixAddedJunc.addedDir, 'report.md'), 'added-body', 'utf8');
    const normAddedDir = path.win32.resolve(fixAddedJunc.addedDir).toLowerCase();
    const restoreAddedRealpath = mockRealpath(st, (p) => (path.win32.resolve(String(p)).toLowerCase() === normAddedDir ? fixAddedJunc.archiveDir : null));
    try {
      assert.equal((await prepareSourceContext(makeChangesSpec(fixAddedJunc, 'run-added-junc'), { adapter: 'agy-acp' })).ok, true);
    } finally {
      restoreAddedRealpath();
    }

    for (const [id, rawJson] of [
      ['run-big-files', JSON.stringify({ changed: ['a'.repeat(FILES_JSON_READ_BYTES + 1024)], added: [], deleted: [], addedFiles: [] })],
      ['run-bad-json', '{broken json'],
      ['run-bad-types', JSON.stringify({ changed: 'not-array', added: [], deleted: [], addedFiles: [] })],
    ]) {
      const fixBad = createArchiveFixture(tmpDir, id, { filesObj: null, diffText: '' });
      fs.writeFileSync(fixBad.filesPath, rawJson, 'utf8');
      const resBad = await prepareSourceContext(makeChangesSpec(fixBad, id), { adapter: 'codex-gpt' });
      assert.equal(resBad.ok, false, id);
      assert.equal(resBad.reason, 'source_artifacts_unavailable', id);
    }
  });
});

test('清单相对路径合法性、added/addedFiles 一一对应与冻结文件体积一致性矩阵', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-sc-manifest-');

  for (const [idx, badPath] of ['../escape.mjs', 'C:/abs.mjs', 'CON.txt', 'a/./b.mjs', 'foo:ads'].entries()) {
    const id = `run-bad-rel-${idx}`;
    const fix = createArchiveFixture(tmpDir, id, { filesObj: { changed: [badPath], added: [], deleted: [], addedFiles: [] }, diffText: '+x\n' });
    const res = await prepareSourceContext(makeChangesSpec(fix, id), { adapter: 'codex-gpt' });
    assert.equal(res.ok, false, JSON.stringify(badPath));
    assert.equal(res.reason, 'source_artifacts_unavailable');
  }

  const runBij = 'run-bijection';
  const bijA = path.join(tmpDir, 'runs', runBij, 'added', 'a.txt');
  const bijB = path.join(tmpDir, 'runs', runBij, 'added', 'b.txt');
  const fixBij = createArchiveFixture(tmpDir, runBij, {
    filesObj: { changed: [], added: ['a.txt'], deleted: [], addedFiles: [{ path: 'a.txt', frozenPath: bijA, bytes: 3, truncated: false }] },
    diffText: '',
    addedContents: { 'a.txt': 'aaa', 'b.txt': 'bbb' },
  });
  assert.equal((await prepareSourceContext(makeChangesSpec(fixBij, runBij), { adapter: 'codex-gpt' })).ok, true);

  for (const [idx, badObj] of [
    { changed: [], added: ['a.txt'], deleted: [], addedFiles: [{ path: 'a.txt', frozenPath: bijA, bytes: 3, truncated: false }, { path: 'b.txt', frozenPath: bijB, bytes: 3, truncated: false }] },
    { changed: [], added: ['a.txt', 'b.txt'], deleted: [], addedFiles: [{ path: 'a.txt', frozenPath: bijA, bytes: 3, truncated: false }] },
    { changed: [], added: ['a.txt', 'A.txt'], deleted: [], addedFiles: [{ path: 'a.txt', frozenPath: bijA, bytes: 3, truncated: false }, { path: 'A.txt', frozenPath: bijA, bytes: 3, truncated: false }] },
    { changed: [], added: ['a.txt', 'b.txt'], deleted: [], addedFiles: [{ path: 'a.txt', frozenPath: bijA, bytes: 3, truncated: false }, { path: 'a.txt', frozenPath: bijA, bytes: 3, truncated: false }] },
  ].entries()) {
    fs.writeFileSync(fixBij.filesPath, JSON.stringify(badObj), 'utf8');
    const res = await prepareSourceContext(makeChangesSpec(fixBij, runBij), { adapter: 'agy-acp' });
    assert.equal(res.ok, false, `一一对应负例 #${idx}`);
    assert.equal(res.reason, 'source_artifacts_unavailable');
  }

  const runSize = 'run-size-check';
  const sizePath = path.join(tmpDir, 'runs', runSize, 'added', 'doc.txt');
  const fixSize = createArchiveFixture(tmpDir, runSize, {
    filesObj: { changed: [], added: ['doc.txt'], deleted: [], addedFiles: [{ path: 'doc.txt', frozenPath: sizePath, bytes: 24, truncated: false }] },
    diffText: '',
    addedContents: { 'doc.txt': '' },
  });
  const sizeCases = [
    { label: '声明 24B 实际 0B', disk: '', entry: { bytes: 24, truncated: false }, ok: false },
    { label: '省略 truncated 但声明 24B 实际 0B', disk: '', entry: { bytes: 24 }, ok: false },
    { label: '合法空文件 0B', disk: '', entry: { bytes: 0, truncated: false }, ok: true, includes: '[空文件 0 B]' },
    { label: '历史缺省 bytes 与 truncated', disk: 'legacy content', entry: {}, ok: true, includes: 'legacy content' },
    { label: 'truncated:true 但磁盘不足 1MiB', disk: 'short', entry: { bytes: MAX_FROZEN_ADDED_FILE_BYTES + 128, truncated: true }, ok: false },
    { label: 'truncated:true 且 bytes <= 1MiB', disk: Buffer.alloc(MAX_FROZEN_ADDED_FILE_BYTES, 0x61), entry: { bytes: MAX_FROZEN_ADDED_FILE_BYTES, truncated: true }, ok: false },
    { label: 'truncated:true 磁盘精确 1MiB 且 bytes > 1MiB', disk: Buffer.alloc(MAX_FROZEN_ADDED_FILE_BYTES, 0x61), entry: { bytes: MAX_FROZEN_ADDED_FILE_BYTES + 256, truncated: true }, ok: true, includes: `[冻结产物已截断：源工作树文件超出单文件冻结上限（原文件 ${MAX_FROZEN_ADDED_FILE_BYTES + 256} B）]` },
  ];
  for (const tc of sizeCases) {
    fs.writeFileSync(sizePath, tc.disk, Buffer.isBuffer(tc.disk) ? undefined : 'utf8');
    fs.writeFileSync(fixSize.filesPath, JSON.stringify({ changed: [], added: ['doc.txt'], deleted: [], addedFiles: [{ path: 'doc.txt', frozenPath: sizePath, ...tc.entry }] }), 'utf8');
    const res = await prepareSourceContext(makeChangesSpec(fixSize, runSize), { adapter: 'codex-gpt' });
    assert.equal(res.ok, tc.ok, tc.label);
    if (!tc.ok) assert.equal(res.reason, 'source_artifacts_unavailable', tc.label);
    if (tc.includes) assert.ok(res.sections.join('\n').includes(tc.includes), tc.label);
  }
});

test('旧现场缺失时报告模式不注入旧路径，changes 模式严格拒 direct 来源', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-sc-missing-wt-');
  const runDir = path.join(tmpDir, 'runs', 'run-report-only');
  fs.mkdirSync(runDir, { recursive: true });
  const reportPath = path.join(runDir, 'report.md');
  fs.writeFileSync(reportPath, '报告摘录：已核查 A 与 B。', 'utf8');

  const oldMissingWt = path.join(tmpDir, 'wt-deleted-old');
  const reportCtx = await prepareSourceContext({
    runsDir: path.join(tmpDir, 'runs'),
    input: { purpose: 'research', profile: 'worker', isolation: 'direct', worktreeCheck: true },
    sourceRun: { runId: 'run-report-only', adapter: 'agy-acp', isolation: 'worktree', status: 'failed', reason: 'timeout', worktree: null, worktreeState: 'missing', result: { reportPath } },
  }, { adapter: 'agy-acp' });
  assert.equal(reportCtx.ok, true);
  assert.ok(reportCtx.sections.join('\n').includes('报告摘录：已核查 A 与 B。'));
  assert.equal(reportCtx.sections.join('\n').includes(oldMissingWt), false);
  assert.equal(reportCtx.sections.join('\n').includes('[来源工作树]'), false);

  const directRes = await prepareSourceContext({
    runsDir: path.join(tmpDir, 'runs'),
    input: { sourceMode: 'changes', worktreeCheck: true },
    sourceRun: { runId: 'run-direct-src', adapter: 'agy-acp', isolation: 'direct', status: 'completed', result: {} },
  }, { adapter: 'agy-acp' });
  assert.equal(directRes.ok, false);
  assert.equal(directRes.reason, 'source_isolation_unsupported');
});

test('归档逻辑路径重锚定、尾段别名/跨 Run 负例与 NTFS Junction 祖先正例（EPERM 安全 skip）', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-sc-reanchor-');
  const runId = 'run-reanchor-ok';
  const otherRunId = 'run-reanchor-other';
  const addedBody = 'export const m2 = 1;\n';
  const fix = createArchiveFixture(tmpDir, runId, {
    filesObj: { changed: ['a.mjs'], added: ['src/m2.mjs'], deleted: [], addedFiles: [{ path: 'src/m2.mjs', frozenPath: path.join(tmpDir, 'runs', runId, 'added', 'src', 'm2.mjs'), bytes: Buffer.byteLength(addedBody, 'utf8'), truncated: false }] },
    diffText: '+m2 diff\n',
    addedContents: { 'src/m2.mjs': addedBody },
    reportText: 'M2_REPORT_BODY',
  });
  const otherArchiveDir = path.join(fix.runsDir, otherRunId);
  fs.mkdirSync(otherArchiveDir, { recursive: true });
  fs.writeFileSync(path.join(otherArchiveDir, 'report.md'), 'OTHER_REPORT', 'utf8');
  fs.writeFileSync(path.join(otherArchiveDir, 'diff.patch'), '+other\n', 'utf8');
  fs.writeFileSync(path.join(otherArchiveDir, 'files.json'), JSON.stringify({ changed: ['a.mjs'], added: [], deleted: [], addedFiles: [] }), 'utf8');

  assert.equal((await prepareSourceContext(makeChangesSpec(fix, runId, { filesPath: fix.filesPath, diffPath: path.join(otherArchiveDir, 'diff.patch') }), { adapter: 'codex-gpt' })).reason, 'source_artifacts_unavailable');
  const crossGpt = await prepareSourceContext({
    runsDir: fix.runsDir,
    project: { projectId: 'proj-1', root: 'W:\\dev\\proj-1' },
    input: { sourceRunId: runId },
    sourceRun: { runId, projectId: 'proj-1', projectRoot: 'W:\\dev\\proj-1', isolation: 'worktree', status: 'completed', result: { reportPath: path.join(otherArchiveDir, 'report.md') } },
  }, { adapter: 'codex-gpt' });
  assert.ok(crossGpt.sections.join('\n').includes('report.md 路径越界，已拒绝读取'));
  assert.equal(crossGpt.sections.join('\n').includes('OTHER_REPORT'), false);

  const aliasAcp = await prepareSourceContext({
    runsDir: fix.runsDir,
    project: { projectId: 'proj-1', root: 'W:\\dev\\proj-1' },
    input: { sourceRunId: runId },
    sourceRun: { runId, projectId: 'proj-1', projectRoot: 'W:\\dev\\proj-1', isolation: 'worktree', status: 'completed', result: { reportPath: fix.diffPath } },
  }, { adapter: 'agy-acp' });
  assert.ok(aliasAcp.sections.join('\n').includes('report.md 路径越界，已拒绝读取'));

  const runSwap = 'run-swap-default';
  const fixSwap = createArchiveFixture(tmpDir, runSwap, {
    filesObj: { changed: [], added: ['a.txt'], deleted: [], addedFiles: [{ path: 'a.txt', frozenPath: path.join(tmpDir, 'runs', runSwap, 'added', 'b.txt'), bytes: Buffer.byteLength('SECRET_B', 'utf8'), truncated: false }] },
    diffText: '',
    addedContents: { 'a.txt': 'SAFE_A', 'b.txt': 'SECRET_B', 'note.md': 'ADDED_NOTE' },
    reportText: 'SWAP_REPORT_SECRET',
  });
  const subReportPath = path.join(fixSwap.archiveDir, 'sub', 'report.md');
  fs.mkdirSync(path.dirname(subReportPath), { recursive: true });
  fs.writeFileSync(subReportPath, 'SUB_REPORT_SECRET', 'utf8');
  const beforePngPath = path.join(fixSwap.archiveDir, 'before-1.png');
  fs.writeFileSync(beforePngPath, 'PNG_SECRET_BYTES', 'utf8');
  const siblingNotePath = path.join(fixSwap.archiveDir, 'notes.md');
  fs.writeFileSync(siblingNotePath, 'SIBLING_NOTE_SECRET', 'utf8');

  const swapGpt = await prepareSourceContext({
    runsDir: fixSwap.runsDir,
    project: { projectId: 'proj-1', root: 'W:\\dev\\proj-1' },
    input: { sourceRunId: runSwap },
    sourceRun: { runId: runSwap, projectId: 'proj-1', projectRoot: 'W:\\dev\\proj-1', isolation: 'worktree', status: 'completed', result: { filesPath: fixSwap.filesPath, diffPath: fixSwap.diffPath, reportPath: fixSwap.reportPath } },
  }, { adapter: 'codex-gpt' });
  assert.ok(swapGpt.sections.join('\n').includes('新增文件 a.txt 的冻结内容不可用（路径越界）'));
  assert.equal(swapGpt.sections.join('\n').includes('SECRET_B'), false);

  for (const adapter of ['codex-gpt', 'agy-acp']) {
    for (const badRep of [`${fixSwap.archiveDir}\\sub\\..\\report.md`, path.join(fixSwap.archiveDir, 'added', 'note.md'), subReportPath, siblingNotePath, beforePngPath, fixSwap.diffPath, fixSwap.filesPath]) {
      const res = await prepareSourceContext({
        runsDir: fixSwap.runsDir,
        project: { projectId: 'proj-1', root: 'W:\\dev\\proj-1' },
        input: { sourceRunId: runSwap },
        sourceRun: { runId: runSwap, projectId: 'proj-1', projectRoot: 'W:\\dev\\proj-1', isolation: 'worktree', status: 'completed', result: { reportPath: badRep } },
      }, { adapter });
      const joined = res.sections.join('\n');
      assert.ok(joined.includes('report.md 路径越界，已拒绝读取'), `${adapter} 必须拒绝 ${badRep}`);
      for (const secret of ['SWAP_REPORT_SECRET', 'ADDED_NOTE', 'SUB_REPORT_SECRET', 'SIBLING_NOTE_SECRET', 'PNG_SECRET_BYTES']) {
        assert.equal(joined.includes(secret), false);
      }
    }
  }

  await t.test('真实 NTFS Junction 祖先重锚定读取 changes/GPT/ACP 及联接归档可读', async (st) => {
    const juncRunsRoot = path.join(tmpDir, 'gemini-junc');
    try {
      fs.symlinkSync(fix.runsDir, juncRunsRoot, 'junction');
    } catch (err) {
      if (err?.code === 'EPERM') {
        st.skip('沙盒无权限创建真实 NTFS Junction（EPERM），交由非沙盒实测');
        return;
      }
      throw err;
    }
    const logicalArchive = path.join(juncRunsRoot, runId);
    const logicalFilesPath = path.join(logicalArchive, 'files.json');
    const logicalDiffPath = path.join(logicalArchive, 'diff.patch');
    const logicalReportPath = path.join(logicalArchive, 'report.md');
    const logicalFrozenPath = path.join(logicalArchive, 'added', 'src', 'm2.mjs');
    fs.writeFileSync(fix.filesPath, JSON.stringify({ changed: ['a.mjs'], added: ['src/m2.mjs'], deleted: [], addedFiles: [{ path: 'src/m2.mjs', frozenPath: logicalFrozenPath, bytes: Buffer.byteLength(addedBody, 'utf8'), truncated: false }] }), 'utf8');

    const resChanges = await prepareSourceContext(makeChangesSpec(fix, runId, { filesPath: logicalFilesPath, diffPath: logicalDiffPath }), { adapter: 'codex-gpt' });
    assert.equal(resChanges.ok, true);
    assert.ok(resChanges.sections.join('\n').includes('+m2 diff') && resChanges.sections.join('\n').includes('export const m2 = 1;'));
    assert.equal(resChanges.sections.join('\n').includes('M2_REPORT_BODY'), false);

    const resGptDef = await prepareSourceContext({ runsDir: fix.runsDir, project: { projectId: 'proj-1', root: 'W:\\dev\\proj-1' }, input: { sourceRunId: runId }, sourceRun: { runId, projectId: 'proj-1', projectRoot: 'W:\\dev\\proj-1', isolation: 'worktree', status: 'completed', result: { filesPath: logicalFilesPath, diffPath: logicalDiffPath, reportPath: logicalReportPath } } }, { adapter: 'codex-gpt' });
    assert.ok(resGptDef.sections.join('\n').includes('M2_REPORT_BODY'));

    const resAcpDef = await prepareSourceContext({ runsDir: fix.runsDir, project: { projectId: 'proj-1', root: 'W:\\dev\\proj-1' }, input: { sourceRunId: runId }, sourceRun: { runId, projectId: 'proj-1', projectRoot: 'W:\\dev\\proj-1', isolation: 'worktree', status: 'completed', result: { reportPath: logicalReportPath } } }, { adapter: 'agy-acp' });
    assert.ok(resAcpDef.sections.join('\n').includes('M2_REPORT_BODY'));

    const juncRunADir = path.join(fix.runsDir, 'run-junc-a');
    fs.symlinkSync(otherArchiveDir, juncRunADir, 'junction');
    for (const adapter of ['codex-gpt', 'agy-acp']) {
      const resJunc = await prepareSourceContext({ runsDir: fix.runsDir, project: { projectId: 'proj-1', root: 'W:\\dev\\proj-1' }, input: { sourceRunId: 'run-junc-a' }, sourceRun: { runId: 'run-junc-a', projectId: 'proj-1', projectRoot: 'W:\\dev\\proj-1', isolation: 'worktree', status: 'completed', result: { reportPath: path.join(juncRunADir, 'report.md') } } }, { adapter });
      assert.ok(resJunc.sections.join('\n').includes('OTHER_REPORT'));
    }
  });
});

test('prepareCaseContext 长历史顺序 salon 优先保留 priorityReplyPostId 原文并按 reportPath 按需加载', (t) => {
  const tmpDir = withTempDir(t, 'ovsr-sc-priority-');
  const runsDir = path.join(tmpDir, 'runs');
  const mkReport = (runId, body) => {
    const dir = path.join(runsDir, runId);
    fs.mkdirSync(dir, { recursive: true });
    const rp = path.join(dir, 'report.md');
    fs.writeFileSync(rp, body, 'utf8');
    return rp;
  };
  const r1Path = mkReport('r-1', `OLDEST_TURN_ONE_${'A'.repeat(13000)}`);
  const r2Path = mkReport('r-2', `MIDDLE_TURN_TWO_${'B'.repeat(13000)}`);
  const r3Path = mkReport('r-3', `RECENT_TURN_THREE_${'C'.repeat(13000)}`);
  const r4Path = mkReport('r-4', 'PREV_SEAT_PRIORITY_UNIQUE_POINT_GAMMA');

  const ctx = prepareCaseContext({
    caseRecord: { caseId: 'case-sal', template: 'salon', segment: 1, brief: '长历史顺序研讨' },
    runsDir,
    priorityReplyPostId: 40,
    replies: [
      { id: 10, fromMember: 's1', sourceRunId: 'r-1', payload: { runId: 'r-1', preview: 'p1', reportPath: r1Path } },
      { id: 20, fromMember: 's2', sourceRunId: 'r-2', payload: { runId: 'r-2', preview: 'p2', reportPath: r2Path } },
      { id: 30, fromMember: 's3', sourceRunId: 'r-3', payload: { runId: 'r-3', preview: 'p3', reportPath: r3Path } },
      { id: 40, fromMember: 's4', sourceRunId: 'r-4', payload: { runId: 'r-4', preview: 'p4', reportPath: r4Path } },
    ],
  });
  const full = ctx.sections.join('\n');
  assert.equal(full.includes('PREV_SEAT_PRIORITY_UNIQUE_POINT_GAMMA'), true);
  assert.equal(full.includes('RECENT_TURN_THREE_'), true);
  assert.equal(full.includes('OLDEST_TURN_ONE_'), false);
  assert.equal(ctx.incomplete, true);
  assert.ok(ctx.gaps.some((g) => g.includes('s1')));
  assert.ok(full.includes('[材料不完整提醒]'));
});
