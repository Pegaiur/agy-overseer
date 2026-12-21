// source-context 单测公共夹具：构造归档目录 fixture、changes 规格与 UTF-16 孤立代理检测。
import fs from 'node:fs';
import path from 'node:path';

export function hasLoneSurrogate(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function createArchiveFixture(
  tmpDir,
  runId,
  { filesObj, diffText = '', addedContents = {}, reportText = 'SECRET_REPORT_DO_NOT_LEAK' } = {},
) {
  const runsDir = path.join(tmpDir, 'runs');
  const archiveDir = path.join(runsDir, runId);
  const addedDir = path.join(archiveDir, 'added');
  fs.mkdirSync(archiveDir, { recursive: true });
  const reportPath = path.join(archiveDir, 'report.md');
  fs.writeFileSync(reportPath, reportText, 'utf8');

  const diffPath = path.join(archiveDir, 'diff.patch');
  if (diffText !== null) {
    fs.writeFileSync(diffPath, diffText, Buffer.isBuffer(diffText) ? undefined : 'utf8');
  }

  const addedEntries = Object.entries(addedContents);
  if (addedEntries.length > 0) {
    fs.mkdirSync(addedDir, { recursive: true });
    for (const [rel, val] of addedEntries) {
      const abs = path.join(addedDir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, val, Buffer.isBuffer(val) ? undefined : 'utf8');
    }
  }

  const filesPath = path.join(archiveDir, 'files.json');
  if (filesObj !== null) {
    const manifest = {
      changed: [],
      added: [],
      deleted: [],
      outOfScope: [],
      addedFiles: [],
      ...filesObj,
    };
    fs.writeFileSync(filesPath, JSON.stringify(manifest, null, 2), 'utf8');
  }

  return { runsDir, archiveDir, addedDir, filesPath, diffPath, reportPath };
}

export function makeChangesSpec(fix, runId, resultOverride = null) {
  return {
    runsDir: fix.runsDir,
    project: { projectId: 'proj-1', root: 'W:\\dev\\proj-1' },
    input: { sourceRunId: runId, sourceMode: 'changes' },
    sourceRun: {
      runId,
      projectId: 'proj-1',
      projectRoot: 'W:\\dev\\proj-1',
      isolation: 'worktree',
      status: 'completed',
      reason: 'completed',
      result: resultOverride ?? { filesPath: fix.filesPath, diffPath: fix.diffPath },
    },
  };
}
