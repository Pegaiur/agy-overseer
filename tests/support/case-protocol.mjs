// 协议集成测试公共底座：contextBuilder、ovsr-action 控制块构造、可热改 Workers registry、假 worktree 冻结管理器与信号断言。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { prepareCaseContext, wrapSourceContextSections } from '../../src/adapters/source-context.mjs';
import { buildEffectiveWorkerRegistry, parseWorkersConfig } from '../../src/shared/workers.mjs';
import { isValidSignalFile } from '../../src/sidecar/signals.mjs';

export const CASE_CONTEXT_BUILDER = { prepareCaseContext, wrapSourceContextSections };

export const RL_MEMBERS = [
  { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
  { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
];

export function actionBlock(obj) {
  return `\n\n\`\`\`ovsr-action\n${JSON.stringify(obj)}\n\`\`\``;
}

export function makeMutableWorkersState(presets) {
  const base = buildEffectiveWorkerRegistry(
    parseWorkersConfig({ schemaVersion: 2, revision: 1, presets }),
    { source: 'file' },
  );
  const mutable = {
    revision: base.revision,
    source: 'test',
    workers: [...base.workers],
    byId: { ...base.byId },
    warnings: [],
  };
  return { base, mutable };
}

export async function assertDoneSignal(h, caseId, segment) {
  await h.signals.flush(1000);
  const waitId = `${caseId}.s${segment}`;
  const sigPath = path.join(h.signalsDir, `${waitId}.done`);
  assert.equal(await isValidSignalFile(sigPath, waitId, h.signalsDir), true, `缺失合法信号文件 ${waitId}.done`);
}

export function createFakeWorktreeManager(runsDir, stateMap, { repoKey = 'repo:fake', enableFreeze = true } = {}) {
  const mgr = {
    async prepareWorktree({ projectRoot, runId }) {
      const wtPath = path.join(projectRoot, `.fake-wt-${runId}`);
      fs.mkdirSync(wtPath, { recursive: true });
      return {
        worktreePath: wtPath,
        worktreeCwd: wtPath,
        cwdRel: '',
        repoKey,
        baseline: { commitRef: 'base000' },
        worktreeLifecycle: {},
      };
    },
    async attachExistingWorktree({ worktreePath }) {
      return { attached: true, kind: 'worktree', worktreeCwd: worktreePath, repoKey };
    },
  };
  if (!enableFreeze) return mgr;
  return {
    ...mgr,
    async inspectChanges() {
      const cur = stateMap.current;
      return {
        changed: cur.changed ?? [],
        added: cur.added ?? [],
        deleted: cur.deleted ?? [],
        outOfScope: [],
        rawDiff: cur.diff ?? '',
      };
    },
    async freezeArtifacts({ runId, changes, reportText }) {
      const dir = path.join(runsDir, runId);
      fs.mkdirSync(dir, { recursive: true });
      const cur = stateMap.current;
      const addedFiles = [];
      for (const rel of changes.added ?? []) {
        const addedPath = path.join(dir, 'added', ...rel.split('/'));
        fs.mkdirSync(path.dirname(addedPath), { recursive: true });
        const body = cur.addedContents?.[rel] ?? '';
        fs.writeFileSync(addedPath, body, 'utf8');
        addedFiles.push({
          path: rel,
          frozenPath: addedPath,
          truncated: false,
          bytes: Buffer.byteLength(body, 'utf8'),
        });
      }
      const filesPath = path.join(dir, 'files.json');
      const diffPath = path.join(dir, 'diff.patch');
      const reportPath = path.join(dir, 'report.md');
      fs.writeFileSync(
        filesPath,
        JSON.stringify({
          changed: changes.changed ?? [],
          added: changes.added ?? [],
          deleted: changes.deleted ?? [],
          outOfScope: [],
          addedFiles,
          ...(cur.diffTruncated ? { diffTruncated: true } : {}),
        }),
        'utf8',
      );
      fs.writeFileSync(diffPath, changes.rawDiff ?? '', 'utf8');
      if (reportText) fs.writeFileSync(reportPath, reportText, 'utf8');
      if (cur.deleteAfterFreeze?.includes('diff')) fs.unlinkSync(diffPath);
      return {
        artifactDir: dir,
        filesPath,
        diffPath,
        reportPath: reportText ? reportPath : null,
        addedFiles,
      };
    },
  };
}
